import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_MESSAGE_BYTES,
  MAX_TEXT_BYTES,
  MESSAGE_FORMAT,
  createDurableTradeChat,
  decodeMessage,
  encodeMessage,
} from '../index.ts';
import { createLocalNobleNostrProvider } from '../../nostr-crypto/index.ts';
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
  return { nextU32, nextInt, pick, bytes, hex };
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
  // Keep strictly within [1, 2^255 - 1] < secp256k1 order n
  key[0] &= 0x7f;
  key[31] |= 1;
  return key;
}

test('PBT: encodeMessage/decodeMessage UTF-8 roundtrip, exact byte ceilings, MessageExpectation drift, and hostile reflection', () => {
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

    // Exact roundtrip with matching MessageExpectation + defensive copy verification
    const copy = encoded.value.slice();
    const decoded = decodeMessage(copy, { binding, sender, recipient });
    assert.equal(decoded.ok, true, `${tag}: decodeMessage must succeed`);
    assert.deepEqual(decoded.value, msg, `${tag}: exact value preservation`);
    assertDeepFrozen(decoded.value, tag);
    // Caller's input buffer must NOT be mutated by decodeMessage (it copies internally and wipes only its own copy)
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

    // Lone surrogate in body -> INVALID_INPUT
    const surrogate = i % 2 === 0 ? '\ud800' : '\udfff';
    const badSurr = encodeMessage({ ...msg, body: `x${surrogate}y` });
    assert.equal(badSurr.ok, false, `${tag}: lone surrogate must fail`);
    assert.equal(badSurr.error.code, 'INVALID_INPUT', `${tag}: lone surrogate code`);

    // Hostile getter trap on message object -> INVALID_INPUT, 0 getter hits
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

  // JSON escape expansion hitting MAX_MESSAGE_BYTES while body <= MAX_TEXT_BYTES
  // Each '"' expands from 1 byte to 2 bytes ('\"'), so 13,000 quotes = 13,000 body bytes (< 16,384) -> > 26,000 JSON bytes (> 24,576)!
  const expandedBody = '"'.repeat(13_000);
  assert.ok(utf8.encode(expandedBody).byteLength < MAX_TEXT_BYTES, `seed=0x${seed.toString(16)} tag=expand-body-under-text`);
  const expandedRes = encodeMessage({ ...baseMsg, body: expandedBody });
  assert.equal(expandedRes.ok, false, `seed=0x${seed.toString(16)} tag=expand-over-msg-bytes`);
  assert.equal(expandedRes.error.code, 'LIMIT_EXCEEDED', `seed=0x${seed.toString(16)} tag=expand-over-msg-code`);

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
  const goodEnc = encodeMessage(baseMsg).value;
  const bomRes = decodeMessage(Uint8Array.from([0xef, 0xbb, 0xbf, ...goodEnc]));
  assert.equal(bomRes.ok, false, `seed=0x${seed.toString(16)} tag=msg-bom`);
  assert.equal(bomRes.error.code, 'INVALID_INPUT', `seed=0x${seed.toString(16)} tag=msg-bom-code`);
  const dupJson = utf8.encode(`{"format":"${MESSAGE_FORMAT}",${JSON.stringify(baseMsg).slice(1)}`);
  const dupRes = decodeMessage(dupJson);
  assert.equal(dupRes.ok, false, `seed=0x${seed.toString(16)} tag=msg-dup-key`);
  assert.equal(dupRes.error.code, 'INVALID_INPUT', `seed=0x${seed.toString(16)} tag=msg-dup-key-code`);

  assert.equal(getterHits, 0, `seed=0x${seed.toString(16)} tag=msg-getter-hits`);
});

test('PBT: createDurableTradeChat stateful two-party model-checked campaign (dedup, conflict, out-of-order, cap, skip, lock/abort)', async () => {
  const seed = 0x20e50002;
  const rng = createPrng(seed);
  const provider = createLocalNobleNostrProvider();

  const aliceSecret = makeDeterministicSecret(rng);
  const bobSecret = makeDeterministicSecret(rng);
  const outsiderSecret = makeDeterministicSecret(rng);
  const aliceVault = new EncryptedVaultService(new Store(), crypto, { lifecycle: false });
  const bobVault = new EncryptedVaultService(new Store(), crypto, { lifecycle: false });
  let aliceChat;
  let bobChat;

  try {
    const alicePub = await provider.publicKey(aliceSecret);
    const bobPub = await provider.publicKey(bobSecret);
    assert.notEqual(alicePub, bobPub, `seed=0x${seed.toString(16)} tag=distinct-pubs`);
    const participants = [alicePub, bobPub];
    const termsHash = rng.hex(32);
    const binding = Object.freeze({ chain: 'evm', networkId: 'local-evm', deploymentId: 'basic-v1', tradeId: termsHash });

    const aliceSession = await aliceVault.create(PASS);
    const bobSession = await bobVault.create(PASS);
    assert.equal(aliceSession.ok, true, `seed=0x${seed.toString(16)} tag=alice-vault-create`);
    assert.equal(bobSession.ok, true, `seed=0x${seed.toString(16)} tag=bob-vault-create`);

    // Seed one unrelated chat record (different format) in Alice's vault to verify skippedRecords === 1
    const unrelatedPayload = encodeBase64url(utf8.encode(JSON.stringify({ format: 'other-chat-note', v: 1 })));
    const commitUnrelated = await aliceVault.commit(aliceSession.value.sessionId, aliceSession.value.revision, [
      { op: 'put', record: { id: rng.hex(16), kind: 'chat', schemaVersion: 1, payload: unrelatedPayload } },
    ]);
    assert.equal(commitUnrelated.ok, true, `seed=0x${seed.toString(16)} tag=seed-unrelated-record`);

    let nowSec = 1_800_000_000;
    let nowMs = 10_000;
    const maxMessages = 6;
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
    aliceChat = aliceChatRes.value;
    bobChat = bobChatRes.value;
    assert.equal(aliceChat.conversationId, bobChat.conversationId, `seed=0x${seed.toString(16)} tag=shared-conversation-id`);

    // Reference models for Alice & Bob histories
    const aliceModel = []; // { messageId, sender, body, recordId, receivedSequence, direction }
    const bobModel = [];
    const aliceSentEnvelopes = []; // { msgBytes, recipientWrap, messageId, body }
    const bobInboxQueue = []; // pending wraps for out-of-order delivery
    const aliceInboxQueue = [];

    let sendCount = 0;
    let retryDuplicateCount = 0;
    let conflictCount = 0;
    let receiveNewCount = 0;
    let receiveDupCount = 0;
    let limitExceededCount = 0;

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

    const aliceKeyCopy = aliceSecret.slice();
    const bobKeyCopy = bobSecret.slice();

    // Deterministic campaign of 16 operations
    const ops = [
      'alice-send', 'bob-send', 'alice-send', 'bob-recv', 'alice-retry-dup', 'alice-conflict',
      'bob-recv-dup', 'alice-recv', 'bob-send', 'alice-send', 'bob-recv', 'alice-recv',
      'alice-send', 'bob-send', 'alice-send', 'bob-recv',
    ];
    for (let step = 0; step < ops.length; step++) {
      const op = ops[step];
      const tag = `seed=0x${seed.toString(16)} tag=durable-step-${step}-${op}`;
      nowSec += rng.nextInt(1, 5);
      nowMs += rng.nextInt(10, 100);

      if (op === 'alice-send') {
        const messageId = rng.hex(16);
        const body = `alice-${step}-${randomUtf8Body(rng, 24)}`;
        const msgBytes = mkMsgBytes(alicePub, bobPub, messageId, body);
        const res = await aliceChat.send(msgBytes, aliceSecret);
        // Caller secret buffer MUST NOT be wiped by chat.send (chat copies internally!)
        assert.deepEqual(aliceSecret, aliceKeyCopy, `${tag}: caller secret intact`);
        if (aliceModel.length >= maxMessages) {
          assert.equal(res.ok, false, `${tag}: exceeding maxMessages must fail`);
          assert.equal(res.error.code, 'LIMIT_EXCEEDED', `${tag}: LIMIT_EXCEEDED code`);
          limitExceededCount++;
        } else {
          assert.equal(res.ok, true, `${tag}: alice send must succeed`);
          assert.equal(res.value.duplicate, false, `${tag}: new send not duplicate`);
          assert.equal(res.value.receivedSequence, aliceModel.length + 1, `${tag}: contiguous sequence`);
          aliceModel.push({
            messageId,
            sender: alicePub,
            body,
            recordId: res.value.recordId,
            receivedSequence: res.value.receivedSequence,
            direction: 'outbound',
          });
          aliceSentEnvelopes.push({ msgBytes, recipientWrap: res.value.recipientWrap, messageId, body });
          bobInboxQueue.push({ wrap: res.value.recipientWrap, messageId, sender: alicePub, body });
          sendCount++;
        }
      } else if (op === 'bob-send') {
        const messageId = rng.hex(16);
        const body = `bob-${step}-${randomUtf8Body(rng, 24)}`;
        const msgBytes = mkMsgBytes(bobPub, alicePub, messageId, body);
        const res = await bobChat.send(msgBytes, bobSecret);
        assert.deepEqual(bobSecret, bobKeyCopy, `${tag}: bob caller secret intact`);
        if (bobModel.length >= maxMessages) {
          assert.equal(res.ok, false, `${tag}: bob exceeding maxMessages`);
          assert.equal(res.error.code, 'LIMIT_EXCEEDED', `${tag}: bob LIMIT_EXCEEDED`);
          limitExceededCount++;
        } else {
          assert.equal(res.ok, true, `${tag}: bob send must succeed`);
          assert.equal(res.value.duplicate, false, `${tag}: bob new send`);
          assert.equal(res.value.receivedSequence, bobModel.length + 1, `${tag}: bob sequence`);
          bobModel.push({
            messageId,
            sender: bobPub,
            body,
            recordId: res.value.recordId,
            receivedSequence: res.value.receivedSequence,
            direction: 'outbound',
          });
          aliceInboxQueue.push({ wrap: res.value.recipientWrap, messageId, sender: bobPub, body });
          sendCount++;
        }
      } else if (op === 'alice-retry-dup') {
        const prev = aliceSentEnvelopes[0];
        const prevModel = aliceModel.find(m => m.messageId === prev.messageId);
        const res = await aliceChat.send(prev.msgBytes, aliceSecret);
        assert.equal(res.ok, true, `${tag}: idempotent retry must succeed`);
        assert.equal(res.value.duplicate, true, `${tag}: retry marked duplicate`);
        assert.equal(res.value.recordId, prevModel.recordId, `${tag}: same recordId`);
        assert.equal(res.value.receivedSequence, prevModel.receivedSequence, `${tag}: same sequence`);
        retryDuplicateCount++;
      } else if (op === 'alice-conflict') {
        const prev = aliceSentEnvelopes[0];
        const conflictingBytes = mkMsgBytes(alicePub, bobPub, prev.messageId, `${prev.body}-TAMPERED`);
        const res = await aliceChat.send(conflictingBytes, aliceSecret);
        assert.equal(res.ok, false, `${tag}: same messageId different body must fail`);
        assert.equal(res.error.code, 'CONFLICT', `${tag}: CONFLICT code`);
        conflictCount++;
      } else if (op === 'bob-recv') {
        // Out-of-order delivery: take the LAST item from bobInboxQueue
        const item = bobInboxQueue.pop();
        if (item) {
          const res = await bobChat.receive(item.wrap, bobSecret);
          const existing = bobModel.find(m => m.sender === item.sender && m.messageId === item.messageId);
          if (existing) {
            assert.equal(res.ok, true, `${tag}: dup receive succeeds`);
            assert.equal(res.value.duplicate, true, `${tag}: dup flag`);
            receiveDupCount++;
          } else if (bobModel.length >= maxMessages) {
            assert.equal(res.ok, false, `${tag}: bob recv over cap`);
            assert.equal(res.error.code, 'LIMIT_EXCEEDED', `${tag}: bob recv LIMIT_EXCEEDED`);
            limitExceededCount++;
          } else {
            assert.equal(res.ok, true, `${tag}: bob recv must succeed`);
            assert.equal(res.value.duplicate, false, `${tag}: bob recv new`);
            assert.equal(res.value.receivedSequence, bobModel.length + 1, `${tag}: bob recv seq`);
            bobModel.push({
              messageId: item.messageId,
              sender: item.sender,
              body: item.body,
              recordId: res.value.recordId,
              receivedSequence: res.value.receivedSequence,
              direction: 'inbound',
            });
            receiveNewCount++;
          }
        }
      } else if (op === 'bob-recv-dup') {
        const already = aliceSentEnvelopes.find(e => bobModel.some(m => m.messageId === e.messageId));
        assert.ok(already, `${tag}: must have an already-received wrap`);
        const expected = bobModel.find(m => m.messageId === already.messageId);
        const res = await bobChat.receive(already.recipientWrap, bobSecret);
        assert.equal(res.ok, true, `${tag}: duplicate receive succeeds`);
        assert.equal(res.value.duplicate, true, `${tag}: duplicate true`);
        assert.equal(res.value.recordId, expected.recordId, `${tag}: same recordId`);
        assert.equal(res.value.receivedSequence, expected.receivedSequence, `${tag}: same sequence`);
        receiveDupCount++;
      } else if (op === 'alice-recv') {
        const item = aliceInboxQueue.shift();
        if (item) {
          const res = await aliceChat.receive(item.wrap, aliceSecret);
          if (aliceModel.length >= maxMessages) {
            assert.equal(res.ok, false, `${tag}: alice recv over cap`);
            assert.equal(res.error.code, 'LIMIT_EXCEEDED', `${tag}: alice recv LIMIT_EXCEEDED`);
            limitExceededCount++;
          } else {
            assert.equal(res.ok, true, `${tag}: alice recv succeeds`);
            assert.equal(res.value.duplicate, false, `${tag}: alice recv new`);
            assert.equal(res.value.receivedSequence, aliceModel.length + 1, `${tag}: alice recv seq`);
            aliceModel.push({
              messageId: item.messageId,
              sender: item.sender,
              body: item.body,
              recordId: res.value.recordId,
              receivedSequence: res.value.receivedSequence,
              direction: 'inbound',
            });
            receiveNewCount++;
          }
        }
      }
    }

    // Even when Alice's history is AT maxMessages, an idempotent retry of an existing messageId MUST still succeed!
    assert.equal(aliceModel.length, maxMessages, `seed=0x${seed.toString(16)} tag=alice-at-cap`);
    const retryAtCap = await aliceChat.send(aliceSentEnvelopes[0].msgBytes, aliceSecret);
    assert.equal(retryAtCap.ok, true, `seed=0x${seed.toString(16)} tag=retry-at-cap`);
    assert.equal(retryAtCap.value.duplicate, true, `seed=0x${seed.toString(16)} tag=retry-at-cap-dup`);

    // Full history list verification against reference models
    const aliceList = await aliceChat.list(aliceSecret);
    assert.equal(aliceList.ok, true, `seed=0x${seed.toString(16)} tag=alice-list`);
    assertDeepFrozen(aliceList.value, `seed=0x${seed.toString(16)} tag=alice-list-frozen`);
    assert.equal(aliceList.value.provenance, 'native-reauthenticated-local-history', `seed=0x${seed.toString(16)} tag=alice-provenance`);
    assert.equal(aliceList.value.economicAuthority, false, `seed=0x${seed.toString(16)} tag=alice-no-econ-auth`);
    assert.equal(aliceList.value.skippedRecords, 1, `seed=0x${seed.toString(16)} tag=alice-skipped-unrelated`);
    assert.equal(aliceList.value.messages.length, aliceModel.length, `seed=0x${seed.toString(16)} tag=alice-msg-count`);
    for (let k = 0; k < aliceModel.length; k++) {
      const m = aliceList.value.messages[k];
      assert.equal(m.receivedSequence, k + 1, `seed=0x${seed.toString(16)} tag=alice-seq-${k}`);
      assert.equal(m.recordId, aliceModel[k].recordId, `seed=0x${seed.toString(16)} tag=alice-recid-${k}`);
      assert.equal(m.direction, aliceModel[k].direction, `seed=0x${seed.toString(16)} tag=alice-dir-${k}`);
      assert.equal(m.message.messageId, aliceModel[k].messageId, `seed=0x${seed.toString(16)} tag=alice-msgid-${k}`);
      assert.equal(m.message.body, aliceModel[k].body, `seed=0x${seed.toString(16)} tag=alice-body-${k}`);
    }

    const bobList = await bobChat.list(bobSecret);
    assert.equal(bobList.ok, true, `seed=0x${seed.toString(16)} tag=bob-list`);
    assertDeepFrozen(bobList.value, `seed=0x${seed.toString(16)} tag=bob-list-frozen`);
    assert.equal(bobList.value.skippedRecords, 0, `seed=0x${seed.toString(16)} tag=bob-skipped`);
    assert.equal(bobList.value.messages.length, bobModel.length, `seed=0x${seed.toString(16)} tag=bob-msg-count`);
    for (let k = 0; k < bobModel.length; k++) {
      const m = bobList.value.messages[k];
      assert.equal(m.receivedSequence, k + 1, `seed=0x${seed.toString(16)} tag=bob-seq-${k}`);
      assert.equal(m.direction, bobModel[k].direction, `seed=0x${seed.toString(16)} tag=bob-dir-${k}`);
      assert.equal(m.message.body, bobModel[k].body, `seed=0x${seed.toString(16)} tag=bob-body-${k}`);
    }

    // Wrong identity keys on list() -> UNAUTHORIZED
    const unauthBob = await aliceChat.list(bobSecret);
    assert.equal(unauthBob.ok, false, `seed=0x${seed.toString(16)} tag=unauth-bob`);
    assert.equal(unauthBob.error.code, 'UNAUTHORIZED', `seed=0x${seed.toString(16)} tag=unauth-bob-code`);
    const unauthOutsider = await aliceChat.list(outsiderSecret);
    assert.equal(unauthOutsider.ok, false, `seed=0x${seed.toString(16)} tag=unauth-outsider`);
    assert.equal(unauthOutsider.error.code, 'UNAUTHORIZED', `seed=0x${seed.toString(16)} tag=unauth-outsider-code`);

    // Pre-aborted AbortSignal -> CANCELLED
    const ac = new AbortController();
    ac.abort();
    const cancelledList = await aliceChat.list(aliceSecret, ac.signal);
    assert.equal(cancelledList.ok, false, `seed=0x${seed.toString(16)} tag=cancelled-list`);
    assert.equal(cancelledList.error.code, 'CANCELLED', `seed=0x${seed.toString(16)} tag=cancelled-list-code`);

    // Close / lock -> LOCKED fail-closed
    aliceChat.close();
    const lockedList = await aliceChat.list(aliceSecret);
    assert.equal(lockedList.ok, false, `seed=0x${seed.toString(16)} tag=locked-list`);
    assert.equal(lockedList.error.code, 'LOCKED', `seed=0x${seed.toString(16)} tag=locked-list-code`);
    const lockedSend = await aliceChat.send(aliceSentEnvelopes[0].msgBytes, aliceSecret);
    assert.equal(lockedSend.ok, false, `seed=0x${seed.toString(16)} tag=locked-send`);
    assert.equal(lockedSend.error.code, 'LOCKED', `seed=0x${seed.toString(16)} tag=locked-send-code`);

    // Non-vacuity assertions
    assert.ok(sendCount >= 6, `seed=0x${seed.toString(16)} tag=cov-send`);
    assert.ok(retryDuplicateCount >= 1, `seed=0x${seed.toString(16)} tag=cov-retry-dup`);
    assert.ok(conflictCount >= 1, `seed=0x${seed.toString(16)} tag=cov-conflict`);
    assert.ok(receiveNewCount >= 3, `seed=0x${seed.toString(16)} tag=cov-recv-new`);
    assert.ok(receiveDupCount >= 1, `seed=0x${seed.toString(16)} tag=cov-recv-dup`);
    assert.ok(limitExceededCount >= 1, `seed=0x${seed.toString(16)} tag=cov-limit`);
  } finally {
    aliceChat?.close();
    bobChat?.close();
    aliceVault.dispose();
    bobVault.dispose();
    aliceSecret.fill(0);
    bobSecret.fill(0);
    outsiderSecret.fill(0);
  }
});
