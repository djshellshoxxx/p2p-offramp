import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdEvent, createDeletionEvent } from '../src/ad.ts';
import { encodeEvent } from '../src/nip01.ts';
import { createRetransmitStore, RETRANSMIT_LIMITS } from '../src/retransmit.ts';
import {
  createGiftWrap,
  createLocalNobleNostrProvider,
  createRelayEventCrypto,
  createSeal,
  createUnsignedEvent,
} from '../../nostr-crypto/index.ts';

const NOW_SEC = 1_800_000_000;
const NOW_MS = NOW_SEC * 1000;
const ORDER = 'a'.repeat(64);
const provider = createLocalNobleNostrProvider();

const ok = res => { assert.equal(res.ok, true, JSON.stringify(res)); return res.value; };
const err = (res, code) => { assert.equal(res.ok, false, 'expected failure'); assert.equal(res.error, code); };

async function makeSigners() {
  const alice = await provider.generate();
  const bob = await provider.generate();
  const aliceCrypto = await createRelayEventCrypto(provider, alice.secretKey);
  return {
    alice,
    bob,
    aliceCrypto,
    dispose() {
      aliceCrypto.dispose();
      alice.secretKey.fill(0);
      bob.secretKey.fill(0);
    },
  };
}

async function makeAd(crypto, orderId = ORDER, revision = 1) {
  return createAdEvent(crypto, {
    app: 'p2p-offramp',
    v: 1,
    orderId,
    revision,
    networkId: 'eip155:8453',
    assetId: 'erc20:usdc',
    amountMin: '10000000',
    amountMax: '500000000',
    currency: 'EUR',
    railClass: 'bank-transfer',
    expiresAtSeconds: String(NOW_SEC + 1800),
    maker: crypto.pubkey,
  }, NOW_SEC);
}

async function makeWrap(sender, recipientPub, content) {
  const rumor = createUnsignedEvent(sender.publicKey, {
    kind: 14,
    created_at: NOW_SEC,
    tags: [['p', recipientPub]],
    content,
  });
  const seal = await createSeal(rumor, sender.secretKey, recipientPub, provider, NOW_SEC);
  return createGiftWrap(seal, recipientPub, provider, NOW_SEC);
}

test('supports adverts, NIP-09 deletions, private negotiation wraps, and chat wraps while enforcing byte-identical immutability', async () => {
  const s = await makeSigners();
  try {
    const store = ok(createRetransmitStore({ verifier: s.aliceCrypto, maxRetriesPerEvent: 3, minRetryIntervalMs: 5000 }));
    const advert = await makeAd(s.aliceCrypto);
    const deletion = await createDeletionEvent(s.aliceCrypto, s.aliceCrypto.pubkey, ORDER, NOW_SEC + 1);
    const offerWrap = await makeWrap(s.alice, s.bob.publicKey, '{"type":"offer","amount":"100"}');
    const acceptWrap = await makeWrap(s.alice, s.bob.publicKey, '{"type":"accept","orderId":"' + ORDER + '"}');
    const cancelWrap = await makeWrap(s.alice, s.bob.publicKey, '{"type":"cancel","orderId":"' + ORDER + '"}');
    const chatWrap = await makeWrap(s.alice, s.bob.publicKey, '{"kind":"text","body":"hello"}');

    const cases = [
      ['advert', advert],
      ['deletion', deletion],
      ['negotiation-offer', offerWrap],
      ['negotiation-accept', acceptWrap],
      ['negotiation-cancel', cancelWrap],
      ['chat-wrap', chatWrap],
    ];

    for (const [category, event] of cases) {
      const mutableClone = structuredClone(event);
      const originalFrame = encodeEvent(event);
      const reg = ok(store.register({
        event: mutableClone,
        category,
        relayIds: ['relay-a', 'relay-b'],
        registeredAtMs: NOW_MS,
        initialOutcomes: [
          { eventId: event.id, relayId: 'relay-a', status: 'accepted' },
          { eventId: event.id, relayId: 'relay-b', status: 'unknown' },
        ],
      }));
      assert.equal(reg.duplicate, false);
      assert.equal(reg.entry.canonicalFrame, originalFrame);
      assert.equal(reg.entry.authority, 'relay-discovery-only');
      assert.equal(reg.entry.independentEscrowRecoveryAvailable, true);

      // Mutate caller's input after registration — stored event must remain completely unaffected.
      mutableClone.content = 'MUTATED';
      mutableClone.tags[0][0] = 'x';

      let deliveredFrame = null;
      let deliveredTargets = null;
      const receipt = ok(await store.triggerRetry(event.id, {
        manualTrigger: true,
        nowMs: NOW_MS + 5000,
        expectedEventId: event.id,
        async publish(ev, targets) {
          assert.ok(Object.isFrozen(ev));
          assert.ok(Object.isFrozen(ev.tags));
          assert.throws(() => { ev.content = 'tamper'; }, TypeError);
          deliveredFrame = encodeEvent(ev);
          deliveredTargets = [...targets];
          return targets.map(relayId => ({ eventId: ev.id, relayId, status: 'accepted' }));
        },
      }));

      assert.equal(deliveredFrame, originalFrame, `${category}: retried wire frame must be byte-identical`);
      assert.deepEqual(deliveredTargets, ['relay-b'], 'only non-accepted relay is retried');
      assert.equal(receipt.byteIdenticalVerified, true);
      assert.equal(receipt.canonicalFrame, originalFrame);
      assert.equal(receipt.retryNumber, 1);
      assert.equal(receipt.retriesRemaining, 2);

      // Once all relays accepted, further manual retries are refused cleanly.
      err(await store.triggerRetry(event.id, {
        manualTrigger: true,
        nowMs: NOW_MS + 15_000,
        async publish() { assert.fail('must not publish once accepted'); },
      }), 'ALREADY_ACCEPTED');
    }

    // Category/kind mismatches and forged events are refused.
    err(store.register({ event: advert, category: 'chat-wrap', relayIds: ['relay-a'], registeredAtMs: NOW_MS }), 'INVALID_EVENT');
    err(store.register({ event: chatWrap, category: 'advert', relayIds: ['relay-a'], registeredAtMs: NOW_MS }), 'INVALID_EVENT');
    err(store.register({ event: { ...advert, kind: 4 }, category: 'chat-wrap', relayIds: ['relay-a'], registeredAtMs: NOW_MS }), 'INVALID_EVENT');
    err(store.register({ event: { ...advert, sig: '0'.repeat(128) }, category: 'advert', relayIds: ['relay-a'], registeredAtMs: NOW_MS }), 'INTEGRITY_FAILURE');
  } finally {
    s.dispose();
  }
});

test('enforces explicit manual trigger, per-event retry cap, cooldown, TTL expiration, pre-retry verification and in-flight lock', async () => {
  const s = await makeSigners();
  try {
    let verifyCalls = 0;
    let allowVerify = true;
    const verifier = {
      verifyEvent(ev) {
        verifyCalls++;
        return allowVerify && s.aliceCrypto.verifyEvent(ev);
      },
    };
    const store = ok(createRetransmitStore({ verifier, maxRetriesPerEvent: 2, minRetryIntervalMs: 1000, defaultTtlMs: 10_000 }));
    const ad = await makeAd(s.aliceCrypto);
    ok(store.register({
      event: ad,
      category: 'advert',
      relayIds: ['relay-a', 'relay-b'],
      registeredAtMs: NOW_MS,
      initialOutcomes: [
        { eventId: ad.id, relayId: 'relay-a', status: 'unknown' },
        { eventId: ad.id, relayId: 'relay-b', status: 'rejected' },
      ],
    }));

    // Idempotent duplicate registration returns duplicate: true without altering state.
    const dup = ok(store.register({ event: ad, category: 'advert', relayIds: ['relay-a'], registeredAtMs: NOW_MS + 100 }));
    assert.equal(dup.duplicate, true);

    // Refuses retry without explicit manualTrigger: true (ZERO automatic resubmission).
    err(await store.triggerRetry(ad.id, { manualTrigger: false, nowMs: NOW_MS + 1000, async publish() { return []; } }), 'MANUAL_TRIGGER_REQUIRED');
    err(await store.triggerRetry(ad.id, { nowMs: NOW_MS + 1000, async publish() { return []; } }), 'MANUAL_TRIGGER_REQUIRED');

    // Cooldown enforced before registeredAtMs + minRetryIntervalMs.
    assert.equal(ok(store.canRetry(ad.id, NOW_MS + 999)).reason, 'cooldown-active');
    err(await store.triggerRetry(ad.id, { manualTrigger: true, nowMs: NOW_MS + 999, async publish() { return []; } }), 'COOLDOWN_ACTIVE');

    // Pre-retry verification runs before EVERY retry and blocks publish if verifier fails.
    const callsBefore = verifyCalls;
    allowVerify = false;
    let publishCount = 0;
    err(await store.triggerRetry(ad.id, {
      manualTrigger: true,
      nowMs: NOW_MS + 1000,
      async publish() { publishCount++; return []; },
    }), 'INTEGRITY_FAILURE');
    assert.equal(verifyCalls, callsBefore + 1);
    assert.equal(publishCount, 0);
    allowVerify = true;

    // Concurrent retry while in-flight is rejected with IN_FLIGHT; publisher throw settles relays to 'unknown'.
    let releasePublish;
    const inflightPromise = store.triggerRetry(ad.id, {
      manualTrigger: true,
      nowMs: NOW_MS + 1000,
      publish: () => new Promise((_, reject) => { releasePublish = () => reject(new Error('socket closed')); }),
    });
    assert.equal(ok(store.canRetry(ad.id, NOW_MS + 1000)).reason, 'in-flight');
    err(await store.triggerRetry(ad.id, { manualTrigger: true, nowMs: NOW_MS + 2000, async publish() { return []; } }), 'IN_FLIGHT');
    err(store.remove(ad.id), 'IN_FLIGHT');
    releasePublish();
    err(await inflightPromise, 'PUBLISH_FAILED');

    const afterFail = ok(store.get(ad.id, NOW_MS + 1500));
    assert.equal(afterFail.retriesUsed, 1);
    assert.deepEqual(afterFail.relays.map(r => [r.relayId, r.attempts, r.lastOutcome]), [
      ['relay-a', 2, 'unknown'],
      ['relay-b', 2, 'unknown'],
    ]);

    // Retry #2 hits maxRetriesPerEvent (2); retry #3 is blocked by RETRY_CAP_REACHED.
    ok(await store.triggerRetry(ad.id, {
      manualTrigger: true,
      nowMs: NOW_MS + 2500,
      async publish(ev, targets) { return targets.map(relayId => ({ eventId: ev.id, relayId, status: 'rejected' })); },
    }));
    assert.equal(ok(store.canRetry(ad.id, NOW_MS + 5000)).reason, 'retry-cap-reached');
    err(await store.triggerRetry(ad.id, { manualTrigger: true, nowMs: NOW_MS + 5000, async publish() { return []; } }), 'RETRY_CAP_REACHED');

    // Past TTL -> EXPIRED.
    const ad2 = await makeAd(s.aliceCrypto, 'b'.repeat(64));
    ok(store.register({ event: ad2, category: 'advert', relayIds: ['relay-a'], registeredAtMs: NOW_MS, ttlMs: 4000 }));
    assert.equal(ok(store.canRetry(ad2.id, NOW_MS + 4000)).reason, 'expired');
    err(await store.triggerRetry(ad2.id, { manualTrigger: true, nowMs: NOW_MS + 4000, async publish() { return []; } }), 'EXPIRED');
  } finally {
    s.dispose();
  }
});

test('enforces total entry count cap and total UTF-8 byte memory cap, reclaiming expired entries cleanly', async () => {
  const s = await makeSigners();
  try {
    const ad1 = await makeAd(s.aliceCrypto, '1'.repeat(64));
    const ad2 = await makeAd(s.aliceCrypto, '2'.repeat(64));
    const ad3 = await makeAd(s.aliceCrypto, '3'.repeat(64));
    const ad1Bytes = new TextEncoder().encode(encodeEvent(ad1)).byteLength;

    // Entry count cap = 2
    const countStore = ok(createRetransmitStore({ verifier: s.aliceCrypto, maxEntries: 2 }));
    ok(countStore.register({ event: ad1, category: 'advert', relayIds: ['relay-a'], registeredAtMs: NOW_MS, ttlMs: 5000 }));
    ok(countStore.register({ event: ad2, category: 'advert', relayIds: ['relay-a'], registeredAtMs: NOW_MS, ttlMs: 10_000 }));
    err(countStore.register({ event: ad3, category: 'advert', relayIds: ['relay-a'], registeredAtMs: NOW_MS + 1000, ttlMs: 5000 }), 'LIMIT_EXCEEDED');

    // Once ad1 expires at NOW_MS + 5000, registering ad3 reclaims expired ad1 automatically.
    ok(countStore.register({ event: ad3, category: 'advert', relayIds: ['relay-a'], registeredAtMs: NOW_MS + 5000, ttlMs: 5000 }));
    assert.equal(countStore.size, 2);
    err(countStore.get(ad1.id, NOW_MS + 5000), 'NOT_FOUND');

    // Byte cap = 1.5x single ad -> second ad refused until first expires or is removed.
    const byteStore = ok(createRetransmitStore({ verifier: s.aliceCrypto, maxEntries: 10, maxTotalBytes: Math.floor(ad1Bytes * 1.5) }));
    ok(byteStore.register({ event: ad1, category: 'advert', relayIds: ['relay-a'], registeredAtMs: NOW_MS, ttlMs: 5000 }));
    assert.equal(byteStore.totalBytes, ad1Bytes);
    err(byteStore.register({ event: ad2, category: 'advert', relayIds: ['relay-a'], registeredAtMs: NOW_MS + 1000, ttlMs: 5000 }), 'LIMIT_EXCEEDED');

    const pruned = ok(byteStore.pruneExpired(NOW_MS + 5000));
    assert.deepEqual(pruned, { removedCount: 1, reclaimedBytes: ad1Bytes });
    assert.equal(byteStore.size, 0);
    assert.equal(byteStore.totalBytes, 0);

    // Invalid store configurations fail closed.
    err(createRetransmitStore({ verifier: s.aliceCrypto, maxEntries: RETRANSMIT_LIMITS.maxEntries + 1 }), 'INVALID_INPUT');
    err(createRetransmitStore({ verifier: s.aliceCrypto, maxTotalBytes: 0 }), 'INVALID_INPUT');
    err(createRetransmitStore({ verifier: s.aliceCrypto, maxRetriesPerEvent: 0 }), 'INVALID_INPUT');
  } finally {
    s.dispose();
  }
});
