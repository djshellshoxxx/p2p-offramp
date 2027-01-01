import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  BASE45_ALPHABET,
  EXPIRY_SAFETY_MARGIN_SECONDS,
  JcsError,
  MAX_FUTURE_SKEW_SECONDS,
  MAX_INVITE_LIFETIME_SECONDS,
  MAX_QR_VERSION,
  MIN_INVITE_LIFETIME_SECONDS,
  MIN_QUIET_ZONE_MODULES,
  QR_EC_LEVELS,
  QR_TEXT_PREFIX,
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
  groupDigits,
  groupForDisplay,
  inviteSigningDigest,
  isQrImportReview,
  isWellFormedString,
  maxBase45Length,
  parseCanonicalJsonBytes,
  parseStrictJson,
  penaltyScore,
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
const FORMAT_LEVEL_BITS = Object.freeze({ L: 1, M: 0, Q: 3, H: 2 });
const U64_MAX = (1n << 64n) - 1n;
const U256_MAX = (1n << 256n) - 1n;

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

function normalizeNullProto(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(normalizeNullProto);
  const out = {};
  for (const key of Object.keys(value)) out[key] = normalizeNullProto(value[key]);
  return out;
}

/** Independent recursive walker verifying every serialized JSON object's keys appear in strict UTF-16 order. */
function assertCanonicalKeyOrderInText(text, ctx) {
  let i = 0;
  function readString() {
    assert.equal(text[i], '"', `${ctx}: expected string at ${i}`);
    const start = i++;
    while (i < text.length) {
      if (text[i] === '\\') { i += 2; continue; }
      if (text[i] === '"') { i++; return JSON.parse(text.slice(start, i)); }
      i++;
    }
    assert.fail(`${ctx}: unterminated string`);
  }
  function walk() {
    const ch = text[i];
    if (ch === '"') { readString(); return; }
    if (ch === '{') {
      i++;
      if (text[i] === '}') { i++; return; }
      let prevKey = null;
      for (;;) {
        const key = readString();
        if (prevKey !== null) {
          assert.equal(prevKey < key, true, `${ctx}: keys out of UTF-16 order: ${JSON.stringify(prevKey)} !< ${JSON.stringify(key)}`);
        }
        prevKey = key;
        assert.equal(text[i++], ':', `${ctx}: expected colon`);
        walk();
        if (text[i] === ',') { i++; continue; }
        assert.equal(text[i++], '}', `${ctx}: expected closing brace`);
        return;
      }
    }
    if (ch === '[') {
      i++;
      if (text[i] === ']') { i++; return; }
      for (;;) {
        walk();
        if (text[i] === ',') { i++; continue; }
        assert.equal(text[i++], ']', `${ctx}: expected closing bracket`);
        return;
      }
    }
    while (i < text.length && text[i] !== ',' && text[i] !== '}' && text[i] !== ']') i++;
  }
  walk();
  assert.equal(i, text.length, `${ctx}: trailing text in canonical JSON`);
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

function evalPolyGf256(coeffs, x) {
  let acc = 0;
  for (const c of coeffs) acc = independentGfMul(acc, x) ^ c;
  return acc;
}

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

/** Reconstruct QR dark-module rows independently from static SVG `<path d="M...h...v1h-...z"/>`. */
function reconstructRowsFromSvg(svg, size, quiet, ctx) {
  const match = /<path fill="#[0-9a-fA-F]{3,6}" d="([^"]*)"\/>/.exec(svg);
  assert.ok(match, `${ctx}: SVG must contain path element`);
  const d = match[1];
  const grid = Array.from({ length: size }, () => Array(size).fill('0'));
  const cmdRe = /M(\d+) (\d+)h(\d+)v1h-(\d+)z/g;
  let consumed = 0;
  let m;
  while ((m = cmdRe.exec(d)) !== null) {
    assert.equal(m.index, consumed, `${ctx}: unexpected token in SVG path at ${consumed}`);
    consumed = cmdRe.lastIndex;
    const x = Number(m[1]) - quiet;
    const y = Number(m[2]) - quiet;
    const w = Number(m[3]);
    assert.equal(w, Number(m[4]), `${ctx}: horizontal return width mismatch`);
    assert.ok(x >= 0 && y >= 0 && y < size && x + w <= size, `${ctx}: SVG rect out of bounds`);
    for (let dx = 0; dx < w; dx++) {
      assert.equal(grid[y][x + dx], '0', `${ctx}: overlapping SVG rect at (${x + dx},${y})`);
      grid[y][x + dx] = '1';
    }
  }
  assert.equal(consumed, d.length, `${ctx}: unparsed SVG path remainder`);
  return grid.map(row => row.join(''));
}

test('PBT: RFC 9285 Base45 is an exact bijection in both directions and enforces exact overflow, char, and input bounds', () => {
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
      text += BASE45_ALPHABET[n % 45] + BASE45_ALPHABET[Math.floor(n / 45) % 45] + BASE45_ALPHABET[Math.floor(n / 2025)];
    }
    if (hasPair) {
      const n = rng.nextInt(0, 0xff);
      text += BASE45_ALPHABET[n % 45] + BASE45_ALPHABET[Math.floor(n / 45)];
    }
    const dec = decodeBase45(text);
    assert.equal(dec.ok, true, `${tag}: valid base45 string must decode`);
    assert.equal(encodeBase45(dec.bytes), text, `${tag}: bijection string->bytes->string`);
  }

  // Exact overflow boundary pins: 0xffff (ok) vs 0x10000 (refused), 0xff (ok) vs 0x100 (refused)
  const b45Triplet = n => BASE45_ALPHABET[n % 45] + BASE45_ALPHABET[Math.floor(n / 45) % 45] + BASE45_ALPHABET[Math.floor(n / 2025)];
  const b45Pair = n => BASE45_ALPHABET[n % 45] + BASE45_ALPHABET[Math.floor(n / 45)];
  const max3 = decodeBase45(b45Triplet(0xffff));
  assert.equal(max3.ok, true, `seed=0x${seed.toString(16)} tag=b45-exact-0xffff`);
  assert.deepEqual(max3.bytes, Uint8Array.of(0xff, 0xff), `seed=0x${seed.toString(16)} tag=b45-exact-0xffff-bytes`);
  assert.deepEqual(decodeBase45(b45Triplet(0x10000)), { ok: false, code: 'INVALID_ENCODING' }, `seed=0x${seed.toString(16)} tag=b45-exact-0x10000`);
  const max2 = decodeBase45(b45Pair(0xff));
  assert.equal(max2.ok, true, `seed=0x${seed.toString(16)} tag=b45-exact-0xff`);
  assert.deepEqual(max2.bytes, Uint8Array.of(0xff), `seed=0x${seed.toString(16)} tag=b45-exact-0xff-bytes`);
  assert.deepEqual(decodeBase45(b45Pair(0x100)), { ok: false, code: 'INVALID_ENCODING' }, `seed=0x${seed.toString(16)} tag=b45-exact-0x100`);

  // Randomized overflow triplets, overflow pairs, mod 3 === 1, invalid ASCII & non-ASCII chars
  const badChars = ['a', 'z', '!', '_', '@', '#', '[', '\u007f', '\u00e9', '\u20ac', '\u{1F600}'];
  for (let i = 0; i < 64; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=b45-reject-${i}`;
    const over3 = rng.nextInt(0x10000, 45 * 45 * 45 - 1);
    assert.deepEqual(decodeBase45(b45Triplet(over3)), { ok: false, code: 'INVALID_ENCODING' }, `${tag}: overflow triple ${over3}`);
    const over2 = rng.nextInt(0x100, 45 * 45 - 1);
    assert.deepEqual(decodeBase45(b45Pair(over2)), { ok: false, code: 'INVALID_ENCODING' }, `${tag}: overflow pair ${over2}`);
    const badMod1 = BASE45_ALPHABET[rng.nextInt(0, 44)].repeat(rng.nextInt(0, 5) * 3 + 1);
    assert.deepEqual(decodeBase45(badMod1), { ok: false, code: 'INVALID_ENCODING' }, `${tag}: length mod 3 === 1`);
    const badCh = rng.pick(badChars);
    assert.deepEqual(decodeBase45(`00${badCh}`), { ok: false, code: 'INVALID_ENCODING' }, `${tag}: invalid char ${JSON.stringify(badCh)}`);
  }

  // INVALID_INPUT on decodeBase45
  for (const [label, args] of [
    ['non-string', [123, 10]],
    ['neg-max', ['00', -1]],
    ['float-max', ['00', 1.5]],
    ['nan-max', ['00', Number.NaN]],
  ]) {
    assert.deepEqual(decodeBase45(...args), { ok: false, code: 'INVALID_INPUT' }, `seed=0x${seed.toString(16)} tag=b45-bad-input-${label}`);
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
  assert.throws(() => encodeBase45(new Proxy(Uint8Array.of(1, 2), {})), TypeError, `seed=0x${seed.toString(16)} tag=b45-proxy`);
});

test('PBT: RFC 3629 strict UTF-8 matches native TextEncoder/TextDecoder differentially across valid, corrupted, and surrogate inputs', () => {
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

  // Randomized differential fuzzing against host fatal TextDecoder (both random raw bytes and bit-corrupted valid UTF-8)
  let diffAccepted = 0;
  let diffRejected = 0;
  for (let i = 0; i < 160; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=utf8-diff-${i}`;
    const buf = i % 2 === 0
      ? rng.bytes(rng.nextInt(1, 16))
      : (() => {
          const valid = encodeUtf8(`a\u00e9\u20ac\u{1F680}${i}`).slice();
          const pos = rng.nextInt(0, valid.length - 1);
          valid[pos] ^= rng.nextInt(1, 255);
          return valid;
        })();
    let nativeOk = false;
    let nativeStr = '';
    try {
      nativeStr = nativeDecoder.decode(buf);
      nativeOk = true;
    } catch {
      nativeOk = false;
    }
    if (nativeOk) {
      diffAccepted++;
      assert.equal(decodeUtf8(buf), nativeStr, `${tag}: accepted differential match`);
    } else {
      diffRejected++;
      assert.throws(() => decodeUtf8(buf), Utf8Error, `${tag}: rejected differential match`);
    }
  }
  assert.ok(diffAccepted > 0 && diffRejected > 0, `seed=0x${seed.toString(16)} tag=utf8-diff-coverage`);

  // Lone surrogates, reversed surrogates, trailing high surrogate, and non-string/non-Uint8Array refusals
  for (let i = 0; i < 40; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=utf8-surrogate-${i}`;
    const badUnit = i % 2 === 0 ? rng.nextInt(0xd800, 0xdbff) : rng.nextInt(0xdc00, 0xdfff);
    const badStr = `pre${String.fromCharCode(badUnit)}post`;
    assert.equal(isWellFormedString(badStr), false, `${tag}: lone surrogate`);
    assert.throws(() => encodeUtf8(badStr), Utf8Error, `${tag}: encodeUtf8 refuses lone surrogate`);
  }
  for (const [label, s] of [['reversed', '\udc00\ud800'], ['trailing-high', 'a\ud800'], ['leading-low', '\udfffz']]) {
    assert.equal(isWellFormedString(s), false, `seed=0x${seed.toString(16)} tag=utf8-${label}-wf`);
    assert.throws(() => encodeUtf8(s), Utf8Error, `seed=0x${seed.toString(16)} tag=utf8-${label}-enc`);
  }
  assert.throws(() => encodeUtf8(123), Utf8Error, `seed=0x${seed.toString(16)} tag=utf8-non-string`);
  assert.throws(() => decodeUtf8('abc'), Utf8Error, `seed=0x${seed.toString(16)} tag=utf8-non-uint8`);

  // Targeted RFC 3629 malformed edge vectors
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

test('PBT: RFC 8785 JCS value-preserving oracle, member-order verification, UTF-16 order, depth/container/surrogate refusals', () => {
  const seed = 0x87850003;
  const rng = createPrng(seed);

  // Explicit RFC 8785 Section 3.2.3 UTF-16 ordering: U+10000 [0xD800, 0xDC00] sorts BEFORE U+E000
  const utf16OrderedKeys = ['\r', '1', 'A', 'a', '\u0080', '\u20ac', '\u{10000}', '\u{1f600}', '\ue000', '\ufffd'];
  for (let i = 0; i < utf16OrderedKeys.length; i++) {
    assert.equal(compareUtf16(utf16OrderedKeys[i], utf16OrderedKeys[i]), 0, `seed=0x${seed.toString(16)} tag=utf16-refl-${i}`);
    for (let j = i + 1; j < utf16OrderedKeys.length; j++) {
      assert.equal(compareUtf16(utf16OrderedKeys[i], utf16OrderedKeys[j]), -1, `seed=0x${seed.toString(16)} tag=utf16-lt-${i}-${j}`);
      assert.equal(compareUtf16(utf16OrderedKeys[j], utf16OrderedKeys[i]), 1, `seed=0x${seed.toString(16)} tag=utf16-gt-${i}-${j}`);
    }
  }

  // Exact C0 control-char escape spelling per RFC 8785 / ECMAScript JSON.stringify
  assert.equal(
    canonicalize('\b\t\n\f\r\u0000\u000b\u001f"\\'),
    '"\\b\\t\\n\\f\\r\\u0000\\u000b\\u001f\\"\\\\"',
    `seed=0x${seed.toString(16)} tag=jcs-c0-escapes`,
  );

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
    const expectedNorm = normalizeNullProto(value);
    const canon = canonicalize(value);
    const bytes = canonicalBytes(value);
    assert.deepEqual(bytes, encodeUtf8(canon), `${tag}: canonicalBytes equals encodeUtf8(canonicalize)`);

    // Independent value-preserving oracle via JSON.parse + serialized UTF-16 member-order walker (prevents C-1 circularity!)
    assert.deepEqual(normalizeNullProto(JSON.parse(canon)), expectedNorm, `${tag}: JSON.parse(canon) must preserve exact input value`);
    assertCanonicalKeyOrderInText(canon, `${tag}:key-order`);

    // Permutation invariance
    assert.equal(canonicalize(permuteObjKeys(value)), canon, `${tag}: member-order permutation invariance`);

    // Roundtrip value preservation + idempotence
    const parsed = parseCanonicalJsonBytes(bytes, { maxBytes: bytes.byteLength, maxDepth: 16 });
    assert.deepEqual(normalizeNullProto(parsed), expectedNorm, `${tag}: parseCanonicalJsonBytes preserves exact input value`);
    assert.equal(canonicalize(parsed), canon, `${tag}: parseCanonicalJsonBytes -> canonicalize idempotence`);
    const strictParsed = parseStrictJson(canon, 16);
    assert.deepEqual(normalizeNullProto(strictParsed), expectedNorm, `${tag}: parseStrictJson preserves exact input value`);
    assert.equal(canonicalize(strictParsed), canon, `${tag}: parseStrictJson idempotence`);

    if (bytes.byteLength > 0) {
      assert.throws(
        () => parseCanonicalJsonBytes(bytes, { maxBytes: bytes.byteLength - 1, maxDepth: 16 }),
        err => err instanceof JcsError && err.code === 'TOO_LARGE',
        `${tag}: maxBytes - 1 must refuse TOO_LARGE`,
      );
    }

    const padded = encodeUtf8(` ${canon}`);
    assert.throws(
      () => parseCanonicalJsonBytes(padded, { maxBytes: padded.byteLength, maxDepth: 16 }),
      err => err instanceof JcsError && err.code === 'NON_CANONICAL',
      `${tag}: leading whitespace must refuse NON_CANONICAL`,
    );
  }

  // Exact canonicalize maxDepth (pass at depth 2, fail DEPTH_EXCEEDED at depth 3) & escaped surrogate pair
  assert.equal(canonicalize([[0]], 2), '[[0]]', `seed=0x${seed.toString(16)} tag=jcs-canon-depth-2`);
  assert.throws(
    () => canonicalize([[[0]]], 2),
    err => err instanceof JcsError && err.code === 'DEPTH_EXCEEDED',
    `seed=0x${seed.toString(16)} tag=jcs-canon-depth-3`,
  );
  assert.equal(parseStrictJson('"\\ud83d\\ude80"'), '\u{1F680}', `seed=0x${seed.toString(16)} tag=jcs-escaped-surrogate-pair-strict`);
  assert.throws(
    () => parseCanonicalJsonBytes(encodeUtf8('"\\ud83d\\ude80"'), { maxBytes: 64, maxDepth: 4 }),
    err => err instanceof JcsError && err.code === 'NON_CANONICAL',
    `seed=0x${seed.toString(16)} tag=jcs-escaped-surrogate-pair-noncanon`,
  );

  // Exact JCS error codes & hostile containers/reflection (0 getter hits)
  let getterHits = 0;
  const sparse = new Array(2);
  sparse[0] = 1;
  const decorated = Object.assign([1], { extra: 2 });
  const badKeyObj = Object.create(null);
  badKeyObj['\ud800'] = 1;
  const badJcs = [
    ['neg-zero', () => canonicalize(-0), 'UNSUPPORTED_NUMBER'],
    ['float', () => canonicalize(1.25), 'UNSUPPORTED_NUMBER'],
    ['unsafe-int', () => canonicalize(Number.MAX_SAFE_INTEGER + 1), 'UNSUPPORTED_NUMBER'],
    ['lone-surrogate-str', () => canonicalize('\ud800'), 'INVALID_UNICODE'],
    ['lone-surrogate-key', () => canonicalize(badKeyObj), 'INVALID_UNICODE'],
    ['symbol-key', () => canonicalize({ [Symbol('x')]: 1 }), 'UNSUPPORTED_VALUE'],
    ['sparse-array', () => canonicalize(sparse), 'UNSUPPORTED_VALUE'],
    ['decorated-array', () => canonicalize(decorated), 'UNSUPPORTED_VALUE'],
    ['non-plain-obj', () => canonicalize(new Map()), 'UNSUPPORTED_VALUE'],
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

test('PBT: GF(256) Reed-Solomon algebraic roots, BCH format/version codes, QR matrix structure/mask-optimality, and SVG path reconstruction', () => {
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

      for (let i = 0; i < degree; i++) {
        assert.equal(evalPolyGf256(codeword, independentGfPowAlpha(i)), 0, `${tag}: C(alpha^${i}) === 0`);
      }
      assert.deepEqual(reedSolomonRemainder(codeword, degree), new Uint8Array(degree), `${tag}: remainder of codeword is zero`);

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

  // 2. Exhaustive BCH(15,5) formatInformation & BCH(18,6) versionInformation algebraic checks + data-bit verification
  const formatWords = [];
  for (const level of QR_EC_LEVELS) {
    for (let mask = 0; mask < 8; mask++) {
      const word = formatInformation(level, mask);
      const unmasked = word ^ 0x5412;
      assert.equal(gf2Mod(unmasked, 0x537, 10), 0, `seed=0x${seed.toString(16)} tag=bch-format-${level}-${mask}`);
      assert.equal(unmasked >>> 10, (FORMAT_LEVEL_BITS[level] << 3) | mask, `seed=0x${seed.toString(16)} tag=bch-format-data-${level}-${mask}`);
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

  // 3. Capacity monotonicity & exact qrCapacity fit vs QR_TOO_LARGE at +1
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
  for (const level of QR_EC_LEVELS) {
    const capA = qrCapacity(2, level, 'alphanumeric');
    const fitA = encodeQrMatrix('A'.repeat(capA), { ecLevel: level, maxVersion: 2 });
    assert.equal(fitA.ok, true, `seed=0x${seed.toString(16)} tag=cap-fit-alpha-${level}`);
    assert.equal(fitA.matrix.version, 2, `seed=0x${seed.toString(16)} tag=cap-fit-alpha-v2-${level}`);
    assert.deepEqual(
      encodeQrMatrix('A'.repeat(capA + 1), { ecLevel: level, maxVersion: 2 }),
      { ok: false, code: 'QR_TOO_LARGE' },
      `seed=0x${seed.toString(16)} tag=cap-over-alpha-${level}`,
    );
    const capB = qrCapacity(2, level, 'byte');
    const fitB = encodeQrMatrix('a'.repeat(capB), { ecLevel: level, maxVersion: 2 });
    assert.equal(fitB.ok, true, `seed=0x${seed.toString(16)} tag=cap-fit-byte-${level}`);
    assert.deepEqual(
      encodeQrMatrix('a'.repeat(capB + 1), { ecLevel: level, maxVersion: 2 }),
      { ok: false, code: 'QR_TOO_LARGE' },
      `seed=0x${seed.toString(16)} tag=cap-over-byte-${level}`,
    );
  }
  // INVALID_INPUT on encodeQrMatrix
  for (const [label, text, opts] of [
    ['min-0', 'A', { minVersion: 0 }],
    ['max-41', 'A', { maxVersion: 41 }],
    ['min-gt-max', 'A', { minVersion: 5, maxVersion: 4 }],
    ['mask-neg', 'A', { mask: -1 }],
    ['mask-8', 'A', { mask: 8 }],
    ['lone-surrogate', 'a\ud800', {}],
  ]) {
    assert.deepEqual(encodeQrMatrix(text, opts), { ok: false, code: 'INVALID_INPUT' }, `seed=0x${seed.toString(16)} tag=matrix-bad-${label}`);
  }

  // 4. Randomized encodeQrMatrix + full structural, format/version placement, mask optimality, and SVG path reconstruction
  let alphaCount = 0;
  let byteCount = 0;
  let highVersionCount = 0;
  let autoMaskChecked = 0;
  for (let i = 0; i < 24; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=qr-matrix-${i}`;
    const level = rng.pick(QR_EC_LEVELS);
    const useAlpha = i % 2 === 0;
    const len = i % 6 === 0 ? rng.nextInt(140, 260) : rng.nextInt(1, 60);
    let payload = '';
    if (useAlpha) {
      alphaCount++;
      for (let k = 0; k < len; k++) payload += BASE45_ALPHABET[rng.nextInt(0, BASE45_ALPHABET.length - 1)];
    } else {
      byteCount++;
      payload = 'a';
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
    if (forcedMask !== undefined) {
      assert.equal(m.mask, forcedMask, `${tag}: forced mask honored`);
    } else if (i < 12) {
      // Verify auto-selected mask achieves minimum penaltyScore across all 8 masks
      autoMaskChecked++;
      const chosenScore = penaltyScore(m.rows);
      for (let candidate = 0; candidate < 8; candidate++) {
        const alt = encodeQrMatrix(payload, { ecLevel: level, mask: candidate });
        assert.equal(alt.ok, true, `${tag}: candidate mask ${candidate}`);
        assert.ok(chosenScore <= penaltyScore(alt.matrix.rows), `${tag}: auto mask ${m.mask} must beat or tie mask ${candidate}`);
      }
    }

    const dark = (x, y) => m.rows[y][x] === '1';
    const bitOf = (val, idx) => ((val >>> idx) & 1) !== 0;

    // 3 corner 7x7 finder patterns + white ring-4 separators
    for (const [cx, cy] of [[3, 3], [m.size - 4, 3], [3, m.size - 4]]) {
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const x = cx + dx;
          const y = cy + dy;
          if (x < 0 || x >= m.size || y < 0 || y >= m.size) continue;
          const ring = Math.max(Math.abs(dx), Math.abs(dy));
          assert.equal(dark(x, y), ring !== 2 && ring !== 4, `${tag}: finder/separator at (${x},${y})`);
        }
      }
    }
    assert.equal(dark(8, m.size - 8), true, `${tag}: fixed dark module`);
    for (let t = 8; t < m.size - 8; t++) {
      assert.equal(dark(t, 6), t % 2 === 0, `${tag}: horizontal timing at ${t}`);
      assert.equal(dark(6, t), t % 2 === 0, `${tag}: vertical timing at ${t}`);
    }

    // Full 5x5 alignment patterns (not just center pixel)
    const centres = alignmentPositions(m.version);
    const last = centres.length - 1;
    for (let a = 0; a <= last; a++) {
      for (let b = 0; b <= last; b++) {
        if ((a === 0 && b === 0) || (a === 0 && b === last) || (a === last && b === 0)) continue;
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            assert.equal(dark(centres[a] + dx, centres[b] + dy), Math.max(Math.abs(dx), Math.abs(dy)) !== 1, `${tag}: alignment (${centres[a] + dx},${centres[b] + dy})`);
          }
        }
      }
    }

    // Format information bits in BOTH redundant copies
    const fmt = formatInformation(m.ecLevel, m.mask);
    for (let k = 0; k <= 5; k++) assert.equal(dark(8, k), bitOf(fmt, k), `${tag}: fmt copy1 bit ${k}`);
    assert.equal(dark(8, 7), bitOf(fmt, 6), `${tag}: fmt copy1 bit 6`);
    assert.equal(dark(8, 8), bitOf(fmt, 7), `${tag}: fmt copy1 bit 7`);
    assert.equal(dark(7, 8), bitOf(fmt, 8), `${tag}: fmt copy1 bit 8`);
    for (let k = 9; k < 15; k++) assert.equal(dark(14 - k, 8), bitOf(fmt, k), `${tag}: fmt copy1 bit ${k}`);
    for (let k = 0; k < 8; k++) assert.equal(dark(m.size - 1 - k, 8), bitOf(fmt, k), `${tag}: fmt copy2 bit ${k}`);
    for (let k = 8; k < 15; k++) assert.equal(dark(8, m.size - 15 + k), bitOf(fmt, k), `${tag}: fmt copy2 bit ${k}`);

    // Version information bits (versions >= 7) in BOTH copies
    if (m.version >= 7) {
      const ver = versionInformation(m.version);
      for (let k = 0; k < 18; k++) {
        const a = m.size - 11 + (k % 3);
        const b = Math.floor(k / 3);
        assert.equal(dark(a, b), bitOf(ver, k), `${tag}: ver copy1 bit ${k}`);
        assert.equal(dark(b, a), bitOf(ver, k), `${tag}: ver copy2 bit ${k}`);
      }
    }

    // SVG rendering + exact dark-module path reconstruction (prevents blank/wrong SVG mutation!)
    const quiet = rng.nextInt(MIN_QUIET_ZONE_MODULES, 8);
    const scale = rng.nextInt(1, 8);
    const svg = renderQrSvg(m, { quietZone: quiet, moduleSize: scale });
    const extent = m.size + quiet * 2;
    const pixels = extent * scale;
    assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" '), `${tag}: exact static SVG namespace`);
    assert.ok(svg.includes(`width="${pixels}" height="${pixels}"`), `${tag}: SVG pixel dimensions`);
    assert.ok(svg.includes(`viewBox="0 0 ${extent} ${extent}"`), `${tag}: SVG viewBox`);
    const svgWithoutNs = svg.slice('<svg xmlns="http://www.w3.org/2000/svg" '.length);
    assert.doesNotMatch(svgWithoutNs, /<script|href=|xlink:|http:|https:|javascript:/i, `${tag}: no scripts or links`);
    assert.deepEqual(reconstructRowsFromSvg(svg, m.size, quiet, `${tag}:svg-reconstruct`), [...m.rows], `${tag}: SVG path must match matrix rows bit-for-bit`);
  }
  assert.ok(alphaCount > 0 && byteCount > 0 && highVersionCount > 0 && autoMaskChecked > 0, `seed=0x${seed.toString(16)} tag=qr-matrix-coverage`);

  // renderQrSvg RangeError option/color-XSS/matrix refusals
  const sampleRes = encodeQrMatrix('HELLO', { ecLevel: 'M' });
  assert.equal(sampleRes.ok, true, `seed=0x${seed.toString(16)} tag=svg-sample-matrix-ok`);
  const sampleMatrix = sampleRes.matrix;
  for (const [label, mat, opts] of [
    ['quiet-3', sampleMatrix, { quietZone: 3 }],
    ['quiet-65', sampleMatrix, { quietZone: 65 }],
    ['quiet-float', sampleMatrix, { quietZone: 4.5 }],
    ['scale-0', sampleMatrix, { moduleSize: 0 }],
    ['scale-65', sampleMatrix, { moduleSize: 65 }],
    ['scale-float', sampleMatrix, { moduleSize: 2.5 }],
    ['dark-xss', sampleMatrix, { dark: '" /><script>alert(1)</script>' }],
    ['light-named', sampleMatrix, { light: 'white' }],
    ['dark-5hex', sampleMatrix, { dark: '#12345' }],
    ['bad-matrix-size', { ...sampleMatrix, size: sampleMatrix.size + 1 }, {}],
    ['bad-matrix-char', { ...sampleMatrix, rows: sampleMatrix.rows.map((r, idx) => (idx === 0 ? `2${r.slice(1)}` : r)) }, {}],
  ]) {
    assert.throws(() => renderQrSvg(mat, opts), RangeError, `seed=0x${seed.toString(16)} tag=svg-bad-${label}`);
  }
});

test('PBT: QR text envelope E2E roundtrip, adversarial security gates, clock/expiry/verifier checks, and createReplayLedger stateful model', async () => {
  const seed = 0x57a7e005;
  const rng = createPrng(seed);
  const nowBase = 1_800_000_000;
  const evmChain = 'evm:1';
  const solChain = `solana:${randomSolanaKey(rng)}`;
  const allowedChains = [evmChain, solChain];
  const VERIFIER_PROFILE = 'ed25519-test-v1';

  const expectedSigHex = async (pubHex, author, digest) => {
    const preimage = encodeUtf8(`${pubHex}:${author}:`);
    const buf = new Uint8Array(preimage.length + digest.length);
    buf.set(preimage, 0);
    buf.set(digest, preimage.length);
    const h1 = createHash('sha256').update(buf).digest('hex');
    const h2 = createHash('sha256').update(`${h1}:2`).digest('hex');
    return h1 + h2;
  };
  const keyToAuthor = new Map();
  let lastVerifiedBinding = null;
  let verifierCalls = 0;
  const inviteVerifier = {
    profile: VERIFIER_PROFILE,
    publicKeyBytes: 32,
    signatureBytes: 64,
    async verify({ digest, signature, binding }) {
      verifierCalls++;
      lastVerifiedBinding = binding;
      const boundTo = keyToAuthor.get(signature.publicKey);
      if (!boundTo) return { ok: false };
      const want = await expectedSigHex(signature.publicKey, boundTo, digest);
      return signature.value === want ? { ok: true, publicKey: signature.publicKey, boundTo } : { ok: false };
    },
  };

  // Display grouping helper invariants
  for (let i = 0; i < 40; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=group-${i}`;
    const addr = i % 2 === 0 ? randomEvmAddress(rng) : randomSolanaKey(rng);
    assert.equal(groupForDisplay(addr).replaceAll(' ', ''), addr, `${tag}: groupForDisplay strips back to input`);
    const digits = String(rng.nextInt(1, 999_999_999));
    assert.equal(groupDigits(digits).replaceAll(' ', ''), digits, `${tag}: groupDigits strips back to digits`);
  }
  assert.throws(() => groupForDisplay('abcd', 0), RangeError, `seed=0x${seed.toString(16)} tag=group-size-0`);

  // 1. End-to-end createQrEnvelope -> encodeQrText -> decodeQrText across all 5 types + metadata & both recovery formats
  const typeHits = new Map();
  const sampleTypes = ['public-address', 'trade-invite', 'payment-request', 'release-fingerprint', 'recovery-fingerprint'];
  const validEncodedSamples = [];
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
        amount: i === 2 ? U256_MAX.toString() : i === 7 ? U64_MAX.toString() : String(rng.nextInt(1, 9_999_999)),
      };
    } else if (type === 'trade-invite') {
      author = rng.hex(32);
      payload = { ad: `30078:${author}:p2p-offramp:v1:${rng.hex(32)}`, termsHash: rng.hex(32) };
    } else if (type === 'release-fingerprint') {
      payload = { channel: `ch-${i}`, releaseId: i === 3 ? rng.hex(20) : `rel-${i}.0`, sequence: i + 1, manifestSha256: rng.hex(32) };
    } else {
      const fmt = i % 2 === 0 ? 'p2p-offramp-backup/v1' : 'p2p-offramp/offline-recovery-references/v1';
      payload = { format: fmt, byteLength: rng.nextInt(1, 100_000), sha256: rng.hex(32) };
    }

    const originHint = i % 3 === 0 ? 'app.example.invalid' : null;
    const reqBytes = rng.bytes(16);
    const created = await createQrEnvelope(
      { type, chain, payload, originHint, ...(type === 'trade-invite' ? { lifetimeSeconds: 600 } : {}) },
      { sha256: nodeSha256, randomBytes: () => reqBytes, nowSeconds: () => nowBase },
    );
    assert.equal(created.ok, true, `${tag}: createQrEnvelope must succeed`);
    let env = created.envelope;

    let useVerified = false;
    if (type === 'trade-invite' && i % 2 === 0) {
      useVerified = true;
      const pubHex = rng.hex(32);
      keyToAuthor.set(pubHex, author);
      const expectedDigest = new Uint8Array(await nodeSha256(encodeUtf8(`p2p-offramp-qr/v1/trade-invite/signing-digest\0${canonicalize(env)}`)));
      const digestRes = await inviteSigningDigest(env, nodeSha256);
      assert.equal(digestRes.ok, true, `${tag}: inviteSigningDigest must succeed`);
      assert.deepEqual(digestRes.digest, expectedDigest, `${tag}: inviteSigningDigest must match independent domain-separated oracle`);
      const attached = attachInviteSignature(env, {
        profile: VERIFIER_PROFILE,
        publicKey: pubHex,
        value: await expectedSigHex(pubHex, author, expectedDigest),
      });
      assert.equal(attached.ok, true, `${tag}: attachInviteSignature must succeed`);
      env = attached.envelope;
    }

    const encoded = await encodeQrText(env, { sha256: nodeSha256, nowSeconds: () => nowBase });
    assert.equal(encoded.ok, true, `${tag}: encodeQrText must succeed`);
    assert.equal(encoded.text.startsWith(QR_TEXT_PREFIX), true, `${tag}: prefix`);
    assert.equal(encoded.withinGenerationTarget, encoded.envelopeBytes <= encoded.generationTargetBytes, `${tag}: target flag`);
    const qrMat = encodeQrMatrix(encoded.text);
    assert.equal(qrMat.ok, true, `${tag}: QR text fits matrix`);
    assert.equal(qrMat.matrix.mode, 'alphanumeric', `${tag}: QR text stays in alphanumeric mode`);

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
    assert.equal(decoded.review.authenticated, useVerified, `${tag}: authenticated`);
    assert.equal(decoded.review.originHint, originHint, `${tag}: originHint`);
    assert.equal(decoded.review.expiryAuthenticated, useVerified && decoded.review.expiresAt !== null, `${tag}: expiryAuthenticated`);
    assert.equal(decoded.review.secondsUntilExpiry, decoded.review.expiresAt === null ? null : decoded.review.expiresAt - (nowBase + 10), `${tag}: secondsUntilExpiry`);
    assert.ok(decoded.review.display.length > 0, `${tag}: display fields present`);
    assert.ok(decoded.review.warnings.includes('payload-hash-is-not-authentication'), `${tag}: baseline warning`);
    if (originHint !== null) assert.ok(decoded.review.warnings.includes('origin-hint-display-only'), `${tag}: originHint warning`);
    if (useVerified) {
      assert.equal(lastVerifiedBinding?.author, author, `${tag}: verifier binding author`);
      assert.equal(lastVerifiedBinding?.termsHash, payload.termsHash, `${tag}: verifier binding termsHash`);
      assert.equal(lastVerifiedBinding?.requestId, env.requestId, `${tag}: verifier binding requestId`);
    }
    validEncodedSamples.push({ type, env, text: encoded.text, useVerified, author, chain });
    typeHits.set(type, (typeHits.get(type) ?? 0) + 1);
  }
  for (const t of sampleTypes) {
    assert.equal(typeHits.get(t), 5, `seed=0x${seed.toString(16)} tag=qr-e2e-cov-${t}`);
  }

  // 2. Adversarial QR security gates: tamper, prefix, space-no-trim, clock skew/expiry/backwards, secrets/URLs/wc:, chains, downgrade, verifier attestation
  const tagAdv = `seed=0x${seed.toString(16)} tag=qr-adv`;
  const signedSample = validEncodedSamples.find(s => s.type === 'trade-invite' && s.useVerified);
  const unsignedInvite = validEncodedSamples.find(s => s.type === 'trade-invite' && !s.useVerified);
  const addrSample = validEncodedSamples.find(s => s.type === 'public-address');
  assert.ok(signedSample && unsignedInvite && addrSample, `${tagAdv}: required samples exist`);

  // Prefix & no-trim refusals
  assert.deepEqual(
    await decodeQrText(`P2POFFRAMP:2:${signedSample.text.slice(QR_TEXT_PREFIX.length)}`, { sha256: nodeSha256, nowSeconds: () => nowBase, chains: allowedChains }),
    { ok: false, code: 'VERSION_UNSUPPORTED' },
    `${tagAdv}: v2 prefix -> VERSION_UNSUPPORTED`,
  );
  assert.deepEqual(
    await decodeQrText('NOT_P2POFFRAMP:1:00', { sha256: nodeSha256, nowSeconds: () => nowBase, chains: allowedChains }),
    { ok: false, code: 'FORMAT_UNSUPPORTED' },
    `${tagAdv}: unknown prefix -> FORMAT_UNSUPPORTED`,
  );
  assert.deepEqual(
    await decodeQrText(` ${signedSample.text}`, { sha256: nodeSha256, nowSeconds: () => nowBase, chains: allowedChains }),
    { ok: false, code: 'FORMAT_UNSUPPORTED' },
    `${tagAdv}: leading space must not be trimmed`,
  );
  assert.deepEqual(
    await decodeQrText(`${signedSample.text} `, { sha256: nodeSha256, nowSeconds: () => nowBase, chains: allowedChains }),
    { ok: false, code: 'INVALID_ENCODING' },
    `${tagAdv}: trailing space is a base45 char and must not be trimmed`,
  );
  assert.deepEqual(
    await decodeQrText('wc:a1b2c3@2?relay-protocol=irn&symKey=deadbeef', { sha256: nodeSha256, nowSeconds: () => nowBase, chains: allowedChains }),
    { ok: false, code: 'WALLET_SESSION_REFUSED' },
    `${tagAdv}: wc: URI -> WALLET_SESSION_REFUSED`,
  );
  assert.deepEqual(
    await decodeQrText('https://evil.example.invalid/pay', { sha256: nodeSha256, nowSeconds: () => nowBase, chains: allowedChains }),
    { ok: false, code: 'URL_REFUSED' },
    `${tagAdv}: URL -> URL_REFUSED`,
  );

  // Secret refusal with 0 sha256 calls in createQrEnvelope + decodeQrText secret refusal
  const secretTexts = [
    ['nsec', `nsec1${'q'.repeat(58)}`],
    ['xprv', `xprv${'2'.repeat(108)}`],
    ['mnemonic', 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima'],
    ['pem', '-----BEGIN PRIVATE KEY-----'],
    ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig'],
    ['hex32-0x', `0x${'ab'.repeat(32)}`],
  ];
  for (const [label, secretVal] of secretTexts) {
    assert.deepEqual(
      await decodeQrText(secretVal, { sha256: nodeSha256, nowSeconds: () => nowBase, chains: allowedChains }),
      { ok: false, code: 'SECRET_REFUSED' },
      `${tagAdv}: decode secret ${label}`,
    );
  }
  let secretHashCalls = 0;
  const countingSha = async b => { secretHashCalls++; return nodeSha256(b); };
  const secretKeyCreate = await createQrEnvelope(
    { type: 'release-fingerprint', chain: null, payload: { channel: 'main', releaseId: 'v1', sequence: 1, manifestSha256: rng.hex(32), privateKey: 'abc' } },
    { sha256: countingSha, randomBytes: () => rng.bytes(16), nowSeconds: () => nowBase },
  );
  assert.deepEqual(secretKeyCreate, { ok: false, code: 'SECRET_REFUSED' }, `${tagAdv}: secret key name refused`);
  const secretHexRelease = await createQrEnvelope(
    { type: 'release-fingerprint', chain: null, payload: { channel: 'main', releaseId: 'a'.repeat(36), sequence: 1, manifestSha256: rng.hex(32) } },
    { sha256: countingSha, randomBytes: () => rng.bytes(16), nowSeconds: () => nowBase },
  );
  assert.deepEqual(secretHexRelease, { ok: false, code: 'SECRET_REFUSED' }, `${tagAdv}: 36-hex releaseId refused as secret`);
  assert.equal(secretHashCalls, 0, `${tagAdv}: secret payload must never reach sha256`);

  // Payload tamper -> HASH_MISMATCH; signed envelope tamper with recomputed payloadSha256 -> SIGNATURE_INVALID
  const tamperedPayloadEnv = { ...addrSample.env, payload: { address: randomEvmAddress(rng) } };
  const tamperedPayloadText = QR_TEXT_PREFIX + encodeBase45(canonicalBytes(tamperedPayloadEnv));
  assert.deepEqual(
    await decodeQrText(tamperedPayloadText, { sha256: nodeSha256, nowSeconds: () => nowBase, chains: allowedChains }),
    { ok: false, code: 'HASH_MISMATCH' },
    `${tagAdv}: payload tamper -> HASH_MISMATCH`,
  );
  const tamperedSignedEnv = { ...signedSample.env, originHint: 'tampered.example.invalid' };
  const tamperedSignedText = QR_TEXT_PREFIX + encodeBase45(canonicalBytes(tamperedSignedEnv));
  assert.deepEqual(
    await decodeQrText(tamperedSignedText, { sha256: nodeSha256, nowSeconds: () => nowBase, chains: allowedChains, inviteVerifier }),
    { ok: false, code: 'SIGNATURE_INVALID' },
    `${tagAdv}: signed field tamper -> SIGNATURE_INVALID`,
  );

  // Exact clock-skew, expiry, backwards-clock, and invite-lifetime boundaries
  const exactSkewOk = await decodeQrText(unsignedInvite.text, {
    sha256: nodeSha256,
    nowSeconds: () => unsignedInvite.env.createdAt - MAX_FUTURE_SKEW_SECONDS,
    chains: allowedChains,
  });
  assert.equal(exactSkewOk.ok, true, `${tagAdv}: exact MAX_FUTURE_SKEW_SECONDS succeeds`);
  assert.deepEqual(
    await decodeQrText(unsignedInvite.text, {
      sha256: nodeSha256,
      nowSeconds: () => unsignedInvite.env.createdAt - MAX_FUTURE_SKEW_SECONDS - 1,
      chains: allowedChains,
    }),
    { ok: false, code: 'NOT_YET_VALID' },
    `${tagAdv}: MAX_FUTURE_SKEW_SECONDS + 1 -> NOT_YET_VALID`,
  );
  const exactExpiryOk = await decodeQrText(unsignedInvite.text, {
    sha256: nodeSha256,
    nowSeconds: () => unsignedInvite.env.expiresAt - EXPIRY_SAFETY_MARGIN_SECONDS - 1,
    chains: allowedChains,
  });
  assert.equal(exactExpiryOk.ok, true, `${tagAdv}: expiresAt - margin - 1 succeeds`);
  assert.deepEqual(
    await decodeQrText(unsignedInvite.text, {
      sha256: nodeSha256,
      nowSeconds: () => unsignedInvite.env.expiresAt - EXPIRY_SAFETY_MARGIN_SECONDS,
      chains: allowedChains,
    }),
    { ok: false, code: 'EXPIRED' },
    `${tagAdv}: expiresAt - margin -> EXPIRED`,
  );
  let clockStep = 0;
  const backwardsTimes = [
    unsignedInvite.env.expiresAt - EXPIRY_SAFETY_MARGIN_SECONDS,
    unsignedInvite.env.createdAt,
    unsignedInvite.env.createdAt,
  ];
  assert.deepEqual(
    await decodeQrText(unsignedInvite.text, {
      sha256: nodeSha256,
      nowSeconds: () => backwardsTimes[Math.min(clockStep++, backwardsTimes.length - 1)],
      chains: allowedChains,
    }),
    { ok: false, code: 'EXPIRED' },
    `${tagAdv}: backwards clock must not undo expiry`,
  );
  const invPayload = { ad: `30078:${rng.hex(32)}:p2p-offramp:v1:${rng.hex(32)}`, termsHash: rng.hex(32) };
  assert.deepEqual(
    await createQrEnvelope(
      { type: 'trade-invite', chain: evmChain, payload: invPayload, lifetimeSeconds: MIN_INVITE_LIFETIME_SECONDS - 1 },
      { sha256: nodeSha256, randomBytes: () => rng.bytes(16), nowSeconds: () => nowBase },
    ),
    { ok: false, code: 'INVALID_INPUT' },
    `${tagAdv}: lifetime < MIN -> INVALID_INPUT`,
  );
  assert.deepEqual(
    await createQrEnvelope(
      { type: 'trade-invite', chain: evmChain, payload: invPayload, lifetimeSeconds: MAX_INVITE_LIFETIME_SECONDS + 1 },
      { sha256: nodeSha256, randomBytes: () => rng.bytes(16), nowSeconds: () => nowBase },
    ),
    { ok: false, code: 'LIFETIME_EXCEEDED' },
    `${tagAdv}: lifetime > MAX -> LIFETIME_EXCEEDED`,
  );

  // Chain allowlist, expectedChain, non-signable type refusals, Solana > U64_MAX amount refusal
  assert.deepEqual(
    await decodeQrText(addrSample.text, { sha256: nodeSha256, nowSeconds: () => nowBase, chains: [solChain] }),
    { ok: false, code: 'CHAIN_UNSUPPORTED' },
    `${tagAdv}: unlisted chain -> CHAIN_UNSUPPORTED`,
  );
  assert.deepEqual(
    await decodeQrText(addrSample.text, { sha256: nodeSha256, nowSeconds: () => nowBase, chains: allowedChains, expectedChain: solChain }),
    { ok: false, code: 'CHAIN_MISMATCH' },
    `${tagAdv}: wrong expectedChain -> CHAIN_MISMATCH`,
  );
  assert.deepEqual(
    attachInviteSignature(addrSample.env, { profile: VERIFIER_PROFILE, publicKey: rng.hex(32), value: rng.hex(64) }),
    { ok: false, code: 'SIGNATURE_UNSUPPORTED' },
    `${tagAdv}: attachInviteSignature on non-invite`,
  );
  assert.deepEqual(
    await inviteSigningDigest(addrSample.env, nodeSha256),
    { ok: false, code: 'SIGNATURE_UNSUPPORTED' },
    `${tagAdv}: inviteSigningDigest on non-invite`,
  );
  assert.deepEqual(
    await createQrEnvelope(
      { type: 'payment-request', chain: solChain, payload: { recipient: randomSolanaKey(rng), asset: 'native', amount: (U64_MAX + 1n).toString() } },
      { sha256: nodeSha256, randomBytes: () => rng.bytes(16), nowSeconds: () => nowBase },
    ),
    { ok: false, code: 'INVALID_PAYLOAD' },
    `${tagAdv}: Solana payment-request > U64_MAX refused`,
  );

  // Signature downgrade, opt-out review warnings, & verifier attestation / size-precheck / throw refusals
  assert.deepEqual(
    await decodeQrText(unsignedInvite.text, { sha256: nodeSha256, nowSeconds: () => nowBase, chains: allowedChains, inviteVerifier }),
    { ok: false, code: 'SIGNATURE_REQUIRED' },
    `${tagAdv}: verifier present defaults to SIGNATURE_REQUIRED`,
  );
  assert.deepEqual(
    await decodeQrText(signedSample.text, {
      sha256: nodeSha256,
      nowSeconds: () => nowBase,
      chains: allowedChains,
      inviteVerifier: { ...inviteVerifier, profile: 'other-profile-v1' },
    }),
    { ok: false, code: 'PROFILE_UNSUPPORTED' },
    `${tagAdv}: wrong verifier profile -> PROFILE_UNSUPPORTED`,
  );
  // Explicit requireInviteSignature: false review-only opt-out for unsigned & mismatched-profile invites
  const optOutUnsigned = await decodeQrText(unsignedInvite.text, {
    sha256: nodeSha256,
    nowSeconds: () => nowBase,
    chains: allowedChains,
    inviteVerifier,
    requireInviteSignature: false,
  });
  assert.equal(optOutUnsigned.ok, true, `${tagAdv}: opt-out unsigned succeeds`);
  assert.equal(optOutUnsigned.review.authenticated, false, `${tagAdv}: opt-out unsigned unauthenticated`);
  assert.equal(optOutUnsigned.review.signature, 'absent', `${tagAdv}: opt-out unsigned signature=absent`);
  assert.ok(optOutUnsigned.review.warnings.includes('unauthenticated'), `${tagAdv}: opt-out unsigned warning unauthenticated`);
  assert.ok(optOutUnsigned.review.warnings.includes('unsigned-invite'), `${tagAdv}: opt-out unsigned warning unsigned-invite`);
  assert.ok(optOutUnsigned.review.warnings.includes('expiry-advisory'), `${tagAdv}: opt-out unsigned warning expiry-advisory`);

  const optOutProfile = await decodeQrText(signedSample.text, {
    sha256: nodeSha256,
    nowSeconds: () => nowBase,
    chains: allowedChains,
    inviteVerifier: { ...inviteVerifier, profile: 'other-profile-v1' },
    requireInviteSignature: false,
  });
  assert.equal(optOutProfile.ok, true, `${tagAdv}: opt-out wrong profile succeeds`);
  assert.equal(optOutProfile.review.authenticated, false, `${tagAdv}: opt-out wrong profile unauthenticated`);
  assert.equal(optOutProfile.review.signature, 'unverified', `${tagAdv}: opt-out wrong profile signature=unverified`);
  assert.ok(optOutProfile.review.warnings.includes('signature-profile-unknown'), `${tagAdv}: opt-out wrong profile warning`);

  assert.deepEqual(
    await decodeQrText(unsignedInvite.text, { sha256: nodeSha256, nowSeconds: () => nowBase, chains: allowedChains, requireInviteSignature: true }),
    { ok: false, code: 'INVALID_INPUT' },
    `${tagAdv}: requireInviteSignature without verifier -> INVALID_INPUT`,
  );
  for (const [vLabel, badVerdict] of [
    ['bare-ok', { ok: true }],
    ['wrong-pubkey', { ok: true, publicKey: '00'.repeat(32), boundTo: signedSample.author }],
    ['wrong-boundTo', { ok: true, publicKey: signedSample.env.signature.publicKey, boundTo: '00'.repeat(32) }],
  ]) {
    assert.deepEqual(
      await decodeQrText(signedSample.text, {
        sha256: nodeSha256,
        nowSeconds: () => nowBase,
        chains: allowedChains,
        inviteVerifier: { ...inviteVerifier, async verify() { return badVerdict; } },
      }),
      { ok: false, code: 'SIGNATURE_INVALID' },
      `${tagAdv}: verifier attestation ${vLabel} -> SIGNATURE_INVALID`,
    );
  }
  const callsBeforeSize = verifierCalls;
  assert.deepEqual(
    await decodeQrText(signedSample.text, {
      sha256: nodeSha256,
      nowSeconds: () => nowBase,
      chains: allowedChains,
      inviteVerifier: { ...inviteVerifier, signatureBytes: 32 },
    }),
    { ok: false, code: 'SIGNATURE_INVALID' },
    `${tagAdv}: wrong signatureBytes refused before verify()`,
  );
  assert.deepEqual(
    await decodeQrText(signedSample.text, {
      sha256: nodeSha256,
      nowSeconds: () => nowBase,
      chains: allowedChains,
      inviteVerifier: { ...inviteVerifier, publicKeyBytes: 16 },
    }),
    { ok: false, code: 'SIGNATURE_INVALID' },
    `${tagAdv}: wrong publicKeyBytes refused before verify()`,
  );
  assert.equal(verifierCalls, callsBeforeSize, `${tagAdv}: verify() must not run on wrong signature or publicKey size`);
  assert.deepEqual(
    await decodeQrText(signedSample.text, {
      sha256: nodeSha256,
      nowSeconds: () => nowBase,
      chains: allowedChains,
      inviteVerifier: { ...inviteVerifier, async verify() { throw new Error('hsm offline'); } },
    }),
    { ok: false, code: 'UNAVAILABLE' },
    `${tagAdv}: throwing verifier -> UNAVAILABLE`,
  );

  // 3. Stateful model-checked createReplayLedger campaign (including expiresAt === null & full seen() parity)
  let clockNow = nowBase;
  const maxEntries = 4;
  const retention = 300;
  const ledger = createReplayLedger({ nowSeconds: () => clockNow, maxEntries, retentionSeconds: retention });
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

  async function makeReview({ requestIdBytes, verified, lifetimeSeconds, createdAt, nonExpiring = false }) {
    if (nonExpiring) {
      const created = await createQrEnvelope(
        { type: 'public-address', chain: evmChain, payload: { address: randomEvmAddress(rng) } },
        { sha256: nodeSha256, randomBytes: () => requestIdBytes, nowSeconds: () => createdAt },
      );
      assert.equal(created.ok, true, `seed=0x${seed.toString(16)} tag=ledger-mk-addr`);
      const enc = await encodeQrText(created.envelope, { sha256: nodeSha256, nowSeconds: () => createdAt });
      assert.equal(enc.ok, true, `seed=0x${seed.toString(16)} tag=ledger-mk-addr-enc`);
      const dec = await decodeQrText(enc.text, { sha256: nodeSha256, nowSeconds: () => createdAt, chains: allowedChains });
      assert.equal(dec.ok, true, `seed=0x${seed.toString(16)} tag=ledger-mk-addr-dec`);
      assert.equal(dec.review.expiresAt, null, `seed=0x${seed.toString(16)} tag=ledger-addr-null-exp`);
      return dec.review;
    }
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
      const expectedDigest = new Uint8Array(await nodeSha256(encodeUtf8(`p2p-offramp-qr/v1/trade-invite/signing-digest\0${canonicalize(env)}`)));
      const digestRes = await inviteSigningDigest(env, nodeSha256);
      assert.equal(digestRes.ok, true, `seed=0x${seed.toString(16)} tag=ledger-mk-digest`);
      assert.deepEqual(digestRes.digest, expectedDigest, `seed=0x${seed.toString(16)} tag=ledger-mk-digest-oracle`);
      const attached = attachInviteSignature(env, {
        profile: VERIFIER_PROFILE,
        publicKey: pubHex,
        value: await expectedSigHex(pubHex, author, expectedDigest),
      });
      assert.equal(attached.ok, true, `seed=0x${seed.toString(16)} tag=ledger-mk-attach`);
      env = attached.envelope;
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
  let admittedNonExpiring = 0;
  let evictedUnprotected = 0;
  let prePoisonUpgrades = 0;
  let replayedHits = 0;
  let expiredHits = 0;
  let fullHits = 0;
  let retiredHits = 0;

  const assertFullSeenParity = tag => {
    purgeModel(clockNow);
    assert.equal(ledger.seen('00'.repeat(16)), model.has('00'.repeat(16)), `${tag}: sentinel seen triggers lazy purge`);
    for (const r of knownReviews) {
      assert.equal(ledger.seen(r.requestId), model.has(r.requestId), `${tag}: seen(${r.requestId}) must match model`);
    }
    assert.equal(ledger.size, model.size, `${tag}: ledger size matches model`);
  };

  for (let step = 0; step < 80; step++) {
    const tag = `seed=0x${seed.toString(16)} tag=ledger-step-${step}`;
    const action = step < 6
      ? (step % 3 === 0 ? 'new-nonexpiring' : step % 3 === 1 ? 'new-unprotected' : 'new-protected')
      : rng.pick(['new-unprotected', 'new-nonexpiring', 'new-protected', 'replay', 'pre-poison', 'advance-clock', 'fill-protected']);

    if (action === 'advance-clock') {
      const prevSize = model.size;
      clockNow += rng.pick([50, 200, 450, 900]);
      purgeModel(clockNow);
      if (model.size < prevSize) retiredHits++;
      assertFullSeenParity(tag);
      continue;
    }

    if (action === 'pre-poison') {
      const sharedId = rng.bytes(16);
      const unsignedRev = await makeReview({ requestIdBytes: sharedId, verified: false, lifetimeSeconds: 600, createdAt: clockNow });
      const verifiedRev = await makeReview({ requestIdBytes: sharedId, verified: true, lifetimeSeconds: 600, createdAt: clockNow });
      const r1 = ledger.admit(unsignedRev);
      purgeModel(clockNow);
      const can1 = !model.has(unsignedRev.requestId) && (model.size < maxEntries || evictOldestModel());
      if (can1) {
        model.set(unsignedRev.requestId, { retireAt: Math.min(unsignedRev.expiresAt, clockNow + retention) + MAX_FUTURE_SKEW_SECONDS, protected: false });
        knownReviews.push(unsignedRev);
        assert.equal(r1.ok, true, `${tag}: pre-poison unsigned admit`);
        const r2 = ledger.admit(verifiedRev);
        assert.equal(r2.ok, true, `${tag}: verified invite MUST override pre-poisoned unsigned entry`);
        model.delete(verifiedRev.requestId);
        model.set(verifiedRev.requestId, { retireAt: verifiedRev.expiresAt + MAX_FUTURE_SKEW_SECONDS, protected: true });
        knownReviews.push(verifiedRev);
        prePoisonUpgrades++;
        assert.deepEqual(ledger.admit(verifiedRev), { ok: false, code: 'REPLAYED' }, `${tag}: replay after upgrade`);
        replayedHits++;
      } else {
        assert.deepEqual(r1, { ok: false, code: 'REPLAY_LEDGER_FULL' }, `${tag}: full protected ledger rejects unsigned`);
        fullHits++;
      }
      assertFullSeenParity(tag);
      continue;
    }

    if (action === 'fill-protected') {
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
      assertFullSeenParity(tag);
      continue;
    }

    let review;
    if (action === 'replay' && knownReviews.length > 0) {
      review = rng.pick(knownReviews);
    } else if (action === 'new-nonexpiring') {
      review = await makeReview({ requestIdBytes: rng.bytes(16), verified: false, lifetimeSeconds: null, createdAt: clockNow, nonExpiring: true });
    } else {
      const verified = action === 'new-protected';
      const lifetime = rng.pick([120, 400, 900]);
      const createdAt = step % 13 === 0 ? clockNow - lifetime + EXPIRY_SAFETY_MARGIN_SECONDS : clockNow;
      review = await makeReview({ requestIdBytes: rng.bytes(16), verified, lifetimeSeconds: lifetime, createdAt });
    }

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
        else if (review.expiresAt === null) admittedNonExpiring++;
        else admittedUnprotected++;
        knownReviews.push(review);
      }
    }
    assert.deepEqual(actual, expected, `${tag}: admit must match independent model`);
    assertFullSeenParity(tag);
  }

  assert.ok(admittedProtected > 0, `seed=0x${seed.toString(16)} tag=ledger-cov-prot`);
  assert.ok(admittedUnprotected > 0, `seed=0x${seed.toString(16)} tag=ledger-cov-unprot`);
  assert.ok(admittedNonExpiring > 0, `seed=0x${seed.toString(16)} tag=ledger-cov-nonexp`);
  assert.ok(evictedUnprotected > 0, `seed=0x${seed.toString(16)} tag=ledger-cov-evict`);
  assert.ok(prePoisonUpgrades > 0, `seed=0x${seed.toString(16)} tag=ledger-cov-prepoison`);
  assert.ok(replayedHits > 0, `seed=0x${seed.toString(16)} tag=ledger-cov-replayed`);
  assert.ok(expiredHits > 0, `seed=0x${seed.toString(16)} tag=ledger-cov-expired`);
  assert.ok(fullHits > 0, `seed=0x${seed.toString(16)} tag=ledger-cov-full`);
  assert.ok(retiredHits > 0, `seed=0x${seed.toString(16)} tag=ledger-cov-retired`);

  // Expired verified review with same requestId as an existing unsigned entry MUST refuse EXPIRED AND keep unsigned entry intact!
  let freshClock = nowBase + 10_000;
  const isoLedger = createReplayLedger({ nowSeconds: () => freshClock, maxEntries: 4, retentionSeconds: 600 });
  const sharedExpId = rng.bytes(16);
  const liveUnsigned = await makeReview({ requestIdBytes: sharedExpId, verified: false, lifetimeSeconds: 600, createdAt: freshClock });
  const expiredVerified = await makeReview({ requestIdBytes: sharedExpId, verified: true, lifetimeSeconds: 120, createdAt: freshClock - 100 });
  assert.deepEqual(isoLedger.admit(liveUnsigned), { ok: true }, `seed=0x${seed.toString(16)} tag=ledger-exp-override-seed`);
  assert.deepEqual(isoLedger.admit(expiredVerified), { ok: false, code: 'EXPIRED' }, `seed=0x${seed.toString(16)} tag=ledger-exp-override-refuse`);
  assert.equal(isoLedger.seen(liveUnsigned.requestId), true, `seed=0x${seed.toString(16)} tag=ledger-exp-override-preserved`);

  // Constructor bounds, lookalike non-branded review, and throwing / invalid clock fail-closed
  assert.throws(() => createReplayLedger(null), TypeError, `seed=0x${seed.toString(16)} tag=ledger-ctor-null`);
  assert.throws(() => createReplayLedger({ nowSeconds: () => 1, maxEntries: 0 }), RangeError, `seed=0x${seed.toString(16)} tag=ledger-ctor-max0`);
  assert.throws(() => createReplayLedger({ nowSeconds: () => 1, maxEntries: 65_537 }), RangeError, `seed=0x${seed.toString(16)} tag=ledger-ctor-maxover`);
  assert.throws(() => createReplayLedger({ nowSeconds: () => 1, retentionSeconds: 0 }), RangeError, `seed=0x${seed.toString(16)} tag=ledger-ctor-ret0`);
  assert.throws(() => createReplayLedger({ nowSeconds: () => 1, retentionSeconds: MAX_INVITE_LIFETIME_SECONDS + 1 }), RangeError, `seed=0x${seed.toString(16)} tag=ledger-ctor-retover`);

  const lookalike = { ...knownReviews[0] };
  assert.equal(isQrImportReview(lookalike), false, `seed=0x${seed.toString(16)} tag=ledger-lookalike-brand`);
  assert.deepEqual(ledger.admit(lookalike), { ok: false, code: 'INVALID_INPUT' }, `seed=0x${seed.toString(16)} tag=ledger-lookalike`);

  for (const [label, fn] of [
    ['throw', () => { throw new Error('clock down'); }],
    ['negative', () => -1],
    ['nan', () => Number.NaN],
  ]) {
    const badClockLedger = createReplayLedger({ nowSeconds: fn });
    assert.equal(badClockLedger.seen('aa'.repeat(16)), true, `seed=0x${seed.toString(16)} tag=ledger-badclock-seen-${label}`);
    assert.deepEqual(badClockLedger.admit(knownReviews[0]), { ok: false, code: 'UNAVAILABLE' }, `seed=0x${seed.toString(16)} tag=ledger-badclock-admit-${label}`);
  }
});
