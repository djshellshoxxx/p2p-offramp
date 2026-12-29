import test from 'node:test';
import assert from 'node:assert/strict';
import { adKey, adTags, createDeletionEvent, createOrderBook, AD_KIND, MAX_RETAINED_ORDERS, serializeAd } from '../src/ad.ts';
import { adFor, makeKey, NOW, seller, sellerCrypto, signWith } from './support/harness.mjs';

const order = i => i.toString(16).padStart(64, '0');
const adBy = (key, i, expires = NOW + 1800, over = {}, createdAt = NOW) => {
  const ad = adFor({ orderId: order(i), maker: key.pubkey, expiresAtSeconds: String(expires), ...over });
  return signWith(key, { kind: AD_KIND, created_at: createdAt, tags: adTags(ad), content: serializeAd(ad) });
};
const CAPACITY = 6;
const book = (extra = {}) => { const clock = { now: NOW };
  return { clock, b: createOrderBook({ nowSeconds: () => clock.now, verifier: sellerCrypto, maxOrders: CAPACITY, reservedAuthor: seller.pubkey, reservedOrders: 2, ...extra }) }; };
/** Foreign adverts that all outlive the user's listing, so expiry-ordered eviction would pick the listing first. */
const floodBook = (b, count = 3 * CAPACITY, from = 1000) => { for (let i = 0; i < count; i++) {
  assert.equal(b.ingest(adBy(makeKey(`foreign-${i % 5}`), from + i, NOW + 3000 + i)), 'accepted'); assert.ok(b.size <= CAPACITY); } };
const own = i => adKey(seller.pubkey, order(i));

test('without a reserved author a later-expiring foreign flood still evicts the listing (unchanged default)', () => {
  const { b } = book({ reservedAuthor: undefined, reservedOrders: undefined });
  b.ingest(adBy(seller, 1)); floodBook(b);
  assert.deepEqual(b.revalidate(own(1)), { ok: false, reason: 'unknown' }); assert.equal(b.size, CAPACITY);
});

test('a later-expiring foreign flood cannot evict the reserved author, and the book bound is unchanged', () => {
  const { b } = book();
  b.ingest(adBy(seller, 1)); b.ingest(adBy(seller, 2)); floodBook(b);
  assert.equal(b.revalidate(own(1)).ok, true); assert.equal(b.revalidate(own(2)).ok, true);
  assert.equal(b.size, CAPACITY); assert.equal(b.list().length, CAPACITY);
});

test('a listing ingested into an already full book is protected too', () => {
  const { b } = book(); floodBook(b);
  assert.equal(b.ingest(adBy(seller, 1)), 'accepted'); floodBook(b, CAPACITY, 2000);
  assert.equal(b.revalidate(own(1)).ok, true); assert.equal(b.size, CAPACITY);
});

test('the reservation is bounded: listings beyond it stay evictable, so other makers are never locked out', () => {
  const { b } = book();
  for (let i = 1; i <= CAPACITY; i++) assert.equal(b.ingest(adBy(seller, i, NOW + 1800 + i)), 'accepted');
  floodBook(b);
  const kept = b.list().filter(ad => ad.author === seller.pubkey);
  assert.deepEqual(kept.map(ad => ad.key).sort(), [own(CAPACITY - 1), own(CAPACITY)], 'soonest-expiring own listings went first');
  assert.equal(b.list().length - kept.length, CAPACITY - 2);
});

test('the reserved author gains no extra capacity', () => {
  const { b } = book();
  for (let i = 1; i <= 4 * CAPACITY; i++) { assert.equal(b.ingest(adBy(seller, i, NOW + 1800 + i)), 'accepted'); assert.ok(b.size <= CAPACITY); }
});

test('expiry, deletion and conflict rules apply unchanged to the reserved author', () => {
  const { b, clock } = book();
  b.ingest(adBy(seller, 1, NOW + 60)); b.ingest(adBy(seller, 2)); b.ingest(adBy(seller, 3));
  assert.equal(b.ingest(signWith(seller, { kind: 5, created_at: NOW + 1, tags: [['a', `30078:${seller.pubkey}:p2p-offramp:v1:${order(2)}`], ['k', '30078']], content: '' })), 'accepted');
  assert.equal(b.revalidate(own(2)).ok, false); assert.equal(b.ingest(adBy(seller, 2)), 'deleted');
  assert.equal(b.ingest(adBy(seller, 3, NOW + 1700)), 'conflict'); assert.deepEqual(b.revalidate(own(3)), { ok: false, reason: 'conflict' });
  clock.now = NOW + 60; assert.deepEqual(b.revalidate(own(1)), { ok: false, reason: 'expired' });
  assert.deepEqual(b.list(), []);
});

test('an expired own listing frees its slot instead of holding the reservation', () => {
  const { b, clock } = book();
  b.ingest(adBy(seller, 1, NOW + 60)); b.ingest(adBy(seller, 2, NOW + 61)); floodBook(b);
  clock.now = NOW + 100; b.ingest(adBy(seller, 3, NOW + 1800, {}, NOW + 100)); floodBook(b, CAPACITY, 3000);
  assert.deepEqual(b.list().filter(ad => ad.author === seller.pubkey).map(ad => ad.key), [own(3)]); assert.equal(b.size, CAPACITY);
});

test('a listing stays withdrawable after a flood', async () => {
  const { b } = book(); b.ingest(adBy(seller, 1)); floodBook(b);
  assert.equal(b.ingest(await createDeletionEvent(sellerCrypto, seller.pubkey, order(1), NOW + 1)), 'accepted');
  assert.equal(b.revalidate(own(1)).ok, false); assert.equal(b.ingest(adBy(seller, 1)), 'deleted');
});

test('a forged claim to the reserved author is refused and never takes a reserved slot', () => {
  const { b } = book(), stranger = makeKey('stranger');
  assert.equal(b.ingest({ ...adBy(stranger, 1), pubkey: seller.pubkey }), 'invalid');
  assert.equal(b.ingest(adBy(stranger, 2, NOW + 1800, { maker: seller.pubkey })), 'invalid');
  assert.equal(b.size, 0);
});

test('invalid reservations are refused at construction, and later option changes have no effect', () => {
  for (const extra of [{ reservedAuthor: 'npub1x' }, { reservedAuthor: seller.pubkey.toUpperCase() }, { reservedAuthor: null }, { reservedOrders: 0 }, { reservedOrders: -1 }, { reservedOrders: 1.5 }, { reservedOrders: NaN },
    { reservedOrders: CAPACITY }, { reservedOrders: undefined }, { reservedAuthor: undefined }, { verifier: undefined }, { maxOrders: 1, reservedOrders: 1 }, { maxOrders: undefined, reservedOrders: MAX_RETAINED_ORDERS }]) {
    assert.throws(() => book(extra), /^RangeError: INVALID_ORDER_BOOK_RESERVATION$/, JSON.stringify(extra));
  }
  const options = { nowSeconds: () => NOW, verifier: sellerCrypto, maxOrders: CAPACITY, reservedAuthor: seller.pubkey, reservedOrders: 1 }, b = createOrderBook(options);
  options.reservedAuthor = makeKey('foreign-0').pubkey; options.reservedOrders = 5;
  b.ingest(adBy(seller, 1)); floodBook(b); assert.equal(b.revalidate(own(1)).ok, true);
});
