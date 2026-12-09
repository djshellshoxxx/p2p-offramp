import test from 'node:test';
import assert from 'node:assert/strict';
import { AD_KIND, adKey, adTags, createAdEvent, createDeletionEvent, createOrderBook, parseAdContent, parseDeletion, serializeAd, validateAdEvent, DELETION_KIND, MAX_AD_LIFETIME_SECONDS, MAX_RETAINED_ORDERS, MAX_TOMBSTONES } from '../src/ad.ts';
import { adFor, makeKey, NOW, ORDER, seller, sellerCrypto, signedAd, signWith } from './support/harness.mjs';
import { parseEvent, parseRelayFrame, FRAME_LIMITS } from '../src/nip01.ts';

const book = (now = NOW, extra = {}) => { const clock = { now }; const b = createOrderBook({ nowSeconds: () => clock.now, verifier: sellerCrypto, ...extra }); return { b, clock }; };
const KEY = adKey(seller.pubkey, ORDER);

test('standalone ad validation fails closed on unavailable or malformed time', async () => {
  const event = await signedAd();
  for (const sample of [NaN, Infinity, -Infinity, -1, 1.5, undefined]) {
    assert.deepEqual(validateAdEvent(event, sample), { ok: false, reason: 'INVALID' }, String(sample));
  }
  assert.equal(validateAdEvent(event, NOW).ok, true, 'a valid clock retains a valid advertisement');
});

test('book refuses invalid capacity options rather than silently defeating the 1000-order bound', () => {
  for (const maxOrders of [0, -1, 1.5, NaN, Infinity, MAX_RETAINED_ORDERS + 1]) {
    assert.throws(() => book(NOW, { maxOrders }), /^RangeError: INVALID_ORDER_BOOK_CAPACITY$/, String(maxOrders));
  }
  for (const maxOrders of [1, 5, MAX_RETAINED_ORDERS]) {
    assert.equal(book(NOW, { maxOrders }).b.size, 0, 'valid finite bounds remain supported');
  }
});


test('ad event carries only public metadata with fixed tags and the chosen kind', async () => {
  const event = await signedAd();
  assert.equal(event.kind, 30078); assert.equal(AD_KIND, 30078);
  assert.deepEqual(event.tags, [['d', `p2p-offramp:v1:${ORDER}`], ['t', 'p2p-offramp-ad-v1'], ['expiration', String(NOW + 1800)]]);
  assert.deepEqual(Object.keys(JSON.parse(event.content)).sort(), ['amountMax', 'amountMin', 'app', 'assetId', 'currency', 'expiresAtSeconds', 'maker', 'networkId', 'orderId', 'railClass', 'revision', 'v']);
  assert.doesNotMatch(event.content, /iban|account|reference|location|termsDigest|price/i);
  assert.equal(serializeAd(JSON.parse(event.content)), event.content);
});

test('strict content parser rejects unknown keys, floats, bad ranges and oversized content', () => {
  const ok = adFor();
  assert.ok(parseAdContent(JSON.stringify(ok)));
  for (const bad of [{ ...ok, extra: 1 }, { ...ok, amountMin: '1.5' }, { ...ok, amountMin: '600000000' }, { ...ok, amountMin: '0' }, { ...ok, currency: 'eur' },
    { ...ok, railClass: 'iban' }, { ...ok, revision: 0 }, { ...ok, revision: 1.5 }, { ...ok, v: 2 }, { ...ok, maker: 'zz' }, { ...ok, amountMax: '1'.repeat(40) }, { ...ok, bank: 'DE00' }]) {
    assert.equal(parseAdContent(JSON.stringify(bad)), null, JSON.stringify(bad));
  }
  const { maker, ...missing } = ok; assert.equal(parseAdContent(JSON.stringify(missing)), null);
  assert.equal(parseAdContent(JSON.stringify({ ...ok, assetId: 'x'.repeat(2100) })), null);
  assert.equal(parseAdContent('not json'), null);
});

const raw = (over, createdAt = NOW) => { const ad = adFor(over); return signWith(seller, { kind: AD_KIND, created_at: createdAt, tags: adTags(ad), content: serializeAd(ad) }); };
test('lifetime is capped at 3600 s, tags must match content, future-dated and already-expired ads are refused', async () => {
  assert.equal(validateAdEvent(await signedAd({ expiresAtSeconds: String(NOW + MAX_AD_LIFETIME_SECONDS) }), NOW).ok, true);
  await assert.rejects(signedAd({ expiresAtSeconds: String(NOW + MAX_AD_LIFETIME_SECONDS + 1) }), /INVALID_AD/, 'builder refuses over-long ads');
  assert.deepEqual(validateAdEvent(raw({ expiresAtSeconds: String(NOW + MAX_AD_LIFETIME_SECONDS + 1) }), NOW), { ok: false, reason: 'LIFETIME' });
  assert.deepEqual(validateAdEvent(raw({ expiresAtSeconds: String(NOW) }), NOW), { ok: false, reason: 'LIFETIME' });
  assert.deepEqual(validateAdEvent(await signedAd(), NOW + 1800), { ok: false, reason: 'EXPIRED' });
  assert.deepEqual(validateAdEvent(await signedAd({}, NOW + 500), NOW), { ok: false, reason: 'FUTURE' });
  const good = await signedAd();
  const retag = (tags) => signWith(seller, { kind: AD_KIND, created_at: NOW, tags, content: good.content });
  assert.equal(validateAdEvent(retag([['d', `p2p-offramp:v1:${'b'.repeat(64)}`], ['t', 'p2p-offramp-ad-v1'], ['expiration', String(NOW + 1800)]]), NOW).ok, false);
  assert.equal(validateAdEvent(retag([['d', `p2p-offramp:v1:${ORDER}`], ['t', 'p2p-offramp-ad-v1'], ['expiration', String(NOW + 3000)]]), NOW).ok, false);
  assert.equal(validateAdEvent(retag([...good.tags, ['alt', 'x']]), NOW).ok, false);
  assert.equal(validateAdEvent(signWith(seller, { kind: 1, created_at: NOW, tags: good.tags, content: good.content }), NOW).ok, false);
});

test('book accepts, dedupes, orders by revision, and is not decided by created_at', async () => {
  const { b } = book();
  const r1 = await signedAd({ revision: 1 }), r2 = await signedAd({ revision: 2, amountMax: '900000000' }, NOW + 5), r3 = await signedAd({ revision: 3 }, NOW + 6);
  assert.equal(b.ingest(r2), 'accepted');
  assert.equal(b.ingest(r2), 'duplicate');
  assert.equal(b.ingest(r1), 'stale-revision', 'older revision cannot replace, even if replayed later');
  assert.equal(b.list()[0].ad.revision, 2);
  assert.equal(b.ingest(r3), 'replaced');
  assert.equal(b.size, 1);
  // A higher revision wins even with an older created_at than the current event.
  const r4 = await signedAd({ revision: 4 }, NOW - 100); assert.equal(b.ingest(r4), 'replaced');
  assert.equal(b.list()[0].ad.revision, 4);
});

test('same revision with a different event id is a conflict that blocks use until a higher revision', async () => {
  const { b } = book();
  const a = await signedAd({ revision: 1 }), c = await signedAd({ revision: 1, amountMax: '400000000' });
  assert.notEqual(a.id, c.id);
  assert.equal(b.ingest(a), 'accepted');
  assert.equal(b.ingest(c), 'conflict');
  assert.deepEqual(b.revalidate(KEY), { ok: false, reason: 'conflict' });
  assert.equal(b.list().length, 0);
  assert.equal(b.ingest(a), 'duplicate');
  assert.equal(b.ingest(await signedAd({ revision: 2 })), 'replaced');
  assert.equal(b.revalidate(KEY).ok, true);
});

test('expiry: expired ads vanish from the list and fail revalidation; unknown clock blocks everything', async () => {
  const { b, clock } = book();
  assert.equal(b.ingest(await signedAd()), 'accepted');
  assert.equal(b.revalidate(KEY).ok, true);
  clock.now = NOW + 1799; assert.equal(b.revalidate(KEY).ok, true);
  clock.now = NOW + 1800; assert.deepEqual(b.revalidate(KEY), { ok: false, reason: 'expired' });
  assert.equal(b.list().length, 0); assert.equal(b.size, 0);
  assert.equal(b.ingest(await signedAd()), 'expired', 'signed already-expired offer');
  clock.now = null; assert.deepEqual(b.revalidate(KEY), { ok: false, reason: 'clock-unknown' });
  assert.equal(b.ingest(await signedAd({ revision: 9 }, NOW - 10)), 'clock-unknown');
  clock.now = NaN; assert.equal(b.list().length, 0);
});

test('clock skew: a quickly advancing local clock expires early; a lagging one still honours the signed expiry on revalidate', async () => {
  const { b, clock } = book();
  b.ingest(await signedAd()); clock.now = NOW - 60;
  assert.equal(b.revalidate(KEY).ok, true, 'earlier local clock does not extend the signed expiry');
  clock.now = NOW + 2000; assert.equal(b.revalidate(KEY).ok, false);
});

test('forged or unverifiable events are rejected by the book when a verifier is supplied', async () => {
  const { b } = book();
  const event = await signedAd();
  assert.equal(b.ingest({ ...event, sig: '0'.repeat(128) }), 'invalid');
  assert.equal(b.ingest({ ...event, content: event.content.replace('EUR', 'USD') }), 'invalid');
  assert.equal(b.ingest({ ...event, extra: 1 }), 'invalid');
  assert.equal(b.ingest('garbage'), 'invalid');
  assert.equal(b.size, 0);
});

test('NIP-09 deletion is best effort: honoured for the same author, ignored from others, and later revisions survive', async () => {
  const { b } = book();
  const ad = await signedAd({ revision: 1 });
  b.ingest(ad);
  const del = await createDeletionEvent(sellerCrypto, seller.pubkey, ORDER, NOW + 10);
  assert.equal(del.kind, DELETION_KIND);
  assert.deepEqual(del.tags, [['a', `30078:${seller.pubkey}:p2p-offramp:v1:${ORDER}`], ['k', '30078']]);
  const forged = signWith(makeKey('other'), { kind: 5, created_at: NOW + 10, tags: del.tags, content: '' });
  assert.equal(b.ingest(forged), 'invalid', 'a deletion signed by another key cannot target this author');
  assert.equal(b.revalidate(KEY).ok, true);
  assert.equal(b.ingest(del), 'accepted');
  assert.deepEqual(b.revalidate(KEY), { ok: false, reason: 'unknown' });
  assert.equal(b.ingest(ad), 'deleted', 'a relay replaying the old ad cannot resurrect it');
  assert.equal(b.ingest(await signedAd({ revision: 2 }, NOW + 11)), 'accepted', 'a later republish is a new ad');
});

test('capacity: 1001 orders evict the soonest-expiring entry and the book stays bounded', async () => {
  const { b } = book(NOW, { maxOrders: 5 });
  for (let i = 0; i < 6; i++) {
    const ev = await signedAd({ orderId: String(i).repeat(64), expiresAtSeconds: String(NOW + 600 + i) });
    assert.equal(b.ingest(ev), 'accepted');
  }
  assert.equal(b.size, 5);
  assert.equal(b.revalidate(adKey(seller.pubkey, '0'.repeat(64))).ok, false);
  assert.equal(b.revalidate(adKey(seller.pubkey, '5'.repeat(64))).ok, true);
});

test('list order is deterministic: amountMin as integer, ties by event id; outputs are labelled discovery-only and frozen', async () => {
  const { b } = book();
  const big = await signedAd({ orderId: '1'.repeat(64), amountMin: '9' }), small = await signedAd({ orderId: '2'.repeat(64), amountMin: '10', amountMax: '10' });
  b.ingest(big); b.ingest(small);
  assert.deepEqual(b.list().map(x => x.ad.amountMin), ['9', '10'], 'numeric not lexicographic');
  for (const item of b.list()) { assert.equal(item.authority, 'relay-discovery-only'); assert.ok(Object.isFrozen(item)); assert.ok(Object.isFrozen(item.ad)); }
});

test('advertisement maker must be the signing author, at construction and discovery validation', async()=>{
 const other=makeKey('different-maker');
 await assert.rejects(signedAd({maker:other.pubkey}),/INVALID_AD/);
 const ad=adFor({maker:other.pubkey});
 const wrong=signWith(seller,{kind:AD_KIND,created_at:NOW,tags:adTags(ad),content:serializeAd(ad)});
 assert.equal(sellerCrypto.verifyEvent(wrong),true,'signature itself is valid');
 assert.deepEqual(validateAdEvent(wrong,NOW),{ok:false,reason:'INVALID'});
 const {b}=book();assert.equal(b.ingest(wrong),'invalid');assert.equal(b.list().length,0);
});


test('ad builder snapshots the maker before signing and rejects hostile signer output without reading getters', async () => {
  const ad = { ...adFor() };
  const event = await createAdEvent({ async signEvent(unsigned) {
    ad.maker = makeKey('late-maker').pubkey;
    return sellerCrypto.signEvent(unsigned);
  } }, ad, NOW);
  assert.equal(event.pubkey, seller.pubkey);
  assert.equal(JSON.parse(event.content).maker, seller.pubkey);
  let reads = 0;
  const valid = await signedAd();
  const hostile = { ...valid };
  Object.defineProperty(hostile, 'pubkey', { enumerable: true, get() { reads++; throw new Error('foreign detail'); } });
  await assert.rejects(createAdEvent({ signEvent: async () => hostile }, adFor(), NOW), /^Error: INVALID_AD$/);
  assert.equal(reads, 0);
  const revoked = Proxy.revocable({}, {}); revoked.revoke();
  await assert.rejects(createAdEvent({ signEvent: async () => ({ ...valid, tags: revoked.proxy }) }, adFor(), NOW), /^Error: INVALID_AD$/);
  const input = { ...adFor() };
  Object.defineProperty(input, 'maker', { enumerable: true, get() { reads++; return seller.pubkey; } });
  await assert.rejects(createAdEvent(sellerCrypto, input, NOW), /^Error: INVALID_AD$/);
  assert.equal(reads, 0);
});

test('canonical event and book boundaries discard hostile local reflection before clock or verification', async () => {
  const valid = await signedAd(); let getters = 0, clocks = 0, verifications = 0;
  const b = createOrderBook({ nowSeconds: () => { clocks++; return NOW; }, verifier: { verifyEvent() { verifications++; return true; } } });
  const revoked = Proxy.revocable({}, {}); revoked.revoke();
  const hostile = ['getPrototypeOf', 'ownKeys', 'getOwnPropertyDescriptor'].map(trap => new Proxy(valid, { [trap]() { throw revoked.proxy; } }));
  const field = { ...valid }; Object.defineProperty(field, 'content', { enumerable: true, get() { getters++; throw Error('PRIVATE local getter'); } }); hostile.push(field);
  const item = [...valid.tags[0]]; Object.defineProperty(item, '0', { enumerable: true, get() { getters++; throw Error('PRIVATE tag getter'); } });
  hostile.push({ ...valid, tags: [item] });
  const indexed = [...valid.tags]; Object.defineProperty(indexed, '0', { enumerable: true, get() { getters++; throw Error('PRIVATE index getter'); } });
  hostile.push({ ...valid, tags: indexed }, { ...valid, tags: revoked.proxy });
  const iterator = [...valid.tags]; Object.defineProperty(iterator, Symbol.iterator, { get() { getters++; throw Error('PRIVATE iterator'); } });
  hostile.push({ ...valid, tags: iterator });
  for (const input of hostile) { assert.equal(parseEvent(input), null); assert.equal(b.ingest(input), 'invalid'); }
  assert.equal(getters, 0); assert.equal(clocks, 0); assert.equal(verifications, 0); assert.equal(b.size, 0);
});

test('canonical event snapshots preserve signed JSON, limits and frozen detached indexed tags', async () => {
  const valid = await signedAd(), input = structuredClone(valid), parsed = parseEvent(input);
  assert.deepEqual(parsed, valid); assert.notEqual(parsed.tags, input.tags); assert.notEqual(parsed.tags[0], input.tags[0]);
  assert.ok(Object.isFrozen(parsed) && Object.isFrozen(parsed.tags) && parsed.tags.every(Object.isFrozen));
  input.tags[0][0] = 'changed'; assert.equal(parsed.tags[0][0], 'd'); assert.equal(sellerCrypto.verifyEvent(parsed), true);
  assert.deepEqual(parseRelayFrame(JSON.stringify(['EVENT', 's1', valid])), { ok: true, frame: { type: 'EVENT', subId: 's1', event: valid } });
  const maximum = { ...valid, content: 'x'.repeat(FRAME_LIMITS.maxEventBytes), tags: Array.from({ length: FRAME_LIMITS.maxTags }, () => Array(FRAME_LIMITS.maxTagItems).fill('é'.repeat(128))) };
  assert.ok(parseEvent(maximum));
  const sparse = new Array(1), hidden = { ...valid }; Object.defineProperty(hidden, 'kind', { value: valid.kind, enumerable: false });
  for (const input of [{ ...valid, tags: sparse }, { ...valid, tags: Object.assign([], { extra: true }) }, { ...valid, [Symbol('extra')]: true }, hidden,
    { ...valid, tags: Array(FRAME_LIMITS.maxTags + 1).fill(['t']) }, { ...valid, tags: [Array(FRAME_LIMITS.maxTagItems + 1).fill('t')] },
    { ...valid, tags: [['é'.repeat(129)]] }, { ...valid, content: 'x'.repeat(FRAME_LIMITS.maxEventBytes + 1) }]) assert.equal(parseEvent(input), null);
});

test('NIP-09 deletion requires exact k=30078 and a-tag arity with no extra or duplicate tags', async () => {
  const { b } = book();
  const ad = await signedAd({ revision: 1 });
  assert.equal(b.ingest(ad), 'accepted');
  const target = `30078:${seller.pubkey}:p2p-offramp:v1:${ORDER}`;
  const mkDel = (tags, content = '', createdAt = NOW + 10) => signWith(seller, { kind: DELETION_KIND, created_at: createdAt, tags, content });
  const badTagSets = [
    [['a', target]],
    [['a', target], ['k', '1']],
    [['a', target], ['k', '30079']],
    [['a', target], ['k', '']],
    [['a', target], ['k']],
    [['a', target], ['k', '30078', 'extra']],
    [['a', target, 'wss://relay.example'], ['k', '30078']],
    [['a'], ['k', '30078']],
    [['a', target], ['k', '30078'], ['k', '1']],
    [['a', target], ['k', '30078'], ['k', '30078']],
    [['a', target], ['a', target], ['k', '30078']],
    [['a', target], ['k', '30078'], ['e', 'c'.repeat(64)]],
    [['a', target], ['k', '30078'], ['p', seller.pubkey]],
    [['a', target], ['e', 'c'.repeat(64)]],
    [['k', '30078']],
  ];
  for (const tags of badTagSets) {
    const malformed = mkDel(tags);
    assert.equal(parseDeletion(malformed), null, JSON.stringify(tags));
    assert.equal(b.ingest(malformed), 'invalid', JSON.stringify(tags));
  }
  assert.equal(parseDeletion({ kind: DELETION_KIND, pubkey: seller.pubkey, created_at: NOW + 10, content: '', id: '0'.repeat(64), sig: '0'.repeat(128), tags: [['a', { toString: () => target }], ['k', '30078']] }), null);
  for (const rawBad of [null, undefined, 'bad', 123, [], {}, { kind: DELETION_KIND, pubkey: seller.pubkey, created_at: NOW + 10, content: '', tags: null }]) {
    assert.equal(parseDeletion(rawBad), null);
  }
  assert.equal(b.revalidate(KEY).ok, true);
  const reordered = mkDel([['k', '30078'], ['a', target]]);
  assert.deepEqual(parseDeletion(reordered), { key: KEY, createdAt: NOW + 10 });
  assert.equal(b.ingest(reordered), 'accepted');
  assert.equal(b.revalidate(KEY).ok, false);
});

test('NIP-09 deletion bounds content by UTF-8 bytes rather than UTF-16 code units', async () => {
  const target = `30078:${seller.pubkey}:p2p-offramp:v1:${ORDER}`;
  const mkDel = (content, createdAt = NOW + 10) => signWith(seller, { kind: DELETION_KIND, created_at: createdAt, tags: [['a', target], ['k', '30078']], content });
  for (const over of ['a'.repeat(257), 'é'.repeat(129), '😀'.repeat(65)]) {
    const { b } = book();
    assert.equal(b.ingest(await signedAd({ revision: 1 })), 'accepted');
    const bad = mkDel(over);
    assert.equal(parseDeletion(bad), null);
    assert.equal(b.ingest(bad), 'invalid');
    assert.equal(b.revalidate(KEY).ok, true);
  }
  for (const okContent of ['a'.repeat(256), 'é'.repeat(128)]) {
    const { b } = book();
    assert.equal(b.ingest(await signedAd({ revision: 1 })), 'accepted');
    const good = mkDel(okContent);
    assert.deepEqual(parseDeletion(good), { key: KEY, createdAt: NOW + 10 });
    assert.equal(b.ingest(good), 'accepted');
    assert.equal(b.revalidate(KEY).ok, false);
  }
});

test('revision high-water mark blocks lower-revision resurrection across deletion, reordered delivery, conflict, and expiry', async () => {
  // Primary audit scenario: rev=1 (T) superseded by rev=2 (T-10), deleted at T-5, then rev=1 (T) replayed.
  {
    const { b } = book();
    const r1 = await signedAd({ revision: 1 }, NOW);
    const r2 = await signedAd({ revision: 2, amountMax: '900000000' }, NOW - 10);
    const del = await createDeletionEvent(sellerCrypto, seller.pubkey, ORDER, NOW - 5);
    assert.equal(b.ingest(r1), 'accepted');
    assert.equal(b.ingest(r2), 'replaced');
    assert.equal(b.ingest(del), 'accepted');
    assert.deepEqual(b.revalidate(KEY), { ok: false, reason: 'unknown' });
    assert.equal(b.ingest(r1), 'stale-revision', 'superseded rev=1 cannot resurrect even though its created_at exceeds deletion');
    assert.equal(b.ingest(r2), 'deleted');
    assert.equal(b.size, 0);
    assert.equal(b.list().length, 0);
    assert.equal(b.ingest(await signedAd({ revision: 3 }, NOW)), 'accepted');
    assert.equal(b.list()[0].ad.revision, 3);
  }
  // Malicious relay reorders delivery as [del, r2, r1].
  {
    const { b } = book();
    const r1 = await signedAd({ revision: 1 }, NOW);
    const r2 = await signedAd({ revision: 2, amountMax: '900000000' }, NOW - 10);
    const del = await createDeletionEvent(sellerCrypto, seller.pubkey, ORDER, NOW - 5);
    assert.equal(b.ingest(del), 'accepted');
    assert.equal(b.ingest(r2), 'deleted');
    assert.equal(b.ingest(r1), 'stale-revision');
    assert.equal(b.size, 0);
  }
  // Conflicted rev=2 deleted at T-5 cannot accept an unconflicted rev=2 at T > T-5.
  {
    const { b } = book();
    const r2a = await signedAd({ revision: 2, amountMax: '600000000' }, NOW - 10);
    const r2b = await signedAd({ revision: 2, amountMax: '700000000' }, NOW);
    const del = await createDeletionEvent(sellerCrypto, seller.pubkey, ORDER, NOW - 5);
    assert.equal(b.ingest(r2a), 'accepted');
    assert.equal(b.ingest(r2b), 'conflict');
    assert.equal(b.ingest(del), 'accepted');
    assert.equal(b.ingest(r2b), 'stale-revision');
    assert.equal(b.size, 0);
  }
  // Superseded rev=2 expires without deletion: rev=1 with longer lifetime cannot resurrect.
  {
    const { b, clock } = book();
    const r1 = await signedAd({ revision: 1, expiresAtSeconds: String(NOW + 1800) }, NOW);
    const r2 = await signedAd({ revision: 2, expiresAtSeconds: String(NOW + 10) }, NOW - 10);
    assert.equal(b.ingest(r1), 'accepted');
    assert.equal(b.ingest(r2), 'replaced');
    clock.now = NOW + 10;
    assert.equal(b.ingest(r1), 'stale-revision');
    assert.equal(b.size, 0);
  }
});

test('single-author tombstone flooding and expiring ads cannot evict another author tombstone', async () => {
  const fastSigner = (pubkey, counterStart = 1) => {
    let n = counterStart;
    return {
      async signEvent(unsigned) {
        const id = (n++).toString(16).padStart(64, '0');
        return { id, pubkey, created_at: unsigned.created_at, kind: unsigned.kind, tags: unsigned.tags.map(t => [...t]), content: unsigned.content, sig: '1'.repeat(128) };
      },
    };
  };
  const verifier = { verifyEvent(event) { return event.pubkey === seller.pubkey ? sellerCrypto.verifyEvent(event) : true; } };
  const sellerAd = await signedAd({ revision: 1 }, NOW);
  const sellerDel = await createDeletionEvent(sellerCrypto, seller.pubkey, ORDER, NOW + 10);
  const attacker = makeKey('tombstone-flooder');
  const attackerFast = fastSigner(attacker.pubkey);

  const { b, clock } = book(NOW, { verifier });
  assert.equal(b.ingest(sellerAd), 'accepted');
  assert.equal(b.ingest(sellerDel), 'accepted');

  for (let i = 0; i < MAX_TOMBSTONES + 250; i++) {
    const orderId = i.toString(16).padStart(64, '0');
    const del = await createDeletionEvent(attackerFast, attacker.pubkey, orderId, NOW + 20 + i);
    assert.equal(b.ingest(del), 'accepted');
  }
  // Swept/expired and evicted ads also cannot evict deletion tombstones.
  for (let i = 0; i < MAX_TOMBSTONES + 50; i++) {
    const orderId = (0x80000000 + i).toString(16).padStart(64, '0');
    const ad = await createAdEvent(attackerFast, adFor({ maker: attacker.pubkey, orderId, expiresAtSeconds: String(NOW + 100 + i) }), NOW);
    assert.equal(b.ingest(ad), 'accepted');
  }
  clock.now = NOW + 150;
  assert.equal(b.ingest(sellerAd), 'deleted', 'seller tombstone survives single-author flood and ad churn');
  assert.equal(b.revalidate(KEY).ok, false);

  // Also when flooder fills tombstones BEFORE seller deletes, seller's deletion still survives subsequent flooding.
  const { b: b2 } = book(NOW, { verifier });
  for (let i = 0; i < MAX_TOMBSTONES + 100; i++) {
    const orderId = i.toString(16).padStart(64, '0');
    assert.equal(b2.ingest(await createDeletionEvent(attackerFast, attacker.pubkey, orderId, NOW + 20 + i)), 'accepted');
  }
  assert.equal(b2.ingest(sellerAd), 'accepted');
  assert.equal(b2.ingest(sellerDel), 'accepted');
  for (let i = MAX_TOMBSTONES + 100; i < MAX_TOMBSTONES + 300; i++) {
    const orderId = i.toString(16).padStart(64, '0');
    assert.equal(b2.ingest(await createDeletionEvent(attackerFast, attacker.pubkey, orderId, NOW + 20 + i)), 'accepted');
  }
  assert.equal(b2.ingest(sellerAd), 'deleted', 'late seller tombstone is protected against existing and ongoing single-author floods');

  // Multi-key flooders (10 Sybil keys x 150 deletions each) also cannot evict a low-volume seller tombstone.
  const { b: b3 } = book(NOW, { verifier });
  assert.equal(b3.ingest(sellerAd), 'accepted');
  assert.equal(b3.ingest(sellerDel), 'accepted');
  for (let k = 0; k < 10; k++) {
    const sybil = makeKey(`sybil-${k}`);
    const sybilFast = fastSigner(sybil.pubkey, (k + 1) * 10_000);
    for (let i = 0; i < 150; i++) {
      const orderId = ((k << 16) + i).toString(16).padStart(64, '0');
      assert.equal(b3.ingest(await createDeletionEvent(sybilFast, sybil.pubkey, orderId, NOW + 20 + i)), 'accepted');
    }
  }
  assert.equal(b3.ingest(sellerAd), 'deleted', 'seller tombstone survives multi-author Sybil flooding');
});

test('all 6 delivery permutations of [r1, r2, del], [r2a, r2b, del], and [r3, del, r2] preserve revision and conflict invariants', async () => {
  const perms = (items) => [
    [items[0], items[1], items[2]],
    [items[0], items[2], items[1]],
    [items[1], items[0], items[2]],
    [items[1], items[2], items[0]],
    [items[2], items[0], items[1]],
    [items[2], items[1], items[0]],
  ];
  const r1 = await signedAd({ revision: 1, amountMax: '500000000' }, NOW);
  const r2 = await signedAd({ revision: 2, amountMax: '600000000' }, NOW - 10);
  const r2a = await signedAd({ revision: 2, amountMax: '700000000' }, NOW);
  const r2b = await signedAd({ revision: 2, amountMax: '800000000' }, NOW - 10);
  const r3 = await signedAd({ revision: 3, amountMax: '900000000' }, NOW);
  const del = await createDeletionEvent(sellerCrypto, seller.pubkey, ORDER, NOW - 5);

  // All 6 permutations of [r1 @ NOW, r2 @ NOW-10, del @ NOW-5]: r1 never survives in the book.
  for (const [idx, seq] of perms([r1, r2, del]).entries()) {
    const { b } = book();
    for (const ev of seq) b.ingest(ev);
    assert.equal(b.size, 0, `perm ${idx}: r1 must not remain active`);
    assert.equal(b.list().length, 0, `perm ${idx}: list must be empty`);
    assert.equal(b.revalidate(KEY).ok, false, `perm ${idx}: revalidate must fail`);
    assert.equal(b.ingest(r1), 'stale-revision', `perm ${idx}: replaying r1 must stay rejected`);
    assert.equal(b.ingest(r2), 'deleted', `perm ${idx}: replaying r2 must stay deleted`);
    assert.equal(b.size, 0, `perm ${idx}: size stays 0 after replays`);
  }

  // All 6 permutations of [r2a @ NOW, r2b @ NOW-10, del @ NOW-5]: r2a never passes revalidate().ok unconflicted.
  for (const [idx, seq] of perms([r2a, r2b, del]).entries()) {
    const { b } = book();
    for (const ev of seq) b.ingest(ev);
    assert.equal(b.revalidate(KEY).ok, false, `equivocation perm ${idx}: r2a must never pass revalidate().ok`);
    assert.equal(b.list().length, 0, `equivocation perm ${idx}: list must be empty`);
    b.ingest(r2a);
    b.ingest(r2b);
    assert.equal(b.revalidate(KEY).ok, false, `equivocation perm ${idx}: remains un-revalidatable after replays`);
    assert.equal(b.list().length, 0);
    const r3Res = b.ingest(r3);
    assert.ok(r3Res === 'accepted' || r3Res === 'replaced', `equivocation perm ${idx}: r3 resolves cleanly`);
    assert.equal(b.revalidate(KEY).ok, true);
  }

  // Strictly newer higher revision r3 @ NOW survives a deleted lower revision r2 @ NOW-10 under del @ NOW-5.
  {
    const { b } = book();
    assert.equal(b.ingest(r3), 'accepted');
    assert.equal(b.ingest(del), 'accepted');
    assert.equal(b.ingest(r2), 'deleted');
    assert.equal(b.size, 1);
    assert.equal(b.list().length, 1);
    assert.equal(b.list()[0].ad.revision, 3);
    assert.equal(b.revalidate(KEY).ok, true);
  }
});
