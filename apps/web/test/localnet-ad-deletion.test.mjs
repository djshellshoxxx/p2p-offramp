import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { world, until, memoryStore, negotiate, PASS } from './support/localnet-resumption-fixture.mjs';
import { LocalnetController } from '../src/localnet/controller.ts';
import { parseLocalnetCommand } from '../src/localnet/validation.ts';
import { createLocalnetWalletBridge } from '../src/localnet/wallet-bridge.ts';
import { createLocalNobleNostrProvider, createRelayEventCrypto } from '../../../packages/nostr-crypto/index.ts';
import { AD_KIND, DELETION_KIND, adKey, createAdEvent, createDeletionEvent, createOrderBook, createRelayPool, matchesFilters, POOL_LIMITS } from '../../../packages/relay/index.ts';
import { createLocalnetRelayRoute, LOCALNET_RELAY_ENDPOINT } from '../src/localnet/relay-route.ts';
import { decodeBase64url, decodeIdentityPayload } from '../../../packages/schemas/index.ts';
import { openEnvelope, disposeMaterial } from '../../../packages/storage/src/vault-crypto.ts';

// Actual controllers, encrypted profiles, canonical relay subscriptions and native Nostr signatures.
// The existing fixture supplies only the in-memory relay/RPC; no browser or native-chain claim.
const withdraw = ad => ({ type: 'ad.withdraw', adKey: ad.key, eventId: ad.withdrawEventId });

test('ad withdrawal accepts only the exact public address and signed event ID', () => {
  const command = { type: 'ad.withdraw', adKey: adKey('aa'.repeat(32), 'bb'.repeat(32)), eventId: 'cc'.repeat(32) };
  assert.deepEqual(parseLocalnetCommand(command), command);
  for (const invalid of [{ ...command, adKey: 'bb'.repeat(32) }, { ...command, eventId: null }, { ...command, eventId: 'CC'.repeat(32) },
    { ...command, author: 'aa'.repeat(32) }, { ...command, createdAt: 1 }, { ...command, reason: 'private' }]) {
    assert.throws(() => parseLocalnetCommand(invalid), { code: 'INVALID_INPUT' });
  }
});

test('only the maker withdraws the current listing, preserving accepted terms and both escrow exits', async t => {
  const w = await world(t), { seller, buyer, chain, hub } = w, id = await negotiate(w);
  const command = withdraw(seller.snapshot.ads[0]), original = hub.events.find(event => event.kind === AD_KIND);
  assert.equal(command.eventId, original.id);
  assert.equal(buyer.snapshot.ads[0].withdrawEventId, null);
  const calls = [seller.external.calls.length, buyer.external.calls.length], events = hub.events.length;
  const saved = structuredClone(seller.store.rows);
  assert.equal((await buyer.command(command, false)).code, 'UNAUTHORIZED');
  assert.equal((await seller.command({ ...command, eventId: '0'.repeat(64) }, false)).code, 'AD_UNAVAILABLE');
  assert.equal(hub.events.length, events);
  assert.equal(seller.snapshot.trades[0].canFund, true);
  await seller.command(command);
  await until(() => !buyer.snapshot.ads.length, 'buyer observes maker withdrawal');
  const deletion = hub.events.at(-1);
  assert.equal(deletion.kind, DELETION_KIND);
  assert.equal(deletion.pubkey, original.pubkey);
  assert.equal(deletion.created_at, original.created_at);
  assert.equal(deletion.content, '');
  assert.deepEqual(deletion.tags, [['a', `${AD_KIND}:${command.adKey}`], ['k', String(AD_KIND)]]);
  assert.equal((await seller.command(command, false)).code, 'AD_UNAVAILABLE');
  assert.equal((await buyer.command({ type: 'ad.take', adKey: command.adKey }, false)).code, 'AD_UNAVAILABLE');
  assert.equal(hub.events.length, events + 1);
  assert.deepEqual([seller.external.calls.length, buyer.external.calls.length], calls);
  assert.deepEqual(seller.store.rows, saved);
  for (const party of [seller, buyer]) {
    assert.deepEqual(party.snapshot.ads, []);
    assert.equal(party.snapshot.sessions[0].state, 'accepted');
    assert.equal(party.snapshot.trades[0].peerAcceptance, 'both-verified');
  }
  const trade = seller.snapshot.trades[0], word = value => BigInt(value).toString(16).padStart(64, '0');
  assert.equal(trade.canFund, true);
  chain.escrows.set(id, '0x' + [trade.seller, trade.escrowExpirySeconds, 1, trade.buyer, 0, trade.amountBaseUnits].map(word).join(''));
  await seller.command({ type: 'refresh' });
  assert.equal(seller.snapshot.trades[0].canRelease, true);
  chain.now = Number(trade.escrowExpirySeconds);
  await seller.command({ type: 'refresh' });
  assert.equal(seller.snapshot.trades[0].canRefund, true);
  assert.equal(chain.counts.sends, 0);
});

test('an unconfirmed maker withdrawal hides only the selected offer locally and never retries', async t => {
  const { seller, buyer, hub, chain } = await world(t);
  for (const amountBaseUnits of ['1000', '2000']) await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits, currency: 'USD' });
  const [first, second] = seller.snapshot.ads.map(withdraw), profileId = seller.snapshot.profileId;
  await seller.command({ type: 'profile.lock' });
  await seller.command({ type: 'profile.unlock', profileId, passphrase: PASS });
  await until(() => seller.snapshot.ads.length === 2 && buyer.snapshot.ads.length === 2);
  assert.equal(seller.snapshot.wallet, null);
  const calls = seller.external.calls.length, attempts = [];
  hub.events.push = event => { attempts.push(event); throw new Error('Synthetic relay disconnect'); };
  assert.equal((await seller.command({ ...first, eventId: second.eventId }, false)).code, 'AD_UNAVAILABLE');
  const result = await seller.command(first, false);
  assert.equal(result.code, 'AD_WITHDRAWAL_DELIVERY_UNKNOWN');
  assert.deepEqual(result.snapshot.ads.map(withdraw), [second]);
  assert.equal(buyer.snapshot.ads.length, 2);
  assert.equal((await seller.command(first, false)).code, 'AD_UNAVAILABLE');
  chain.now = Number(seller.snapshot.ads[0].expiresAtSeconds);
  assert.equal((await seller.command(second, false)).code, 'AD_UNAVAILABLE');
  assert.deepEqual(attempts.map(event => event.kind), [DELETION_KIND]);
  assert.equal(seller.external.calls.length, calls);
});

const GIFT_WRAP_KIND = 1059;

test('withdrawal cancels only that ad\'s unanswered takes, so the taker is told why without terms or wallet work', async t => {
  const { seller, buyer, hub, chain } = await world(t);
  for (const amountBaseUnits of ['1000', '2000']) await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits, currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 2);
  const [withdrawn, kept] = seller.snapshot.ads;
  // Takes arrive in this order, so the display index pairs sessions with ads.
  await buyer.command({ type: 'ad.take', adKey: withdrawn.key });
  await until(() => seller.snapshot.sessions.length === 1);
  await buyer.command({ type: 'ad.take', adKey: kept.key });
  await until(() => seller.snapshot.sessions.length === 2);
  const [gone, stays] = seller.snapshot.sessions.map(session => session.id);
  // A pinned take is still unanswered: selecting it is not an offer.
  await seller.command({ type: 'session.select', sessionId: gone });
  assert.equal(seller.snapshot.sessions[0].selected, true);
  assert.deepEqual(buyer.snapshot.sessions.map(session => session.state), ['taken', 'taken']);
  const before = { ...chain.counts }, calls = [seller.external.calls.length, buyer.external.calls.length], events = hub.events.length;
  await seller.command(withdraw(withdrawn));
  assert.deepEqual(hub.events.slice(events).map(event => event.kind), [DELETION_KIND, GIFT_WRAP_KIND], 'one deletion, then one cancel gift wrap');
  await until(() => buyer.snapshot.sessions.find(session => session.id === gone)?.state === 'cancelled');
  for (const party of [seller, buyer]) {
    assert.deepEqual(party.snapshot.sessions.map(session => [session.id, session.state]), [[gone, 'cancelled'], [stays, 'taken']]);
    assert.equal(party.snapshot.sessions[0].endId, null);
    assert.equal(party.snapshot.trades.length, 0, 'a take has no terms, so nothing is tombstoned or saved');
    assert.equal(party.snapshot.review, null);
  }
  assert.equal(seller.snapshot.error, null);
  assert.equal(seller.snapshot.sessions[0].deliveryPending, null);
  assert.deepEqual(chain.counts, before);
  assert.deepEqual([seller.external.calls.length, buyer.external.calls.length], calls);
  // The other ad is untouched and its take stays open.
  assert.deepEqual(seller.snapshot.ads.map(ad => ad.key), [kept.key]);
  assert.equal(hub.events.length, events + 2);
});

test('withdrawal leaves offered sessions to their own end commands', async t => {
  const w = await world(t), { seller, buyer, hub, chain } = w;
  await negotiate(w, { complete: false });
  const before = { ...chain.counts }, events = hub.events.length, command = withdraw(seller.snapshot.ads[0]);
  assert.equal(seller.snapshot.sessions[0].state, 'offered');
  await seller.command(command);
  await until(() => !buyer.snapshot.ads.length, 'buyer observes maker withdrawal');
  assert.deepEqual(hub.events.slice(events).map(event => event.kind), [DELETION_KIND], 'no cancel was published');
  for (const party of [seller, buyer]) assert.equal(party.snapshot.sessions[0].state, 'offered');
  assert.equal(seller.snapshot.trades[0].peerAcceptance, 'seller-verified');
  assert.deepEqual(chain.counts, before);
});

test('an unconfirmed take cancellation is reported once, keeps the local end and is never republished', async t => {
  const { seller, buyer, hub, chain } = await world(t);
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 1);
  await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads[0].key });
  await until(() => seller.snapshot.sessions.length === 1);
  const command = withdraw(seller.snapshot.ads[0]), before = { ...chain.counts }, push = hub.events.push.bind(hub.events), attempts = [];
  // The signed deletion is confirmed; only the private cancel cannot reach the relay.
  hub.events.push = event => { if (event.kind === DELETION_KIND) return push(event); attempts.push(event); throw new Error('Synthetic relay failure'); };
  const result = await seller.command(command, false);
  assert.equal(result.code, 'NEGOTIATION_DELIVERY_UNKNOWN');
  assert.deepEqual(result.snapshot.ads, []);
  assert.equal(result.snapshot.sessions[0].state, 'cancelled');
  assert.equal(result.snapshot.sessions[0].deliveryPending, null, 'ending is final: no retry is offered');
  assert.equal(buyer.snapshot.sessions[0].state, 'taken');
  assert.equal((await seller.command(command, false)).code, 'AD_UNAVAILABLE');
  assert.deepEqual(attempts.map(event => event.kind), [GIFT_WRAP_KIND]);
  assert.deepEqual(chain.counts, before);
});

test('an unconfirmed withdrawal sends no cancel, so the seller can still end each take by hand', async t => {
  const { seller, buyer, hub } = await world(t);
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 1);
  await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads[0].key });
  await until(() => seller.snapshot.sessions.length === 1);
  const command = withdraw(seller.snapshot.ads[0]), attempts = [];
  hub.events.push = event => { attempts.push(event); throw new Error('Synthetic relay disconnect'); };
  assert.equal((await seller.command(command, false)).code, 'AD_WITHDRAWAL_DELIVERY_UNKNOWN');
  assert.deepEqual(attempts.map(event => event.kind), [DELETION_KIND]);
  assert.equal(seller.snapshot.sessions[0].state, 'taken');
});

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
  const sockets = new Set(), events = [], requests = [], closes = [], pendingOpen = [];
  let paused = false;
  const deliver = (socket, message) => queueMicrotask(() => { if (!socket.closed) socket.onmessage?.({ data: JSON.stringify(message) }); });
  return {
    events, requests, closes, sockets,
    pauseConnect() { paused = true; },
    resumeConnect() { paused = false; for (const open of pendingOpen.splice(0)) open(); },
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
          } else if (message[0] === 'CLOSE') {
            closes.push(message);
            socket.subscriptions.delete(message[1]);
          }
        },
        close() { if (socket.closed) return; socket.closed = true; sockets.delete(socket); queueMicrotask(() => socket.onclose?.({})); },
      };
      sockets.add(socket);
      const fireOpen = () => queueMicrotask(() => { if (!socket.closed) socket.onopen?.({}); });
      if (paused) pendingOpen.push(fireOpen); else fireOpen();
      return socket;
    },
  };
}

async function withSellerSigner(w, run) {
  const sellerRow = w.seller.store.rows.get(w.seller.snapshot.profileId);
  const opened = await openEnvelope(sellerRow, PASS, crypto);
  let sellerSigner;
  const identityRecord = opened.snapshot.records.find(r => r.kind === 'identity');
  const identity = decodeIdentityPayload(identityRecord.payload);
  const sellerSecret = decodeBase64url(identity.secretKey, 32, 32);
  try {
    sellerSigner = await createRelayEventCrypto(createLocalNobleNostrProvider(), sellerSecret);
    await run(sellerSigner);
  } finally {
    sellerSecret.fill(0);
    disposeMaterial(opened.material);
    sellerSigner?.dispose();
  }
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

  await t.test('relay boundary splits subscriptions, skips unchanged emits, handles bursts, deterministic reconnect replay, closed kind-5 and profile switching', async () => {
    const isolatedHub = controllableRelay();
    const bridge = createLocalnetWalletBridge(w.buyer.external, () => w.chain.now * 1000);
    let emitCount = 0;
    const controller = new LocalnetController(w.config, {
      request: req => bridge.request(req), on: w.buyer.external.on, removeListener: w.buyer.external.removeListener,
    }, { store: memoryStore(), now: () => w.chain.now * 1000, connectRelay: isolatedHub.connect, onSnapshot: () => { emitCount++; } });
    t.after(() => { bridge.dispose(); controller.dispose(); });

    const createRes = await controller.dispatch({ type: 'profile.create', passphrase: PASS });
    assert.equal(createRes.ok, true);
    const p1 = createRes.snapshot.profileId;
    const p1Pubkey = createRes.snapshot.publicKey;
    await until(() => controller.snapshot().relay === 'open', 'isolated controller relay open');
    await new Promise(resolve => setImmediate(resolve));

    // Verify 3 separate REQ subscriptions: AD_KIND (limit=50), DELETION_KIND (#k=30078, limit=100), and kind 1059 inbox.
    assert.equal(isolatedHub.requests.length, 3, 'exact three REQ subscriptions (ads, deletions, inbox)');
    const adReq = isolatedHub.requests.find(r => r[2]?.kinds?.includes(AD_KIND));
    const delReq = isolatedHub.requests.find(r => r[2]?.kinds?.includes(DELETION_KIND));
    assert.ok(adReq && delReq, 'separate ad and deletion REQs sent');
    assert.equal(adReq.length, 3);
    assert.equal(delReq.length, 3);
    assert.notEqual(adReq[1], delReq[1], 'AD_KIND and DELETION_KIND occupy distinct subscription IDs');
    assert.deepEqual(adReq[2].kinds, [AD_KIND]);
    assert.deepEqual(adReq[2]['#t'], ['p2p-offramp-ad-v1']);
    assert.equal(adReq[2].limit, 50);
    assert.deepEqual(delReq[2].kinds, [DELETION_KIND]);
    assert.deepEqual(delReq[2]['#k'], [String(AD_KIND)]);
    assert.equal(delReq[2].limit, 100);
    assert.equal(adReq[2].since, delReq[2].since, 'discovery subscriptions share single captured now timestamp');
    const adSubId = adReq[1], delSubId = delReq[1];

    const pub = isolatedHub.connect();
    t.after(() => pub.close());
    await new Promise(resolve => setImmediate(resolve));

    const orderKeep = 'f'.repeat(64);
    const orderDrop = '1'.repeat(64);
    pub.send(JSON.stringify(['EVENT', await advert(orderKeep, 1, w.chain.now)]));
    pub.send(JSON.stringify(['EVENT', await advert(orderDrop, 1, w.chain.now)]));
    await until(() => controller.snapshot().ads.some(a => a.key === adKey(owner.publicKey, orderKeep)) &&
      controller.snapshot().ads.some(a => a.key === adKey(owner.publicKey, orderDrop)), 'both ads discovered');

    // Non-state-changing ingests (invalid e-only deletion, expired ad) must not emit redundant snapshots.
    const emitsBeforeNoop = emitCount;
    const eOnlyDeletion = await signer.signEvent({ kind: DELETION_KIND, created_at: w.chain.now, tags: [['e', '0'.repeat(64)], ['k', String(AD_KIND)]], content: '' });
    const expiredAd = await advert('3'.repeat(64), 1, w.chain.now - 10, w.chain.now - 1);
    isolatedHub.broadcast(['EVENT', delSubId, eOnlyDeletion]);
    isolatedHub.broadcast(['EVENT', adSubId, expiredAd]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(emitCount, emitsBeforeNoop, 'invalid/expired ingest outcomes do not emit snapshot updates');

    // Oversized deletion burst (30 forged-author deletions > POOL_LIMITS.burst=20) must not crash or remove honest ads.
    assert.ok(30 > POOL_LIMITS.burst);
    for (let i = 0; i < 30; i++) {
      const forgedBurst = await otherSigner.signEvent({
        kind: DELETION_KIND, created_at: w.chain.now,
        tags: [['a', `${AD_KIND}:${owner.publicKey}:p2p-offramp:v1:${orderKeep}`], ['k', String(AD_KIND)]],
        content: `burst-${i}`,
      });
      isolatedHub.broadcast(['EVENT', delSubId, forgedBurst]);
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(controller.snapshot().ads.some(a => a.key === adKey(owner.publicKey, orderKeep)), true);
    assert.equal(controller.snapshot().ads.some(a => a.key === adKey(owner.publicKey, orderDrop)), true);

    // Deterministic gated reconnect & replay recovery: hold socket.onopen until offline deletion is recorded.
    const missedDel = await createDeletionEvent(signer, owner.publicKey, orderDrop, w.chain.now);
    isolatedHub.pauseConnect();
    isolatedHub.dropAll();
    await until(() => controller.snapshot().relay !== 'open', 'relay disconnected');
    assert.equal(controller.snapshot().ads.some(a => a.key === adKey(owner.publicKey, orderDrop)), true);
    isolatedHub.events.push(missedDel);
    isolatedHub.resumeConnect();
    await until(() => controller.snapshot().relay === 'open', 'relay reconnected');
    await until(() => !controller.snapshot().ads.some(a => a.key === adKey(owner.publicKey, orderDrop)), 'missed deletion replayed on reconnect');
    assert.equal(controller.snapshot().ads.some(a => a.key === adKey(owner.publicKey, orderKeep)), true);

    // Kind-5 subscription closure must not close AD_KIND discovery.
    isolatedHub.broadcast(['CLOSED', delSubId, 'saturated']);
    await new Promise(resolve => setImmediate(resolve));
    const orderAfterClose = '2'.repeat(64);
    pub.send(JSON.stringify(['EVENT', await advert(orderAfterClose, 1, w.chain.now)]));
    await until(() => controller.snapshot().ads.some(a => a.key === adKey(owner.publicKey, orderAfterClose)), 'AD_KIND stays open after DELETION_KIND CLOSED');
    assert.equal(isolatedHub.closes.some(c => c[1] === adSubId), false, 'ad subscription never closed');

    // Profile switch isolation: lock p1, create/switch to p2 -> clean book observing relay deletion & live offer.
    assert.equal((await controller.dispatch({ type: 'profile.lock' })).ok, true);
    assert.deepEqual(controller.snapshot().ads, []);
    const reqsBeforeP2 = isolatedHub.requests.length;
    const p2Res = await controller.dispatch({ type: 'profile.create', passphrase: PASS });
    assert.equal(p2Res.ok, true);
    assert.notEqual(p2Res.snapshot.profileId, p1);
    assert.notEqual(p2Res.snapshot.publicKey, p1Pubkey);
    await until(() => controller.snapshot().relay === 'open', 'p2 relay open');
    await until(() => controller.snapshot().ads.some(a => a.key === adKey(owner.publicKey, orderKeep)), 'p2 observes live ad');
    assert.equal(controller.snapshot().ads.some(a => a.key === adKey(owner.publicKey, orderDrop)), false, 'p2 respects prior deletion on replay');

    // Relay-boundary enforcement on p2's fresh RelayPool (full token bucket): missing k, wrong k, and invalid signature ban relay and never delete orderKeep.
    const p2DelSubId = isolatedHub.requests.slice(reqsBeforeP2).find(r => r[2]?.kinds?.includes(DELETION_KIND))[1];
    const missingK = await signer.signEvent({ kind: DELETION_KIND, created_at: w.chain.now, tags: [['a', `${AD_KIND}:${owner.publicKey}:p2p-offramp:v1:${orderKeep}`]], content: '' });
    const wrongK = await signer.signEvent({ kind: DELETION_KIND, created_at: w.chain.now, tags: [['a', `${AD_KIND}:${owner.publicKey}:p2p-offramp:v1:${orderKeep}`], ['k', '1']], content: '' });
    const validDel = await createDeletionEvent(signer, owner.publicKey, orderKeep, w.chain.now);
    const badSig = { ...validDel, sig: (validDel.sig[0] === '0' ? '1' : '0') + validDel.sig.slice(1) };
    for (const frame of [missingK, wrongK, badSig]) isolatedHub.broadcast(['EVENT', p2DelSubId, frame]);
    await until(() => controller.snapshot().relay === 'banned', 'misbehaving relay banned');
    assert.equal(controller.snapshot().ads.some(a => a.key === adKey(owner.publicKey, orderKeep)), true, 'banned malformed/forged deletions never withdraw offer');
  });

  await t.test('saturating kind-5 subscription beyond maxEventsPerSubscription keeps AD_KIND discovery alive', async () => {
    const hub = controllableRelay();
    const route = createLocalnetRelayRoute(w.config.relayUrl, () => true, hub.connect);
    const verifier = { verifyEvent: event => event.kind === DELETION_KIND ? true : signer.verifyEvent(event) };
    const book = createOrderBook({ verifier, nowSeconds: () => w.chain.now, maxOrders: 32 });
    let fakeMs = 1_000_000;
    const pool = createRelayPool({
      broker: route.broker, relays: [LOCALNET_RELAY_ENDPOINT], connect: route.connect,
      verifier, nowSeconds: () => w.chain.now, clock: () => fakeMs, maxRelays: 1,
    });
    t.after(() => { pool.close(); route.dispose(); });

    const ingest = event => { book.ingest(event); };
    const adSub = pool.subscribe([{ kinds: [AD_KIND], '#t': ['p2p-offramp-ad-v1'], since: Math.max(0, w.chain.now - 3600), limit: 50 }], { onEvent: ingest });
    const delSub = pool.subscribe([{ kinds: [DELETION_KIND], '#k': [String(AD_KIND)], since: Math.max(0, w.chain.now - 3600), limit: 100 }], { onEvent: ingest });
    assert.equal(adSub.ok && delSub.ok, true);
    await until(() => pool.status()[0]?.state === 'open', 'direct pool relay open');
    await until(() => hub.requests.length === 2, 'both REQs sent');

    // Saturate only delSub beyond POOL_LIMITS.maxEventsPerSubscription (1000) under deterministic clock (zero real sleeps).
    const spamOrder = '4'.repeat(64);
    for (let i = 0; i <= POOL_LIMITS.maxEventsPerSubscription; i++) {
      fakeMs += 1000;
      const spamDel = {
        id: i.toString(16).padStart(64, '0'), pubkey: stranger.publicKey, created_at: w.chain.now,
        kind: DELETION_KIND, tags: [['a', `${AD_KIND}:${owner.publicKey}:p2p-offramp:v1:${spamOrder}`], ['k', String(AD_KIND)]],
        content: '', sig: 'c'.repeat(128),
      };
      hub.broadcast(['EVENT', delSub.value.id, spamDel]);
      await Promise.resolve();
    }
    await until(() => hub.closes.some(c => c[1] === delSub.value.id), 'deletion subscription closed at maxEventsPerSubscription');
    assert.equal(hub.closes.some(c => c[1] === adSub.value.id), false, 'AD_KIND subscription remains open');

    const freshOrder = '5'.repeat(64);
    const freshAd = await advert(freshOrder, 1, w.chain.now);
    hub.broadcast(['EVENT', adSub.value.id, freshAd]);
    await until(() => book.list().some(entry => entry.key === adKey(owner.publicKey, freshOrder)), 'AD_KIND discovers offer after kind-5 saturation');
  });
});

function hubPublisher(w, t) {
  const socket = w.hub.connect();
  t.after(() => socket.close());
  return async event => {
    socket.send(JSON.stringify(['EVENT', event]));
    await new Promise(resolve => setImmediate(resolve));
  };
}

test('a stale ad withdrawal cannot remove a newer signed revision or target another network', async t => {
  const w = await world(t), { seller, buyer, hub, chain } = w, publish = hubPublisher(w, t);
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  const old = withdraw(seller.snapshot.ads[0]), ad = JSON.parse(hub.events[0].content);
  await withSellerSigner(w, async signer => {
    await publish(await createAdEvent(signer, { ...ad, revision: 2 }, chain.now + 10));
    const current = withdraw(seller.snapshot.ads[0]);
    assert.equal(current.adKey, old.adKey);
    assert.notEqual(current.eventId, old.eventId);
    assert.equal((await seller.command(old, false)).code, 'AD_UNAVAILABLE');
    await seller.command(current);
    assert.equal(hub.events.at(-1).created_at, chain.now + 10, 'cover the accepted clock skew');
    assert.deepEqual(buyer.snapshot.ads, []);

    const other = await createAdEvent(signer, { ...ad, orderId: 'dd'.repeat(32), networkId: 'other-test-network' }, chain.now);
    await publish(other);
    const foreign = seller.snapshot.ads[0];
    assert.equal(foreign.withdrawEventId, null);
    assert.equal((await seller.command({ type: 'ad.withdraw', adKey: foreign.key, eventId: other.id }, false)).code, 'UNAUTHORIZED');
    assert.equal(hub.events.filter(event => event.kind === DELETION_KIND).length, 1);
  });
});

test('seller review.prepare (offer) refuses withdrawn ad even after a buyer session already opened', { timeout: 60_000 }, async t => {
  const w = await world(t);
  await w.seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '2000', currency: 'USD' });
  const ownAd = w.seller.snapshot.ads.find(ad => ad.own && ad.amountBaseUnits === '2000');
  assert.ok(ownAd);
  await until(() => w.buyer.snapshot.ads.some(ad => ad.key === ownAd.key), 'buyer discovers seller offer');
  await w.buyer.command({ type: 'ad.take', adKey: ownAd.key });
  await until(() => w.seller.snapshot.sessions.length === 1, 'seller receives take-request');
  const sessionId = w.seller.snapshot.sessions[0].id;
  await w.seller.command({ type: 'session.select', sessionId });

  await w.seller.command(withdraw(ownAd));
  await until(() => !w.seller.snapshot.ads.some(ad => ad.key === ownAd.key), 'seller orderbook removes withdrawn ad');
  const prepared = await w.seller.command({
    type: 'review.prepare', action: 'offer', sessionId, fiatMinorUnits: '1000', fiatScale: 2, paymentInstructions: 'Synthetic bank details',
  }, false);
  assert.equal(prepared.code, 'AD_UNAVAILABLE', 'seller cannot prepare an offer for a withdrawn ad');
});

test('seller review.confirm (offer) refuses ad withdrawn after review.prepare with AD_UNAVAILABLE and zero wallet calls', { timeout: 60_000 }, async t => {
  const w = await world(t), publish = hubPublisher(w, t);
  await w.seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '3000', currency: 'USD' });
  const ownAd = w.seller.snapshot.ads.find(ad => ad.own && ad.amountBaseUnits === '3000');
  assert.ok(ownAd);
  await until(() => w.buyer.snapshot.ads.some(ad => ad.key === ownAd.key), 'buyer discovers seller offer');
  await w.buyer.command({ type: 'ad.take', adKey: ownAd.key });
  await until(() => w.seller.snapshot.sessions.length === 1, 'seller receives take-request');
  const sessionId = w.seller.snapshot.sessions[0].id;
  await w.seller.command({ type: 'session.select', sessionId });
  await w.seller.command({
    type: 'review.prepare', action: 'offer', sessionId, fiatMinorUnits: '1500', fiatScale: 2, paymentInstructions: 'Synthetic bank details 2',
  });
  const reviewId = w.seller.snapshot.review?.id;
  assert.ok(reviewId, 'offer review prepared');
  assert.equal((await w.seller.command(withdraw(ownAd), false)).code, 'REVIEW_PENDING');
  assert.equal(w.seller.snapshot.review.id, reviewId);

  const callsBeforeConfirm = w.seller.external.calls.length;
  const countsBeforeConfirm = structuredClone(w.chain.counts);
  const buyerTradesBefore = w.buyer.snapshot.trades.length;

  await withSellerSigner(w, async signer => publish(await createDeletionEvent(signer, ownAd.maker, ownAd.key.split(':').at(-1), w.chain.now)));
  await until(() => !w.seller.snapshot.ads.some(ad => ad.key === ownAd.key), 'seller orderbook removes ad before confirm');

  const confirmRes = await w.seller.command(confirmManualRisk(w.seller.snapshot.review, 'seller'), false);
  assert.equal(confirmRes.code, 'AD_UNAVAILABLE', 'confirm refuses withdrawn offer before wallet prompt');
  assert.equal(w.seller.external.calls.length, callsBeforeConfirm, 'zero wallet RPC calls on withdrawn offer');
  assert.deepEqual(w.chain.counts, countsBeforeConfirm, 'zero wallet signatures or sends on withdrawn offer');
  assert.equal(w.seller.snapshot.review, null, 'consumed one-shot review is cleared on refusal');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(w.buyer.snapshot.trades.length, buyerTradesBefore, 'no terms-offer transmitted');
});

test('controller ingestBook emits on book-shrinking deleted/sweep outcomes and suppresses spurious no-op emits', { timeout: 60_000 }, async t => {
  const w = await world(t), provider = createLocalNobleNostrProvider();
  const owner = await provider.generate();
  const signer = await createRelayEventCrypto(provider, owner.secretKey);
  t.after(() => { signer.dispose(); owner.secretKey.fill(0); });

  const advert = (orderId, revision, createdAt = w.chain.now, expiresAt = createdAt + 1800, amountMin = '1000') => createAdEvent(signer, {
    app: 'p2p-offramp', v: 1, orderId, revision, networkId: w.config.network.id, assetId: 'native',
    amountMin, amountMax: String(BigInt(amountMin) + 500n), currency: 'USD', railClass: 'bank-transfer',
    expiresAtSeconds: String(expiresAt), maker: owner.publicKey,
  }, createdAt);

  async function spawnController(subtest) {
    const isolatedHub = controllableRelay();
    let holdBroadcast = false;
    const heldFrames = [];
    const connect = () => {
      const raw = isolatedHub.connect();
      const origSend = raw.send.bind(raw);
      raw.send = text => {
        const msg = JSON.parse(text);
        if (holdBroadcast && msg[0] === 'EVENT') {
          isolatedHub.events.push(msg[1]);
          queueMicrotask(() => { if (!raw.closed) raw.onmessage?.({ data: JSON.stringify(['OK', msg[1].id, true, '']) }); });
          for (const peer of isolatedHub.sockets) {
            for (const [id, filters] of peer.subscriptions) {
              if (matchesFilters(msg[1], filters)) heldFrames.push(['EVENT', id, msg[1]]);
            }
          }
          return;
        }
        origSend(text);
      };
      return raw;
    };
    const bridge = createLocalnetWalletBridge(w.seller.external, () => w.chain.now * 1000);
    const snapshots = [];
    const controller = new LocalnetController(w.config, {
      request: req => bridge.request(req), on: w.seller.external.on, removeListener: w.seller.external.removeListener,
    }, {
      store: memoryStore(),
      now: () => w.chain.now * 1000,
      connectRelay: connect,
      onSnapshot: snapshot => { snapshots.push(structuredClone(snapshot)); },
    });
    subtest.after(() => { bridge.dispose(); controller.dispose(); });
    assert.equal((await controller.dispatch({ type: 'profile.create', passphrase: PASS })).ok, true);
    const connectGrant = bridge.beginConnect();
    try {
      assert.equal((await controller.dispatch({ type: 'wallet.connect' })).ok, true);
    } finally {
      connectGrant();
    }
    await until(() => controller.snapshot().relay === 'open', 'isolated controller relay open');
    await until(() => isolatedHub.requests.length === 3, 'all 3 REQs open');
    return {
      isolatedHub, controller, snapshots, heldFrames,
      setHoldBroadcast: value => { holdBroadcast = value; },
      latest: () => snapshots.at(-1),
      adSubId: isolatedHub.requests.find(r => r[2]?.kinds?.includes(AD_KIND))[1],
      delSubId: isolatedHub.requests.find(r => r[2]?.kinds?.includes(DELETION_KIND))[1],
    };
  }

  await t.test('reordered [r1, del, r2] where r2 triggers entries.delete with deleted result emits immediately', async st => {
    const c = await spawnController(st);
    const orderId = 'a1'.repeat(32);
    const key = adKey(owner.publicKey, orderId);
    const T = w.chain.now;
    const r1 = await advert(orderId, 1, T, T + 1800);
    const del = await createDeletionEvent(signer, owner.publicKey, orderId, T - 5);
    const r2 = await advert(orderId, 2, T - 10, T + 1700);

    c.isolatedHub.broadcast(['EVENT', c.adSubId, r1]);
    await until(() => c.latest().ads.some(ad => ad.key === key), 'r1 emitted to snapshot');

    const emitsBeforeDel = c.snapshots.length;
    c.isolatedHub.broadcast(['EVENT', c.delSubId, del]);
    await new Promise(resolve => setImmediate(resolve));
    const emitsAfterDel = c.snapshots.length;
    assert.equal(c.latest().ads.some(ad => ad.key === key), true, 'newer r1 survives older deletion');

    const emitsBeforeR2 = c.snapshots.length;
    c.isolatedHub.broadcast(['EVENT', c.adSubId, r2]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(c.snapshots.length, emitsBeforeR2 + 1, 'reordered r2 deleting active r1 must emit immediately');
    assert.equal(c.latest().ads.some(ad => ad.key === key), false, 'emitted snapshot drops deleted offer immediately');
    assert.equal(c.controller.snapshot().ads.some(ad => ad.key === key), false);
    assert.equal(emitsAfterDel, emitsBeforeDel, 'non-mutating older deletion does not spuriously emit');
  });

  await t.test('expiry sweep(t) during stale-revision and deleted emits immediately and drops expired offers', async st => {
    const c = await spawnController(st);
    const orderExpiring1 = 'b1'.repeat(32);
    const orderExpiring2 = 'b2'.repeat(32);
    const orderStepping = 'b3'.repeat(32);
    const orderTomb = 'b4'.repeat(32);
    const keyExpiring1 = adKey(owner.publicKey, orderExpiring1);
    const keyExpiring2 = adKey(owner.publicKey, orderExpiring2);
    const keyStepping = adKey(owner.publicKey, orderStepping);
    const keyTomb = adKey(owner.publicKey, orderTomb);
    const T = w.chain.now;

    const short1 = await advert(orderExpiring1, 1, T, T + 10, '2000');
    const short2 = await advert(orderExpiring2, 1, T, T + 20, '2100');
    const r2 = await advert(orderStepping, 2, T, T + 1800, '3000');
    const r1 = await advert(orderStepping, 1, T + 10, T + 1800, '3000');
    const tombRev2 = await advert(orderTomb, 2, T, T + 1800, '3100');
    const tombDel = await createDeletionEvent(signer, owner.publicKey, orderTomb, T - 5);
    const tombRev1Old = await advert(orderTomb, 1, T - 10, T + 1800, '3100');

    c.isolatedHub.broadcast(['EVENT', c.adSubId, short1]);
    c.isolatedHub.broadcast(['EVENT', c.adSubId, short2]);
    c.isolatedHub.broadcast(['EVENT', c.adSubId, r2]);
    c.isolatedHub.broadcast(['EVENT', c.adSubId, tombRev2]);
    await until(() => c.latest().ads.some(ad => ad.key === keyExpiring1) &&
      c.latest().ads.some(ad => ad.key === keyExpiring2) &&
      c.latest().ads.some(ad => ad.key === keyStepping) &&
      c.latest().ads.some(ad => ad.key === keyTomb), 'all four ads emitted');
    c.isolatedHub.broadcast(['EVENT', c.delSubId, tombDel]);
    await new Promise(resolve => setImmediate(resolve));

    // Step 1: stale-revision triggers sweep(T + 10), expiring short1.
    w.chain.now = T + 10;
    const emitsBeforeStale = c.snapshots.length;
    c.isolatedHub.broadcast(['EVENT', c.adSubId, r1]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(c.snapshots.length, emitsBeforeStale + 1, 'stale-revision event that sweeps expired ad must emit');
    assert.equal(c.latest().ads.some(ad => ad.key === keyExpiring1), false, 'emitted snapshot drops short1 immediately');
    assert.equal(c.latest().ads.some(ad => ad.key === keyExpiring2), true, 'short2 still live');
    assert.equal(c.latest().ads.some(ad => ad.key === keyStepping), true, 'live offer remains in snapshot');

    // Step 2: reordered deleted event on orderTomb triggers sweep(T + 20) via line 286, expiring short2.
    w.chain.now = T + 20;
    const emitsBeforeDeletedSweep = c.snapshots.length;
    c.isolatedHub.broadcast(['EVENT', c.adSubId, tombRev1Old]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(c.snapshots.length, emitsBeforeDeletedSweep + 1, 'deleted event that sweeps expired ad must emit');
    assert.equal(c.latest().ads.some(ad => ad.key === keyExpiring2), false, 'emitted snapshot drops short2 immediately');
    assert.equal(c.latest().ads.some(ad => ad.key === keyTomb), true, 'surviving tombRev2 remains live');
  });

  await t.test('expiry sweep(t) during duplicate ad echo emits immediately and drops expired offers', async st => {
    const c = await spawnController(st);
    const orderExpiring = 'c1'.repeat(32);
    const keyExpiring = adKey(owner.publicKey, orderExpiring);
    const T = w.chain.now;

    const shortAd = await advert(orderExpiring, 1, T, T + 10, '4000');
    c.isolatedHub.broadcast(['EVENT', c.adSubId, shortAd]);
    await until(() => c.latest().ads.some(ad => ad.key === keyExpiring), 'shortAd emitted');

    // Publish controller's own ad while holding the relay's echo broadcast until shortAd expires.
    c.setHoldBroadcast(true);
    const publishRes = await c.controller.dispatch({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '5000', currency: 'USD' });
    assert.equal(publishRes.ok, true);
    c.setHoldBroadcast(false);
    const ownAd = c.latest().ads.find(ad => ad.own && ad.amountBaseUnits === '5000');
    assert.ok(ownAd, 'own ad emitted by dispatch');
    assert.equal(c.heldFrames.length, 1, 'relay holds one echo frame for ownAd');

    w.chain.now = T + 10;
    const emitsBeforeDup = c.snapshots.length;
    c.isolatedHub.broadcast(c.heldFrames.shift());
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(c.snapshots.length, emitsBeforeDup + 1, 'duplicate echo that sweeps expired ad must emit');
    assert.equal(c.latest().ads.some(ad => ad.key === keyExpiring), false, 'emitted snapshot drops expired ad immediately');
    assert.equal(c.latest().ads.some(ad => ad.key === ownAd.key), true, 'own live ad remains');
  });

  await t.test('no-op invalid, duplicate, stale-revision, deleted, redundant deletion, and secondary conflict do not spuriously emit', async st => {
    const c = await spawnController(st);
    const orderActive = 'd1'.repeat(32);
    const orderDeleted = 'd2'.repeat(32);
    const orderConflict = 'd3'.repeat(32);
    const orderUnknown = 'd4'.repeat(32);
    const T = w.chain.now;

    const activeRev2 = await advert(orderActive, 2, T, T + 1800, '6000');
    const activeRev1Stale = await advert(orderActive, 1, T, T + 1800, '6000');
    const delVictim = await advert(orderDeleted, 1, T, T + 1800, '7000');
    const delVictimReplayDistinctId = await advert(orderDeleted, 1, T, T + 1800, '7001');
    const delForVictim = await createDeletionEvent(signer, owner.publicKey, orderDeleted, T);
    const c1 = await advert(orderConflict, 1, T, T + 1800, '8000');
    const c2 = await advert(orderConflict, 1, T, T + 1800, '8001');
    const c3 = await advert(orderConflict, 1, T, T + 1800, '8002');

    // 5 setup events (well under POOL_LIMITS.burst = 20 so all 10 no-op events reach ingestBook).
    c.isolatedHub.broadcast(['EVENT', c.adSubId, activeRev2]);
    c.isolatedHub.broadcast(['EVENT', c.adSubId, delVictim]);
    c.isolatedHub.broadcast(['EVENT', c.adSubId, c1]);
    await until(() => c.latest().ads.some(ad => ad.key === adKey(owner.publicKey, orderActive)) &&
      c.latest().ads.some(ad => ad.key === adKey(owner.publicKey, orderDeleted)) &&
      c.latest().ads.some(ad => ad.key === adKey(owner.publicKey, orderConflict)), 'seed active/deleted/conflict');

    c.isolatedHub.broadcast(['EVENT', c.delSubId, delForVictim]);
    c.isolatedHub.broadcast(['EVENT', c.adSubId, c2]);
    await until(() => !c.latest().ads.some(ad => ad.key === adKey(owner.publicKey, orderDeleted)) &&
      !c.latest().ads.some(ad => ad.key === adKey(owner.publicKey, orderConflict)), 'delete and conflict settled');

    // Also hold own ad echo so we can test a no-op duplicate delivery without expiry.
    c.setHoldBroadcast(true);
    assert.equal((await c.controller.dispatch({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '9000', currency: 'USD' })).ok, true);
    c.setHoldBroadcast(false);
    const dupOwnEcho = c.heldFrames.shift();
    assert.ok(dupOwnEcho);

    const emitsBeforeNoops = c.snapshots.length;
    const eOnlyDeletion = await signer.signEvent({ kind: DELETION_KIND, created_at: T, tags: [['e', '0'.repeat(64)], ['k', String(AD_KIND)]], content: '' });
    const expiredAd = await advert('d5'.repeat(32), 1, T - 20, T - 1);
    const dupDelDistinctId = await signer.signEvent({
      kind: DELETION_KIND, created_at: T,
      tags: [['a', `${AD_KIND}:${owner.publicKey}:p2p-offramp:v1:${orderDeleted}`], ['k', String(AD_KIND)]], content: 'dup-id',
    });
    const unknownOrderDel = await createDeletionEvent(signer, owner.publicKey, orderUnknown, T);
    const olderActiveDel = await createDeletionEvent(signer, owner.publicKey, orderActive, T - 1);
    const conflictDel = await createDeletionEvent(signer, owner.publicKey, orderConflict, T);

    for (const [subId, event] of [
      [c.delSubId, eOnlyDeletion],
      [c.adSubId, expiredAd],
      [c.adSubId, dupOwnEcho[2]],
      [c.adSubId, activeRev1Stale],
      [c.adSubId, delVictimReplayDistinctId],
      [c.delSubId, dupDelDistinctId],
      [c.delSubId, unknownOrderDel],
      [c.delSubId, olderActiveDel],
      [c.adSubId, c3],
      [c.delSubId, conflictDel],
    ]) {
      c.isolatedHub.broadcast(['EVENT', subId, event]);
    }
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(c.snapshots.length, emitsBeforeNoops, 'no-op events must not produce spurious snapshot emits');
    assert.equal(c.controller.snapshot().relay, 'open', 'none of the well-formed no-op frames banned the relay');
  });
});
