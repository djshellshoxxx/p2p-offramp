import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  MAX_ESCROW_SECONDS,
  MAX_INSTRUCTIONS_BYTES,
  MAX_PRIVATE_AGREEMENT_BYTES,
  MIN_ESCROW_SECONDS,
  TermsError,
  checkFundingWindow,
  encodeCapabilities,
  encodePrivateAgreement,
  encodeSolanaTerms,
  sha256Hex,
} from '../src/trade-terms.ts';
import {
  MAX_TERMS_REVIEW_BYTES,
  TERMS_REVIEW_FORMAT,
  reviewTermsBytes,
  reviewTermsDocument,
} from '../src/terms-review.ts';
import { buildTradeDraftDocument, draftDefaultsFromReviewed } from '../src/trade-draft.ts';
import { RegistryService } from '../src/registry.ts';

const U64_MAX = (1n << 64n) - 1n;
const U128_MAX = (1n << 128n) - 1n;
const U256_MAX = (1n << 256n) - 1n;
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const utf8 = new TextEncoder();
const utf8Fatal = new TextDecoder('utf-8', { fatal: true });
const UTF8_CHOICES = ['a', 'Z', '0', ' ', '-', '\u00e9', '\u20ac', '\u{1F600}'].map(ch => [ch, utf8.encode(ch).byteLength]);

const registryBytes = new Uint8Array(
  await readFile(new URL('./fixtures/local-evm-scenario/registry.json', import.meta.url)),
);
const registry = new RegistryService();
{
  const digest = createHash('sha256').update(registryBytes).digest('hex');
  const loaded = await registry.load(registryBytes, digest);
  assert.equal(loaded.ok, true);
}

const nodeSha256 = async bytes => {
  const digest = createHash('sha256').update(bytes).digest();
  return digest.buffer.slice(digest.byteOffset, digest.byteOffset + 32);
};
const syncSha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');

/** Deterministic Mulberry32 seeded PRNG (no Math.random or clock dependency). */
function createPrng(seed) {
  let state = seed >>> 0;
  const nextU32 = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  const nextInt = (min, max) => min + (nextU32() % (max - min + 1));
  const pick = list => list[nextU32() % list.length];
  const bytes = length => {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++) out[i] = nextU32() & 0xff;
    return out;
  };
  const hex = byteLen => Array.from(bytes(byteLen), b => b.toString(16).padStart(2, '0')).join('');
  const nonzeroAddress = () => {
    const b = bytes(20);
    if (b.every(v => v === 0)) b[19] = 1;
    return `0x${Array.from(b, v => v.toString(16).padStart(2, '0')).join('')}`;
  };
  const bigUint = max => {
    const mode = nextInt(0, 7);
    if (mode === 0) return 0n;
    if (mode === 1) return 1n;
    if (mode === 2) return max;
    if (mode === 3) return max - 1n;
    const bitWidth = max.toString(2).length;
    const chunks = Math.ceil(bitWidth / 32);
    let value = 0n;
    for (let i = 0; i < chunks; i++) value = (value << 32n) | BigInt(nextU32());
    return value % (max + 1n);
  };
  const shuffle = items => {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = nextInt(0, i);
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  };
  return { nextU32, nextInt, pick, bytes, hex, nonzeroAddress, bigUint, shuffle };
}

function encodeBase58(bytes) {
  let leading = 0;
  while (leading < bytes.length && bytes[leading] === 0) leading++;
  let value = 0n;
  for (let i = leading; i < bytes.length; i++) value = (value << 8n) | BigInt(bytes[i]);
  let digits = '';
  while (value > 0n) {
    digits = BASE58[Number(value % 58n)] + digits;
    value /= 58n;
  }
  return '1'.repeat(leading) + digits;
}

function decodeBase58(text) {
  let value = 0n;
  for (const ch of text) {
    const idx = BASE58.indexOf(ch);
    assert.ok(idx >= 0);
    value = value * 58n + BigInt(idx);
  }
  const leading = text.length - text.replace(/^1+/, '').length;
  const hex = value === 0n ? '' : value.toString(16).padStart(2, '0');
  const paddedHex = hex.length % 2 === 1 ? `0${hex}` : hex;
  const body = paddedHex ? Uint8Array.from(paddedHex.match(/../g), p => parseInt(p, 16)) : new Uint8Array(0);
  const out = new Uint8Array(leading + body.length);
  out.set(body, leading);
  return out;
}

function randomValidUtf8(rng, maxBytes) {
  let out = '';
  let byteCount = 0;
  const target = rng.nextInt(0, maxBytes);
  while (byteCount < target) {
    const [ch, len] = rng.pick(UTF8_CHOICES);
    if (byteCount + len > maxBytes) break;
    out += ch;
    byteCount += len;
  }
  return out;
}

function randomCapabilities(rng, maxCount = 8) {
  const count = rng.nextInt(0, maxCount);
  const ids = new Set();
  while (ids.size < count) {
    const len = rng.nextInt(1, 16);
    let id = '';
    for (let i = 0; i < len; i++) id += String.fromCharCode(rng.nextInt(0x21, 0x7e));
    ids.add(id);
  }
  return [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map(id => ({
    id,
    version: randomValidUtf8(rng, 24) || '1',
    policyHash: rng.hex(32),
  }));
}

function shuffleKeys(rng, obj) {
  const out = {};
  for (const key of rng.shuffle(Object.keys(obj))) out[key] = obj[key];
  return out;
}

/** Inverse decoder for encodePrivateAgreement to verify structural roundtrip. */
function decodePrivateAgreementBytes(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  const readBytes = n => {
    assert.ok(pos + n <= bytes.byteLength, 'truncated bytes');
    const slice = bytes.subarray(pos, pos + n);
    pos += n;
    return slice;
  };
  const readU32 = () => {
    assert.ok(pos + 4 <= bytes.byteLength);
    const v = view.getUint32(pos, false);
    pos += 4;
    return v;
  };
  const readLenBytes = () => readBytes(readU32());
  const readBigUint = byteCount => {
    let v = 0n;
    for (const b of readBytes(byteCount)) v = (v << 8n) | BigInt(b);
    return v;
  };
  const prefix = utf8Fatal.decode(readBytes(33));
  assert.equal(prefix, 'p2p-offramp/private-agreement/v1\0');
  const v = readBytes(1)[0];
  const orderId = utf8Fatal.decode(readLenBytes());
  const revision = readBigUint(8).toString();
  const fiatCurrency = utf8Fatal.decode(readLenBytes());
  const fiatMinorUnits = readBigUint(16).toString();
  const fiatScale = readBytes(1)[0];
  const paymentInstructions = utf8Fatal.decode(readLenBytes());
  const capCount = readBytes(1)[0];
  const capabilities = [];
  for (let i = 0; i < capCount; i++) {
    capabilities.push({
      id: utf8Fatal.decode(readLenBytes()),
      version: utf8Fatal.decode(readLenBytes()),
      policyHash: utf8Fatal.decode(readLenBytes()),
    });
  }
  const agreementSalt = Buffer.from(readBytes(32)).toString('hex');
  assert.equal(pos, bytes.byteLength, 'trailing bytes');
  return {
    v,
    orderId,
    revision,
    fiatCurrency,
    fiatMinorUnits,
    fiatScale,
    paymentInstructions,
    capabilities,
    agreementSalt,
  };
}

/** Inverse decoder for encodeSolanaTerms to verify structural roundtrip. */
function decodeSolanaTermsBytes(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  const readBytes = n => {
    assert.ok(pos + n <= bytes.byteLength);
    const slice = bytes.subarray(pos, pos + n);
    pos += n;
    return slice;
  };
  const readLeU64 = () => {
    assert.ok(pos + 8 <= bytes.byteLength);
    const v = view.getBigUint64(pos, true);
    pos += 8;
    return v.toString();
  };
  const prefix = utf8Fatal.decode(readBytes(28));
  assert.equal(prefix, 'p2p-offramp/solana/basic/v1\0');
  const genesisHash = encodeBase58(readBytes(32));
  const programId = encodeBase58(readBytes(32));
  const orderId = Buffer.from(readBytes(32)).toString('hex');
  const seller = encodeBase58(readBytes(32));
  const buyer = encodeBase58(readBytes(32));
  const mintBytes = readBytes(32);
  const tokenProgramBytes = readBytes(32);
  const privateAgreementHash = Buffer.from(readBytes(32)).toString('hex');
  const capabilitiesHash = Buffer.from(readBytes(32)).toString('hex');
  const sellerNonce = Buffer.from(readBytes(32)).toString('hex');
  const version = readBytes(1)[0];
  const revision = readLeU64();
  const kind = readBytes(1)[0];
  const amountBaseUnits = readLeU64();
  const acceptBeforeSeconds = readLeU64();
  const escrowExpirySeconds = readLeU64();
  const mode = readBytes(1)[0];
  assert.equal(pos, bytes.byteLength);
  assert.equal(version, 1);
  assert.equal(mode, 0);
  return {
    genesisHash,
    programId,
    orderId,
    seller,
    buyer,
    assetKind: kind === 0 ? 'native' : 'spl',
    mint: kind === 0 ? null : encodeBase58(mintBytes),
    tokenProgram: kind === 0 ? null : encodeBase58(tokenProgramBytes),
    mintZero: mintBytes.every(b => b === 0),
    tokenProgramZero: tokenProgramBytes.every(b => b === 0),
    privateAgreementHash,
    capabilitiesHash,
    sellerNonce,
    revision,
    amountBaseUnits,
    acceptBeforeSeconds,
    escrowExpirySeconds,
  };
}

test('fuzz: encodePrivateAgreement & encodeCapabilities roundtrip, key-order invariance, and sha256 stability', async () => {
  const rng = createPrng(0x51a9c0de);
  for (let i = 0; i < 32; i++) {
    const revision = (rng.bigUint(U64_MAX - 1n) + 1n).toString();
    const fiatMinorUnits = (rng.bigUint(U128_MAX - 1n) + 1n).toString();
    const fiatCurrency = String.fromCharCode(rng.nextInt(65, 90), rng.nextInt(65, 90), rng.nextInt(65, 90));
    const fiatScale = rng.nextInt(0, 6);
    const capabilities = randomCapabilities(rng, 8);
    const maxInst = i % 32 === 0 ? MAX_INSTRUCTIONS_BYTES : 128;
    const agreement = {
      v: 1,
      orderId: rng.hex(32),
      revision,
      fiatCurrency,
      fiatMinorUnits,
      fiatScale,
      paymentInstructions: randomValidUtf8(rng, maxInst),
      capabilities,
      agreementSalt: rng.hex(32),
    };
    const encoded = encodePrivateAgreement(agreement);
    assert.ok(encoded.byteLength <= MAX_PRIVATE_AGREEMENT_BYTES);
    assert.deepEqual(decodePrivateAgreementBytes(encoded), agreement);

    const shuffled = shuffleKeys(rng, {
      ...agreement,
      capabilities: agreement.capabilities.map(c => shuffleKeys(rng, c)),
    });
    const reEncoded = encodePrivateAgreement(shuffled);
    assert.deepEqual(reEncoded, encoded);
    assert.equal(await sha256Hex(encoded, nodeSha256), syncSha256Hex(reEncoded));

    const capBytes = encodeCapabilities(capabilities);
    assert.deepEqual(encodeCapabilities(agreement.capabilities.map(c => shuffleKeys(rng, c))), capBytes);
    assert.equal(await sha256Hex(capBytes, nodeSha256), syncSha256Hex(capBytes));
    if (i < 8) {
      assert.equal(await sha256Hex(encoded), syncSha256Hex(encoded));
    }
  }
});

test('fuzz: financial & canonical numeric boundaries, currency codes, fiatScale, lone surrogates, and oversized text', () => {
  const rng = createPrng(0xbad1dea);
  const base = () => ({
    v: 1,
    orderId: rng.hex(32),
    revision: '1',
    fiatCurrency: 'USD',
    fiatMinorUnits: '100',
    fiatScale: 2,
    paymentInstructions: 'note',
    capabilities: [],
    agreementSalt: rng.hex(32),
  });
  const expectTermsError = (fn, code = 'INVALID_INPUT') => {
    assert.throws(fn, err => err instanceof TermsError && err.code === code);
  };

  for (let i = 0; i < 128; i++) {
    const b = base();
    const badAmounts = [
      '0', '-1', '-0', '01', '00', '+1', ' 1', '1 ', '1.0', '1.5', '1e3', '1e+3', '0x10',
      '1_000', '', 'abc', 100, null, undefined,
      (U128_MAX + 1n).toString(),
      (U128_MAX + 12345n).toString(),
      `9${'0'.repeat(45)}`,
    ];
    expectTermsError(() => encodePrivateAgreement({ ...b, fiatMinorUnits: rng.pick(badAmounts) }));

    const badRevisions = [
      '0', '-1', '01', '1.0', '+1', ' 1', '1 ', '1e2', 1, null,
      (U64_MAX + 1n).toString(),
      (U64_MAX + 999n).toString(),
    ];
    expectTermsError(() => encodePrivateAgreement({ ...b, revision: rng.pick(badRevisions) }));

    const badScales = [-1, -0.5, 7, 8, 1.5, NaN, Infinity, -Infinity, '2', null, undefined];
    expectTermsError(() => encodePrivateAgreement({ ...b, fiatScale: rng.pick(badScales) }));

    const badCurrencies = [
      'usd', 'Usd', 'uSD', 'US', 'USDA', 'US1', 'U$D', '123', '   ', 'US ', ' USD', '', '\u00c9UR', 123,
    ];
    expectTermsError(() => encodePrivateAgreement({ ...b, fiatCurrency: rng.pick(badCurrencies) }));

    // Lone surrogates embedded at randomized offsets
    const prefix = randomValidUtf8(rng, 24);
    const suffix = randomValidUtf8(rng, 24);
    const surrogate = rng.nextInt(0, 1) === 0
      ? String.fromCharCode(rng.nextInt(0xd800, 0xdbff))
      : String.fromCharCode(rng.nextInt(0xdc00, 0xdfff));
    expectTermsError(() => encodePrivateAgreement({ ...b, paymentInstructions: prefix + surrogate + suffix }));
  }

  // Exact byte limits for paymentInstructions & capabilities
  assert.ok(encodePrivateAgreement({ ...base(), paymentInstructions: 'a'.repeat(MAX_INSTRUCTIONS_BYTES) }).byteLength > MAX_INSTRUCTIONS_BYTES);
  expectTermsError(() => encodePrivateAgreement({ ...base(), paymentInstructions: 'a'.repeat(MAX_INSTRUCTIONS_BYTES + 1) }), 'LIMIT_EXCEEDED');
  expectTermsError(() => encodePrivateAgreement({ ...base(), paymentInstructions: '\u20ac'.repeat(1366) }), 'LIMIT_EXCEEDED');
  expectTermsError(() => encodePrivateAgreement({ ...base(), paymentInstructions: '\u{1F600}'.repeat(1025) }), 'LIMIT_EXCEEDED');
  expectTermsError(() => encodePrivateAgreement({ ...base(), v: 2 }), 'UNSUPPORTED_VERSION');
});

test('fuzz: encodeSolanaTerms roundtrips native/spl keys and rejects malformed keys, role equality, and U64 overflow', () => {
  const rng = createPrng(0x501a4a);
  const altKey = encodeBase58(Uint8Array.from({ length: 32 }, (_, idx) => (idx === 31 ? 255 : 1)));
  for (let i = 0; i < 48; i++) {
    const zeroPrefixCount = i % 8 === 0 ? rng.nextInt(1, 4) : 0;
    const mkKeyBytes = () => {
      const b = rng.bytes(32);
      for (let z = 0; z < zeroPrefixCount; z++) b[z] = 0;
      if (b.every(x => x === 0)) b[31] = 1;
      return b;
    };
    const genesis = encodeBase58(mkKeyBytes());
    const program = encodeBase58(mkKeyBytes());
    const seller = encodeBase58(mkKeyBytes());
    let buyer = encodeBase58(mkKeyBytes());
    if (buyer === seller) buyer = altKey;
    const isSpl = i % 2 === 1;
    const mint = isSpl ? encodeBase58(mkKeyBytes()) : null;
    const tokenProgram = isSpl ? encodeBase58(mkKeyBytes()) : null;
    const input = {
      genesisHash: genesis,
      programId: program,
      orderId: rng.hex(32),
      seller,
      buyer,
      assetKind: isSpl ? 'spl' : 'native',
      mint,
      tokenProgram,
      privateAgreementHash: rng.hex(32),
      capabilitiesHash: rng.hex(32),
      sellerNonce: rng.hex(32),
      revision: (rng.bigUint(U64_MAX - 1n) + 1n).toString(),
      amountBaseUnits: (rng.bigUint(U64_MAX - 1n) + 1n).toString(),
      acceptBeforeSeconds: rng.bigUint(U64_MAX).toString(),
      escrowExpirySeconds: rng.bigUint(U64_MAX).toString(),
    };
    const encoded = encodeSolanaTerms(input);
    assert.equal(encoded.byteLength, 383);
    const decoded = decodeSolanaTermsBytes(encoded);
    assert.deepEqual(
      { ...decoded, mintZero: undefined, tokenProgramZero: undefined },
      { ...input, mintZero: undefined, tokenProgramZero: undefined },
    );
    if (!isSpl) {
      assert.equal(decoded.mintZero, true);
      assert.equal(decoded.tokenProgramZero, true);
    }
    assert.equal(decodeBase58(seller).length, 32);

    // Rejections
    assert.throws(() => encodeSolanaTerms({ ...input, buyer: seller }), err => err instanceof TermsError && err.code === 'INVALID_INPUT');
    assert.throws(() => encodeSolanaTerms({ ...input, amountBaseUnits: '0' }), err => err instanceof TermsError && err.code === 'INVALID_INPUT');
    assert.throws(() => encodeSolanaTerms({ ...input, amountBaseUnits: (U64_MAX + 1n).toString() }), err => err instanceof TermsError && err.code === 'INVALID_INPUT');
    assert.throws(() => encodeSolanaTerms({ ...input, seller: `0${seller.slice(1)}` }), err => err instanceof TermsError && err.code === 'INVALID_INPUT');
    assert.throws(() => encodeSolanaTerms({ ...input, seller: `1${seller}` }), err => err instanceof TermsError && err.code === 'INVALID_INPUT');
    if (isSpl) {
      assert.throws(() => encodeSolanaTerms({ ...input, mint: null }), err => err instanceof TermsError && err.code === 'INVALID_INPUT');
    } else {
      assert.throws(() => encodeSolanaTerms({ ...input, mint: genesis }), err => err instanceof TermsError && err.code === 'INVALID_INPUT');
    }
  }
});

test('fuzz: checkFundingWindow and reviewTermsDocument share exact clock-window boundary invariants', async () => {
  const rng = createPrng(0xc10c4);
  const minWindow = BigInt(MIN_ESCROW_SECONDS);
  const maxWindow = BigInt(MAX_ESCROW_SECONDS);

  const draftRes = await buildTradeDraftDocument(
    registry,
    {
      networkId: 'local-evm',
      deploymentId: 'escrow-local-v1',
      assetId: 'native',
      amountBaseUnits: '1000',
      fiatCurrency: 'USD',
      fiatMinorUnits: '500',
      fiatScale: 2,
      seller: `0x${'11'.repeat(20)}`,
      buyer: `0x${'22'.repeat(20)}`,
      paymentInstructions: 'ok',
      acceptBeforeSeconds: '2000',
      escrowExpirySeconds: '4000',
    },
    { nowSeconds: () => 100n, isCurrent: () => true, sha256: nodeSha256 },
  );
  assert.equal(draftRes.ok, true);
  const templateDoc = JSON.parse(utf8Fatal.decode(draftRes.bytes));

  for (let i = 0; i < 256; i++) {
    const now = i % 16 === 0
      ? rng.pick([0n, 1n, U64_MAX - maxWindow, U64_MAX - minWindow, U64_MAX - 1n, U64_MAX])
      : rng.bigUint(U64_MAX - maxWindow - 10n);
    const acceptOffset = rng.pick([-1n, 0n, 1n, 2n, 100n, 100000n]);
    const accept = now + acceptOffset < 0n ? 0n : (now + acceptOffset > U64_MAX ? U64_MAX : now + acceptOffset);
    const expiryOffset = rng.pick([
      0n, minWindow - 1n, minWindow, minWindow + 1n,
      maxWindow - 1n, maxWindow, maxWindow + 1n, 50000n,
    ]);
    const expiry = now + expiryOffset > U64_MAX ? U64_MAX : now + expiryOffset;

    const sAccept = accept.toString();
    const sExpiry = expiry.toString();
    const sNow = now.toString();

    const shouldPass = now < accept && expiry >= now + minWindow && expiry <= now + maxWindow;
    if (shouldPass) {
      checkFundingWindow(sAccept, sExpiry, sNow);
    } else if (now >= accept) {
      assert.throws(() => checkFundingWindow(sAccept, sExpiry, sNow), err => err instanceof TermsError && err.code === 'EXPIRED');
    } else {
      assert.throws(() => checkFundingWindow(sAccept, sExpiry, sNow), err => err instanceof TermsError && err.code === 'INVALID_INPUT');
    }

    if (i < 64) {
      const earliest = expiry > maxWindow ? expiry - maxWindow : 0n;
      const latest = accept === 0n ? -1n : (accept - 1n < expiry - minWindow ? accept - 1n : expiry - minWindow);
      const expectedFundable = earliest <= latest;
      const doc = {
        format: TERMS_REVIEW_FORMAT,
        terms: { ...templateDoc.terms, acceptBeforeSeconds: sAccept, escrowExpirySeconds: sExpiry },
        privateAgreement: templateDoc.privateAgreement,
      };
      const reviewed = await reviewTermsDocument(registry, doc, nodeSha256);
      if (expectedFundable) {
        assert.equal(reviewed.ok, true, `expected fundable for accept=${sAccept}, expiry=${sExpiry}`);
        checkFundingWindow(sAccept, sExpiry, earliest.toString());
        checkFundingWindow(sAccept, sExpiry, latest.toString());
      } else {
        assert.equal(reviewed.ok, false);
        assert.equal(reviewed.code, 'UNFUNDABLE_WINDOW');
        for (const probe of [0n, earliest, accept > 0n ? accept - 1n : 0n, expiry >= minWindow ? expiry - minWindow : 0n]) {
          assert.throws(() => checkFundingWindow(sAccept, sExpiry, probe.toString()), TermsError);
        }
      }
    }
  }
});

test('fuzz: buildTradeDraftDocument -> reviewTermsBytes -> draftDefaultsFromReviewed roundtrip and privacy isolation', async () => {
  const rng = createPrng(0xd4af7);
  for (let i = 0; i < 24; i++) {
    const isNative = i % 2 === 0;
    const now = rng.bigUint(1n << 40n);
    const accept = now + BigInt(rng.nextInt(1, 50_000));
    const expiry = now + BigInt(rng.nextInt(MIN_ESCROW_SECONDS, MAX_ESCROW_SECONDS));
    const seller = rng.nonzeroAddress();
    let buyer = rng.nonzeroAddress();
    if (buyer === seller) buyer = `0x${seller.slice(2, 40)}${seller.endsWith('00') ? '01' : '00'}`;
    const amountBaseUnits = (rng.bigUint(U256_MAX - 1n) + 1n).toString();
    const fiatMinorUnits = (rng.bigUint(U128_MAX - 1n) + 1n).toString();
    const fiatCurrency = String.fromCharCode(rng.nextInt(65, 90), rng.nextInt(65, 90), rng.nextInt(65, 90));
    const fiatScale = rng.nextInt(0, 6);
    const paymentInstructions = randomValidUtf8(rng, i % 16 === 0 ? MAX_INSTRUCTIONS_BYTES : 200);
    const assetId = isNative ? 'native' : 'test-usd';
    const input = {
      networkId: 'local-evm',
      deploymentId: 'escrow-local-v1',
      assetId,
      amountBaseUnits,
      fiatCurrency,
      fiatMinorUnits,
      fiatScale,
      seller,
      buyer,
      paymentInstructions,
      acceptBeforeSeconds: accept.toString(),
      escrowExpirySeconds: expiry.toString(),
    };

    const built = await buildTradeDraftDocument(registry, input, {
      nowSeconds: () => now,
      isCurrent: () => true,
      randomBytes: () => rng.bytes(32),
      sha256: nodeSha256,
    });
    assert.equal(built.ok, true, `draft build failed: ${JSON.stringify(built)}`);
    assert.ok(built.bytes.byteLength <= MAX_TERMS_REVIEW_BYTES);

    const reviewed = await reviewTermsBytes(registry, built.bytes, nodeSha256);
    assert.equal(reviewed.ok, true, `review failed: ${JSON.stringify(reviewed)}`);
    assert.equal(reviewed.value.asset.id, assetId);
    assert.equal(reviewed.value.asset.address, isNative ? null : '0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a');
    assert.equal(reviewed.value.amountBaseUnits, amountBaseUnits);
    assert.equal(reviewed.value.seller, seller);
    assert.equal(reviewed.value.buyer, buyer);
    assert.equal(reviewed.value.agreement.fiatCurrency, fiatCurrency);
    assert.equal(reviewed.value.agreement.fiatMinorUnits, fiatMinorUnits);
    assert.equal(reviewed.value.agreement.fiatScale, fiatScale);
    assert.equal(reviewed.value.agreement.paymentInstructions, paymentInstructions);
    assert.deepEqual(reviewed.value.unsupportedCapabilities, []);

    const defaults = draftDefaultsFromReviewed(reviewed.value);
    assert.deepEqual(defaults, {
      networkId: 'local-evm',
      deploymentId: 'escrow-local-v1',
      assetId,
      amountBaseUnits,
      fiatCurrency,
      fiatMinorUnits,
      fiatScale,
    });
    assert.deepEqual(Object.keys(defaults).sort(), [
      'amountBaseUnits',
      'assetId',
      'deploymentId',
      'fiatCurrency',
      'fiatMinorUnits',
      'fiatScale',
      'networkId',
    ]);
  }
});

test('fuzz: prototype pollution, accessor traps, and oversized/malformed review bytes never invoke traps or throw', async () => {
  const rng = createPrng(0x90707);
  const validDocRes = await buildTradeDraftDocument(
    registry,
    {
      networkId: 'local-evm',
      deploymentId: 'escrow-local-v1',
      assetId: 'native',
      amountBaseUnits: '100',
      fiatCurrency: 'USD',
      fiatMinorUnits: '100',
      fiatScale: 2,
      seller: `0x${'11'.repeat(20)}`,
      buyer: `0x${'22'.repeat(20)}`,
      paymentInstructions: 'ok',
      acceptBeforeSeconds: '2000',
      escrowExpirySeconds: '4000',
    },
    { nowSeconds: () => 100n, isCurrent: () => true, sha256: nodeSha256 },
  );
  assert.equal(validDocRes.ok, true);
  const baseDoc = JSON.parse(utf8Fatal.decode(validDocRes.bytes));

  let getterTrapCount = 0;
  const getterTrap = () => {
    getterTrapCount++;
    throw new Error('SECRET getter trap invoked');
  };
  const proxyTrap = () => {
    throw new Error('SECRET proxy trap');
  };

  for (let i = 0; i < 64; i++) {
    // 1. JSON __proto__ injection at top-level and terms
    const protoRaw = JSON.parse(`{"__proto__":{"polluted":true},${JSON.stringify(baseDoc).slice(1)}`);
    const res1 = await reviewTermsDocument(registry, protoRaw, nodeSha256);
    assert.equal(res1.ok, false);
    assert.equal(res1.code, 'MALFORMED');

    const protoTerms = structuredClone(baseDoc);
    protoTerms.terms = JSON.parse(`{"__proto__":{"polluted":true},${JSON.stringify(protoTerms.terms).slice(1)}`);
    const res2 = await reviewTermsDocument(registry, protoTerms, nodeSha256);
    assert.equal(res2.ok, false);
    assert.equal(res2.code, 'INVALID_TERMS');

    // 2. Inherited prototype chain without own fields fails closed; encoder rejects custom prototypes outright
    const inheritedOnly = Object.create(baseDoc);
    const res3 = await reviewTermsDocument(registry, inheritedOnly, nodeSha256);
    assert.equal(res3.ok, false);
    assert.equal(res3.code, 'MALFORMED');

    const customProtoAgreement = Object.assign(Object.create({ extra: 'SECRET' }), structuredClone(baseDoc.privateAgreement));
    assert.throws(
      () => encodePrivateAgreement(customProtoAgreement),
      err => err instanceof TermsError && err.code === 'INVALID_INPUT',
    );

    // 3. Direct encoder accessor traps (must not be invoked)
    const agreement = structuredClone(baseDoc.privateAgreement);
    const key = rng.pick(Object.keys(agreement));
    Object.defineProperty(agreement, key, { enumerable: true, get: getterTrap });
    assert.throws(() => encodePrivateAgreement(agreement), err => err instanceof TermsError && err.code === 'INVALID_INPUT');

    // 4. Proxy traps on reviewTermsDocument (never throws, always returns frozen refusal)
    const hostileProxy = new Proxy(structuredClone(baseDoc), {
      ownKeys: proxyTrap,
      getOwnPropertyDescriptor: proxyTrap,
    });
    const res4 = await reviewTermsDocument(registry, hostileProxy, nodeSha256);
    assert.equal(res4.ok, false);
    assert.equal(res4.code, 'MALFORMED');
    assert.equal(Object.isFrozen(res4), true);

    // 5. Random truncated / bit-flipped / malformed UTF-8 bytes in reviewTermsBytes
    const raw = validDocRes.bytes.slice();
    if (i % 3 === 0) {
      const truncated = raw.subarray(0, rng.nextInt(0, raw.byteLength - 1));
      const r = await reviewTermsBytes(registry, truncated, nodeSha256);
      assert.equal(r.ok, false);
    } else if (i % 3 === 1) {
      const pos = rng.nextInt(0, raw.byteLength - 1);
      raw[pos] = 0xff;
      const r = await reviewTermsBytes(registry, raw, nodeSha256);
      assert.equal(r.ok, false);
      assert.equal(r.code, 'MALFORMED');
    } else {
      class LyingBytes extends Uint8Array {
        get byteLength() {
          getterTrapCount++;
          return 10;
        }
      }
      const big = new LyingBytes(MAX_TERMS_REVIEW_BYTES + 1 + rng.nextInt(0, 64));
      const r = await reviewTermsBytes(registry, big, nodeSha256);
      assert.equal(r.ok, false);
      assert.equal(r.code, 'TOO_LARGE');
    }
  }
  assert.equal(getterTrapCount, 0, 'getter/accessor traps must never be invoked');
  assert.equal(({}).polluted, undefined, 'Object.prototype must remain unpolluted');
});
