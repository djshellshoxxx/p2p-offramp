import test from 'node:test';
import assert from 'node:assert/strict';
import * as ntNip44 from 'nostr-tools/nip44';
import * as ntNip59 from 'nostr-tools/nip59';
import { getPublicKey as ntGetPublicKey } from 'nostr-tools/pure';
import { createLocalNobleNostrProvider } from '../src/provider.ts';
import * as ev from '../src/event.ts';
import * as nip44 from '../src/nip44.ts';
import * as nip59 from '../src/nip59.ts';
import * as nip17 from '../src/nip17.ts';
import { decodeMessage, encodeMessage, buildOrderedTranscript } from '../../messaging/index.ts';

const provider = createLocalNobleNostrProvider();
const NOW = Math.floor(Date.now() / 1000);
const binding = Object.freeze({
  chain: 'evm',
  networkId: 'eip155:8453',
  deploymentId: 'escrow-v1',
  tradeId: 'ab'.repeat(32),
});

const ok = res => { assert.equal(res.ok, true, JSON.stringify(res)); return res.value; };
const err = (res, code) => { assert.equal(res.ok, false, 'expected failure'); assert.equal(res.error.code, code); };
const cryptoErr = expected => error => { assert.equal(error?.name, 'NostrCryptoError', String(error)); assert.equal(error.code, expected); return true; };

async function makeParty() {
  const pair = await provider.generate();
  return { secret: pair.secretKey, pub: pair.publicKey };
}

function flipBase64Byte(payload, byteOffset) {
  const buf = Buffer.from(payload, 'base64');
  buf[byteOffset] ^= 0x01;
  return buf.toString('base64');
}

test('bidirectional NIP-44 and NIP-17/NIP-59 round-trip interoperability with nostr-tools 2.25.2', async () => {
  const alice = await makeParty();
  const bob = await makeParty();
  try {
    assert.equal(alice.pub, ntGetPublicKey(alice.secret));
    assert.equal(bob.pub, ntGetPublicKey(bob.secret));

    // 1. NIP-44 conversation key & ciphertext interop across padding boundaries and Unicode.
    const ckRepo = nip44.getConversationKey(alice.secret, bob.pub);
    const ckNt = ntNip44.v2.utils.getConversationKey(alice.secret, bob.pub);
    assert.deepEqual(Buffer.from(ckRepo), Buffer.from(ckNt));

    for (const plaintext of ['a', 'x'.repeat(32), 'y'.repeat(33), 'z'.repeat(257), 'héllo 🌍 שלום مرحبا', 'q'.repeat(1024)]) {
      const fromRepo = nip44.encrypt(plaintext, ckRepo);
      assert.equal(ntNip44.v2.decrypt(fromRepo, ckNt), plaintext);
      const fromNt = ntNip44.v2.encrypt(plaintext, ckNt);
      assert.equal(nip44.decrypt(fromNt, ckRepo), plaintext);
    }

    // 2. NIP-17/NIP-59 outbound (repo -> nostr-tools unwrap) and inbound (nostr-tools wrap -> repo receive).
    const participants = [alice.pub, bob.pub];
    const aliceChat = ok(nip17.createTradeChat({ binding, participants, selfPublicKey: alice.pub, provider, now: () => NOW }));
    const bobChat = ok(nip17.createTradeChat({ binding, participants, selfPublicKey: bob.pub, provider, now: () => NOW }));
    try {
      const sent = ok(await aliceChat.send('repo-to-nostr-tools payload', alice.secret));
      const unwrappedByNt = ntNip59.unwrapEvent(structuredClone(sent.recipientWrap), bob.secret);
      assert.equal(unwrappedByNt.id, sent.rumor.id);
      assert.equal(unwrappedByNt.pubkey, alice.pub);
      assert.equal(unwrappedByNt.kind, 14);
      assert.equal(unwrappedByNt.content, 'repo-to-nostr-tools payload');
      assert.deepEqual(unwrappedByNt.tags, sent.rumor.tags);

      const selfUnwrappedByNt = ntNip59.unwrapEvent(structuredClone(sent.selfWrap), alice.secret);
      assert.equal(selfUnwrappedByNt.id, sent.rumor.id);

      // Inbound: nostr-tools wraps a kind-14 trade-bound rumor -> repo createTradeChat authenticates it.
      const ntWrap = ntNip59.wrapEvent({
        kind: 14,
        created_at: NOW,
        tags: [['p', alice.pub], ['trade', binding.tradeId], ['conversation', aliceChat.conversationId]],
        content: 'nostr-tools-to-repo payload',
      }, bob.secret, alice.pub);
      const plainNtWrap = JSON.parse(JSON.stringify(ntWrap));
      const receivedByRepo = ok(await aliceChat.receive(plainNtWrap, alice.secret));
      assert.equal(receivedByRepo.duplicate, false);
      assert.equal(receivedByRepo.message.author, bob.pub);
      assert.equal(receivedByRepo.message.direction, 'inbound');
      assert.equal(receivedByRepo.message.content, 'nostr-tools-to-repo payload');
    } finally {
      aliceChat.close();
      bobChat.close();
    }
  } finally {
    alice.secret.fill(0);
    bob.secret.fill(0);
  }
});

test('ephemeral wrap key uniqueness and NIP-59 timestamp randomization bounds across 32 gift wraps', async () => {
  const alice = await makeParty();
  const bob = await makeParty();
  const participants = [alice.pub, bob.pub];
  const aliceChat = ok(nip17.createTradeChat({ binding, participants, selfPublicKey: alice.pub, provider, now: () => NOW }));
  try {
    const wraps = [];
    const sealTimes = [];
    for (let i = 0; i < 16; i++) {
      const sent = ok(await aliceChat.send(`msg-${i}`, alice.secret));
      wraps.push(sent.recipientWrap, sent.selfWrap);
      const openedRecipient = await nip59.unwrapGiftWrap(sent.recipientWrap, bob.secret, provider, { now: NOW });
      const openedSelf = await nip59.unwrapGiftWrap(sent.selfWrap, alice.secret, provider, { now: NOW });
      sealTimes.push(openedRecipient.seal.created_at, openedSelf.seal.created_at);
    }

    // All 32 outer wrap pubkeys must be pairwise unique and distinct from static keys.
    const wrapPubkeys = wraps.map(w => w.pubkey);
    assert.equal(new Set(wrapPubkeys).size, 32);
    assert.ok(!wrapPubkeys.includes(alice.pub) && !wrapPubkeys.includes(bob.pub));

    // All outer wrap and inner seal timestamps strictly inside [NOW - 2 days, NOW] with genuine spread.
    for (const ts of [...wraps.map(w => w.created_at), ...sealTimes]) {
      assert.ok(ts <= NOW && ts >= NOW - nip59.TIMESTAMP_WINDOW_SECONDS, `timestamp out of NIP-59 window: ${ts}`);
    }
    assert.ok(new Set(wraps.map(w => w.created_at)).size > 24, 'wrap timestamps must be randomized');
    assert.ok(new Set(sealTimes).size > 24, 'seal timestamps must be randomized');
  } finally {
    aliceChat.close();
    alice.secret.fill(0);
    bob.secret.fill(0);
  }
});

test('forged seal author and mismatched rumor pubkey are rejected at both NIP-59 and NIP-17 layers', async () => {
  const alice = await makeParty();
  const bob = await makeParty();
  const mallory = await makeParty();
  const participants = [alice.pub, bob.pub];
  const bobChat = ok(nip17.createTradeChat({ binding, participants, selfPublicKey: bob.pub, provider, now: () => NOW }));
  try {
    const tags = [['p', bob.pub], ['trade', binding.tradeId], ['conversation', bobChat.conversationId]];
    // Mallory signs a valid kind-13 seal whose encrypted rumor claims Alice's pubkey.
    const forgedRumor = ev.createUnsignedEvent(alice.pub, { kind: 14, created_at: NOW, tags, content: 'forged from alice' });
    const malloryKey = await provider.conversationKey(mallory.secret, bob.pub);
    const mallorySeal = await ev.signEvent({
      kind: 13, created_at: NOW - 10, tags: [], content: nip44.encrypt(JSON.stringify(forgedRumor), malloryKey),
    }, mallory.secret, provider);
    const malloryWrap = await nip59.createGiftWrap(mallorySeal, bob.pub, provider, NOW);

    await assert.rejects(nip59.unwrapGiftWrap(malloryWrap, bob.secret, provider, { now: NOW }), cryptoErr('UNAUTHORIZED'));
    err(await bobChat.receive(malloryWrap, bob.secret), 'UNAUTHORIZED');

    // Even Alice signing a seal containing a rumor claiming Bob's pubkey MUST be rejected.
    const spoofedRumor = ev.createUnsignedEvent(bob.pub, { kind: 14, created_at: NOW, tags: [['p', alice.pub], ['trade', binding.tradeId], ['conversation', bobChat.conversationId]], content: 'spoofed bob' });
    const aliceKey = await provider.conversationKey(alice.secret, bob.pub);
    const spoofSeal = await ev.signEvent({
      kind: 13, created_at: NOW - 10, tags: [], content: nip44.encrypt(JSON.stringify(spoofedRumor), aliceKey),
    }, alice.secret, provider);
    const spoofWrap = await nip59.createGiftWrap(spoofSeal, bob.pub, provider, NOW);
    await assert.rejects(nip59.unwrapGiftWrap(spoofWrap, bob.secret, provider, { now: NOW }), cryptoErr('UNAUTHORIZED'));
    err(await bobChat.receive(spoofWrap, bob.secret), 'UNAUTHORIZED');
  } finally {
    bobChat.close();
    alice.secret.fill(0);
    bob.secret.fill(0);
    mallory.secret.fill(0);
  }
});

test('tampered ciphertext, MAC, nonce, version byte, and padding are rejected at NIP-44 and NIP-59 layers', async () => {
  const alice = await makeParty();
  const bob = await makeParty();
  const eph = await makeParty();
  try {
    const ck = await provider.conversationKey(alice.secret, bob.pub);
    const payload = nip44.encrypt('sensitive trade text', ck);
    const rawLen = Buffer.from(payload, 'base64').length;

    // Bit-flips in version byte, nonce, ciphertext, and HMAC tag
    assert.throws(() => nip44.decrypt(flipBase64Byte(payload, 0), ck), cryptoErr('UNSUPPORTED_VERSION'));
    assert.throws(() => nip44.decrypt(flipBase64Byte(payload, 5), ck), cryptoErr('INTEGRITY_FAILURE'));
    assert.throws(() => nip44.decrypt(flipBase64Byte(payload, 40), ck), cryptoErr('INTEGRITY_FAILURE'));
    assert.throws(() => nip44.decrypt(flipBase64Byte(payload, rawLen - 1), ck), cryptoErr('INTEGRITY_FAILURE'));
    assert.throws(() => nip44.decrypt('#' + payload.slice(1), ck), cryptoErr('UNSUPPORTED_VERSION'));
    assert.throws(() => nip44.decrypt(payload.slice(0, -4), ck), cryptoErr('INTEGRITY_FAILURE'));

    // Tampered inner seal ciphertext re-signed cleanly inside a valid outer wrap -> INTEGRITY_FAILURE.
    const rumor = ev.createUnsignedEvent(alice.pub, { kind: 14, created_at: NOW, tags: [['p', bob.pub]], content: 'hello' });
    const validSeal = await nip59.createSeal(rumor, alice.secret, bob.pub, provider, NOW);
    const tamperedSeal = await ev.signEvent({
      kind: 13,
      created_at: validSeal.created_at,
      tags: [],
      content: flipBase64Byte(validSeal.content, Buffer.from(validSeal.content, 'base64').length - 2),
    }, alice.secret, provider);
    const wrapOfTamperedSeal = await nip59.createGiftWrap(tamperedSeal, bob.pub, provider, NOW);
    await assert.rejects(nip59.unwrapGiftWrap(wrapOfTamperedSeal, bob.secret, provider, { now: NOW }), cryptoErr('INTEGRITY_FAILURE'));

    // Tampered outer wrap MAC re-signed by ephemeral key -> INTEGRITY_FAILURE.
    const ephKey = await provider.conversationKey(eph.secret, bob.pub);
    const goodOuterEnc = nip44.encrypt(JSON.stringify(validSeal), ephKey);
    const tamperedOuter = await ev.signEvent({
      kind: 1059,
      created_at: NOW - 50,
      tags: [['p', bob.pub]],
      content: flipBase64Byte(goodOuterEnc, 35),
    }, eph.secret, provider);
    await assert.rejects(nip59.unwrapGiftWrap(tamperedOuter, bob.secret, provider, { now: NOW }), cryptoErr('INTEGRITY_FAILURE'));

    // Future-dated inner seal (> now + MAX_FUTURE_SKEW_SECONDS) inside valid outer wrap -> rejected.
    const futureSeal = await ev.signEvent({
      kind: 13,
      created_at: NOW + nip59.MAX_FUTURE_SKEW_SECONDS + 5,
      tags: [],
      content: validSeal.content,
    }, alice.secret, provider);
    const wrapOfFutureSeal = await ev.signEvent({
      kind: 1059,
      created_at: NOW - 5,
      tags: [['p', bob.pub]],
      content: nip44.encrypt(JSON.stringify(futureSeal), ephKey),
    }, eph.secret, provider);
    await assert.rejects(nip59.unwrapGiftWrap(wrapOfFutureSeal, bob.secret, provider, { now: NOW }), cryptoErr('INVALID_INPUT'));
  } finally {
    alice.secret.fill(0);
    bob.secret.fill(0);
    eph.secret.fill(0);
  }
});

test('handles duplicate/reordered gift-wraps cleanly and rejects expired application envelopes end-to-end', async () => {
  const alice = await makeParty();
  const bob = await makeParty();
  const participants = [alice.pub, bob.pub];
  let clock = NOW - 500;
  const aliceChat = ok(nip17.createTradeChat({ binding, participants, selfPublicKey: alice.pub, provider, now: () => clock }));
  const bobChat = ok(nip17.createTradeChat({ binding, participants, selfPublicKey: bob.pub, provider, now: () => NOW }));

  try {
    const sentItems = [];
    for (let i = 0; i < 5; i++) {
      clock = NOW - 500 + i * 60; // NOW-500, NOW-440, NOW-380, NOW-320, NOW-260
      const env = ok(encodeMessage({
        format: 'p2p-offramp-message',
        version: 1,
        binding,
        termsHash: binding.tradeId,
        messageId: `${String(i + 1).padStart(2, '0')}`.repeat(16),
        sender: alice.pub,
        recipient: bob.pub,
        kind: 'text',
        createdAt: clock,
        body: `ordered-msg-${i}`,
      }));
      const sent = ok(await aliceChat.send(new TextDecoder().decode(env), alice.secret));
      sentItems.push(sent);
    }

    // Re-wrap message #2 under a fresh ephemeral key (simulating alternate relay wrap)
    const rewrapped2 = await nip59.createGiftWrap(
      await nip59.createSeal(sentItems[2].rumor, alice.secret, bob.pub, provider, NOW),
      bob.pub,
      provider,
      NOW,
    );

    // Deliver out of order with duplicates and rewrap mixed in.
    const deliveryStream = [
      { wrap: sentItems[4].recipientWrap, relayId: 'relay-c' },
      { wrap: sentItems[1].recipientWrap, relayId: 'relay-a' },
      { wrap: sentItems[2].recipientWrap, relayId: 'relay-b' },
      { wrap: sentItems[4].recipientWrap, relayId: 'relay-a' }, // exact dup
      { wrap: rewrapped2, relayId: 'relay-c' },                 // re-wrapped same rumor
      { wrap: sentItems[0].recipientWrap, relayId: 'relay-b' },
      { wrap: sentItems[3].recipientWrap, relayId: 'relay-a' },
    ];

    const candidates = [];
    let freshCount = 0;
    let dupCount = 0;
    for (const item of deliveryStream) {
      const rec = ok(await bobChat.receive(item.wrap, bob.secret));
      if (rec.duplicate) dupCount++;
      else freshCount++;
      candidates.push({
        rumorId: rec.message.rumorId,
        author: rec.message.author,
        createdAt: rec.message.claimedCreatedAt,
        conversationId: bobChat.conversationId,
        tradeId: binding.tradeId,
        payload: rec.message.content,
        relayId: item.relayId,
        wrapEventId: item.wrap.id,
      });
    }

    assert.equal(freshCount, 5);
    assert.equal(dupCount, 2);

    // Feed all candidates into buildOrderedTranscript with maxAgeSeconds = 400:
    // messages 0 (age 500) and 1 (age 440) MUST be rejected as 'expired',
    // while messages 2, 3, 4 are deterministically ordered and deduplicated!
    const transcript = ok(buildOrderedTranscript(candidates, {
      binding,
      participants: { maker: alice.pub, taker: bob.pub },
      selfPublicKey: bob.pub,
      nowSeconds: NOW,
      maxAgeSeconds: 400,
      maxFutureSkewSeconds: 60,
      enforceEnvelopeTimestampWindow: true,
    }));
    assert.deepEqual(transcript.entries.map(e => e.display.text), ['ordered-msg-2', 'ordered-msg-3', 'ordered-msg-4']);
    assert.equal(transcript.duplicatesCollapsed, 2);
    assert.deepEqual(transcript.rejected.map(r => r.reason), ['expired', 'expired']);

    // Direct decodeMessage also rejects expired envelope #0 with EXPIRED.
    const expiredEnvBytes = new TextEncoder().encode(sentItems[0].rumor.content);
    err(decodeMessage(expiredEnvBytes, { binding, sender: alice.pub, recipient: bob.pub, now: NOW, maxAge: 400 }), 'EXPIRED');
  } finally {
    aliceChat.close();
    bobChat.close();
    alice.secret.fill(0);
    bob.secret.fill(0);
  }
});
