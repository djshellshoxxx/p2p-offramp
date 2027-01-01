import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_HISTORY_BYTES,
  MAX_HISTORY_MESSAGES,
  MAX_MESSAGE_BYTES,
  MAX_TEXT_BYTES,
  MESSAGE_FORMAT,
  createDurableTradeChat,
  decodeMessage,
  encodeMessage,
} from '../index.ts';
import { createLocalNobleNostrProvider, createTradeChat } from '../../nostr-crypto/index.ts';
import { EncryptedVaultService } from '../../storage/index.ts';
import { encodeBase64url } from '../../schemas/index.ts';
import { PASS, Store } from './support.mjs';

const utf8 = new TextEncoder();
const UTF8_TOKENS = [
  ['a', 1],
  ['Z', 1],
  [' ', 1],
  ['"', 1],
  ['\\', 1],
  ['\n', 1],
  ['\u00e9', 2],
  ['\u20ac', 3],
  ['\u{1F680}', 4],
];

function createPrng(seed) {
  let state = seed >>> 0;
  const nextU32 = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  const nextInt = (min, max) => min + (nextU32() % (max - min + 1));
  const pick = list => list[nextU32() % list.length];
  const bytes = len => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = nextU32() & 0xff;
    return out;
  };
  const hex = byteLen => Array.from(bytes(byteLen), b => b.toString(16).padStart(2, '0')).join('');
  const shuffle = items => {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = nextInt(0, i);
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  };
  return { nextU32, nextInt, pick, bytes, hex, shuffle };
}

function shuffleKeys(rng, obj) {
  const out = {};
  for (const k of rng.shuffle(Object.keys(obj))) out[k] = obj[k];
  return out;
}

function assertDeepFrozen(value, ctx, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, `${ctx}: expected frozen`);
  for (const key of Reflect.ownKeys(value)) {
    assertDeepFrozen(value[key], `${ctx}.${String(key)}`, seen);
  }
}

function randomUtf8Body(rng, maxBytes) {
  const target = rng.nextInt(1, maxBytes);
  let out = '';
  let byteLen = 0;
  while (byteLen < target) {
    const [ch, len] = rng.pick(UTF8_TOKENS);
    if (byteLen + len > maxBytes) break;
    out += ch;
    byteLen += len;
  }
  return out || 'a';
}

function makeDeterministicSecret(rng) {
  const key = rng.bytes(32);
  key[0] &= 0x7f;
  key[31] |= 1;
  return key;
}

test('PBT: encodeMessage/decodeMessage UTF-8 roundtrip, key-order determinism, exact byte ceilings, drift, and hostile reflection', () => {
  const seed = 0x20e50001;
  const rng = createPrng(seed);
  let getterHits = 0;
  let evmCount = 0;
  let solanaCount = 0;

  for (let i = 0; i < 120; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=msg-env-${i}`;
    const chain = i % 2 === 0 ? 'evm' : 'solana';
    if (chain === 'evm') evmCount++;
    else solanaCount++;

    const termsHash = rng.hex(32);
    const sender = rng.hex(32);
    let recipient = rng.hex(32);
    if (recipient === sender) recipient = `${sender.slice(0, 62)}${sender.endsWith('00') ? '01' : '00'}`;
    const binding = {
      chain,
      networkId: chain === 'evm' ? `evm-${i}` : `sol-${i}`,
      deploymentId: `dep-${i}`,
      tradeId: termsHash,
    };
    const msg = {
      format: MESSAGE_FORMAT,
      version: 1,
      binding,
      termsHash,
      messageId: rng.hex(16),
      sender,
      recipient,
      kind: 'text',
      createdAt: rng.nextInt(0, 2_000_000_000),
      body: randomUtf8Body(rng, i % 10 === 0 ? 512 : 80),
    };

    const encoded = encodeMessage(msg);
    assert.equal(encoded.ok, true, `${tag}: encodeMessage must succeed`);
    assert.ok(encoded.value.byteLength <= MAX_MESSAGE_BYTES, `${tag}: within MAX_MESSAGE_BYTES`);

    // Key-order permutation determinism (byte-for-byte identical canonical field order)
    const permuted = shuffleKeys(rng, { ...msg, binding: shuffleKeys(rng, binding) });
    const reEncoded = encodeMessage(permuted);
    assert.equal(reEncoded.ok, true, `${tag}: permuted encode must succeed`);
    assert.deepEqual(reEncoded.value, encoded.value, `${tag}: deterministic byte-for-byte serialization`);

    // Exact roundtrip + defensive copy verification
    const copy = encoded.value.slice();
    const decoded = decodeMessage(copy, { binding, sender, recipient });
    assert.equal(decoded.ok, true, `${tag}: decodeMessage must succeed`);
    assert.deepEqual(decoded.value, msg, `${tag}: exact value preservation`);
    assertDeepFrozen(decoded.value, tag);
    assert.deepEqual(copy, encoded.value, `${tag}: caller input bytes untouched`);

    // Single-field drift on MessageExpectation -> UNAUTHORIZED
    const altHex = `${sender.slice(0, 62)}${sender.endsWith('ff') ? 'fe' : 'ff'}`;
    const drifts = [
      ['chain', { binding: { ...binding, chain: chain === 'evm' ? 'solana' : 'evm' }, sender, recipient }],
      ['networkId', { binding: { ...binding, networkId: `${binding.networkId}-other` }, sender, recipient }],
      ['deploymentId', { binding: { ...binding, deploymentId: `${binding.deploymentId}-other` }, sender, recipient }],
      ['tradeId', { binding: { ...binding, tradeId: altHex }, sender, recipient }],
      ['sender', { binding, sender: altHex, recipient }],
      ['recipient', { binding, sender, recipient: altHex }],
    ];
    for (const [field, expected] of drifts) {
      const bad = decodeMessage(encoded.value, expected);
      assert.equal(bad.ok, false, `${tag}: expectation drift ${field} must fail`);
      assert.equal(bad.error.code, 'UNAUTHORIZED', `${tag}: expectation drift ${field} must be UNAUTHORIZED`);
    }

    // Structural refusals & exact error codes
    const badProviderTerms = encodeMessage({ ...msg, kind: 'terms' });
    assert.equal(badProviderTerms.ok, false, `${tag}: kind=terms must fail`);
    assert.equal(badProviderTerms.error.code, 'UNSUPPORTED_PROVIDER', `${tag}: kind=terms code`);

    const badProviderReceipt = encodeMessage({ ...msg, kind: 'receipt-status' });
    assert.equal(badProviderReceipt.ok, false, `${tag}: kind=receipt-status must fail`);
    assert.equal(badProviderReceipt.error.code, 'UNSUPPORTED_PROVIDER', `${tag}: kind=receipt-status code`);

    const badVer = encodeMessage({ ...msg, version: 2 });
    assert.equal(badVer.ok, false, `${tag}: version 2 must fail`);
    assert.equal(badVer.error.code, 'UNSUPPORTED_VERSION', `${tag}: version 2 code`);

    const sameParty = encodeMessage({ ...msg, recipient: sender });
    assert.equal(sameParty.ok, false, `${tag}: sender===recipient must fail`);
    assert.equal(sameParty.error.code, 'INVALID_INPUT', `${tag}: sender===recipient code`);

    const badTradeId = encodeMessage({ ...msg, termsHash: altHex });
    assert.equal(badTradeId.ok, false, `${tag}: tradeId !== termsHash must fail`);
    assert.equal(badTradeId.error.code, 'INVALID_INPUT', `${tag}: tradeId !== termsHash code`);

    const surrogate = i % 2 === 0 ? '\ud800' : '\udfff';
    const badSurr = encodeMessage({ ...msg, body: `x${surrogate}y` });
    assert.equal(badSurr.ok, false, `${tag}: lone surrogate must fail`);
    assert.equal(badSurr.error.code, 'INVALID_INPUT', `${tag}: lone surrogate code`);

    // Hostile getter traps on both message and MessageExpectation -> INVALID_INPUT, 0 getter hits
    const trapped = { ...msg };
    Object.defineProperty(trapped, 'body', {
      enumerable: true,
      get() {
        getterHits++;
        return 'ok';
      },
    });
    const trappedRes = encodeMessage(trapped);
    assert.equal(trappedRes.ok, false, `${tag}: getter trap must fail`);
    assert.equal(trappedRes.error.code, 'INVALID_INPUT', `${tag}: getter trap code`);

    const trappedExp = { binding, sender, recipient };
    Object.defineProperty(trappedExp, 'sender', {
      enumerable: true,
      get() {
        getterHits++;
        return sender;
      },
    });
    const trappedExpRes = decodeMessage(encoded.value, trappedExp);
    assert.equal(trappedExpRes.ok, false, `${tag}: getter trap on expectation must fail`);
    assert.equal(trappedExpRes.error.code, 'INVALID_INPUT', `${tag}: getter trap on expectation code`);
  }

  assert.ok(evmCount > 0 && solanaCount > 0, `seed=0x${seed.toString(16)} tag=msg-chain-coverage`);

  // Exact UTF-8 byte boundary at MAX_TEXT_BYTES across 1-, 2-, 3-, and 4-byte characters
  const baseTerms = rng.hex(32);
  const baseMsg = {
    format: MESSAGE_FORMAT,
    version: 1,
    binding: { chain: 'evm', networkId: 'local-evm', deploymentId: 'basic-v1', tradeId: baseTerms },
    termsHash: baseTerms,
    messageId: rng.hex(16),
    sender: rng.hex(32),
    recipient: rng.hex(32),
    kind: 'text',
    createdAt: 1000,
    body: 'a',
  };
  if (baseMsg.recipient === baseMsg.sender) baseMsg.recipient = 'ff'.repeat(32);

  // Empty body, empty buffer, invalid messageId, negative/float createdAt refusals
  for (const [label, badMsg] of [
    ['empty-body', { ...baseMsg, body: '' }],
    ['short-msgid', { ...baseMsg, messageId: 'aa'.repeat(15) }],
    ['upper-msgid', { ...baseMsg, messageId: 'AA'.repeat(16) }],
    ['neg-createdAt', { ...baseMsg, createdAt: -1 }],
    ['float-createdAt', { ...baseMsg, createdAt: 1.5 }],
  ]) {
    const r = encodeMessage(badMsg);
    assert.equal(r.ok, false, `seed=0x${seed.toString(16)} tag=msg-bad-${label}`);
    assert.equal(r.error.code, 'INVALID_INPUT', `seed=0x${seed.toString(16)} tag=msg-bad-code-${label}`);
  }
  const emptyBuf = decodeMessage(new Uint8Array(0));
  assert.equal(emptyBuf.ok, false, `seed=0x${seed.toString(16)} tag=msg-empty-buf`);
  assert.equal(emptyBuf.error.code, 'INVALID_INPUT', `seed=0x${seed.toString(16)} tag=msg-empty-buf-code`);

  const exactTextCases = [
    ['1-byte', 'a'.repeat(MAX_TEXT_BYTES), 'a'.repeat(MAX_TEXT_BYTES + 1)],
    ['2-byte', '\u00e9'.repeat(MAX_TEXT_BYTES / 2), `${'\u00e9'.repeat(MAX_TEXT_BYTES / 2)}a`],
    ['3-byte', `${'\u20ac'.repeat(Math.floor(MAX_TEXT_BYTES / 3))}a`, `${'\u20ac'.repeat(Math.floor(MAX_TEXT_BYTES / 3))}aa`],
    ['4-byte', '\u{1F680}'.repeat(MAX_TEXT_BYTES / 4), `${'\u{1F680}'.repeat(MAX_TEXT_BYTES / 4)}a`],
  ];
  for (const [label, atLimit, overLimit] of exactTextCases) {
    assert.equal(utf8.encode(atLimit).byteLength, MAX_TEXT_BYTES, `seed=0x${seed.toString(16)} tag=len-exact-${label}`);
    assert.equal(utf8.encode(overLimit).byteLength, MAX_TEXT_BYTES + 1, `seed=0x${seed.toString(16)} tag=len-over-${label}`);
    const okRes = encodeMessage({ ...baseMsg, body: atLimit });
    assert.equal(okRes.ok, true, `seed=0x${seed.toString(16)} tag=text-at-${label}: must succeed`);
    const overRes = encodeMessage({ ...baseMsg, body: overLimit });
    assert.equal(overRes.ok, false, `seed=0x${seed.toString(16)} tag=text-over-${label}: must refuse`);
    assert.equal(overRes.error.code, 'LIMIT_EXCEEDED', `seed=0x${seed.toString(16)} tag=text-over-code-${label}`);
  }

  // Pin EXACT MAX_MESSAGE_BYTES (24,576 pass) vs MAX_MESSAGE_BYTES + 1 (24,577 LIMIT_EXCEEDED) on BOTH encodeMessage & decodeMessage!
  const probeRes = encodeMessage(baseMsg);
  assert.equal(probeRes.ok, true, `seed=0x${seed.toString(16)} tag=msg-probe-ok`);
  const overhead = probeRes.value.byteLength - 1; // envelope bytes excluding the 1-byte 'a' body
  const targetBodyJsonBytes = MAX_MESSAGE_BYTES - overhead;
  // Build body of `q` quotes (2 JSON bytes each) + `r` 'a's (1 JSON byte each) with q + r <= MAX_TEXT_BYTES
  const q = Math.floor(targetBodyJsonBytes / 2);
  const rem = targetBodyJsonBytes - q * 2;
  const exactMaxBody = `${'"'.repeat(q)}${'a'.repeat(rem)}`;
  const overMaxBody = `${'"'.repeat(q)}${'a'.repeat(rem + 1)}`;
  assert.ok(utf8.encode(overMaxBody).byteLength <= MAX_TEXT_BYTES, `seed=0x${seed.toString(16)} tag=exact-msg-under-text`);
  const exactEncRes = encodeMessage({ ...baseMsg, body: exactMaxBody });
  assert.equal(exactEncRes.ok, true, `seed=0x${seed.toString(16)} tag=exact-max-msg-enc`);
  assert.equal(exactEncRes.value.byteLength, MAX_MESSAGE_BYTES, `seed=0x${seed.toString(16)} tag=exact-max-msg-len`);
  const exactDecRes = decodeMessage(exactEncRes.value);
  assert.equal(exactDecRes.ok, true, `seed=0x${seed.toString(16)} tag=exact-max-msg-dec`);
  assert.equal(exactDecRes.value.body, exactMaxBody, `seed=0x${seed.toString(16)} tag=exact-max-msg-body`);

  const overEncRes = encodeMessage({ ...baseMsg, body: overMaxBody });
  assert.equal(overEncRes.ok, false, `seed=0x${seed.toString(16)} tag=over-max-msg-enc`);
  assert.equal(overEncRes.error.code, 'LIMIT_EXCEEDED', `seed=0x${seed.toString(16)} tag=over-max-msg-enc-code`);
  const overRawJson = utf8.encode(JSON.stringify({ ...baseMsg, body: overMaxBody }));
  assert.equal(overRawJson.byteLength, MAX_MESSAGE_BYTES + 1, `seed=0x${seed.toString(16)} tag=over-max-msg-raw-len`);
  const overDecRes = decodeMessage(overRawJson);
  assert.equal(overDecRes.ok, false, `seed=0x${seed.toString(16)} tag=over-max-msg-dec`);
  assert.equal(overDecRes.error.code, 'LIMIT_EXCEEDED', `seed=0x${seed.toString(16)} tag=over-max-msg-dec-code`);

  // Lying Uint8Array subclass & Proxy(Uint8Array) on decodeMessage
  class LyingBytes extends Uint8Array {
    get byteLength() {
      getterHits++;
      return 10;
    }
  }
  const bigLying = new LyingBytes(MAX_MESSAGE_BYTES + 1);
  const lyingRes = decodeMessage(bigLying);
  assert.equal(lyingRes.ok, false, `seed=0x${seed.toString(16)} tag=msg-lying-bytes`);
  assert.equal(lyingRes.error.code, 'LIMIT_EXCEEDED', `seed=0x${seed.toString(16)} tag=msg-lying-code`);
  const proxyRes = decodeMessage(new Proxy(utf8.encode('{}'), {}));
  assert.equal(proxyRes.ok, false, `seed=0x${seed.toString(16)} tag=msg-proxy-bytes`);
  assert.equal(proxyRes.error.code, 'INVALID_INPUT', `seed=0x${seed.toString(16)} tag=msg-proxy-code`);

  // UTF-8 BOM & duplicate JSON key on decodeMessage
  const bomRes = decodeMessage(Uint8Array.from([0xef, 0xbb, 0xbf, ...probeRes.value]));
  assert.equal(bomRes.ok, false, `seed=0x${seed.toString(16)} tag=msg-bom`);
  assert.equal(bomRes.error.code, 'INVALID_INPUT', `seed=0x${seed.toString(16)} tag=msg-bom-code`);
  const dupJson = utf8.encode(`{"format":"${MESSAGE_FORMAT}",${JSON.stringify(baseMsg).slice(1)}`);
  const dupRes = decodeMessage(dupJson);
  assert.equal(dupRes.ok, false, `seed=0x${seed.toString(16)} tag=msg-dup-key`);
  assert.equal(dupRes.error.code, 'INVALID_INPUT', `seed=0x${seed.toString(16)} tag=msg-dup-key-code`);

  assert.equal(getterHits, 0, `seed=0x${seed.toString(16)} tag=msg-getter-hits`);
});

test('PBT: createDurableTradeChat PRNG-scheduled multi-seed stateful campaign, security refusals, byte caps, and lifecycle guards', async () => {
  const masterSeed = 0x20e50002;
  const masterRng = createPrng(masterSeed);
  const provider = createLocalNobleNostrProvider();

  const aliceSecret = makeDeterministicSecret(masterRng);
  const bobSecret = makeDeterministicSecret(masterRng);
  const outsiderSecret = makeDeterministicSecret(masterRng);
  const aliceKeyCopy = aliceSecret.slice();
  const bobKeyCopy = bobSecret.slice();
  const aliceStore = new Store();
  const bobStore = new Store();
  const aliceVault = new EncryptedVaultService(aliceStore, crypto, { lifecycle: false });
  const bobVault = new EncryptedVaultService(bobStore, crypto, { lifecycle: false });
  const activeChats = [];

  try {
    const alicePub = await provider.publicKey(aliceSecret);
    const bobPub = await provider.publicKey(bobSecret);
    const outsiderPub = await provider.publicKey(outsiderSecret);
    assert.notEqual(alicePub, bobPub, `seed=0x${masterSeed.toString(16)} tag=distinct-pubs`);
    const participants = [alicePub, bobPub];

    const aliceSession = await aliceVault.create(PASS);
    const bobSession = await bobVault.create(PASS);
    assert.equal(aliceSession.ok, true, `seed=0x${masterSeed.toString(16)} tag=alice-vault-create`);
    assert.equal(bobSession.ok, true, `seed=0x${masterSeed.toString(16)} tag=bob-vault-create`);

    // 1. Invalid createDurableTradeChat option refusals
    const optBinding = Object.freeze({ chain: 'evm', networkId: 'local-evm', deploymentId: 'basic-v1', tradeId: masterRng.hex(32) });
    const baseOpts = {
      vault: aliceVault,
      session: aliceSession.value,
      provider,
      binding: optBinding,
      participants,
      selfPublicKey: alicePub,
      now: () => 1_800_000_000,
      nowMs: () => 10_000,
    };
    const badOptionCases = [
      ['maxMsg-0', { maxMessages: 0 }, 'INVALID_INPUT'],
      ['maxMsg-neg', { maxMessages: -1 }, 'INVALID_INPUT'],
      ['maxMsg-over', { maxMessages: MAX_HISTORY_MESSAGES + 1 }, 'INVALID_INPUT'],
      ['maxMsg-float', { maxMessages: 2.5 }, 'INVALID_INPUT'],
      ['maxBytes-0', { maxHistoryBytes: 0 }, 'INVALID_INPUT'],
      ['maxBytes-neg', { maxHistoryBytes: -1 }, 'INVALID_INPUT'],
      ['maxBytes-over', { maxHistoryBytes: MAX_HISTORY_BYTES + 1 }, 'INVALID_INPUT'],
      ['maxBytes-float', { maxHistoryBytes: 100.5 }, 'INVALID_INPUT'],
      ['bad-binding', { binding: { ...optBinding, chain: 'unknown' } }, 'INVALID_INPUT'],
      ['self-outside', { selfPublicKey: outsiderPub }, 'UNAUTHORIZED'],
      ['dup-participants', { participants: [alicePub, alicePub] }, 'INVALID_INPUT'],
    ];
    for (const [label, override, expectedCode] of badOptionCases) {
      const r = createDurableTradeChat({ ...baseOpts, ...override });
      assert.equal(r.ok, false, `seed=0x${masterSeed.toString(16)} tag=opt-bad-${label}`);
      assert.equal(r.error.code, expectedCode, `seed=0x${masterSeed.toString(16)} tag=opt-bad-code-${label}`);
    }

    // Seed one unrelated non-HISTORY_FORMAT chat record in Alice's vault
    const unrelatedPayload = encodeBase64url(utf8.encode(JSON.stringify({ format: 'other-chat-note', v: 1 })));
    const commitUnrelated = await aliceVault.commit(aliceSession.value.sessionId, aliceSession.value.revision, [
      { op: 'put', record: { id: masterRng.hex(16), kind: 'chat', schemaVersion: 1, payload: unrelatedPayload } },
    ]);
    assert.equal(commitUnrelated.ok, true, `seed=0x${masterSeed.toString(16)} tag=seed-unrelated-record`);

    // Global cross-seed non-vacuity counters
    let sendCount = 0;
    let aliceRetryDupCount = 0;
    let bobRetryDupCount = 0;
    let aliceOutboundConflictCount = 0;
    let bobOutboundConflictCount = 0;
    let inboundConflictCount = 0;
    let receiveNewCount = 0;
    let bobReceiveDupCount = 0;
    let aliceReceiveDupCount = 0;
    let persistedOutOfOrderCount = 0;
    let sendLimitExceeded = 0;
    let receiveLimitExceeded = 0;
    let crossSenderSameMsgId = 0;
    let crossConversationSkipped = 0;
    let aliceTotalRecordsInVault = 1; // 1 unrelated non-HISTORY_FORMAT record
    let bobTotalRecordsInVault = 0;
    let firstConvWrapForCrossTest = null;
    let sendOrderCounter = 0;

    // 2. Multi-seed PRNG-driven stateful campaigns across 3 distinct conversations (reusing initialized vaults)
    const campaignSeeds = [0x20e50002, 0x20e50003, 0x20e50004];
    for (let sIdx = 0; sIdx < campaignSeeds.length; sIdx++) {
      const seed = campaignSeeds[sIdx];
      const rng = createPrng(seed);
      const termsHash = rng.hex(32);
      const binding = Object.freeze({ chain: sIdx % 2 === 0 ? 'evm' : 'solana', networkId: `net-${sIdx}`, deploymentId: 'basic-v1', tradeId: termsHash });
      let nowSec = 1_800_000_000 + sIdx * 10_000;
      let nowMs = 10_000 + sIdx * 1_000;
      const maxMessages = 5;

      const aliceChatRes = createDurableTradeChat({
        vault: aliceVault,
        session: aliceSession.value,
        provider,
        binding,
        participants,
        selfPublicKey: alicePub,
        maxMessages,
        now: () => nowSec,
        nowMs: () => nowMs,
      });
      const bobChatRes = createDurableTradeChat({
        vault: bobVault,
        session: bobSession.value,
        provider,
        binding,
        participants,
        selfPublicKey: bobPub,
        maxMessages,
        now: () => nowSec,
        nowMs: () => nowMs,
      });
      assert.equal(aliceChatRes.ok, true, `seed=0x${seed.toString(16)} tag=alice-chat-create`);
      assert.equal(bobChatRes.ok, true, `seed=0x${seed.toString(16)} tag=bob-chat-create`);
      const aliceChat = aliceChatRes.value;
      const bobChat = bobChatRes.value;
      activeChats.push(aliceChat, bobChat);
      assert.equal(aliceChat.conversationId, bobChat.conversationId, `seed=0x${seed.toString(16)} tag=shared-conv-id`);

      const aliceModel = [];
      const bobModel = [];
      const aliceSent = [];
      const bobSent = [];
      const bobInbox = [];
      const aliceInbox = [];
      const sendOrderByKey = new Map();
      const aliceSkippedBefore = aliceTotalRecordsInVault;
      const bobSkippedBefore = bobTotalRecordsInVault;

      const mkMsgBytes = (senderPub, recipientPub, messageId, body) => {
        const res = encodeMessage({
          format: MESSAGE_FORMAT,
          version: 1,
          binding,
          termsHash,
          messageId,
          sender: senderPub,
          recipient: recipientPub,
          kind: 'text',
          createdAt: nowSec,
          body,
        });
        assert.equal(res.ok, true, `seed=0x${seed.toString(16)} tag=mk-msg-${messageId}`);
        return res.value;
      };

      const doSend = async (who, messageId, body, tag, exactBytes = null) => {
        const isAlice = who === 'alice';
        const chat = isAlice ? aliceChat : bobChat;
        const secret = isAlice ? aliceSecret : bobSecret;
        const keyCopy = isAlice ? aliceKeyCopy : bobKeyCopy;
        const model = isAlice ? aliceModel : bobModel;
        const sentList = isAlice ? aliceSent : bobSent;
        const peerInbox = isAlice ? bobInbox : aliceInbox;
        const senderPub = isAlice ? alicePub : bobPub;
        const recipientPub = isAlice ? bobPub : alicePub;
        const msgBytes = exactBytes ?? mkMsgBytes(senderPub, recipientPub, messageId, body);

        const res = await chat.send(msgBytes, secret);
        assert.deepEqual(secret, keyCopy, `${tag}: caller secret intact`);
        const existing = model.find(m => m.sender === senderPub && m.messageId === messageId);
        if (existing) {
          if (exactBytes === null || existing.body !== body) {
            assert.equal(res.ok, false, `${tag}: conflicting send must fail`);
            assert.equal(res.error.code, 'CONFLICT', `${tag}: CONFLICT code`);
            if (isAlice) aliceOutboundConflictCount++;
            else bobOutboundConflictCount++;
          } else {
            assert.equal(res.ok, true, `${tag}: idempotent retry must succeed`);
            assert.equal(res.value.duplicate, true, `${tag}: duplicate true`);
            assert.equal(res.value.recordId, existing.recordId, `${tag}: same recordId`);
            assert.equal(res.value.receivedSequence, existing.receivedSequence, `${tag}: same seq`);
            if (isAlice) aliceRetryDupCount++;
            else bobRetryDupCount++;
          }
          return res;
        }
        if (model.length >= maxMessages) {
          assert.equal(res.ok, false, `${tag}: send at maxMessages must refuse`);
          assert.equal(res.error.code, 'LIMIT_EXCEEDED', `${tag}: send LIMIT_EXCEEDED`);
          sendLimitExceeded++;
          return res;
        }
        assert.equal(res.ok, true, `${tag}: new send must succeed`);
        assert.equal(res.value.duplicate, false, `${tag}: new send duplicate false`);
        assert.equal(res.value.receivedSequence, model.length + 1, `${tag}: contiguous sequence`);
        const sendOrder = ++sendOrderCounter;
        sendOrderByKey.set(`${senderPub}:${messageId}`, sendOrder);
        model.push({
          messageId,
          sender: senderPub,
          body,
          recordId: res.value.recordId,
          receivedSequence: res.value.receivedSequence,
          direction: 'outbound',
        });
        if (isAlice) aliceTotalRecordsInVault++;
        else bobTotalRecordsInVault++;
        const item = { msgBytes, wrap: res.value.recipientWrap, messageId, sender: senderPub, body };
        sentList.push(item);
        peerInbox.push(item);
        if (!firstConvWrapForCrossTest && isAlice) firstConvWrapForCrossTest = res.value.recipientWrap;
        sendCount++;
        return res;
      };

      const doReceive = async (who, item, tag) => {
        const isAlice = who === 'alice';
        const chat = isAlice ? aliceChat : bobChat;
        const secret = isAlice ? aliceSecret : bobSecret;
        const model = isAlice ? aliceModel : bobModel;

        const res = await chat.receive(item.wrap, secret);
        const existing = model.find(m => m.sender === item.sender && m.messageId === item.messageId);
        if (existing) {
          if (existing.body !== item.body) {
            assert.equal(res.ok, false, `${tag}: conflicting inbound must fail`);
            assert.equal(res.error.code, 'CONFLICT', `${tag}: inbound CONFLICT`);
            inboundConflictCount++;
          } else {
            assert.equal(res.ok, true, `${tag}: dup receive succeeds`);
            assert.equal(res.value.duplicate, true, `${tag}: dup receive flag`);
            assert.equal(res.value.recordId, existing.recordId, `${tag}: same recordId`);
            assert.equal(res.value.receivedSequence, existing.receivedSequence, `${tag}: same seq`);
            if (isAlice) aliceReceiveDupCount++;
            else bobReceiveDupCount++;
          }
          return res;
        }
        if (model.length >= maxMessages) {
          assert.equal(res.ok, false, `${tag}: receive at maxMessages must refuse`);
          assert.equal(res.error.code, 'LIMIT_EXCEEDED', `${tag}: receive LIMIT_EXCEEDED`);
          receiveLimitExceeded++;
          return res;
        }
        assert.equal(res.ok, true, `${tag}: new receive succeeds`);
        assert.equal(res.value.duplicate, false, `${tag}: new receive dup false`);
        assert.equal(res.value.receivedSequence, model.length + 1, `${tag}: contiguous recv seq`);
        model.push({
          messageId: item.messageId,
          sender: item.sender,
          body: item.body,
          recordId: res.value.recordId,
          receivedSequence: res.value.receivedSequence,
          direction: 'inbound',
        });
        if (isAlice) aliceTotalRecordsInVault++;
        else bobTotalRecordsInVault++;
        receiveNewCount++;
        return res;
      };

      // Seed 0: explicitly exercise cross-sender same-messageId coexistence + inbound conflict
      if (sIdx === 0) {
        const sharedId = rng.hex(16);
        await doSend('alice', sharedId, `a-shared-${randomUtf8Body(rng, 16)}`, `seed=0x${seed.toString(16)} tag=cross-sender-a`);
        await doSend('bob', sharedId, `b-shared-${randomUtf8Body(rng, 16)}`, `seed=0x${seed.toString(16)} tag=cross-sender-b`);
        await doReceive('bob', bobInbox.shift(), `seed=0x${seed.toString(16)} tag=cross-sender-bob-recv`);
        await doReceive('alice', aliceInbox.shift(), `seed=0x${seed.toString(16)} tag=cross-sender-alice-recv`);
        crossSenderSameMsgId++;

        const altChatRes = createTradeChat({
          binding,
          participants,
          selfPublicKey: alicePub,
          provider,
          now: () => nowSec + 1,
        });
        assert.equal(altChatRes.ok, true, `seed=0x${seed.toString(16)} tag=alt-chat-create`);
        try {
          const altBody = 'CONFLICTING_INBOUND_BODY';
          const altBytes = mkMsgBytes(alicePub, bobPub, sharedId, altBody);
          const altSent = await altChatRes.value.send(new TextDecoder().decode(altBytes), aliceSecret);
          assert.equal(altSent.ok, true, `seed=0x${seed.toString(16)} tag=alt-chat-send`);
          await doReceive('bob', { wrap: altSent.value.recipientWrap, messageId: sharedId, sender: alicePub, body: altBody }, `seed=0x${seed.toString(16)} tag=inbound-conflict`);
        } finally {
          altChatRes.value.close();
        }
      }

      // On conversation 2 (sIdx === 1), run sole-cause security refusals on a NON-FULL bobChat BEFORE the PRNG loop!
      if (sIdx === 1) {
        // Send one valid conv-1 message from Alice so tamperedWrap & wrongKeyRecv test SOLE-CAUSE mutations on a conv-1 wrap
        await doSend('alice', rng.hex(16), `conv1-seed-${randomUtf8Body(rng, 16)}`, `seed=0x${seed.toString(16)} tag=sec-seed-alice`);
        assert.ok(bobModel.length < maxMessages, `seed=0x${seed.toString(16)} tag=sec-bob-nonfull`);
        const sameConvWrap = aliceSent[0].wrap;
        const writesBefore = bobStore.writes;

        // 1. Sole-cause wrong-conversation wrap (valid wrap from conv 0 between same Alice & Bob) -> UNAUTHORIZED
        assert.ok(firstConvWrapForCrossTest, `seed=0x${seed.toString(16)} tag=has-conv0-wrap`);
        const wrongConv = await bobChat.receive(firstConvWrapForCrossTest, bobSecret);
        assert.equal(wrongConv.ok, false, `seed=0x${seed.toString(16)} tag=sec-wrong-conv`);
        assert.equal(wrongConv.error.code, 'UNAUTHORIZED', `seed=0x${seed.toString(16)} tag=sec-wrong-conv-code`);

        // 2. Sole-cause tampered signature on valid same-conversation wrap -> INVALID_INPUT
        const tamperedWrap = { ...sameConvWrap, sig: `${sameConvWrap.sig.slice(0, -2)}${sameConvWrap.sig.endsWith('00') ? '01' : '00'}` };
        const badTamper = await bobChat.receive(tamperedWrap, bobSecret);
        assert.equal(badTamper.ok, false, `seed=0x${seed.toString(16)} tag=sec-tampered-wrap`);
        assert.equal(badTamper.error.code, 'INVALID_INPUT', `seed=0x${seed.toString(16)} tag=sec-tampered-wrap-code`);

        // 3. Sole-cause wrong recipient secret key on valid same-conversation wrap -> UNAUTHORIZED
        const wrongKeyRecv = await bobChat.receive(sameConvWrap, outsiderSecret);
        assert.equal(wrongKeyRecv.ok, false, `seed=0x${seed.toString(16)} tag=sec-wrong-key-recv`);
        assert.equal(wrongKeyRecv.error.code, 'UNAUTHORIZED', `seed=0x${seed.toString(16)} tag=sec-wrong-key-recv-code`);

        // 4. Sole-cause outsider-authored wrap for this exact conversation -> UNAUTHORIZED
        const outChatRes = createTradeChat({
          binding,
          participants: [outsiderPub, bobPub],
          selfPublicKey: outsiderPub,
          provider,
          now: () => nowSec,
        });
        assert.equal(outChatRes.ok, true, `seed=0x${seed.toString(16)} tag=out-chat`);
        try {
          const outMsg = mkMsgBytes(outsiderPub, bobPub, rng.hex(16), 'from-outsider');
          const outSent = await outChatRes.value.send(new TextDecoder().decode(outMsg), outsiderSecret);
          assert.equal(outSent.ok, true, `seed=0x${seed.toString(16)} tag=out-send`);
          const rejectOutsider = await bobChat.receive(outSent.value.recipientWrap, bobSecret);
          assert.equal(rejectOutsider.ok, false, `seed=0x${seed.toString(16)} tag=sec-outsider-wrap`);
          assert.equal(rejectOutsider.error.code, 'UNAUTHORIZED', `seed=0x${seed.toString(16)} tag=sec-outsider-wrap-code`);
        } finally {
          outChatRes.value.close();
        }
        assert.equal(bobStore.writes, writesBefore, `seed=0x${seed.toString(16)} tag=sec-zero-vault-writes`);
      }

      // PRNG-driven weighted scheduler for 22 steps per seed exercising BOTH Alice and Bob sends, retries, conflicts, dup receives, and out-of-order receives
      for (let step = 0; step < 22; step++) {
        nowSec += rng.nextInt(1, 5);
        nowMs += rng.nextInt(10, 100);
        const tag = `seed=0x${seed.toString(16)} tag=prng-step-${step}`;
        const roll = rng.nextInt(0, 99);

        if (roll < 20) {
          await doSend('alice', rng.hex(16), `a-${step}-${randomUtf8Body(rng, 20)}`, `${tag}-alice-send`);
        } else if (roll < 40) {
          await doSend('bob', rng.hex(16), `b-${step}-${randomUtf8Body(rng, 20)}`, `${tag}-bob-send`);
        } else if (roll < 55 && bobInbox.length > 0) {
          const idx = bobInbox.length >= 2 ? rng.nextInt(1, bobInbox.length - 1) : 0;
          const [item] = bobInbox.splice(idx, 1);
          await doReceive('bob', item, `${tag}-bob-recv`);
        } else if (roll < 70 && aliceInbox.length > 0) {
          const idx = aliceInbox.length >= 2 ? rng.nextInt(1, aliceInbox.length - 1) : 0;
          const [item] = aliceInbox.splice(idx, 1);
          await doReceive('alice', item, `${tag}-alice-recv`);
        } else if (roll < 75 && aliceSent.length > 0) {
          const prev = rng.pick(aliceSent);
          await doSend('alice', prev.messageId, prev.body, `${tag}-alice-retry`, prev.msgBytes);
        } else if (roll < 80 && bobSent.length > 0) {
          const prev = rng.pick(bobSent);
          await doSend('bob', prev.messageId, prev.body, `${tag}-bob-retry`, prev.msgBytes);
        } else if (roll < 84 && aliceSent.length > 0) {
          const prev = rng.pick(aliceSent);
          await doSend('alice', prev.messageId, `${prev.body}-TAMPERED`, `${tag}-alice-conflict`);
        } else if (roll < 88 && bobSent.length > 0) {
          const prev = rng.pick(bobSent);
          await doSend('bob', prev.messageId, `${prev.body}-TAMPERED`, `${tag}-bob-conflict`);
        } else if (roll < 94 && aliceSent.length > 0 && bobModel.some(m => m.sender === alicePub)) {
          const delivered = aliceSent.find(e => bobModel.some(m => m.sender === alicePub && m.messageId === e.messageId));
          if (delivered) await doReceive('bob', delivered, `${tag}-bob-recv-dup`);
        } else if (bobSent.length > 0 && aliceModel.some(m => m.sender === bobPub)) {
          const delivered = bobSent.find(e => aliceModel.some(m => m.sender === bobPub && m.messageId === e.messageId));
          if (delivered) await doReceive('alice', delivered, `${tag}-alice-recv-dup`);
        }
      }

      // Drain remaining inbox queues in reverse order (ensuring persisted out-of-order pairs and receive-over-cap!)
      while (bobModel.length < maxMessages && bobInbox.length > 0) {
        await doReceive('bob', bobInbox.pop(), `seed=0x${seed.toString(16)} tag=drain-bob`);
      }
      while (aliceModel.length < maxMessages && aliceInbox.length > 0) {
        await doReceive('alice', aliceInbox.pop(), `seed=0x${seed.toString(16)} tag=drain-alice`);
      }
      if (bobModel.length >= maxMessages && bobInbox.length > 0) {
        await doReceive('bob', bobInbox.shift(), `seed=0x${seed.toString(16)} tag=recv-over-cap-bob`);
      }
      if (aliceModel.length >= maxMessages && aliceInbox.length > 0) {
        await doReceive('alice', aliceInbox.shift(), `seed=0x${seed.toString(16)} tag=recv-over-cap-alice`);
      }

      // Verify full Alice & Bob list() parity and count genuinely PERSISTED out-of-order inbound arrivals
      const countPersistedInversions = msgs => {
        let inversions = 0;
        const inboundOrders = [];
        for (const m of msgs) {
          if (m.direction !== 'inbound') continue;
          const ord = sendOrderByKey.get(`${m.message.sender}:${m.message.messageId}`);
          if (ord !== undefined) {
            if (inboundOrders.some(prev => prev > ord)) inversions++;
            inboundOrders.push(ord);
          }
        }
        return inversions;
      };

      const aliceList = await aliceChat.list(aliceSecret);
      assert.equal(aliceList.ok, true, `seed=0x${seed.toString(16)} tag=alice-list`);
      assertDeepFrozen(aliceList.value, `seed=0x${seed.toString(16)} tag=alice-list-frozen`);
      assert.equal(aliceList.value.provenance, 'native-reauthenticated-local-history', `seed=0x${seed.toString(16)} tag=alice-prov`);
      assert.equal(aliceList.value.economicAuthority, false, `seed=0x${seed.toString(16)} tag=alice-econ`);
      assert.equal(aliceList.value.skippedRecords, aliceSkippedBefore, `seed=0x${seed.toString(16)} tag=alice-skipped`);
      if (sIdx > 0 && aliceSkippedBefore > 1) crossConversationSkipped++;
      assert.equal(aliceList.value.messages.length, aliceModel.length, `seed=0x${seed.toString(16)} tag=alice-len`);
      for (let k = 0; k < aliceModel.length; k++) {
        const m = aliceList.value.messages[k];
        assert.equal(m.receivedSequence, k + 1, `seed=0x${seed.toString(16)} tag=alice-seq-${k}`);
        assert.equal(m.recordId, aliceModel[k].recordId, `seed=0x${seed.toString(16)} tag=alice-recid-${k}`);
        assert.equal(m.direction, aliceModel[k].direction, `seed=0x${seed.toString(16)} tag=alice-dir-${k}`);
        assert.equal(m.message.messageId, aliceModel[k].messageId, `seed=0x${seed.toString(16)} tag=alice-msgid-${k}`);
        assert.equal(m.message.body, aliceModel[k].body, `seed=0x${seed.toString(16)} tag=alice-body-${k}`);
      }
      persistedOutOfOrderCount += countPersistedInversions(aliceList.value.messages);

      const bobList = await bobChat.list(bobSecret);
      assert.equal(bobList.ok, true, `seed=0x${seed.toString(16)} tag=bob-list`);
      assertDeepFrozen(bobList.value, `seed=0x${seed.toString(16)} tag=bob-list-frozen`);
      assert.equal(bobList.value.provenance, 'native-reauthenticated-local-history', `seed=0x${seed.toString(16)} tag=bob-prov`);
      assert.equal(bobList.value.economicAuthority, false, `seed=0x${seed.toString(16)} tag=bob-econ`);
      assert.equal(bobList.value.skippedRecords, bobSkippedBefore, `seed=0x${seed.toString(16)} tag=bob-skipped`);
      assert.equal(bobList.value.messages.length, bobModel.length, `seed=0x${seed.toString(16)} tag=bob-len`);
      for (let k = 0; k < bobModel.length; k++) {
        const m = bobList.value.messages[k];
        assert.equal(m.receivedSequence, k + 1, `seed=0x${seed.toString(16)} tag=bob-seq-${k}`);
        assert.equal(m.recordId, bobModel[k].recordId, `seed=0x${seed.toString(16)} tag=bob-recid-${k}`);
        assert.equal(m.direction, bobModel[k].direction, `seed=0x${seed.toString(16)} tag=bob-dir-${k}`);
        assert.equal(m.message.messageId, bobModel[k].messageId, `seed=0x${seed.toString(16)} tag=bob-msgid-${k}`);
        assert.equal(m.message.body, bobModel[k].body, `seed=0x${seed.toString(16)} tag=bob-body-${k}`);
      }
      persistedOutOfOrderCount += countPersistedInversions(bobList.value.messages);

      // Close chats cleanly before next conversation (except keep last pair for abort/lock tests)
      if (sIdx < campaignSeeds.length - 1) {
        aliceChat.close();
        bobChat.close();
      }
    }

    // 3. Tight maxHistoryBytes ceiling test (send & receive return LIMIT_EXCEEDED while retry of existing messageId succeeds)
    const byteTerms = masterRng.hex(32);
    const byteBinding = Object.freeze({ chain: 'evm', networkId: 'byte-cap-net', deploymentId: 'basic-v1', tradeId: byteTerms });
    const byteAliceRes = createDurableTradeChat({
      vault: aliceVault,
      session: aliceSession.value,
      provider,
      binding: byteBinding,
      participants,
      selfPublicKey: alicePub,
      maxMessages: 16,
      maxHistoryBytes: 4_500, // fits 1 encrypted history record (~3.1 KB), refuses 2nd (~6.2 KB)!
      now: () => 1_800_500_000,
      nowMs: () => 50_000,
    });
    const byteBobRes = createDurableTradeChat({
      vault: bobVault,
      session: bobSession.value,
      provider,
      binding: byteBinding,
      participants,
      selfPublicKey: bobPub,
      maxMessages: 16,
      maxHistoryBytes: 4_500,
      now: () => 1_800_500_000,
      nowMs: () => 50_000,
    });
    assert.equal(byteAliceRes.ok, true, `seed=0x${masterSeed.toString(16)} tag=bytecap-alice-create`);
    assert.equal(byteBobRes.ok, true, `seed=0x${masterSeed.toString(16)} tag=bytecap-bob-create`);
    activeChats.push(byteAliceRes.value, byteBobRes.value);

    const mkByteMsg = (sender, recipient, id, body) => {
      const r = encodeMessage({
        format: MESSAGE_FORMAT, version: 1, binding: byteBinding, termsHash: byteTerms,
        messageId: id, sender, recipient, kind: 'text', createdAt: 1_800_500_000, body,
      });
      assert.equal(r.ok, true, `seed=0x${masterSeed.toString(16)} tag=bytecap-mk-${id}`);
      return r.value;
    };
    const m1Bytes = mkByteMsg(alicePub, bobPub, masterRng.hex(16), 'x'.repeat(300));
    const m2Bytes = mkByteMsg(alicePub, bobPub, masterRng.hex(16), 'y'.repeat(300));
    const s1 = await byteAliceRes.value.send(m1Bytes, aliceSecret);
    assert.equal(s1.ok, true, `seed=0x${masterSeed.toString(16)} tag=bytecap-first-send-ok`);
    const s2 = await byteAliceRes.value.send(m2Bytes, aliceSecret);
    assert.equal(s2.ok, false, `seed=0x${masterSeed.toString(16)} tag=bytecap-second-send-refused`);
    assert.equal(s2.error.code, 'LIMIT_EXCEEDED', `seed=0x${masterSeed.toString(16)} tag=bytecap-second-send-code`);
    const s1Retry = await byteAliceRes.value.send(m1Bytes, aliceSecret);
    assert.equal(s1Retry.ok, true, `seed=0x${masterSeed.toString(16)} tag=bytecap-retry-ok`);
    assert.equal(s1Retry.value.duplicate, true, `seed=0x${masterSeed.toString(16)} tag=bytecap-retry-dup`);

    const bRecv1 = await byteBobRes.value.receive(s1.value.recipientWrap, bobSecret);
    assert.equal(bRecv1.ok, true, `seed=0x${masterSeed.toString(16)} tag=bytecap-bob-recv1-ok`);
    const bigAliceRes = createDurableTradeChat({
      vault: aliceVault, session: aliceSession.value, provider, binding: byteBinding, participants,
      selfPublicKey: alicePub, maxMessages: 16, maxHistoryBytes: MAX_HISTORY_BYTES,
      now: () => 1_800_500_005, nowMs: () => 50_005,
    });
    assert.equal(bigAliceRes.ok, true, `seed=0x${masterSeed.toString(16)} tag=bytecap-big-alice`);
    activeChats.push(bigAliceRes.value);
    const s2Unbounded = await bigAliceRes.value.send(m2Bytes, aliceSecret);
    assert.equal(s2Unbounded.ok, true, `seed=0x${masterSeed.toString(16)} tag=bytecap-unbounded-send`);
    const bRecv2 = await byteBobRes.value.receive(s2Unbounded.value.recipientWrap, bobSecret);
    assert.equal(bRecv2.ok, false, `seed=0x${masterSeed.toString(16)} tag=bytecap-bob-recv2-refused`);
    assert.equal(bRecv2.error.code, 'LIMIT_EXCEEDED', `seed=0x${masterSeed.toString(16)} tag=bytecap-bob-recv2-code`);

    // 4. Unauthorized list(), pre-aborted send/receive/list, explicit close(), and vault.lockAll() lease invalidation
    const lastAlice = activeChats[activeChats.length - 3];
    const lastBob = activeChats[activeChats.length - 2];

    const unauthBob = await lastAlice.list(bobSecret);
    assert.equal(unauthBob.ok, false, `seed=0x${masterSeed.toString(16)} tag=unauth-bob`);
    assert.equal(unauthBob.error.code, 'UNAUTHORIZED', `seed=0x${masterSeed.toString(16)} tag=unauth-bob-code`);
    const unauthOutsider = await lastAlice.list(outsiderSecret);
    assert.equal(unauthOutsider.ok, false, `seed=0x${masterSeed.toString(16)} tag=unauth-outsider`);
    assert.equal(unauthOutsider.error.code, 'UNAUTHORIZED', `seed=0x${masterSeed.toString(16)} tag=unauth-outsider-code`);

    const ac = new AbortController();
    ac.abort();
    const cancelList = await lastAlice.list(aliceSecret, ac.signal);
    assert.equal(cancelList.ok, false, `seed=0x${masterSeed.toString(16)} tag=cancel-list`);
    assert.equal(cancelList.error.code, 'CANCELLED', `seed=0x${masterSeed.toString(16)} tag=cancel-list-code`);
    const cancelSend = await lastAlice.send(m1Bytes, aliceSecret, ac.signal);
    assert.equal(cancelSend.ok, false, `seed=0x${masterSeed.toString(16)} tag=cancel-send`);
    assert.equal(cancelSend.error.code, 'CANCELLED', `seed=0x${masterSeed.toString(16)} tag=cancel-send-code`);
    const cancelRecv = await lastBob.receive(s1.value.recipientWrap, bobSecret, ac.signal);
    assert.equal(cancelRecv.ok, false, `seed=0x${masterSeed.toString(16)} tag=cancel-recv`);
    assert.equal(cancelRecv.error.code, 'CANCELLED', `seed=0x${masterSeed.toString(16)} tag=cancel-recv-code`);

    lastAlice.close();
    const lockedList = await lastAlice.list(aliceSecret);
    assert.equal(lockedList.ok, false, `seed=0x${masterSeed.toString(16)} tag=locked-list`);
    assert.equal(lockedList.error.code, 'LOCKED', `seed=0x${masterSeed.toString(16)} tag=locked-list-code`);
    const lockedSend = await lastAlice.send(m1Bytes, aliceSecret);
    assert.equal(lockedSend.ok, false, `seed=0x${masterSeed.toString(16)} tag=locked-send`);
    assert.equal(lockedSend.error.code, 'LOCKED', `seed=0x${masterSeed.toString(16)} tag=locked-send-code`);
    const lockedRecv = await lastAlice.receive(s1.value.recipientWrap, aliceSecret);
    assert.equal(lockedRecv.ok, false, `seed=0x${masterSeed.toString(16)} tag=locked-recv`);
    assert.equal(lockedRecv.error.code, 'LOCKED', `seed=0x${masterSeed.toString(16)} tag=locked-recv-code`);

    bobVault.lockAll();
    const vaultLockedBob = await lastBob.list(bobSecret);
    assert.equal(vaultLockedBob.ok, false, `seed=0x${masterSeed.toString(16)} tag=vault-lock-bob`);
    assert.equal(vaultLockedBob.error.code, 'LOCKED', `seed=0x${masterSeed.toString(16)} tag=vault-lock-bob-code`);

    // Strict separate non-vacuity assertions across the 3-seed stateful campaign
    assert.ok(sendCount >= 12, `seed=0x${masterSeed.toString(16)} tag=cov-send`);
    assert.ok(aliceRetryDupCount >= 1 && bobRetryDupCount >= 1, `seed=0x${masterSeed.toString(16)} tag=cov-both-retry-dup`);
    assert.ok(aliceOutboundConflictCount >= 1 && bobOutboundConflictCount >= 1, `seed=0x${masterSeed.toString(16)} tag=cov-both-outbound-conflict`);
    assert.ok(inboundConflictCount >= 1, `seed=0x${masterSeed.toString(16)} tag=cov-inbound-conflict`);
    assert.ok(receiveNewCount >= 6, `seed=0x${masterSeed.toString(16)} tag=cov-recv-new`);
    assert.ok(bobReceiveDupCount >= 1 && aliceReceiveDupCount >= 1, `seed=0x${masterSeed.toString(16)} tag=cov-both-recv-dup`);
    assert.ok(persistedOutOfOrderCount >= 1, `seed=0x${masterSeed.toString(16)} tag=cov-persisted-out-of-order`);
    assert.ok(sendLimitExceeded >= 1, `seed=0x${masterSeed.toString(16)} tag=cov-send-limit`);
    assert.ok(receiveLimitExceeded >= 1, `seed=0x${masterSeed.toString(16)} tag=cov-recv-limit`);
    assert.ok(crossSenderSameMsgId >= 1, `seed=0x${masterSeed.toString(16)} tag=cov-cross-sender-same-id`);
    assert.ok(crossConversationSkipped >= 1, `seed=0x${masterSeed.toString(16)} tag=cov-cross-conv-skipped`);
  } finally {
    for (const chat of activeChats) chat.close();
    aliceVault.dispose();
    bobVault.dispose();
    aliceSecret.fill(0);
    bobSecret.fill(0);
    outsiderSecret.fill(0);
    aliceKeyCopy.fill(0);
    bobKeyCopy.fill(0);
  }
});
