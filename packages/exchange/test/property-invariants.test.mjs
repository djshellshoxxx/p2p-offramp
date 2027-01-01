import test from 'node:test';
import assert from 'node:assert/strict';
import {
  transition,
  TERMINAL_STATES,
  isTerminal,
  EXCHANGE_TOPIC,
  LEGACY_EXCHANGE_TOPIC,
  AD_KIND,
  AD_D_PREFIX,
  MESSAGE_TYPES,
  REJECT_REASONS,
  CANCEL_REASONS,
  MAX_OFFER_TERMS_BYTES,
  MAX_ENVELOPE_BYTES,
  ZERO_ADDRESS,
  isHex64,
  isEvmAddress,
  adAddress,
  parseAdAddress,
  adBookKey,
  envelopeTags,
  encodeEnvelope,
  parseEnvelope,
  PEER_ACCEPTANCE_BINDING_VERSION,
  MAX_PEER_SIGNATURE_BYTES,
  isPeerSignatureHex,
  parsePeerAcceptanceBinding,
  parsePeerAcceptanceWire,
  parseEnvelopeV2,
  encodeEnvelopeV2,
  peerRoleLabel,
  BOTH_VERIFIED_LABEL,
  EXCHANGE_CHECKPOINT_FORMAT,
  MAX_EXCHANGE_CHECKPOINT_BYTES,
  checkpointMatchesRequest,
  checkpointEnvelopeTags,
  parseExchangeCheckpoint,
} from '../index.ts';
import { createLocalNobleNostrProvider, signEvent, DEFAULT_EVENT_LIMITS } from '../../nostr-crypto/index.ts';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));
const HEX = '0123456789abcdef';
const utf8 = new TextEncoder();

function randHex(rng, length) {
  let out = '';
  for (let i = 0; i < length; i++) out += HEX[Math.floor(rng() * 16)];
  return out;
}

function randNonZeroAddress(rng) {
  let addr = `0x${randHex(rng, 40)}`;
  if (addr === ZERO_ADDRESS) addr = `0x${'1'.repeat(40)}`;
  return addr;
}

function randDistinctPair(rng) {
  const a = randHex(rng, 64);
  let b = randHex(rng, 64);
  while (b === a) b = randHex(rng, 64);
  return [a, b];
}

function randDecimal(rng, minDigits = 1, maxDigits = 10) {
  const len = randInt(rng, minDigits, maxDigits);
  let out = String(randInt(rng, 1, 9));
  for (let i = 1; i < len; i++) out += String(randInt(rng, 0, 9));
  return out;
}

function randSecretKey(rng) {
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = Math.floor(rng() * 256);
  bytes[0] = (bytes[0] & 0x7f) | 1; // guaranteed non-zero and < secp256k1 curve order
  return bytes;
}

function assertDeepFrozen(value, ctx) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), true, `expected frozen (${ctx})`);
  for (const key of Reflect.ownKeys(value)) {
    assertDeepFrozen(value[key], `${ctx}.${String(key)}`);
  }
}

function expectedTransition(state, type, sender) {
  if (state === null) return type === 'take-request' && sender === 'buyer' ? 'taken' : null;
  if (state === 'taken') {
    if (type === 'terms-offer' && sender === 'seller') return 'offered';
    if (type === 'cancel') return 'cancelled';
    return null;
  }
  if (state === 'offered') {
    if (type === 'terms-accept' && sender === 'buyer') return 'accepted';
    if (type === 'terms-reject' && sender === 'buyer') return 'rejected';
    if (type === 'cancel') return 'cancelled';
    return null;
  }
  return null;
}

test('PBT: exchange state machine exhaustive 60-cell matrix and v1 envelope encode/parse/tags/address invariants', () => {
  const ctxSm = 'seed=0xe7c10001 tag=exchange-machine';
  assert.equal(Object.isFrozen(TERMINAL_STATES), true, `${ctxSm} terminal frozen`);
  assert.deepEqual(TERMINAL_STATES, ['accepted', 'rejected', 'cancelled'], `${ctxSm} exact terminal states`);

  const allStates = [null, 'taken', 'offered', 'accepted', 'rejected', 'cancelled'];
  const roles = ['seller', 'buyer'];
  let allowedEdges = 0;
  let refusedEdges = 0;

  // Exhaustive 6 * 5 * 2 = 60 transition matrix verified against independent oracle.
  for (const state of allStates) {
    if (state !== null) {
      assert.equal(isTerminal(state), ['accepted', 'rejected', 'cancelled'].includes(state), `${ctxSm} isTerminal(${state})`);
    }
    for (const type of MESSAGE_TYPES) {
      for (const sender of roles) {
        const expected = expectedTransition(state, type, sender);
        const actual = transition(state, type, sender);
        assert.equal(actual, expected, `${ctxSm} state=${String(state)} type=${type} sender=${sender}`);
        if (actual !== null) {
          allowedEdges++;
          if (state !== null) assert.equal(isTerminal(state), false, `${ctxSm} terminal state has no outgoing edge`);
        } else {
          refusedEdges++;
        }
      }
    }
  }
  assert.equal(allowedEdges, 8, `${ctxSm} exact 8 legal edges`);
  assert.equal(refusedEdges, 52, `${ctxSm} exact 52 illegal edges`);

  // Multi-seed random walks confirm monotonicity (no state ever revisits earlier stage or leaves terminal).
  const stageRank = { null: 0, taken: 1, offered: 2, accepted: 3, rejected: 3, cancelled: 3 };
  for (const seed of [0xe7c10002, 0xe7c10003, 0xe7c10004]) {
    const rng = mulberry32(seed);
    for (let walk = 0; walk < 30; walk++) {
      let cur = null;
      for (let step = 0; step < 25; step++) {
        const next = transition(cur, pick(rng, MESSAGE_TYPES), pick(rng, roles));
        if (next !== null) {
          assert.ok(stageRank[next] > stageRank[String(cur)], `seed=0x${seed.toString(16)} tag=exchange-walk walk=${walk} step=${step}`);
          cur = next;
        }
      }
    }
  }

  // Multi-seed v1 envelope encode/parse round-trips, adAddress/adBookKey/envelopeTags, and exact mutations.
  for (const seed of [0xe7c10010, 0xe7c10011, 0xe7c10012]) {
    const rng = mulberry32(seed);
    for (let i = 0; i < 40; i++) {
      const ctx = `seed=0x${seed.toString(16)} tag=exchange-v1 iter=${i}`;
      const [seller, buyer] = randDistinctPair(rng);
      const orderId = randHex(rng, 64);
      const ad = adAddress(seller, orderId);
      assert.equal(ad, `${AD_KIND}:${seller}:${AD_D_PREFIX}${orderId}`, `${ctx} adAddress format`);
      assert.deepEqual(parseAdAddress(ad), { author: seller, orderId }, `${ctx} parseAdAddress roundtrip`);
      assert.equal(adBookKey(seller, orderId), `${seller}:${AD_D_PREFIX}${orderId}`, `${ctx} adBookKey`);

      const type = pick(rng, MESSAGE_TYPES);
      const sender = type === 'terms-offer' ? seller : type === 'cancel' ? pick(rng, [seller, buyer]) : buyer;
      const recipient = sender === seller ? buyer : seller;
      const nonce = randHex(rng, 64);
      const expiresAtSeconds = randDecimal(rng, 1, 12);
      const termsHash =
        type === 'take-request'
          ? null
          : type === 'cancel'
            ? rng() < 0.5
              ? null
              : randHex(rng, 64)
            : randHex(rng, 64);

      let body;
      if (type === 'take-request') body = { buyerAddress: randNonZeroAddress(rng), buyerMessagingKey: sender };
      else if (type === 'terms-offer') body = { terms: `{"id":"${randHex(rng, 8)}","text":"café"}` };
      else if (type === 'terms-accept') body = { revision: randDecimal(rng, 1, 20) };
      else if (type === 'terms-reject') body = { reason: pick(rng, REJECT_REASONS) };
      else body = { reason: pick(rng, CANCEL_REASONS) };

      const env = { v: 1, type, ad, orderId, sender, recipient, nonce, expiresAtSeconds, termsHash, body };
      const encoded = encodeEnvelope(env);
      const parsed = parseEnvelope(encoded);
      assert.notEqual(parsed, null, `${ctx} parseEnvelope ok`);
      assertDeepFrozen(parsed, `${ctx} frozen`);
      assert.deepEqual(parsed, env, `${ctx} exact roundtrip`);
      assert.equal(encodeEnvelope(parsed), encoded, `${ctx} canonical re-encode`);

      // envelopeTags exact order for default and legacy topics.
      const defaultTags = envelopeTags(parsed);
      const legacyTags = envelopeTags(parsed, LEGACY_EXCHANGE_TOPIC);
      const expectedBase = [['p', recipient], ['a', ad], ['t', EXCHANGE_TOPIC]];
      const expectedLegacy = [['p', recipient], ['a', ad], ['t', LEGACY_EXCHANGE_TOPIC]];
      if (termsHash !== null) {
        expectedBase.push(['trade', termsHash]);
        expectedLegacy.push(['trade', termsHash]);
      }
      assert.deepEqual(defaultTags, expectedBase, `${ctx} default tags`);
      assert.deepEqual(legacyTags, expectedLegacy, `${ctx} legacy tags`);
    }
  }

  // Exact v1 boundary & mutation refusals.
  const ctxNeg = 'seed=0xe7c100ff tag=exchange-v1-refusals';
  const seller = 'a'.repeat(64);
  const buyer = 'b'.repeat(64);
  const orderId = 'c'.repeat(64);
  const ad = adAddress(seller, orderId);
  const termsHash = 'd'.repeat(64);
  const validTake = {
    v: 1,
    type: 'take-request',
    ad,
    orderId,
    sender: buyer,
    recipient: seller,
    nonce: 'e'.repeat(64),
    expiresAtSeconds: '999999999999',
    termsHash: null,
    body: { buyerAddress: `0x${'1'.repeat(40)}`, buyerMessagingKey: buyer },
  };
  const validOffer = {
    v: 1,
    type: 'terms-offer',
    ad,
    orderId,
    sender: seller,
    recipient: buyer,
    nonce: 'e'.repeat(64),
    expiresAtSeconds: '12345',
    termsHash,
    body: { terms: 'x' },
  };
  assert.notEqual(parseEnvelope(encodeEnvelope(validTake)), null, `${ctxNeg} base take ok`);
  assert.notEqual(parseEnvelope(encodeEnvelope(validOffer)), null, `${ctxNeg} base offer ok`);

  // Exact MAX_ENVELOPE_BYTES (24_576) accepted vs 24_577 refused!
  const offerOverhead = utf8.encode(encodeEnvelope({ ...validOffer, body: { terms: '' } })).byteLength;
  const maxTermsLen = MAX_ENVELOPE_BYTES - offerOverhead;
  const atLimit = encodeEnvelope({ ...validOffer, body: { terms: 'a'.repeat(maxTermsLen) } });
  const overLimit = encodeEnvelope({ ...validOffer, body: { terms: 'a'.repeat(maxTermsLen + 1) } });
  assert.equal(utf8.encode(atLimit).byteLength, MAX_ENVELOPE_BYTES, `${ctxNeg} exact 24576`);
  assert.equal(utf8.encode(overLimit).byteLength, MAX_ENVELOPE_BYTES + 1, `${ctxNeg} exact 24577`);
  assert.notEqual(parseEnvelope(atLimit), null, `${ctxNeg} 24576 accepted`);
  assert.equal(parseEnvelope(overLimit), null, `${ctxNeg} 24577 refused`);

  // Field-level refusals.
  assert.equal(isHex64('A'.repeat(64)), false, `${ctxNeg} uppercase hex64`);
  assert.equal(isEvmAddress(ZERO_ADDRESS), false, `${ctxNeg} zero address`);
  assert.equal(parseAdAddress(`30079:${seller}:p2p-offramp:v1:${orderId}`), null, `${ctxNeg} wrong kind`);

  const validTakeJson = encodeEnvelope(validTake);
  assert.notEqual(parseEnvelope(validTakeJson), null, `${ctxNeg} baseline validTakeJson ok`);
  assert.equal(validTakeJson.includes('"v":1'), true, `${ctxNeg} validTakeJson has "v":1`);
  assert.equal(validTakeJson.startsWith('{'), true, `${ctxNeg} validTakeJson starts with '{'`);

  const badEnvelopes = [
    JSON.stringify({ ...validTake, v: 2 }),
    JSON.stringify({ ...validTake, sender: seller, recipient: seller }),
    JSON.stringify({ ...validTake, orderId: 'f'.repeat(64) }),
    JSON.stringify({ ...validTake, termsHash }),
    JSON.stringify({ ...validTake, expiresAtSeconds: '0' }),
    JSON.stringify({ ...validTake, expiresAtSeconds: '1000000000000' }),
    JSON.stringify({ ...validTake, body: { buyerAddress: ZERO_ADDRESS, buyerMessagingKey: buyer } }),
    JSON.stringify({ ...validTake, body: { buyerAddress: `0x${'1'.repeat(40)}`, buyerMessagingKey: seller } }),
    JSON.stringify({ ...validTake, extra: 1 }),
    JSON.stringify({ ...validOffer, termsHash: null }),
    JSON.stringify({ ...validOffer, body: { terms: '' } }),
    JSON.stringify({ ...validOffer, type: 'terms-accept', body: { revision: '0' } }),
    JSON.stringify({ ...validOffer, type: 'terms-accept', body: { revision: '1'.repeat(21) } }),
    JSON.stringify({ ...validOffer, type: 'terms-reject', body: { reason: 'withdrawn' } }),
    JSON.stringify({ ...validOffer, type: 'cancel', body: { reason: 'review-failed' } }),
    validTakeJson.replace('"v":1', '"v":1,"v":1'),
    `{"__proto__":{},${validTakeJson.slice(1)}`,
    '{invalid',
  ];
  for (let bi = 0; bi < badEnvelopes.length; bi++) {
    assert.equal(parseEnvelope(badEnvelopes[bi]), null, `${ctxNeg} badEnvelope[${bi}]`);
  }
});

test('PBT: D1 v2 PeerAcceptance wire/binding/envelope parsing enforces uint64/signature/UTF-8 limits, no-downgrade bindings, and zero-getter reflection', () => {
  const seeds = [0xe7c20001, 0xe7c20002, 0xe7c20003];
  const U64_MAX = '18446744073709551615';
  const U64_OVER = '18446744073709551616';

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    for (let i = 0; i < 35; i++) {
      const ctx = `seed=0x${seed.toString(16)} tag=exchange-v2 iter=${i}`;
      const [seller, buyer] = randDistinctPair(rng);
      const orderId = randHex(rng, 64);
      const ad = adAddress(seller, orderId);
      const termsHash = randHex(rng, 64);
      const nonce = randHex(rng, 64);
      const type = i % 2 === 0 ? 'terms-offer' : 'terms-accept';
      const sender = type === 'terms-offer' ? seller : buyer;
      const recipient = type === 'terms-offer' ? buyer : seller;
      const role = type === 'terms-offer' ? 'seller' : 'buyer';
      const notAfterSeconds = i === 0 ? '1' : i === 1 ? U64_MAX : randDecimal(rng, 1, 19);

      const binding = {
        v: PEER_ACCEPTANCE_BINDING_VERSION,
        termsHash,
        role,
        account: randNonZeroAddress(rng),
        ownMessagingKey: sender,
        counterpartyMessagingKey: recipient,
        notAfterSeconds,
      };
      const sigBytesA = randInt(rng, 1, 128);
      const sigBytesB = randInt(rng, 1, 128);
      const acceptance = {
        binding,
        termsSignature: `0x${randHex(rng, sigBytesA * 2)}`,
        bindingSignature: `0x${randHex(rng, sigBytesB * 2)}`,
      };
      const body =
        type === 'terms-offer'
          ? { terms: `{"offer":"${randHex(rng, 12)}","u":"café"}`, acceptance }
          : { revision: i === 1 ? U64_MAX : randDecimal(rng, 1, 19), acceptance };

      const env2 = {
        v: 2,
        type,
        ad,
        orderId,
        sender,
        recipient,
        nonce,
        expiresAtSeconds: randDecimal(rng, 1, 12),
        termsHash,
        body,
      };
      const wireJson = encodeEnvelopeV2(env2);
      const parsed = parseEnvelopeV2(wireJson);
      assert.notEqual(parsed, null, `${ctx} parseEnvelopeV2 ok`);
      assertDeepFrozen(parsed, `${ctx} v2 frozen`);
      assert.deepEqual(parsed, env2, `${ctx} v2 exact roundtrip`);
      assert.equal(encodeEnvelopeV2(parsed), wireJson, `${ctx} v2 canonical encode`);

      // peerRoleLabel exact formatting for EOA & ERC-1271.
      const height = randDecimal(rng, 1, 8);
      assert.equal(
        peerRoleLabel({ scheme: 'eoa', anchor: { height }, binding }),
        `${role}: signed by wallet ${binding.account}`,
        `${ctx} eoa label`,
      );
      assert.equal(
        peerRoleLabel({ scheme: 'erc1271', anchor: { height }, binding }),
        `${role}: accepted by contract wallet at block ${height} (unfinalized)`,
        `${ctx} erc1271 label`,
      );
    }
  }

  assert.equal(BOTH_VERIFIED_LABEL, 'signatures verified for both wallets', 'tag=exchange-v2-label');

  // Exact bounds, cross-field binding refusals, no-downgrade refusals, and hostile getters.
  const ctxEdge = 'seed=0xe7c200ff tag=exchange-v2-edges';
  const sig1 = '0x00';
  const sigMax = `0x${'ab'.repeat(MAX_PEER_SIGNATURE_BYTES)}`;
  const sigOver = `0x${'ab'.repeat(MAX_PEER_SIGNATURE_BYTES + 1)}`;
  assert.equal(isPeerSignatureHex(sig1), true, `${ctxEdge} 1-byte sig`);
  assert.equal(isPeerSignatureHex(sigMax), true, `${ctxEdge} 2048-byte sig`);
  assert.equal(isPeerSignatureHex(sigOver), false, `${ctxEdge} 2049-byte sig refused`);
  for (const badSig of ['0x', '0x0', '0x000', '0xAA', 'aa'.repeat(65), '', null]) {
    assert.equal(isPeerSignatureHex(badSig), false, `${ctxEdge} badSig=${String(badSig)}`);
  }

  const seller = '1'.repeat(64);
  const buyer = '2'.repeat(64);
  const orderId = '3'.repeat(64);
  const termsHash = '4'.repeat(64);
  const ad = adAddress(seller, orderId);
  const baseBinding = {
    v: 1,
    termsHash,
    role: 'seller',
    account: `0x${'5'.repeat(40)}`,
    ownMessagingKey: seller,
    counterpartyMessagingKey: buyer,
    notAfterSeconds: U64_MAX,
  };
  const baseAcc = {
    binding: baseBinding,
    termsSignature: `0x${'aa'.repeat(65)}`,
    bindingSignature: `0x${'bb'.repeat(65)}`,
  };
  const baseOffer2 = {
    v: 2,
    type: 'terms-offer',
    ad,
    orderId,
    sender: seller,
    recipient: buyer,
    nonce: '6'.repeat(64),
    expiresAtSeconds: '1000',
    termsHash,
    body: { terms: 't', acceptance: baseAcc },
  };
  assert.notEqual(parseEnvelopeV2(encodeEnvelopeV2(baseOffer2)), null, `${ctxEdge} base offer2 ok`);

  // Exact MAX_OFFER_TERMS_BYTES (16_384 UTF-8 bytes) accepted vs 16_385 UTF-8 bytes (multi-byte 'é') refused!
  const terms16384 = 'é'.repeat(MAX_OFFER_TERMS_BYTES / 2); // 8192 chars, 16384 UTF-8 bytes
  const terms16385 = `${terms16384}a`; // 8193 chars, exact 16385 UTF-8 bytes
  assert.equal(utf8.encode(terms16384).byteLength, MAX_OFFER_TERMS_BYTES, ctxEdge);
  assert.equal(utf8.encode(terms16385).byteLength, MAX_OFFER_TERMS_BYTES + 1, ctxEdge);
  assert.notEqual(
    parseEnvelopeV2(encodeEnvelopeV2({ ...baseOffer2, body: { terms: terms16384, acceptance: baseAcc } })),
    null,
    `${ctxEdge} exact 16384 UTF-8 terms accepted`,
  );
  assert.equal(
    parseEnvelopeV2(encodeEnvelopeV2({ ...baseOffer2, body: { terms: terms16385, acceptance: baseAcc } })),
    null,
    `${ctxEdge} exact 16385 UTF-8 terms refused`,
  );

  // Exact MAX_ENVELOPE_BYTES (24_576 vs 24_577) on v2 envelope with large ERC-1271 signatures + terms.
  const largeSigAcc = {
    binding: baseBinding,
    termsSignature: `0x${'aa'.repeat(MAX_PEER_SIGNATURE_BYTES)}`,
    bindingSignature: `0x${'bb'.repeat(MAX_PEER_SIGNATURE_BYTES)}`,
  };
  const emptyTermsV2Bytes = utf8.encode(encodeEnvelopeV2({ ...baseOffer2, body: { terms: '', acceptance: largeSigAcc } })).byteLength;
  const fillLen = MAX_ENVELOPE_BYTES - emptyTermsV2Bytes;
  assert.ok(fillLen > 0 && fillLen < MAX_OFFER_TERMS_BYTES, `${ctxEdge} fillLen inside offer terms cap`);
  assert.notEqual(
    parseEnvelopeV2(encodeEnvelopeV2({ ...baseOffer2, body: { terms: 'x'.repeat(fillLen), acceptance: largeSigAcc } })),
    null,
    `${ctxEdge} v2 exact 24576 accepted`,
  );
  assert.equal(
    parseEnvelopeV2(encodeEnvelopeV2({ ...baseOffer2, body: { terms: 'x'.repeat(fillLen + 1), acceptance: largeSigAcc } })),
    null,
    `${ctxEdge} v2 exact 24577 refused`,
  );

  // No-downgrade & binding mismatch refusals.
  const buyerBinding = { ...baseBinding, role: 'buyer', ownMessagingKey: buyer, counterpartyMessagingKey: seller };
  const buyerAcc = { ...baseAcc, binding: buyerBinding };
  const baseAccept2 = {
    ...baseOffer2,
    type: 'terms-accept',
    sender: buyer,
    recipient: seller,
    body: { revision: '1', acceptance: buyerAcc },
  };
  assert.notEqual(parseEnvelopeV2(encodeEnvelopeV2(baseAccept2)), null, `${ctxEdge} base accept2 ok`);

  const other = '9'.repeat(64);
  const badV2Inputs = [
    JSON.stringify({ ...baseOffer2, v: 1 }),
    JSON.stringify({ ...baseOffer2, type: 'take-request' }),
    JSON.stringify({ ...baseOffer2, body: { terms: 't' } }), // no downgrade to terms-only
    JSON.stringify({ ...baseAccept2, body: { revision: '1' } }), // no downgrade to revision-only
    // Isolate peer-acceptance.ts:186 (address.author !== sender/recipient) while keeping binding keys consistent with envelope sender/recipient:
    JSON.stringify({
      ...baseOffer2,
      sender: other,
      body: { terms: 't', acceptance: { ...baseAcc, binding: { ...baseBinding, ownMessagingKey: other } } },
    }),
    JSON.stringify({
      ...baseAccept2,
      recipient: other,
      body: { revision: '1', acceptance: { ...buyerAcc, binding: { ...buyerBinding, counterpartyMessagingKey: other } } },
    }),
    JSON.stringify({ ...baseOffer2, body: { terms: 't', acceptance: { ...baseAcc, binding: { ...baseBinding, role: 'buyer' } } } }),
    JSON.stringify({ ...baseOffer2, body: { terms: 't', acceptance: { ...baseAcc, binding: { ...baseBinding, termsHash: '9'.repeat(64) } } } }),
    // Isolate peer-acceptance.ts:193 (binding.ownMessagingKey !== sender / binding.counterpartyMessagingKey !== recipient) without L158 equal-keys shadowing:
    JSON.stringify({ ...baseOffer2, body: { terms: 't', acceptance: { ...baseAcc, binding: { ...baseBinding, ownMessagingKey: other } } } }),
    JSON.stringify({ ...baseOffer2, body: { terms: 't', acceptance: { ...baseAcc, binding: { ...baseBinding, counterpartyMessagingKey: other } } } }),
    JSON.stringify({ ...baseOffer2, body: { terms: 't', acceptance: { ...baseAcc, binding: { ...baseBinding, notAfterSeconds: U64_OVER } } } }),
    JSON.stringify({ ...baseOffer2, body: { terms: 't', acceptance: { ...baseAcc, binding: { ...baseBinding, notAfterSeconds: '0' } } } }),
    JSON.stringify({ ...baseAccept2, body: { revision: U64_OVER, acceptance: buyerAcc } }),
    JSON.stringify({ ...baseAccept2, body: { revision: '0', acceptance: buyerAcc } }),
    JSON.stringify({ ...baseOffer2, body: { terms: 't', acceptance: { ...baseAcc, scheme: 'eoa' } } }),
  ];
  for (let i = 0; i < badV2Inputs.length; i++) {
    assert.equal(parseEnvelopeV2(badV2Inputs[i]), null, `${ctxEdge} badV2[${i}]`);
  }

  // Hostile reflection on parsePeerAcceptanceBinding & parsePeerAcceptanceWire: 0 getter invocations!
  let getterHits = 0;
  const getterBinding = { ...baseBinding };
  Object.defineProperty(getterBinding, 'role', {
    enumerable: true,
    get() {
      getterHits++;
      return 'seller';
    },
  });
  assert.equal(parsePeerAcceptanceBinding(getterBinding), null, `${ctxEdge} getter binding`);
  assert.equal(parsePeerAcceptanceWire({ ...baseAcc, binding: getterBinding }), null, `${ctxEdge} getter wire binding`);

  const getterWire = { ...baseAcc };
  Object.defineProperty(getterWire, 'termsSignature', {
    enumerable: true,
    get() {
      getterHits++;
      return baseAcc.termsSignature;
    },
  });
  assert.equal(parsePeerAcceptanceWire(getterWire), null, `${ctxEdge} getter wire sig`);
  assert.equal(getterHits, 0, `${ctxEdge} zero getter invocations`);

  class CustomBinding {
    constructor() {
      Object.assign(this, baseBinding);
    }
  }
  assert.equal(parsePeerAcceptanceBinding(new CustomBinding()), null, `${ctxEdge} custom proto binding`);
  const nonEnum = { ...baseBinding };
  Object.defineProperty(nonEnum, 'account', { value: baseBinding.account, enumerable: false });
  assert.equal(parsePeerAcceptanceBinding(nonEnum), null, `${ctxEdge} non-enumerable binding`);
  assert.equal(
    parsePeerAcceptanceBinding({ ...baseBinding, ownMessagingKey: seller, counterpartyMessagingKey: seller }),
    null,
    `${ctxEdge} identical messaging keys`,
  );
  assert.equal(
    parsePeerAcceptanceBinding({ ...baseBinding, account: ZERO_ADDRESS }),
    null,
    `${ctxEdge} zero address binding`,
  );
});

test('PBT: parseExchangeCheckpoint, checkpointMatchesRequest, and checkpointEnvelopeTags enforce BIP340 wrap verification, seller-first ordering, BigInt bounds, and zero-getter reflection', async () => {
  const provider = createLocalNobleNostrProvider();
  const seeds = [0xe7c30001, 0xe7c30002];

  const makeWrap = async (rng, recipient, content = 'opaque-nip59-payload') => {
    const sk = randSecretKey(rng);
    return signEvent({ created_at: randInt(rng, 1000, 2_000_000), kind: 1059, tags: [['p', recipient]], content }, sk, provider);
  };

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    for (let i = 0; i < 12; i++) {
      const ctx = `seed=0x${seed.toString(16)} tag=exchange-checkpoint iter=${i}`;
      const [seller, buyer] = randDistinctPair(rng);
      const orderId = randHex(rng, 64);
      const ad = adAddress(seller, orderId);
      const nonce = randHex(rng, 64);
      const legacy = i % 3 === 0;
      const role = i % 2 === 0 ? 'seller' : 'buyer';
      const selected = role === 'seller' ? rng() < 0.5 : false;
      const pairId = `${ad}|${buyer}`;
      const sessionId = legacy ? pairId : `${pairId}|${nonce}`;

      // Exercise both small and 39-digit BigInt min <= max amounts.
      const big = i % 4 === 0;
      let a1 = big ? randDecimal(rng, 39, 39) : randDecimal(rng, 1, 18);
      let a2 = big ? randDecimal(rng, 39, 39) : randDecimal(rng, 1, 18);
      if (BigInt(a1) > BigInt(a2)) [a1, a2] = [a2, a1];

      const session = {
        id: sessionId,
        role,
        ad,
        orderId,
        seller,
        buyer,
        buyerAddress: randNonZeroAddress(rng),
        adExpiresAtSeconds: randInt(rng, 1, 999_999_999_999),
        adMin: a1,
        adMax: a2,
        adNetwork: `evm:${randInt(rng, 1, 99999)}`,
        adAsset: `erc20:0x${randHex(rng, 40)}`,
        adCurrency: pick(rng, ['USD', 'EUR', 'CAD', 'GBP']),
        selected,
      };

      const offerAt = randInt(rng, 0, 500_000);
      const acceptAt = offerAt + randInt(rng, 0, 10_000);
      const offerWrap = await makeWrap(rng, role === 'seller' ? seller : buyer, `offer-${i}`);
      const acceptWrap = await makeWrap(rng, role === 'seller' ? seller : buyer, `accept-${i}`);
      const offerMsg = { type: 'terms-offer', admittedAtSeconds: offerAt, wrap: offerWrap };
      const acceptMsg = { type: 'terms-accept', admittedAtSeconds: acceptAt, wrap: acceptWrap };

      // Pass history in either [offer, accept] or reversed [accept, offer]; output MUST always be seller-first!
      const inputHistory = rng() < 0.5 ? [offerMsg, acceptMsg] : [acceptMsg, offerMsg];
      const raw = { format: EXCHANGE_CHECKPOINT_FORMAT, session, history: inputHistory };
      const parsed = parseExchangeCheckpoint(raw);
      assert.notEqual(parsed, null, `${ctx} parseExchangeCheckpoint ok`);
      assertDeepFrozen(parsed, `${ctx} checkpoint frozen`);
      assert.equal(parsed.history[0].type, 'terms-offer', `${ctx} seller-first [0]`);
      assert.equal(parsed.history[1].type, 'terms-accept', `${ctx} seller-first [1]`);
      assert.deepEqual(parsed.session, session, `${ctx} session parity`);

      // checkpointMatchesRequest & checkpointEnvelopeTags parity.
      assert.equal(checkpointMatchesRequest(parsed.session, nonce), true, `${ctx} matches own nonce`);
      assert.equal(checkpointMatchesRequest(parsed.session, '0'.repeat(64)), legacy, `${ctx} legacy vs bound other nonce`);
      const termsHash = randHex(rng, 64);
      const tags = checkpointEnvelopeTags(parsed.session, { recipient: buyer, ad, termsHash });
      assert.deepEqual(
        tags,
        [['p', buyer], ['a', ad], ['t', legacy ? LEGACY_EXCHANGE_TOPIC : EXCHANGE_TOPIC], ['trade', termsHash]],
        `${ctx} checkpointEnvelopeTags`,
      );
    }
  }

  // Exact negative boundary, BigInt precision, wrap forgery, byte cap, and hostile reflection tests.
  const rng = mulberry32(0xe7c300ff);
  const ctxEdge = 'seed=0xe7c300ff tag=exchange-checkpoint-edges';
  const [seller, buyer] = randDistinctPair(rng);
  const orderId = randHex(rng, 64);
  const ad = adAddress(seller, orderId);
  const nonce = randHex(rng, 64);
  const wOffer = await makeWrap(rng, seller, 'o');
  const wAccept = await makeWrap(rng, seller, 'a');
  const baseSession = {
    id: `${ad}|${buyer}|${nonce}`,
    role: 'seller',
    ad,
    orderId,
    seller,
    buyer,
    buyerAddress: randNonZeroAddress(rng),
    adExpiresAtSeconds: 1_000_000,
    adMin: '100',
    adMax: '200',
    adNetwork: 'evm:31337',
    adAsset: 'native:eth',
    adCurrency: 'USD',
    selected: true,
  };
  const baseCkpt = {
    format: EXCHANGE_CHECKPOINT_FORMAT,
    session: baseSession,
    history: [
      { type: 'terms-offer', admittedAtSeconds: 100, wrap: wOffer },
      { type: 'terms-accept', admittedAtSeconds: 100, wrap: wAccept },
    ],
  };
  assert.notEqual(parseExchangeCheckpoint(baseCkpt), null, `${ctxEdge} base ok`);

  // BigInt precision boundary: 39-digit numbers differing only in last digit (impossible for IEEE-754 Number!).
  const bigMin = `${'9'.repeat(38)}8`;
  const bigMax = `${'9'.repeat(38)}9`;
  assert.notEqual(
    parseExchangeCheckpoint({ ...baseCkpt, session: { ...baseSession, adMin: bigMin, adMax: bigMax } }),
    null,
    `${ctxEdge} 39-digit BigInt min < max ok`,
  );
  assert.equal(
    parseExchangeCheckpoint({ ...baseCkpt, session: { ...baseSession, adMin: bigMax, adMax: bigMin } }),
    null,
    `${ctxEdge} 39-digit BigInt min > max refused`,
  );
  assert.equal(
    parseExchangeCheckpoint({ ...baseCkpt, session: { ...baseSession, adMin: '1'.repeat(40), adMax: '2'.repeat(40) } }),
    null,
    `${ctxEdge} 40-digit amount refused`,
  );

  // Wrong wrap kind (kind 1 instead of 1059) and tampered wrap sig refused.
  const wrongKindWrap = await signEvent({ created_at: 1000, kind: 1, tags: [['p', seller]], content: 'x' }, randSecretKey(rng), provider);
  const badSigWrap = { ...wOffer, sig: (wOffer.sig[0] === '0' ? '1' : '0') + wOffer.sig.slice(1) };

  const badCheckpoints = [
    { ...baseCkpt, format: 'p2p-offramp/exchange-checkpoint/v2' },
    { ...baseCkpt, session: { ...baseSession, role: 'buyer', selected: true } }, // buyer cannot be selected
    { ...baseCkpt, session: { ...baseSession, adExpiresAtSeconds: 0 } },
    { ...baseCkpt, session: { ...baseSession, adExpiresAtSeconds: 1_000_000_000_000 } },
    { ...baseCkpt, session: { ...baseSession, id: `${ad}|${seller}|${nonce}`, buyer: seller } },
    { ...baseCkpt, session: { ...baseSession, adCurrency: 'usd' } },
    { ...baseCkpt, session: { ...baseSession, id: `${ad}|${buyer}|not-hex64` } },
    { ...baseCkpt, history: [baseCkpt.history[0]] }, // length 1
    { ...baseCkpt, history: [baseCkpt.history[0], { ...baseCkpt.history[0], wrap: wAccept }] }, // duplicate type
    { ...baseCkpt, history: [baseCkpt.history[0], { type: 'terms-accept', admittedAtSeconds: 101, wrap: wOffer }] }, // duplicate wrap.id
    { ...baseCkpt, history: [{ type: 'terms-offer', admittedAtSeconds: 101, wrap: wOffer }, { type: 'terms-accept', admittedAtSeconds: 100, wrap: wAccept }] }, // offer after accept
    { ...baseCkpt, history: [{ type: 'terms-offer', admittedAtSeconds: 100, wrap: wrongKindWrap }, baseCkpt.history[1]] },
    { ...baseCkpt, history: [{ type: 'terms-offer', admittedAtSeconds: 100, wrap: badSigWrap }, baseCkpt.history[1]] },
  ];
  for (let i = 0; i < badCheckpoints.length; i++) {
    assert.equal(parseExchangeCheckpoint(badCheckpoints[i]), null, `${ctxEdge} badCkpt[${i}]`);
  }

  // Exact WRAP_LIMITS.maxContentBytes (90_000 ok vs 90_001 refused) AND exact MAX_EXCHANGE_CHECKPOINT_BYTES (196_608 ok vs 196_609 refused).
  const fixedTs = 1_000_000;
  const wrap90k = await signEvent({ created_at: fixedTs, kind: 1059, tags: [['p', seller]], content: 'x'.repeat(90_000) }, randSecretKey(rng), provider);
  const wrap90k2 = await signEvent({ created_at: fixedTs, kind: 1059, tags: [['p', seller]], content: 'y'.repeat(90_000) }, randSecretKey(rng), provider);
  const wrap90001 = await signEvent(
    { created_at: fixedTs, kind: 1059, tags: [['p', seller]], content: 'x'.repeat(90_001) },
    randSecretKey(rng),
    provider,
    { ...DEFAULT_EVENT_LIMITS, maxContentBytes: 100_000 },
  );
  assert.equal(
    parseExchangeCheckpoint({
      ...baseCkpt,
      history: [
        { type: 'terms-offer', admittedAtSeconds: 100, wrap: wrap90001 },
        { type: 'terms-accept', admittedAtSeconds: 100, wrap: wrap90k2 },
      ],
    }),
    null,
    `${ctxEdge} exact 90_001 wrap content refused`,
  );

  const bigValid = parseExchangeCheckpoint({
    ...baseCkpt,
    history: [
      { type: 'terms-offer', admittedAtSeconds: 100, wrap: wrap90k },
      { type: 'terms-accept', admittedAtSeconds: 100, wrap: wrap90k2 },
    ],
  });
  assert.notEqual(bigValid, null, `${ctxEdge} two 90k wraps fit within 196_608`);
  const baseLen = utf8.encode(JSON.stringify(bigValid)).byteLength;
  const delta = MAX_EXCHANGE_CHECKPOINT_BYTES - baseLen;
  assert.ok(delta > 0 && delta + 1 <= 90_000, `${ctxEdge} delta=${delta} fits inside 90k content`);
  // Replacing delta ASCII 'x' chars with '"' keeps wrap.content at exact 90_000 bytes while JSON escaping adds +1 byte per '"'.
  const wrapExact196608 = await signEvent(
    { created_at: fixedTs, kind: 1059, tags: [['p', seller]], content: '"'.repeat(delta) + 'x'.repeat(90_000 - delta) },
    randSecretKey(rng),
    provider,
  );
  const wrapOver196609 = await signEvent(
    { created_at: fixedTs, kind: 1059, tags: [['p', seller]], content: '"'.repeat(delta + 1) + 'x'.repeat(90_000 - delta - 1) },
    randSecretKey(rng),
    provider,
  );
  const exactRaw = {
    ...baseCkpt,
    history: [
      { type: 'terms-offer', admittedAtSeconds: 100, wrap: wrapExact196608 },
      { type: 'terms-accept', admittedAtSeconds: 100, wrap: wrap90k2 },
    ],
  };
  const overRaw = {
    ...baseCkpt,
    history: [
      { type: 'terms-offer', admittedAtSeconds: 100, wrap: wrapOver196609 },
      { type: 'terms-accept', admittedAtSeconds: 100, wrap: wrap90k2 },
    ],
  };
  assert.equal(utf8.encode(JSON.stringify(exactRaw)).byteLength, MAX_EXCHANGE_CHECKPOINT_BYTES, `${ctxEdge} exact 196_608 serialized bytes`);
  assert.equal(utf8.encode(JSON.stringify(overRaw)).byteLength, MAX_EXCHANGE_CHECKPOINT_BYTES + 1, `${ctxEdge} exact 196_609 serialized bytes`);
  assert.notEqual(parseExchangeCheckpoint(exactRaw), null, `${ctxEdge} exact 196_608 checkpoint accepted`);
  assert.equal(parseExchangeCheckpoint(overRaw), null, `${ctxEdge} exact 196_609 checkpoint refused`);

  // Hostile getters on checkpoint, session, and history trigger 0 invocations!
  let ckptGetterHits = 0;
  const getterSession = { ...baseSession };
  Object.defineProperty(getterSession, 'role', {
    enumerable: true,
    get() {
      ckptGetterHits++;
      return 'seller';
    },
  });
  assert.equal(parseExchangeCheckpoint({ ...baseCkpt, session: getterSession }), null, `${ctxEdge} getter session`);
  const getterHistory = [];
  Object.defineProperty(getterHistory, '0', {
    enumerable: true,
    get() {
      ckptGetterHits++;
      return baseCkpt.history[0];
    },
  });
  getterHistory[1] = baseCkpt.history[1];
  getterHistory.length = 2;
  assert.equal(parseExchangeCheckpoint({ ...baseCkpt, history: getterHistory }), null, `${ctxEdge} getter history`);
  assert.equal(ckptGetterHits, 0, `${ctxEdge} zero getter invocations`);
});
