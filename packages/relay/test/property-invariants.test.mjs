import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AD_D_PREFIX,
  AD_KIND,
  AD_TOPIC,
  DELETION_KIND,
  FRAME_LIMITS,
  MAX_AD_CONTENT_BYTES,
  MAX_AD_LIFETIME_SECONDS,
  MAX_FUTURE_SKEW_SECONDS,
  MAX_RETAINED_ORDERS,
  MAX_REVISION,
  MAX_TOMBSTONES,
  RAIL_CLASSES,
  adKey,
  adTags,
  createOrderBook,
  matchesFilters,
  parseAdContent,
  parseDeletion,
  parseEvent,
  parseRelayFrame,
  serializeAd,
  validateAdEvent,
  withinBytes,
} from '../index.ts';

const utf8 = new TextEncoder();
const CURRENCIES = ['USD', 'EUR', 'CAD', 'GBP', 'JPY'];
const TAG_NAMES = ['d', 't', 'k', 'a', 'p'];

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

function assertDeepFrozen(value, ctx, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, `${ctx}: expected frozen`);
  for (const key of Reflect.ownKeys(value)) {
    assertDeepFrozen(value[key], `${ctx}.${String(key)}`, seen);
  }
}

function shuffleKeys(rng, obj) {
  const out = {};
  for (const k of rng.shuffle(Object.keys(obj))) out[k] = obj[k];
  return out;
}

function makeRawEvent(rng, overrides = {}) {
  return {
    id: rng.hex(32),
    pubkey: rng.hex(32),
    created_at: rng.nextInt(1_700_000_000, 1_900_000_000),
    kind: rng.nextInt(0, 65_535),
    tags: [['t', `v-${rng.nextInt(0, 9)}`]],
    content: `msg-${rng.nextInt(0, 999)}`,
    sig: rng.hex(64),
    ...overrides,
  };
}

function makePublicAd(rng, overrides = {}) {
  const minVal = BigInt(rng.nextInt(1, 50_000));
  const maxVal = minVal + BigInt(rng.nextInt(0, 50_000));
  const nowBase = 1_800_000_000;
  return {
    app: 'p2p-offramp',
    v: 1,
    orderId: rng.hex(32),
    revision: rng.nextInt(1, 100),
    networkId: `evm:${rng.nextInt(1, 999)}`,
    assetId: rng.pick(['native', 'erc20:usdc', 'spl.usdc']),
    amountMin: minVal.toString(),
    amountMax: maxVal.toString(),
    currency: rng.pick(CURRENCIES),
    railClass: rng.pick(RAIL_CLASSES),
    expiresAtSeconds: String(nowBase + rng.nextInt(60, MAX_AD_LIFETIME_SECONDS)),
    maker: rng.hex(32),
    ...overrides,
  };
}

function makeAdNostrEvent(rng, ad, createdAt, idOverride = null) {
  return {
    id: idOverride ?? rng.hex(32),
    pubkey: ad.maker,
    created_at: createdAt,
    kind: AD_KIND,
    tags: adTags(ad),
    content: serializeAd(ad),
    sig: rng.hex(64),
  };
}

function makeDeletionNostrEvent(rng, author, orderId, createdAt) {
  return {
    id: rng.hex(32),
    pubkey: author,
    created_at: createdAt,
    kind: DELETION_KIND,
    tags: [['a', `${AD_KIND}:${author}:${AD_D_PREFIX}${orderId}`], ['k', String(AD_KIND)]],
    content: '',
    sig: rng.hex(64),
  };
}

/** Independent disjunctive-normal-form boolean oracle for matchesFilters. */
function independentMatchesFilters(event, filters) {
  for (const f of filters) {
    let ok = f.kinds.includes(event.kind) && event.created_at >= f.since;
    if (ok && f.authors !== undefined) ok = f.authors.includes(event.pubkey);
    if (ok) {
      for (const name of TAG_NAMES) {
        const wanted = f[`#${name}`];
        if (wanted === undefined) continue;
        let tagHit = false;
        for (const tag of event.tags) {
          if (tag[0] === name && tag[1] !== undefined && wanted.includes(tag[1])) {
            tagHit = true;
            break;
          }
        }
        if (!tagHit) {
          ok = false;
          break;
        }
      }
    }
    if (ok) return true;
  }
  return false;
}

test('PBT: NIP-01 withinBytes, parseEvent, parseRelayFrame, and matchesFilters exact boundaries, oracles, and hostile reflection', () => {
  const seed = 0x0e1a0001;
  const rng = createPrng(seed);
  let getterHits = 0;

  // 1. withinBytes differential oracle against TextEncoder across 1-, 2-, 3-, and 4-byte UTF-8 near max/3 and max
  const utf8Pool = ['a', '\u00e9', '\u20ac', '\u{1F680}'];
  let wbTrue = 0;
  let wbFalse = 0;
  for (let i = 0; i < 160; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=within-bytes-${i}`;
    const len = rng.nextInt(0, 60);
    let str = '';
    for (let k = 0; k < len; k++) str += rng.pick(utf8Pool);
    const actualBytes = utf8.encode(str).byteLength;
    for (const max of [Math.max(0, actualBytes - 1), actualBytes, actualBytes + 1, Math.floor(len * 3)]) {
      const want = actualBytes <= max;
      assert.equal(withinBytes(str, max), want, `${tag}: max=${max}`);
      if (want) wbTrue++;
      else wbFalse++;
    }
  }
  assert.ok(wbTrue > 0 && wbFalse > 0, `seed=0x${seed.toString(16)} tag=within-bytes-cov`);

  // 2. parseEvent & parseRelayFrame roundtrips + exact ceilings + hostile reflection
  const frameKindsHit = new Set();
  for (let i = 0; i < 100; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=nip01-${i}`;
    const ev = makeRawEvent(rng, {
      tags: Array.from({ length: rng.nextInt(0, 4) }, () => [rng.pick(TAG_NAMES), `val-${rng.nextInt(0, 4)}`]),
    });
    const parsedEv = parseEvent(ev);
    assert.deepEqual(parsedEv, ev, `${tag}: parseEvent preserves values`);
    assertDeepFrozen(parsedEv, `${tag}:ev`);
    assert.deepEqual(parseEvent(shuffleKeys(rng, ev)), parsedEv, `${tag}: key-order invariant`);

    // Frame variants
    const subId = `sub_${i}`;
    const variant = i % 7;
    if (variant === 0) {
      const r = parseRelayFrame(JSON.stringify(['EVENT', subId, ev]));
      assert.equal(r.ok, true, `${tag}: EVENT frame`);
      assert.deepEqual(r.frame, { type: 'EVENT', subId, event: ev }, `${tag}: EVENT payload`);
      assertDeepFrozen(r.frame, `${tag}:frame-event`);
      frameKindsHit.add('EVENT');
    } else if (variant === 1) {
      const r = parseRelayFrame(JSON.stringify(['EOSE', subId]));
      assert.deepEqual(r, { ok: true, frame: { type: 'EOSE', subId } }, `${tag}: EOSE`);
      frameKindsHit.add('EOSE');
    } else if (variant === 2) {
      const accepted = i % 2 === 0;
      const r = parseRelayFrame(JSON.stringify(['OK', ev.id, accepted, 'ok-msg']));
      assert.deepEqual(r, { ok: true, frame: { type: 'OK', eventId: ev.id, accepted, message: 'ok-msg' } }, `${tag}: OK`);
      frameKindsHit.add('OK');
    } else if (variant === 3) {
      const r = parseRelayFrame(JSON.stringify(['NOTICE', 'notice-text']));
      assert.deepEqual(r, { ok: true, frame: { type: 'NOTICE', message: 'notice-text' } }, `${tag}: NOTICE`);
      frameKindsHit.add('NOTICE');
    } else if (variant === 4) {
      const r = parseRelayFrame(JSON.stringify(['CLOSED', subId, 'closed-reason']));
      assert.deepEqual(r, { ok: true, frame: { type: 'CLOSED', subId, message: 'closed-reason' } }, `${tag}: CLOSED`);
      frameKindsHit.add('CLOSED');
    } else if (variant === 5) {
      const r = parseRelayFrame(JSON.stringify(['AUTH', 'challenge']));
      assert.deepEqual(r, { ok: false, reason: 'ignored' }, `${tag}: AUTH ignored`);
      frameKindsHit.add('AUTH');
    } else {
      const r = parseRelayFrame(JSON.stringify(['COUNT', subId, { count: 1 }]));
      assert.deepEqual(r, { ok: false, reason: 'ignored' }, `${tag}: COUNT ignored`);
      frameKindsHit.add('COUNT');
    }

    // Hostile getter trap, non-plain proto, sparse/decorated tag arrays -> null, 0 getter hits
    const trappedEv = { ...ev };
    Object.defineProperty(trappedEv, 'content', {
      enumerable: true,
      get() {
        getterHits++;
        return 'x';
      },
    });
    assert.equal(parseEvent(trappedEv), null, `${tag}: getter trap -> null`);
  }
  assert.equal(frameKindsHit.size, 7, `seed=0x${seed.toString(16)} tag=frame-kinds-cov`);
  assert.equal(getterHits, 0, `seed=0x${seed.toString(16)} tag=nip01-getter-hits`);

  // Exact structural boundaries on parseEvent & parseRelayFrame
  const baseEv = makeRawEvent(rng, { tags: [], content: '' });
  assert.ok(parseEvent({ ...baseEv, kind: 0 }) !== null, `seed=0x${seed.toString(16)} tag=kind-0`);
  assert.ok(parseEvent({ ...baseEv, kind: 65_535 }) !== null, `seed=0x${seed.toString(16)} tag=kind-65535`);
  assert.equal(parseEvent({ ...baseEv, kind: -1 }), null, `seed=0x${seed.toString(16)} tag=kind-neg`);
  assert.equal(parseEvent({ ...baseEv, kind: 65_536 }), null, `seed=0x${seed.toString(16)} tag=kind-over`);
  assert.ok(parseEvent({ ...baseEv, created_at: 0 }) !== null, `seed=0x${seed.toString(16)} tag=ts-0`);
  assert.ok(parseEvent({ ...baseEv, created_at: 0xffffffff }) !== null, `seed=0x${seed.toString(16)} tag=ts-u32max`);
  assert.equal(parseEvent({ ...baseEv, created_at: -1 }), null, `seed=0x${seed.toString(16)} tag=ts-neg`);
  assert.equal(parseEvent({ ...baseEv, created_at: 0x100000000 }), null, `seed=0x${seed.toString(16)} tag=ts-over`);

  const tags64 = Array.from({ length: FRAME_LIMITS.maxTags }, (_, k) => ['t', `v${k}`]);
  assert.ok(parseEvent({ ...baseEv, tags: tags64 }) !== null, `seed=0x${seed.toString(16)} tag=tags-64`);
  assert.equal(parseEvent({ ...baseEv, tags: [...tags64, ['t', 'over']] }), null, `seed=0x${seed.toString(16)} tag=tags-65`);

  const items8 = Array.from({ length: FRAME_LIMITS.maxTagItems }, (_, k) => `i${k}`);
  assert.ok(parseEvent({ ...baseEv, tags: [items8] }) !== null, `seed=0x${seed.toString(16)} tag=tag-items-8`);
  assert.equal(parseEvent({ ...baseEv, tags: [[...items8, 'over']] }), null, `seed=0x${seed.toString(16)} tag=tag-items-9`);
  assert.equal(parseEvent({ ...baseEv, tags: [[]] }), null, `seed=0x${seed.toString(16)} tag=tag-items-0`);
  assert.ok(parseEvent({ ...baseEv, tags: [['t', 'a'.repeat(FRAME_LIMITS.maxTagItemBytes)]] }) !== null, `seed=0x${seed.toString(16)} tag=tag-item-256`);
  assert.equal(parseEvent({ ...baseEv, tags: [['t', 'a'.repeat(FRAME_LIMITS.maxTagItemBytes + 1)]] }), null, `seed=0x${seed.toString(16)} tag=tag-item-257`);

  // Exact maxMessageLength (512 vs 513) & maxFrameBytes (65,536 vs 65,537)
  assert.equal(parseRelayFrame(JSON.stringify(['NOTICE', 'm'.repeat(FRAME_LIMITS.maxMessageLength)])).ok, true, `seed=0x${seed.toString(16)} tag=msg-512`);
  assert.deepEqual(parseRelayFrame(JSON.stringify(['NOTICE', 'm'.repeat(FRAME_LIMITS.maxMessageLength + 1)])), { ok: false, reason: 'malformed' }, `seed=0x${seed.toString(16)} tag=msg-513`);
  const frameOverhead = JSON.stringify(['EVENT', 's', { ...baseEv, content: '' }]).length;
  const exactFrame = JSON.stringify(['EVENT', 's', { ...baseEv, content: 'x'.repeat(FRAME_LIMITS.maxFrameBytes - frameOverhead) }]);
  assert.equal(utf8.encode(exactFrame).byteLength, FRAME_LIMITS.maxFrameBytes, `seed=0x${seed.toString(16)} tag=frame-exact-len`);
  assert.equal(parseRelayFrame(exactFrame).ok, true, `seed=0x${seed.toString(16)} tag=frame-exact-ok`);
  assert.deepEqual(parseRelayFrame(`${exactFrame} `), { ok: false, reason: 'oversized' }, `seed=0x${seed.toString(16)} tag=frame-over`);

  // 3. matchesFilters boolean oracle + filter permutation invariance across 200 randomized cases
  let filterMatchTrue = 0;
  let filterMatchFalse = 0;
  const authorsPool = [rng.hex(32), rng.hex(32), rng.hex(32)];
  for (let i = 0; i < 200; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=match-filter-${i}`;
    const ev = makeRawEvent(rng, {
      pubkey: rng.pick(authorsPool),
      kind: rng.pick([1, 5, 30078]),
      created_at: rng.nextInt(1000, 1020),
      tags: Array.from({ length: rng.nextInt(0, 4) }, () => [rng.pick(TAG_NAMES), `v${rng.nextInt(0, 3)}`]),
    });
    const filterCount = rng.nextInt(0, 4);
    const filters = Array.from({ length: filterCount }, (_, idx) => {
      if (i % 2 === 0 && idx === 0) {
        const f = {
          kinds: [ev.kind],
          since: ev.created_at - rng.nextInt(0, 5),
          limit: 10,
        };
        if (rng.nextInt(0, 1) === 1) f.authors = [ev.pubkey];
        if (ev.tags.length > 0 && rng.nextInt(0, 1) === 1) {
          const t = rng.pick(ev.tags);
          f[`#${t[0]}`] = [t[1]];
        }
        return f;
      }
      const f = {
        kinds: rng.shuffle([1, 5, 30078]).slice(0, rng.nextInt(1, 2)),
        since: rng.nextInt(1000, 1015),
        limit: 10,
      };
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

test('PBT: PublicAdV1 parseAdContent/serializeAd bijection, validateAdEvent exact time/tag boundaries, and parseDeletion auth checks', () => {
  const seed = 0x0e1a0002;
  const rng = createPrng(seed);
  const nowBase = 1_800_000_000;

  for (let i = 0; i < 120; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=ad-${i}`;
    const ad = makePublicAd(rng);
    const serialized = serializeAd(ad);
    assert.ok(utf8.encode(serialized).byteLength <= MAX_AD_CONTENT_BYTES, `${tag}: within MAX_AD_CONTENT_BYTES`);
    const parsed = parseAdContent(serialized);
    assert.deepEqual(parsed, ad, `${tag}: serializeAd -> parseAdContent bijection`);
    assertDeepFrozen(parsed, `${tag}:ad`);
    assert.deepEqual(parseAdContent(JSON.stringify(shuffleKeys(rng, ad))), parsed, `${tag}: key-order permutation invariance`);

    // Invalid amountMin > amountMax, revision 0 / > MAX_REVISION, 40-digit decimal
    if (BigInt(ad.amountMax) > BigInt(ad.amountMin)) {
      assert.equal(parseAdContent(JSON.stringify({ ...ad, amountMin: ad.amountMax, amountMax: ad.amountMin })), null, `${tag}: min > max refused`);
    }
    assert.equal(parseAdContent(JSON.stringify({ ...ad, revision: 0 })), null, `${tag}: rev 0 refused`);
    assert.equal(parseAdContent(JSON.stringify({ ...ad, revision: MAX_REVISION + 1 })), null, `${tag}: rev > MAX refused`);
    assert.equal(parseAdContent(JSON.stringify({ ...ad, amountMax: `9${'0'.repeat(39)}` })), null, `${tag}: 40-digit amount refused`);

    // validateAdEvent exact boundaries: LIFETIME, FUTURE, EXPIRED, maker mismatch, tag mismatch, broken clock
    const createdAt = Number(ad.expiresAtSeconds) - MAX_AD_LIFETIME_SECONDS;
    const validEv = makeAdNostrEvent(rng, ad, createdAt);
    const okRes = validateAdEvent(validEv, Number(ad.expiresAtSeconds) - 1);
    assert.equal(okRes.ok, true, `${tag}: valid at exact MAX_AD_LIFETIME and expires - 1`);
    assert.equal(okRes.value.authority, 'relay-discovery-only', `${tag}: discovery-only authority`);
    assertDeepFrozen(okRes.value, `${tag}:verified-ad`);

    assert.deepEqual(validateAdEvent(validEv, Number(ad.expiresAtSeconds)), { ok: false, reason: 'EXPIRED' }, `${tag}: now === expires -> EXPIRED`);
    assert.deepEqual(validateAdEvent(makeAdNostrEvent(rng, ad, createdAt - 1), createdAt), { ok: false, reason: 'LIFETIME' }, `${tag}: lifetime = MAX + 1 -> LIFETIME`);
    assert.deepEqual(validateAdEvent(makeAdNostrEvent(rng, ad, Number(ad.expiresAtSeconds)), Number(ad.expiresAtSeconds) - 1), { ok: false, reason: 'LIFETIME' }, `${tag}: expires <= created -> LIFETIME`);
    assert.equal(validateAdEvent(validEv, createdAt - MAX_FUTURE_SKEW_SECONDS).ok, true, `${tag}: exact MAX_FUTURE_SKEW passes`);
    assert.deepEqual(validateAdEvent(validEv, createdAt - MAX_FUTURE_SKEW_SECONDS - 1), { ok: false, reason: 'FUTURE' }, `${tag}: MAX_FUTURE_SKEW + 1 -> FUTURE`);
    assert.deepEqual(validateAdEvent(validEv, -1), { ok: false, reason: 'INVALID' }, `${tag}: negative clock -> INVALID`);
    assert.deepEqual(validateAdEvent({ ...validEv, pubkey: rng.hex(32) }, createdAt), { ok: false, reason: 'INVALID' }, `${tag}: pubkey !== maker -> INVALID`);

    // parseDeletion: same author accepted, cross-author forged deletion refused
    const delEv = makeDeletionNostrEvent(rng, ad.maker, ad.orderId, createdAt + 10);
    assert.deepEqual(parseDeletion(delEv), { key: adKey(ad.maker, ad.orderId), createdAt: createdAt + 10 }, `${tag}: valid same-author deletion`);
    const forgedDel = { ...delEv, pubkey: `${ad.maker.slice(0, 62)}${ad.maker.endsWith('00') ? '01' : '00'}` };
    assert.equal(parseDeletion(forgedDel), null, `${tag}: cross-author forged deletion must refuse`);
    assert.equal(parseDeletion({ ...delEv, content: 'x'.repeat(257) }), null, `${tag}: deletion content > 256 refuses`);
  }

  // Exact 39-digit max decimal acceptance
  const maxDecAd = makePublicAd(rng, { amountMin: '9'.repeat(39), amountMax: '9'.repeat(39), revision: MAX_REVISION });
  assert.deepEqual(parseAdContent(serializeAd(maxDecAd)), maxDecAd, `seed=0x${seed.toString(16)} tag=ad-exact-39-digits-max-rev`);
});

test('PBT: createOrderBook multi-seed PRNG stateful campaign (conflicts, tombstones, fair-share eviction, deterministic sort)', () => {
  const seeds = [0x0e1a0003, 0x0e1a0004, 0x0e1a0005];
  const ingestHits = new Map(['accepted', 'replaced', 'duplicate', 'stale-revision', 'conflict', 'deleted', 'invalid', 'expired', 'clock-unknown'].map(k => [k, 0]));
  const revalidateHits = new Map(['ok', 'unknown', 'clock-unknown', 'expired', 'conflict', 'deleted'].map(k => [k, 0]));
  let evictionHits = 0;
  let conflictClearedByUpgradeHits = 0;

  // Constructor capacity bounds
  for (const badCap of [0, -1, 1.5, Number.NaN, MAX_RETAINED_ORDERS + 1]) {
    assert.throws(() => createOrderBook({ nowSeconds: () => 1000, maxOrders: badCap }), RangeError, `seed=0x0e1a0003 tag=book-cap-${badCap}`);
  }

  for (const seed of seeds) {
    const rng = createPrng(seed);
    let clockNow = 1_800_000_000;
    let clockNull = false;
    const rejectedIds = new Set();
    const maxOrders = 5;
    const book = createOrderBook({
      nowSeconds: () => (clockNull ? null : clockNow),
      verifier: { verifyEvent: ev => !rejectedIds.has(ev.id) },
      maxOrders,
    });

    // Independent reference model (entries, tombstones, retiredRevisions)
    const entries = new Map(); // key -> { current: VerifiedAd, conflicting: Set<eventId> }
    const tombstones = new Map(); // key -> { createdAt, minRevision }
    const retired = new Map(); // key -> floor
    const authors = Array.from({ length: 4 }, () => rng.hex(32));
    const orders = Array.from({ length: 8 }, () => ({ author: rng.pick(authors), orderId: rng.hex(32) }));
    const seenEvents = [];

    const retireModel = (key, entry, deleted = false) => {
      const floor = deleted || entry.conflicting.size > 0 ? entry.current.ad.revision + 1 : entry.current.ad.revision;
      if (floor > (retired.get(key) ?? 0)) retired.set(key, floor);
      const t = tombstones.get(key);
      if (t !== undefined && floor > t.minRevision) t.minRevision = floor;
    };
    const sweepModel = t => {
      for (const [k, e] of entries) {
        if (t >= Number(e.current.ad.expiresAtSeconds)) {
          retireModel(k, e);
          entries.delete(k);
        }
      }
    };
    const evictModel = () => {
      let victim;
      let soonest = Infinity;
      for (const [k, e] of entries) {
        const exp = Number(e.current.ad.expiresAtSeconds);
        if (exp < soonest) { soonest = exp; victim = k; }
      }
      if (victim !== undefined) {
        retireModel(victim, entries.get(victim));
        entries.delete(victim);
        evictionHits++;
      }
    };

    const stepIngest = (ev, tag) => {
      const actual = book.ingest(ev);
      ingestHits.set(actual, (ingestHits.get(actual) ?? 0) + 1);

      let expected;
      const parsed = parseEvent(ev);
      if (parsed === null) expected = 'invalid';
      else if (clockNull) expected = 'clock-unknown';
      else if (rejectedIds.has(parsed.id)) expected = 'invalid';
      else if (parsed.kind === DELETION_KIND) {
        const target = parseDeletion(parsed);
        if (target === null) expected = 'invalid';
        else {
          const entry = entries.get(target.key);
          let minRev = retired.get(target.key) ?? 0;
          if (entry && entry.current.createdAt <= target.createdAt) {
            minRev = Math.max(minRev, entry.current.ad.revision + 1);
            entries.delete(target.key);
          }
          const prior = tombstones.get(target.key);
          const nextMin = Math.max(prior?.minRevision ?? 0, minRev);
          if (prior === undefined || target.createdAt > prior.createdAt) {
            tombstones.set(target.key, { createdAt: target.createdAt, minRevision: nextMin });
          } else if (nextMin > prior.minRevision) {
            prior.minRevision = nextMin;
          }
          if (nextMin > (retired.get(target.key) ?? 0)) retired.set(target.key, nextMin);
          expected = 'accepted';
        }
      } else {
        const checked = validateAdEvent(parsed, clockNow);
        if (!checked.ok) expected = checked.reason === 'EXPIRED' ? 'expired' : 'invalid';
        else {
          const ad = checked.value;
          const tomb = tombstones.get(ad.key);
          if (tomb !== undefined && ad.createdAt <= tomb.createdAt) {
            if (entries.has(ad.key)) sweepModel(clockNow);
            const existing = entries.get(ad.key);
            const raise = f => {
              if (f > tomb.minRevision) tomb.minRevision = f;
              if (f > (retired.get(ad.key) ?? 0)) retired.set(ad.key, f);
            };
            if (existing) {
              if (ad.ad.revision > existing.current.ad.revision) {
                const floor = Math.max(ad.ad.revision + 1, existing.conflicting.size > 0 ? existing.current.ad.revision + 1 : existing.current.ad.revision);
                entries.delete(ad.key);
                raise(floor);
                expected = 'deleted';
              } else if (ad.ad.revision === existing.current.ad.revision) {
                if (ad.eventId === existing.current.eventId || existing.conflicting.has(ad.eventId)) expected = 'duplicate';
                else {
                  if (existing.conflicting.size < 8) existing.conflicting.add(ad.eventId);
                  raise(existing.current.ad.revision + 1);
                  expected = 'conflict';
                }
              } else {
                raise(ad.ad.revision + 1);
                expected = 'deleted';
              }
            } else {
              raise(ad.ad.revision + 1);
              expected = 'deleted';
            }
          } else {
            sweepModel(clockNow);
            const existing = entries.get(ad.key);
            if (existing) {
              const rev = existing.current.ad.revision;
              if (ad.ad.revision < rev) expected = 'stale-revision';
              else if (ad.ad.revision === rev) {
                if (ad.eventId === existing.current.eventId || existing.conflicting.has(ad.eventId)) expected = 'duplicate';
                else {
                  if (existing.conflicting.size < 8) existing.conflicting.add(ad.eventId);
                  expected = 'conflict';
                }
              } else {
                if (existing.conflicting.size > 0) conflictClearedByUpgradeHits++;
                entries.set(ad.key, { current: ad, conflicting: new Set() });
                if (tomb !== undefined && ad.ad.revision > tomb.minRevision) tomb.minRevision = ad.ad.revision;
                expected = 'replaced';
              }
            } else {
              const floor = Math.max(tomb?.minRevision ?? 0, retired.get(ad.key) ?? 0);
              if (ad.ad.revision < floor) expected = 'stale-revision';
              else {
                if (entries.size >= maxOrders) evictModel();
                entries.set(ad.key, { current: ad, conflicting: new Set() });
                if (tomb !== undefined && ad.ad.revision > tomb.minRevision) tomb.minRevision = ad.ad.revision;
                expected = 'accepted';
              }
            }
          }
        }
      }
      assert.equal(actual, expected, `${tag}: ingest result must match model`);
      assert.equal(book.size, entries.size, `${tag}: book.size matches model`);
    };

    const assertListAndRevalidate = tag => {
      const actualList = book.list();
      if (clockNull) {
        assert.deepEqual(actualList, [], `${tag}: null clock list empty`);
      } else {
        sweepModel(clockNow);
        const expectedList = [...entries.values()]
          .filter(e => e.conflicting.size === 0)
          .map(e => e.current)
          .sort((a, b) => {
            const x = BigInt(a.ad.amountMin);
            const y = BigInt(b.ad.amountMin);
            return x < y ? -1 : x > y ? 1 : a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0;
          });
        assert.deepEqual(actualList, expectedList, `${tag}: list() deterministic sort & filtering`);
        // Verify strict deterministic ordering independently
        for (let i = 1; i < actualList.length; i++) {
          const prev = BigInt(actualList[i - 1].ad.amountMin);
          const curr = BigInt(actualList[i].ad.amountMin);
          assert.ok(prev < curr || (prev === curr && actualList[i - 1].eventId < actualList[i].eventId), `${tag}: sort order at ${i}`);
        }
      }
      // Check revalidate on a sample order key
      const sampleOrder = rng.pick(orders);
      const k = adKey(sampleOrder.author, sampleOrder.orderId);
      const revRes = book.revalidate(k);
      if (clockNull) {
        assert.deepEqual(revRes, { ok: false, reason: 'clock-unknown' }, `${tag}: revalidate clock-unknown`);
        revalidateHits.set('clock-unknown', (revalidateHits.get('clock-unknown') ?? 0) + 1);
      } else {
        const entry = entries.get(k);
        const tomb = tombstones.get(k);
        if (!entry) {
          assert.deepEqual(revRes, { ok: false, reason: 'unknown' }, `${tag}: revalidate unknown`);
          revalidateHits.set('unknown', (revalidateHits.get('unknown') ?? 0) + 1);
        } else if (tomb !== undefined && entry.current.createdAt <= tomb.createdAt) {
          retireModel(k, entry, true);
          entries.delete(k);
          assert.deepEqual(revRes, { ok: false, reason: 'deleted' }, `${tag}: revalidate deleted`);
          revalidateHits.set('deleted', (revalidateHits.get('deleted') ?? 0) + 1);
        } else if (clockNow >= Number(entry.current.ad.expiresAtSeconds)) {
          retireModel(k, entry);
          entries.delete(k);
          assert.deepEqual(revRes, { ok: false, reason: 'expired' }, `${tag}: revalidate expired`);
          revalidateHits.set('expired', (revalidateHits.get('expired') ?? 0) + 1);
        } else if (entry.conflicting.size > 0) {
          assert.deepEqual(revRes, { ok: false, reason: 'conflict' }, `${tag}: revalidate conflict`);
          revalidateHits.set('conflict', (revalidateHits.get('conflict') ?? 0) + 1);
        } else {
          assert.deepEqual(revRes, { ok: true, ad: entry.current }, `${tag}: revalidate ok`);
          revalidateHits.set('ok', (revalidateHits.get('ok') ?? 0) + 1);
        }
      }
    };

    for (let step = 0; step < 90; step++) {
      const tag = `seed=0x${seed.toString(16)} tag=book-step-${step}`;
      const roll = rng.nextInt(0, 99);
      const ord = rng.pick(orders);
      const k = adKey(ord.author, ord.orderId);
      const curEntry = entries.get(k);

      if (roll < 34) {
        // New or upgraded ad (sometimes tie amountMin to stress eventId tie-breaking)
        const baseRev = curEntry ? curEntry.current.ad.revision + rng.pick([1, 2]) : rng.nextInt(1, 5);
        const lifetime = rng.pick([120, 600, 1800, MAX_AD_LIFETIME_SECONDS]);
        const amountMin = rng.nextInt(0, 2) === 0 ? '1000' : String(rng.nextInt(500, 5000));
        const ad = makePublicAd(rng, {
          maker: ord.author,
          orderId: ord.orderId,
          revision: baseRev,
          amountMin,
          amountMax: String(Number(amountMin) + 500),
          expiresAtSeconds: String(clockNow + lifetime),
        });
        const ev = makeAdNostrEvent(rng, ad, clockNow);
        seenEvents.push(ev);
        stepIngest(ev, `${tag}-new-or-upgrade`);
      } else if (roll < 46 && curEntry) {
        // Conflicting ad at SAME revision with DIFFERENT eventId
        const conflictAd = { ...curEntry.current.ad, amountMax: String(Number(curEntry.current.ad.amountMax) + 1) };
        const ev = makeAdNostrEvent(rng, conflictAd, clockNow);
        seenEvents.push(ev);
        stepIngest(ev, `${tag}-conflict`);
      } else if (roll < 56 && curEntry && curEntry.current.ad.revision > 1) {
        // Stale lower revision
        const staleAd = { ...curEntry.current.ad, revision: curEntry.current.ad.revision - 1 };
        const ev = makeAdNostrEvent(rng, staleAd, clockNow);
        stepIngest(ev, `${tag}-stale`);
      } else if (roll < 64 && seenEvents.length > 0) {
        // Duplicate replay of a previously seen event
        stepIngest(rng.pick(seenEvents), `${tag}-dup`);
      } else if (roll < 74) {
        // Deletion event for an order
        const delEv = makeDeletionNostrEvent(rng, ord.author, ord.orderId, clockNow + rng.pick([0, 5]));
        stepIngest(delEv, `${tag}-delete`);
      } else if (roll < 82) {
        // Expired ad or verifier-rejected invalid ad
        if (rng.nextInt(0, 1) === 0) {
          const expAd = makePublicAd(rng, { maker: ord.author, orderId: ord.orderId, expiresAtSeconds: String(clockNow) });
          stepIngest(makeAdNostrEvent(rng, expAd, clockNow - 60), `${tag}-expired-ingest`);
        } else {
          const badAd = makePublicAd(rng, { maker: ord.author, orderId: ord.orderId, expiresAtSeconds: String(clockNow + 600) });
          const ev = makeAdNostrEvent(rng, badAd, clockNow);
          rejectedIds.add(ev.id);
          stepIngest(ev, `${tag}-verifier-invalid`);
        }
      } else if (roll < 92) {
        // Advance clock and check lazy revalidate('expired') on any now-expired live entry before list() sweeps it
        clockNow += rng.pick([60, 300, 1000]);
        for (const [ek, entry] of entries) {
          if (clockNow >= Number(entry.current.ad.expiresAtSeconds)) {
            const expCheck = book.revalidate(ek);
            retireModel(ek, entry);
            entries.delete(ek);
            assert.deepEqual(expCheck, { ok: false, reason: 'expired' }, `${tag}: revalidate lazy expiry`);
            revalidateHits.set('expired', (revalidateHits.get('expired') ?? 0) + 1);
            break;
          }
        }
      } else {
        // Clock-unknown fail-closed check
        clockNull = true;
        const tmpAd = makePublicAd(rng, { maker: ord.author, orderId: ord.orderId, expiresAtSeconds: String(clockNow + 600) });
        stepIngest(makeAdNostrEvent(rng, tmpAd, clockNow), `${tag}-clock-null-ingest`);
        assertListAndRevalidate(`${tag}-clock-null-check`);
        clockNull = false;
      }

      assertListAndRevalidate(`${tag}-post`);
    }

    // Explicit deleted-on-revalidate check: ingest ad at T, ingest older-createdAt deletion? No, ingest deletion at T+10 which deletes immediately, OR
    // verify re-ingesting an ad with createdAt <= tomb.createdAt returns 'deleted'
    const delOrd = orders[0];
    const delTs = clockNow + 50;
    stepIngest(makeDeletionNostrEvent(rng, delOrd.author, delOrd.orderId, delTs), `seed=0x${seed.toString(16)} tag=del-tomb`);
    const postDelAd = makePublicAd(rng, { maker: delOrd.author, orderId: delOrd.orderId, revision: 99, expiresAtSeconds: String(clockNow + 600) });
    stepIngest(makeAdNostrEvent(rng, postDelAd, delTs), `seed=0x${seed.toString(16)} tag=post-del-blocked`);
  }

  // Fair-share tombstone eviction isolation: flooding MAX_TOMBSTONES + 50 deletions from 1 attacker author MUST NOT evict an honest author's tombstone!
  const floodRng = createPrng(0x0e1a0099);
  const floodNow = 1_850_000_000;
  const floodBook = createOrderBook({ nowSeconds: () => floodNow });
  const honestAuthor = floodRng.hex(32);
  const honestOrder = floodRng.hex(32);
  const attackerAuthor = floodRng.hex(32);
  assert.equal(
    floodBook.ingest(makeDeletionNostrEvent(floodRng, honestAuthor, honestOrder, floodNow)),
    'accepted',
    `seed=0x0e1a0099 tag=flood-honest-del`,
  );
  for (let i = 0; i < MAX_TOMBSTONES + 50; i++) {
    const orderId = i.toString(16).padStart(64, '0');
    assert.equal(
      floodBook.ingest(makeDeletionNostrEvent(floodRng, attackerAuthor, orderId, floodNow)),
      'accepted',
      `seed=0x0e1a0099 tag=flood-atk-${i}`,
    );
  }
  const honestReplayAd = makePublicAd(floodRng, { maker: honestAuthor, orderId: honestOrder, revision: 1, expiresAtSeconds: String(floodNow + 600) });
  assert.equal(
    floodBook.ingest(makeAdNostrEvent(floodRng, honestReplayAd, floodNow)),
    'deleted',
    `seed=0x0e1a0099 tag=flood-honest-tombstone-survived`,
  );

  // Strict non-vacuity across EVERY IngestResult and RevalidateResult (except unreachable 'deleted' on revalidate since ingestDeletion already removes entries with createdAt <= target.createdAt)
  for (const kind of ['accepted', 'replaced', 'duplicate', 'stale-revision', 'conflict', 'deleted', 'invalid', 'expired', 'clock-unknown']) {
    assert.ok((ingestHits.get(kind) ?? 0) > 0, `seed=0x0e1a0003 tag=cov-ingest-${kind}`);
  }
  for (const kind of ['ok', 'unknown', 'clock-unknown', 'expired', 'conflict']) {
    assert.ok((revalidateHits.get(kind) ?? 0) > 0, `seed=0x0e1a0003 tag=cov-revalidate-${kind}`);
  }
  assert.ok(evictionHits > 0, `seed=0x0e1a0003 tag=cov-order-eviction`);
  assert.ok(conflictClearedByUpgradeHits > 0, `seed=0x0e1a0003 tag=cov-conflict-cleared`);
});
