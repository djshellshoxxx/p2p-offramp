import test from 'node:test';
import assert from 'node:assert/strict';
import { world, until } from './support/localnet-resumption-fixture.mjs';
import { createLocalNobleNostrProvider, createRelayEventCrypto } from '../../../packages/nostr-crypto/index.ts';
import { AD_KIND, DELETION_KIND, adKey, createAdEvent, createDeletionEvent } from '../../../packages/relay/index.ts';

// Actual controllers, encrypted profiles, canonical relay subscriptions and native Nostr signatures.
// The existing fixture supplies only the in-memory relay/RPC; no browser or native-chain claim.
test('localnet discovery observes signed ad deletion, replay bounds and current ownership', { timeout: 30_000 }, async t => {
  const w = await world(t), provider = createLocalNobleNostrProvider();
  const owner = await provider.generate(), stranger = await provider.generate();
  const signer = await createRelayEventCrypto(provider, owner.secretKey);
  const otherSigner = await createRelayEventCrypto(provider, stranger.secretKey);
  const socket = w.hub.connect(), before = structuredClone(w.chain.counts);
  t.after(() => { socket.close(); signer.dispose(); otherSigner.dispose(); owner.secretKey.fill(0); stranger.secretKey.fill(0); });
  const publish = async event => {
    socket.send(JSON.stringify(['EVENT', event]));
    // The fixture dispatches complete frames in microtasks; canonical verification and ingestion are synchronous.
    await new Promise(resolve => setImmediate(resolve));
  };
  const advert = (orderId, revision, createdAt = w.chain.now, expiresAt = createdAt + 1800) => createAdEvent(signer, {
    app: 'p2p-offramp', v: 1, orderId, revision, networkId: w.config.network.id, assetId: 'native',
    amountMin: '1000', amountMax: '1000', currency: 'USD', railClass: 'bank-transfer',
    expiresAtSeconds: String(expiresAt), maker: owner.publicKey,
  }, createdAt);
  const has = (party, orderId) => party.snapshot.ads.some(ad => ad.key === adKey(owner.publicKey, orderId));

  await t.test('same-author deletion removes the listing and later signed replay cannot restore it', async () => {
    const orderId = 'a'.repeat(64), createdAt = w.chain.now;
    await publish(await advert(orderId, 1));
    await until(() => has(w.buyer, orderId) && has(w.seller, orderId), 'signed advertisement');
    // A valid signature from a different author cannot delete the owner's listing.
    await publish(await otherSigner.signEvent({ kind: DELETION_KIND, created_at: createdAt,
      tags: [['a', `${AD_KIND}:${owner.publicKey}:p2p-offramp:v1:${orderId}`], ['k', String(AD_KIND)]], content: '' }));
    assert.equal(has(w.buyer, orderId), true);
    await publish(await createDeletionEvent(signer, owner.publicKey, orderId, createdAt));
    assert.equal(has(w.buyer, orderId), false, 'buyer receives the signed cancellation');
    assert.equal(has(w.seller, orderId), false, 'other live observers receive it too');
    // Use a different event id and revision so delivery dedup cannot supply this assertion.
    await publish(await advert(orderId, 2, createdAt));
    assert.equal(has(w.buyer, orderId), false, 'deletion tombstone refuses a later-delivered old timestamp');
    w.chain.now++;
    await publish(await advert(orderId, 3));
    assert.equal(has(w.buyer, orderId), true, 'explicit newer signed republish remains discoverable');
    await publish(await createDeletionEvent(signer, owner.publicKey, orderId, createdAt - 1));
    assert.equal(has(w.buyer, orderId), true, 'older deletion cannot remove the newer advertisement');
  });

  await t.test('a deletion arriving before its advertisement still blocks late discovery', async () => {
    const orderId = 'b'.repeat(64), createdAt = w.chain.now;
    await publish(await createDeletionEvent(signer, owner.publicKey, orderId, createdAt));
    await publish(await advert(orderId, 1, createdAt));
    assert.equal(has(w.buyer, orderId), false, 'late history cannot resurrect a cancelled advertisement');
    assert.equal(has(w.seller, orderId), false);
    w.chain.now++;
    await publish(await advert(orderId, 2, w.chain.now, w.chain.now + 1));
    assert.equal(has(w.buyer, orderId), true);
    w.chain.now++;
    assert.equal(has(w.buyer, orderId), false, 'newer republish retains its signed expiry');
  });

  await t.test('locking a recipient retires its discovery ownership without wallet work', async () => {
    await w.buyer.command({ type: 'profile.lock' });
    const orderId = 'c'.repeat(64);
    await publish(await advert(orderId, 1));
    assert.equal(has(w.seller, orderId), true, 'the other live controller still receives discovery');
    await publish(await createDeletionEvent(signer, owner.publicKey, orderId, w.chain.now));
    assert.equal(has(w.seller, orderId), false);
    assert.equal(w.buyer.snapshot.phase, 'locked');
    assert.deepEqual(w.buyer.snapshot.ads, []);
    assert.deepEqual(w.chain.counts, before, 'relay discovery never connects, signs with, or sends through a wallet');
  });
});
