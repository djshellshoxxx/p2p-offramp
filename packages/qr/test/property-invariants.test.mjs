import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  BASE45_ALPHABET,
  EXPIRY_SAFETY_MARGIN_SECONDS,
  JcsError,
  MAX_FUTURE_SKEW_SECONDS,
  MAX_QR_VERSION,
  MIN_QUIET_ZONE_MODULES,
  QR_EC_LEVELS,
  Utf8Error,
  alignmentPositions,
  attachInviteSignature,
  canonicalBytes,
  canonicalize,
  compareUtf16,
  createQrEnvelope,
  createReplayLedger,
  decodeBase45,
  decodeQrText,
  decodeUtf8,
  encodeBase45,
  encodeQrMatrix,
  encodeQrText,
  encodeUtf8,
  formatInformation,
  isQrImportReview,
  isWellFormedString,
  maxBase45Length,
  parseCanonicalJsonBytes,
  parseStrictJson,
  qrCapacity,
  reedSolomonGenerator,
  reedSolomonRemainder,
  renderQrSvg,
  versionInformation,
} from '../index.ts';

const nativeEncoder = new TextEncoder();
const nativeDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const nodeSha256 = async bytes => {
  const digest = createHash('sha256').update(bytes).digest();
  return digest.buffer.slice(digest.byteOffset, digest.byteOffset + 32);
};
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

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
  const bytes = len => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = nextU32() & 0xff;
    return out;
  };
  const hex = byteLen => Array.from(bytes(byteLen), b => b.toString(16).padStart(2, '0')).join('');
  const shuffle = items => {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = nextInt(0, i);
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  };
  return { nextU32, nextInt, pick, bytes, hex, shuffle };
}

function encodeBase58(raw) {
  let leading = 0;
  while (leading < raw.length && raw[leading] === 0) leading++;
  let value = 0n;
  for (let i = leading; i < raw.length; i++) value = (value << 8n) | BigInt(raw[i]);
  let digits = '';
  while (value > 0n) {
    digits = BASE58[Number(value % 58n)] + digits;
    value /= 58n;
  }
  return '1'.repeat(leading) + digits;
}

function randomSolanaKey(rng) {
  const b = rng.bytes(32);
  if (b.every(v => v === 0)) b[31] = 1;
  return encodeBase58(b);
}

function randomEvmAddress(rng) {
  const b = rng.bytes(20);
  if (b.every(v => v === 0)) b[19] = 1;
  return `0x${Array.from(b, v => v.toString(16).padStart(2, '0')).join('')}`;
}

function assertDeepFrozen(value, ctx, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, `${ctx}: expected frozen`);
  for (const key of Reflect.ownKeys(value)) {
    assertDeepFrozen(value[key], `${ctx}.${String(key)}`, seen);
  }
}

/** Independent GF(256) shift-and-add multiplier over primitive polynomial 0x11d (no table shared with qr-matrix.ts). */
function independentGfMul(a, b) {
  let p = 0;
  let x = a & 0xff;
  let y = b & 0xff;
  for (let bit = 0; bit < 8; bit++) {
    if (y & 1) p ^= x;
    const carry = x & 0x80;
    x = (x << 1) & 0xff;
    if (carry) x ^= 0x1d;
    y >>>= 1;
  }
  return p;
}

function independentGfPowAlpha(exp) {
  let x = 1;
  for (let i = 0; i < exp; i++) x = independentGfMul(x, 2);
  return x;
}

/** Horner evaluation of big-endian polynomial coeffs[0]*x^(n-1) + ... + coeffs[n-1] at x in GF(256). */
function evalPolyGf256(coeffs, x) {
  let acc = 0;
  for (const c of coeffs) acc = independentGfMul(acc, x) ^ c;
  return acc;
}

/** GF(2) polynomial remainder of `dividend` modulo `divisor` (degree `deg`). */
function gf2Mod(dividend, divisor, deg) {
  let rem = dividend;
  for (let bit = 30; bit >= deg; bit--) {
    if ((rem >>> bit) & 1) rem ^= divisor << (bit - deg);
  }
  return rem;
}

function popcount(x) {
  let c = 0;
  let v = x >>> 0;
  while (v) {
    v &= v - 1;
    c++;
  }
  return c;
}

test('PBT: RFC 9285 Base45 is an exact bijection in both directions and enforces overflow, length, and byteLength bounds', () => {
  const seed = 0x92850001;
  const rng = createPrng(seed);

  // Direction 1: bytes -> base45 -> bytes across every length 0..65 + randomized larger buffers
  for (let i = 0; i < 160; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=b45-bytes-${i}`;
    const len = i <= 65 ? i : rng.nextInt(66, 512);
    const raw = rng.bytes(len);
    const encoded = encodeBase45(raw);
    assert.equal(encoded.length, maxBase45Length(len), `${tag}: exact encoded length`);
    for (const ch of encoded) {
      assert.ok(BASE45_ALPHABET.includes(ch), `${tag}: character must be in BASE45_ALPHABET`);
    }
    const decoded = decodeBase45(encoded, len);
    assert.equal(decoded.ok, true, `${tag}: decode must succeed at exact maxBytes`);
    assert.deepEqual(decoded.bytes, raw, `${tag}: exact roundtrip bytes`);
    assert.equal(Object.isFrozen(decoded), true, `${tag}: result frozen`);
    if (len > 0) {
      const tooLarge = decodeBase45(encoded, len - 1);
      assert.deepEqual(tooLarge, { ok: false, code: 'TOO_LARGE' }, `${tag}: maxBytes - 1 must return TOO_LARGE`);
    }
  }

  // Direction 2: valid canonical base45 strings -> bytes -> exact identical string
  for (let i = 0; i < 120; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=b45-str-${i}`;
    const triples = rng.nextInt(0, 20);
    const hasPair = i % 2 === 1;
    let text = '';
    for (let t = 0; t < triples; t++) {
      const n = rng.nextInt(0, 0xffff);
      const c = n % 45;
      const d = Math.floor(n / 45) % 45;
      const e = Math.floor(n / 2025);
      text += BASE45_ALPHABET[c] + BASE45_ALPHABET[d] + BASE45_ALPHABET[e];
    }
    if (hasPair) {
      const n = rng.nextInt(0, 0xff);
      text += BASE45_ALPHABET[n % 45] + BASE45_ALPHABET[Math.floor(n / 45)];
    }
    const dec = decodeBase45(text);
    assert.equal(dec.ok, true, `${tag}: valid base45 string must decode`);
    assert.equal(encodeBase45(dec.bytes), text, `${tag}: bijection string->bytes->string`);
  }

  // Overflow triplets (> 0xffff), overflow pairs (> 0xff), length mod 3 === 1, invalid chars
  for (let i = 0; i < 64; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=b45-reject-${i}`;
    const over3 = rng.nextInt(0x10000, 45 * 45 * 45 - 1);
    const badTriple = BASE45_ALPHABET[over3 % 45] + BASE45_ALPHABET[Math.floor(over3 / 45) % 45] + BASE45_ALPHABET[Math.floor(over3 / 2025)];
    assert.deepEqual(decodeBase45(badTriple), { ok: false, code: 'INVALID_ENCODING' }, `${tag}: overflow triple ${over3}`);

    const over2 = rng.nextInt(0x100, 45 * 45 - 1);
    const badPair = BASE45_ALPHABET[over2 % 45] + BASE45_ALPHABET[Math.floor(over2 / 45)];
    assert.deepEqual(decodeBase45(badPair), { ok: false, code: 'INVALID_ENCODING' }, `${tag}: overflow pair ${over2}`);

    const badMod1 = BASE45_ALPHABET[rng.nextInt(0, 44)].repeat(rng.nextInt(0, 5) * 3 + 1);
    assert.deepEqual(decodeBase45(badMod1), { ok: false, code: 'INVALID_ENCODING' }, `${tag}: length mod 3 === 1`);
  }

  // Lying Uint8Array subclass & Proxy(Uint8Array)
  let getterHits = 0;
  class LyingBytes extends Uint8Array {
    get byteLength() {
      getterHits++;
      return 0;
    }
  }
  const lying = new LyingBytes([0x41, 0x42]);
  assert.equal(encodeBase45(lying), encodeBase45(Uint8Array.of(0x41, 0x42)), `seed=0x${seed.toString(16)} tag=b45-lying`);
  assert.equal(getterHits, 0, `seed=0x${seed.toString(16)} tag=b45-lying-getter`);
  const proxied = new Proxy(Uint8Array.of(1, 2), {});
  assert.throws(() => encodeBase45(proxied), TypeError, `seed=0x${seed.toString(16)} tag=b45-proxy`);
});

test('PBT: RFC 3629 strict UTF-8 matches native TextEncoder/TextDecoder oracle and refuses all malformed sequences & lone surrogates', () => {
  const seed = 0x36290002;
  const rng = createPrng(seed);
  const boundaryPoints = [0x00, 0x01, 0x7f, 0x80, 0x7ff, 0x800, 0xd7ff, 0xe000, 0xfeff, 0xffff, 0x10000, 0x1f680, 0x10ffff];

  // Valid Unicode strings across 1..4 byte UTF-8 classes
  for (let i = 0; i < 200; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=utf8-valid-${i}`;
    const len = rng.nextInt(0, 32);
    let str = '';
    for (let k = 0; k < len; k++) {
      const cls = rng.nextInt(0, 4);
      let cp;
      if (cls === 0) cp = rng.pick(boundaryPoints);
      else if (cls === 1) cp = rng.nextInt(0x00, 0x7f);
      else if (cls === 2) cp = rng.nextInt(0x80, 0x7ff);
      else if (cls === 3) {
        cp = rng.nextInt(0x800, 0xffff);
        if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xe000 + (cp & 0x7ff);
      } else {
        cp = rng.nextInt(0x10000, 0x10ffff);
      }
      str += String.fromCodePoint(cp);
    }
    assert.equal(isWellFormedString(str), true, `${tag}: well-formed`);
    const actualBytes = encodeUtf8(str);
    const oracleBytes = nativeEncoder.encode(str);
    assert.deepEqual(actualBytes, oracleBytes, `${tag}: encodeUtf8 must match TextEncoder`);
    assert.equal(decodeUtf8(actualBytes), str, `${tag}: decodeUtf8 roundtrip`);
    assert.equal(nativeDecoder.decode(actualBytes), str, `${tag}: native TextDecoder roundtrip`);
  }

  // Lone surrogates
  for (let i = 0; i < 40; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=utf8-surrogate-${i}`;
    const badUnit = i % 2 === 0 ? rng.nextInt(0xd800, 0xdbff) : rng.nextInt(0xdc00, 0xdfff);
    const badStr = `pre${String.fromCharCode(badUnit)}post`;
    assert.equal(isWellFormedString(badStr), false, `${tag}: lone surrogate is not well-formed`);
    assert.throws(() => encodeUtf8(badStr), Utf8Error, `${tag}: encodeUtf8 must refuse lone surrogate`);
  }

  // Malformed UTF-8 byte sequences: overlong, encoded surrogates, > U+10FFFF, truncated, stray continuation, invalid lead
  const malformedVectors = [
    ['overlong-2-nul', Uint8Array.of(0xc0, 0x80)],
    ['overlong-2-slash', Uint8Array.of(0xc0, 0xaf)],
    ['overlong-2-7f', Uint8Array.of(0xc1, 0xbf)],
    ['overlong-3-7ff', Uint8Array.of(0xe0, 0x9f, 0xbf)],
    ['overlong-4-ffff', Uint8Array.of(0xf0, 0x8f, 0xbf, 0xbf)],
    ['surrogate-d800', Uint8Array.of(0xed, 0xa0, 0x80)],
    ['surrogate-dfff', Uint8Array.of(0xed, 0xbf, 0xbf)],
    ['above-10ffff', Uint8Array.of(0xf4, 0x90, 0x80, 0x80)],
    ['invalid-lead-f5', Uint8Array.of(0xf5, 0x80, 0x80, 0x80)],
    ['invalid-lead-ff', Uint8Array.of(0xff)],
    ['stray-cont', Uint8Array.of(0x80)],
    ['trunc-2', Uint8Array.of(0xc2)],
    ['trunc-3', Uint8Array.of(0xe2, 0x82)],
    ['trunc-4', Uint8Array.of(0xf0, 0x9f, 0x98)],
    ['bad-cont-in-3', Uint8Array.of(0xe2, 0x82, 0x20)],
  ];
  for (const [name, bad] of malformedVectors) {
    const tag = `seed=0x${seed.toString(16)} tag=utf8-bad-${name}`;
    assert.throws(() => decodeUtf8(bad), Utf8Error, `${tag}: decodeUtf8 must refuse`);
    assert.throws(() => nativeDecoder.decode(bad), TypeError, `${tag}: native fatal decoder agrees`);
  }
});

test('PBT: RFC 8785 JCS permutation invariance, UTF-16 code-unit order (BMP > E000 vs astral U+10000), idempotence, and refusals', () => {
  const seed = 0x87850003;
  const rng = createPrng(seed);

  // Explicit RFC 8785 Section 3.2.3 UTF-16 vs UTF-8 ordering check:
  // U+10000 encodes to UTF-16 surrogate pair [0xD800, 0xDC00], which sorts BEFORE U+E000 (0xE000)!
  const utf16OrderedKeys = ['\r', '1', 'A', 'a', '\u0080', '\u20ac', '\u{10000}', '\u{1f600}', '\ue000', '\ufffd'];
  for (let i = 0; i < utf16OrderedKeys.length; i++) {
    assert.equal(compareUtf16(utf16OrderedKeys[i], utf16OrderedKeys[i]), 0, `seed=0x${seed.toString(16)} tag=utf16-refl-${i}`);
    for (let j = i + 1; j < utf16OrderedKeys.length; j++) {
      assert.equal(compareUtf16(utf16OrderedKeys[i], utf16OrderedKeys[j]), -1, `seed=0x${seed.toString(16)} tag=utf16-lt-${i}-${j}`);
      assert.equal(compareUtf16(utf16OrderedKeys[j], utf16OrderedKeys[i]), 1, `seed=0x${seed.toString(16)} tag=utf16-gt-${i}-${j}`);
    }
  }

  function makeJcsValue(depth = 0) {
    if (depth >= 4) {
      const m = rng.nextInt(0, 4);
      if (m === 0) return null;
      if (m === 1) return rng.nextInt(0, 1) === 1;
      if (m === 2) {
        const edge = rng.nextInt(0, 5);
        if (edge === 0) return 0;
        if (edge === 1) return Number.MAX_SAFE_INTEGER;
        if (edge === 2) return Number.MIN_SAFE_INTEGER;
        return rng.nextInt(-1_000_000, 1_000_000);
      }
      const chars = ['a', '"', '\\', '\b', '\f', '\n', '\r', '\t', '\u0000', '\u001f', '\u00e9', '\u20ac', '\ue000', '\u{10000}'];
      const len = rng.nextInt(0, 8);
      let s = '';
      for (let k = 0; k < len; k++) s += rng.pick(chars);
      return s;
    }
    const kind = rng.nextInt(0, 5);
    if (kind <= 1) return makeJcsValue(4);
    if (kind <= 3) {
      const keys = rng.shuffle(utf16OrderedKeys).slice(0, rng.nextInt(0, 6));
      const obj = Object.create(null);
      for (const k of keys) obj[k] = makeJcsValue(depth + 1);
      return obj;
    }
    return Array.from({ length: rng.nextInt(0, 5) }, () => makeJcsValue(depth + 1));
  }

  function permuteObjKeys(val) {
    if (val === null || typeof val !== 'object') return val;
    if (Array.isArray(val)) return val.map(permuteObjKeys);
    const out = Object.create(null);
    for (const k of rng.shuffle(Object.keys(val))) out[k] = permuteObjKeys(val[k]);
    return out;
  }

  for (let i = 0; i < 150; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=jcs-${i}`;
    const value = makeJcsValue(0);
    const canon = canonicalize(value);
    const bytes = canonicalBytes(value);
    assert.deepEqual(bytes, encodeUtf8(canon), `${tag}: canonicalBytes equals encodeUtf8(canonicalize)`);

    // Permutation invariance
    const permuted = permuteObjKeys(value);
    assert.equal(canonicalize(permuted), canon, `${tag}: member-order permutation invariance`);

    // Idempotence & canonical byte roundtrip
    const parsed = parseCanonicalJsonBytes(bytes, { maxBytes: bytes.byteLength, maxDepth: 16 });
    assert.equal(canonicalize(parsed), canon, `${tag}: parseCanonicalJsonBytes -> canonicalize idempotence`);
    assert.equal(canonicalize(parseStrictJson(canon, 16)), canon, `${tag}: parseStrictJson idempotence`);

    // Exact byte ceiling refusal
    if (bytes.byteLength > 0) {
      assert.throws(
        () => parseCanonicalJsonBytes(bytes, { maxBytes: bytes.byteLength - 1, maxDepth: 16 }),
        err => err instanceof JcsError && err.code === 'TOO_LARGE',
        `${tag}: maxBytes - 1 must refuse TOO_LARGE`,
      );
    }

    // Adding leading whitespace must be refused as NON_CANONICAL
    const padded = encodeUtf8(` ${canon}`);
    assert.throws(
      () => parseCanonicalJsonBytes(padded, { maxBytes: padded.byteLength, maxDepth: 16 }),
      err => err instanceof JcsError && err.code === 'NON_CANONICAL',
      `${tag}: leading whitespace must refuse NON_CANONICAL`,
    );
  }

  // Exact JCS error codes & hostile reflection (0 getter hits)
  let getterHits = 0;
  const badJcs = [
    ['neg-zero', () => canonicalize(-0), 'UNSUPPORTED_NUMBER'],
    ['float', () => canonicalize(1.25), 'UNSUPPORTED_NUMBER'],
    ['unsafe-int', () => canonicalize(Number.MAX_SAFE_INTEGER + 1), 'UNSUPPORTED_NUMBER'],
    ['lone-surrogate-str', () => canonicalize('\ud800'), 'INVALID_UNICODE'],
    ['symbol-key', () => canonicalize({ [Symbol('x')]: 1 }), 'UNSUPPORTED_VALUE'],
    ['getter', () => canonicalize(Object.defineProperty({}, 'a', { enumerable: true, get() { getterHits++; return 1; } })), 'UNSUPPORTED_VALUE'],
    ['parse-dup-key', () => parseStrictJson('{"a":1,"a":2}'), 'DUPLICATE_KEY'],
    ['parse-neg-zero', () => parseStrictJson('-0'), 'UNSUPPORTED_NUMBER'],
    ['parse-float', () => parseStrictJson('1.0'), 'UNSUPPORTED_NUMBER'],
    ['parse-exp', () => parseStrictJson('1e2'), 'UNSUPPORTED_NUMBER'],
    ['parse-escaped-surrogate', () => parseStrictJson('"\\ud800"'), 'INVALID_UNICODE'],
    ['parse-depth', () => parseStrictJson('[[[0]]]', 2), 'DEPTH_EXCEEDED'],
    ['non-canonical-order', () => parseCanonicalJsonBytes(encodeUtf8('{"b":1,"a":2}'), { maxBytes: 64, maxDepth: 4 }), 'NON_CANONICAL'],
    ['non-canonical-escape', () => parseCanonicalJsonBytes(encodeUtf8('"\\u0041"'), { maxBytes: 64, maxDepth: 4 }), 'NON_CANONICAL'],
  ];
  for (const [label, fn, code] of badJcs) {
    assert.throws(fn, err => err instanceof JcsError && err.code === code, `seed=0x${seed.toString(16)} tag=jcs-bad-${label}`);
  }
  assert.equal(getterHits, 0, `seed=0x${seed.toString(16)} tag=jcs-getter-hits`);
});

test('PBT: GF(256) Reed-Solomon algebraic roots, BCH format/version codes, and ISO/IEC 18004 QR matrix invariants', () => {
  const seed = 0x18004004;
  const rng = createPrng(seed);

  // 1. Independent GF(256) root-evaluation oracle for Reed-Solomon generator & codewords
  const degrees = [7, 10, 13, 15, 16, 17, 18, 20, 22, 24, 26, 28, 30];
  for (const degree of degrees) {
    const tagGen = `seed=0x${seed.toString(16)} tag=rs-gen-deg${degree}`;
    const gen = reedSolomonGenerator(degree);
    assert.equal(gen.length, degree + 1, `${tagGen}: generator length`);
    assert.equal(gen[0], 1, `${tagGen}: generator must be monic`);
    for (let i = 0; i < degree; i++) {
      assert.equal(evalPolyGf256(gen, independentGfPowAlpha(i)), 0, `${tagGen}: g(alpha^${i}) must be 0`);
    }
    assert.notEqual(evalPolyGf256(gen, independentGfPowAlpha(degree)), 0, `${tagGen}: g(alpha^${degree}) must be non-zero`);

    for (let trial = 0; trial < 8; trial++) {
      const tag = `seed=0x${seed.toString(16)} tag=rs-deg${degree}-t${trial}`;
      const data = rng.bytes(rng.nextInt(1, 120));
      const rem = reedSolomonRemainder(data, degree);
      assert.equal(rem.length, degree, `${tag}: remainder length`);

      const codeword = new Uint8Array(data.length + rem.length);
      codeword.set(data, 0);
      codeword.set(rem, data.length);

      // Every root alpha^0..alpha^(degree-1) MUST vanish on the systematic codeword polynomial!
      for (let i = 0; i < degree; i++) {
        assert.equal(evalPolyGf256(codeword, independentGfPowAlpha(i)), 0, `${tag}: C(alpha^${i}) === 0`);
      }
      // Re-dividing systematic codeword yields all-zero remainder
      assert.deepEqual(reedSolomonRemainder(codeword, degree), new Uint8Array(degree), `${tag}: remainder of codeword is zero`);

      // Single-byte error injection MUST produce at least one non-zero syndrome
      const corrupted = codeword.slice();
      const pos = rng.nextInt(0, corrupted.length - 1);
      corrupted[pos] ^= rng.nextInt(1, 255);
      let anyNonZero = false;
      for (let i = 0; i < degree; i++) {
        if (evalPolyGf256(corrupted, independentGfPowAlpha(i)) !== 0) {
          anyNonZero = true;
          break;
        }
      }
      assert.equal(anyNonZero, true, `${tag}: single-byte corruption must violate syndrome`);
    }
  }

  // 2. Exhaustive BCH(15,5) formatInformation & BCH(18,6) versionInformation algebraic checks
  const formatWords = [];
  for (const level of QR_EC_LEVELS) {
    for (let mask = 0; mask < 8; mask++) {
      const word = formatInformation(level, mask);
      const unmasked = word ^ 0x5412;
      assert.equal(gf2Mod(unmasked, 0x537, 10), 0, `seed=0x${seed.toString(16)} tag=bch-format-${level}-${mask}`);
      formatWords.push(word);
    }
  }
  assert.equal(new Set(formatWords).size, 32, `seed=0x${seed.toString(16)} tag=bch-format-unique`);
  for (let i = 0; i < formatWords.length; i++) {
    for (let j = i + 1; j < formatWords.length; j++) {
      assert.ok(popcount(formatWords[i] ^ formatWords[j]) >= 7, `seed=0x${seed.toString(16)} tag=bch-format-dist-${i}-${j}`);
    }
  }

  const versionWords = [];
  for (let v = 7; v <= MAX_QR_VERSION; v++) {
    const word = versionInformation(v);
    assert.equal(gf2Mod(word, 0x1f25, 12), 0, `seed=0x${seed.toString(16)} tag=bch-version-${v}`);
    assert.equal(word >>> 12, v, `seed=0x${seed.toString(16)} tag=bch-version-msb-${v}`);
    versionWords.push(word);
  }
  for (let i = 0; i < versionWords.length; i++) {
    for (let j = i + 1; j < versionWords.length; j++) {
      assert.ok(popcount(versionWords[i] ^ versionWords[j]) >= 8, `seed=0x${seed.toString(16)} tag=bch-version-dist-${i}-${j}`);
    }
  }

  // 3. Capacity monotonicity across versions 1..40 and EC levels L >= M >= Q >= H
  for (const mode of ['alphanumeric', 'byte']) {
    for (let v = 1; v <= MAX_QR_VERSION; v++) {
      const caps = QR_EC_LEVELS.map(l => qrCapacity(v, l, mode));
      for (let k = 1; k < caps.length; k++) {
        assert.ok(caps[k - 1] >= caps[k], `seed=0x${seed.toString(16)} tag=cap-ec-${mode}-v${v}`);
      }
      if (v > 1) {
        for (const l of QR_EC_LEVELS) {
          assert.ok(qrCapacity(v, l, mode) > qrCapacity(v - 1, l, mode), `seed=0x${seed.toString(16)} tag=cap-ver-${mode}-${l}-v${v}`);
        }
      }
    }
  }

  // 4. Randomized encodeQrMatrix + renderQrSvg structural invariants
  let alphaCount = 0;
  let byteCount = 0;
  let highVersionCount = 0;
  for (let i = 0; i < 32; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=qr-matrix-${i}`;
    const level = rng.pick(QR_EC_LEVELS);
    const useAlpha = i % 2 === 0;
    const len = i % 8 === 0 ? rng.nextInt(140, 260) : rng.nextInt(1, 60);
    let payload = '';
    if (useAlpha) {
      alphaCount++;
      for (let k = 0; k < len; k++) payload += BASE45_ALPHABET[rng.nextInt(0, BASE45_ALPHABET.length - 1)];
    } else {
      byteCount++;
      payload = 'a'; // guarantee byte mode via lowercase
      for (let k = 1; k < len; k++) payload += rng.pick(['a', 'z', '\u00e9', '\u{1F600}', '?']);
    }
    const forcedMask = i % 4 === 0 ? rng.nextInt(0, 7) : undefined;
    const res = encodeQrMatrix(payload, forcedMask === undefined ? { ecLevel: level } : { ecLevel: level, mask: forcedMask });
    assert.equal(res.ok, true, `${tag}: encodeQrMatrix must succeed`);
    assertDeepFrozen(res, tag);

    const m = res.matrix;
    if (m.version >= 7) highVersionCount++;
    assert.equal(m.mode, useAlpha ? 'alphanumeric' : 'byte', `${tag}: selected segment mode`);
    assert.equal(m.ecLevel, level, `${tag}: ecLevel`);
    assert.equal(m.size, m.version * 4 + 17, `${tag}: size = 4*v + 17`);
    assert.equal(m.rows.length, m.size, `${tag}: row count`);
    if (forcedMask !== undefined) assert.equal(m.mask, forcedMask, `${tag}: forced mask honored`);
    assert.ok(m.mask >= 0 && m.mask <= 7, `${tag}: mask in 0..7`);

    // Verify 3 corner 7x7 finder patterns + dark module (8, size - 8) + alternating timing patterns
    const dark = (x, y) => m.rows[y][x] === '1';
    for (const [cx, cy] of [[3, 3], [m.size - 4, 3], [3, m.size - 4]]) {
      for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          const ring = Math.max(Math.abs(dx), Math.abs(dy));
          assert.equal(dark(cx + dx, cy + dy), ring !== 2, `${tag}: finder at (${cx + dx},${cy + dy})`);
        }
      }
    }
    assert.equal(dark(8, m.size - 8), true, `${tag}: fixed dark module`);
    for (let t = 8; t < m.size - 8; t++) {
      assert.equal(dark(t, 6), t % 2 === 0, `${tag}: horizontal timing at ${t}`);
      assert.equal(dark(6, t), t % 2 === 0, `${tag}: vertical timing at ${t}`);
    }
    // Alignment pattern center dark check for version >= 2
    const centres = alignmentPositions(m.version);
    const last = centres.length - 1;
    for (let a = 0; a <= last; a++) {
      for (let b = 0; b <= last; b++) {
        if ((a === 0 && b === 0) || (a === 0 && b === last) || (a === last && b === 0)) continue;
        assert.equal(dark(centres[a], centres[b]), true, `${tag}: alignment center (${centres[a]},${centres[b]})`);
      }
    }

    // SVG rendering invariants (dimensions, quiet zone, zero active content)
    const quiet = rng.nextInt(MIN_QUIET_ZONE_MODULES, 8);
    const scale = rng.nextInt(1, 8);
    const svg = renderQrSvg(m, { quietZone: quiet, moduleSize: scale });
    const extent = m.size + quiet * 2;
    const pixels = extent * scale;
    assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" '), `${tag}: exact static SVG namespace`);
    assert.ok(svg.includes(`width="${pixels}" height="${pixels}"`), `${tag}: SVG pixel dimensions`);
    assert.ok(svg.includes(`viewBox="0 0 ${extent} ${extent}"`), `${tag}: SVG viewBox`);
    const svgWithoutNs = svg.slice('<svg xmlns="http://www.w3.org/2000/svg" '.length);
    assert.doesNotMatch(svgWithoutNs, /<script|href=|xlink:|http:|https:|javascript:/i, `${tag}: static SVG must contain no scripts or links`);
  }
  assert.ok(alphaCount > 0 && byteCount > 0 && highVersionCount > 0, `seed=0x${seed.toString(16)} tag=qr-matrix-coverage`);
});

test('PBT: QR text envelope end-to-end roundtrip across all 5 QR_TYPES and createReplayLedger stateful model-checked campaign', async () => {
  const seed = 0x57a7e005;
  const rng = createPrng(seed);
  const nowBase = 1_800_000_000;
  const evmChain = 'evm:1';
  const solChain = `solana:${randomSolanaKey(rng)}`;
  const allowedChains = [evmChain, solChain];
  const VERIFIER_PROFILE = 'ed25519-test-v1';

  // Build deterministic verifier that checks an HMAC-like SHA-256 tag bound to (publicKey, author, digest)
  const expectedSigHex = async (pubHex, author, digest) => {
    const preimage = encodeUtf8(`${pubHex}:${author}:`);
    const buf = new Uint8Array(preimage.length + digest.length);
    buf.set(preimage, 0);
    buf.set(digest, preimage.length);
    const h1 = createHash('sha256').update(buf).digest('hex');
    const h2 = createHash('sha256').update(`${h1}:2`).digest('hex');
    return h1 + h2; // 64 bytes = 128 hex chars
  };
  const keyToAuthor = new Map();
  const inviteVerifier = {
    profile: VERIFIER_PROFILE,
    publicKeyBytes: 32,
    signatureBytes: 64,
    async verify({ digest, signature }) {
      const boundTo = keyToAuthor.get(signature.publicKey);
      if (!boundTo) return { ok: false };
      const want = await expectedSigHex(signature.publicKey, boundTo, digest);
      return signature.value === want ? { ok: true, publicKey: signature.publicKey, boundTo } : { ok: false };
    },
  };

  // 1. End-to-end createQrEnvelope -> encodeQrText -> decodeQrText across all 5 types
  const typeHits = new Map();
  const sampleTypes = ['public-address', 'trade-invite', 'payment-request', 'release-fingerprint', 'recovery-fingerprint'];
  for (let i = 0; i < 25; i++) {
    const type = sampleTypes[i % sampleTypes.length];
    const tag = `seed=0x${seed.toString(16)} tag=qr-e2e-${type}-${i}`;
    const useSol = i % 2 === 1;
    const chain = type === 'release-fingerprint' || type === 'recovery-fingerprint' ? null : (useSol ? solChain : evmChain);
    let payload;
    let author = null;
    if (type === 'public-address') {
      payload = { address: useSol ? randomSolanaKey(rng) : randomEvmAddress(rng) };
    } else if (type === 'payment-request') {
      payload = {
        recipient: useSol ? randomSolanaKey(rng) : randomEvmAddress(rng),
        asset: i % 4 === 0 ? 'native' : (useSol ? randomSolanaKey(rng) : randomEvmAddress(rng)),
        amount: String(rng.nextInt(1, 9_999_999)),
      };
    } else if (type === 'trade-invite') {
      author = rng.hex(32);
      payload = { ad: `30078:${author}:p2p-offramp:v1:${rng.hex(32)}`, termsHash: rng.hex(32) };
    } else if (type === 'release-fingerprint') {
      payload = { channel: `ch-${i}`, releaseId: `rel-${i}.0`, sequence: i + 1, manifestSha256: rng.hex(32) };
    } else {
      payload = { format: 'p2p-offramp-backup/v1', byteLength: rng.nextInt(1, 100_000), sha256: rng.hex(32) };
    }

    const reqBytes = rng.bytes(16);
    const created = await createQrEnvelope(
      { type, chain, payload, ...(type === 'trade-invite' ? { lifetimeSeconds: 600 } : {}) },
      { sha256: nodeSha256, randomBytes: () => reqBytes, nowSeconds: () => nowBase },
    );
    assert.equal(created.ok, true, `${tag}: createQrEnvelope must succeed`);
    let env = created.envelope;

    let useVerified = false;
    if (type === 'trade-invite' && i % 2 === 0) {
      useVerified = true;
      const pubHex = rng.hex(32);
      keyToAuthor.set(pubHex, author);
      const signingMsg = encodeUtf8(`p2p-offramp-qr/v1/trade-invite/signing-digest\0${canonicalize(env)}`);
      const digest = new Uint8Array(await nodeSha256(signingMsg));
      const attached = attachInviteSignature(env, {
        profile: VERIFIER_PROFILE,
        publicKey: pubHex,
        value: await expectedSigHex(pubHex, author, digest),
      });
      assert.equal(attached.ok, true, `${tag}: attachInviteSignature must succeed`);
      env = attached.envelope;
    }

    const encoded = await encodeQrText(env, { sha256: nodeSha256, nowSeconds: () => nowBase });
    assert.equal(encoded.ok, true, `${tag}: encodeQrText must succeed`);

    const decoded = await decodeQrText(encoded.text, {
      sha256: nodeSha256,
      nowSeconds: () => nowBase + 10,
      chains: allowedChains,
      ...(useVerified ? { inviteVerifier, requireInviteSignature: true } : {}),
    });
    assert.equal(decoded.ok, true, `${tag}: decodeQrText must succeed`);
    assertDeepFrozen(decoded.review, tag);
    assert.equal(isQrImportReview(decoded.review), true, `${tag}: WeakSet branded review`);
    assert.equal(decoded.review.authority, 'none', `${tag}: authority must be none`);
    assert.deepEqual(decoded.review.payload, payload, `${tag}: payload exact preservation`);
    assert.equal(decoded.review.authenticated, useVerified, `${tag}: authenticated matches verified signature`);
    typeHits.set(type, (typeHits.get(type) ?? 0) + 1);
  }
  for (const t of sampleTypes) {
    assert.equal(typeHits.get(t), 5, `seed=0x${seed.toString(16)} tag=qr-e2e-cov-${t}`);
  }

  // 2. Stateful model-checked createReplayLedger campaign
  let clockNow = nowBase;
  const maxEntries = 4;
  const retention = 300;
  const ledger = createReplayLedger({ nowSeconds: () => clockNow, maxEntries, retentionSeconds: retention });
  // Independent reference model: Map<requestId, { retireAt, protected }> preserving insertion order
  const model = new Map();
  const purgeModel = now => {
    for (const [id, entry] of model) if (entry.retireAt <= now) model.delete(id);
  };
  const evictOldestModel = () => {
    for (const [id, entry] of model) {
      if (!entry.protected) {
        model.delete(id);
        return true;
      }
    }
    return false;
  };

  async function makeReview({ requestIdBytes, verified, lifetimeSeconds, createdAt }) {
    const author = rng.hex(32);
    const created = await createQrEnvelope(
      {
        type: 'trade-invite',
        chain: evmChain,
        payload: { ad: `30078:${author}:p2p-offramp:v1:${rng.hex(32)}`, termsHash: rng.hex(32) },
        lifetimeSeconds,
      },
      { sha256: nodeSha256, randomBytes: () => requestIdBytes, nowSeconds: () => createdAt },
    );
    assert.equal(created.ok, true, `seed=0x${seed.toString(16)} tag=ledger-mk-env`);
    let env = created.envelope;
    if (verified) {
      const pubHex = rng.hex(32);
      keyToAuthor.set(pubHex, author);
      const signingMsg = encodeUtf8(`p2p-offramp-qr/v1/trade-invite/signing-digest\0${canonicalize(env)}`);
      const digest = new Uint8Array(await nodeSha256(signingMsg));
      env = attachInviteSignature(env, {
        profile: VERIFIER_PROFILE,
        publicKey: pubHex,
        value: await expectedSigHex(pubHex, author, digest),
      }).envelope;
    }
    const enc = await encodeQrText(env, { sha256: nodeSha256, nowSeconds: () => createdAt });
    assert.equal(enc.ok, true, `seed=0x${seed.toString(16)} tag=ledger-mk-enc`);
    const dec = await decodeQrText(enc.text, {
      sha256: nodeSha256,
      nowSeconds: () => createdAt,
      chains: allowedChains,
      ...(verified ? { inviteVerifier, requireInviteSignature: true } : {}),
    });
    assert.equal(dec.ok, true, `seed=0x${seed.toString(16)} tag=ledger-mk-dec`);
    return dec.review;
  }

  const knownReviews = [];
  let admittedProtected = 0;
  let admittedUnprotected = 0;
  let evictedUnprotected = 0;
  let prePoisonUpgrades = 0;
  let replayedHits = 0;
  let expiredHits = 0;
  let fullHits = 0;
  let retiredHits = 0;

  for (let step = 0; step < 80; step++) {
    const tag = `seed=0x${seed.toString(16)} tag=ledger-step-${step}`;
    let review;
    const action = step < 6
      ? (step % 2 === 0 ? 'new-unprotected' : 'new-protected')
      : rng.pick(['new-unprotected', 'new-protected', 'replay', 'pre-poison', 'advance-clock', 'fill-protected']);

    if (action === 'advance-clock') {
      const prevSize = model.size;
      clockNow += rng.pick([50, 200, 450, 900]);
      purgeModel(clockNow);
      if (model.size < prevSize) retiredHits++;
      // Trigger purge via seen() on a sentinel id
      assert.equal(ledger.seen('00'.repeat(16)), model.has('00'.repeat(16)), `${tag}: seen after clock advance`);
      assert.equal(ledger.size, model.size, `${tag}: ledger size matches model after advance`);
      continue;
    }

    if (action === 'pre-poison') {
      // Admit unsigned first, then verified with the SAME requestId: verified MUST replace unsigned!
      const sharedId = rng.bytes(16);
      const unsignedRev = await makeReview({ requestIdBytes: sharedId, verified: false, lifetimeSeconds: 600, createdAt: clockNow });
      const verifiedRev = await makeReview({ requestIdBytes: sharedId, verified: true, lifetimeSeconds: 600, createdAt: clockNow });
      const r1 = ledger.admit(unsignedRev);
      purgeModel(clockNow);
      const can1 = !model.has(unsignedRev.requestId) && (model.size < maxEntries || evictOldestModel());
      if (can1) {
        model.set(unsignedRev.requestId, { retireAt: Math.min(unsignedRev.expiresAt, clockNow + retention) + MAX_FUTURE_SKEW_SECONDS, protected: false });
        assert.equal(r1.ok, true, `${tag}: pre-poison unsigned admit`);
        const r2 = ledger.admit(verifiedRev);
        assert.equal(r2.ok, true, `${tag}: verified invite MUST override pre-poisoned unsigned entry`);
        model.delete(verifiedRev.requestId);
        model.set(verifiedRev.requestId, { retireAt: verifiedRev.expiresAt + MAX_FUTURE_SKEW_SECONDS, protected: true });
        knownReviews.push(verifiedRev);
        prePoisonUpgrades++;
        // Replaying the now-protected verified invite MUST refuse REPLAYED
        assert.deepEqual(ledger.admit(verifiedRev), { ok: false, code: 'REPLAYED' }, `${tag}: replay after upgrade`);
        replayedHits++;
      } else {
        assert.deepEqual(r1, { ok: false, code: 'REPLAY_LEDGER_FULL' }, `${tag}: full protected ledger rejects unsigned`);
        fullHits++;
      }
      assert.equal(ledger.size, model.size, `${tag}: size matches after pre-poison`);
      continue;
    }

    if (action === 'fill-protected') {
      // Fill remaining slots with protected verified invites, then verify one more returns REPLAY_LEDGER_FULL
      for (let k = 0; k <= maxEntries; k++) {
        const rev = await makeReview({ requestIdBytes: rng.bytes(16), verified: true, lifetimeSeconds: 600, createdAt: clockNow });
        const actual = ledger.admit(rev);
        purgeModel(clockNow);
        const space = model.size < maxEntries || evictOldestModel();
        if (space) {
          model.set(rev.requestId, { retireAt: rev.expiresAt + MAX_FUTURE_SKEW_SECONDS, protected: true });
          assert.equal(actual.ok, true, `${tag}: fill-protected admit ${k}`);
          admittedProtected++;
          knownReviews.push(rev);
        } else {
          assert.deepEqual(actual, { ok: false, code: 'REPLAY_LEDGER_FULL' }, `${tag}: full protected ledger`);
          fullHits++;
        }
      }
      assert.equal(ledger.size, model.size, `${tag}: size after fill-protected`);
      continue;
    }

    if (action === 'replay' && knownReviews.length > 0) {
      review = rng.pick(knownReviews);
    } else {
      const verified = action === 'new-protected';
      const lifetime = rng.pick([120, 400, 900]);
      // Occasionally craft an already-near-expiry review
      const createdAt = step % 13 === 0 ? clockNow - lifetime + EXPIRY_SAFETY_MARGIN_SECONDS : clockNow;
      review = await makeReview({ requestIdBytes: rng.bytes(16), verified, lifetimeSeconds: lifetime, createdAt });
    }

    // Compare SUT admit() against independent reference model
    const actual = ledger.admit(review);
    purgeModel(clockNow);
    const prot = review.authenticated && review.expiresAt !== null;
    const existing = model.get(review.requestId);
    let expected;
    if (existing !== undefined && (existing.protected || !prot)) {
      expected = { ok: false, code: 'REPLAYED' };
      replayedHits++;
    } else if (review.expiresAt !== null && clockNow + EXPIRY_SAFETY_MARGIN_SECONDS >= review.expiresAt) {
      expected = { ok: false, code: 'EXPIRED' };
      expiredHits++;
    } else {
      if (existing !== undefined) model.delete(review.requestId);
      const hadEviction = model.size >= maxEntries;
      if (hadEviction && !evictOldestModel()) {
        expected = { ok: false, code: 'REPLAY_LEDGER_FULL' };
        fullHits++;
      } else {
        if (hadEviction) evictedUnprotected++;
        const until = prot ? review.expiresAt : Math.min(review.expiresAt ?? Number.MAX_SAFE_INTEGER, clockNow + retention);
        model.set(review.requestId, { retireAt: until + MAX_FUTURE_SKEW_SECONDS, protected: prot });
        expected = { ok: true };
        if (prot) admittedProtected++;
        else admittedUnprotected++;
        knownReviews.push(review);
      }
    }
    assert.deepEqual(actual, expected, `${tag}: admit must match independent model`);
    assert.equal(ledger.size, model.size, `${tag}: size matches model`);
    // Every live protected entry in model MUST still be seen() in ledger (never evicted!)
    for (const [id, entry] of model) {
      if (entry.protected) assert.equal(ledger.seen(id), true, `${tag}: protected entry ${id} must never be evicted`);
    }
  }

  // Non-vacuity checks
  assert.ok(admittedProtected > 0, `seed=0x${seed.toString(16)} tag=ledger-cov-prot`);
  assert.ok(admittedUnprotected > 0, `seed=0x${seed.toString(16)} tag=ledger-cov-unprot`);
  assert.ok(evictedUnprotected > 0, `seed=0x${seed.toString(16)} tag=ledger-cov-evict`);
  assert.ok(prePoisonUpgrades > 0, `seed=0x${seed.toString(16)} tag=ledger-cov-prepoison`);
  assert.ok(replayedHits > 0, `seed=0x${seed.toString(16)} tag=ledger-cov-replayed`);
  assert.ok(expiredHits > 0, `seed=0x${seed.toString(16)} tag=ledger-cov-expired`);
  assert.ok(fullHits > 0, `seed=0x${seed.toString(16)} tag=ledger-cov-full`);
  assert.ok(retiredHits > 0, `seed=0x${seed.toString(16)} tag=ledger-cov-retired`);

  // Lookalike non-branded review object -> INVALID_INPUT; failing clock -> fail-closed
  const lookalike = { ...knownReviews[0] };
  assert.equal(isQrImportReview(lookalike), false, `seed=0x${seed.toString(16)} tag=ledger-lookalike-brand`);
  assert.deepEqual(ledger.admit(lookalike), { ok: false, code: 'INVALID_INPUT' }, `seed=0x${seed.toString(16)} tag=ledger-lookalike`);

  const brokenLedger = createReplayLedger({ nowSeconds: () => { throw new Error('clock down'); } });
  assert.equal(brokenLedger.seen('aa'.repeat(16)), true, `seed=0x${seed.toString(16)} tag=ledger-broken-clock-seen`);
  assert.deepEqual(brokenLedger.admit(knownReviews[0]), { ok: false, code: 'UNAVAILABLE' }, `seed=0x${seed.toString(16)} tag=ledger-broken-clock-admit`);
});
