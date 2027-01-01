import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FRAME_LIMITS,
  withinBytes,
  parseEvent,
  parseRelayFrame,
  matchesFilters,
  AD_KIND,
  DELETION_KIND,
  AD_TOPIC,
  MAX_AD_LIFETIME_SECONDS,
  MAX_FUTURE_SKEW_SECONDS,
  MAX_RETAINED_ORDERS,
  MAX_TOMBSTONES,
  adKey,
  adTags,
  serializeAd,
  parseAdContent,
  createAdEvent,
  createDeletionEvent,
  validateAdEvent,
  parseDeletion,
  createOrderBook,
  createRelayPool,
  POOL_LIMITS,
} from '../index.ts';
import { SessionTransportPolicy } from '../../transport/index.ts';

const utf8 = new TextEncoder();
const AD_D_PREFIX = 'p2p-offramp:v1:';
const MAX_AD_CONTENT_BYTES = 2048;

function createPrng(seed) {
  let state = seed >>> 0;
  return {
    nextU32() {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0);
    },
    nextInt(min, max) {
      return min + (this.nextU32() % (max - min + 1));
    },
    pick(arr) {
      return arr[this.nextU32() % arr.length];
    },
    shuffle(arr) {
      const out = [...arr];
      for (let i = out.length - 1; i > 0; i--) {
        const j = this.nextU32() % (i + 1);
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    },
    hex(bytes) {
      let out = '';
      for (let i = 0; i < bytes; i++) out += this.nextInt(0, 255).toString(16).padStart(2, '0');
      return out;
    },
  };
}

function assertDeepFrozen(value, tag, seen = new WeakSet()) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return;
  if (seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, `${tag}: expected frozen object`);
  for (const key of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc && 'value' in desc) assertDeepFrozen(desc.value, tag, seen);
  }
}

const TAG_NAMES = ['d', 't', 'k', 'a', 'p'];

function makeRawEvent(rng, overrides = {}) {
  return {
    id: rng.hex(32),
    pubkey: rng.hex(32),
    created_at: rng.nextInt(1_700_000_000, 1_800_000_000),
    kind: rng.pick([1, 5, 1059, 30078]),
    tags: [],
    content: '',
    sig: rng.hex(64),
    ...overrides,
  };
}

/**
 * Independent NIP-01 DNF filter evaluator (disjunction across filters, conjunction within a filter).
 */
function independentMatchesFilters(event, filters) {
  if (!Array.isArray(filters) || filters.length === 0) return false;
  for (const f of filters) {
    let ok = true;
    if (!f.kinds.includes(event.kind)) ok = false;
    if (ok && event.created_at < f.since) ok = false;
    if (ok && f.authors !== undefined && !f.authors.includes(event.pubkey)) ok = false;
    if (ok) {
      for (const name of TAG_NAMES) {
        const wanted = f[`#${name}`];
        if (wanted === undefined) continue;
        const hit = event.tags.some(t => t.length >= 2 && t[0] === name && wanted.includes(t[1]));
        if (!hit) { ok = false; break; }
      }
    }
    if (ok) return true;
  }
  return false;
}

const RAIL_CLASSES = ['bank-transfer', 'instant-bank', 'card', 'cash', 'mobile-money', 'other'];

function makePublicAd(rng, overrides = {}) {
  const minVal = BigInt(rng.nextInt(1, 500_000));
  const maxVal = minVal + BigInt(rng.nextInt(0, 500_000));
  const expiresAt = rng.nextInt(1_800_000_100, 1_800_080_000);
  return {
    app: 'p2p-offramp',
    v: 1,
    orderId: rng.hex(32),
    revision: rng.nextInt(1, 100),
    networkId: rng.pick(['eip155:1', 'eip155:11155111', 'eip155:31337', 'solana:localnet']),
    assetId: rng.pick(['ETH', 'USDC', 'SOL']),
    amountMin: minVal.toString(),
    amountMax: maxVal.toString(),
    currency: rng.pick(['USD', 'EUR', 'CAD', 'GBP']),
    railClass: rng.pick(RAIL_CLASSES),
    expiresAtSeconds: String(expiresAt),
    maker: rng.hex(32),
    ...overrides,
  };
}

/**
 * Independent ad wire constructor (NEVER invokes SUT adTags() or serializeAd()).
 */
function buildIndependentAdWire(ad) {
  const tags = [
    ['d', `${AD_D_PREFIX}${ad.orderId}`],
    ['t', AD_TOPIC],
    ['expiration', ad.expiresAtSeconds],
  ];
  const content = JSON.stringify({
    app: ad.app,
    v: ad.v,
    orderId: ad.orderId,
    revision: ad.revision,
    networkId: ad.networkId,
    assetId: ad.assetId,
    amountMin: ad.amountMin,
    amountMax: ad.amountMax,
    currency: ad.currency,
    railClass: ad.railClass,
    expiresAtSeconds: ad.expiresAtSeconds,
    maker: ad.maker,
  });
  return { tags, content };
}

function makeIndependentAdEvent(rng, ad, createdAt, overrides = {}) {
  const { tags, content } = buildIndependentAdWire(ad);
  return makeRawEvent(rng, {
    pubkey: ad.maker,
    created_at: createdAt,
    kind: AD_KIND,
    tags,
    content,
    ...overrides,
  });
}

function makeIndependentDeletionEvent(rng, author, orderId, createdAt, overrides = {}) {
  return makeRawEvent(rng, {
    pubkey: author,
    created_at: createdAt,
    kind: DELETION_KIND,
    tags: [
      ['a', `${AD_KIND}:${author}:${AD_D_PREFIX}${orderId}`],
      ['k', String(AD_KIND)],
    ],
    content: '',
    ...overrides,
  });
}

function shuffleObjectKeys(rng, obj) {
  const out = {};
  for (const k of rng.shuffle(Object.keys(obj))) out[k] = obj[k];
  return out;
}

test('PBT: NIP-01 withinBytes, parseEvent, parseRelayFrame, and matchesFilters exact boundaries, oracles, and hostile reflection', () => {
  const seed = 0x0e1a0001;
  const rng = createPrng(seed);

  // 1. Differential UTF-8 byte-length oracle for withinBytes across ASCII, 2-, 3-, and 4-byte codepoints + lone surrogates
  const alphabet = ['a', 'Z', '0', 'é', 'Ω', '€', '中', '😀', '🚀'];
  for (let i = 0; i < 200; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=withinBytes-${i}`;
    const len = rng.nextInt(0, 80);
    let s = '';
    for (let k = 0; k < len; k++) s += rng.pick(alphabet);
    const exactBytes = utf8.encode(s).byteLength;
    assert.equal(withinBytes(s, exactBytes), true, `${tag}: exact byte budget passes`);
    if (exactBytes > 0) {
      assert.equal(withinBytes(s, exactBytes - 1), false, `${tag}: exact-1 byte budget fails`);
    }
    assert.equal(withinBytes(s, exactBytes + 1), true, `${tag}: exact+1 byte budget passes`);
  }
  assert.equal(withinBytes('\ud800', 3), true, `seed=0x${seed.toString(16)} tag=lone-surrogate-3bytes`);
  assert.equal(withinBytes('\ud800', 2), false, `seed=0x${seed.toString(16)} tag=lone-surrogate-2bytes`);

  // 2. parseEvent exact limits + full hostile reflection suite (0 getter hits) + Object.create(null) valid
  let getterHits = 0;
  const baseEv = makeRawEvent(rng, { tags: [['t', 'v1']] });
  assert.ok(parseEvent(baseEv) !== null, `seed=0x${seed.toString(16)} tag=event-base-ok`);
  assert.ok(parseEvent(Object.assign(Object.create(null), baseEv)) !== null, `seed=0x${seed.toString(16)} tag=event-null-proto-ok`);

  const evGetterContent = Object.defineProperty({ ...baseEv }, 'content', { get() { getterHits++; return ''; }, enumerable: true });
  const evGetterTags = Object.defineProperty({ ...baseEv }, 'tags', { get() { getterHits++; return []; }, enumerable: true });
  const tagsWithGetterItem = [['t', 'v1']];
  Object.defineProperty(tagsWithGetterItem, '0', { get() { getterHits++; return ['t', 'v1']; }, enumerable: true });
  const innerTagGetter = ['t', 'v1'];
  Object.defineProperty(innerTagGetter, '1', { get() { getterHits++; return 'v1'; }, enumerable: true });
  const sparseTags = new Array(2);
  sparseTags[0] = ['t', 'v1'];
  const decoratedTags = [['t', 'v1']];
  decoratedTags.extra = 1;
  const nonEnumEv = { ...baseEv };
  Object.defineProperty(nonEnumEv, 'content', { value: '', enumerable: false, configurable: true, writable: true });
  const extraKeyEv = { ...baseEv, extra: 1 };
  const missingKeyEv = { ...baseEv };
  delete missingKeyEv.sig;
  const symKeyEv = { ...baseEv, [Symbol('s')]: 1 };
  const protoKeyEv = JSON.parse(JSON.stringify(baseEv).replace(/\}$/, ',"__proto__":{"p":1}}'));
  const nonPlainEv = Object.assign(Object.create({ inherited: 1 }), baseEv);
  const throwingProxyEv = new Proxy(baseEv, { ownKeys() { throw new Error('SECRET_PROXY'); }, get() { throw new Error('SECRET_PROXY'); } });

  for (const [label, hostile] of [
    ['getter-content', evGetterContent],
    ['getter-tags', evGetterTags],
    ['getter-tag-row', { ...baseEv, tags: tagsWithGetterItem }],
    ['getter-tag-elem', { ...baseEv, tags: [innerTagGetter] }],
    ['sparse-tags', { ...baseEv, tags: sparseTags }],
    ['decorated-tags', { ...baseEv, tags: decoratedTags }],
    ['non-enum', nonEnumEv],
    ['extra-key', extraKeyEv],
    ['missing-key', missingKeyEv],
    ['symbol-key', symKeyEv],
    ['proto-key', protoKeyEv],
    ['non-plain', nonPlainEv],
    ['throwing-proxy', throwingProxyEv],
    ['upper-id', { ...baseEv, id: baseEv.id.toUpperCase() }],
    ['upper-pubkey', { ...baseEv, pubkey: baseEv.pubkey.toUpperCase() }],
    ['upper-sig', { ...baseEv, sig: baseEv.sig.toUpperCase() }],
  ]) {
    assert.equal(parseEvent(hostile), null, `seed=0x${seed.toString(16)} tag=event-hostile-${label}`);
  }
  assert.equal(getterHits, 0, `seed=0x${seed.toString(16)} tag=event-zero-getter-hits`);

  // Exact content maxEventBytes (65,536 vs 65,537, ASCII + multi-byte UTF-8)
  assert.ok(parseEvent({ ...baseEv, content: 'a'.repeat(FRAME_LIMITS.maxEventBytes) }) !== null, `seed=0x${seed.toString(16)} tag=event-content-ascii-exact`);
  assert.equal(parseEvent({ ...baseEv, content: 'a'.repeat(FRAME_LIMITS.maxEventBytes + 1) }), null, `seed=0x${seed.toString(16)} tag=event-content-ascii-over`);
  // '€' is 3 UTF-8 bytes: 21845 * 3 = 65535 (+ 'a' = 65536 exact) vs 21846 * 3 = 65538 (> 65536)
  assert.ok(parseEvent({ ...baseEv, content: `${'€'.repeat(21_845)}a` }) !== null, `seed=0x${seed.toString(16)} tag=event-content-utf8-exact`);
  assert.equal(parseEvent({ ...baseEv, content: `${'€'.repeat(21_845)}aa` }), null, `seed=0x${seed.toString(16)} tag=event-content-utf8-over`);

  // Exact randomized parseEvent round-trip, deep freezing, key-order invariance, and kind/created_at bounds
  for (let i = 0; i < 60; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=event-rt-${i}`;
    const rawEv = makeRawEvent(rng, {
      kind: rng.pick([0, 1, 5, 1059, 30078, 65535]),
      created_at: rng.pick([0, rng.nextInt(1, 0xfffffffe), 0xffffffff]),
      tags: Array.from({ length: rng.nextInt(0, 4) }, () => [rng.pick(TAG_NAMES), `val-${rng.nextInt(0, 99)}`]),
      content: rng.pick(['', 'hello', '€🚀', 'x'.repeat(rng.nextInt(1, 64))]),
    });
    const parsed = parseEvent(rawEv);
    assert.ok(parsed !== null, `${tag}: valid event parses`);
    assertDeepFrozen(parsed, tag);
    assert.deepEqual(parsed, rawEv, `${tag}: round-trip value preservation`);
    const shuffled = parseEvent(shuffleObjectKeys(rng, rawEv));
    assert.deepEqual(shuffled, parsed, `${tag}: key-order invariance`);
  }
  for (const [label, badEv] of [
    ['kind-neg', { ...baseEv, kind: -1 }],
    ['kind-65536', { ...baseEv, kind: 65536 }],
    ['kind-frac', { ...baseEv, kind: 1.5 }],
    ['created-neg', { ...baseEv, created_at: -1 }],
    ['created-over-u32', { ...baseEv, created_at: 0x1_0000_0000 }],
    ['created-frac', { ...baseEv, created_at: 100.5 }],
  ]) {
    assert.equal(parseEvent(badEv), null, `seed=0x${seed.toString(16)} tag=event-bound-${label}`);
  }

  // Exact tag limits: maxTags (64 vs 65), maxTagItems (8 vs 9), empty tag, maxTagItemBytes (256 vs 257)
  const tags64 = Array.from({ length: FRAME_LIMITS.maxTags }, (_, k) => ['t', `v${k}`]);
  assert.ok(parseEvent({ ...baseEv, tags: tags64 }) !== null, `seed=0x${seed.toString(16)} tag=tags-64-ok`);
  assert.equal(parseEvent({ ...baseEv, tags: [...tags64, ['t', 'over']] }), null, `seed=0x${seed.toString(16)} tag=tags-65-fail`);
  const items8 = Array.from({ length: FRAME_LIMITS.maxTagItems }, (_, k) => `i${k}`);
  assert.ok(parseEvent({ ...baseEv, tags: [items8] }) !== null, `seed=0x${seed.toString(16)} tag=tag-items-8`);
  assert.equal(parseEvent({ ...baseEv, tags: [[...items8, 'over']] }), null, `seed=0x${seed.toString(16)} tag=tag-items-9`);
  assert.equal(parseEvent({ ...baseEv, tags: [[]] }), null, `seed=0x${seed.toString(16)} tag=tag-items-0`);
  assert.ok(parseEvent({ ...baseEv, tags: [['t', 'a'.repeat(FRAME_LIMITS.maxTagItemBytes)]] }) !== null, `seed=0x${seed.toString(16)} tag=tag-item-256`);
  assert.equal(parseEvent({ ...baseEv, tags: [['t', 'a'.repeat(FRAME_LIMITS.maxTagItemBytes + 1)]] }), null, `seed=0x${seed.toString(16)} tag=tag-item-257`);

  // parseRelayFrame: all 7 variants (EVENT, EOSE, OK true/false, NOTICE, CLOSED, AUTH, COUNT) with exact payload & freeze checks
  const evFrame = parseRelayFrame(JSON.stringify(['EVENT', 'sub-1', baseEv]));
  assert.equal(evFrame.ok, true, `seed=0x${seed.toString(16)} tag=frame-event-ok`);
  assertDeepFrozen(evFrame.frame, `seed=0x${seed.toString(16)} tag=frame-event-frozen`);
  assert.deepEqual(evFrame.frame, { type: 'EVENT', subId: 'sub-1', event: baseEv }, `seed=0x${seed.toString(16)} tag=frame-event-payload`);

  const eoseFrame = parseRelayFrame(JSON.stringify(['EOSE', 's'.repeat(64)]));
  assert.equal(eoseFrame.ok, true, `seed=0x${seed.toString(16)} tag=subid-64`);
  assertDeepFrozen(eoseFrame.frame, `seed=0x${seed.toString(16)} tag=frame-eose-frozen`);
  assert.deepEqual(eoseFrame.frame, { type: 'EOSE', subId: 's'.repeat(64) }, `seed=0x${seed.toString(16)} tag=frame-eose-payload`);

  for (const accepted of [true, false]) {
    const okFrame = parseRelayFrame(JSON.stringify(['OK', baseEv.id, accepted, accepted ? '' : 'blocked: rate']));
    assert.equal(okFrame.ok, true, `seed=0x${seed.toString(16)} tag=frame-ok-${accepted}`);
    assertDeepFrozen(okFrame.frame, `seed=0x${seed.toString(16)} tag=frame-ok-${accepted}-frozen`);
    assert.deepEqual(okFrame.frame, { type: 'OK', eventId: baseEv.id, accepted, message: accepted ? '' : 'blocked: rate' }, `seed=0x${seed.toString(16)} tag=frame-ok-${accepted}-payload`);
  }

  const closedFrame = parseRelayFrame(JSON.stringify(['CLOSED', 'sub-1', 'restricted']));
  assert.equal(closedFrame.ok, true, `seed=0x${seed.toString(16)} tag=frame-closed-ok`);
  assertDeepFrozen(closedFrame.frame, `seed=0x${seed.toString(16)} tag=frame-closed-frozen`);
  assert.deepEqual(closedFrame.frame, { type: 'CLOSED', subId: 'sub-1', message: 'restricted' }, `seed=0x${seed.toString(16)} tag=frame-closed-payload`);

  const noticeFrame = parseRelayFrame(JSON.stringify(['NOTICE', 'm'.repeat(FRAME_LIMITS.maxMessageLength)]));
  assert.equal(noticeFrame.ok, true, `seed=0x${seed.toString(16)} tag=msg-512`);
  assertDeepFrozen(noticeFrame.frame, `seed=0x${seed.toString(16)} tag=frame-notice-frozen`);
  assert.deepEqual(noticeFrame.frame, { type: 'NOTICE', message: 'm'.repeat(FRAME_LIMITS.maxMessageLength) }, `seed=0x${seed.toString(16)} tag=frame-notice-payload`);

  assert.deepEqual(parseRelayFrame(JSON.stringify(['EOSE', 's'.repeat(65)])), { ok: false, reason: 'malformed' }, `seed=0x${seed.toString(16)} tag=subid-65`);
  assert.deepEqual(parseRelayFrame(JSON.stringify(['EOSE', 'bad sub'])), { ok: false, reason: 'malformed' }, `seed=0x${seed.toString(16)} tag=subid-space`);
  assert.deepEqual(parseRelayFrame(JSON.stringify(['NOTICE', 'm'.repeat(FRAME_LIMITS.maxMessageLength + 1)])), { ok: false, reason: 'malformed' }, `seed=0x${seed.toString(16)} tag=msg-513`);
  assert.deepEqual(parseRelayFrame(12345), { ok: false, reason: 'malformed' }, `seed=0x${seed.toString(16)} tag=frame-non-string`);
  assert.deepEqual(parseRelayFrame('{not-json'), { ok: false, reason: 'malformed' }, `seed=0x${seed.toString(16)} tag=frame-bad-json`);
  assert.deepEqual(parseRelayFrame(JSON.stringify(['EOSE'])), { ok: false, reason: 'malformed' }, `seed=0x${seed.toString(16)} tag=frame-wrong-arity`);
  assert.deepEqual(parseRelayFrame(JSON.stringify(['AUTH', 'challenge'])), { ok: false, reason: 'ignored' }, `seed=0x${seed.toString(16)} tag=frame-auth-ignored`);
  assert.deepEqual(parseRelayFrame(JSON.stringify(['COUNT', 's', {}])), { ok: false, reason: 'ignored' }, `seed=0x${seed.toString(16)} tag=frame-count-ignored`);
  assert.deepEqual(parseRelayFrame(JSON.stringify(['UNKNOWN_VERB', 'x'])), { ok: false, reason: 'malformed' }, `seed=0x${seed.toString(16)} tag=frame-unknown-verb`);

  const frameOverhead = utf8.encode(JSON.stringify(['EVENT', 's', { ...baseEv, content: '' }])).byteLength;
  const exactAsciiFrame = JSON.stringify(['EVENT', 's', { ...baseEv, content: 'x'.repeat(FRAME_LIMITS.maxFrameBytes - frameOverhead) }]);
  assert.equal(utf8.encode(exactAsciiFrame).byteLength, FRAME_LIMITS.maxFrameBytes, `seed=0x${seed.toString(16)} tag=frame-ascii-len`);
  assert.equal(parseRelayFrame(exactAsciiFrame).ok, true, `seed=0x${seed.toString(16)} tag=frame-ascii-exact-ok`);
  assert.deepEqual(parseRelayFrame(`${exactAsciiFrame} `), { ok: false, reason: 'oversized' }, `seed=0x${seed.toString(16)} tag=frame-ascii-over`);

  const utf8BodyBudget = FRAME_LIMITS.maxFrameBytes - frameOverhead;
  const eurosCount = Math.floor(utf8BodyBudget / 3);
  const rem = utf8BodyBudget - eurosCount * 3;
  const exactUtf8Frame = JSON.stringify(['EVENT', 's', { ...baseEv, content: `${'€'.repeat(eurosCount)}${'a'.repeat(rem)}` }]);
  assert.equal(utf8.encode(exactUtf8Frame).byteLength, FRAME_LIMITS.maxFrameBytes, `seed=0x${seed.toString(16)} tag=frame-utf8-len`);
  assert.equal(parseRelayFrame(exactUtf8Frame).ok, true, `seed=0x${seed.toString(16)} tag=frame-utf8-exact-ok`);
  const overUtf8Frame = JSON.stringify(['EVENT', 's', { ...baseEv, content: `${'€'.repeat(eurosCount)}${'a'.repeat(rem + 1)}` }]);
  assert.deepEqual(parseRelayFrame(overUtf8Frame), { ok: false, reason: 'oversized' }, `seed=0x${seed.toString(16)} tag=frame-utf8-over`);

  // 3. matchesFilters boolean oracle + filter permutation invariance + 1-element & 3-element tags
  let filterMatchTrue = 0;
  let filterMatchFalse = 0;
  const authorsPool = [rng.hex(32), rng.hex(32), rng.hex(32)];
  for (let i = 0; i < 200; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=match-filter-${i}`;
    const tags = Array.from({ length: rng.nextInt(0, 4) }, () => {
      const shape = rng.nextInt(0, 5);
      const name = rng.pick(TAG_NAMES);
      if (shape === 0) return [name]; // 1-element tag must never match #tag filters
      if (shape === 1) return [name, `v${rng.nextInt(0, 3)}`, `extra${rng.nextInt(0, 2)}`]; // 3-element tag matches on [1]
      return [name, `v${rng.nextInt(0, 3)}`];
    });
    const ev = makeRawEvent(rng, {
      pubkey: rng.pick(authorsPool),
      kind: rng.pick([1, 5, 30078]),
      created_at: rng.nextInt(1000, 1020),
      tags,
    });
    const filterCount = rng.nextInt(0, 4);
    const filters = Array.from({ length: filterCount }, (_, idx) => {
      if (i % 2 === 0 && idx === 0) {
        const f = { kinds: [ev.kind], since: ev.created_at - rng.nextInt(0, 5), limit: 10 };
        if (rng.nextInt(0, 1) === 1) f.authors = [ev.pubkey];
        const twoPlus = ev.tags.filter(t => t.length >= 2);
        if (twoPlus.length > 0 && rng.nextInt(0, 1) === 1) {
          const t = rng.pick(twoPlus);
          f[`#${t[0]}`] = [t[1]];
        }
        return f;
      }
      const f = { kinds: rng.shuffle([1, 5, 30078]).slice(0, rng.nextInt(1, 2)), since: rng.nextInt(1000, 1015), limit: 10 };
      if (rng.nextInt(0, 1) === 1) f.authors = rng.shuffle(authorsPool).slice(0, rng.nextInt(1, 2));
      for (const name of TAG_NAMES) {
        if (rng.nextInt(0, 3) === 0) f[`#${name}`] = rng.shuffle(['v0', 'v1', 'v2', 'v3']).slice(0, rng.nextInt(1, 2));
      }
      return f;
    });
    const want = independentMatchesFilters(ev, filters);
    const actual = matchesFilters(ev, filters);
    assert.equal(actual, want, `${tag}: matchesFilters oracle mismatch`);
    assert.equal(matchesFilters(ev, rng.shuffle(filters)), actual, `${tag}: filter permutation invariance`);
    assert.equal(matchesFilters(ev, []), false, `${tag}: empty filter array never matches`);
    if (want) filterMatchTrue++;
    else filterMatchFalse++;
  }
  assert.ok(filterMatchTrue >= 40 && filterMatchFalse >= 40, `seed=0x${seed.toString(16)} tag=match-filter-cov`);
});

test('PBT: PublicAdV1 adTags/serializeAd/parseAdContent bijection, validateAdEvent exact boundaries, parseDeletion, and createAdEvent/createDeletionEvent', async () => {
  const seed = 0x0e1a0002;
  const rng = createPrng(seed);

  // 1. 120 randomized ads: serializeAd canonical key-order invariance, JSON.parse check, adTags wire shape, parseAdContent bijection
  for (let i = 0; i < 120; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=ad-${i}`;
    const ad = makePublicAd(rng);
    const serialized = serializeAd(ad);
    assert.equal(serializeAd(shuffleObjectKeys(rng, ad)), serialized, `${tag}: serializeAd key-order canonical`);
    assert.deepEqual(JSON.parse(serialized), ad, `${tag}: serializeAd JSON.parse matches input`);
    assert.deepEqual(adTags(ad), buildIndependentAdWire(ad).tags, `${tag}: adTags exact 3-tag wire structure`);

    const parsed = parseAdContent(serialized);
    assert.ok(parsed !== null, `${tag}: parseAdContent accepts serialized ad`);
    assertDeepFrozen(parsed, tag);
    assert.deepEqual(parsed, ad, `${tag}: exact bijection`);
    assert.equal(serializeAd(parsed), serialized, `${tag}: canonical re-serialization idempotence`);
  }

  // 2. parseAdContent exact boundaries (MAX_AD_CONTENT_BYTES 2048 vs 2049, numeric/enum/key bounds)
  const baseAd = makePublicAd(rng, { amountMin: '100', amountMax: '200' });
  const baseJson = JSON.stringify(baseAd);
  assert.ok(parseAdContent(`${baseJson}${' '.repeat(MAX_AD_CONTENT_BYTES - baseJson.length)}`) !== null, `seed=0x${seed.toString(16)} tag=ad-bytes-2048-ok`);
  assert.equal(parseAdContent(`${baseJson}${' '.repeat(MAX_AD_CONTENT_BYTES - baseJson.length + 1)}`), null, `seed=0x${seed.toString(16)} tag=ad-bytes-2049-fail`);

  for (const [label, mut] of [
    ['wrong-app', { app: 'other-app' }],
    ['wrong-v', { v: 2 }],
    ['amountMin>Max', { amountMin: '201', amountMax: '200' }],
    ['amountMin-zero', { amountMin: '0' }],
    ['amountMin-leading0', { amountMin: '0100' }],
    ['rev-0', { revision: 0 }],
    ['rev-over', { revision: 1_000_001 }],
    ['net-upper', { networkId: 'EIP155:1' }],
    ['asset-space', { assetId: 'ETH USDC' }],
    ['currency-lower', { currency: 'usd' }],
    ['rail-invalid', { railClass: 'wire transfer!' }],
    ['expires-zero', { expiresAtSeconds: '0' }],
    ['extra-key', { extra: 1 }],
  ]) {
    assert.equal(parseAdContent(JSON.stringify({ ...baseAd, ...mut })), null, `seed=0x${seed.toString(16)} tag=ad-bad-${label}`);
  }
  const missingAd = { ...baseAd };
  delete missingAd.railClass;
  assert.equal(parseAdContent(JSON.stringify(missingAd)), null, `seed=0x${seed.toString(16)} tag=ad-missing-key`);
  assert.equal(parseAdContent(baseJson.replace(/\}$/, ',"__proto__":{"p":1}}')), null, `seed=0x${seed.toString(16)} tag=ad-proto-key`);

  // 3. validateAdEvent exact boundaries: LIFETIME, FUTURE, EXPIRED, maker mismatch, EVERY tag/kind/clock mismatch
  const created = 1_800_000_000;
  const maxExp = created + MAX_AD_LIFETIME_SECONDS;
  const validAd = makePublicAd(rng, { expiresAtSeconds: String(maxExp) });
  const validEv = makeIndependentAdEvent(rng, validAd, created);

  assert.equal(validateAdEvent(validEv, created).ok, true, `seed=0x${seed.toString(16)} tag=val-exact-lifetime-ok`);
  assert.equal(validateAdEvent(validEv, maxExp - 1).ok, true, `seed=0x${seed.toString(16)} tag=val-exp-minus1-ok`);
  assert.deepEqual(validateAdEvent(validEv, maxExp), { ok: false, reason: 'EXPIRED' }, `seed=0x${seed.toString(16)} tag=val-exp-exact-fail`);
  assert.equal(validateAdEvent(validEv, created - MAX_FUTURE_SKEW_SECONDS).ok, true, `seed=0x${seed.toString(16)} tag=val-skew-exact-ok`);
  assert.deepEqual(validateAdEvent(validEv, created - MAX_FUTURE_SKEW_SECONDS - 1), { ok: false, reason: 'FUTURE' }, `seed=0x${seed.toString(16)} tag=val-skew-over-fail`);

  const overLifeEv = makeIndependentAdEvent(rng, makePublicAd(rng, { expiresAtSeconds: String(maxExp + 1) }), created);
  assert.deepEqual(validateAdEvent(overLifeEv, created), { ok: false, reason: 'LIFETIME' }, `seed=0x${seed.toString(16)} tag=val-lifetime-over`);
  const eqLifeEv = makeIndependentAdEvent(rng, makePublicAd(rng, { expiresAtSeconds: String(created) }), created);
  assert.deepEqual(validateAdEvent(eqLifeEv, created), { ok: false, reason: 'LIFETIME' }, `seed=0x${seed.toString(16)} tag=val-lifetime-zero`);

  const [dTag, tTag, xTag] = validEv.tags;
  for (const [label, badEv, clk] of [
    ['maker-mismatch', { ...validEv, pubkey: rng.hex(32) }, created],
    ['wrong-kind', { ...validEv, kind: 1 }, created],
    ['d-tag-mismatch', { ...validEv, tags: [['d', `${AD_D_PREFIX}${rng.hex(32)}`], tTag, xTag] }, created],
    ['t-tag-mismatch', { ...validEv, tags: [dTag, ['t', `${AD_TOPIC}-wrong`], xTag] }, created],
    ['x-tag-mismatch', { ...validEv, tags: [dTag, tTag, ['expiration', String(maxExp - 1)]] }, created],
    ['swapped-tags', { ...validEv, tags: [tTag, dTag, xTag] }, created],
    ['only-2-tags', { ...validEv, tags: [dTag, tTag] }, created],
    ['extra-4-tags', { ...validEv, tags: [dTag, tTag, xTag, ['p', validAd.maker]] }, created],
    ['clock-neg', validEv, -1],
    ['clock-nan', validEv, Number.NaN],
    ['clock-inf', validEv, Number.POSITIVE_INFINITY],
    ['clock-frac', validEv, created + 0.5],
  ]) {
    assert.deepEqual(validateAdEvent(badEv, clk), { ok: false, reason: 'INVALID' }, `seed=0x${seed.toString(16)} tag=val-invalid-${label}`);
  }

  // 4. parseDeletion: same-author, reversed tag order, exact 256 vs 257 content bytes, cross-author/dup/extra/hostile refusals
  const author = rng.hex(32);
  const other = rng.hex(32);
  const orderId = rng.hex(32);
  const delOk = makeIndependentDeletionEvent(rng, author, orderId, created, { content: 'c'.repeat(256) });
  assert.deepEqual(parseDeletion(delOk), { key: adKey(author, orderId), createdAt: created }, `seed=0x${seed.toString(16)} tag=del-256-ok`);
  const delReversedTags = { ...delOk, tags: [delOk.tags[1], delOk.tags[0]] };
  assert.deepEqual(parseDeletion(delReversedTags), { key: adKey(author, orderId), createdAt: created }, `seed=0x${seed.toString(16)} tag=del-reversed-tags-ok`);
  for (const [label, badDel] of [
    ['cross-author', { ...delOk, pubkey: other }],
    ['content-257', { ...delOk, content: 'c'.repeat(257) }],
    ['wrong-k', { ...delOk, tags: [delOk.tags[0], ['k', '1']] }],
    ['dup-a', { ...delOk, tags: [delOk.tags[0], delOk.tags[0]] }],
    ['extra-tag', { ...delOk, tags: [...delOk.tags, ['t', 'x']] }],
    ['throwing-proxy', new Proxy(delOk, { get() { throw new Error('SECRET_DEL_PROXY'); } })],
  ]) {
    assert.equal(parseDeletion(badDel), null, `seed=0x${seed.toString(16)} tag=del-bad-${label}`);
  }

  // 5. createAdEvent & createDeletionEvent security invariants (getter-free snapshot, TOCTOU resistance, signer substitution rejection)
  let adGetterHits = 0;
  const goodAd = makePublicAd(rng, { expiresAtSeconds: String(created + 3600) });
  const goodCrypto = {
    async signEvent(draft) {
      return makeRawEvent(rng, { ...draft, pubkey: goodAd.maker });
    },
  };
  const createdEv = await createAdEvent(goodCrypto, goodAd, created);
  assert.equal(validateAdEvent(createdEv, created).ok, true, `seed=0x${seed.toString(16)} tag=createAdEvent-valid`);

  // TOCTOU: mutating caller's ad object during async signEvent does NOT affect signed output
  const mutableAd = { ...goodAd };
  const toctouEv = await createAdEvent({
    async signEvent(draft) {
      mutableAd.amountMin = '999999999';
      mutableAd.maker = rng.hex(32);
      return makeRawEvent(rng, { ...draft, pubkey: goodAd.maker });
    },
  }, mutableAd, created);
  assert.equal(parseAdContent(toctouEv.content).amountMin, goodAd.amountMin, `seed=0x${seed.toString(16)} tag=createAdEvent-toctou-safe`);

  // Hostile getter on input ad refuses with 0 getter hits
  const getterAd = Object.defineProperty({ ...goodAd }, 'amountMin', { get() { adGetterHits++; return '100'; }, enumerable: true });
  await assert.rejects(() => createAdEvent(goodCrypto, getterAd, created), /INVALID_AD/, `seed=0x${seed.toString(16)} tag=createAdEvent-getter-refused`);
  assert.equal(adGetterHits, 0, `seed=0x${seed.toString(16)} tag=createAdEvent-getter-zero`);

  // Pre-sign lifetime refusal
  await assert.rejects(() => createAdEvent(goodCrypto, { ...goodAd, expiresAtSeconds: String(created) }, created), /INVALID_AD/, `seed=0x${seed.toString(16)} tag=createAdEvent-exp-zero`);
  await assert.rejects(() => createAdEvent(goodCrypto, { ...goodAd, expiresAtSeconds: String(created + MAX_AD_LIFETIME_SECONDS + 1) }, created), /INVALID_AD/, `seed=0x${seed.toString(16)} tag=createAdEvent-exp-over`);

  // Post-sign signer substitution refusal (pubkey, content, kind, created_at, tags, hostile signed object)
  for (const [label, tamper] of [
    ['sub-pubkey', d => makeRawEvent(rng, { ...d, pubkey: rng.hex(32) })],
    ['sub-content', d => makeRawEvent(rng, { ...d, pubkey: goodAd.maker, content: '{}' })],
    ['sub-kind', d => makeRawEvent(rng, { ...d, pubkey: goodAd.maker, kind: 1 })],
    ['sub-created', d => makeRawEvent(rng, { ...d, pubkey: goodAd.maker, created_at: created + 1 })],
    ['sub-tags', d => makeRawEvent(rng, { ...d, pubkey: goodAd.maker, tags: [['d', 'x'], ['t', AD_TOPIC], ['expiration', goodAd.expiresAtSeconds]] })],
    ['hostile-signed', d => Object.defineProperty(makeRawEvent(rng, { ...d, pubkey: goodAd.maker }), 'content', { get() { adGetterHits++; return d.content; }, enumerable: true })],
  ]) {
    await assert.rejects(() => createAdEvent({ async signEvent(d) { return tamper(d); } }, goodAd, created), /INVALID_AD/, `seed=0x${seed.toString(16)} tag=createAdEvent-${label}`);
  }
  assert.equal(adGetterHits, 0, `seed=0x${seed.toString(16)} tag=createAdEvent-signed-getter-zero`);

  // createDeletionEvent valid & invalid author/orderId refusal
  const builtDel = await createDeletionEvent({ async signEvent(d) { return makeRawEvent(rng, { ...d, pubkey: author }); } }, author, orderId, created);
  assert.deepEqual(parseDeletion(builtDel), { key: adKey(author, orderId), createdAt: created }, `seed=0x${seed.toString(16)} tag=createDeletionEvent-ok`);
  await assert.rejects(() => createDeletionEvent(goodCrypto, 'not-hex', orderId, created), /INVALID_AD/, `seed=0x${seed.toString(16)} tag=createDeletionEvent-bad-author`);
  await assert.rejects(() => createDeletionEvent(goodCrypto, author, 'not-hex', created), /INVALID_AD/, `seed=0x${seed.toString(16)} tag=createDeletionEvent-bad-order`);
});

test('PBT: createOrderBook multi-seed PRNG stateful behavioral campaign (exact ground-truth model, retirement floors, fair-share bounds, sort)', () => {
  // Include 0x0e1a000d explicitly (reproducer seed for prior tombstone-floor vs stale-revision distinction)
  const seeds = [0x0e1a0003, 0x0e1a0004, 0x0e1a0005, 0x0e1a000d];
  const seedsLabel = `seeds=[${seeds.map(s => `0x${s.toString(16)}`).join(',')}]`;

  let acceptHits = 0;
  let replaceHits = 0;
  let dupHits = 0;
  let staleHits = 0;
  let conflictHits = 0;
  let deleteHits = 0;
  let expiredHits = 0;
  let invalidHits = 0;
  let evictionHits = 0;
  let postConflictUpgradeHits = 0;

  for (const seed of seeds) {
    const rng = createPrng(seed);
    let clockNow = 1_800_000_000;
    const maxOrders = 8;
    const validIds = new Set();
    const verifier = { verifyEvent: ev => validIds.has(ev.id) };

    const book = createOrderBook({ nowSeconds: () => clockNow, verifier, maxOrders });
    const authors = [rng.hex(32), rng.hex(32), rng.hex(32)];
    const orderPool = [];
    for (let i = 0; i < 14; i++) {
      const author = rng.pick(authors);
      const orderId = rng.hex(32);
      orderPool.push({ author, orderId, key: adKey(author, orderId), nextRev: 1 });
    }

    // Independent ground-truth behavioral model (ZERO calls to SUT parseEvent/validateAdEvent/parseDeletion)
    const liveKeys = new Map(); // key -> { eventId, revision, createdAt, expiresAt, amountMin, conflict: boolean, conflictingIds: Set<string> }
    const deletedBounds = new Map(); // key -> { createdAt, minRev }
    const retiredFloor = new Map(); // key -> inclusive minimum allowed revision after retirement/deletion/conflict
    const seenEvents = [];

    const raiseFloors = (key, floor) => {
      if (floor > (retiredFloor.get(key) ?? 0)) retiredFloor.set(key, floor);
      const del = deletedBounds.get(key);
      if (del !== undefined && floor > del.minRev) del.minRev = floor;
    };

    const sweepModel = () => {
      for (const [k, meta] of [...liveKeys.entries()]) {
        if (clockNow >= meta.expiresAt) {
          raiseFloors(k, meta.conflict ? meta.revision + 1 : meta.revision);
          liveKeys.delete(k);
        }
      }
    };

    // Computes exact expected IngestResult from ground-truth metadata (no SUT parser calls)
    const predictAdIngest = (meta) => {
      if (!meta.validSig) return { expected: 'invalid', evicted: null };
      if (clockNow >= meta.expiresAt) return { expected: 'expired', evicted: null };
      const del = deletedBounds.get(meta.key);
      if (del !== undefined && meta.createdAt <= del.createdAt) {
        if (liveKeys.has(meta.key)) sweepModel();
        const existing = liveKeys.get(meta.key);
        if (existing) {
          if (meta.revision > existing.revision) {
            liveKeys.delete(meta.key);
            raiseFloors(meta.key, meta.revision + 1);
            return { expected: 'deleted', evicted: null };
          }
          if (meta.revision === existing.revision) {
            if (meta.eventId === existing.eventId || existing.conflictingIds.has(meta.eventId)) {
              return { expected: 'duplicate', evicted: null };
            }
            existing.conflict = true;
            if (existing.conflictingIds.size < 8) existing.conflictingIds.add(meta.eventId);
            raiseFloors(meta.key, existing.revision + 1);
            return { expected: 'conflict', evicted: null };
          }
          raiseFloors(meta.key, meta.revision + 1);
          return { expected: 'deleted', evicted: null };
        }
        raiseFloors(meta.key, meta.revision + 1);
        return { expected: 'deleted', evicted: null };
      }

      sweepModel();
      const existing = liveKeys.get(meta.key);
      if (existing) {
        if (meta.revision < existing.revision) return { expected: 'stale-revision', evicted: null };
        if (meta.revision === existing.revision) {
          if (meta.eventId === existing.eventId || existing.conflictingIds.has(meta.eventId)) {
            return { expected: 'duplicate', evicted: null };
          }
          existing.conflict = true;
          if (existing.conflictingIds.size < 8) existing.conflictingIds.add(meta.eventId);
          return { expected: 'conflict', evicted: null };
        }
        const wasConflict = existing.conflict;
        liveKeys.set(meta.key, {
          eventId: meta.eventId,
          revision: meta.revision,
          createdAt: meta.createdAt,
          expiresAt: meta.expiresAt,
          amountMin: meta.amountMin,
          conflict: false,
          conflictingIds: new Set(),
        });
        if (del !== undefined && meta.revision > del.minRev) del.minRev = meta.revision;
        return { expected: 'replaced', evicted: null, resolvedConflict: wasConflict };
      }

      const floor = Math.max(del?.minRev ?? 0, retiredFloor.get(meta.key) ?? 0);
      if (meta.revision < floor) return { expected: 'stale-revision', evicted: null };

      let evicted = null;
      if (liveKeys.size >= maxOrders) {
        // Evict soonest-expiring live entry across ALL live entries (including conflicting entries)
        let victimKey = null;
        let minExp = Infinity;
        for (const [k, m] of liveKeys.entries()) {
          if (m.expiresAt < minExp) {
            minExp = m.expiresAt;
            victimKey = k;
          }
        }
        const victimMeta = liveKeys.get(victimKey);
        raiseFloors(victimKey, victimMeta.conflict ? victimMeta.revision + 1 : victimMeta.revision);
        liveKeys.delete(victimKey);
        evicted = { key: victimKey, expiresAt: victimMeta.expiresAt, minExp };
      }
      liveKeys.set(meta.key, {
        eventId: meta.eventId,
        revision: meta.revision,
        createdAt: meta.createdAt,
        expiresAt: meta.expiresAt,
        amountMin: meta.amountMin,
        conflict: false,
        conflictingIds: new Set(),
      });
      if (del !== undefined && meta.revision > del.minRev) del.minRev = meta.revision;
      return { expected: 'accepted', evicted };
    };

    const recordOutcome = (expected, evicted, resolvedConflict, tag) => {
      if (expected === 'accepted') {
        acceptHits++;
        if (evicted !== null) {
          assert.equal(evicted.expiresAt, evicted.minExp, `${tag}: evicted victim had minimum expiresAt`);
          assert.deepEqual(book.revalidate(evicted.key), { ok: false, reason: 'unknown' }, `${tag}: evicted victim removed from book`);
          evictionHits++;
        }
      } else if (expected === 'replaced') {
        replaceHits++;
        if (resolvedConflict) postConflictUpgradeHits++;
      } else if (expected === 'duplicate') {
        dupHits++;
      } else if (expected === 'stale-revision') {
        staleHits++;
      } else if (expected === 'conflict') {
        conflictHits++;
      } else if (expected === 'deleted') {
        deleteHits++;
      } else if (expected === 'expired') {
        expiredHits++;
      } else if (expected === 'invalid') {
        invalidHits++;
      } else {
        assert.fail(`${tag}: unhandled IngestResult ${expected}`);
      }
    };

    const assertGlobalInvariants = (tag) => {
      assert.ok(book.size <= maxOrders, `${tag}: size <= maxOrders (${book.size} <= ${maxOrders})`);
      const listed = book.list();
      assert.equal(book.size, liveKeys.size, `${tag}: book.size matches model liveKeys.size after sweep`);
      assert.equal(Array.isArray(listed), true, `${tag}: list() returns array`);
      for (const item of listed) assertDeepFrozen(item, tag);
      // Strict deterministic ordering: amountMin asc, ties by eventId asc
      for (let i = 1; i < listed.length; i++) {
        const prev = listed[i - 1];
        const curr = listed[i];
        const prevAmt = BigInt(prev.ad.amountMin);
        const currAmt = BigInt(curr.ad.amountMin);
        assert.ok(
          prevAmt < currAmt || (prevAmt === currAmt && prev.eventId < curr.eventId),
          `${tag}: deterministic ordering at ${i}`,
        );
      }
      const listedKeys = new Set();
      for (const item of listed) {
        assert.ok(clockNow < Number(item.ad.expiresAtSeconds), `${tag}: listed ad is never expired`);
        assert.equal(item.authority, 'relay-discovery-only', `${tag}: listed authority tag`);
        assert.equal(listedKeys.has(item.key), false, `${tag}: unique keys in list()`);
        listedKeys.add(item.key);
      }
      // Verify exact revalidate() parity across ALL tracked keys in orderPool
      for (const slot of orderPool) {
        const rv = book.revalidate(slot.key);
        const live = liveKeys.get(slot.key);
        if (live && !live.conflict) {
          assert.equal(rv.ok, true, `${tag}: live non-conflicting key validates ok`);
          assert.equal(rv.ad.eventId, live.eventId, `${tag}: revalidate eventId matches model`);
          assert.ok(listedKeys.has(slot.key), `${tag}: live non-conflicting key present in list()`);
          assert.ok(clockNow < Number(rv.ad.ad.expiresAtSeconds), `${tag}: revalidated-ok ad not expired`);
        } else if (live && live.conflict) {
          assert.deepEqual(rv, { ok: false, reason: 'conflict' }, `${tag}: conflicting key reports conflict`);
          assert.equal(listedKeys.has(slot.key), false, `${tag}: conflicting key hidden from list()`);
        } else {
          assert.deepEqual(rv, { ok: false, reason: 'unknown' }, `${tag}: absent key reports unknown`);
          assert.equal(listedKeys.has(slot.key), false, `${tag}: absent key hidden from list()`);
        }
      }
    };

    for (let step = 0; step < 90; step++) {
      const tag = `seed=0x${seed.toString(16)} tag=ob-step-${step}`;
      const roll = rng.nextInt(0, 99);

      if (roll < 56) {
        const slot = rng.pick(orderPool);
        const mode = rng.nextInt(0, 6);
        const live = liveKeys.get(slot.key);
        let rev;
        if (mode === 0 && live) rev = live.revision; // same-revision conflict
        else if (mode === 1 && live && live.revision > 1) rev = live.revision - 1; // stale downgrade
        else rev = slot.nextRev++;

        const makeExpired = rng.nextInt(0, 9) === 0;
        const expiresAt = makeExpired ? clockNow - rng.nextInt(0, 10) : clockNow + rng.nextInt(20, MAX_AD_LIFETIME_SECONDS);
        const createdAt = makeExpired ? expiresAt - 50 : clockNow;
        const ad = makePublicAd(rng, {
          maker: slot.author,
          orderId: slot.orderId,
          revision: rev,
          expiresAtSeconds: String(expiresAt),
        });
        const ev = makeIndependentAdEvent(rng, ad, createdAt);
        const validSig = rng.nextInt(0, 12) !== 0;
        if (validSig) validIds.add(ev.id);

        const meta = { key: slot.key, eventId: ev.id, revision: rev, createdAt, expiresAt, amountMin: ad.amountMin, validSig };
        const { expected, evicted, resolvedConflict } = predictAdIngest(meta);
        const res = book.ingest(ev);
        assert.equal(res, expected, `${tag}: exact IngestResult parity`);
        recordOutcome(expected, evicted, resolvedConflict, tag);
        seenEvents.push({ ev, meta });
      } else if (roll < 70 && seenEvents.length > 0) {
        const picked = rng.pick(seenEvents);
        const { expected, evicted, resolvedConflict } = predictAdIngest(picked.meta);
        const res = book.ingest(picked.ev);
        assert.equal(res, expected, `${tag}: exact replay IngestResult parity`);
        recordOutcome(expected, evicted, resolvedConflict, tag);
      } else if (roll < 84) {
        const slot = rng.pick(orderPool);
        const delEv = makeIndependentDeletionEvent(rng, slot.author, slot.orderId, clockNow);
        validIds.add(delEv.id);
        const res = book.ingest(delEv);
        assert.equal(res, 'accepted', `${tag}: valid same-author deletion returns accepted`);
        const live = liveKeys.get(slot.key);
        const prevDel = deletedBounds.get(slot.key);
        let minRev = Math.max(prevDel?.minRev ?? 0, retiredFloor.get(slot.key) ?? 0);
        if (live && live.createdAt <= clockNow) {
          minRev = Math.max(minRev, live.revision + 1);
          liveKeys.delete(slot.key);
          raiseFloors(slot.key, minRev);
        }
        deletedBounds.set(slot.key, { createdAt: Math.max(prevDel?.createdAt ?? 0, clockNow), minRev });
        deleteHits++;
      } else {
        clockNow += rng.nextInt(5, 800);
        sweepModel();
      }

      assertGlobalInvariants(tag);
    }

    // Explicit post-expiry, post-eviction, and post-conflict retirement downgrade refusals + list() mutation isolation
    {
      const retTag = `seed=0x${seed.toString(16)} tag=ob-retire-check`;
      let t = 1_900_000_000;
      const retBook = createOrderBook({ nowSeconds: () => t, maxOrders: 2 });
      const makerA = rng.hex(32);
      const ordA = rng.hex(32);
      const ordB = rng.hex(32);
      const ordC = rng.hex(32);

      // Post-expiry retirement: rev 5 expires -> floor=5 -> rev 4 downgrade refused as stale-revision, rev 6 accepted
      const expAd5 = makePublicAd(rng, { maker: makerA, orderId: ordA, revision: 5, expiresAtSeconds: String(t + 10) });
      assert.equal(retBook.ingest(makeIndependentAdEvent(rng, expAd5, t)), 'accepted', `${retTag}: exp rev 5 accepted`);
      t += 10;
      assert.equal(retBook.revalidate(adKey(makerA, ordA)).reason, 'expired', `${retTag}: exp rev 5 expired`);
      const expDowngrade4 = makePublicAd(rng, { maker: makerA, orderId: ordA, revision: 4, expiresAtSeconds: String(t + 100) });
      assert.equal(retBook.ingest(makeIndependentAdEvent(rng, expDowngrade4, t)), 'stale-revision', `${retTag}: post-expiry rev 4 downgrade refused`);
      const expUpgrade6 = makePublicAd(rng, { maker: makerA, orderId: ordA, revision: 6, expiresAtSeconds: String(t + 100) });
      assert.equal(retBook.ingest(makeIndependentAdEvent(rng, expUpgrade6, t)), 'accepted', `${retTag}: post-expiry rev 6 accepted`);

      // Post-eviction retirement: evicting ordB (rev 4) sets floor=4 -> rev 3 downgrade refused as stale-revision
      const evictAdB = makePublicAd(rng, { maker: makerA, orderId: ordB, revision: 4, expiresAtSeconds: String(t + 20) });
      assert.equal(retBook.ingest(makeIndependentAdEvent(rng, evictAdB, t)), 'accepted', `${retTag}: ordB rev 4 accepted`);
      const evictAdC = makePublicAd(rng, { maker: makerA, orderId: ordC, revision: 1, expiresAtSeconds: String(t + 500) });
      assert.equal(retBook.ingest(makeIndependentAdEvent(rng, evictAdC, t)), 'accepted', `${retTag}: ordC triggers eviction of soonest ordB`);
      assert.deepEqual(retBook.revalidate(adKey(makerA, ordB)), { ok: false, reason: 'unknown' }, `${retTag}: ordB evicted`);
      const evictDowngradeB = makePublicAd(rng, { maker: makerA, orderId: ordB, revision: 3, expiresAtSeconds: String(t + 500) });
      assert.equal(retBook.ingest(makeIndependentAdEvent(rng, evictDowngradeB, t)), 'stale-revision', `${retTag}: post-eviction rev 3 downgrade refused`);

      // Conflicting rev 6 on ordA -> rev 6 conflict expires -> floor=7 -> rev 6 replay refused as stale-revision, rev 7 accepted
      const conflictAd6 = makePublicAd(rng, { maker: makerA, orderId: ordA, revision: 6, amountMin: '999', amountMax: '999', expiresAtSeconds: String(t + 100) });
      assert.equal(retBook.ingest(makeIndependentAdEvent(rng, conflictAd6, t)), 'conflict', `${retTag}: conflict on rev 6`);
      assert.deepEqual(retBook.revalidate(adKey(makerA, ordA)), { ok: false, reason: 'conflict' }, `${retTag}: revalidate reports conflict`);
      t += 100;
      assert.equal(retBook.revalidate(adKey(makerA, ordA)).reason, 'expired', `${retTag}: conflicted rev 6 expires`);
      const replayConflicted6 = makePublicAd(rng, { maker: makerA, orderId: ordA, revision: 6, expiresAtSeconds: String(t + 200) });
      assert.equal(retBook.ingest(makeIndependentAdEvent(rng, replayConflicted6, t)), 'stale-revision', `${retTag}: post-conflict-expiry rev 6 refused`);
      const resolvedAd7 = makePublicAd(rng, { maker: makerA, orderId: ordA, revision: 7, expiresAtSeconds: String(t + 200) });
      assert.equal(retBook.ingest(makeIndependentAdEvent(rng, resolvedAd7, t)), 'accepted', `${retTag}: rev 7 accepted after conflict expiry`);
      postConflictUpgradeHits++;

      // list() elements are deep-frozen and returned array is isolated from caller mutation
      const listSnap = retBook.list();
      const origLen = listSnap.length;
      for (const item of listSnap) assertDeepFrozen(item, retTag);
      listSnap.push(null);
      assert.equal(retBook.list().length, origLen, `${retTag}: mutating list() array does not corrupt order book`);
    }
  }

  // Invalid maxOrders, broken/throwing verifier (non-boolean truthy!), broken/throwing nowSeconds
  const badRng = createPrng(0x0e1a8888);
  const sampleEv = makeIndependentAdEvent(badRng, makePublicAd(badRng, { expiresAtSeconds: '1800003600' }), 1_800_000_000);
  for (const badMax of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_RETAINED_ORDERS + 1]) {
    assert.throws(() => createOrderBook({ nowSeconds: () => 1_800_000_000, maxOrders: badMax }), RangeError, `seed=0x0e1a8888 tag=ob-bad-max-${badMax}`);
  }
  for (const [label, badVerifier] of [
    ['throws', { verifyEvent() { throw new Error('SECRET_VERIFY'); } }],
    ['truthy-number', { verifyEvent() { return 1; } }],
    ['truthy-string', { verifyEvent() { return 'yes'; } }],
  ]) {
    const vb = createOrderBook({ nowSeconds: () => 1_800_000_000, verifier: badVerifier });
    assert.equal(vb.ingest(sampleEv), 'invalid', `seed=0x0e1a8888 tag=ob-bad-verifier-${label}`);
  }
  for (const [label, badClock] of [
    ['null', () => null],
    ['throws', () => { throw new Error('SECRET_CLOCK'); }],
    ['nan', () => Number.NaN],
    ['neg', () => -1],
    ['frac', () => 1_800_000_000.5],
    ['inf', () => Number.POSITIVE_INFINITY],
  ]) {
    const cb = createOrderBook({ nowSeconds: badClock });
    assert.equal(cb.ingest(sampleEv), 'clock-unknown', `seed=0x0e1a8888 tag=ob-bad-clock-ingest-${label}`);
    assert.deepEqual(cb.revalidate('x:y'), { ok: false, reason: 'clock-unknown' }, `seed=0x0e1a8888 tag=ob-bad-clock-reval-${label}`);
    assert.deepEqual(cb.list(), [], `seed=0x0e1a8888 tag=ob-bad-clock-list-${label}`);
  }

  // Fair-share tombstone AND retiredRevisions flood isolation
  {
    const fRng = createPrng(0x0e1a9999);
    let now = 1_800_000_000;
    const honestAuthor = fRng.hex(32);
    const honestOrderId = fRng.hex(32);
    const honestRetiredOrderId = fRng.hex(32);
    const attacker = fRng.hex(32);
    const fBook = createOrderBook({ nowSeconds: () => now, maxOrders: 4 });

    // Honest tombstone
    const honestDel = makeIndependentDeletionEvent(fRng, honestAuthor, honestOrderId, now);
    assert.equal(fBook.ingest(honestDel), 'accepted', `seed=0x0e1a9999 tag=fair-honest-del`);

    // Honest retired revision (via expiry, floor = 5 -> rev 4 refused)
    const honestRet = makePublicAd(fRng, { maker: honestAuthor, orderId: honestRetiredOrderId, revision: 5, expiresAtSeconds: String(now + 10) });
    assert.equal(fBook.ingest(makeIndependentAdEvent(fRng, honestRet, now)), 'accepted', `seed=0x0e1a9999 tag=fair-honest-ret-accept`);
    now += 10;
    assert.equal(fBook.revalidate(adKey(honestAuthor, honestRetiredOrderId)).reason, 'expired', `seed=0x0e1a9999 tag=fair-honest-ret-expired`);

    // Single attacker floods MAX_TOMBSTONES + 50 deletions AND MAX_TOMBSTONES + 50 evicted/expired retirements
    for (let k = 0; k < MAX_TOMBSTONES + 50; k++) {
      const aOrd = fRng.hex(32);
      assert.equal(fBook.ingest(makeIndependentDeletionEvent(fRng, attacker, aOrd, now)), 'accepted', `seed=0x0e1a9999 tag=fair-flood-del-${k}`);
      const rOrd = fRng.hex(32);
      const aAd = makePublicAd(fRng, { maker: attacker, orderId: rOrd, revision: 1, expiresAtSeconds: String(now + 5) });
      assert.equal(fBook.ingest(makeIndependentAdEvent(fRng, aAd, now)), 'accepted', `seed=0x0e1a9999 tag=fair-flood-ret-${k}`);
    }

    // Honest tombstone AND honest retiredRevision must BOTH survive the single-author flood!
    const honestAd = makePublicAd(fRng, { maker: honestAuthor, orderId: honestOrderId, revision: 1, expiresAtSeconds: String(now + 3500) });
    assert.equal(fBook.ingest(makeIndependentAdEvent(fRng, honestAd, now - 10)), 'deleted', `seed=0x0e1a9999 tag=fair-honest-tombstone-survived`);

    const honestDowngrade = makePublicAd(fRng, { maker: honestAuthor, orderId: honestRetiredOrderId, revision: 4, expiresAtSeconds: String(now + 3600) });
    assert.equal(fBook.ingest(makeIndependentAdEvent(fRng, honestDowngrade, now)), 'stale-revision', `seed=0x0e1a9999 tag=fair-honest-retired-survived`);
  }

  assert.ok(acceptHits >= 20, `${seedsLabel} tag=cov-ob-accept`);
  assert.ok(replaceHits >= 5, `${seedsLabel} tag=cov-ob-replace`);
  assert.ok(dupHits >= 5, `${seedsLabel} tag=cov-ob-dup`);
  assert.ok(staleHits >= 3, `${seedsLabel} tag=cov-ob-stale`);
  assert.ok(conflictHits >= 2, `${seedsLabel} tag=cov-ob-conflict`);
  assert.ok(deleteHits >= 15, `${seedsLabel} tag=cov-ob-delete`);
  assert.ok(expiredHits >= 5, `${seedsLabel} tag=cov-ob-expired`);
  assert.ok(invalidHits >= 5, `${seedsLabel} tag=cov-ob-invalid`);
  assert.ok(evictionHits >= 5, `${seedsLabel} tag=cov-ob-eviction`);
  assert.ok(postConflictUpgradeHits >= 3, `${seedsLabel} tag=cov-ob-post-conflict-upgrade`);
});

test('PBT: createRelayPool mock-socket invariants (POOL_LIMITS, NIP-59 window, strict broker denial, dedupe isolation, banPenalty, shared socket budget)', async () => {
  const seed = 0x0e1a0006;
  const rng = createPrng(seed);
  const tag = `seed=0x${seed.toString(16)} tag=pool`;
  const NOW = 1_800_000_000;
  let clockMs = 1000;

  const makeMockBroker = (endpoints, coverage = 'verified-private', mode = 'strict') => {
    const configs = new Map(endpoints.map(ep => [ep.endpointId, ep.url]));
    const listeners = new Set();
    const reg = {
      inspect: () => ({ channel: 'relay', coverage, adapterId: 'relay-adapter', expiresAt: clockMs + 100_000 }),
      capture: (binding, owner) => {
        const url = configs.get(binding.endpointId);
        if (!url) return null;
        let live = true;
        const gListeners = new Set();
        return {
          owner,
          snapshot: () => ({
            version: 1,
            request: { ...binding },
            endpoint: { id: binding.endpointId, channel: 'relay', url, adapterId: 'relay-adapter', methods: ['read', 'publish'] },
            evidence: { channel: 'relay', coverage, adapterId: 'relay-adapter', expiresAt: clockMs + 100_000 },
            directConsent: true,
          }),
          current: ctx => live && ctx === owner,
          subscribeInvalidation: fn => { gListeners.add(fn); return () => gListeners.delete(fn); },
          dispose: () => { live = false; gListeners.clear(); },
        };
      },
      subscribeInvalidation: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    };
    const broker = new SessionTransportPolicy({ trustedRegistry: reg, now: () => clockMs });
    broker.setMode(mode);
    return broker;
  };

  const makeMockNet = () => {
    const sockets = [];
    const byUrl = new Map();
    const connector = (url) => {
      let closed = false;
      const sock = {
        url,
        sent: [],
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(text) { sock.sent.push(text); },
        close() {
          if (closed) return;
          closed = true;
          queueMicrotask(() => sock.onclose?.({}));
        },
      };
      sockets.push(sock);
      byUrl.set(url, sock);
      queueMicrotask(() => { if (!closed) sock.onopen?.({}); });
      return sock;
    };
    return { sockets, byUrl, connector };
  };

  // 1. Candidate cap (16 pass vs 17 throws RangeError) and duplicate endpointId throws RangeError
  const relays16 = Array.from({ length: POOL_LIMITS.maxCandidates }, (_, k) => ({ endpointId: `r${k}`, url: `wss://r${k}.example.invalid/` }));
  const bCap = makeMockBroker(relays16);
  try {
    const p16 = createRelayPool({ broker: bCap, relays: relays16, verifier: { verifyEvent: () => true }, nowSeconds: () => NOW });
    p16.close();
    assert.throws(() => createRelayPool({ broker: bCap, relays: [...relays16, { endpointId: 'r16', url: 'wss://r16.example.invalid/' }], verifier: { verifyEvent: () => true } }), RangeError, `${tag}-17-candidates`);
    assert.throws(() => createRelayPool({ broker: bCap, relays: [relays16[0], relays16[0]], verifier: { verifyEvent: () => true } }), RangeError, `${tag}-dup-relay`);
  } finally {
    bCap.dispose();
  }

  // 2. Strict mode without verified-private opens ZERO sockets; all relays become blocked
  {
    const eps = [{ endpointId: 'r0', url: 'wss://r0.example.invalid/' }, { endpointId: 'r1', url: 'wss://r1.example.invalid/' }];
    const net = makeMockNet();
    const broker = makeMockBroker(eps, 'direct', 'strict');
    const pool = createRelayPool({ broker, relays: eps, verifier: { verifyEvent: () => true }, connect: net.connector, nowSeconds: () => NOW, clock: () => clockMs, random: () => 0 });
    try {
      const sub = pool.subscribe([{ kinds: [AD_KIND], since: NOW - 100, limit: 10 }], { onEvent() {} });
      assert.equal(sub.ok, true, `${tag}-strict-sub-ok`);
      for (let i = 0; i < 6; i++) await Promise.resolve();
      assert.equal(net.sockets.length, 0, `${tag}-strict-zero-sockets`);
      assert.deepEqual(pool.status().map(s => s.state), ['blocked', 'blocked'], `${tag}-strict-all-blocked`);
    } finally {
      pool.close();
      broker.dispose();
    }
  }

  // 3. Exact POOL_LIMITS filter admission (maxFiltersPerSubscription 2 vs 3, maxFilterLimit 100 vs 101, maxHistorySeconds 86400 vs 86401, NIP-59 259200 vs 259201, maxSubscriptionsPerRelay 4 vs 5) + cross-relay dedupe + per-sub dedupe isolation + banPenalty + shared socket budget
  {
    const eps = [
      { endpointId: 'r0', url: 'wss://r0.example.invalid/' },
      { endpointId: 'r1', url: 'wss://r1.example.invalid/' },
    ];
    const net = makeMockNet();
    const broker = makeMockBroker(eps, 'verified-private', 'strict');
    const validIds = new Set();
    const pool = createRelayPool({
      broker,
      relays: eps,
      verifier: { verifyEvent: ev => validIds.has(ev.id) },
      connect: net.connector,
      nowSeconds: () => NOW,
      clock: () => clockMs,
      random: () => 0,
      maxRelays: 2,
    });
    try {
      const baseF = { kinds: [AD_KIND], since: NOW - POOL_LIMITS.maxHistorySeconds, limit: POOL_LIMITS.maxFilterLimit };
      // Invalid filter boundaries
      for (const [label, badFilters] of [
        ['empty', []],
        ['3-filters', [baseF, baseF, baseF]],
        ['limit-101', [{ ...baseF, limit: POOL_LIMITS.maxFilterLimit + 1 }]],
        ['limit-0', [{ ...baseF, limit: 0 }]],
        ['history-over', [{ ...baseF, since: NOW - POOL_LIMITS.maxHistorySeconds - 1 }]],
        ['nip59-over', [{ kinds: [1059], since: NOW - POOL_LIMITS.maxGiftWrapHistorySeconds - 1, limit: 10 }]],
        ['mixed-nip59-uses-86400', [{ kinds: [1059, AD_KIND], since: NOW - POOL_LIMITS.maxHistorySeconds - 1, limit: 10 }]],
      ]) {
        assert.deepEqual(pool.subscribe(badFilters, { onEvent() {} }), { ok: false, error: 'INVALID_FILTER' }, `${tag}-bad-filter-${label}`);
      }

      // Exact boundaries: 2 filters & exact NIP-59 259,200s window pass; 4 subs pass, 5th returns LIMIT_EXCEEDED
      const sub1Got = [];
      const sub2Got = [];
      const s1 = pool.subscribe([baseF, { kinds: [1059], since: NOW - POOL_LIMITS.maxGiftWrapHistorySeconds, limit: 10 }], { onEvent: (e, r) => sub1Got.push([e.id, r]) });
      const s2 = pool.subscribe([baseF], { onEvent: (e, r) => sub2Got.push([e.id, r]) });
      const s3 = pool.subscribe([baseF], { onEvent() {} });
      const s4 = pool.subscribe([baseF], { onEvent() {} });
      assert.equal(s1.ok && s2.ok && s3.ok && s4.ok, true, `${tag}-4-subs-ok`);
      assert.deepEqual(pool.subscribe([baseF], { onEvent() {} }), { ok: false, error: 'LIMIT_EXCEEDED' }, `${tag}-5th-sub-limit`);

      // Wait for mock sockets to open
      for (let i = 0; i < 8; i++) await Promise.resolve();
      assert.equal(net.sockets.length, 2, `${tag}-2-sockets-opened`);
      const sock0 = net.byUrl.get('wss://r0.example.invalid/');
      const sock1 = net.byUrl.get('wss://r1.example.invalid/');
      assert.ok(sock0 && sock1, `${tag}-both-sockets-exist`);

      // Cross-relay dedupe within s1 AND per-subscription dedupe isolation between s1 and s2
      const goodEv = makeRawEvent(rng, { kind: AD_KIND, created_at: NOW - 10, tags: [] });
      validIds.add(goodEv.id);
      sock0.onmessage({ data: JSON.stringify(['EVENT', s1.value.id, goodEv]) });
      sock1.onmessage({ data: JSON.stringify(['EVENT', s1.value.id, goodEv]) });
      sock0.onmessage({ data: JSON.stringify(['EVENT', s2.value.id, goodEv]) });
      assert.equal(sub1Got.length, 1, `${tag}-cross-relay-dedupe`);
      assert.equal(sub2Got.length, 1, `${tag}-per-sub-dedupe-isolated`);

      // Shared maxRelays=2 socket budget: publish while 2 read sockets are open refuses LIMIT_EXCEEDED before opening any socket
      const socketsBeforePub = net.sockets.length;
      const pubOver = await pool.publish(goodEv);
      assert.deepEqual(pubOver, { ok: false, error: 'LIMIT_EXCEEDED' }, `${tag}-shared-budget-publish-limit`);
      assert.equal(net.sockets.length, socketsBeforePub, `${tag}-no-socket-opened-on-limit`);

      // Penalty ban on sock0 via oversized frame (>= banPenalty=10) -> banned, and retry() NEVER clears banned!
      sock0.onmessage({ data: 'x'.repeat(FRAME_LIMITS.maxFrameBytes + 1) });
      const st0 = pool.status().find(s => s.endpointId === 'r0');
      assert.equal(st0.state, 'banned', `${tag}-oversized-bans-relay`);
      assert.ok(st0.penalty >= POOL_LIMITS.banPenalty, `${tag}-penalty-at-ban-threshold`);
      pool.retry('r0');
      assert.equal(pool.status().find(s => s.endpointId === 'r0').state, 'banned', `${tag}-retry-never-clears-banned`);

      // Close pool -> subscribe & publish refuse CLOSED
      pool.close();
      assert.deepEqual(pool.subscribe([baseF], { onEvent() {} }), { ok: false, error: 'CLOSED' }, `${tag}-closed-sub`);
      assert.deepEqual(await pool.publish(goodEv), { ok: false, error: 'CLOSED' }, `${tag}-closed-pub`);
    } finally {
      pool.close();
      broker.dispose();
    }
  }
});
