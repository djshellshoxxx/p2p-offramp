import test from 'node:test';
import assert from 'node:assert/strict';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256, sha512 } from '@noble/hashes/sha2.js';
import { encodeSolanaTerms } from '../../domain/index.ts';
import {
  SolanaFailure,
  U64_MAX,
  encodeBase58,
  decodeKey,
  canonicalKey,
  decodeBase64,
  hex,
  fromHex32,
  readUintLE,
  readU64,
  readU32,
  readI64,
  u64LE,
  concatBytes,
  decimalU64,
} from '../src/codec.ts';
import {
  SYSTEM_PROGRAM_ID,
  SPL_PROGRAM_ID,
  SPL_2022_PROGRAM_ID,
  ATA_PROGRAM_ID,
  LOADER_V3_ID,
  WRAPPED_SOL_MINTS,
  isOnCurve,
  findProgramAddress,
  escrowAddress,
  vaultAddress,
  associatedTokenAddress,
  programDataAddress,
} from '../src/address.ts';
import {
  MAX_PROGRAM_DATA_REGION_BYTES,
  PROGRAM_DATA_HEADER_BYTES,
  ESCROW_BYTES,
  PROGRAM_BYTES,
  CLOCK_BYTES,
  RENT_BYTES,
  TOKEN_ACCOUNT_BYTES,
  MINT_BYTES,
  programDataSha256,
  programDataSha256FromElf,
  decodeProgramData,
  decodeProgramAccount,
  decodeClock,
  escrowRentMinimum,
  rentExemptMinimum,
  decodeTokenAccount,
  decodeMint,
  decodeEscrow,
} from '../src/layout.ts';
import { isBoundSolanaTrade, bindSolanaTrade } from '../src/bind.ts';
import {
  buildFundNative,
  buildFundSpl,
  buildRelease,
  buildRefund,
  buildPayout,
} from '../src/instructions.ts';
import {
  MAX_TRANSACTION_BYTES,
  SIGNATURE_BYTES,
  encodeCompactU16,
  decodeCompactU16,
  compileLegacyMessage,
  parseLegacyMessage,
  decompileInstructions,
  unsignedTransaction,
  encodeTransaction,
  decodeTransaction,
  encodeBase64,
} from '../src/message.ts';
import {
  MAX_OFFCHAIN_MESSAGE_BYTES,
  encodeOffchainMessageV1,
  decodeOffchainMessageV1,
  verifyEd25519Strict,
  verifyEd25519StrictAll,
} from '../src/offchain.ts';
import { fundingWindow, settlementWindow } from '../src/window.ts';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HEX = '0123456789abcdef';
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const utf8 = new TextEncoder();
const ED25519_P = (1n << 255n) - 19n;
const ED25519_L = (1n << 252n) + 27742317777372353535851937790883648493n;
const ESCROW_DISC = Uint8Array.from([0x1a, 0x5a, 0xc1, 0xda, 0xbc, 0xfb, 0x8b, 0xd3]);
const PDA_MARKER = utf8.encode('ProgramDerivedAddress');
const OFFCHAIN_DOMAIN = concatBytes([Uint8Array.of(0xff), utf8.encode('solana offchain')]);
const IX_DISC = Object.freeze({
  fundNative: 'ecf06fea0be6652b',
  fundSpl: '7eaf579ec83b6a50',
  release: 'fdf90fce1c7fc1f1',
  refund: '0260b7fb3fd02e2e',
  payoutNative: '241ed8ee67326263',
  payoutSpl: '890a23c66dc09e25',
});

const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));

function randBytes(rng, length) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = Math.floor(rng() * 256);
  return out;
}

function randHex(rng, length) {
  let out = '';
  for (let i = 0; i < length; i++) out += HEX[Math.floor(rng() * 16)];
  return out;
}

function refBase58Encode(bytes) {
  let num = 0n;
  for (const b of bytes) num = (num << 8n) | BigInt(b);
  const chars = [];
  while (num > 0n) {
    chars.push(B58[Number(num % 58n)]);
    num /= 58n;
  }
  for (let i = 0; i < bytes.length && bytes[i] === 0; i++) chars.push('1');
  return chars.reverse().join('');
}

function randKey58(rng) {
  return refBase58Encode(randBytes(rng, 32));
}

function randOnCurveKey58(rng) {
  return refBase58Encode(ed25519.getPublicKey(randBytes(rng, 32)));
}

function writeU32LE(buf, off, val) {
  buf[off] = val & 0xff;
  buf[off + 1] = (val >>> 8) & 0xff;
  buf[off + 2] = (val >>> 16) & 0xff;
  buf[off + 3] = (val >>> 24) & 0xff;
}

function writeU64LE(buf, off, val) {
  let v = BigInt(val);
  for (let i = 0; i < 8; i++) {
    buf[off + i] = Number(v & 0xffn);
    v >>= 8n;
  }
}

function leToBigInt(bytes) {
  let v = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(bytes[i]);
  return v;
}

function bigIntToLe32(val) {
  const out = new Uint8Array(32);
  let v = val;
  for (let i = 0; i < 32; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function nobleCanonicalOnCurve(bytes32) {
  const y = leToBigInt(bytes32) & ((1n << 255n) - 1n);
  if (y >= ED25519_P) return null; // non-canonical y: handled separately by dalek mod p
  try {
    ed25519.Point.fromBytes(bytes32, true);
    return true;
  } catch {
    return false;
  }
}

function assertIndependentPda(pda, seeds, programIdBytes, ctx) {
  const derivedBytes = decodeKey(pda.address);
  assert.equal(isOnCurve(derivedBytes), false, `${ctx} PDA off-curve`);
  const nobleCheck = nobleCanonicalOnCurve(derivedBytes);
  if (nobleCheck !== null) assert.equal(nobleCheck, false, `${ctx} noble confirms off-curve`);
  const expected = sha256(concatBytes([...seeds, Uint8Array.of(pda.bump), programIdBytes, PDA_MARKER]));
  assert.deepEqual(derivedBytes, expected, `${ctx} independent sha256 seed derivation`);
  for (let higher = pda.bump + 1; higher <= 255; higher++) {
    const probe = sha256(concatBytes([...seeds, Uint8Array.of(higher), programIdBytes, PDA_MARKER]));
    assert.equal(isOnCurve(probe), true, `${ctx} skipped bump=${higher} MUST be on-curve`);
  }
}

function assertDeepFrozen(value, ctx) {
  if (value === null || typeof value !== 'object' || value instanceof Uint8Array) return;
  assert.equal(Object.isFrozen(value), true, `expected frozen (${ctx})`);
  for (const key of Reflect.ownKeys(value)) {
    assertDeepFrozen(value[key], `${ctx}.${String(key)}`);
  }
}

function assertSolanaThrows(fn, code, ctx) {
  assert.throws(
    fn,
    err => err instanceof SolanaFailure && err.code === code,
    `expected SolanaFailure(${code}) (${ctx})`,
  );
}

function assertCoreFailed(res, code, ctx) {
  assert.equal(res.ok, false, `expected failure ${code} (${ctx})`);
  assert.equal(res.error.code, code, `expected exact code ${code} (${ctx})`);
}

function compareBytes32(a, b) {
  for (let i = 0; i < 32; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

test('PBT: Solana codecs and Ed25519 PDA/ATA derivation enforce canonical bijections and maximal bumps', () => {
  // Known vector anchor for Base58 independence.
  assert.deepEqual(decodeKey(SYSTEM_PROGRAM_ID), new Uint8Array(32), 'seed=0x0 tag=sol-codec-vec zero key');
  assert.equal(encodeBase58(new Uint8Array(32)), SYSTEM_PROGRAM_ID, 'seed=0x0 tag=sol-codec-vec sys prog');

  const seeds = [0x501a0001, 0x501a0002];

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    for (let i = 0; i < 40; i++) {
      const ctx = `seed=0x${seed.toString(16)} tag=sol-codec iter=${i}`;

      // 1) Base58 canonical 32-byte key bijection cross-checked against independent refBase58Encode.
      const rawKey = randBytes(rng, 32);
      if (i < 10) {
        const leadingZeros = i === 0 ? 32 : i === 1 ? 0 : randInt(rng, 1, 31);
        for (let z = 0; z < leadingZeros; z++) rawKey[z] = 0;
        if (leadingZeros === 0 && rawKey[0] === 0) rawKey[0] = 0xff;
      }
      const refB58 = refBase58Encode(rawKey);
      const b58 = encodeBase58(rawKey);
      assert.equal(b58, refB58, `${ctx} encodeBase58 matches independent reference`);
      assert.deepEqual(decodeKey(b58), rawKey, `${ctx} base58 decode roundtrip`);
      assert.equal(canonicalKey(b58), b58, `${ctx} canonicalKey roundtrip`);

      // Cross-check isOnCurve against noble for canonical y < p.
      const nobleOn = nobleCanonicalOnCurve(rawKey);
      if (nobleOn !== null) assert.equal(isOnCurve(rawKey), nobleOn, `${ctx} isOnCurve matches noble`);

      // 2) Strict RFC 4648 base64 bijection & parity with Buffer.from(..., 'base64').
      const b64Input = randBytes(rng, i % 3 === 0 ? 0 : randInt(rng, 1, 96));
      const b64 = encodeBase64(b64Input);
      assert.equal(b64, Buffer.from(b64Input).toString('base64'), `${ctx} base64 matches Buffer`);
      assert.deepEqual(decodeBase64(b64, b64.length), b64Input, `${ctx} base64 exact maxChars`);
      if (b64.length > 0) {
        assertSolanaThrows(
          () => decodeBase64(b64, b64.length - 1),
          'INTEGRITY_FAILURE',
          `${ctx} base64 maxChars-1 refused`,
        );
      }

      // 3) Little-endian u64/i64/u32 & decimalU64 cross-checked against independent writeU64LE!
      const hi = BigInt(randInt(rng, 0, 0xffff_ffff));
      const lo = BigInt(randInt(rng, 0, 0xffff_ffff));
      const u64Val =
        i === 0 ? 0n
          : i === 1 ? U64_MAX
            : i === 2 ? (1n << 63n)
              : i === 3 ? (1n << 63n) - 1n
                : (hi << 32n) | lo;
      const refU64 = new Uint8Array(8);
      writeU64LE(refU64, 0, u64Val);
      const encodedU64 = u64LE(u64Val);
      assert.deepEqual(encodedU64, refU64, `${ctx} u64LE matches independent writeU64LE`);
      assert.equal(readU64(refU64, 0), u64Val, `${ctx} readU64 matches reference bytes`);
      assert.equal(readUintLE(refU64, 0, 8), u64Val, `${ctx} readUintLE roundtrip`);
      assert.equal(readU32(refU64, 0), Number(u64Val & 0xffff_ffffn), `${ctx} readU32 low half`);
      const expectedI64 = u64Val >= (1n << 63n) ? u64Val - (1n << 64n) : u64Val;
      assert.equal(readI64(refU64, 0), expectedI64, `${ctx} readI64 two's complement`);
      assert.equal(decimalU64(u64Val.toString()), u64Val, `${ctx} decimalU64 roundtrip`);

      // 4) compact-u16 canonical bijection & exact byte-width rules.
      const cu16Val = pick(rng, [0, 1, 127, 128, 255, 16_383, 16_384, 65_535, randInt(rng, 0, 65_535)]);
      const cu16Bytes = encodeCompactU16(cu16Val);
      const expectedLen = cu16Val < 128 ? 1 : cu16Val < 16_384 ? 2 : 3;
      assert.equal(cu16Bytes.length, expectedLen, `${ctx} compactU16 width val=${cu16Val}`);
      assert.deepEqual(
        decodeCompactU16(cu16Bytes, 0),
        { value: cu16Val, next: expectedLen },
        `${ctx} compactU16 roundtrip`,
      );
    }

    // 5) Independent SHA-256 + maximal off-curve bump check across ALL 4 PDA helpers (escrow/vault/ATA/PD).
    for (let j = 0; j < 15; j++) {
      const ctxPda = `seed=0x${seed.toString(16)} tag=sol-pda iter=${j}`;
      const edSeed = randBytes(rng, 32);
      const pub = ed25519.getPublicKey(edSeed);
      assert.equal(isOnCurve(pub), true, `${ctxPda} real Ed25519 pubkey is on curve`);

      const programId = randKey58(rng);
      const progBytes = decodeKey(programId);
      const seller = encodeBase58(pub);
      const nonceHex = randHex(rng, 64);
      const mint = randKey58(rng);

      const esc = escrowAddress(programId, seller, nonceHex);
      assertDeepFrozen(esc, `${ctxPda} escrow PDA frozen`);
      assertIndependentPda(
        esc,
        [utf8.encode('p2p-offramp-escrow-v1'), decodeKey(seller), fromHex32(nonceHex)],
        progBytes,
        `${ctxPda} escrow`,
      );

      const vlt = vaultAddress(programId, esc.address);
      assertDeepFrozen(vlt, `${ctxPda} vault PDA frozen`);
      assertIndependentPda(
        vlt,
        [utf8.encode('p2p-offramp-vault-v1'), decodeKey(esc.address)],
        progBytes,
        `${ctxPda} vault`,
      );

      const ata = associatedTokenAddress(seller, mint);
      assertDeepFrozen(ata, `${ctxPda} ATA PDA frozen`);
      assertIndependentPda(
        ata,
        [decodeKey(seller), decodeKey(SPL_PROGRAM_ID), decodeKey(mint)],
        decodeKey(ATA_PROGRAM_ID),
        `${ctxPda} ata`,
      );

      const pd = programDataAddress(programId);
      assertDeepFrozen(pd, `${ctxPda} programData PDA frozen`);
      assertIndependentPda(pd, [progBytes], decodeKey(LOADER_V3_ID), `${ctxPda} programData`);
    }
  }

  // Exact negative codec & PDA edges.
  const ctxEdge = 'seed=0x501a00ff tag=sol-codec-edges';
  assertSolanaThrows(() => decodeKey('1'.repeat(31)), 'INTEGRITY_FAILURE', `${ctxEdge} 31-char key`);
  assertSolanaThrows(() => decodeKey('1'.repeat(33)), 'INTEGRITY_FAILURE', `${ctxEdge} 33 leading zeros`);
  assertSolanaThrows(() => decodeKey(`0${'1'.repeat(31)}`), 'INTEGRITY_FAILURE', `${ctxEdge} char '0'`);
  assertSolanaThrows(() => decodeKey(`O${'1'.repeat(31)}`), 'INTEGRITY_FAILURE', `${ctxEdge} char 'O'`);
  assertSolanaThrows(() => decodeKey(`I${'1'.repeat(31)}`), 'INTEGRITY_FAILURE', `${ctxEdge} char 'I'`);
  assertSolanaThrows(() => decodeKey(`l${'1'.repeat(31)}`), 'INTEGRITY_FAILURE', `${ctxEdge} char 'l'`);
  // Non-zero base64 pad bit: 'AB==' has 2nd char 'B' (index 1, bottom 4 bits nonzero!).
  assertSolanaThrows(() => decodeBase64('AB==', 8), 'INTEGRITY_FAILURE', `${ctxEdge} nonzero pad bits`);
  assertSolanaThrows(() => decodeBase64('AA', 8), 'INTEGRITY_FAILURE', `${ctxEdge} missing padding`);
  assertSolanaThrows(() => decodeBase64('AA-_', 8), 'INTEGRITY_FAILURE', `${ctxEdge} url-safe base64`);
  assertSolanaThrows(() => u64LE(-1n), 'INVALID_INPUT', `${ctxEdge} u64LE -1`);
  assertSolanaThrows(() => u64LE(U64_MAX + 1n), 'INVALID_INPUT', `${ctxEdge} u64LE 2^64`);
  assertSolanaThrows(() => decimalU64('01'), 'INVALID_INPUT', `${ctxEdge} decimalU64 leading zero`);
  assertSolanaThrows(
    () => decimalU64((U64_MAX + 1n).toString()),
    'INVALID_INPUT',
    `${ctxEdge} decimalU64 overflow`,
  );
  assertSolanaThrows(() => encodeCompactU16(-1), 'INVALID_INPUT', `${ctxEdge} compactU16 -1`);
  assertSolanaThrows(() => encodeCompactU16(0x1_0000), 'INVALID_INPUT', `${ctxEdge} compactU16 65536`);
  assertSolanaThrows(
    () => decodeCompactU16(Uint8Array.of(0x80, 0x00), 0),
    'INTEGRITY_FAILURE',
    `${ctxEdge} compactU16 alias [0x80,0x00]`,
  );
  assertSolanaThrows(
    () => decodeCompactU16(Uint8Array.of(0x80, 0x80, 0x00), 0),
    'INTEGRITY_FAILURE',
    `${ctxEdge} compactU16 alias 3-byte`,
  );
  assertSolanaThrows(
    () => decodeCompactU16(Uint8Array.of(0x80, 0x80, 0x04), 0),
    'INTEGRITY_FAILURE',
    `${ctxEdge} compactU16 overflow 65536`,
  );
  assertSolanaThrows(
    () => decodeCompactU16(Uint8Array.of(0x80, 0x80, 0x80), 0),
    'INTEGRITY_FAILURE',
    `${ctxEdge} compactU16 4-byte continuation`,
  );
  const pBytes = new Uint8Array(32).fill(5);
  assert.equal(
    findProgramAddress(Array.from({ length: 15 }, () => Uint8Array.of(1)), pBytes).bump <= 255,
    true,
    `${ctxEdge} 15 seeds ok`,
  );
  assertSolanaThrows(
    () => findProgramAddress(Array.from({ length: 16 }, () => Uint8Array.of(1)), pBytes),
    'INVALID_INPUT',
    `${ctxEdge} 16 seeds refused`,
  );
  assertSolanaThrows(
    () => findProgramAddress([new Uint8Array(33)], pBytes),
    'INVALID_INPUT',
    `${ctxEdge} 33-byte seed refused`,
  );
});

test('PBT: Solana account decoders enforce exact layouts, D5 SPL-only rules, and exact integer rent math', () => {
  const rng = mulberry32(0x501b0001);

  for (let i = 0; i < 25; i++) {
    const ctx = `seed=0x501b0001 tag=sol-layout iter=${i}`;
    const isNative = i % 2 === 0;
    const stateIdx = i % 3; // 0=funded, 1=released, 2=refunded
    const paidOut = stateIdx === 0 ? false : rng() < 0.5;
    const escrowBump = randInt(rng, 0, 255);
    const vaultBump = isNative ? 0 : randInt(rng, 0, 255);
    const sellerBytes = randBytes(rng, 32);
    const buyerBytes = randBytes(rng, 32);
    const mintBytes = isNative ? new Uint8Array(32) : randBytes(rng, 32);
    if (!isNative && mintBytes.every(b => b === 0)) mintBytes[0] = 1;
    const tokProgBytes = isNative ? new Uint8Array(32) : decodeKey(SPL_PROGRAM_ID);
    const amount = BigInt(randInt(rng, 1, 100_000_000));
    const deadline = BigInt(randInt(rng, 1000, 9_000_000));
    const termsHashBytes = randBytes(rng, 32);
    const nonceBytes = randBytes(rng, 32);

    const escBuf = new Uint8Array(ESCROW_BYTES);
    escBuf.set(ESCROW_DISC, 0);
    escBuf[8] = 1;
    escBuf[9] = escrowBump;
    escBuf[10] = vaultBump;
    escBuf[11] = stateIdx;
    escBuf[12] = paidOut ? 1 : 0;
    escBuf[13] = isNative ? 0 : 2;
    escBuf.set(sellerBytes, 14);
    escBuf.set(buyerBytes, 46);
    escBuf.set(mintBytes, 78);
    escBuf.set(tokProgBytes, 110);
    writeU64LE(escBuf, 142, amount);
    writeU64LE(escBuf, 150, deadline);
    escBuf.set(termsHashBytes, 158);
    escBuf.set(nonceBytes, 190);

    const decoded = decodeEscrow(escBuf);
    assertDeepFrozen(decoded, `${ctx} escrow frozen`);
    assert.deepEqual(decoded, {
      escrowBump,
      vaultBump,
      state: ['funded', 'released', 'refunded'][stateIdx],
      paidOut,
      assetKind: isNative ? 'native' : 'spl',
      seller: refBase58Encode(sellerBytes),
      buyer: refBase58Encode(buyerBytes),
      mint: isNative ? null : refBase58Encode(mintBytes),
      tokenProgram: isNative ? null : SPL_PROGRAM_ID,
      amountBaseUnits: amount.toString(),
      deadlineSeconds: deadline.toString(),
      termsHash: hex(termsHashBytes),
      sellerNonce: hex(nonceBytes),
    }, `${ctx} decodeEscrow exact parity`);

    // TokenAccountV1 round-trip (initialized=1, frozen=2).
    const taBuf = new Uint8Array(TOKEN_ACCOUNT_BYTES);
    const taMint = randBytes(rng, 32);
    const taOwner = randBytes(rng, 32);
    const taAmount = BigInt(randInt(rng, 0, 1_000_000));
    const taFrozen = i % 3 === 0;
    taBuf.set(taMint, 0);
    taBuf.set(taOwner, 32);
    writeU64LE(taBuf, 64, taAmount);
    taBuf[108] = taFrozen ? 2 : 1;
    const ta = decodeTokenAccount(taBuf);
    assertDeepFrozen(ta, `${ctx} tokenAccount frozen`);
    assert.deepEqual(
      ta,
      { mint: refBase58Encode(taMint), owner: refBase58Encode(taOwner), amount: taAmount, frozen: taFrozen },
      `${ctx} tokenAccount parity`,
    );

    // MintV1 round-trip.
    const mintBuf = new Uint8Array(MINT_BYTES);
    const decimals = randInt(rng, 0, 18);
    const hasFreeze = i % 2 === 0;
    const freezeAuth = randBytes(rng, 32);
    mintBuf[44] = decimals;
    mintBuf[45] = 1;
    if (hasFreeze) {
      writeU32LE(mintBuf, 46, 1);
      mintBuf.set(freezeAuth, 50);
    }
    const mint = decodeMint(mintBuf);
    assertDeepFrozen(mint, `${ctx} mint frozen`);
    assert.deepEqual(
      mint,
      { decimals, freezeAuthority: hasFreeze ? refBase58Encode(freezeAuth) : null },
      `${ctx} mint parity`,
    );

    // ClockV1 & Rent exact integer math (1.0 and 2.0 thresholds; non-standard f64 -> null).
    const clkBuf = new Uint8Array(CLOCK_BYTES);
    const slot = BigInt(randInt(rng, 0, 99_999_999));
    const unixTs = i === 0 ? -12345n : BigInt(randInt(rng, 0, 2_000_000_000));
    writeU64LE(clkBuf, 0, slot);
    writeU64LE(clkBuf, 32, unixTs < 0n ? unixTs + (1n << 64n) : unixTs);
    assert.deepEqual(decodeClock(clkBuf), { slot, unixTimestamp: unixTs }, `${ctx} clock parity`);

    const rentBuf = new Uint8Array(RENT_BYTES);
    const lpby = BigInt(randInt(rng, 1, 10_000));
    writeU64LE(rentBuf, 0, lpby);
    const thr = i % 3 === 0 ? 1 : i % 3 === 1 ? 2 : 1.5;
    new DataView(rentBuf.buffer).setFloat64(8, thr, true);
    const dataLen = randInt(rng, 0, 1024);
    const expectedRent =
      thr === 1 ? (128n + BigInt(dataLen)) * lpby
        : thr === 2 ? 2n * (128n + BigInt(dataLen)) * lpby
          : null;
    assert.equal(rentExemptMinimum(rentBuf, dataLen), expectedRent, `${ctx} rentExemptMinimum thr=${thr}`);
    const expectedEscRent =
      thr === 1 ? (128n + BigInt(ESCROW_BYTES)) * lpby
        : thr === 2 ? 2n * (128n + BigInt(ESCROW_BYTES)) * lpby
          : null;
    assert.equal(escrowRentMinimum(rentBuf), expectedEscRent, `${ctx} escrowRentMinimum`);

    // ProgramData & ProgramAccount parity cross-checked against independent raw sha256(pdBuf[45..])!
    const elf = randBytes(rng, randInt(rng, 1, 128));
    const padLen = randInt(rng, 0, 64);
    const pdLen = PROGRAM_DATA_HEADER_BYTES + elf.length + padLen;
    const pdBuf = new Uint8Array(pdLen);
    writeU32LE(pdBuf, 0, 3);
    writeU64LE(pdBuf, 4, slot);
    pdBuf[12] = 0; // immutable (authority None)
    pdBuf.set(elf, PROGRAM_DATA_HEADER_BYTES);
    const rawSha = hex(sha256(pdBuf.subarray(PROGRAM_DATA_HEADER_BYTES)));
    assert.equal(programDataSha256(pdBuf), rawSha, `${ctx} programDataSha256 matches raw sha256`);
    assert.equal(programDataSha256FromElf(elf, pdLen), rawSha, `${ctx} fromElf matches raw sha256`);
    assert.deepEqual(
      decodeProgramData(pdBuf),
      { deploySlot: slot, sha256: rawSha },
      `${ctx} decodeProgramData parity`,
    );

    const progBuf = new Uint8Array(PROGRAM_BYTES);
    const ptrBytes = randBytes(rng, 32);
    writeU32LE(progBuf, 0, 2);
    progBuf.set(ptrBytes, 4);
    assert.equal(decodeProgramAccount(progBuf), refBase58Encode(ptrBytes), `${ctx} decodeProgramAccount`);
  }

  // D5 layout refusal matrix: Token-2022, paidOut while funded, amount=0, TokenAccount/Mint guards,
  // upgradeable ProgramData, and non-shadowed exact 1 MiB vs 1 MiB + 1 ProgramData region cap.
  const ctxEdge = 'seed=0x501b00ff tag=sol-layout-edges';
  const validSplEsc = new Uint8Array(ESCROW_BYTES);
  validSplEsc.set(ESCROW_DISC, 0);
  validSplEsc[8] = 1;
  validSplEsc[11] = 0;
  validSplEsc[13] = 2;
  validSplEsc.set(new Uint8Array(32).fill(1), 14);
  validSplEsc.set(new Uint8Array(32).fill(2), 46);
  validSplEsc.set(new Uint8Array(32).fill(3), 78);
  validSplEsc.set(decodeKey(SPL_PROGRAM_ID), 110);
  writeU64LE(validSplEsc, 142, 100n);
  assert.equal(decodeEscrow(validSplEsc).assetKind, 'spl', `${ctxEdge} valid SPL baseline ok`);

  const tok2022Esc = validSplEsc.slice();
  tok2022Esc.set(decodeKey(SPL_2022_PROGRAM_ID), 110);
  assertSolanaThrows(() => decodeEscrow(tok2022Esc), 'INTEGRITY_FAILURE', `${ctxEdge} Token-2022 refused`);

  const paidFunded = validSplEsc.slice();
  paidFunded[12] = 1;
  assertSolanaThrows(() => decodeEscrow(paidFunded), 'INTEGRITY_FAILURE', `${ctxEdge} paidOut while funded`);

  const zeroAmt = validSplEsc.slice();
  writeU64LE(zeroAmt, 142, 0n);
  assertSolanaThrows(() => decodeEscrow(zeroAmt), 'INTEGRITY_FAILURE', `${ctxEdge} amount=0 refused`);

  const zeroMintSpl = validSplEsc.slice();
  zeroMintSpl.set(new Uint8Array(32), 78);
  assertSolanaThrows(() => decodeEscrow(zeroMintSpl), 'INTEGRITY_FAILURE', `${ctxEdge} zero mint SPL`);

  const badKind = validSplEsc.slice();
  badKind[13] = 1;
  assertSolanaThrows(() => decodeEscrow(badKind), 'INTEGRITY_FAILURE', `${ctxEdge} kind=1 refused`);

  // Token account safety guards: delegate, is_native, close_authority, delegated_amount, uninitialized.
  const baseTa = new Uint8Array(TOKEN_ACCOUNT_BYTES);
  baseTa[108] = 1;
  for (const [mutator, label] of [
    [b => { b[108] = 0; }, 'uninitialized'],
    [b => { writeU32LE(b, 72, 1); }, 'delegate-some'],
    [b => { writeU32LE(b, 109, 1); }, 'is-native-some'],
    [b => { writeU32LE(b, 129, 1); }, 'close-authority-some'],
    [b => { writeU64LE(b, 121, 1n); }, 'nonzero-delegated-amount'],
    [b => { writeU32LE(b, 72, 2); }, 'invalid-coption-tag'],
  ]) {
    const mutated = baseTa.slice();
    mutator(mutated);
    assertSolanaThrows(() => decodeTokenAccount(mutated), 'INTEGRITY_FAILURE', `${ctxEdge} ta ${label}`);
  }

  // MintV1 negative guards: uninitialized (0/2), invalid mintAuthority / freezeAuthority COption tag 2.
  const baseMint = new Uint8Array(MINT_BYTES);
  baseMint[45] = 1;
  for (const [mutator, label] of [
    [b => { b[45] = 0; }, 'uninitialized-0'],
    [b => { b[45] = 2; }, 'invalid-init-2'],
    [b => { writeU32LE(b, 0, 2); }, 'bad-mintAuth-coption'],
    [b => { writeU32LE(b, 46, 2); }, 'bad-freezeAuth-coption'],
  ]) {
    const mutated = baseMint.slice();
    mutator(mutated);
    assertSolanaThrows(() => decodeMint(mutated), 'INTEGRITY_FAILURE', `${ctxEdge} mint ${label}`);
  }

  // Upgradeable ProgramData refused; non-shadowed exact 1 MiB accepted vs 1 MiB + 1 refused (valid tag=3!).
  const upgPd = new Uint8Array(PROGRAM_DATA_HEADER_BYTES + 1);
  writeU32LE(upgPd, 0, 3);
  upgPd[12] = 1;
  assertSolanaThrows(() => decodeProgramData(upgPd), 'INTEGRITY_FAILURE', `${ctxEdge} upgradeable PD`);

  const exact1m = new Uint8Array(PROGRAM_DATA_HEADER_BYTES + MAX_PROGRAM_DATA_REGION_BYTES);
  writeU32LE(exact1m, 0, 3);
  exact1m[12] = 0;
  exact1m[PROGRAM_DATA_HEADER_BYTES] = 0x7f;
  const expected1mHash = hex(sha256(exact1m.subarray(PROGRAM_DATA_HEADER_BYTES)));
  assert.equal(programDataSha256(exact1m), expected1mHash, `${ctxEdge} exact 1 MiB PD accepted`);
  assert.equal(decodeProgramData(exact1m).sha256, expected1mHash, `${ctxEdge} exact 1 MiB decodePD ok`);

  const over1m = new Uint8Array(PROGRAM_DATA_HEADER_BYTES + MAX_PROGRAM_DATA_REGION_BYTES + 1);
  writeU32LE(over1m, 0, 3);
  over1m[12] = 0;
  assertSolanaThrows(() => programDataSha256(over1m), 'INTEGRITY_FAILURE', `${ctxEdge} 1 MiB + 1 PD refused`);
  assertSolanaThrows(
    () => programDataSha256FromElf(Uint8Array.of(1), PROGRAM_DATA_HEADER_BYTES + MAX_PROGRAM_DATA_REGION_BYTES + 1),
    'INVALID_INPUT',
    `${ctxEdge} fromElf > 1 MiB refused`,
  );
});

test('PBT: bindSolanaTrade, D5 builders, and LegacyMessage enforce SPL-only, branding, and 1232B cap', () => {
  const rng = mulberry32(0x501c0001);

  const makeSolanaRegistry = (programId, genesisHash, mint, overrides = {}) => {
    const net = {
      id: 'sol-local',
      chain: 'solana',
      chainIdentity: 'localnet',
      genesisHash,
      finality: { kind: 'solana-commitment', commitment: 'finalized' },
      assets: [
        { id: 'sol', kind: 'native', address: null },
        { id: 'usdc', kind: 'spl', address: mint },
      ],
      ...(overrides.network ?? {}),
    };
    const dep = {
      id: 'escrow-sol-v1',
      protocolVersion: 1,
      address: programId,
      runtime: { kind: 'solana-program', programDataSha256: 'a'.repeat(64), upgradeAuthority: null },
      supportedAssetIds: ['sol', 'usdc'],
      ...(overrides.deployment ?? {}),
    };
    return {
      network: id => (id === 'sol-local' ? net : null),
      deployment: (n, d) => (n === 'sol-local' && d === 'escrow-sol-v1' ? dep : null),
    };
  };

  for (let i = 0; i < 16; i++) {
    const ctx = `seed=0x501c0001 tag=sol-bind-tx iter=${i}`;
    const isNative = i % 2 === 0;
    const programId = randKey58(rng);
    const genesisHash = randKey58(rng);
    const mint = randKey58(rng);
    const seller = randOnCurveKey58(rng);
    let buyer = randOnCurveKey58(rng);
    while (buyer === seller || buyer === SYSTEM_PROGRAM_ID) buyer = randOnCurveKey58(rng);

    const terms = {
      genesisHash,
      programId,
      orderId: randHex(rng, 64),
      revision: String(randInt(rng, 1, 1000)),
      seller,
      buyer,
      assetKind: isNative ? 'native' : 'spl',
      mint: isNative ? null : mint,
      tokenProgram: isNative ? null : SPL_PROGRAM_ID,
      amountBaseUnits: String(randInt(rng, 1, 50_000_000)),
      privateAgreementHash: randHex(rng, 64),
      capabilitiesHash: randHex(rng, 64),
      sellerNonce: randHex(rng, 64),
      acceptBeforeSeconds: '10000',
      escrowExpirySeconds: '20000',
    };
    const termsHash = hex(sha256(encodeSolanaTerms(terms)));
    const binding = {
      chain: 'solana',
      networkId: 'sol-local',
      deploymentId: 'escrow-sol-v1',
      tradeId: termsHash,
    };
    const registry = makeSolanaRegistry(programId, genesisHash, mint);

    const boundRes = bindSolanaTrade(registry, binding, terms);
    assert.equal(boundRes.ok, true, `${ctx} bindSolanaTrade ok`);
    const bound = boundRes.value;
    assertDeepFrozen(bound, `${ctx} bound frozen`);
    assert.equal(isBoundSolanaTrade(bound), true, `${ctx} brand true`);
    assert.equal(isBoundSolanaTrade({ ...bound }), false, `${ctx} shallow clone unbranded`);
    assert.equal(isBoundSolanaTrade(structuredClone(bound)), false, `${ctx} structuredClone unbranded`);

    // Verify exact discriminators, decoded 192-byte FundArgs fields, and full account metas across all 5 ixs.
    const sellerAta = randKey58(rng);
    const fundRes = isNative ? buildFundNative(bound) : buildFundSpl(bound, sellerAta);
    assert.equal(fundRes.ok, true, `${ctx} fund ix ok`);
    const fundIx = fundRes.value;
    assert.equal(fundIx.programId, programId, `${ctx} fund programId`);
    assert.equal(fundIx.data.length, 200, `${ctx} 8-byte disc + 192-byte FundArgs`);
    assert.equal(hex(fundIx.data.subarray(0, 8)), isNative ? IX_DISC.fundNative : IX_DISC.fundSpl, `${ctx} fund disc`);
    // Independently decode all 9 fields of FundArgs (192 bytes starting at offset 8).
    const args = fundIx.data.subarray(8);
    assert.equal(hex(args.subarray(0, 32)), terms.orderId, `${ctx} FundArgs.orderId`);
    assert.equal(refBase58Encode(args.subarray(32, 64)), terms.buyer, `${ctx} FundArgs.buyer`);
    assert.equal(hex(args.subarray(64, 96)), terms.privateAgreementHash, `${ctx} FundArgs.privHash`);
    assert.equal(hex(args.subarray(96, 128)), terms.capabilitiesHash, `${ctx} FundArgs.capHash`);
    assert.equal(hex(args.subarray(128, 160)), terms.sellerNonce, `${ctx} FundArgs.sellerNonce`);
    assert.equal(leToBigInt(args.subarray(160, 168)).toString(), terms.revision, `${ctx} FundArgs.revision`);
    assert.equal(leToBigInt(args.subarray(168, 176)).toString(), terms.amountBaseUnits, `${ctx} FundArgs.amount`);
    assert.equal(leToBigInt(args.subarray(176, 184)).toString(), terms.acceptBeforeSeconds, `${ctx} FundArgs.accept`);
    assert.equal(leToBigInt(args.subarray(184, 192)).toString(), terms.escrowExpirySeconds, `${ctx} FundArgs.expiry`);

    if (isNative) {
      assert.deepEqual(fundIx.accounts, [
        { pubkey: seller, isSigner: true, isWritable: true },
        { pubkey: bound.escrow.address, isSigner: false, isWritable: true },
        { pubkey: buyer, isSigner: false, isWritable: true },
        { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
      ], `${ctx} buildFundNative exact accounts`);
    } else {
      assert.deepEqual(fundIx.accounts, [
        { pubkey: seller, isSigner: true, isWritable: true },
        { pubkey: bound.escrow.address, isSigner: false, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: sellerAta, isSigner: false, isWritable: true },
        { pubkey: bound.vault.address, isSigner: false, isWritable: true },
        { pubkey: SPL_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
      ], `${ctx} buildFundSpl exact accounts`);
    }

    assert.notEqual(fundIx.programId, SYSTEM_PROGRAM_ID, `${ctx} never System Program`);
    assertCoreFailed(
      isNative ? buildFundSpl(bound, sellerAta) : buildFundNative(bound),
      'INVALID_INPUT',
      `${ctx} opposite assetKind refused`,
    );
    assertCoreFailed(buildRelease({ ...bound }), 'INVALID_INPUT', `${ctx} unbranded copy refused`);

    const relIx = buildRelease(bound).value;
    const refIx = buildRefund(bound).value;
    const payRelIx = buildPayout(bound, 'released').value;
    const payRefIx = buildPayout(bound, 'refunded').value;
    assert.equal(hex(relIx.data), IX_DISC.release, `${ctx} release disc`);
    assert.deepEqual(relIx.accounts, [
      { pubkey: seller, isSigner: true, isWritable: false },
      { pubkey: bound.escrow.address, isSigner: false, isWritable: true },
    ], `${ctx} release exact accounts`);
    assert.equal(hex(refIx.data), IX_DISC.refund, `${ctx} refund disc`);
    assert.deepEqual(refIx.accounts, [
      { pubkey: bound.escrow.address, isSigner: false, isWritable: true },
    ], `${ctx} refund exact accounts`);
    const expPayDisc = isNative ? IX_DISC.payoutNative : IX_DISC.payoutSpl;
    assert.equal(hex(payRelIx.data), expPayDisc, `${ctx} payout released disc`);
    assert.equal(hex(payRefIx.data), expPayDisc, `${ctx} payout refunded disc`);

    if (isNative) {
      assert.deepEqual(payRelIx.accounts, [
        { pubkey: bound.escrow.address, isSigner: false, isWritable: true },
        { pubkey: buyer, isSigner: false, isWritable: true },
      ], `${ctx} native release payout accounts`);
      assert.deepEqual(payRefIx.accounts, [
        { pubkey: bound.escrow.address, isSigner: false, isWritable: true },
        { pubkey: seller, isSigner: false, isWritable: true },
      ], `${ctx} native refund payout accounts`);
    } else {
      const buyerAta = associatedTokenAddress(buyer, mint);
      const sellerAtaPayout = associatedTokenAddress(seller, mint);
      assertIndependentPda(
        buyerAta,
        [decodeKey(buyer), decodeKey(SPL_PROGRAM_ID), decodeKey(mint)],
        decodeKey(ATA_PROGRAM_ID),
        `${ctx} payout buyer ATA`,
      );
      assert.deepEqual(payRelIx.accounts, [
        { pubkey: bound.escrow.address, isSigner: false, isWritable: true },
        { pubkey: bound.vault.address, isSigner: false, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: buyerAta.address, isSigner: false, isWritable: true },
        { pubkey: SPL_PROGRAM_ID, isSigner: false, isWritable: false },
      ], `${ctx} spl release payout accounts`);
      assert.deepEqual(payRefIx.accounts, [
        { pubkey: bound.escrow.address, isSigner: false, isWritable: true },
        { pubkey: bound.vault.address, isSigner: false, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: sellerAtaPayout.address, isSigner: false, isWritable: true },
        { pubkey: SPL_PROGRAM_ID, isSigner: false, isWritable: false },
      ], `${ctx} spl refund payout accounts`);
      assertCoreFailed(
        buildFundSpl(bound, bound.escrow.address),
        'INVALID_INPUT',
        `${ctx} sellerTokenAccount===escrow`,
      );
      assertCoreFailed(
        buildFundSpl(bound, bound.vault.address),
        'INVALID_INPUT',
        `${ctx} sellerTokenAccount===vault`,
      );
      assertCoreFailed(buildFundSpl(bound, mint), 'INVALID_INPUT', `${ctx} sellerTokenAccount===mint`);
    }

    // Legacy message compile -> parse -> decompile round-trip on D5 instructions.
    const recentBlockhash = randKey58(rng);
    const ixs = [fundIx, relIx, payRelIx];
    const msgBytes = compileLegacyMessage(seller, ixs, recentBlockhash);
    const parsedMsg = parseLegacyMessage(msgBytes);
    assertDeepFrozen(parsedMsg, `${ctx} parsedMsg frozen`);
    assert.equal(parsedMsg.accountKeys[0], seller, `${ctx} feePayer is key[0]`);
    assert.equal(parsedMsg.recentBlockhash, recentBlockhash, `${ctx} blockhash preserved`);
    const decompiled = decompileInstructions(parsedMsg);
    assert.equal(decompiled.length, ixs.length, `${ctx} instruction count`);
    for (let k = 0; k < ixs.length; k++) {
      assert.equal(decompiled[k].programId, ixs[k].programId, `${ctx} decompiled programId[${k}]`);
      assert.deepEqual(decompiled[k].data, ixs[k].data, `${ctx} decompiled data[${k}]`);
      assert.deepEqual(
        decompiled[k].accounts.map(a => a.pubkey),
        ixs[k].accounts.map(a => a.pubkey),
        `${ctx} decompiled pubkeys[${k}]`,
      );
    }
    assert.equal(decompiled[1].accounts[0].isWritable, true, `${ctx} seller flag OR-ed to writable`);
  }

  // Dedicated multi-signer 4-group LegacyMessage & multi-signature wire transaction PBT (12 trials):
  // populates ALL 4 CompiledKeys groups (Groups 0, 1, 2, 3 all non-empty!) + non-feePayer flag OR-ing.
  for (let m = 0; m < 12; m++) {
    const ctxM = `seed=0x501c0001 tag=sol-multisig-msg iter=${m}`;
    const keys = [];
    const seen = new Set();
    while (keys.length < 11) {
      const k = randKey58(rng);
      if (!seen.has(k)) { seen.add(k); keys.push(k); }
    }
    const [payer, ws1, ws2, rs1, rs2, wn1, wn2, rn1, rn2, progA, progB] = keys;
    // ws1 appears readonly-signer in ix1 and writable-non-signer in ix2 -> MUST promote to Group 0 (writable signer)!
    // wn1 appears readonly-non-signer in ix1 and writable-non-signer in ix2 -> MUST promote to Group 2!
    const multiIxs = [
      {
        programId: progA,
        accounts: [
          { pubkey: ws1, isSigner: true, isWritable: false },
          { pubkey: ws2, isSigner: true, isWritable: true },
          { pubkey: rs1, isSigner: true, isWritable: false },
          { pubkey: wn1, isSigner: false, isWritable: false },
          { pubkey: rn1, isSigner: false, isWritable: false },
        ],
        data: randBytes(rng, 12),
      },
      {
        programId: progB,
        accounts: [
          { pubkey: ws1, isSigner: false, isWritable: true },
          { pubkey: rs2, isSigner: true, isWritable: false },
          { pubkey: wn1, isSigner: false, isWritable: true },
          { pubkey: wn2, isSigner: false, isWritable: true },
          { pubkey: rn2, isSigner: false, isWritable: false },
        ],
        data: randBytes(rng, 16),
      },
    ];
    const bhM = randKey58(rng);
    const msgM = compileLegacyMessage(payer, multiIxs, bhM);
    const parsedM = parseLegacyMessage(msgM);
    // Header: 5 signers (payer, ws1, ws2, rs1, rs2), 2 readonly signed, 4 readonly unsigned (rn1, rn2, progA, progB).
    assert.deepEqual(
      parsedM.header,
      { numRequiredSignatures: 5, numReadonlySigned: 2, numReadonlyUnsigned: 4 },
      `${ctxM} exact 4-group header`,
    );
    assert.equal(parsedM.accountKeys[0], payer, `${ctxM} payer at index 0`);
    const groupRanges = [[1, 3], [3, 5], [5, 7], [7, 11]];
    for (const [start, end] of groupRanges) {
      assert.ok(end - start >= 2, `${ctxM} non-empty group [${start},${end})`);
      for (let k = start + 1; k < end; k++) {
        assert.ok(
          compareBytes32(decodeKey(parsedM.accountKeys[k - 1]), decodeKey(parsedM.accountKeys[k])) < 0,
          `${ctxM} ascending key bytes at ${k - 1}..${k}`,
        );
      }
    }
    const decM = decompileInstructions(parsedM);
    // ws1 promoted to signer+writable in both instructions; rs1/rs2 stay signer+readonly; wn1 promoted to writable.
    assert.deepEqual(decM[0].accounts[0], { pubkey: ws1, isSigner: true, isWritable: true }, `${ctxM} ws1 promoted`);
    assert.deepEqual(decM[0].accounts[2], { pubkey: rs1, isSigner: true, isWritable: false }, `${ctxM} rs1 ro signer`);
    assert.deepEqual(decM[0].accounts[3], { pubkey: wn1, isSigner: false, isWritable: true }, `${ctxM} wn1 promoted`);
    assert.deepEqual(decM[1].accounts[1], { pubkey: rs2, isSigner: true, isWritable: false }, `${ctxM} rs2 ro signer`);

    // Multi-sig wire transaction round-trip (5 signatures)!
    const unsignedM = unsignedTransaction(msgM);
    const decUnsM = decodeTransaction(unsignedM);
    assert.equal(decUnsM.signatures.length, 5, `${ctxM} 5 zero sig slots`);
    assert.equal(decUnsM.signatures.every(s => s.every(b => b === 0)), true, `${ctxM} all-zero unsigned`);
    const sigs5 = Array.from({ length: 5 }, () => randBytes(rng, SIGNATURE_BYTES));
    const wireM = encodeTransaction(sigs5, msgM);
    const decWireM = decodeTransaction(wireM);
    assert.deepEqual(decWireM.signatures, sigs5, `${ctxM} 5 signatures preserved`);
    assert.deepEqual(decWireM.message, msgM, `${ctxM} message preserved`);
  }

  // Exact D5 binding refusal matrix & non-shadowed 1232 vs 1233 wire transaction packet boundary!
  const ctxD5 = 'seed=0x501c00ff tag=sol-d5-and-packet-edges';
  const prog = randKey58(rng);
  const gen = randKey58(rng);
  const mnt = randKey58(rng);
  const sel = randOnCurveKey58(rng);
  const buy = randOnCurveKey58(rng);
  const makeBoundInput = (patch = {}) => {
    const t = {
      genesisHash: gen,
      programId: prog,
      orderId: '1'.repeat(64),
      revision: '1',
      seller: sel,
      buyer: buy,
      assetKind: 'spl',
      mint: mnt,
      tokenProgram: SPL_PROGRAM_ID,
      amountBaseUnits: '100',
      privateAgreementHash: '2'.repeat(64),
      capabilitiesHash: '3'.repeat(64),
      sellerNonce: '4'.repeat(64),
      acceptBeforeSeconds: '1000',
      escrowExpirySeconds: '5000',
      ...patch,
    };
    const h = hex(sha256(encodeSolanaTerms(t)));
    return { t, b: { chain: 'solana', networkId: 'sol-local', deploymentId: 'escrow-sol-v1', tradeId: h } };
  };

  // D5: Token-2022, wSOL mints, non-finalized, upgradeable, WRONG_CHAIN, and MAX_SAFE_INTEGER vs +1.
  const t2022 = makeBoundInput({ tokenProgram: SPL_2022_PROGRAM_ID });
  assertCoreFailed(
    bindSolanaTrade(makeSolanaRegistry(prog, gen, mnt), t2022.b, t2022.t),
    'UNSUPPORTED_PROVIDER',
    `${ctxD5} Token-2022 refused`,
  );

  for (const wsol of WRAPPED_SOL_MINTS) {
    const tw = makeBoundInput({ mint: wsol });
    assertCoreFailed(
      bindSolanaTrade(makeSolanaRegistry(prog, gen, wsol), tw.b, tw.t),
      'UNSUPPORTED_PROVIDER',
      `${ctxD5} wSOL ${wsol} refused`,
    );
  }

  const baseSpl = makeBoundInput();
  const confirmedReg = makeSolanaRegistry(prog, gen, mnt, {
    network: { finality: { kind: 'solana-commitment', commitment: 'confirmed' } },
  });
  assertCoreFailed(
    bindSolanaTrade(confirmedReg, baseSpl.b, baseSpl.t),
    'UNSUPPORTED_PROVIDER',
    `${ctxD5} confirmed commitment refused`,
  );
  const upgReg = makeSolanaRegistry(prog, gen, mnt, {
    deployment: {
      runtime: { kind: 'solana-program', programDataSha256: 'a'.repeat(64), upgradeAuthority: sel },
    },
  });
  assertCoreFailed(
    bindSolanaTrade(upgReg, baseSpl.b, baseSpl.t),
    'UNSUPPORTED_PROVIDER',
    `${ctxD5} upgradeable program refused`,
  );
  assertCoreFailed(
    bindSolanaTrade(makeSolanaRegistry(prog, randKey58(rng), mnt), baseSpl.b, baseSpl.t),
    'WRONG_CHAIN',
    `${ctxD5} genesisHash mismatch`,
  );
  assertCoreFailed(
    bindSolanaTrade(makeSolanaRegistry(randKey58(rng), gen, mnt), baseSpl.b, baseSpl.t),
    'WRONG_CHAIN',
    `${ctxD5} programId mismatch`,
  );

  // Native MAX_SAFE_INTEGER (9007199254740991) accepted vs +1 (9007199254740992) LIMIT_EXCEEDED!
  const natOk = makeBoundInput({
    assetKind: 'native',
    mint: null,
    tokenProgram: null,
    amountBaseUnits: String(Number.MAX_SAFE_INTEGER),
  });
  assert.equal(
    bindSolanaTrade(makeSolanaRegistry(prog, gen, mnt), natOk.b, natOk.t).ok,
    true,
    `${ctxD5} native MAX_SAFE_INTEGER ok`,
  );
  const natOver = makeBoundInput({
    assetKind: 'native',
    mint: null,
    tokenProgram: null,
    amountBaseUnits: (BigInt(Number.MAX_SAFE_INTEGER) + 1n).toString(),
  });
  assertCoreFailed(
    bindSolanaTrade(makeSolanaRegistry(prog, gen, mnt), natOver.b, natOver.t),
    'LIMIT_EXCEEDED',
    `${ctxD5} native MAX_SAFE_INTEGER+1 refused`,
  );

  // buyer === SYSTEM_PROGRAM_ID, buyer === escrow PDA, buyer === vault PDA -> INVALID_INPUT!
  const escPda = escrowAddress(prog, sel, '4'.repeat(64)).address;
  const vltPda = vaultAddress(prog, escPda).address;
  const badBuyers = [[SYSTEM_PROGRAM_ID, 'system-program'], [escPda, 'escrow-pda'], [vltPda, 'vault-pda']];
  for (const [badBuyer, label] of badBuyers) {
    const tb = makeBoundInput({ buyer: badBuyer });
    assertCoreFailed(
      bindSolanaTrade(makeSolanaRegistry(prog, gen, mnt), tb.b, tb.t),
      'INVALID_INPUT',
      `${ctxD5} buyer===${label}`,
    );
  }

  // Hostile getter on terms -> 0 invocations!
  let solGetterHits = 0;
  const hostileTerms = { ...baseSpl.t };
  Object.defineProperty(hostileTerms, 'amountBaseUnits', {
    enumerable: true,
    get() { solGetterHits++; return '100'; },
  });
  assertCoreFailed(
    bindSolanaTrade(makeSolanaRegistry(prog, gen, mnt), baseSpl.b, hostileTerms),
    'INVALID_INPUT',
    `${ctxD5} getter terms`,
  );
  assert.equal(solGetterHits, 0, `${ctxD5} zero getter invocations`);

  // Exact MAX_TRANSACTION_BYTES (1232 ok vs 1233 LIMIT_EXCEEDED) & non-shadowed valid 1233B wire decode!
  const bh = randKey58(rng);
  const baseMsg = compileLegacyMessage(sel, [{ programId: prog, accounts: [], data: new Uint8Array(0) }], bh);
  const baseWireLen = unsignedTransaction(baseMsg).length; // 1 + 64 + baseMsg.length
  const targetAdd = MAX_TRANSACTION_BYTES - baseWireLen;
  // compact-u16 length goes from 1 byte (for 0) to 2 bytes (+1 byte overhead) for lengths 128..16383.
  const exactDataLen = targetAdd - 1;
  const exactMsg = compileLegacyMessage(
    sel,
    [{ programId: prog, accounts: [], data: new Uint8Array(exactDataLen).fill(0x55) }],
    bh,
  );
  assert.equal(
    unsignedTransaction(exactMsg).length,
    MAX_TRANSACTION_BYTES,
    `${ctxD5} exact 1232-byte wire tx accepted`,
  );
  assertSolanaThrows(
    () => compileLegacyMessage(
      sel,
      [{ programId: prog, accounts: [], data: new Uint8Array(exactDataLen + 1).fill(0x55) }],
      bh,
    ),
    'LIMIT_EXCEEDED',
    `${ctxD5} exact 1233-byte wire tx refused`,
  );
  // Syntactically valid 1168B legacy message (passes parseLegacyMessage) + 65B sig header = 1233B wire tx!
  const dataLenOff = exactMsg.length - exactDataLen - 2;
  const msg1168 = concatBytes([
    exactMsg.subarray(0, dataLenOff),
    encodeCompactU16(exactDataLen + 1),
    new Uint8Array(exactDataLen + 1).fill(0x55),
  ]);
  assert.equal(parseLegacyMessage(msg1168).instructions[0].data.length, exactDataLen + 1, `${ctxD5} 1168B msg valid`);
  const wire1233 = unsignedTransaction(msg1168);
  assert.equal(wire1233.length, MAX_TRANSACTION_BYTES + 1, `${ctxD5} syntactically valid 1233B wire`);
  assertSolanaThrows(
    () => decodeTransaction(wire1233),
    'INTEGRITY_FAILURE',
    `${ctxD5} decodeTransaction 1233B refused`,
  );

  // Versioned prefix bit 0x80 and trailing byte refused.
  const versioned = exactMsg.slice();
  versioned[0] |= 0x80;
  assertSolanaThrows(() => parseLegacyMessage(versioned), 'INTEGRITY_FAILURE', `${ctxD5} versioned prefix`);
  assertSolanaThrows(
    () => parseLegacyMessage(concatBytes([baseMsg, Uint8Array.of(0)])),
    'INTEGRITY_FAILURE',
    `${ctxD5} trailing byte refused`,
  );
});

test('PBT: sRFC #3 off-chain messages, strict Ed25519, and Solana funding/settlement windows invariants', () => {
  const rng = mulberry32(0x501d0001);

  // 1) sRFC #3 off-chain message bijection + full 18-byte domain/header check + strict Ed25519 verification.
  for (let i = 0; i < 20; i++) {
    const ctx = `seed=0x501d0001 tag=sol-offchain-ed25519 iter=${i}`;
    const skA = randBytes(rng, 32);
    const pkA = ed25519.getPublicKey(skA);
    const skB = randBytes(rng, 32);
    const pkB = ed25519.getPublicKey(skB);
    const signersIn = i % 2 === 0 ? [pkA] : [pkB, pkA];
    const bodyLen = randInt(rng, 1, 120);
    const body = new Uint8Array(bodyLen);
    for (let k = 0; k < bodyLen; k++) {
      body[k] = k % 17 === 0 ? 0x0a : randInt(rng, 0x20, 0x7e);
    }

    const encoded = encodeOffchainMessageV1(signersIn, body);
    assert.deepEqual(encoded.subarray(0, 16), OFFCHAIN_DOMAIN, `${ctx} exact 16-byte signing domain`);
    assert.equal(encoded[16], 1, `${ctx} offchain version=1`);
    assert.equal(encoded[17], signersIn.length, `${ctx} signer count byte`);
    const decoded = decodeOffchainMessageV1(encoded);
    assertDeepFrozen(decoded, `${ctx} decoded frozen`);
    assert.deepEqual(decoded.body, body, `${ctx} body preserved`);
    if (signersIn.length === 2) {
      assert.ok(compareBytes32(decoded.signers[0], decoded.signers[1]) < 0, `${ctx} signers ascending`);
    }

    // Strict Ed25519 signing + batch verification + 1-bit tamper + S+L malleability refusal.
    const sig1 = ed25519.sign(encoded, skA);
    const sig2 = ed25519.sign(body, skA);
    assert.equal(verifyEd25519Strict(sig1, encoded, pkA), true, `${ctx} strict single verify ok`);
    assert.equal(verifyEd25519StrictAll(pkA, [[sig1, encoded], [sig2, body]]), true, `${ctx} batch ok`);

    const badBit = sig1.slice();
    badBit[i % 64] ^= 1;
    assert.equal(verifyEd25519Strict(badBit, encoded, pkA), false, `${ctx} flipped sig bit refused`);
    assert.equal(
      verifyEd25519StrictAll(pkA, [[sig1, encoded], [badBit, encoded]]),
      false,
      `${ctx} batch rejects single bad sig`,
    );

    // S + L malleability check (S < L < 2^253 so S + L fits in 32 bytes).
    const sVal = leToBigInt(sig1.subarray(32, 64));
    const mallSig = concatBytes([sig1.subarray(0, 32), bigIntToLe32(sVal + ED25519_L)]);
    assert.equal(verifyEd25519Strict(mallSig, encoded, pkA), false, `${ctx} S+L scalar refused`);
  }

  // Off-chain decode/encode bounds (1232 ok vs 1233 LIMIT_EXCEEDED), bad domain, non-ASCII body,
  // lying Uint8Array subclass, and NON-SHADOWED small-order + mixed-order torsion Ed25519 forgeries!
  const ctxOff = 'seed=0x501d00ff tag=sol-offchain-edges';
  const k1 = new Uint8Array(32).fill(1);
  const k2 = new Uint8Array(32).fill(2);
  const maxBody1 = MAX_OFFCHAIN_MESSAGE_BYTES - 18 - 32;
  assert.equal(
    encodeOffchainMessageV1([k1], new Uint8Array(maxBody1).fill(0x41)).length,
    MAX_OFFCHAIN_MESSAGE_BYTES,
    `${ctxOff} exact 1232 accepted`,
  );
  assertSolanaThrows(
    () => encodeOffchainMessageV1([k1], new Uint8Array(maxBody1 + 1).fill(0x41)),
    'LIMIT_EXCEEDED',
    `${ctxOff} exact 1233 refused`,
  );
  assertSolanaThrows(
    () => decodeOffchainMessageV1(new Uint8Array(MAX_OFFCHAIN_MESSAGE_BYTES + 1)),
    'LIMIT_EXCEEDED',
    `${ctxOff} decode 1233 LIMIT_EXCEEDED`,
  );
  class LyingOffchainBytes extends Uint8Array {
    get length() { return 60; }
  }
  assertSolanaThrows(
    () => decodeOffchainMessageV1(new LyingOffchainBytes(MAX_OFFCHAIN_MESSAGE_BYTES + 1)),
    'LIMIT_EXCEEDED',
    `${ctxOff} lying length subclass caught via intrinsic byteLength`,
  );
  const validTwo = encodeOffchainMessageV1([k1, k2], utf8.encode('ok'));
  const badDom = validTwo.slice();
  badDom[15] ^= 1;
  assertSolanaThrows(() => decodeOffchainMessageV1(badDom), 'INVALID_INPUT', `${ctxOff} bad domain`);
  for (const badByte of [0x00, 0x0d, 0x7f, 0x80]) {
    const badBody = validTwo.slice();
    badBody[badBody.length - 1] = badByte;
    assertSolanaThrows(
      () => decodeOffchainMessageV1(badBody),
      'INVALID_INPUT',
      `${ctxOff} non-profile body 0x${badByte.toString(16)}`,
    );
  }
  const unsorted = validTwo.slice();
  unsorted.set(k2, 18);
  unsorted.set(k1, 50);
  assertSolanaThrows(() => decodeOffchainMessageV1(unsorted), 'INVALID_INPUT', `${ctxOff} unsorted signers`);
  const badVer = validTwo.slice();
  badVer[16] = 2;
  assertSolanaThrows(() => decodeOffchainMessageV1(badVer), 'UNSUPPORTED_VERSION', `${ctxOff} version 2`);

  // Non-shadowed small-order forgery (isolates A.isSmallOrder() at offchain.ts:106):
  // R = [1]B (prime-order, !R.isSmallOrder()), S = 1, A = identity [1, 0...0] -> [1]B === R + [k]0 holds!
  const idPoint = bigIntToLe32(1n);
  const baseBytes = ed25519.Point.BASE.toBytes();
  const smallOrderSig = concatBytes([baseBytes, bigIntToLe32(1n)]);
  const forgeMsg = utf8.encode('small-order-isolation');
  const kId = leToBigInt(sha512(concatBytes([baseBytes, idPoint, forgeMsg]))) % ED25519_L;
  const ptR = ed25519.Point.fromBytes(baseBytes, false);
  const ptId = ed25519.Point.fromBytes(idPoint, false);
  assert.equal(ptR.isSmallOrder(), false, `${ctxOff} R is prime-order`);
  assert.equal(
    ed25519.Point.BASE.multiplyUnsafe(1n).equals(ptR.add(ptId.multiplyUnsafe(kId))),
    true,
    `${ctxOff} algebraic equation [S]B = R + [k]A holds for identity A`,
  );
  assert.equal(verifyEd25519Strict(smallOrderSig, forgeMsg, idPoint), false, `${ctxOff} small-order A refused`);

  // Non-shadowed mixed-order torsion key A = P + T (isolates !A.isTorsionFree() at offchain.ts:106):
  // T = (0, p - 1) has order 2; A = [a]B + T has !A.isSmallOrder() && !A.isTorsionFree().
  // Find message where k is even so [k]T = 0 -> [S]B === R + [k]A holds AND R is prime-order!
  const order2T = ed25519.Point.fromBytes(bigIntToLe32(ED25519_P - 1n), false);
  const privA = 0x123456789abcdef123456789abcdef123456789abcdef123456789abcdef1234n % ED25519_L;
  const nonceR = 0x0fedcba987654321fedcba987654321fedcba987654321fedcba987654321001n % ED25519_L;
  const ptA = ed25519.Point.BASE.multiplyUnsafe(privA).add(order2T);
  const aMixedBytes = ptA.toBytes();
  assert.equal(ptA.isSmallOrder(), false, `${ctxOff} mixed A is not small-order`);
  assert.equal(ptA.isTorsionFree(), false, `${ctxOff} mixed A has torsion component`);
  const ptRMix = ed25519.Point.BASE.multiplyUnsafe(nonceR);
  const rMixBytes = ptRMix.toBytes();
  let mixMsg = null;
  let kMix = 1n;
  for (let probe = 0; probe < 64; probe++) {
    const candidate = utf8.encode(`torsion-probe-${probe}`);
    const kVal = leToBigInt(sha512(concatBytes([rMixBytes, aMixedBytes, candidate]))) % ED25519_L;
    if ((kVal & 1n) === 0n) { mixMsg = candidate; kMix = kVal; break; }
  }
  assert.notEqual(mixMsg, null, `${ctxOff} found even-k message`);
  const sMix = (nonceR + kMix * privA) % ED25519_L;
  const mixSig = concatBytes([rMixBytes, bigIntToLe32(sMix)]);
  assert.equal(
    ed25519.Point.BASE.multiplyUnsafe(sMix).equals(ptRMix.add(ptA.multiplyUnsafe(kMix))),
    true,
    `${ctxOff} algebraic equation holds for mixed-order A`,
  );
  assert.equal(verifyEd25519Strict(mixSig, mixMsg, aMixedBytes), false, `${ctxOff} mixed-order torsion A refused`);

  // 2) Solana fundingWindow & settlementWindow algebraic oracle across 100 trials + exact edges.
  const MIN_ESCROW = 1800n;
  const MAX_ESCROW = 604_800n;
  const fundingOracleAt = (accept, expiry, t) => {
    if (t > U64_MAX || t >= accept) return 'acceptance-expired';
    if (expiry < t + MIN_ESCROW || expiry - t > MAX_ESCROW) return 'deadline-out-of-range';
    return 'open';
  };
  const winCounts = { open: 0, 'acceptance-expired': 0, 'deadline-out-of-range': 0 };
  const setCounts = { releaseOnly: 0, refundOnly: 0, neither: 0 };

  for (let i = 0; i < 100; i++) {
    const ctxW = `seed=0x501d0001 tag=sol-window iter=${i}`;
    const now = BigInt(randInt(rng, 100_000, 5_000_000));
    const margin = BigInt(randInt(rng, 0, 3600));
    const accept = now + BigInt(randInt(rng, -500, 8000));
    const expiry = now + BigInt(randInt(rng, 0, 900_000));

    const first = fundingOracleAt(accept, expiry, now);
    const expectedFunding = first !== 'open' ? first : fundingOracleAt(accept, expiry, now + margin);
    const resF = fundingWindow(accept.toString(), expiry.toString(), now.toString(), margin.toString());
    assert.equal(resF.ok, true, `${ctxW} fundingWindow ok`);
    assert.equal(resF.value, expectedFunding, `${ctxW} fundingWindow matches algebraic oracle`);
    winCounts[expectedFunding]++;

    const relMargin = BigInt(randInt(rng, 0, 604_800));
    const deadline = now + BigInt(randInt(rng, -50_000, 700_000));
    const resS = settlementWindow(deadline.toString(), now.toString(), relMargin.toString());
    assert.equal(resS.ok, true, `${ctxW} settlementWindow ok`);
    assertDeepFrozen(resS.value, `${ctxW} settlementWindow frozen`);
    const expRel = now + relMargin < deadline;
    const expRef = now >= deadline;
    assert.equal(resS.value.releaseOpen, expRel, `${ctxW} releaseOpen oracle`);
    assert.equal(resS.value.refundOpen, expRef, `${ctxW} refundOpen oracle`);
    assert.equal(resS.value.releaseOpen && resS.value.refundOpen, false, `${ctxW} mutual exclusion`);
    if (expRel) setCounts.releaseOnly++;
    else if (expRef) setCounts.refundOnly++;
    else setCounts.neither++;
  }
  assert.ok(winCounts.open >= 15, `seed=0x501d0001 tag=sol-window-cov open=${winCounts.open}`);
  assert.ok(
    winCounts['acceptance-expired'] >= 15,
    `seed=0x501d0001 tag=sol-window-cov expired=${winCounts['acceptance-expired']}`,
  );
  assert.ok(
    winCounts['deadline-out-of-range'] >= 15,
    `seed=0x501d0001 tag=sol-window-cov range=${winCounts['deadline-out-of-range']}`,
  );
  assert.ok(
    setCounts.releaseOnly >= 15 && setCounts.refundOnly >= 5 && setCounts.neither >= 15,
    `seed=0x501d0001 tag=sol-window-cov set=${JSON.stringify(setCounts)}`,
  );

  // Exact margin boundaries, U64_MAX overflow, and exact 1800/604800 endpoints!
  const ctxWe = 'seed=0x501d00fe tag=sol-window-edges';
  assert.equal(
    fundingWindow('10000', '11800', '9999', '1').value,
    'acceptance-expired',
    `${ctxWe} now+slack===accept expired`,
  );
  assert.equal(fundingWindow('10001', '11800', '10000', '0').value, 'open', `${ctxWe} exact 1800s min open`);
  assert.equal(
    fundingWindow('10001', '11799', '10000', '0').value,
    'deadline-out-of-range',
    `${ctxWe} 1799s out of range`,
  );
  assert.equal(
    fundingWindow('10001', String(10000 + 604_800), '10000', '0').value,
    'open',
    `${ctxWe} exact 604800s max open`,
  );
  assert.equal(
    fundingWindow('10001', String(10000 + 604_801), '10000', '0').value,
    'deadline-out-of-range',
    `${ctxWe} 604801s out of range`,
  );
  assert.equal(
    fundingWindow(U64_MAX.toString(), U64_MAX.toString(), (U64_MAX - 1800n).toString(), '1801').value,
    'acceptance-expired',
    `${ctxWe} u64 overflow in now+slack reaches window.ts:23`,
  );
  assert.equal(fundingWindow('10000', '20000', '5000', '3600').ok, true, `${ctxWe} submitMargin=3600 ok`);
  assertCoreFailed(
    fundingWindow('10000', '20000', '5000', '3601'),
    'INVALID_INPUT',
    `${ctxWe} submitMargin=3601 refused`,
  );
  assert.equal(settlementWindow('1000000', '100000', '604800').ok, true, `${ctxWe} releaseMargin=604800 ok`);
  assertCoreFailed(
    settlementWindow('1000000', '100000', '604801'),
    'INVALID_INPUT',
    `${ctxWe} releaseMargin=604801 refused`,
  );
  assert.deepEqual(
    settlementWindow('1000', '1000', '0').value,
    { releaseOpen: false, refundOpen: true },
    `${ctxWe} exact deadline opens refund and closes release`,
  );
  assert.deepEqual(
    settlementWindow('1000', '999', '0').value,
    { releaseOpen: true, refundOpen: false },
    `${ctxWe} deadline-1 with 0 margin opens release only`,
  );
});
