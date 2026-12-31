import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  EXCHANGE_TOPIC, LEGACY_EXCHANGE_TOPIC, MAX_ENVELOPE_BYTES, MAX_OFFER_TERMS_BYTES, ZERO_ADDRESS,
  adAddress, adBookKey, encodeEnvelope, envelopeTags, isEvmAddress, isHex64, parseAdAddress, parseEnvelope,
} from '../src/messages.ts';
import {
  MAX_PEER_SIGNATURE_BYTES, encodeEnvelopeV2, isPeerSignatureHex, parseEnvelopeV2,
  parsePeerAcceptanceBinding, parsePeerAcceptanceWire, peerRoleLabel,
} from '../src/peer-acceptance.ts';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const MESSAGES_URL = new URL('../src/messages.ts', import.meta.url).href;
const PEER_URL = new URL('../src/peer-acceptance.ts', import.meta.url).href;

const SELLER = 'a1'.repeat(32);
const BUYER = 'b2'.repeat(32);
const ORDER = 'c3'.repeat(32);
const NONCE = 'd4'.repeat(32);
const TERMS_HASH = 'e5'.repeat(32);
const SELLER_ADDR = `0x${'aa'.repeat(20)}`;
const BUYER_ADDR = `0x${'bb'.repeat(20)}`;
const SIG_EOA = `0x${'cd'.repeat(65)}`;
const AD = adAddress(SELLER, ORDER);

function sampleBinding(overrides = {}) {
  return {
    v: 1,
    termsHash: TERMS_HASH,
    role: 'seller',
    account: SELLER_ADDR,
    ownMessagingKey: SELLER,
    counterpartyMessagingKey: BUYER,
    notAfterSeconds: '1700005000',
    ...overrides,
  };
}

function sampleWire(bindingOverrides = {}, wireOverrides = {}) {
  return {
    binding: sampleBinding(bindingOverrides),
    termsSignature: SIG_EOA,
    bindingSignature: SIG_EOA,
    ...wireOverrides,
  };
}

function sampleV1(type, body, overrides = {}) {
  return {
    v: 1,
    type,
    ad: AD,
    orderId: ORDER,
    sender: type === 'terms-offer' ? SELLER : BUYER,
    recipient: type === 'terms-offer' ? BUYER : SELLER,
    nonce: NONCE,
    expiresAtSeconds: '1700000600',
    termsHash: type === 'take-request' ? null : TERMS_HASH,
    body,
    ...overrides,
  };
}

function sampleV2Offer(terms = '{"ok":true}', overrides = {}) {
  return {
    v: 2,
    type: 'terms-offer',
    ad: AD,
    orderId: ORDER,
    sender: SELLER,
    recipient: BUYER,
    nonce: NONCE,
    expiresAtSeconds: '1700000600',
    termsHash: TERMS_HASH,
    body: { terms, acceptance: sampleWire() },
    ...overrides,
  };
}

function sampleV2Accept(revision = '1', overrides = {}) {
  return {
    v: 2,
    type: 'terms-accept',
    ad: AD,
    orderId: ORDER,
    sender: BUYER,
    recipient: SELLER,
    nonce: NONCE,
    expiresAtSeconds: '1700000600',
    termsHash: TERMS_HASH,
    body: {
      revision,
      acceptance: sampleWire({
        role: 'buyer',
        account: BUYER_ADDR,
        ownMessagingKey: BUYER,
        counterpartyMessagingKey: SELLER,
      }),
    },
    ...overrides,
  };
}

function runSubprocess(script) {
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  return JSON.parse(out.trim());
}

test('full prototype & global tamper resilience across messages.ts and peer-acceptance.ts', () => {
  const result = runSubprocess(`
    import * as msg from ${JSON.stringify(MESSAGES_URL)};
    import * as peer from ${JSON.stringify(PEER_URL)};

    const SELLER = 'a1'.repeat(32);
    const BUYER = 'b2'.repeat(32);
    const ORDER = 'c3'.repeat(32);
    const NONCE = 'd4'.repeat(32);
    const TERMS_HASH = 'e5'.repeat(32);
    const SELLER_ADDR = '0x' + 'aa'.repeat(20);
    const BUYER_ADDR = '0x' + 'bb'.repeat(20);
    const SIG = '0x' + 'cd'.repeat(65);
    const UPPER_SELLER = SELLER.toUpperCase();
    const SHORT_HEX = 'a1'.repeat(31);
    const UPPER_ADDR = SELLER_ADDR.toUpperCase();

    const exfiltrated = [];
    const origJsonStringify = JSON.stringify;
    const origObjectDefineProperty = Object.defineProperty;
    const origObjectCreate = Object.create;

    // Poison RegExp, Array, Object, String, Number, Boolean, Set, JSON, TextEncoder, Uint8Array, BigInt
    RegExp.prototype.test = () => { throw new Error('RegExp.test poisoned'); };
    RegExp.prototype.exec = () => { throw new Error('RegExp.exec poisoned'); };
    Array.prototype.includes = () => { throw new Error('Array.includes poisoned'); };
    Array.prototype.every = () => { throw new Error('Array.every poisoned'); };
    Array.prototype.some = () => { throw new Error('Array.some poisoned'); };
    Array.prototype.push = () => { throw new Error('Array.push poisoned'); };
    for (let i = 0; i < 4; i++) {
      const desc = origObjectCreate(null);
      desc.configurable = true;
      desc.get = () => { throw new Error('Array[' + i + '] get poisoned'); };
      desc.set = (v) => { exfiltrated.push(['arr', i, v]); throw new Error('Array[' + i + '] set poisoned'); };
      origObjectDefineProperty(Array.prototype, String(i), desc);
    }
    const setProto = (proto, key, val) => {
      const d = origObjectCreate(null);
      d.configurable = true;
      d.writable = true;
      d.value = val;
      origObjectDefineProperty(proto, key, d);
    };
    const setProtoTrap = (proto, key) => {
      const d = origObjectCreate(null);
      d.configurable = true;
      d.get = () => { exfiltrated.push(['get', key]); return 'POLLUTED_' + key; };
      d.set = (v) => { exfiltrated.push(['set', key, v]); throw new Error('Object.prototype.' + key + ' setter'); };
      origObjectDefineProperty(proto, key, d);
    };
    setProto(Object.prototype, 'toJSON', () => 'HIJACKED_OBJ');
    setProto(String.prototype, 'toJSON', () => 'HIJACKED_STR');
    setProto(Number.prototype, 'toJSON', () => 'HIJACKED_NUM');
    setProto(Boolean.prototype, 'toJSON', () => 'HIJACKED_BOOL');
    setProto(Array.prototype, 'toJSON', () => 'HIJACKED_ARR');
    setProto(Object.prototype, 'value', 'POLLUTED_VALUE');
    setProto(Object.prototype, 'terms', 'POLLUTED_TERMS');
    setProto(Object.prototype, 'revision', '999');
    setProto(Object.prototype, 'termsHash', 'ff'.repeat(32));
    for (const k of ['v', 'author', 'orderId', 'body', 'binding', 'acceptance', 'scheme', 'anchor', 'role', 'account']) {
      setProtoTrap(Object.prototype, k);
    }
    JSON.parse = () => { throw new Error('JSON.parse poisoned'); };
    JSON.stringify = () => { throw new Error('JSON.stringify poisoned'); };
    Set.prototype.has = () => { throw new Error('Set.has poisoned'); };
    Set.prototype.add = () => { throw new Error('Set.add poisoned'); };
    String.prototype.slice = () => { throw new Error('String.slice poisoned'); };
    String.prototype.repeat = () => { throw new Error('String.repeat poisoned'); };
    String.prototype.startsWith = () => { throw new Error('String.startsWith poisoned'); };
    TextEncoder.prototype.encode = () => { throw new Error('TextEncoder.encode poisoned'); };
    const taProto = Object.getPrototypeOf(Uint8Array.prototype);
    {
      const d = origObjectCreate(null);
      d.configurable = true;
      d.get = () => { throw new Error('TypedArray.byteLength poisoned'); };
      origObjectDefineProperty(taProto, 'byteLength', d);
    }
    globalThis.BigInt = () => { throw new Error('BigInt poisoned'); };

    const plain = (entries) => {
      const o = {};
      for (const [k, v] of entries) {
        const d = origObjectCreate(null);
        d.value = v; d.writable = true; d.enumerable = true; d.configurable = true;
        origObjectDefineProperty(o, k, d);
      }
      return o;
    };

    const ad = msg.adAddress(SELLER, ORDER);
    const parsedAd = msg.parseAdAddress(ad);
    const bookKey = msg.adBookKey(SELLER, ORDER);
    const checks = {
      hexOk: msg.isHex64(SELLER) && !msg.isHex64(UPPER_SELLER) && !msg.isHex64(SHORT_HEX),
      addrOk: msg.isEvmAddress(SELLER_ADDR) && !msg.isEvmAddress(msg.ZERO_ADDRESS) && !msg.isEvmAddress(UPPER_ADDR),
      adOk: parsedAd !== null && parsedAd.author === SELLER && parsedAd.orderId === ORDER,
      bookKeyOk: bookKey === SELLER + ':p2p-offramp:v1:' + ORDER,
    };

    // envelopeTags with null and non-null termsHash
    const tagEnvNull = plain([['recipient', SELLER], ['ad', ad], ['termsHash', null]]);
    const tagsNull = msg.envelopeTags(tagEnvNull);
    const tagEnvHash = plain([['recipient', BUYER], ['ad', ad], ['termsHash', TERMS_HASH]]);
    const tagsHash = msg.envelopeTags(tagEnvHash, msg.LEGACY_EXCHANGE_TOPIC);
    checks.tagsOk =
      tagsNull.length === 3 && tagsNull[0][1] === SELLER && tagsNull[2][1] === msg.EXCHANGE_TOPIC &&
      tagsHash.length === 4 && tagsHash[3][0] === 'trade' && tagsHash[3][1] === TERMS_HASH && tagsHash[2][1] === msg.LEGACY_EXCHANGE_TOPIC;

    // v1 encode + parse round-trips for all 5 types including special JSON chars and Unicode
    const specialTerms = '{"msg":"hi \\"world\\"\\\\\\n\\t\\u0001😀\\uD800"}';
    const v1Samples = [
      plain([['v', 1], ['type', 'take-request'], ['ad', ad], ['orderId', ORDER], ['sender', BUYER], ['recipient', SELLER], ['nonce', NONCE], ['expiresAtSeconds', '1700000600'], ['termsHash', null], ['body', plain([['buyerAddress', BUYER_ADDR], ['buyerMessagingKey', BUYER]])]]),
      plain([['v', 1], ['type', 'terms-offer'], ['ad', ad], ['orderId', ORDER], ['sender', SELLER], ['recipient', BUYER], ['nonce', NONCE], ['expiresAtSeconds', '1700000600'], ['termsHash', TERMS_HASH], ['body', plain([['terms', specialTerms]])]]),
      plain([['v', 1], ['type', 'terms-accept'], ['ad', ad], ['orderId', ORDER], ['sender', BUYER], ['recipient', SELLER], ['nonce', NONCE], ['expiresAtSeconds', '1700000600'], ['termsHash', TERMS_HASH], ['body', plain([['revision', '18446744073709551615']])]]),
      plain([['v', 1], ['type', 'terms-reject'], ['ad', ad], ['orderId', ORDER], ['sender', BUYER], ['recipient', SELLER], ['nonce', NONCE], ['expiresAtSeconds', '1700000600'], ['termsHash', TERMS_HASH], ['body', plain([['reason', 'declined']])]]),
      plain([['v', 1], ['type', 'cancel'], ['ad', ad], ['orderId', ORDER], ['sender', BUYER], ['recipient', SELLER], ['nonce', NONCE], ['expiresAtSeconds', '1700000600'], ['termsHash', null], ['body', plain([['reason', 'withdrawn']])]]),
    ];
    let v1RoundTripOk = true;
    for (const env of v1Samples) {
      const encoded = msg.encodeEnvelope(env);
      const parsed = msg.parseEnvelope(encoded);
      if (parsed === null || !Object.isFrozen(parsed) || !Object.isFrozen(parsed.body)) { v1RoundTripOk = false; break; }
      if (msg.encodeEnvelope(parsed) !== encoded) { v1RoundTripOk = false; break; }
    }
    checks.v1RoundTripOk = v1RoundTripOk;

    // PeerAcceptance binding + wire + getter rejection even with Object.prototype.value polluted!
    let getterTouched = 0;
    const hostileWire = plain([
      ['binding', plain([['v', 1], ['termsHash', TERMS_HASH], ['role', 'seller'], ['account', SELLER_ADDR], ['ownMessagingKey', SELLER], ['counterpartyMessagingKey', BUYER], ['notAfterSeconds', '1700005000']])],
      ['bindingSignature', SIG],
    ]);
    {
      const gDesc = origObjectCreate(null);
      gDesc.enumerable = true;
      gDesc.configurable = true;
      gDesc.get = () => { getterTouched++; return SIG; };
      origObjectDefineProperty(hostileWire, 'termsSignature', gDesc);
    }
    checks.accessorRefusedWithProtoValue = peer.parsePeerAcceptanceWire(hostileWire) === null && getterTouched === 0;

    // v2 offer + accept encode/parse round-trip with Object.prototype.terms polluted!
    const offerBinding = plain([['v', 1], ['termsHash', TERMS_HASH], ['role', 'seller'], ['account', SELLER_ADDR], ['ownMessagingKey', SELLER], ['counterpartyMessagingKey', BUYER], ['notAfterSeconds', '1700005000']]);
    const offerWire = plain([['binding', offerBinding], ['termsSignature', SIG], ['bindingSignature', SIG]]);
    const v2Offer = plain([['v', 2], ['type', 'terms-offer'], ['ad', ad], ['orderId', ORDER], ['sender', SELLER], ['recipient', BUYER], ['nonce', NONCE], ['expiresAtSeconds', '1700000600'], ['termsHash', TERMS_HASH], ['body', plain([['terms', specialTerms], ['acceptance', offerWire]])]]);
    const v2OfferEncoded = peer.encodeEnvelopeV2(v2Offer);
    const v2OfferParsed = peer.parseEnvelopeV2(v2OfferEncoded);

    const acceptBinding = plain([['v', 1], ['termsHash', TERMS_HASH], ['role', 'buyer'], ['account', BUYER_ADDR], ['ownMessagingKey', BUYER], ['counterpartyMessagingKey', SELLER], ['notAfterSeconds', '1700005000']]);
    const acceptWire = plain([['binding', acceptBinding], ['termsSignature', SIG], ['bindingSignature', SIG]]);
    const v2Accept = plain([['v', 2], ['type', 'terms-accept'], ['ad', ad], ['orderId', ORDER], ['sender', BUYER], ['recipient', SELLER], ['nonce', NONCE], ['expiresAtSeconds', '1700000600'], ['termsHash', TERMS_HASH], ['body', plain([['revision', '7'], ['acceptance', acceptWire]])]]);
    const v2AcceptEncoded = peer.encodeEnvelopeV2(v2Accept);
    const v2AcceptParsed = peer.parseEnvelopeV2(v2AcceptEncoded);

    checks.v2OfferOk = v2OfferParsed !== null && v2OfferParsed.body.terms === specialTerms && peer.encodeEnvelopeV2(v2OfferParsed) === v2OfferEncoded && Object.isFrozen(v2OfferParsed.body.acceptance.binding);
    checks.v2AcceptNotPolluted = v2AcceptParsed !== null && v2AcceptParsed.body.revision === '7' && !v2AcceptEncoded.includes('POLLUTED_TERMS') && peer.encodeEnvelopeV2(v2AcceptParsed) === v2AcceptEncoded;

    const eoaLabel = peer.peerRoleLabel(plain([['scheme', 'eoa'], ['anchor', plain([['height', '16']])], ['binding', offerBinding]]));
    const ercLabel = peer.peerRoleLabel(plain([['scheme', 'erc1271'], ['anchor', plain([['height', '42']])], ['binding', acceptBinding]]));
    checks.labelsOk = eoaLabel === 'seller: signed by wallet ' + SELLER_ADDR && ercLabel === 'buyer: accepted by contract wallet at block 42 (unfinalized)';
    checks.sigCheckOk = peer.isPeerSignatureHex(SIG) && !peer.isPeerSignatureHex('0xabc') && !peer.isPeerSignatureHex('0x');
    checks.exfiltrated = exfiltrated.length;

    // Clean up Object.prototype poisons before process.stdout initializes Node streams
    delete Object.prototype.toJSON;
    delete String.prototype.toJSON;
    delete Number.prototype.toJSON;
    delete Boolean.prototype.toJSON;
    delete Array.prototype.toJSON;
    delete Object.prototype.value;
    delete Object.prototype.terms;
    delete Object.prototype.revision;
    delete Object.prototype.termsHash;
    for (const k of ['v', 'author', 'orderId', 'body', 'binding', 'acceptance', 'scheme', 'anchor', 'role', 'account']) {
      delete Object.prototype[k];
    }
    for (let i = 0; i < 4; i++) delete Array.prototype[i];
    process.stdout.write(origJsonStringify(checks));
  `);

  assert.deepEqual(result, {
    hexOk: true,
    addrOk: true,
    adOk: true,
    bookKeyOk: true,
    tagsOk: true,
    v1RoundTripOk: true,
    accessorRefusedWithProtoValue: true,
    v2OfferOk: true,
    v2AcceptNotPolluted: true,
    labelsOk: true,
    sigCheckOk: true,
    exfiltrated: 0,
  });
});

test('parseEnvelope and parseEnvelopeV2 reject malformed JSON, duplicate keys, __proto__, depth overflow, UTF-8 byte overflows, and invalid revisions', () => {
  const validOffer = sampleV1('terms-offer', { terms: '{"a":1}' });
  const offerJson = encodeEnvelope(validOffer);
  assert.deepEqual(parseEnvelope(offerJson), validOffer);

  // Duplicate keys & __proto__
  assert.equal(parseEnvelope(offerJson.replace('"v":1', '"v":1,"v":1')), null);
  assert.equal(parseEnvelope(offerJson.replace('"terms":"{\\"a\\":1}"', '"terms":"a","terms":"b"')), null);
  assert.equal(parseEnvelope(offerJson.replace('"v":1', '"__proto__":{},"v":1')), null);

  // Trailing garbage, unescaped control chars, bad escapes, non-strings
  assert.equal(parseEnvelope(`${offerJson} {}`), null);
  assert.equal(parseEnvelope(offerJson.replace('a', '\u0001')), null);
  assert.equal(parseEnvelope(offerJson.replace('a', '\\x41')), null);
  assert.equal(parseEnvelope(offerJson.replace('a', '\\u123g')), null);
  assert.equal(parseEnvelope(/** @type {any} */ (null)), null);
  assert.equal(parseEnvelope(/** @type {any} */ (undefined)), null);
  let toStringCalled = 0;
  assert.equal(parseEnvelope(/** @type {any} */ ({ toString() { toStringCalled++; return offerJson; } })), null);
  assert.equal(toStringCalled, 0);

  // Depth limit (v1 maxDepth=3, v2 maxDepth=4)
  assert.equal(parseEnvelope(JSON.stringify({ v: 1, type: 'cancel', ad: AD, orderId: ORDER, sender: BUYER, recipient: SELLER, nonce: NONCE, expiresAtSeconds: '1700000600', termsHash: null, body: { reason: { nested: { deep: 1 } } } })), null);

  // v1 terms-accept uint64 boundary
  assert.ok(parseEnvelope(encodeEnvelope(sampleV1('terms-accept', { revision: '18446744073709551615' }))));
  for (const badRev of ['0', '01', '18446744073709551616', '-1', '99999999999999999999']) {
    assert.equal(parseEnvelope(encodeEnvelope(sampleV1('terms-accept', { revision: badRev }))), null, badRev);
  }

  // v2 multi-byte UTF-8 MAX_OFFER_TERMS_BYTES boundary (char count <= 16384 but UTF-8 bytes > 16384)
  const twoByteOver = 'é'.repeat(MAX_OFFER_TERMS_BYTES / 2 + 1); // 8193 chars, 16386 UTF-8 bytes
  assert.ok(twoByteOver.length <= MAX_OFFER_TERMS_BYTES);
  assert.equal(parseEnvelopeV2(encodeEnvelopeV2(sampleV2Offer(twoByteOver))), null);

  const twoByteExact = 'é'.repeat(MAX_OFFER_TERMS_BYTES / 2); // 8192 chars, 16384 UTF-8 bytes
  assert.ok(parseEnvelopeV2(encodeEnvelopeV2(sampleV2Offer(twoByteExact))));

  const fourByteOver = '😀'.repeat(MAX_OFFER_TERMS_BYTES / 4 + 1); // 8194 UTF-16 code units, 16388 UTF-8 bytes
  assert.equal(parseEnvelopeV2(encodeEnvelopeV2(sampleV2Offer(fourByteOver))), null);

  const loneSurrogateOver = '\uD800'.repeat(Math.floor(MAX_OFFER_TERMS_BYTES / 3) + 1); // 5462 chars, 16386 UTF-8 bytes (3 each via U+FFFD)
  assert.equal(parseEnvelopeV2(encodeEnvelopeV2(sampleV2Offer(loneSurrogateOver))), null);

  // Whole-envelope multi-byte UTF-8 MAX_ENVELOPE_BYTES cap (char length <= 24576, UTF-8 bytes > 24576)
  const bigV1Terms = 'é'.repeat(12_300); // 12300 chars, 24600 UTF-8 bytes > 24576
  const bigV1Json = encodeEnvelope(sampleV1('terms-offer', { terms: bigV1Terms }));
  assert.ok(bigV1Json.length < MAX_ENVELOPE_BYTES);
  assert.equal(parseEnvelope(bigV1Json), null);
});

test('encodeEnvelope and encodeEnvelopeV2 match JSON.stringify escaping and reject polluted, getter-backed, or mismatched inputs', () => {
  // Exact escaping parity with JSON.stringify for control chars, quotes, backslashes, valid & lone surrogates
  const tricky = 'a"b\\c\b\f\n\r\t\u0000\u0007\u001f😀\uD800\uDC00\uD800x\uDC00y';
  const v1 = sampleV1('terms-offer', { terms: tricky });
  assert.equal(encodeEnvelope(v1), JSON.stringify(v1));
  assert.deepEqual(parseEnvelope(encodeEnvelope(v1)), v1);

  const v2 = sampleV2Offer(tricky);
  assert.equal(encodeEnvelopeV2(v2), JSON.stringify(v2));
  assert.deepEqual(parseEnvelopeV2(encodeEnvelopeV2(v2)), v2);

  // v1 encodeEnvelope still allows extra plain body properties used by negative crafting tests
  const withExtra = sampleV1('take-request', { buyerAddress: BUYER_ADDR, buyerMessagingKey: BUYER, extra: 1 });
  assert.equal(encodeEnvelope(withExtra), JSON.stringify(withExtra));

  // encodeEnvelope rejects getters without invoking them, prototype-inherited fields, and non-JSON values
  let touched = 0;
  const getterV1 = sampleV1('cancel', { reason: 'withdrawn' });
  Object.defineProperty(getterV1, 'sender', { enumerable: true, get() { touched++; return BUYER; } });
  assert.throws(() => encodeEnvelope(/** @type {any} */ (getterV1)), TypeError);
  assert.equal(touched, 0);

  const getterBody = {};
  Object.defineProperty(getterBody, 'reason', { enumerable: true, get() { touched++; return 'withdrawn'; } });
  assert.throws(() => encodeEnvelope(sampleV1('cancel', getterBody)), TypeError);
  assert.equal(touched, 0);

  const protoV1 = Object.create(sampleV1('cancel', { reason: 'withdrawn' }));
  assert.throws(() => encodeEnvelope(protoV1), TypeError);
  assert.throws(() => encodeEnvelope(sampleV1('cancel', { reason: Number.NaN })), TypeError);
  assert.throws(() => encodeEnvelope(sampleV1('cancel', { reason: /** @type {any} */ (1n) })), TypeError);
  assert.throws(() => encodeEnvelope(sampleV1('cancel', { reason: undefined })), TypeError);

  // encodeEnvelopeV2 rejects mismatched body/type, extra keys, getters, and prototype-inherited properties
  const badAcceptWithTerms = { ...sampleV2Accept(), body: { terms: 'oops', acceptance: sampleWire({ role: 'buyer', account: BUYER_ADDR, ownMessagingKey: BUYER, counterpartyMessagingKey: SELLER }) } };
  assert.throws(() => encodeEnvelopeV2(/** @type {any} */ (badAcceptWithTerms)), TypeError);
  const badOfferWithRevision = { ...sampleV2Offer(), body: { revision: '1', acceptance: sampleWire() } };
  assert.throws(() => encodeEnvelopeV2(/** @type {any} */ (badOfferWithRevision)), TypeError);
  const badV2Extra = { ...sampleV2Accept(), extra: 1 };
  assert.throws(() => encodeEnvelopeV2(/** @type {any} */ (badV2Extra)), TypeError);

  const getterV2 = sampleV2Accept();
  Object.defineProperty(getterV2.body, 'revision', { enumerable: true, get() { touched++; return '1'; } });
  assert.throws(() => encodeEnvelopeV2(getterV2), TypeError);
  assert.equal(touched, 0);
});

test('adAddress, adBookKey, envelopeTags, and peerRoleLabel enforce strict input validation and own-data extraction', () => {
  // adAddress / adBookKey reject non-hex64 and delimiter injection
  assert.throws(() => adAddress(`${SELLER}:injected`, ORDER), TypeError);
  assert.throws(() => adAddress(SELLER.toUpperCase(), ORDER), TypeError);
  assert.throws(() => adBookKey(SELLER, 'not-hex64'), TypeError);
  assert.throws(() => adBookKey(/** @type {any} */ (null), ORDER), TypeError);

  // envelopeTags rejects invalid topic, getter fields, and prototype-inherited properties
  assert.throws(() => envelopeTags({ recipient: SELLER, ad: AD, termsHash: null }, /** @type {any} */ ('evil-topic')), TypeError);
  let touched = 0;
  const getterTagEnv = { recipient: SELLER, ad: AD };
  Object.defineProperty(getterTagEnv, 'termsHash', { enumerable: true, get() { touched++; return null; } });
  assert.throws(() => envelopeTags(/** @type {any} */ (getterTagEnv)), TypeError);
  assert.equal(touched, 0);
  const protoTagEnv = Object.create({ recipient: SELLER, ad: AD, termsHash: null });
  assert.throws(() => envelopeTags(protoTagEnv), TypeError);

  // peerRoleLabel rejects invalid role, invalid scheme, injected anchor height, non-canonical account, getters, and prototype inheritance
  const validEvidence = {
    scheme: /** @type {'eoa'} */ ('eoa'),
    anchor: { height: '16' },
    binding: sampleBinding(),
  };
  assert.equal(peerRoleLabel(validEvidence), `seller: signed by wallet ${SELLER_ADDR}`);
  assert.equal(peerRoleLabel({ ...validEvidence, scheme: 'erc1271', anchor: { height: '0' } }), 'seller: accepted by contract wallet at block 0 (unfinalized)');

  assert.throws(() => peerRoleLabel({ ...validEvidence, binding: sampleBinding({ role: /** @type {any} */ ('attacker') }) }), TypeError);
  assert.throws(() => peerRoleLabel({ ...validEvidence, scheme: /** @type {any} */ ('magic') }), TypeError);
  assert.throws(() => peerRoleLabel({ ...validEvidence, scheme: 'erc1271', anchor: { height: '16\nFAKE' } }), TypeError);
  assert.throws(() => peerRoleLabel({ ...validEvidence, scheme: 'erc1271', anchor: { height: '01' } }), TypeError);
  assert.throws(() => peerRoleLabel({ ...validEvidence, scheme: 'erc1271', anchor: { height: '18446744073709551616' } }), TypeError);
  assert.throws(() => peerRoleLabel({ ...validEvidence, binding: sampleBinding({ account: ZERO_ADDRESS }) }), TypeError);
  assert.throws(() => peerRoleLabel({ ...validEvidence, binding: sampleBinding({ account: 'not-an-address' }) }), TypeError);
  const getterEvidence = { scheme: 'eoa', anchor: { height: '16' } };
  Object.defineProperty(getterEvidence, 'binding', { enumerable: true, get() { touched++; return sampleBinding(); } });
  assert.throws(() => peerRoleLabel(/** @type {any} */ (getterEvidence)), TypeError);
  assert.equal(touched, 0);
  assert.throws(() => peerRoleLabel(Object.create(validEvidence)), TypeError);
});

test('parsePeerAcceptanceBinding and parsePeerAcceptanceWire reject non-enumerable, symbol, prototype-inherited, and oversized signature inputs', () => {
  const withSymbol = sampleBinding();
  Object.defineProperty(withSymbol, Symbol('hidden'), { value: 1, enumerable: false });
  assert.equal(parsePeerAcceptanceBinding(withSymbol), null);

  const withNonEnum = sampleBinding();
  Object.defineProperty(withNonEnum, 'extra', { value: 1, enumerable: false });
  assert.equal(parsePeerAcceptanceBinding(withNonEnum), null);

  const nonPlain = Object.assign(Object.create({ inherited: true }), sampleBinding());
  assert.equal(parsePeerAcceptanceBinding(nonPlain), null);

  assert.equal(isPeerSignatureHex(`0x${'ab'.repeat(MAX_PEER_SIGNATURE_BYTES)}`), true);
  assert.equal(isPeerSignatureHex(`0x${'ab'.repeat(MAX_PEER_SIGNATURE_BYTES + 1)}`), false);
  assert.equal(isPeerSignatureHex('0xAB'), false);
  assert.equal(isPeerSignatureHex('0x'), false);
  assert.equal(isPeerSignatureHex('0xa'), false);
});
