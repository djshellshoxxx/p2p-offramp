import test from 'node:test';
import assert from 'node:assert/strict';
import { AD_KIND, createAdEvent, createDeletionEvent } from '../src/ad.ts';
import {
  auditGiftWrapBatch,
  auditGiftWrapMetadata,
  auditPublicAdMetadata,
  createMultiRelayCoordinator,
  NIP59_MAX_FUTURE_SKEW_SECONDS,
  NIP59_TIMESTAMP_WINDOW_SECONDS,
} from '../src/multi-relay.ts';
import {
  createGiftWrap,
  createLocalNobleNostrProvider,
  createRelayEventCrypto,
  createSeal,
  createUnsignedEvent,
  signEvent,
} from '../../nostr-crypto/index.ts';

const NOW = 1_800_000_000;
const ORDER = 'a'.repeat(64);
const provider = createLocalNobleNostrProvider();

async function makeParty() {
  const pair = await provider.generate();
  const crypto = await createRelayEventCrypto(provider, pair.secretKey);
  return {
    ...pair,
    crypto,
    dispose() {
      crypto.dispose();
      pair.secretKey.fill(0);
    },
  };
}

function validAdPayload(maker, overrides = {}) {
  return {
    app: 'p2p-offramp',
    v: 1,
    orderId: ORDER,
    revision: 1,
    networkId: 'eip155:8453',
    assetId: 'erc20:usdc',
    amountMin: '10000000',
    amountMax: '500000000',
    currency: 'EUR',
    railClass: 'bank-transfer',
    expiresAtSeconds: String(NOW + 1800),
    maker,
    ...overrides,
  };
}

test('reconciles event visibility, deduplication, EOSE markers and cross-relay NIP-09 tombstones', async () => {
  const alice = await makeParty();
  const mallory = await makeParty();
  try {
    const coord = createMultiRelayCoordinator({
      relays: ['relay-a', 'relay-b', 'relay-c'],
      verifier: alice.crypto,
      nowSeconds: () => NOW,
    });
    const ad1 = await createAdEvent(alice.crypto, validAdPayload(alice.publicKey, { orderId: '11'.repeat(32) }), NOW);
    const ad2 = await createAdEvent(alice.crypto, validAdPayload(alice.publicKey, { orderId: '22'.repeat(32) }), NOW + 1);

    // ad1 seen on relay-a and relay-b (deduplicated), missing on relay-c; ad2 seen on all three.
    const r1 = coord.observeEvent('relay-a', ad1, 'sub-1');
    assert.equal(r1.ok, true);
    assert.equal(r1.disposition, 'new');

    const r1Dup = coord.observeEvent('relay-b', ad1, 'sub-1');
    assert.equal(r1Dup.ok, true);
    assert.equal(r1Dup.disposition, 'duplicate');
    assert.deepEqual(r1Dup.seenOnRelays, ['relay-a', 'relay-b']);

    for (const relayId of ['relay-a', 'relay-b', 'relay-c']) {
      assert.equal(coord.observeEvent(relayId, ad2, 'sub-1').ok, true);
    }

    // EOSE reconciliation detects ad1 visibility divergence across EOSE-complete relays.
    const eoseA = coord.observeEose('relay-a', 'sub-1');
    assert.equal(eoseA.ok, true);
    assert.equal(eoseA.value.allHealthyEose, false);
    assert.deepEqual(eoseA.value.pendingRelays, ['relay-b', 'relay-c']);

    coord.observeEose('relay-b', 'sub-1');
    const eoseAll = coord.observeEose('relay-c', 'sub-1');
    assert.equal(eoseAll.ok, true);
    assert.equal(eoseAll.value.allHealthyEose, true);
    assert.deepEqual(eoseAll.value.eoseRelays, ['relay-a', 'relay-b', 'relay-c']);
    assert.deepEqual(eoseAll.value.divergentEvents, [
      { eventId: ad1.id, seenOnRelays: ['relay-a', 'relay-b'], missingFromEoseRelays: ['relay-c'] },
    ]);

    // Third-party forged deletion by Mallory MUST NOT tombstone Alice's advert.
    const forgedDel = await signEvent({
      kind: 5,
      created_at: NOW + 10,
      tags: [['a', `${AD_KIND}:${alice.publicKey}:p2p-offramp:v1:${'11'.repeat(32)}`], ['k', String(AD_KIND)]],
      content: '',
    }, mallory.secretKey, provider);
    const badDel = coord.observeEvent('relay-a', forgedDel, 'sub-1');
    assert.equal(badDel.ok, false);
    assert.equal(badDel.reason, 'invalid-event');
    assert.equal(coord.isTombstoned(alice.publicKey, '11'.repeat(32), NOW), false);

    // Authentic same-author NIP-09 deletion on relay-a tombstones ad1 globally across all relays.
    const del = await createDeletionEvent(alice.crypto, alice.publicKey, '11'.repeat(32), NOW + 10);
    const delRes = coord.observeEvent('relay-a', del, 'sub-1');
    assert.equal(delRes.ok, true);
    assert.equal(coord.isTombstoned(alice.publicKey, '11'.repeat(32), NOW), true);
    assert.equal(coord.getEventConsistency(ad1.id).tombstoned, true);
    assert.equal(coord.getEventConsistency(ad1.id).deletedByEventId, del.id);

    // Lagging relay-c replaying the deleted advert still observes it as tombstoned/deleted.
    const replayDeleted = coord.observeEvent('relay-c', ad1, 'sub-1');
    assert.equal(replayDeleted.ok, true);
    assert.equal(replayDeleted.disposition, 'deleted');
    assert.equal(replayDeleted.tombstoned, true);

    const subState = coord.getSubscriptionState('sub-1');
    assert.ok(subState.tombstonedEventIds.includes(ad1.id));
    assert.ok(!subState.visibleEventIds.includes(ad1.id));
    assert.ok(subState.visibleEventIds.includes(ad2.id));
  } finally {
    alice.dispose();
    mallory.dispose();
  }
});

test('detects partial publication divergence and prioritizes healthy relays during failover', async () => {
  const alice = await makeParty();
  try {
    const coord = createMultiRelayCoordinator({
      relays: ['relay-a', 'relay-b', 'relay-c', 'relay-d'],
      verifier: alice.crypto,
      nowSeconds: () => NOW,
    });
    const evId1 = 'aa'.repeat(32);
    const evId2 = 'bb'.repeat(32);
    const evId3 = 'cc'.repeat(32);

    // Partial divergence: accepted on relay-a & relay-c, unknown on relay-b, rejected on relay-d.
    const p1 = coord.recordPublishOutcomes(evId1, [
      { eventId: evId1, relayId: 'relay-a', status: 'accepted' },
      { eventId: evId1, relayId: 'relay-b', status: 'unknown' },
      { eventId: evId1, relayId: 'relay-c', status: 'accepted' },
      { eventId: evId1, relayId: 'relay-d', status: 'rejected' },
    ], 10_000);
    assert.equal(p1.ok, true);
    assert.equal(p1.value.status, 'partial-divergence');
    assert.equal(p1.value.divergent, true);
    assert.equal(p1.value.divergenceDetail.acceptedAndUnknown, true);
    assert.equal(p1.value.divergenceDetail.acceptedAndRejected, true);
    assert.deepEqual(p1.value.acceptedRelays, ['relay-a', 'relay-c']);
    assert.deepEqual(p1.value.retryCandidateRelays, ['relay-b', 'relay-d']);
    assert.equal(p1.value.needsManualRetry, true);
    assert.equal(p1.value.independentEscrowRecoveryAvailable, true);

    // Rejected on relay-a + unknown on relay-b -> aggregate 'unknown' AND divergent: true!
    const p2 = coord.recordPublishOutcomes(evId2, [
      { eventId: evId2, relayId: 'relay-a', status: 'rejected' },
      { eventId: evId2, relayId: 'relay-b', status: 'unknown' },
      { eventId: evId2, relayId: 'relay-c', status: 'rejected' },
      { eventId: evId2, relayId: 'relay-d', status: 'rejected' },
    ], 11_000);
    assert.equal(p2.value.status, 'unknown');
    assert.equal(p2.value.divergent, true);
    assert.equal(p2.value.divergenceDetail.rejectedAndUnknown, true);

    // All rejected -> 'rejected-all', divergent: false.
    const p3 = coord.recordPublishOutcomes(evId3, [
      { eventId: evId3, relayId: 'relay-a', status: 'rejected' },
      { eventId: evId3, relayId: 'relay-b', status: 'rejected' },
      { eventId: evId3, relayId: 'relay-c', status: 'rejected' },
      { eventId: evId3, relayId: 'relay-d', status: 'rejected' },
    ], 12_000);
    assert.equal(p3.value.status, 'rejected-all');
    assert.equal(p3.value.divergent, false);

    // Retrying evId1 on remaining relays heals divergence cleanly to 'accepted-all'.
    const healed = coord.recordPublishOutcomes(evId1, [
      { eventId: evId1, relayId: 'relay-b', status: 'accepted' },
      { eventId: evId1, relayId: 'relay-d', status: 'accepted' },
    ], 15_000);
    assert.equal(healed.value.status, 'accepted-all');
    assert.equal(healed.value.divergent, false);
    assert.equal(healed.value.needsManualRetry, false);

    // Failover prioritization ranks healthy open low-latency relays first and excludes banned/failed relays.
    coord.updateRelayHealth('relay-a', { state: 'open', failures: 0, penalty: 0, latencyMs: 120 });
    coord.updateRelayHealth('relay-b', { state: 'banned', failures: 1, penalty: 10, latencyMs: 20 });
    coord.updateRelayHealth('relay-c', { state: 'open', failures: 0, penalty: 0, latencyMs: 40 });
    coord.updateRelayHealth('relay-d', { state: 'idle', failures: 0, penalty: 0, latencyMs: 80 });

    const plan = coord.prioritizeRelays({ primaryCount: 2 });
    assert.equal(plan.authority, 'relay-discovery-only');
    assert.equal(plan.independentEscrowRecoveryAvailable, true);
    assert.equal(plan.degraded, true);
    assert.deepEqual(plan.primaryRelays, ['relay-c', 'relay-a']);
    assert.deepEqual(plan.fallbackRelays, ['relay-d']);
    assert.deepEqual(plan.excludedRelays, ['relay-b']);
    assert.ok(!plan.primaryRelays.includes('relay-b') && !plan.fallbackRelays.includes('relay-b'));
  } finally {
    alice.dispose();
  }
});

test('enforces metadata-minimization checks on public adverts (rejects wallet addresses, bank details, PII, URLs, and price/terms leaks)', async () => {
  const alice = await makeParty();
  try {
    const cleanAd = await createAdEvent(alice.crypto, validAdPayload(alice.publicKey), NOW);
    const cleanAudit = auditPublicAdMetadata(cleanAd);
    assert.equal(cleanAudit.ok, true);
    assert.equal(cleanAudit.authority, 'relay-discovery-only');

    // Wallet address leaks (EVM, BTC bech32, Solana base58, Nostr npub)
    for (const badAsset of [
      'erc20:0x1234567890abcdef1234567890abcdef12345678',
      'btc:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq',
      'spl:7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
      'npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqz6762v',
    ]) {
      const leak = auditPublicAdMetadata(validAdPayload(alice.publicKey, { assetId: badAsset }));
      assert.equal(leak.ok, false, badAsset);
      assert.ok(leak.violations.includes('embedded-wallet-address'), `${badAsset}: ${JSON.stringify(leak.violations)}`);
    }

    // Bank details, IBAN, payment apps, card PAN
    for (const leakObj of [
      { ...validAdPayload(alice.publicKey), iban: 'DE89370400440532013000' },
      { ...validAdPayload(alice.publicKey), bank_name: 'Example Bank', routing: '021000021' },
      { ...validAdPayload(alice.publicKey), memo: 'Interac e-transfer' },
      validAdPayload(alice.publicKey, { assetId: 'DE89370400440532013000' }),
    ]) {
      const res = auditPublicAdMetadata(leakObj);
      assert.equal(res.ok, false);
      assert.ok(res.violations.includes('embedded-bank-details'), JSON.stringify(res.violations));
    }

    // PII, URLs/handles, and price/termsDigest leaks
    const piiRes = auditPublicAdMetadata({ ...validAdPayload(alice.publicKey), email: 'alice@example.com', phone: '+1-555-867-5309', location: 'Toronto' });
    assert.equal(piiRes.ok, false);
    assert.ok(piiRes.violations.includes('embedded-pii'));

    const contactRes = auditPublicAdMetadata({ ...validAdPayload(alice.publicKey), contact: 'https://t.me/alice_trader' });
    assert.equal(contactRes.ok, false);
    assert.ok(contactRes.violations.includes('embedded-url-or-contact'));

    const termsRes = auditPublicAdMetadata({ ...validAdPayload(alice.publicKey), price: '1.03', termsDigest: 'cc'.repeat(32) });
    assert.equal(termsRes.ok, false);
    assert.ok(termsRes.violations.includes('embedded-price-or-terms'));

    // Signed event with leaking extra tag is rejected by coordinator and penalizes the relay.
    const leakyEvent = await signEvent({
      kind: AD_KIND,
      created_at: NOW,
      tags: [
        ['d', `p2p-offramp:v1:${ORDER}`],
        ['t', 'p2p-offramp-ad-v1'],
        ['expiration', String(NOW + 1800)],
        ['payout', '0x1234567890abcdef1234567890abcdef12345678'],
      ],
      content: cleanAd.content,
    }, alice.secretKey, provider);
    const coord = createMultiRelayCoordinator({ relays: ['relay-a'], verifier: alice.crypto, nowSeconds: () => NOW });
    const ingested = coord.observeEvent('relay-a', leakyEvent, 'sub-ads');
    assert.equal(ingested.ok, false);
    assert.equal(ingested.reason, 'metadata-violation');
    assert.ok(ingested.violations.includes('extra-or-invalid-tags'));
    assert.ok(ingested.violations.includes('embedded-wallet-address'));
    assert.equal(coord.getEventConsistency(leakyEvent.id), null);
  } finally {
    alice.dispose();
  }
});

test('verifies NIP-59 gift-wrap timestamp randomization and ephemeral key uniqueness', async () => {
  const alice = await makeParty();
  const bob = await makeParty();
  try {
    // Generate 6 real NIP-59 gift wraps via packages/nostr-crypto.
    const wraps = [];
    for (let i = 0; i < 6; i++) {
      const rumor = createUnsignedEvent(alice.publicKey, {
        kind: 14,
        created_at: NOW,
        tags: [['p', bob.publicKey]],
        content: `message-${i}`,
      });
      const seal = await createSeal(rumor, alice.secretKey, bob.publicKey, provider, NOW);
      wraps.push(await createGiftWrap(seal, bob.publicKey, provider, NOW));
    }

    const batch = auditGiftWrapBatch(wraps, {
      nowSeconds: NOW,
      verifier: alice.crypto,
      expectedRecipient: bob.publicKey,
      forbiddenPubkeys: [alice.publicKey, bob.publicKey],
    });
    assert.equal(batch.ok, true, JSON.stringify(batch.violations));
    assert.equal(batch.distinctEventIds, 6);
    assert.equal(batch.distinctEphemeralPubkeys, 6);
    assert.deepEqual(batch.reusedEphemeralPubkeys, []);
    assert.ok(batch.timestampSpreadSeconds > 0);

    // Reused ephemeral pubkey across 2 distinct wraps MUST be caught by batch audit AND coordinator.
    const eph = await makeParty();
    try {
      const w1 = await signEvent({ kind: 1059, created_at: NOW - 1000, tags: [['p', bob.publicKey]], content: 'enc-1' }, eph.secretKey, provider);
      const w2 = await signEvent({ kind: 1059, created_at: NOW - 2000, tags: [['p', bob.publicKey]], content: 'enc-2' }, eph.secretKey, provider);
      const reusedBatch = auditGiftWrapBatch([w1, w2], { nowSeconds: NOW, verifier: alice.crypto });
      assert.equal(reusedBatch.ok, false);
      assert.ok(reusedBatch.violations.includes('reused-ephemeral-pubkey'));
      assert.deepEqual(reusedBatch.reusedEphemeralPubkeys, [eph.publicKey]);

      const coord = createMultiRelayCoordinator({
        relays: ['relay-a', 'relay-b'],
        verifier: alice.crypto,
        nowSeconds: () => NOW,
        staticParticipantPubkeys: [alice.publicKey, bob.publicKey],
      });
      assert.equal(coord.observeEvent('relay-a', w1).ok, true);
      // Exact duplicate w1 on relay-b is allowed (same event ID).
      assert.equal(coord.observeEvent('relay-b', w1).disposition, 'duplicate');
      // Distinct wrap w2 reusing the same ephemeral pubkey is rejected!
      const reusedObs = coord.observeEvent('relay-b', w2);
      assert.equal(reusedObs.ok, false);
      assert.equal(reusedObs.reason, 'gift-wrap-violation');
      assert.ok(reusedObs.violations.includes('reused-ephemeral-pubkey'));

      // Static sender key used as outer wrap key -> static-key-leak.
      const staticLeak = await signEvent({ kind: 1059, created_at: NOW - 500, tags: [['p', bob.publicKey]], content: 'enc' }, alice.secretKey, provider);
      const staticRes = auditGiftWrapMetadata(staticLeak, { nowSeconds: NOW, forbiddenPubkeys: [alice.publicKey, bob.publicKey] });
      assert.equal(staticRes.ok, false);
      assert.ok(staticRes.violations.includes('static-key-leak'));

      // Future-skewed, too-old, extra tags, and kind 4 (NIP-04).
      const futureWrap = await signEvent({ kind: 1059, created_at: NOW + NIP59_MAX_FUTURE_SKEW_SECONDS + 1, tags: [['p', bob.publicKey]], content: 'enc' }, eph.secretKey, provider);
      assert.ok(auditGiftWrapMetadata(futureWrap, { nowSeconds: NOW }).violations.includes('timestamp-future-skew'));

      const oldWrap = await signEvent({ kind: 1059, created_at: NOW - NIP59_TIMESTAMP_WINDOW_SECONDS - NIP59_MAX_FUTURE_SKEW_SECONDS - 1, tags: [['p', bob.publicKey]], content: 'enc' }, eph.secretKey, provider);
      assert.ok(auditGiftWrapMetadata(oldWrap, { nowSeconds: NOW }).violations.includes('timestamp-too-old'));

      const taggedWrap = await signEvent({ kind: 1059, created_at: NOW - 10, tags: [['p', bob.publicKey], ['trade', ORDER]], content: 'enc' }, eph.secretKey, provider);
      assert.ok(auditGiftWrapMetadata(taggedWrap, { nowSeconds: NOW }).violations.includes('excessive-wrap-tags'));

      const nip04 = { ...w1, kind: 4 };
      assert.ok(auditGiftWrapMetadata(nip04, { nowSeconds: NOW }).violations.includes('invalid-kind'));

      // Unrandomized timestamps across 3 distinct ephemeral wraps -> flagged 'unrandomized-timestamps'.
      const e1 = await makeParty();
      const e2 = await makeParty();
      const e3 = await makeParty();
      try {
        const unrand = await Promise.all([e1, e2, e3].map((p, idx) => signEvent({
          kind: 1059, created_at: NOW, tags: [['p', bob.publicKey]], content: `c${idx}`,
        }, p.secretKey, provider)));
        const unrandAudit = auditGiftWrapBatch(unrand, { nowSeconds: NOW });
        assert.equal(unrandAudit.ok, false);
        assert.ok(unrandAudit.violations.includes('unrandomized-timestamps'));
      } finally {
        e1.dispose();
        e2.dispose();
        e3.dispose();
      }
    } finally {
      eph.dispose();
    }
  } finally {
    alice.dispose();
    bob.dispose();
  }
});
