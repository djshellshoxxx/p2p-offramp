import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  buildOrderedTranscript,
  compareTranscriptEntries,
  encodeMessage,
  sanitizeDisplayText,
  MAX_MESSAGE_BYTES,
} from '../index.ts';
import {
  createLocalNobleNostrProvider,
  createTradeChat,
  tradeConversationId,
} from '../../nostr-crypto/index.ts';

const NOW = 1_800_000_000;
const binding = Object.freeze({
  chain: 'evm',
  networkId: 'eip155:8453',
  deploymentId: 'escrow-v1',
  tradeId: 'ab'.repeat(32),
});
const maker = '11'.repeat(32);
const taker = '22'.repeat(32);
const outsider = '33'.repeat(32);
const conversationId = tradeConversationId(binding, [maker, taker]);

const sha256Hex = data => createHash('sha256').update(data).digest('hex');
const ok = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const bad = (result, code) => { assert.equal(result.ok, false); if (code) assert.equal(result.error.code, code); };

function makeEnvelopeBytes({ sender = maker, recipient = taker, messageId = 'aa'.repeat(16), createdAt = NOW, body = 'hello trade', bind = binding } = {}) {
  return ok(encodeMessage({
    format: 'p2p-offramp-message',
    version: 1,
    binding: bind,
    termsHash: bind.tradeId,
    messageId,
    sender,
    recipient,
    kind: 'text',
    createdAt,
    body,
  }));
}

function makeCandidate({
  rumorId = 'a0'.repeat(32),
  author = maker,
  createdAt = NOW,
  convId = conversationId,
  tradeId = binding.tradeId,
  messageId = '10'.repeat(16),
  body = 'hello trade',
  relayId = 'relay-a',
  wrapEventId,
  payload,
  bind = binding,
  envelopeCreatedAt = createdAt,
} = {}) {
  const recipient = author === maker ? taker : maker;
  const rawPayload = payload ?? makeEnvelopeBytes({ sender: author, recipient, messageId, createdAt: envelopeCreatedAt, body, bind });
  return {
    rumorId,
    author,
    createdAt,
    conversationId: convId,
    tradeId,
    payload: rawPayload,
    ...(relayId === undefined ? {} : { relayId }),
    ...(wrapEventId === undefined ? {} : { wrapEventId }),
  };
}

function baseConfig(overrides = {}) {
  return {
    binding,
    participants: { maker, taker },
    selfPublicKey: maker,
    nowSeconds: NOW,
    maxAgeSeconds: 3600,
    maxFutureSkewSeconds: 300,
    ...overrides,
  };
}

test('deduplicates across relays and produces identical deterministic order under reordered delivery and clock skew', () => {
  const c1 = makeCandidate({ rumorId: '01'.repeat(32), author: maker, createdAt: NOW - 120, messageId: '01'.repeat(16), body: 'first', relayId: 'relay-a', wrapEventId: 'f1'.repeat(32) });
  // Same timestamp as c2b — deterministic tie-breaker by canonical rumorId ('02...' < '03...')
  const c2a = makeCandidate({ rumorId: '02'.repeat(32), author: taker, createdAt: NOW - 60, messageId: '02'.repeat(16), body: 'tie-lower-id', relayId: 'relay-b' });
  const c2b = makeCandidate({ rumorId: '03'.repeat(32), author: maker, createdAt: NOW - 60, messageId: '03'.repeat(16), body: 'tie-higher-id', relayId: 'relay-a' });
  // Within tolerated future skew (+180s <= 300s)
  const c3 = makeCandidate({ rumorId: '04'.repeat(32), author: taker, createdAt: NOW + 180, messageId: '04'.repeat(16), body: 'slightly-skewed', relayId: 'relay-c' });
  // Duplicate delivery of c1 from two additional relays
  const c1DupB = makeCandidate({ rumorId: '01'.repeat(32), author: maker, createdAt: NOW - 120, messageId: '01'.repeat(16), body: 'first', relayId: 'relay-b', wrapEventId: 'f2'.repeat(32) });
  const c1DupC = makeCandidate({ rumorId: '01'.repeat(32), author: maker, createdAt: NOW - 120, messageId: '01'.repeat(16), body: 'first', relayId: 'relay-c', wrapEventId: 'f3'.repeat(32) });
  // Re-wrapped exact same application message under a different rumorId (c3 re-sent with slightly later createdAt)
  const c3Rewrap = makeCandidate({ rumorId: '05'.repeat(32), author: taker, createdAt: NOW + 190, messageId: '04'.repeat(16), body: 'slightly-skewed', envelopeCreatedAt: NOW + 180, relayId: 'relay-a' });

  const forward = ok(buildOrderedTranscript([c1, c2a, c2b, c3, c1DupB, c1DupC, c3Rewrap], baseConfig()));
  const reversed = ok(buildOrderedTranscript([c3Rewrap, c1DupC, c3, c2b, c1DupB, c2a, c1], baseConfig()));
  const shuffled = ok(buildOrderedTranscript([c2b, c1DupB, c3, c1, c3Rewrap, c2a, c1DupC], baseConfig()));

  assert.deepEqual(forward, reversed);
  assert.deepEqual(forward, shuffled);

  assert.equal(forward.authority, 'untrusted-chat-display-only');
  assert.equal(forward.economicAuthority, false);
  assert.equal(forward.paymentEvidenceAuthority, false);
  assert.equal(forward.independentEscrowRecoveryAvailable, true);
  assert.equal(forward.duplicatesCollapsed, 3);
  assert.equal(forward.rejected.length, 0);
  assert.deepEqual(forward.entries.map(e => e.rumorId), ['01'.repeat(32), '02'.repeat(32), '03'.repeat(32), '04'.repeat(32)]);
  assert.deepEqual(forward.entries[0].observedRelays, ['relay-a', 'relay-b', 'relay-c']);
  assert.deepEqual(forward.entries[0].observedWrapIds, ['f1'.repeat(32), 'f2'.repeat(32), 'f3'.repeat(32)]);
  assert.equal(forward.entries[0].duplicateCount, 2);
  assert.equal(forward.entries[0].direction, 'outbound');
  assert.equal(forward.entries[1].direction, 'inbound');
  assert.equal(forward.entries[3].withinFutureSkewWindow, true);
  assert.equal(forward.entries[3].clockSkewSeconds, 180);
  assert.deepEqual(forward.entries[3].observedRelays, ['relay-a', 'relay-c']);
  assert.equal(forward.entries[3].duplicateCount, 1);

  // Direct comparator tie-breaker check including senderRole ('maker' before 'taker').
  assert.ok(compareTranscriptEntries(
    { createdAt: NOW, rumorId: 'aa'.repeat(32), senderRole: 'maker' },
    { createdAt: NOW, rumorId: 'aa'.repeat(32), senderRole: 'taker' },
  ) < 0);
});

test('rejects expired, future-skewed, wrong-binding, wrong-conversation, unauthorized, oversized, conflicting and hostile inputs without losing valid messages', () => {
  const validA = makeCandidate({ rumorId: '10'.repeat(32), author: maker, createdAt: NOW - 10, messageId: '10'.repeat(16), body: 'valid message A' });
  const validB = makeCandidate({ rumorId: '20'.repeat(32), author: taker, createdAt: NOW - 5, messageId: '20'.repeat(16), body: 'valid message B' });
  const expired = makeCandidate({ rumorId: '30'.repeat(32), author: maker, createdAt: NOW - 3601, messageId: '30'.repeat(16), body: 'too old' });
  const tooFuture = makeCandidate({ rumorId: '31'.repeat(32), author: maker, createdAt: NOW + 301, messageId: '31'.repeat(16), body: 'too future' });
  const wrongConv = makeCandidate({ rumorId: '32'.repeat(32), author: maker, convId: 'ff'.repeat(32), messageId: '32'.repeat(16), body: 'wrong conv' });
  const wrongTrade = makeCandidate({ rumorId: '33'.repeat(32), author: maker, tradeId: 'cd'.repeat(32), messageId: '33'.repeat(16), body: 'wrong trade' });
  const wrongInnerBind = makeCandidate({
    rumorId: '34'.repeat(32), author: maker, messageId: '34'.repeat(16),
    payload: makeEnvelopeBytes({ sender: maker, recipient: taker, messageId: '34'.repeat(16), bind: { ...binding, networkId: 'eip155:11155111' }, body: 'wrong chain' }),
  });
  const unauthorizedAuthor = makeCandidate({ rumorId: '35'.repeat(32), author: outsider, messageId: '35'.repeat(16), payload: makeEnvelopeBytes({ sender: outsider, recipient: taker, messageId: '35'.repeat(16), body: 'intruder' }) });
  const oversized = makeCandidate({ rumorId: '36'.repeat(32), author: maker, payload: 'x'.repeat(MAX_MESSAGE_BYTES + 1) });
  const invalidEnv = makeCandidate({ rumorId: '37'.repeat(32), author: maker, payload: '{"not":"an-envelope"}' });
  const conflictingRumor = makeCandidate({ rumorId: '10'.repeat(32), author: maker, createdAt: NOW - 10, messageId: '10'.repeat(16), body: 'TAMPERED SECRET BODY' });
  const conflictingMsgId = makeCandidate({ rumorId: '38'.repeat(32), author: maker, createdAt: NOW - 9, messageId: '10'.repeat(16), body: 'DIFFERENT BODY SAME MSG ID' });
  const getterTrap = makeCandidate({ rumorId: '39'.repeat(32) });
  Object.defineProperty(getterTrap, 'payload', { enumerable: true, get() { throw new Error('SECRET_TRAP'); } });
  const revoked = Proxy.revocable({}, {}); revoked.revoke();

  const inputs = [
    validA, expired, tooFuture, wrongConv, wrongTrade, wrongInnerBind,
    unauthorizedAuthor, oversized, invalidEnv, conflictingRumor, conflictingMsgId,
    getterTrap, revoked.proxy, validB,
  ];
  const res = ok(buildOrderedTranscript(inputs, baseConfig()));

  assert.deepEqual(res.entries.map(e => e.rumorId), ['10'.repeat(32), '20'.repeat(32)]);
  assert.equal(res.entries[0].display.text, 'valid message A');
  assert.equal(res.entries[1].display.text, 'valid message B');
  assert.deepEqual(
    res.rejected.map(r => [r.index, r.reason]),
    [
      [1, 'expired'],
      [2, 'future-clock-skew'],
      [3, 'wrong-conversation'],
      [4, 'wrong-binding'],
      [5, 'wrong-binding'],
      [6, 'unauthorized-participant'],
      [7, 'oversized-payload'],
      [8, 'invalid-envelope'],
      [9, 'conflicting-duplicate'],
      [10, 'conflicting-duplicate'],
      [11, 'invalid-candidate'],
      [12, 'invalid-candidate'],
    ],
  );
  assert.doesNotMatch(JSON.stringify(res.rejected), /SECRET_TRAP|TAMPERED SECRET BODY/);

  // Optional envelope timestamp window enforcement
  const staleEnvelope = makeCandidate({ rumorId: '40'.repeat(32), author: maker, createdAt: NOW - 10, envelopeCreatedAt: NOW - 5000, messageId: '40'.repeat(16), body: 'stale inner ts' });
  const strictRes = ok(buildOrderedTranscript([staleEnvelope], baseConfig({ enforceEnvelopeTimestampWindow: true })));
  assert.equal(strictRes.entries.length, 0);
  assert.equal(strictRes.rejected[0].reason, 'expired');
});

test('sanitizes BiDi overrides, null bytes and control characters while preserving exact raw bytes and SHA-256 digest integrity', () => {
  const rawBody = 'Send \u202E001\u202C to \u2066acct\u2069\u0000\u0007\u001b\u0085line1\u2028line2\t\nok 🌍';
  const sanitized = sanitizeDisplayText(rawBody);

  assert.equal(sanitized.sanitized, true);
  assert.deepEqual(sanitized.flags, ['bidi-override', 'control-character', 'null-byte']);
  assert.equal(sanitized.strippedCount, 9);
  assert.equal(sanitized.displayText, 'Send 001 to acctline1\nline2\t\nok 🌍');
  assert.equal(sanitized.rawSha256, sha256Hex(Buffer.from(rawBody, 'utf8')));
  assert.equal(sanitized.rawByteLength, Buffer.byteLength(rawBody, 'utf8'));

  // Clean Unicode text (no BiDi overrides or unsafe controls) stays untouched.
  const clean = sanitizeDisplayText('Bonjour שלום مرحبا 100 EUR\nLine 2');
  assert.equal(clean.sanitized, false);
  assert.deepEqual(clean.flags, []);
  assert.equal(clean.strippedCount, 0);
  assert.equal(clean.displayText, 'Bonjour שלום مرحبا 100 EUR\nLine 2');

  const envBytes = makeEnvelopeBytes({ body: rawBody, messageId: '55'.repeat(16) });
  const envCopy = new Uint8Array(envBytes);
  const candidate = makeCandidate({ rumorId: '55'.repeat(32), payload: envBytes });
  const transcript = ok(buildOrderedTranscript([candidate], baseConfig()));

  // Caller buffer was NOT mutated.
  assert.deepEqual(envBytes, envCopy);
  const entry = transcript.entries[0];
  assert.equal(entry.display.text, 'Send 001 to acctline1\nline2\t\nok 🌍');
  assert.equal(entry.display.sanitized, true);
  assert.deepEqual(entry.display.flags, ['bidi-override', 'control-character', 'null-byte']);
  assert.equal(entry.integrity.rawBody, rawBody);
  assert.equal(entry.integrity.rawBodySha256, sha256Hex(Buffer.from(rawBody, 'utf8')));
  assert.equal(entry.integrity.rawEnvelopeSha256, sha256Hex(envCopy));
  assert.ok(Object.isFrozen(entry));
  assert.ok(Object.isFrozen(entry.display));
  assert.ok(Object.isFrozen(entry.integrity));
  assert.ok(Object.isFrozen(entry.claimBoundary));
});

test('enforces bounded message count and byte budgets with explicit truncation metadata (never silent drops)', () => {
  const candidates = Array.from({ length: 5 }, (_, i) => makeCandidate({
    rumorId: `${String(i + 1).padStart(2, '0')}`.repeat(32),
    author: i % 2 === 0 ? maker : taker,
    createdAt: NOW - (50 - i * 10),
    messageId: `${String(i + 1).padStart(2, '0')}`.repeat(16),
    body: `message-${i + 1}-` + 'x'.repeat(120),
  }));

  // Count limit with default keep-latest
  const countLimited = ok(buildOrderedTranscript(candidates, baseConfig({ maxMessages: 3 })));
  assert.deepEqual(countLimited.entries.map(e => e.rumorId), ['03'.repeat(32), '04'.repeat(32), '05'.repeat(32)]);
  assert.equal(countLimited.truncation.truncated, true);
  assert.equal(countLimited.truncation.policy, 'keep-latest');
  assert.equal(countLimited.truncation.reason, 'message-count-limit');
  assert.equal(countLimited.truncation.omittedCount, 2);
  assert.deepEqual(countLimited.truncation.omittedRumorIds, ['01'.repeat(32), '02'.repeat(32)]);
  assert.equal(countLimited.truncation.totalValidCount, 5);
  assert.equal(countLimited.truncation.retainedCount, 3);
  assert.equal(countLimited.truncation.retainedBytes + countLimited.truncation.omittedBytes, countLimited.truncation.totalValidBytes);

  // Byte budget limit with keep-earliest
  const singleBytes = countLimited.entries[0].integrity.envelopeByteLength;
  const byteLimited = ok(buildOrderedTranscript(candidates, baseConfig({
    maxMessages: 10,
    maxTotalBytes: singleBytes * 2 + 10,
    truncationPolicy: 'keep-earliest',
  })));
  assert.deepEqual(byteLimited.entries.map(e => e.rumorId), ['01'.repeat(32), '02'.repeat(32)]);
  assert.equal(byteLimited.truncation.truncated, true);
  assert.equal(byteLimited.truncation.policy, 'keep-earliest');
  assert.equal(byteLimited.truncation.reason, 'byte-budget-limit');
  assert.equal(byteLimited.truncation.omittedCount, 3);
  assert.deepEqual(byteLimited.truncation.omittedRumorIds, ['03'.repeat(32), '04'.repeat(32), '05'.repeat(32)]);

  // Both count AND byte budgets exceeded
  const bothLimited = ok(buildOrderedTranscript(candidates, baseConfig({ maxMessages: 2, maxTotalBytes: singleBytes })));
  assert.equal(bothLimited.entries.length, 1);
  assert.equal(bothLimited.truncation.reason, 'both');
  assert.equal(bothLimited.truncation.omittedCount, 4);

  // Even a single valid message larger than maxTotalBytes is explicitly reported, never silently dropped.
  const tinyBudget = ok(buildOrderedTranscript([candidates[0]], baseConfig({ maxMessages: 5, maxTotalBytes: singleBytes - 1 })));
  assert.equal(tinyBudget.entries.length, 0);
  assert.equal(tinyBudget.truncation.truncated, true);
  assert.equal(tinyBudget.truncation.reason, 'byte-budget-limit');
  assert.equal(tinyBudget.truncation.omittedCount, 1);
  assert.deepEqual(tinyBudget.truncation.omittedRumorIds, ['01'.repeat(32)]);
});

test('separates display text from non-authoritative fiat/payment claims and integrates end-to-end with real NIP-17 chat', async () => {
  const provider = createLocalNobleNostrProvider();
  const alice = await provider.generate();
  const bob = await provider.generate();
  const participants = [alice.publicKey, bob.publicKey];
  let clock = NOW - 30;
  const aliceChat = ok(createTradeChat({ binding, participants, selfPublicKey: alice.publicKey, provider, now: () => clock }));
  const bobChat = ok(createTradeChat({ binding, participants, selfPublicKey: bob.publicKey, provider, now: () => clock }));

  try {
    const m1Bytes = makeEnvelopeBytes({ sender: alice.publicKey, recipient: bob.publicKey, messageId: 'a1'.repeat(16), createdAt: clock, body: 'Ready to trade' });
    const sent1 = ok(await aliceChat.send(new TextDecoder().decode(m1Bytes), alice.secretKey));
    const rec1 = ok(await bobChat.receive(sent1.recipientWrap, bob.secretKey));

    clock = NOW - 10;
    const m2Bytes = makeEnvelopeBytes({ sender: bob.publicKey, recipient: alice.publicKey, messageId: 'b2'.repeat(16), createdAt: clock, body: 'I paid via SEPA wire transfer, IBAN receipt sent!' });
    const sent2 = ok(await bobChat.send(new TextDecoder().decode(m2Bytes), bob.secretKey));
    const rec2 = ok(await aliceChat.receive(sent2.recipientWrap, alice.secretKey));

    const transcript = ok(buildOrderedTranscript([
      {
        rumorId: rec2.message.rumorId,
        author: rec2.message.author,
        createdAt: rec2.message.claimedCreatedAt,
        conversationId: aliceChat.conversationId,
        tradeId: binding.tradeId,
        payload: rec2.message.content,
        relayId: 'relay-b',
        wrapEventId: sent2.recipientWrap.id,
      },
      {
        rumorId: rec1.message.rumorId,
        author: rec1.message.author,
        createdAt: rec1.message.claimedCreatedAt,
        conversationId: bobChat.conversationId,
        tradeId: binding.tradeId,
        payload: rec1.message.content,
        relayId: 'relay-a',
        wrapEventId: sent1.recipientWrap.id,
      },
    ], {
      binding,
      participants: { maker: alice.publicKey, taker: bob.publicKey },
      selfPublicKey: alice.publicKey,
      nowSeconds: NOW,
    }));

    assert.equal(transcript.entries.length, 2);
    assert.equal(transcript.entries[0].display.text, 'Ready to trade');
    assert.equal(transcript.entries[0].claimBoundary.containsPaymentClaimKeywords, false);
    assert.equal(transcript.entries[1].display.text, 'I paid via SEPA wire transfer, IBAN receipt sent!');
    assert.equal(transcript.entries[1].claimBoundary.containsPaymentClaimKeywords, true);
    for (const entry of transcript.entries) {
      assert.equal(entry.claimBoundary.authoritative, false);
      assert.equal(entry.claimBoundary.fiatPaymentProof, false);
      assert.equal(entry.claimBoundary.escrowStateAuthority, false);
    }
  } finally {
    aliceChat.close();
    bobChat.close();
    alice.secretKey.fill(0);
    bob.secretKey.fill(0);
  }
});

test('refuses invalid transcript configurations cleanly', () => {
  bad(buildOrderedTranscript([], { ...baseConfig(), participants: { maker, taker: maker } }), 'INVALID_INPUT');
  bad(buildOrderedTranscript([], { ...baseConfig(), selfPublicKey: outsider }), 'UNAUTHORIZED');
  bad(buildOrderedTranscript([], { ...baseConfig(), maxMessages: 0 }), 'INVALID_INPUT');
  bad(buildOrderedTranscript([], { ...baseConfig(), maxTotalBytes: 0 }), 'INVALID_INPUT');
  bad(buildOrderedTranscript([], { ...baseConfig(), nowSeconds: -1 }), 'INVALID_INPUT');
  bad(buildOrderedTranscript('not-an-array', baseConfig()), 'INVALID_INPUT');
});
