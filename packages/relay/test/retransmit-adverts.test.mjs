import test from 'node:test';
import assert from 'node:assert/strict';
import { AD_KIND, adTags, createDeletionEvent, serializeAd } from '../src/ad.ts';
import { encodeEvent } from '../src/nip01.ts';
import { createRetransmitStore, RETRANSMIT_LIMITS } from '../src/retransmit.ts';
import { adFor, makeCrypto, makeKey, NOW, ORDER, seller, sellerCrypto, signedAd, signWith } from './support/harness.mjs';

// Explicit re-send of the identical signed advert or deletion after an unknown delivery.
const MS = NOW * 1000, RELAYS = ['relay-a'];
const ok = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const err = (result, code, label) => { assert.equal(result.ok, false, label); assert.equal(result.error, code, label); };
const makeStore = (extra = {}) => ok(createRetransmitStore({ verifier: sellerCrypto, minRetryIntervalMs: 1000, defaultTtlMs: RETRANSMIT_LIMITS.maxTtlMs, ...extra }));
const register = (store, category, event, atMs = MS, extra = {}) => store.register({ event, category, relayIds: RELAYS, registeredAtMs: atMs, ...extra });
/** One explicit retry; `sent` collects the exact frames that left the store. */
const retry = (store, event, nowMs, sent, status = 'unknown') => store.triggerRetry(event.id, { manualTrigger: true, nowMs, expectedEventId: event.id,
  async publish(e, targets) { sent.push(encodeEvent(e)); return targets.map(relayId => ({ eventId: e.id, relayId, status })); } });
const deletion = (createdAt = NOW + 10, orderId = ORDER) => createDeletionEvent(sellerCrypto, seller.pubkey, orderId, createdAt);

test('an advert and a deletion with unknown delivery are sent again byte for byte, only when asked and only up to the cap', async () => {
  for (const [category, event] of [['advert', await signedAd()], ['deletion', await deletion()]]) {
    const store = makeStore({ maxRetriesPerEvent: 2 }), sent = []; ok(register(store, category, event));
    err(await store.triggerRetry(event.id, { nowMs: MS + 1000, async publish() { assert.fail('not asked for'); } }), 'MANUAL_TRIGGER_REQUIRED');
    ok(await retry(store, event, MS + 1000, sent)); ok(await retry(store, event, MS + 2000, sent));
    err(await retry(store, event, MS + 3000, sent), 'RETRY_CAP_REACHED', category);
    assert.deepEqual(sent, [encodeEvent(event), encodeEvent(event)]);
  }
});

test('an advert is never sent again at or after its own expiry, even while the store entry could live longer', async () => {
  const ad = await signedAd({ expiresAtSeconds: String(NOW + 60) }), store = makeStore(), sent = [];
  assert.equal(ok(register(store, 'advert', ad)).entry.expiresAtMs, MS + 60_000);
  ok(await retry(store, ad, MS + 59_999, sent)); assert.equal(sent.length, 1);
  assert.equal(ok(store.canRetry(ad.id, MS + 60_000)).reason, 'expired');
  err(await retry(store, ad, MS + 60_000, sent), 'EXPIRED'); assert.equal(sent.length, 1);
  err(register(makeStore(), 'advert', ad, MS + 60_000), 'EXPIRED', 'an expired advert is not even registered');
  assert.equal(ok(register(makeStore(), 'advert', ad, MS, { ttlMs: 5000 })).entry.expiresAtMs, MS + 5000, 'a shorter lifetime still wins');
});

test('after a deletion was registered the advert is never sent again, whatever the delivery of either was', async () => {
  for (const status of ['unknown', 'rejected', 'accepted']) {
    const ad = await signedAd(), del = await deletion(), store = makeStore(), sent = []; ok(register(store, 'advert', ad));
    ok(register(store, 'deletion', del, MS + 10_000, { initialOutcomes: [{ eventId: del.id, relayId: 'relay-a', status }] }));
    const eligibility = ok(store.canRetry(ad.id, MS + 20_000));
    assert.deepEqual([eligibility.eligible, eligibility.reason, eligibility.nextRetryAtMs, eligibility.eligibleRelayIds.length], [false, 'withdrawn', null, 0]);
    err(await retry(store, ad, MS + 20_000, sent), 'WITHDRAWN', status); assert.deepEqual(sent, []);
    // The deletion itself can still be sent again unless a relay took it.
    if (status !== 'accepted') { ok(await retry(store, del, MS + 20_000, sent)); assert.deepEqual(sent, [encodeEvent(del)]); }
    // Forgetting both entries does not make the advert sendable again.
    ok(store.remove(del.id)); ok(store.remove(ad.id));
    err(register(store, 'advert', ad, MS + 21_000), 'WITHDRAWN', 'registered again');
  }
});

test('a deletion withdraws only that order up to its own time; a later republish and other orders are unaffected', async () => {
  const store = makeStore(), sent = [], other = await signedAd({ orderId: 'b'.repeat(64) });
  ok(register(store, 'advert', other)); ok(register(store, 'deletion', await deletion(NOW + 10), MS + 10_000));
  err(register(store, 'advert', await signedAd({ revision: 2 }, NOW + 10), MS + 11_000), 'WITHDRAWN', 'same second');
  const again = await signedAd({ revision: 3 }, NOW + 11); ok(register(store, 'advert', again, MS + 11_000));
  ok(await retry(store, again, MS + 12_000, sent)); ok(await retry(store, other, MS + 12_000, sent)); assert.equal(sent.length, 2);
  // An older deletion that arrives late never lowers the bound.
  ok(register(store, 'deletion', await deletion(NOW + 5), MS + 13_000));
  err(register(store, 'advert', await signedAd({ revision: 4 }, NOW + 9), MS + 13_000), 'WITHDRAWN');
});

test('a forged or foreign deletion withdraws nothing', async () => {
  const stranger = makeKey('stranger'), store = makeStore(), ad = await signedAd(), sent = []; ok(register(store, 'advert', ad));
  const del = await deletion();
  err(register(store, 'deletion', { ...del, sig: '0'.repeat(128) }, MS + 10_000), 'INTEGRITY_FAILURE');
  err(register(store, 'deletion', signWith(stranger, { ...del }), MS + 10_000), 'INVALID_EVENT');
  ok(register(store, 'deletion', await createDeletionEvent(makeCrypto(stranger), stranger.pubkey, ORDER, NOW + 10), MS + 10_000));
  ok(await retry(store, ad, MS + 11_000, sent)); assert.equal(sent.length, 1);
});

test('a full store still withdraws the advert although it cannot keep the deletion', async () => {
  const store = makeStore({ maxEntries: 1 }), ad = await signedAd(), sent = []; ok(register(store, 'advert', ad));
  err(register(store, 'deletion', await deletion(), MS + 10_000), 'LIMIT_EXCEEDED');
  err(await retry(store, ad, MS + 11_000, sent), 'WITHDRAWN'); assert.deepEqual(sent, []);
});

test('a deletion registered while an advert retry is in flight stops every later retry', async () => {
  const store = makeStore(), ad = await signedAd(); ok(register(store, 'advert', ad)); let answer;
  const running = store.triggerRetry(ad.id, { manualTrigger: true, nowMs: MS + 1000, publish: () => new Promise(resolve => { answer = resolve; }) });
  ok(register(store, 'deletion', await deletion(), MS + 10_000)); answer([]);
  assert.equal(ok(await running).outcomes[0].status, 'unknown');
  err(await retry(store, ad, MS + 20_000, []), 'WITHDRAWN');
});

test('the withdrawal record outlives every advert it covers, then is released', async () => {
  const store = makeStore(), del = await deletion(NOW), ad = await signedAd({ expiresAtSeconds: String(NOW + 3600) });
  ok(register(store, 'deletion', del, MS, { ttlMs: 1 }));
  ok(store.pruneExpired(MS + 3_599_999)); assert.equal(store.size, 0);
  err(register(store, 'advert', ad, MS + 3_599_999), 'WITHDRAWN');
  err(register(store, 'advert', ad, MS + 3_600_000), 'EXPIRED', 'from here its own expiry refuses it');
});

test('an advert whose tags do not match its content is refused', () => {
  const ad = adFor(), sign = tags => signWith(seller, { kind: AD_KIND, created_at: NOW, tags, content: serializeAd(ad) });
  const [d, t, x] = adTags(ad); ok(register(makeStore(), 'advert', sign([d, t, x])));
  for (const tags of [[d, t, ['expiration', String(NOW + 9999)]], [['d', 'p2p-offramp:v1:' + 'c'.repeat(64)], t, x], [d, ['t', 'other'], x]]) err(register(makeStore(), 'advert', sign(tags)), 'INVALID_EVENT');
});

test('the record of deleted orders is bounded; a deletion beyond it is refused but still withdraws the stored advert', async () => {
  const store = ok(createRetransmitStore({ verifier: { verifyEvent: () => true }, maxEntries: 2, defaultTtlMs: 1 })), id = n => n.toString(16).padStart(64, '0');
  const fakeDeletion = n => ({ id: id(n), pubkey: seller.pubkey, created_at: NOW, kind: 5, tags: [['a', `30078:${seller.pubkey}:p2p-offramp:v1:${id(n)}`], ['k', '30078']], content: '', sig: 'c'.repeat(128) });
  for (let n = 1; n <= RETRANSMIT_LIMITS.maxWithdrawnOrders; n++) ok(register(store, 'deletion', fakeDeletion(n), MS + n));
  const ad = await signedAd({ orderId: id(9999) }); ok(register(store, 'advert', ad, MS + 1000, { ttlMs: 60_000 }));
  err(register(store, 'deletion', fakeDeletion(9999), MS + 1001), 'LIMIT_EXCEEDED');
  assert.equal(ok(store.canRetry(ad.id, MS + 10_000)).reason, 'withdrawn');
  ok(register(store, 'deletion', fakeDeletion(9999), MS + 3_600_000)); // the earlier records are released by time
});

test('an older revision is never sent again once a newer advert of the same order was registered', async () => {
  const store = makeStore(), sent = [], old = await signedAd(), next = await signedAd({ revision: 2, amountMin: '2' }, NOW + 5), other = await signedAd({ orderId: 'b'.repeat(64) });
  ok(register(store, 'advert', old)); ok(register(store, 'advert', other)); ok(register(store, 'advert', next, MS + 5000));
  const eligibility = ok(store.canRetry(old.id, MS + 10_000));
  assert.deepEqual([eligibility.eligible, eligibility.reason, eligibility.nextRetryAtMs, eligibility.eligibleRelayIds.length], [false, 'superseded', null, 0]);
  err(await retry(store, old, MS + 10_000, sent), 'SUPERSEDED'); assert.deepEqual(sent, []);
  ok(await retry(store, next, MS + 10_000, sent)); ok(await retry(store, other, MS + 10_000, sent)); assert.deepEqual(sent, [encodeEvent(next), encodeEvent(other)]);
  // Forgetting both entries does not make the older one sendable again; a deletion is the stronger reason.
  ok(store.remove(old.id)); ok(store.remove(next.id));
  err(register(store, 'advert', old, MS + 11_000), 'SUPERSEDED', 'registered again');
  ok(register(store, 'deletion', await deletion(NOW + 11), MS + 11_000)); err(register(store, 'advert', old, MS + 12_000), 'WITHDRAWN');
});

test('superseding goes by revision and creation time of the same author and order, and a refused advert supersedes nothing', async () => {
  const sameSecond = makeStore(), one = await signedAd(), two = await signedAd({ revision: 2 });
  ok(register(sameSecond, 'advert', one)); ok(register(sameSecond, 'advert', two)); err(await retry(sameSecond, one, MS + 1000, []), 'SUPERSEDED', 'same second, higher revision');
  const store = makeStore(), current = await signedAd({ revision: 5 }, NOW + 5); ok(register(store, 'advert', current, MS + 5000));
  err(register(store, 'advert', await signedAd({ revision: 4 }, NOW + 9), MS + 9000), 'SUPERSEDED', 'a lower revision signed later');
  err(register(store, 'advert', await signedAd({ revision: 6 }, NOW + 4), MS + 9000), 'SUPERSEDED', 'a higher revision signed earlier');
  const stranger = makeKey('stranger'), foreign = adFor({ maker: stranger.pubkey, revision: 9 });
  const strange = signWith(stranger, { kind: AD_KIND, created_at: NOW + 6, tags: adTags(foreign), content: serializeAd(foreign) });
  const shared = makeStore({ verifier: { verifyEvent: () => true } }); ok(register(shared, 'advert', current, MS + 5000)); ok(register(shared, 'advert', strange, MS + 6000));
  const sent = []; ok(await retry(shared, current, MS + 10_000, sent)); ok(await retry(store, current, MS + 10_000, sent)); assert.equal(sent.length, 2);
});

test('a newer advert supersedes the stored one even when the store cannot keep it or it already expired', async () => {
  const old = await signedAd({ expiresAtSeconds: String(NOW + 3000) });
  const full = makeStore({ maxEntries: 1 }); ok(register(full, 'advert', old));
  err(register(full, 'advert', await signedAd({ revision: 2 }, NOW + 5), MS + 5000), 'LIMIT_EXCEEDED'); err(await retry(full, old, MS + 10_000, []), 'SUPERSEDED');
  const late = makeStore(); ok(register(late, 'advert', old));
  err(register(late, 'advert', await signedAd({ revision: 2, expiresAtSeconds: String(NOW + 60) }, NOW + 5), MS + 60_000), 'EXPIRED'); err(await retry(late, old, MS + 61_000, []), 'SUPERSEDED');
});

test('the record of advertised orders is bounded and released by time', async () => {
  const store = ok(createRetransmitStore({ verifier: { verifyEvent: () => true }, maxEntries: 2, defaultTtlMs: 1 })), id = n => n.toString(16).padStart(64, '0');
  for (let n = 1; n <= RETRANSMIT_LIMITS.maxAdvertisedOrders; n++) ok(register(store, 'advert', await signedAd({ orderId: id(n) }), MS + n));
  const extra = await signedAd({ orderId: id(9999) }); err(register(store, 'advert', extra, MS + 1000), 'LIMIT_EXCEEDED');
  const later = await signedAd({ orderId: id(9999), expiresAtSeconds: String(NOW + 7000) }, NOW + 3600); ok(register(store, 'advert', later, MS + 3_600_000));
});
