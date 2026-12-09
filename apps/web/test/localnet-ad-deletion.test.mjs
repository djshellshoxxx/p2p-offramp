import test from 'node:test';
import assert from 'node:assert/strict';
import { world, until, memoryStore, PASS } from './support/localnet-resumption-fixture.mjs';
import { LocalnetController } from '../src/localnet/controller.ts';
import { createLocalnetWalletBridge } from '../src/localnet/wallet-bridge.ts';
import { createLocalNobleNostrProvider, createRelayEventCrypto } from '../../../packages/nostr-crypto/index.ts';
import { AD_KIND, DELETION_KIND, adKey, createAdEvent, createDeletionEvent, matchesFilters, POOL_LIMITS } from '../../../packages/relay/index.ts';
import { decodeBase64url, decodeIdentityPayload } from '../../../packages/schemas/index.ts';
import { openEnvelope, disposeMaterial } from '../../../packages/storage/src/vault-crypto.ts';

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

function controllableRelay() {
  const sockets = new Set(), events = [], requests = [];
  const deliver = (socket, message) => queueMicrotask(() => { if (!socket.closed) socket.onmessage?.({ data: JSON.stringify(message) }); });
  return {
    events, requests, sockets,
    broadcast(frame) { for (const peer of sockets) deliver(peer, frame); },
    dropAll() { for (const peer of [...sockets]) peer.close(); },
    connect() {
      const socket = {
        closed: false, onopen: null, onmessage: null, onclose: null, onerror: null, subscriptions: new Map(),
        send(text) {
          const message = JSON.parse(text);
          if (message[0] === 'REQ') {
            requests.push(message);
            socket.subscriptions.set(message[1], message.slice(2));
            for (const event of events) if (matchesFilters(event, message.slice(2))) deliver(socket, ['EVENT', message[1], event]);
            deliver(socket, ['EOSE', message[1]]);
          } else if (message[0] === 'EVENT') {
            events.push(message[1]); deliver(socket, ['OK', message[1].id, true, '']);
            for (const peer of sockets) for (const [id, filters] of peer.subscriptions) if (matchesFilters(message[1], filters)) deliver(peer, ['EVENT', id, message[1]]);
          } else if (message[0] === 'CLOSE') socket.subscriptions.delete(message[1]);
        },
        close() { if (socket.closed) return; socket.closed = true; sockets.delete(socket); queueMicrotask(() => socket.onclose?.({})); },
      };
      sockets.add(socket); queueMicrotask(() => socket.onopen?.({})); return socket;
    },
  };
}

test('localnet discovery enforces tag/sig bounds, duplicate/burst safety, trade refusal, reconnect replay and profile isolation', { timeout: 90_000 }, async t => {
  const w = await world(t), provider = createLocalNobleNostrProvider();
  const owner = await provider.generate(), stranger = await provider.generate();
  const signer = await createRelayEventCrypto(provider, owner.secretKey);
  const otherSigner = await createRelayEventCrypto(provider, stranger.secretKey);
  const socket = w.hub.connect();
  t.after(() => { socket.close(); signer.dispose(); otherSigner.dispose(); owner.secretKey.fill(0); stranger.secretKey.fill(0); });
  const publish = async event => {
    socket.send(JSON.stringify(['EVENT', event]));
    await new Promise(resolve => setImmediate(resolve));
  };
  const advert = (orderId, revision, createdAt = w.chain.now, expiresAt = createdAt + 1800) => createAdEvent(signer, {
    app: 'p2p-offramp', v: 1, orderId, revision, networkId: w.config.network.id, assetId: 'native',
    amountMin: '1000', amountMax: '1000', currency: 'USD', railClass: 'bank-transfer',
    expiresAtSeconds: String(expiresAt), maker: owner.publicKey,
  }, createdAt);
  const has = (party, orderId, authorPubkey = owner.publicKey) => party.snapshot.ads.some(ad => ad.key === adKey(authorPubkey, orderId));

  await t.test('rejects malformed tags (e-only, multi-a, bad coordinate), oversized content and duplicate deletions; refuses ad.take after withdrawal', async () => {
    const orderId = 'd'.repeat(64), createdAt = w.chain.now;
    const ad = await advert(orderId, 1, createdAt);
    await publish(ad);
    await until(() => has(w.buyer, orderId) && has(w.seller, orderId), 'advert delivered');

    const malformed = [
      await signer.signEvent({ kind: DELETION_KIND, created_at: createdAt, tags: [['e', ad.id], ['k', String(AD_KIND)]], content: '' }),
      await signer.signEvent({ kind: DELETION_KIND, created_at: createdAt,
        tags: [['a', `${AD_KIND}:${owner.publicKey}:p2p-offramp:v1:${orderId}`], ['a', `${AD_KIND}:${owner.publicKey}:p2p-offramp:v1:${'e'.repeat(64)}`], ['k', String(AD_KIND)]], content: '' }),
      await signer.signEvent({ kind: DELETION_KIND, created_at: createdAt, tags: [['a', `${AD_KIND}:${owner.publicKey.toUpperCase()}:p2p-offramp:v1:${orderId}`], ['k', String(AD_KIND)]], content: '' }),
      await signer.signEvent({ kind: DELETION_KIND, created_at: createdAt, tags: [['a', `30079:${owner.publicKey}:p2p-offramp:v1:${orderId}`], ['k', String(AD_KIND)]], content: '' }),
      await signer.signEvent({ kind: DELETION_KIND, created_at: createdAt, tags: [['a', `${AD_KIND}:${owner.publicKey}:p2p-offramp:v2:${orderId}`], ['k', String(AD_KIND)]], content: '' }),
      await signer.signEvent({ kind: DELETION_KIND, created_at: createdAt, tags: [['a'], ['k', String(AD_KIND)]], content: '' }),
      await signer.signEvent({ kind: DELETION_KIND, created_at: createdAt, tags: [['k', String(AD_KIND)]], content: '' }),
      await signer.signEvent({ kind: DELETION_KIND, created_at: createdAt, tags: [['a', `${AD_KIND}:${owner.publicKey}:p2p-offramp:v1:${orderId}`], ['k', String(AD_KIND)]], content: 'x'.repeat(257) }),
    ];
    for (const bad of malformed) await publish(bad);
    assert.equal(has(w.buyer, orderId), true, 'malformed deletion events never withdraw live listing');
    assert.equal(has(w.seller, orderId), true);

    const del = await createDeletionEvent(signer, owner.publicKey, orderId, createdAt);
    const delDupDistinctId = await signer.signEvent({
      kind: DELETION_KIND, created_at: createdAt,
      tags: [['a', `${AD_KIND}:${owner.publicKey}:p2p-offramp:v1:${orderId}`], ['k', String(AD_KIND)]], content: 'dup',
    });
    await publish(del);
    await publish(del);
    await publish(delDupDistinctId);
    assert.equal(has(w.buyer, orderId), false, 'same-author deletion removes listing and duplicates are idempotent');

    const beforeCounts = structuredClone(w.chain.counts);
    const takeResult = await w.buyer.command({ type: 'ad.take', adKey: adKey(owner.publicKey, orderId) }, false);
    assert.equal(takeResult.code, 'AD_UNAVAILABLE', 'buyer cannot take a withdrawn advertisement');
    assert.deepEqual(w.chain.counts, beforeCounts);

    w.chain.now++;
    await publish(await advert(orderId, 2, w.chain.now));
    assert.equal(has(w.buyer, orderId), true);
    await publish(delDupDistinctId);
    assert.equal(has(w.buyer, orderId), true, 'duplicate older deletion cannot remove newer replacement');
  });

  await t.test('seller review.prepare (offer) refuses withdrawn ad even after a buyer session already opened', async () => {
    await w.seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '2000', currency: 'USD' });
    const ownAd = w.seller.snapshot.ads.find(ad => ad.own);
    assert.ok(ownAd);
    await until(() => w.buyer.snapshot.ads.some(ad => ad.key === ownAd.key), 'buyer discovers seller offer');
    await w.buyer.command({ type: 'ad.take', adKey: ownAd.key });
    await until(() => w.seller.snapshot.sessions.length === 1, 'seller receives take-request');
    const sessionId = w.seller.snapshot.sessions[0].id;
    await w.seller.command({ type: 'session.select', sessionId });

    // Simulate the same seller key withdrawing the ad from another device after take-request arrived.
    const sellerRow = w.seller.store.rows.get(w.seller.snapshot.profileId);
    const opened = await openEnvelope(sellerRow, PASS, crypto);
    let sellerSigner;
    const identityRecord = opened.snapshot.records.find(r => r.kind === 'identity');
    const identity = decodeIdentityPayload(identityRecord.payload);
    const sellerSecret = decodeBase64url(identity.secretKey, 32, 32);
    try {
      sellerSigner = await createRelayEventCrypto(provider, sellerSecret);
      const orderId = ownAd.key.split(':').at(-1);
      await publish(await createDeletionEvent(sellerSigner, w.seller.snapshot.publicKey, orderId, w.chain.now));
    } finally {
      sellerSecret.fill(0);
      disposeMaterial(opened.material);
      sellerSigner?.dispose();
    }

    await until(() => !w.seller.snapshot.ads.some(ad => ad.key === ownAd.key), 'seller orderbook removes withdrawn ad');
    const prepared = await w.seller.command({
      type: 'review.prepare', action: 'offer', sessionId, fiatMinorUnits: '1000', fiatScale: 2, paymentInstructions: 'Synthetic bank details',
    }, false);
    assert.equal(prepared.code, 'AD_UNAVAILABLE', 'seller cannot prepare an offer for a withdrawn ad');
  });

  await t.test('relay boundary rejects forged signatures, missing/wrong k tags, handles oversized bursts, reconnect replay and profile switching', async () => {
    const isolatedHub = controllableRelay();
    const bridge = createLocalnetWalletBridge(w.buyer.external, () => w.chain.now * 1000);
    const controller = new LocalnetController(w.config, {
      request: req => bridge.request(req), on: w.buyer.external.on, removeListener: w.buyer.external.removeListener,
    }, { store: memoryStore(), now: () => w.chain.now * 1000, connectRelay: isolatedHub.connect });
    t.after(() => { bridge.dispose(); controller.dispose(); });

    const createRes = await controller.dispatch({ type: 'profile.create', passphrase: PASS });
    assert.equal(createRes.ok, true);
    const p1 = createRes.snapshot.profileId;
    const p1Pubkey = createRes.snapshot.publicKey;
    await until(() => controller.snapshot().relay === 'open', 'isolated controller relay open');

    // Verify exact bounded discovery REQ filters (kinds 30078 + 5 with #k=30078, limit=50, 1h window).
    const discoveryReq = isolatedHub.requests.find(r => r[2]?.kinds?.includes(AD_KIND));
    assert.ok(discoveryReq, 'discovery REQ sent');
    assert.equal(discoveryReq.length, 4, 'REQ carries exact two discovery filters');
    assert.deepEqual(discoveryReq[2].kinds, [AD_KIND]);
    assert.deepEqual(discoveryReq[2]['#t'], ['p2p-offramp-ad-v1']);
    assert.equal(discoveryReq[2].limit, 50);
    assert.deepEqual(discoveryReq[3].kinds, [DELETION_KIND]);
    assert.deepEqual(discoveryReq[3]['#k'], [String(AD_KIND)]);
    assert.equal(discoveryReq[3].limit, 50);
    const subId = discoveryReq[1];

    const pub = isolatedHub.connect();
    t.after(() => pub.close());
    await new Promise(resolve => setImmediate(resolve));

    const orderKeep = 'f'.repeat(64);
    const orderDrop = '1'.repeat(64);
    await new Promise(resolve => setImmediate(resolve));
    pub.send(JSON.stringify(['EVENT', await advert(orderKeep, 1, w.chain.now)]));
    pub.send(JSON.stringify(['EVENT', await advert(orderDrop, 1, w.chain.now)]));
    await until(() => controller.snapshot().ads.some(a => a.key === adKey(owner.publicKey, orderKeep)) &&
      controller.snapshot().ads.some(a => a.key === adKey(owner.publicKey, orderDrop)), 'both ads discovered');

    // Oversized deletion burst (30 forged-author deletions > POOL_LIMITS.burst=20) must not crash or remove honest ads.
    assert.ok(30 > POOL_LIMITS.burst);
    for (let i = 0; i < 30; i++) {
      const forgedBurst = await otherSigner.signEvent({
        kind: DELETION_KIND, created_at: w.chain.now,
        tags: [['a', `${AD_KIND}:${owner.publicKey}:p2p-offramp:v1:${orderKeep}`], ['k', String(AD_KIND)]],
        content: `burst-${i}`,
      });
      isolatedHub.broadcast(['EVENT', subId, forgedBurst]);
    }
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(controller.snapshot().ads.some(a => a.key === adKey(owner.publicKey, orderKeep)), true);
    assert.equal(controller.snapshot().ads.some(a => a.key === adKey(owner.publicKey, orderDrop)), true);

    // Reconnect & replay recovery: drop connection, record deletion while disconnected, wait for reconnect & replay.
    isolatedHub.dropAll();
    await until(() => controller.snapshot().relay !== 'open', 'relay disconnected');
    isolatedHub.events.push(await createDeletionEvent(signer, owner.publicKey, orderDrop, w.chain.now));
    await until(() => controller.snapshot().relay === 'open', 'relay reconnected');
    await until(() => !controller.snapshot().ads.some(a => a.key === adKey(owner.publicKey, orderDrop)), 'missed deletion replayed on reconnect');
    assert.equal(controller.snapshot().ads.some(a => a.key === adKey(owner.publicKey, orderKeep)), true);

    // Profile switch isolation: lock p1, create/switch to p2 -> clean book observing relay deletion & live offer.
    assert.equal((await controller.dispatch({ type: 'profile.lock' })).ok, true);
    assert.deepEqual(controller.snapshot().ads, []);
    const p2Res = await controller.dispatch({ type: 'profile.create', passphrase: PASS });
    assert.equal(p2Res.ok, true);
    assert.notEqual(p2Res.snapshot.profileId, p1);
    assert.notEqual(p2Res.snapshot.publicKey, p1Pubkey);
    await until(() => controller.snapshot().relay === 'open', 'p2 relay open');
    await until(() => controller.snapshot().ads.some(a => a.key === adKey(owner.publicKey, orderKeep)), 'p2 observes live ad');
    assert.equal(controller.snapshot().ads.some(a => a.key === adKey(owner.publicKey, orderDrop)), false, 'p2 respects prior deletion on replay');

    // Relay-boundary enforcement: missing k, wrong k, and invalid signature frames ban relay and never delete orderKeep.
    const p2SubId = isolatedHub.requests.filter(r => r[2]?.kinds?.includes(AD_KIND)).at(-1)[1];
    const missingK = await signer.signEvent({ kind: DELETION_KIND, created_at: w.chain.now, tags: [['a', `${AD_KIND}:${owner.publicKey}:p2p-offramp:v1:${orderKeep}`]], content: '' });
    const wrongK = await signer.signEvent({ kind: DELETION_KIND, created_at: w.chain.now, tags: [['a', `${AD_KIND}:${owner.publicKey}:p2p-offramp:v1:${orderKeep}`], ['k', '1']], content: '' });
    const validDel = await createDeletionEvent(signer, owner.publicKey, orderKeep, w.chain.now);
    const badSig = { ...validDel, sig: (validDel.sig[0] === '0' ? '1' : '0') + validDel.sig.slice(1) };
    // Allow token bucket to refill after the earlier burst before testing exact penalty frames.
    await new Promise(resolve => setTimeout(resolve, 2100));
    for (const frame of [missingK, wrongK, badSig]) isolatedHub.broadcast(['EVENT', p2SubId, frame]);
    await until(() => controller.snapshot().relay === 'banned', 'misbehaving relay banned');
    assert.equal(controller.snapshot().ads.some(a => a.key === adKey(owner.publicKey, orderKeep)), true, 'banned malformed/forged deletions never withdraw offer');
  });
});
