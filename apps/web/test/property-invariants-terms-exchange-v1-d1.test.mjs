import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { RegistryService } from '../../../packages/domain/src/registry.ts';
import { reviewTermsBytes, TERMS_REVIEW_FORMAT } from '../../../packages/domain/index.ts';
import { encodePrivateAgreement } from '../../../packages/domain/src/trade-terms.ts';
import { evmTermsHash } from '../../../packages/wallet/src/evm-terms.ts';
import {
  createGiftWrap,
  createLocalNobleNostrProvider,
  createSeal,
  createUnsignedEvent,
  signEvent,
  unwrapGiftWrap,
} from '../../../packages/nostr-crypto/index.ts';
import { createAdEvent, createOrderBook } from '../../../packages/relay/index.ts';
import {
  adAddress,
  adBookKey,
  BOTH_VERIFIED_LABEL,
  createRelayEventCrypto,
  createTermsExchange,
  encodeEnvelope,
  encodeEnvelopeV2,
  envelopeTags,
  EXCHANGE_CHECKPOINT_FORMAT,
  EXCHANGE_LIMITS,
  FUNDING_SAFETY_MARGIN_SECONDS,
  LEGACY_EXCHANGE_TOPIC,
  MAX_EXCHANGE_CHECKPOINT_BYTES,
  MAX_FUTURE_SKEW_SECONDS,
  MAX_MESSAGE_LIFETIME_SECONDS,
  MAX_OFFER_TERMS_BYTES,
  MAX_PEER_ACCEPT_HORIZON_SECONDS,
  MAX_PEER_SIGNATURE_BYTES,
  parseEnvelope,
  parseExchangeCheckpoint,
  sessionIdFor,
} from '../../../packages/exchange/index.ts';
import {
  checkpointEnvelopeTags,
  checkpointMatchesRequest,
} from '../../../packages/exchange/src/checkpoint.ts';

const SCENARIO_DIR = new URL('../../../packages/domain/test/fixtures/local-evm-scenario/', import.meta.url);
const SCENARIO = JSON.parse(await readFile(new URL('scenario.json', SCENARIO_DIR), 'utf8'));
const REGISTRY = new RegistryService();
assert.equal(
  (await REGISTRY.load(new Uint8Array(await readFile(new URL('registry.json', SCENARIO_DIR))), SCENARIO.registrySha256)).ok,
  true,
  'seed=0x51a7e000 tag=exchange-setup: load local-evm-scenario registry',
);

const PROVIDER = createLocalNobleNostrProvider();
const BASE_NOW = 1_699_990_000;
const SET = SCENARIO.sets.native;
const ZERO_ADDR = `0x${'0'.repeat(40)}`;
const UTF8 = new TextEncoder();
const SIG_VALID = `0x${'ab'.repeat(65)}`;
const SIG_VALID_2 = `0x${'cd'.repeat(65)}`;

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randBytes(rng, length) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = Math.floor(rng() * 256);
  return out;
}

function toHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function randHex(rng, bytes) {
  return toHex(randBytes(rng, bytes));
}

function randAddress(rng) {
  const b = randBytes(rng, 20);
  if (b.every(x => x === 0)) b[19] = 1;
  return `0x${toHex(b)}`;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function nodeSha256(bytes) {
  const d = createHash('sha256').update(bytes).digest();
  return d.buffer.slice(d.byteOffset, d.byteOffset + 32);
}

function hashTerms(reviewed) {
  return evmTermsHash(
    { chainId: reviewed.network.chainId, verifyingContract: reviewed.deployment.address },
    {
      orderId: reviewed.orderId,
      revision: reviewed.revision,
      networkId: reviewed.network.id,
      deploymentId: reviewed.deployment.id,
      seller: reviewed.seller,
      buyer: reviewed.buyer,
      assetKind: reviewed.asset.kind,
      asset: reviewed.asset.address ?? ZERO_ADDR,
      amountBaseUnits: reviewed.amountBaseUnits,
      privateAgreementHash: reviewed.privateAgreementSha256,
      capabilitiesHash: reviewed.capabilitiesSha256,
      sellerNonce: reviewed.sellerNonce,
      acceptBeforeSeconds: reviewed.acceptBeforeSeconds,
      escrowExpirySeconds: reviewed.escrowExpirySeconds,
    },
  );
}

function makeTermsBytes({
  orderId = SET.terms.orderId,
  revision = SET.terms.revision,
  buyer = SET.terms.buyer,
  seller = SET.terms.seller,
  assetKind = SET.terms.assetKind,
  asset = SET.terms.asset,
  amountBaseUnits = SET.terms.amountBaseUnits,
  acceptBeforeSeconds = SET.terms.acceptBeforeSeconds,
  escrowExpirySeconds = SET.terms.escrowExpirySeconds,
  fiatCurrency = SET.privateAgreementInput.fiatCurrency,
  sellerNonce = SET.terms.sellerNonce,
  paymentInstructions = SET.privateAgreementInput.paymentInstructions,
} = {}) {
  const privateAgreement = {
    ...SET.privateAgreementInput,
    orderId,
    revision,
    fiatCurrency,
    paymentInstructions,
  };
  const paHash = createHash('sha256').update(encodePrivateAgreement(privateAgreement)).digest('hex');
  const terms = {
    ...SET.terms,
    orderId,
    revision,
    seller,
    buyer,
    assetKind,
    asset,
    amountBaseUnits,
    privateAgreementHash: paHash,
    sellerNonce,
    acceptBeforeSeconds,
    escrowExpirySeconds,
  };
  return UTF8.encode(JSON.stringify({ format: TERMS_REVIEW_FORMAT, terms, privateAgreement }));
}

async function makeParty(rng) {
  const secret = randBytes(rng, 32);
  secret[0] &= 0x7f;
  secret[31] |= 0x01;
  const pub = await PROVIDER.publicKey(secret);
  const cryptoPort = await createRelayEventCrypto(PROVIDER, secret);
  return { secret, pub, crypto: cryptoPort };
}

function makeFakePorts() {
  const calls = [];
  const tombstones = new Set();
  const bindings = new Map();
  const ports = {
    calls,
    tombstones,
    bindings,
    scheme: 'eoa',
    verifyRefuse: null,
    verifyHold: null,
    verifyMutate: null,
    verifyThrow: false,
    verifySignal: null,
    admitRefuse: null,
    admitOverride: null,
    admitThrow: false,
    tombstoneRefuse: null,
    tombstoneHold: null,
    tombstoneThrow: false,
    statusRefuse: null,
    statusOverride: null,
    statusThrow: false,
    verifier: {
      async verify(request, signal) {
        calls.push({ port: 'verify', request, signal });
        ports.verifySignal = signal ?? null;
        if (ports.verifyHold) await ports.verifyHold.promise;
        if (ports.verifyThrow) throw new Error('verify-boom');
        if (ports.verifyRefuse) {
          return typeof ports.verifyRefuse === 'function' ? ports.verifyRefuse(request, signal) : ports.verifyRefuse;
        }
        const b = request.acceptance.binding;
        const candidates = [BigInt(b.notAfterSeconds), BigInt(request.reviewed.acceptBeforeSeconds)];
        if (request.envelopeExpiresAtSeconds !== null) candidates.push(BigInt(request.envelopeExpiresAtSeconds));
        const deadline = candidates.reduce((x, y) => (x < y ? x : y));
        if (BigInt(request.nowSeconds) >= deadline) return { ok: false, code: 'EXPIRED' };
        let value = {
          scheme: ports.scheme,
          binding: b,
          termsHash: request.termsHash,
          bindingHash: 'cd'.repeat(32),
          effectiveNotAfterSeconds: deadline.toString(),
          anchor: { height: '16', hash: `0x${'12'.repeat(32)}`, timestamp: String(request.nowSeconds) },
          finality: 'unfinalized',
          economicPreparationAllowed: false,
        };
        if (ports.verifyMutate) value = ports.verifyMutate(value, request);
        return { ok: true, value: Object.freeze(value) };
      },
    },
    replay: {
      async admit(evidence, scope) {
        calls.push({ port: 'admit', evidence, scope });
        if (ports.admitThrow) throw new Error('admit-boom');
        if (ports.admitRefuse) {
          return typeof ports.admitRefuse === 'function' ? ports.admitRefuse(evidence, scope) : ports.admitRefuse;
        }
        if (ports.admitOverride) {
          const out = ports.admitOverride(evidence, scope);
          if (out !== undefined) return out;
        }
        if (tombstones.has(evidence.termsHash)) return { ok: false, code: 'TOMBSTONED' };
        const key = `${evidence.termsHash}:${evidence.binding.role}`;
        const prev = bindings.get(key);
        if (prev && JSON.stringify(prev) !== JSON.stringify(evidence.binding)) return { ok: false, code: 'CONFLICT' };
        bindings.set(key, evidence.binding);
        return { ok: true, value: { status: prev ? 'duplicate' : 'recorded' } };
      },
      async tombstone(termsHash, scope) {
        calls.push({ port: 'tombstone', termsHash, scope });
        if (ports.tombstoneHold) await ports.tombstoneHold.promise;
        if (ports.tombstoneThrow) throw new Error('tombstone-boom');
        if (ports.tombstoneRefuse) {
          return typeof ports.tombstoneRefuse === 'function' ? ports.tombstoneRefuse(termsHash, scope) : ports.tombstoneRefuse;
        }
        tombstones.add(termsHash);
        return { ok: true, value: undefined };
      },
      async status(termsHash, scope) {
        calls.push({ port: 'status', termsHash, scope });
        if (ports.statusThrow) throw new Error('status-boom');
        if (ports.statusRefuse) {
          return typeof ports.statusRefuse === 'function' ? ports.statusRefuse(termsHash, scope) : ports.statusRefuse;
        }
        if (ports.statusOverride) {
          const out = ports.statusOverride(termsHash, scope);
          if (out !== undefined) return out;
        }
        return {
          ok: true,
          value: {
            tombstoned: tombstones.has(termsHash),
            sellerRecorded: bindings.has(`${termsHash}:seller`),
            buyerRecorded: bindings.has(`${termsHash}:buyer`),
          },
        };
      },
    },
  };
  return ports;
}

async function createWorld(rng, {
  d1 = true,
  sellerD1 = d1,
  buyerD1 = d1,
  now = BASE_NOW,
  orderId = SET.terms.orderId,
  adNetwork = 'eip155:31337',
  adAsset = 'native',
  adCurrency = 'USD',
  adMin = '1000000000000000000',
  adMax = '2000000000000000000',
  adTtl = 1800,
  sellerOpts = {},
  buyerOpts = {},
  sharedPorts = false,
} = {}) {
  const clock = { now };
  const seller = await makeParty(rng);
  const buyer = await makeParty(rng);
  const third = await makeParty(rng);
  const shared = sharedPorts ? makeFakePorts() : null;

  const buildSide = (who, enabled, extraOpts) => {
    const ports = enabled ? (shared ?? makeFakePorts()) : null;
    const book = createOrderBook({ nowSeconds: () => clock.now, verifier: who.crypto });
    const ex = createTermsExchange({
      provider: PROVIDER,
      selfPublicKey: who.pub,
      ads: book,
      registry: REGISTRY,
      hashTerms,
      now: () => clock.now,
      sha256: nodeSha256,
      ...(ports ? { peerAcceptance: { verifier: ports.verifier, replay: ports.replay } } : {}),
      ...extraOpts,
    });
    return { ...who, book, ex, ports };
  };

  const s = buildSide(seller, sellerD1, sellerOpts);
  const b = buildSide(buyer, buyerD1, buyerOpts);
  const ad = await createAdEvent(
    seller.crypto,
    {
      app: 'p2p-offramp',
      v: 1,
      orderId,
      revision: 1,
      networkId: adNetwork,
      assetId: adAsset,
      amountMin: adMin,
      amountMax: adMax,
      currency: adCurrency,
      railClass: 'bank-transfer',
      expiresAtSeconds: String(now + adTtl),
      maker: seller.pub,
    },
    now,
  );
  s.book.ingest(ad);
  b.book.ingest(ad);
  return {
    clock,
    orderId,
    ad,
    seller: s,
    buyer: b,
    third,
    key: adBookKey(seller.pub, orderId),
    address: adAddress(seller.pub, orderId),
    close() {
      s.ex.close();
      b.ex.close();
    },
  };
}

function makeWire(statement, { termsSig = SIG_VALID, bindingSig = SIG_VALID_2, bindingOver = {} } = {}) {
  return {
    binding: { ...statement.binding, ...bindingOver },
    termsSignature: termsSig,
    bindingSignature: bindingSig,
  };
}

async function craftWrap(from, toPub, content, tags, createdAt = BASE_NOW, kind = 14) {
  const rumor = createUnsignedEvent(from.pub, { kind, created_at: createdAt, tags, content });
  const seal = await createSeal(rumor, from.secret, toPub, PROVIDER, createdAt);
  return createGiftWrap(seal, toPub, PROVIDER, createdAt);
}

async function runD1Accepted(w, {
  bytes = makeTermsBytes({ orderId: w.orderId }),
  notAfter = String(w.clock.now + 5000),
  selectSeller = false,
} = {}) {
  const take = await w.buyer.ex.take(w.key, SET.terms.buyer, w.buyer.secret);
  if (!take.ok) return { step: 'take', res: take };
  const recvTake = await w.seller.ex.receive(take.value.recipientWrap, w.seller.secret);
  if (!recvTake.ok) return { step: 'recvTake', res: recvTake };
  const id = take.value.sessionId;
  if (selectSeller) w.seller.ex.select(id);
  const sStmt = await w.seller.ex.acceptanceStatement(id, bytes, notAfter);
  if (!sStmt.ok) return { step: 'sStmt', res: sStmt };
  const offer = await w.seller.ex.offerWithAcceptance(id, bytes, makeWire(sStmt.value), w.seller.secret);
  if (!offer.ok) return { step: 'offer', res: offer };
  const recvOffer = await w.buyer.ex.receive(offer.value.recipientWrap, w.buyer.secret);
  if (!recvOffer.ok) return { step: 'recvOffer', res: recvOffer };
  const bStmt = await w.buyer.ex.acceptanceStatement(id, bytes, notAfter);
  if (!bStmt.ok) return { step: 'bStmt', res: bStmt };
  const acc = await w.buyer.ex.acceptWithAcceptance(id, bytes, makeWire(bStmt.value), w.buyer.secret);
  if (!acc.ok) return { step: 'acc', res: acc };
  const recvAcc = await w.seller.ex.receive(acc.value.recipientWrap, w.seller.secret);
  if (!recvAcc.ok) return { step: 'recvAcc', res: recvAcc };
  return { ok: true, id, take: take.value, offer: offer.value, acc: acc.value, sStmt: sStmt.value, bStmt: bStmt.value, recvOffer: recvOffer.value, recvAcc: recvAcc.value, bytes };
}

// ============================================================================
// TEST 1: packages/exchange/src/checkpoint.ts (parseExchangeCheckpoint, checkpointMatchesRequest, checkpointEnvelopeTags)
// ============================================================================
test('PBT: checkpoint.ts parseExchangeCheckpoint, checkpointMatchesRequest & checkpointEnvelopeTags invariants', async () => {
  const seed = 0x51a7e001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=exchange-checkpoint`;

  const seller = await makeParty(rng);
  const buyer = await makeParty(rng);
  const orderId = randHex(rng, 32);
  const reqId = randHex(rng, 32);
  const otherNonce = randHex(rng, 32);
  const termsHash = randHex(rng, 32);
  const ad = adAddress(seller.pub, orderId);
  const pairId = `${ad}|${buyer.pub}`;
  const boundId = `${pairId}|${reqId}`;
  const buyerAddress = randAddress(rng);

  const mkSession = (over = {}) => ({
    id: boundId,
    role: 'seller',
    ad,
    orderId,
    seller: seller.pub,
    buyer: buyer.pub,
    buyerAddress,
    adExpiresAtSeconds: BASE_NOW + 1800,
    adMin: '1000000000000000000',
    adMax: '2000000000000000000',
    adNetwork: 'eip155:31337',
    adAsset: 'native',
    adCurrency: 'USD',
    selected: true,
    ...over,
  });

  // 1. checkpointMatchesRequest & checkpointEnvelopeTags (independent non-circular topic oracle)!
  const boundSess = mkSession();
  const legacySess = mkSession({ id: pairId });
  assert.equal(checkpointMatchesRequest(boundSess, reqId), true, `${tag}: bound checkpoint matches exact requestId`);
  assert.equal(checkpointMatchesRequest(boundSess, otherNonce), false, `${tag}: bound checkpoint refuses different nonce`);
  assert.equal(checkpointMatchesRequest(legacySess, reqId), true, `${tag}: legacy checkpoint matches any requestId`);
  assert.equal(checkpointMatchesRequest(legacySess, otherNonce), true, `${tag}: legacy checkpoint matches otherNonce`);
  assert.equal(checkpointMatchesRequest(mkSession({ id: `${ad}|${randHex(rng, 32)}` }), reqId), false, `${tag}: foreign pairId fails checkpointMatchesRequest`);

  const sampleEnv = { recipient: buyer.pub, ad, termsHash };
  assert.deepEqual(
    checkpointEnvelopeTags(boundSess, sampleEnv),
    [['p', buyer.pub], ['a', ad], ['t', 'p2p-offramp-terms-request-v1'], ['trade', termsHash]],
    `${tag}: bound checkpoint uses live EXCHANGE_TOPIC tags`,
  );
  assert.deepEqual(
    checkpointEnvelopeTags(legacySess, sampleEnv),
    [['p', buyer.pub], ['a', ad], ['t', 'p2p-offramp-terms-v1'], ['trade', termsHash]],
    `${tag}: legacy checkpoint uses LEGACY_EXCHANGE_TOPIC tags`,
  );

  // Build real valid kind-1059 signed wraps for checkpoint parsing!
  const cpWrapLimits = { maxContentBytes: 90_000, maxTags: 4, maxTagItems: 4, maxTagItemBytes: 256, maxJsonBytes: MAX_EXCHANGE_CHECKPOINT_BYTES, allowedKinds: [1059] };
  const wOffer = await signEvent({ kind: 1059, created_at: BASE_NOW, tags: [['p', seller.pub]], content: 'offer-cipher' }, seller.secret, PROVIDER, cpWrapLimits);
  const wAccept = await signEvent({ kind: 1059, created_at: BASE_NOW + 1, tags: [['p', seller.pub]], content: 'accept-cipher' }, buyer.secret, PROVIDER, cpWrapLimits);
  const mkCheckpoint = (sessOver = {}, histOver = null, rootOver = {}) => ({
    format: EXCHANGE_CHECKPOINT_FORMAT,
    session: mkSession(sessOver),
    history: histOver ?? [
      { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wOffer },
      { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 5, wrap: wAccept },
    ],
    ...rootOver,
  });

  // 2. Happy parses: seller bound, buyer bound, legacy id, reversed history sorted seller-first, equal adMin===adMax, admittedAtSeconds===0, item freeze (CP-65), exact MAX_EXCHANGE_CHECKPOINT_BYTES (CP-72)!
  const parsedBound = parseExchangeCheckpoint(mkCheckpoint());
  assert.equal(
    parsedBound !== null &&
      Object.isFrozen(parsedBound) &&
      Object.isFrozen(parsedBound.session) &&
      Object.isFrozen(parsedBound.history) &&
      Object.isFrozen(parsedBound.history[0]) &&
      Object.isFrozen(parsedBound.history[1]),
    true,
    `${tag}: valid bound checkpoint parsed & deeply frozen (including history items)`,
  );
  assert.equal(parsedBound.history[0].type === 'terms-offer' && parsedBound.history[1].type === 'terms-accept', true, `${tag}: seller-first order preserved`);

  const parsedRev = parseExchangeCheckpoint(mkCheckpoint({}, [
    { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 5, wrap: wAccept },
    { type: 'terms-offer', admittedAtSeconds: BASE_NOW + 5, wrap: wOffer },
  ]));
  assert.equal(parsedRev !== null && parsedRev.history[0].type === 'terms-offer' && parsedRev.history[1].type === 'terms-accept', true, `${tag}: reversed history normalized to seller-first with equal timestamps`);

  const parsedZeroAdmit = parseExchangeCheckpoint(mkCheckpoint({}, [
    { type: 'terms-offer', admittedAtSeconds: 0, wrap: wOffer },
    { type: 'terms-accept', admittedAtSeconds: 0, wrap: wAccept },
  ]));
  assert.equal(parsedZeroAdmit !== null && parsedZeroAdmit.history[0].admittedAtSeconds === 0, true, `${tag}: admittedAtSeconds=0 accepted`);

  const parsedBuyer = parseExchangeCheckpoint(mkCheckpoint({ role: 'buyer', selected: false }));
  assert.equal(parsedBuyer !== null && parsedBuyer.session.role === 'buyer' && parsedBuyer.session.selected === false, true, `${tag}: valid buyer checkpoint accepted`);

  const parsedLegacy = parseExchangeCheckpoint(mkCheckpoint({ id: pairId, adMin: '99999999999999999999', adMax: '99999999999999999999' }));
  assert.equal(parsedLegacy !== null && parsedLegacy.session.id === pairId, true, `${tag}: legacy id and equal BigInt adMin===adMax accepted`);

  const nullProtoRoot = Object.assign(Object.create(null), mkCheckpoint());
  assert.equal(parseExchangeCheckpoint(nullProtoRoot) !== null, true, `${tag}: null-prototype checkpoint object accepted`);

  // CP-72: exact MAX_EXCHANGE_CHECKPOINT_BYTES (196_608) accepted, +1 byte (196_609) rejected!
  const wOfferExact = await signEvent({ kind: 1059, created_at: BASE_NOW, tags: [['p', seller.pub]], content: 'a'.repeat(85_000) }, seller.secret, PROVIDER, cpWrapLimits);
  const wAcceptTrial = await signEvent({ kind: 1059, created_at: BASE_NOW + 1, tags: [['p', seller.pub]], content: 'b'.repeat(85_000) }, buyer.secret, PROVIDER, cpWrapLimits);
  const trialParsed = parseExchangeCheckpoint(mkCheckpoint({}, [
    { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wOfferExact },
    { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 1, wrap: wAcceptTrial },
  ]));
  const baseExactLen = UTF8.encode(JSON.stringify(trialParsed)).byteLength;
  const quoteDeficit = MAX_EXCHANGE_CHECKPOINT_BYTES - baseExactLen;
  assert.equal(quoteDeficit > 0 && quoteDeficit < 85_000, true, `${tag}: exact checkpoint quoteDeficit strictly within wrap content`);
  const wAcceptExact = await signEvent(
    { kind: 1059, created_at: BASE_NOW + 1, tags: [['p', seller.pub]], content: `${'"'.repeat(quoteDeficit)}${'b'.repeat(85_000 - quoteDeficit)}` },
    buyer.secret, PROVIDER, cpWrapLimits,
  );
  const exactCp = mkCheckpoint({}, [
    { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wOfferExact },
    { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 1, wrap: wAcceptExact },
  ]);
  const parsedExact = parseExchangeCheckpoint(exactCp);
  assert.equal(parsedExact !== null && UTF8.encode(JSON.stringify(parsedExact)).byteLength === MAX_EXCHANGE_CHECKPOINT_BYTES, true, `${tag}: exact MAX_EXCHANGE_CHECKPOINT_BYTES (196608) accepted`);
  const wAcceptOver1 = await signEvent(
    { kind: 1059, created_at: BASE_NOW + 1, tags: [['p', seller.pub]], content: `${'"'.repeat(quoteDeficit + 1)}${'b'.repeat(85_000 - quoteDeficit - 1)}` },
    buyer.secret, PROVIDER, cpWrapLimits,
  );
  assert.equal(parseExchangeCheckpoint(mkCheckpoint({}, [
    { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wOfferExact },
    { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 1, wrap: wAcceptOver1 },
  ])), null, `${tag}: MAX_EXCHANGE_CHECKPOINT_BYTES + 1 (196609) rejected`);

  // 3. Exhaustive rejection matrix covering every guard in checkpoint.ts!
  class CustomProto {}
  class SubArr extends Array {}
  const fnCp = () => {};
  delete fnCp.name;
  delete fnCp.length;
  Object.setPrototypeOf(fnCp, null);
  Object.assign(fnCp, mkCheckpoint());
  const getterRoot = mkCheckpoint();
  Object.defineProperty(getterRoot, 'format', { enumerable: true, get() { return EXCHANGE_CHECKPOINT_FORMAT; } });
  const nonEnumRoot = mkCheckpoint();
  Object.defineProperty(nonEnumRoot, 'format', { enumerable: false, value: EXCHANGE_CHECKPOINT_FORMAT });
  const symRoot = { ...mkCheckpoint(), [Symbol('extra')]: 1 };
  const throwingRoot = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('hostile'); } });
  const getterSess = mkSession();
  Object.defineProperty(getterSess, 'role', { enumerable: true, get() { return 'seller'; } });
  const extraPropArr = [
    { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wOffer },
    { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 5, wrap: wAccept },
  ];
  extraPropArr.extra = 1;
  const subArr = new SubArr(
    { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wOffer },
    { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 5, wrap: wAccept },
  );
  const sparseArr = [];
  sparseArr.length = 2;
  // CP-58: sparse-tail array with length=3 yet Reflect.ownKeys.length===3 (['0', '1', 'length'])!
  const sparseTailArr = [
    { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wOffer },
    { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 5, wrap: wAccept },
  ];
  sparseTailArr.length = 3;
  const getterArr = [
    { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wOffer },
    { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 5, wrap: wAccept },
  ];
  Object.defineProperty(getterArr, '0', { enumerable: true, get() { return { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wOffer }; } });
  const wrongKindWrap = await signEvent({ kind: 1, created_at: BASE_NOW, tags: [['p', seller.pub]], content: 'bad-kind' }, seller.secret, PROVIDER);
  const tooManyTagsWrap = await signEvent({
    kind: 1059, created_at: BASE_NOW, tags: [['p', seller.pub], ['a', '1'], ['b', '2'], ['c', '3'], ['d', '4']], content: 'ok',
  }, seller.secret, PROVIDER, { ...cpWrapLimits, maxTags: 6 });
  // CP-02, CP-04, CP-05: wrap content > 90_000 (while total <= 196_608), 5-item tag, and 257-byte tag item!
  const overContentWrap = await signEvent({
    kind: 1059, created_at: BASE_NOW, tags: [['p', seller.pub]], content: 'a'.repeat(90_001),
  }, seller.secret, PROVIDER, { ...cpWrapLimits, maxContentBytes: 100_000 });
  const fiveItemTagWrap = await signEvent({
    kind: 1059, created_at: BASE_NOW, tags: [['p', seller.pub, 'x', 'y', 'z']], content: 'ok',
  }, seller.secret, PROVIDER, { ...cpWrapLimits, maxTagItems: 5 });
  const longTagItemWrap = await signEvent({
    kind: 1059, created_at: BASE_NOW, tags: [['p', 'a'.repeat(257)]], content: 'ok',
  }, seller.secret, PROVIDER, { ...cpWrapLimits, maxTagItemBytes: 512 });
  const badSigWrap = { ...wOffer, sig: '00'.repeat(64) };
  // Two valid kind-1059 wraps whose individual UTF-8 content <= 90_000 and individual JSON <= 196_608,
  // but combined checkpoint JSON > MAX_EXCHANGE_CHECKPOINT_BYTES (196_608) — kills L97 size bound unshadowed!
  const bigContent = '"'.repeat(60_000); // 60_000 UTF-8 bytes <= 90_000, ~120_000 JSON bytes each -> ~240_000 combined!
  const bigWrap1 = await signEvent({ kind: 1059, created_at: BASE_NOW, tags: [['p', seller.pub]], content: bigContent }, seller.secret, PROVIDER, cpWrapLimits);
  const bigWrap2 = await signEvent({ kind: 1059, created_at: BASE_NOW + 1, tags: [['p', seller.pub]], content: bigContent }, buyer.secret, PROVIDER, cpWrapLimits);
  const badHexBuyer = 'ABCD'.repeat(16);

  const invalidCases = [
    ['null-root', null],
    ['primitive-root', 'str'],
    ['array-root', []],
    ['callable-fn-root-CP16', fnCp],
    ['custom-proto-root', Object.assign(new CustomProto(), mkCheckpoint())],
    ['extra-key-root', { ...mkCheckpoint(), extra: 1 }],
    ['missing-key-root', { format: EXCHANGE_CHECKPOINT_FORMAT, session: mkSession() }],
    ['symbol-key-root', symRoot],
    ['non-enum-root', nonEnumRoot],
    ['getter-root', getterRoot],
    ['throwing-proxy-root', throwingRoot],
    ['wrong-format', mkCheckpoint({}, null, { format: 'p2p-offramp/exchange-checkpoint/v2' })],
    ['getter-session', { format: EXCHANGE_CHECKPOINT_FORMAT, session: getterSess, history: mkCheckpoint().history }],
    ['bad-ad-addr', mkCheckpoint({ ad: 'not-an-ad' })],
    ['orderId-mismatch', mkCheckpoint({ orderId: randHex(rng, 32) })],
    ['seller-mismatch', mkCheckpoint({ seller: randHex(rng, 32) })],
    // CP-33 & CP-34 unshadowed: update session.id to match mutated buyer so L77 passes and ONLY L69 rejects!
    ['buyer-bad-hex-CP33', mkCheckpoint({ buyer: badHexBuyer, id: `${ad}|${badHexBuyer}|${reqId}` })],
    ['buyer-equals-seller-CP34', mkCheckpoint({ buyer: seller.pub, id: `${ad}|${seller.pub}|${reqId}` })],
    ['bad-role', mkCheckpoint({ role: 'arbiter' })],
    ['bad-buyerAddress', mkCheckpoint({ buyerAddress: '0x1234' })],
    ['adExpires-zero', mkCheckpoint({ adExpiresAtSeconds: 0 })],
    ['adExpires-neg', mkCheckpoint({ adExpiresAtSeconds: -1 })],
    ['adExpires-float', mkCheckpoint({ adExpiresAtSeconds: 100.5 })],
    ['adExpires-ge-1e12', mkCheckpoint({ adExpiresAtSeconds: 1_000_000_000_000 })],
    ['adMin-zero', mkCheckpoint({ adMin: '0' })],
    ['adMin-leading-zero', mkCheckpoint({ adMin: '01' })],
    ['adMin-number-CP08', mkCheckpoint({ adMin: 1000, adMax: '2000' })],
    ['adMax-number-CP08', mkCheckpoint({ adMin: '100', adMax: 2000 })],
    // CP-10 unshadowed: BOTH adMin & adMax are 40 digits with adMin < adMax so BigInt comparison passes!
    ['adMin-adMax-40digits-CP10', mkCheckpoint({ adMin: `1${'0'.repeat(39)}`, adMax: `2${'0'.repeat(39)}` })],
    // CP-39 unshadowed: adMax leading-zero still satisfies BigInt(adMin) <= BigInt(adMax)!
    ['adMax-leading-zero-CP39', mkCheckpoint({ adMax: '002000000000000000000' })],
    ['adMax-zero', mkCheckpoint({ adMax: '0' })],
    ['adMin-gt-adMax-bigint', mkCheckpoint({ adMin: '100000000000000000001', adMax: '100000000000000000000' })],
    ['adNetwork-empty', mkCheckpoint({ adNetwork: '' })],
    ['adNetwork-number-CP43', mkCheckpoint({ adNetwork: 123 })],
    ['adNetwork-upper', mkCheckpoint({ adNetwork: 'EIP155:1' })],
    ['adNetwork-too-long', mkCheckpoint({ adNetwork: 'a'.repeat(65) })],
    ['adAsset-empty', mkCheckpoint({ adAsset: '' })],
    ['adAsset-number-CP46', mkCheckpoint({ adAsset: 123 })],
    ['adAsset-slash', mkCheckpoint({ adAsset: 'erc20/usdc' })],
    ['adAsset-too-long', mkCheckpoint({ adAsset: 'a'.repeat(129) })],
    ['adCurrency-array-CP49', mkCheckpoint({ adCurrency: ['USD'] })],
    ['adCurrency-lower', mkCheckpoint({ adCurrency: 'usd' })],
    ['adCurrency-4char', mkCheckpoint({ adCurrency: 'USDD' })],
    ['selected-non-bool', mkCheckpoint({ selected: 1 })],
    ['buyer-selected-true', mkCheckpoint({ role: 'buyer', selected: true })],
    ['id-bad-req-short', mkCheckpoint({ id: `${pairId}|abcd` })],
    ['id-bad-req-upper', mkCheckpoint({ id: `${pairId}|${'A'.repeat(64)}` })],
    ['id-wrong-prefix', mkCheckpoint({ id: `${ad}|${randHex(rng, 32)}|${reqId}` })],
    ['id-non-string', mkCheckpoint({ id: 123 })],
    ['history-not-array', mkCheckpoint({}, 'nope')],
    ['history-subarray', mkCheckpoint({}, subArr)],
    ['history-len-1', mkCheckpoint({}, [{ type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wOffer }])],
    ['history-len-3', mkCheckpoint({}, [
      { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wOffer },
      { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 1, wrap: wAccept },
      { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 2, wrap: wAccept },
    ])],
    ['history-extra-prop', mkCheckpoint({}, extraPropArr)],
    ['history-sparse', mkCheckpoint({}, sparseArr)],
    ['history-sparse-tail-CP58', mkCheckpoint({}, sparseTailArr)],
    ['history-getter-elem', mkCheckpoint({}, getterArr)],
    ['item-extra-key', mkCheckpoint({}, [
      { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wOffer, extra: 1 },
      { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 1, wrap: wAccept },
    ])],
    ['item-bad-type', mkCheckpoint({}, [
      { type: 'take-request', admittedAtSeconds: BASE_NOW, wrap: wOffer },
      { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 1, wrap: wAccept },
    ])],
    ['item-neg-admittedAt', mkCheckpoint({}, [
      { type: 'terms-offer', admittedAtSeconds: -1, wrap: wOffer },
      { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 1, wrap: wAccept },
    ])],
    ['item-huge-admittedAt', mkCheckpoint({}, [
      { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wOffer },
      { type: 'terms-accept', admittedAtSeconds: 1_000_000_000_000, wrap: wAccept },
    ])],
    ['wrap-wrong-kind', mkCheckpoint({}, [
      { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wrongKindWrap },
      { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 1, wrap: wAccept },
    ])],
    ['wrap-too-many-tags', mkCheckpoint({}, [
      { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: tooManyTagsWrap },
      { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 1, wrap: wAccept },
    ])],
    ['wrap-over-content-90k-CP02', mkCheckpoint({}, [
      { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: overContentWrap },
      { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 1, wrap: wAccept },
    ])],
    ['wrap-five-tag-items-CP04', mkCheckpoint({}, [
      { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: fiveItemTagWrap },
      { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 1, wrap: wAccept },
    ])],
    ['wrap-long-tag-item-257-CP05', mkCheckpoint({}, [
      { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: longTagItemWrap },
      { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 1, wrap: wAccept },
    ])],
    ['wrap-bad-sig', mkCheckpoint({}, [
      { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: badSigWrap },
      { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 1, wrap: wAccept },
    ])],
    ['dup-type-both-offer', mkCheckpoint({}, [
      { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wOffer },
      { type: 'terms-offer', admittedAtSeconds: BASE_NOW + 1, wrap: wAccept },
    ])],
    ['dup-wrap-id', mkCheckpoint({}, [
      { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wOffer },
      { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 1, wrap: wOffer },
    ])],
    ['offer-after-accept-order', mkCheckpoint({}, [
      { type: 'terms-offer', admittedAtSeconds: BASE_NOW + 10, wrap: wOffer },
      { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 5, wrap: wAccept },
    ])],
    ['offer-after-accept-reversed', mkCheckpoint({}, [
      { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 5, wrap: wAccept },
      { type: 'terms-offer', admittedAtSeconds: BASE_NOW + 10, wrap: wOffer },
    ])],
    ['exceeds-max-checkpoint-bytes', mkCheckpoint({}, [
      { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: bigWrap1 },
      { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 1, wrap: bigWrap2 },
    ])],
  ];
  assert.equal(UTF8.encode(JSON.stringify(bigWrap1)).byteLength <= MAX_EXCHANGE_CHECKPOINT_BYTES, true, `${tag}: single bigWrap1 fits within WRAP_LIMITS`);
  assert.equal(UTF8.encode(JSON.stringify(invalidCases.at(-1)[1])).byteLength > MAX_EXCHANGE_CHECKPOINT_BYTES, true, `${tag}: combined checkpoint exceeds MAX_EXCHANGE_CHECKPOINT_BYTES`);
  for (const [label, candidate] of invalidCases) {
    assert.equal(parseExchangeCheckpoint(candidate), null, `${tag} invalid:${label} -> null`);
  }
});

// ============================================================================
// TEST 2: packages/exchange/src/exchange.ts (constructor, v1 lifecycle, refusal matrices & close)
// ============================================================================
test('PBT: createTermsExchange constructor guards, v1 full lifecycle, review/receive refusal matrix & close()', async () => {
  const seed = 0x51a7e002;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=exchange-v1`;

  // 1. Constructor TypeError & RangeError matrix!
  const p0 = await makeParty(rng);
  const dummyBook = createOrderBook({ nowSeconds: () => BASE_NOW, verifier: p0.crypto });
  const baseOpts = {
    provider: PROVIDER, selfPublicKey: p0.pub, ads: dummyBook, registry: REGISTRY, hashTerms, now: () => BASE_NOW,
  };
  for (const [label, badOpts] of [
    ['bad-self-short', { ...baseOpts, selfPublicKey: '1234' }],
    ['bad-self-upper', { ...baseOpts, selfPublicKey: 'A'.repeat(64) }],
    ['missing-provider', { ...baseOpts, provider: {} }],
    ['missing-hashTerms', { ...baseOpts, hashTerms: null }],
    ['missing-now', { ...baseOpts, now: null }],
    ['d1-missing-verify', { ...baseOpts, peerAcceptance: { verifier: {}, replay: { admit() {}, tombstone() {}, status() {} } } }],
    ['d1-missing-admit', { ...baseOpts, peerAcceptance: { verifier: { verify() {} }, replay: { tombstone() {}, status() {} } } }],
    ['d1-missing-tombstone', { ...baseOpts, peerAcceptance: { verifier: { verify() {} }, replay: { admit() {}, status() {} } } }],
    ['d1-missing-status', { ...baseOpts, peerAcceptance: { verifier: { verify() {} }, replay: { admit() {}, tombstone() {} } } }],
  ]) {
    assert.throws(() => createTermsExchange(badOpts), TypeError, `${tag} ctor:${label} -> TypeError`);
  }
  for (const key of ['maxSessions', 'maxSessionsPerAd', 'maxSeenMessages', 'maxSeenMessagesPerSession', 'messageTtlSeconds', 'maxIntakeSessions', 'maxIntakeSessionsPerAd']) {
    for (const badVal of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => createTermsExchange({ ...baseOpts, [key]: badVal }), RangeError, `${tag} ctor:${key}=${badVal} -> RangeError`);
    }
  }
  assert.throws(() => createTermsExchange({ ...baseOpts, messageTtlSeconds: MAX_MESSAGE_LIFETIME_SECONDS + 1 }), RangeError, `${tag}: ttl > MAX_MESSAGE_LIFETIME_SECONDS -> RangeError`);
  // EX-05: exact MAX_MESSAGE_LIFETIME_SECONDS (3600) accepted!
  const maxTtlEx = createTermsExchange({ ...baseOpts, messageTtlSeconds: MAX_MESSAGE_LIFETIME_SECONDS });
  try {
    assert.equal(maxTtlEx.sessionCount, 0, `${tag}: exact MAX_MESSAGE_LIFETIME_SECONDS accepted`);
  } finally {
    maxTtlEx.close();
  }

  // 2. Full v1 happy lifecycle + select + own selfWrap + defensive bytes copy + EX-01/EX-27/EX-37/EX-45/EX-58/EX-59/D1-89!
  const w = await createWorld(rng, { d1: false, adTtl: 3600 });
  try {
    const take = await w.buyer.ex.take(w.key, SET.terms.buyer, w.buyer.secret);
    assert.equal(take.ok && take.value.type === 'take-request' && take.value.state === 'taken', true, `${tag}: v1 buyer take succeeds`);
    const id = take.value.sessionId;
    assert.equal(w.buyer.ex.sessionCount, 1, `${tag}: buyer sessionCount=1`);
    assert.equal(w.buyer.ex.replayIdCount, 1, `${tag}: buyer replayIdCount=1`);

    // EX-27 (buyer side): live active session blocks second take() for same pair -> OUT_OF_ORDER!
    assert.equal((await w.buyer.ex.take(w.key, SET.terms.buyer, w.buyer.secret)).code, 'OUT_OF_ORDER', `${tag}: live buyer taken session blocks second take -> OUT_OF_ORDER`);

    // Receiving own selfWrap returns { own: true, rumorId }!
    const ownRecv = await w.buyer.ex.receive(take.value.selfWrap, w.buyer.secret);
    assert.equal(ownRecv.ok && ownRecv.value.own === true && ownRecv.value.rumorId === take.value.rumorId, true, `${tag}: own selfWrap returns own=true`);

    // Seller receives take-request; duplicate replay refused DUPLICATE!
    const sTake = await w.seller.ex.receive(take.value.recipientWrap, w.seller.secret);
    assert.equal(sTake.ok && sTake.value.sessionId === id && sTake.value.state === 'taken' && sTake.value.from === w.buyer.pub, true, `${tag}: seller receives take`);
    assert.equal((await w.seller.ex.receive(take.value.recipientWrap, w.seller.secret)).code, 'DUPLICATE', `${tag}: duplicate take -> DUPLICATE`);

    // select() idempotency & role/state guards!
    assert.equal(w.buyer.ex.select(id).code, 'NOT_SELLER', `${tag}: buyer select -> NOT_SELLER`);
    assert.equal(w.seller.ex.select('unknown').code, 'UNKNOWN_SESSION', `${tag}: unknown select -> UNKNOWN_SESSION`);
    const sel1 = w.seller.ex.select(id);
    const sel2 = w.seller.ex.select(id);
    assert.equal(sel1.ok && sel1.value.selected === true && sel2.ok && sel2.value.selected === true, true, `${tag}: seller select idempotent`);

    // D1-only APIs disabled when peerAcceptance omitted!
    assert.equal((await w.seller.ex.acceptanceStatement(id, makeTermsBytes(), String(BASE_NOW + 600))).code, 'ACCEPTANCE_DISABLED', `${tag}: v1 acceptanceStatement -> ACCEPTANCE_DISABLED`);
    assert.equal((await w.seller.ex.offerWithAcceptance(id, makeTermsBytes(), {}, w.seller.secret)).code, 'ACCEPTANCE_DISABLED', `${tag}: v1 offerWithAcceptance -> ACCEPTANCE_DISABLED`);
    assert.equal((await w.buyer.ex.acceptWithAcceptance(id, makeTermsBytes(), {}, w.buyer.secret)).code, 'ACCEPTANCE_DISABLED', `${tag}: v1 acceptWithAcceptance -> ACCEPTANCE_DISABLED`);
    assert.equal((await w.seller.ex.acceptanceStatus(id, 'display')).code, 'ACCEPTANCE_DISABLED', `${tag}: v1 acceptanceStatus -> ACCEPTANCE_DISABLED`);
    assert.equal(w.seller.ex.checkpoint(id).code, 'ACCEPTANCE_DISABLED', `${tag}: v1 checkpoint -> ACCEPTANCE_DISABLED`);
    assert.equal((await w.seller.ex.restoreCheckpoint({}, w.seller.secret)).code, 'ACCEPTANCE_DISABLED', `${tag}: v1 restoreCheckpoint -> ACCEPTANCE_DISABLED`);

    // Seller offers canonical terms; verify reviewForSession refusal matrix & build size caps (EX-51, EX-52) BEFORE happy offer!
    const bytesBase = makeTermsBytes({ amountBaseUnits: '2000000000000000000', acceptBeforeSeconds: String(BASE_NOW + 2000) });
    assert.equal((await w.buyer.ex.offer(id, bytesBase, w.buyer.secret)).code, 'NOT_SELLER', `${tag}: buyer offer -> NOT_SELLER`);
    assert.equal((await w.seller.ex.offer(id, 'not-bytes', w.seller.secret)).code, 'INVALID_INPUT', `${tag}: non-Uint8Array offer -> INVALID_INPUT`);
    assert.equal((await w.seller.ex.offer(id, new Uint8Array(0), w.seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: empty terms -> LIMIT_EXCEEDED`);
    assert.equal((await w.seller.ex.offer(id, new Uint8Array(MAX_OFFER_TERMS_BYTES + 1), w.seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: oversized terms -> LIMIT_EXCEEDED`);
    const badReview = await w.seller.ex.offer(id, UTF8.encode('{"bad":true}'), w.seller.secret);
    assert.equal(badReview.ok === false && badReview.code === 'REVIEW_FAILED' && typeof badReview.review === 'string', true, `${tag}: invalid terms JSON -> REVIEW_FAILED with review code`);
    assert.equal((await w.seller.ex.offer(id, makeTermsBytes({ orderId: randHex(rng, 32) }), w.seller.secret)).code, 'TERMS_MISMATCH', `${tag}: orderId mismatch -> TERMS_MISMATCH`);
    assert.equal((await w.seller.ex.offer(id, makeTermsBytes({ buyer: randAddress(rng) }), w.seller.secret)).code, 'TERMS_MISMATCH', `${tag}: buyer address mismatch -> TERMS_MISMATCH`);
    assert.equal((await w.seller.ex.offer(id, makeTermsBytes({ fiatCurrency: 'EUR' }), w.seller.secret)).code, 'AD_MISMATCH', `${tag}: fiatCurrency mismatch -> AD_MISMATCH`);
    assert.equal((await w.seller.ex.offer(id, makeTermsBytes({ amountBaseUnits: '999999999999999999' }), w.seller.secret)).code, 'AD_MISMATCH', `${tag}: amount < adMin -> AD_MISMATCH`);
    assert.equal((await w.seller.ex.offer(id, makeTermsBytes({ amountBaseUnits: '2000000000000000001' }), w.seller.secret)).code, 'AD_MISMATCH', `${tag}: amount > adMax -> AD_MISMATCH`);
    assert.equal((await w.seller.ex.offer(id, makeTermsBytes({ assetKind: 'erc20', asset: SCENARIO.sets.erc20.terms.asset, amountBaseUnits: '1000000000000000000' }), w.seller.secret)).code, 'AD_MISMATCH', `${tag}: asset mismatch -> AD_MISMATCH`);
    assert.equal((await w.seller.ex.offer(id, makeTermsBytes({ acceptBeforeSeconds: String(BASE_NOW) }), w.seller.secret)).code, 'EXPIRED', `${tag}: acceptBeforeSeconds <= now -> EXPIRED`);
    assert.equal((await w.seller.ex.offer(id, bytesBase, w.buyer.secret)).code, 'WRONG_SIGNER', `${tag}: wrong secret on offer -> WRONG_SIGNER`);

    // EX-51: v1 build() MAX_ENVELOPE_BYTES guard (termsBytes <= 16_384 with tab escaping expands envelope > 24_576 -> LIMIT_EXCEEDED, not INVALID_INPUT)!
    const tabPadBytes = UTF8.encode(`${new TextDecoder().decode(bytesBase)}${'\t'.repeat(14_000)}`);
    assert.equal(tabPadBytes.byteLength <= MAX_OFFER_TERMS_BYTES, true, `${tag}: EX-51 tab-padded terms fit MAX_OFFER_TERMS_BYTES`);
    assert.equal((await w.seller.ex.offer(id, tabPadBytes, w.seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: EX-51 escaped v1 envelope > MAX_ENVELOPE_BYTES -> LIMIT_EXCEEDED`);

    // EX-52: build() MAX_RUMOR_JSON_BYTES guard (content <= 24_576 with double-escaped quotes expands rumor JSON > 40_960 -> LIMIT_EXCEEDED, not INVALID_INPUT)!
    const quoteTerms = makeTermsBytes({ paymentInstructions: '"'.repeat(4_000), acceptBeforeSeconds: String(BASE_NOW + 2000) });
    const rumorOverflowBytes = UTF8.encode(`${new TextDecoder().decode(quoteTerms)}${'\t'.repeat(2_500)}`);
    assert.equal(rumorOverflowBytes.byteLength <= MAX_OFFER_TERMS_BYTES, true, `${tag}: EX-52 quote+tab terms fit MAX_OFFER_TERMS_BYTES`);
    assert.equal((await w.seller.ex.offer(id, rumorOverflowBytes, w.seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: EX-52 rumor JSON > MAX_RUMOR_JSON_BYTES -> LIMIT_EXCEEDED`);

    // EX-37 (exact MAX_OFFER_TERMS_BYTES = 16_384) & EX-45 (exact amountBaseUnits === adMax) & EX-58 (caller buffer TOCTOU copy)!
    const exactMaxBytes = new Uint8Array(UTF8.encode(`${new TextDecoder().decode(bytesBase)}${' '.repeat(MAX_OFFER_TERMS_BYTES - bytesBase.byteLength)}`));
    assert.equal(exactMaxBytes.byteLength, MAX_OFFER_TERMS_BYTES, `${tag}: EX-37 exact 16384-byte terms constructed`);
    const origCallerByte0 = exactMaxBytes[0];
    const offerPromise = w.seller.ex.offer(id, exactMaxBytes, w.seller.secret);
    // EX-58: mutate caller's buffer synchronously before offer completes; internal copy MUST stay intact!
    exactMaxBytes[0] ^= 0xff;
    const offer = await offerPromise;
    assert.equal(offer.ok && offer.value.state === 'offered' && offer.value.type === 'terms-offer', true, `${tag}: v1 offer at exact MAX_OFFER_TERMS_BYTES & adMax succeeds`);
    exactMaxBytes[0] = origCallerByte0;
    assert.equal(w.seller.ex.select(id).code, 'OUT_OF_ORDER', `${tag}: select after offered -> OUT_OF_ORDER`);
    assert.equal((await w.seller.ex.offer(id, exactMaxBytes, w.seller.secret)).code, 'OUT_OF_ORDER', `${tag}: double offer -> OUT_OF_ORDER`);

    // Defensive copy of terms.bytes in SessionView AND verifies EX-58 caller mutation did not corrupt internal bytes!
    const view1 = w.seller.ex.session(id);
    assert.equal(Object.isFrozen(view1) && !('acceptance' in view1), true, `${tag}: v1 SessionView frozen & lacks acceptance`);
    assert.equal(view1.terms.bytes[0], origCallerByte0, `${tag}: EX-58 offer copied caller buffer before async review`);
    view1.terms.bytes[0] ^= 0xff;
    assert.equal(w.seller.ex.session(id).terms.bytes[0], origCallerByte0, `${tag}: mutating returned SessionView bytes does not mutate internal terms`);

    const bOffer = await w.buyer.ex.receive(offer.value.recipientWrap, w.buyer.secret);
    assert.equal(bOffer.ok && bOffer.value.state === 'offered' && bOffer.value.termsHash === view1.terms.hash, true, `${tag}: buyer receives v1 offer`);

    // Buyer accept guards: non-Uint8Array, wrong role, modified byte, EX-01 prefix-plus-trailing-byte, EX-59 pre-build EXPIRED (before WRONG_SIGNER)!
    assert.equal((await w.seller.ex.accept(id, exactMaxBytes, w.seller.secret)).code, 'NOT_COUNTERPARTY', `${tag}: seller accept -> NOT_COUNTERPARTY`);
    assert.equal((await w.buyer.ex.accept(id, 'bad', w.buyer.secret)).code, 'INVALID_INPUT', `${tag}: non-Uint8Array accept -> INVALID_INPUT`);
    const mutatedBytes = new Uint8Array(exactMaxBytes);
    mutatedBytes[0] ^= 1;
    assert.equal((await w.buyer.ex.accept(id, mutatedBytes, w.buyer.secret)).code, 'TERMS_MISMATCH', `${tag}: modified bytes on accept -> TERMS_MISMATCH`);
    const longerBytes = new Uint8Array(exactMaxBytes.byteLength + 1);
    longerBytes.set(exactMaxBytes);
    longerBytes[exactMaxBytes.byteLength] = 0x20;
    assert.equal((await w.buyer.ex.accept(id, longerBytes, w.buyer.secret)).code, 'TERMS_MISMATCH', `${tag}: EX-01 longer matching-prefix bytes -> TERMS_MISMATCH`);
    // EX-59: acceptBeforeSeconds <= now < adExpires MUST return EXPIRED BEFORE build() checks secret (WRONG_SIGNER)!
    w.clock.now = BASE_NOW + 2000;
    assert.equal((await w.buyer.ex.accept(id, exactMaxBytes, w.seller.secret)).code, 'EXPIRED', `${tag}: EX-59 accept at acceptBeforeSeconds returns EXPIRED before build() WRONG_SIGNER`);
    w.clock.now = BASE_NOW + 3600;
    assert.equal((await w.buyer.ex.accept(id, exactMaxBytes, w.buyer.secret)).code, 'AD_EXPIRED', `${tag}: accept past adExpires -> AD_EXPIRED`);
    w.clock.now = BASE_NOW;

    // Buyer signs accept at BASE_NOW (envelope expires at BASE_NOW+900); test D1-89 (incoming receive(terms-accept) past acceptBeforeSeconds while ad & envelope still valid)!
    const acceptAtT0 = await w.buyer.ex.accept(id, exactMaxBytes, w.buyer.secret);
    assert.equal(acceptAtT0.ok && acceptAtT0.value.state === 'accepted', true, `${tag}: v1 buyer accept succeeds`);
    w.clock.now = BASE_NOW + 2000;
    const d189AcceptEnv = {
      v: 1, type: 'terms-accept', ad: w.address, orderId: w.orderId, sender: w.buyer.pub, recipient: w.seller.pub,
      nonce: take.value.rumorId, expiresAtSeconds: String(BASE_NOW + 2200), termsHash: view1.terms.hash, body: { revision: '1' },
    };
    const d189Wrap = await craftWrap(w.buyer, w.seller.pub, encodeEnvelope(d189AcceptEnv), envelopeTags(d189AcceptEnv), BASE_NOW + 2000);
    assert.equal((await w.seller.ex.receive(d189Wrap, w.seller.secret)).code, 'EXPIRED', `${tag}: D1-89 incoming terms-accept past acceptBeforeSeconds (before adExpires & envelope expires) -> EXPIRED`);
    assert.equal(w.seller.ex.session(id).state, 'offered', `${tag}: D1-89 seller state stays offered`);
    w.clock.now = BASE_NOW;

    const sAccept = await w.seller.ex.receive(acceptAtT0.value.recipientWrap, w.seller.secret);
    assert.equal(sAccept.ok && sAccept.value.state === 'accepted', true, `${tag}: seller receives v1 accept`);
    // Cannot cancel or reject once accepted!
    assert.equal((await w.buyer.ex.cancel(id, 'declined', w.buyer.secret)).code, 'OUT_OF_ORDER', `${tag}: cancel after accepted -> OUT_OF_ORDER`);
    assert.equal((await w.buyer.ex.reject(id, 'declined', w.buyer.secret)).code, 'OUT_OF_ORDER', `${tag}: reject after accepted -> OUT_OF_ORDER`);
  } finally {
    w.close();
  }

  // 2b. EX-27 (seller side after replay expiry), EX-09 (clock=0), EX-48 (build clamps expires to adExpires), EX-54 (take ad.maker!==author), EX-56 (pendingTakes cap across distinct ads), EX-72/EX-73/EX-74/D1-88!
  const wEdge = await createWorld(rng, { d1: false, now: BASE_NOW, adTtl: 100, sellerOpts: { messageTtlSeconds: 900 }, buyerOpts: { messageTtlSeconds: 900 } });
  try {
    // EX-09: clock.now === 0 accepted (returns UNKNOWN_SESSION / AD_UNAVAILABLE, NOT INVALID_INPUT from clock()!)
    wEdge.clock.now = 0;
    assert.equal(wEdge.seller.ex.select('missing').code, 'UNKNOWN_SESSION', `${tag}: EX-09 select at clock.now === 0 passes clock() guard`);
    assert.equal((await wEdge.buyer.ex.take('missing-key', SET.terms.buyer, wEdge.buyer.secret)).code, 'AD_UNAVAILABLE', `${tag}: EX-09 take at clock.now === 0 passes clock() guard`);
    wEdge.clock.now = BASE_NOW;

    // EX-48: build() clamps outgoing expiresAtSeconds to s.adExpires (BASE_NOW+100 < BASE_NOW+900)!
    const tClamped = await wEdge.buyer.ex.take(wEdge.key, SET.terms.buyer, wEdge.buyer.secret);
    assert.equal(tClamped.ok, true, `${tag}: EX-48 take with adTtl < messageTtl succeeds`);
    const openedClamped = await unwrapGiftWrap(tClamped.value.recipientWrap, wEdge.seller.secret, PROVIDER, { now: BASE_NOW });
    const parsedClampedEnv = parseEnvelope(openedClamped.rumor.content);
    assert.equal(parsedClampedEnv !== null && Number(parsedClampedEnv.expiresAtSeconds) === BASE_NOW + 100, true, `${tag}: EX-48 build clamps expiresAtSeconds to adExpires (BASE_NOW+100)`);

    // EX-73: receive(take-request) with expires > adExpires (BASE_NOW+150 > BASE_NOW+100, still <= BASE_NOW+1020) -> MALFORMED!
    const badTakeExpEnv = {
      v: 1, type: 'take-request', ad: wEdge.address, orderId: wEdge.orderId, sender: wEdge.buyer.pub, recipient: wEdge.seller.pub,
      nonce: randHex(rng, 32), expiresAtSeconds: String(BASE_NOW + 150), termsHash: null, body: { buyerAddress: SET.terms.buyer, buyerMessagingKey: wEdge.buyer.pub },
    };
    const badTakeExpWrap = await craftWrap(wEdge.buyer, wEdge.seller.pub, encodeEnvelope(badTakeExpEnv), envelopeTags(badTakeExpEnv), BASE_NOW);
    assert.equal((await wEdge.seller.ex.receive(badTakeExpWrap, wEdge.seller.secret)).code, 'MALFORMED', `${tag}: EX-73 take-request expires > adExpires -> MALFORMED`);

    // Admit valid tClamped, select it, and test EX-74 (follow-up cancel with expires > session.adExpires -> MALFORMED)!
    assert.equal((await wEdge.seller.ex.receive(tClamped.value.recipientWrap, wEdge.seller.secret)).ok, true, `${tag}: seller admits tClamped`);
    assert.equal(wEdge.seller.ex.select(tClamped.value.sessionId).ok, true, `${tag}: seller selects tClamped`);
    const badCancelExpEnv = {
      v: 1, type: 'cancel', ad: wEdge.address, orderId: wEdge.orderId, sender: wEdge.buyer.pub, recipient: wEdge.seller.pub,
      nonce: tClamped.value.rumorId, expiresAtSeconds: String(BASE_NOW + 150), termsHash: null, body: { reason: 'declined' },
    };
    const badCancelExpWrap = await craftWrap(wEdge.buyer, wEdge.seller.pub, encodeEnvelope(badCancelExpEnv), envelopeTags(badCancelExpEnv), BASE_NOW);
    assert.equal((await wEdge.seller.ex.receive(badCancelExpWrap, wEdge.seller.secret)).code, 'MALFORMED', `${tag}: EX-74 follow-up cancel expires > session.adExpires -> MALFORMED`);
  } finally {
    wEdge.close();
  }

  // EX-27 (seller side unshadowed): selected session whose replay IDs ALREADY EXPIRED (holdsReplay===false, untrusted===false) still refuses new take-request with OUT_OF_ORDER!
  const wCanOpen = await createWorld(rng, { d1: false, adTtl: 3600, sellerOpts: { messageTtlSeconds: 60 }, buyerOpts: { messageTtlSeconds: 60 } });
  try {
    const t0 = await wCanOpen.buyer.ex.take(wCanOpen.key, SET.terms.buyer, wCanOpen.buyer.secret);
    assert.equal((await wCanOpen.seller.ex.receive(t0.value.recipientWrap, wCanOpen.seller.secret)).ok, true, `${tag}: seller admits t0`);
    assert.equal(wCanOpen.seller.ex.select(t0.value.sessionId).ok, true, `${tag}: seller selects t0 (untrusted=false)`);
    wCanOpen.clock.now = BASE_NOW + 65; // replay ID expired (holdsReplay=false), ad still valid!
    assert.equal(wCanOpen.seller.ex.replayIdCount, 0, `${tag}: EX-27 replayIdCount=0 before second take`);
    const freshTakeEnv = {
      v: 1, type: 'take-request', ad: wCanOpen.address, orderId: wCanOpen.orderId, sender: wCanOpen.buyer.pub, recipient: wCanOpen.seller.pub,
      nonce: randHex(rng, 32), expiresAtSeconds: String(wCanOpen.clock.now + 60), termsHash: null, body: { buyerAddress: SET.terms.buyer, buyerMessagingKey: wCanOpen.buyer.pub },
    };
    const freshTakeWrap = await craftWrap(wCanOpen.buyer, wCanOpen.seller.pub, encodeEnvelope(freshTakeEnv), envelopeTags(freshTakeEnv), wCanOpen.clock.now);
    assert.equal((await wCanOpen.seller.ex.receive(freshTakeWrap, wCanOpen.seller.secret)).code, 'OUT_OF_ORDER', `${tag}: EX-27 live selected session without replay IDs blocks re-take -> OUT_OF_ORDER`);
  } finally {
    wCanOpen.close();
  }

  // EX-54 (take ad.maker!==author), EX-56 (pendingTakes.size >= maxSessions across distinct ads), EX-72 (receive take AD_EXPIRED), D1-88 (receive take author!==self || ad.maker!==self)!
  const mockSeller = await makeParty(rng);
  const mockBuyer = await makeParty(rng);
  const mockThird = await makeParty(rng);
  const mockOrder1 = randHex(rng, 32);
  const mockOrder2 = randHex(rng, 32);
  const mockAdBase = {
    orderId: mockOrder1, networkId: 'eip155:31337', assetId: 'native', amountMin: '100', amountMax: '200',
    currency: 'USD', expiresAtSeconds: String(BASE_NOW + 1800), maker: mockSeller.pub,
  };
  let mockAdResult = { ok: true, ad: { author: mockSeller.pub, ad: { ...mockAdBase, maker: mockThird.pub } } };
  const mockAds = {
    revalidate(k) {
      if (k === 'ad1') return { ok: true, ad: { author: mockSeller.pub, ad: { ...mockAdBase, orderId: mockOrder1 } } };
      if (k === 'ad2') return { ok: true, ad: { author: mockSeller.pub, ad: { ...mockAdBase, orderId: mockOrder2 } } };
      return mockAdResult;
    },
  };
  const mockBuyerEx = createTermsExchange({
    provider: PROVIDER, selfPublicKey: mockBuyer.pub, ads: mockAds, registry: REGISTRY, hashTerms, now: () => BASE_NOW, maxSessions: 1,
  });
  const mockSellerEx = createTermsExchange({
    provider: PROVIDER, selfPublicKey: mockSeller.pub, ads: mockAds, registry: REGISTRY, hashTerms, now: () => BASE_NOW,
  });
  try {
    // EX-54: ad.maker !== author on take() -> NOT_SELLER!
    assert.equal((await mockBuyerEx.take('bad-maker', SET.terms.buyer, mockBuyer.secret)).code, 'NOT_SELLER', `${tag}: EX-54 take() ad.maker !== author -> NOT_SELLER`);
    // EX-56: 2 distinct adverts raced concurrently with maxSessions=1 -> 2nd immediately hits pendingTakes.size >= maxSessions -> LIMIT_EXCEEDED BEFORE build() WRONG_SIGNER!
    const pTake1 = mockBuyerEx.take('ad1', SET.terms.buyer, mockBuyer.secret);
    const pTake2 = mockBuyerEx.take('ad2', SET.terms.buyer, mockSeller.secret);
    const [mR1, mR2] = await Promise.all([pTake1, pTake2]);
    assert.equal(mR1.ok === true && mR2.ok === false && mR2.code === 'LIMIT_EXCEEDED', true, `${tag}: EX-56 concurrent takes on distinct ads exceed maxSessions before build() -> LIMIT_EXCEEDED`);

    // EX-72: receive(take-request) when ads.revalidate returns reason='expired' -> AD_EXPIRED!
    mockAdResult = { ok: false, reason: 'expired' };
    assert.equal((await mockSellerEx.receive(mR1.value.recipientWrap, mockSeller.secret)).code, 'AD_EXPIRED', `${tag}: EX-72 receive(take-request) expired ad -> AD_EXPIRED`);
    // D1-88: receive(take-request) when author !== self OR ad.maker !== self -> NOT_SELLER!
    mockAdResult = { ok: true, ad: { author: mockSeller.pub, ad: { ...mockAdBase, maker: mockThird.pub } } };
    assert.equal((await mockSellerEx.receive(mR1.value.recipientWrap, mockSeller.secret)).code, 'NOT_SELLER', `${tag}: D1-88 receive(take-request) ad.maker !== self -> NOT_SELLER`);
    mockAdResult = { ok: true, ad: { author: mockThird.pub, ad: { ...mockAdBase, maker: mockSeller.pub } } };
    assert.equal((await mockSellerEx.receive(mR1.value.recipientWrap, mockSeller.secret)).code, 'NOT_SELLER', `${tag}: D1-88 receive(take-request) author !== self -> NOT_SELLER`);
  } finally {
    mockBuyerEx.close();
    mockSellerEx.close();
  }

  // 3. Registry network id ('local-evm') ad match vs wrong adNetwork refusal, hashTerms fault, reject/cancel & re-take (NEW-02 maxSessions=1 slot reuse)!
  const wNet = await createWorld(rng, { d1: false, adNetwork: 'local-evm', sellerOpts: { maxSessions: 1, maxSessionsPerAd: 1 }, buyerOpts: { maxSessions: 1, maxSessionsPerAd: 1 } });
  try {
    const t = await wNet.buyer.ex.take(wNet.key, SET.terms.buyer, wNet.buyer.secret);
    assert.equal(t.ok, true, `${tag}: take on registry-id adNetwork succeeds`);
    await wNet.seller.ex.receive(t.value.recipientWrap, wNet.seller.secret);
    const off = await wNet.seller.ex.offer(t.value.sessionId, makeTermsBytes(), wNet.seller.secret);
    assert.equal(off.ok, true, `${tag}: offer matches registry network id local-evm`);
    await wNet.buyer.ex.receive(off.value.recipientWrap, wNet.buyer.secret);
    // Reject guards + happy reject + re-take!
    assert.equal((await wNet.buyer.ex.reject(t.value.sessionId, 'bogus', wNet.buyer.secret)).code, 'INVALID_INPUT', `${tag}: bad reject reason -> INVALID_INPUT`);
    assert.equal((await wNet.seller.ex.reject(t.value.sessionId, 'declined', wNet.seller.secret)).code, 'NOT_COUNTERPARTY', `${tag}: seller reject -> NOT_COUNTERPARTY`);
    const rej = await wNet.buyer.ex.reject(t.value.sessionId, 'declined', wNet.buyer.secret);
    assert.equal(rej.ok && rej.value.state === 'rejected', true, `${tag}: buyer reject succeeds`);
    const sRej = await wNet.seller.ex.receive(rej.value.recipientWrap, wNet.seller.secret);
    assert.equal(sRej.ok && sRej.value.state === 'rejected', true, `${tag}: seller receives reject`);
    // NEW-02: after rejected (offered session was NOT untrusted intake!), re-take at maxSessions=1 reuses & deletes previous session while replay IDs remain live!
    const t2 = await wNet.buyer.ex.take(wNet.key, SET.terms.buyer, wNet.buyer.secret);
    assert.equal(t2.ok && t2.value.sessionId !== t.value.sessionId && wNet.buyer.ex.sessionCount === 1 && wNet.buyer.ex.session(t.value.sessionId) === null, true, `${tag}: NEW-02 buyer re-take at maxSessions=1 replaces previous rejected session`);
    const sT2 = await wNet.seller.ex.receive(t2.value.recipientWrap, wNet.seller.secret);
    assert.equal(sT2.ok && sT2.value.sessionId === t2.value.sessionId && wNet.seller.ex.sessionCount === 1 && wNet.seller.ex.session(t.value.sessionId) === null, true, `${tag}: NEW-02 seller accepts re-take at maxSessions=1 and replaces previous session`);
    // Seller cancels t2 in 'taken'!
    assert.equal((await wNet.seller.ex.cancel(t2.value.sessionId, 'bogus', wNet.seller.secret)).code, 'INVALID_INPUT', `${tag}: bad cancel reason -> INVALID_INPUT`);
    assert.equal((await wNet.seller.ex.cancel('missing', 'withdrawn', wNet.seller.secret)).code, 'UNKNOWN_SESSION', `${tag}: unknown cancel -> UNKNOWN_SESSION`);
    const can = await wNet.seller.ex.cancel(t2.value.sessionId, 'withdrawn', wNet.seller.secret);
    assert.equal(can.ok && can.value.state === 'cancelled', true, `${tag}: seller cancel in taken succeeds`);
    const bCan = await wNet.buyer.ex.receive(can.value.recipientWrap, wNet.buyer.secret);
    assert.equal(bCan.ok && bCan.value.state === 'cancelled', true, `${tag}: buyer receives cancel`);
  } finally {
    wNet.close();
  }

  // Wrong adNetwork & bad hashTerms (throw + non-hex64)!
  const wBadNet = await createWorld(rng, { d1: false, adNetwork: 'eip155:999' });
  try {
    const t = await wBadNet.buyer.ex.take(wBadNet.key, SET.terms.buyer, wBadNet.buyer.secret);
    await wBadNet.seller.ex.receive(t.value.recipientWrap, wBadNet.seller.secret);
    assert.equal((await wBadNet.seller.ex.offer(t.value.sessionId, makeTermsBytes(), wBadNet.seller.secret)).code, 'AD_MISMATCH', `${tag}: wrong adNetwork -> AD_MISMATCH`);
  } finally {
    wBadNet.close();
  }
  let badHashMode = 'throw';
  const wBadHash = await createWorld(rng, {
    d1: false,
    sellerOpts: { hashTerms: () => (badHashMode === 'throw' ? (() => { throw new Error('h'); })() : 'not-hex64') },
  });
  try {
    const t = await wBadHash.buyer.ex.take(wBadHash.key, SET.terms.buyer, wBadHash.buyer.secret);
    await wBadHash.seller.ex.receive(t.value.recipientWrap, wBadHash.seller.secret);
    badHashMode = 'throw';
    assert.equal((await wBadHash.seller.ex.offer(t.value.sessionId, makeTermsBytes(), wBadHash.seller.secret)).code, 'INVALID_INPUT', `${tag}: throwing hashTerms -> INVALID_INPUT`);
    badHashMode = 'bad';
    assert.equal((await wBadHash.seller.ex.offer(t.value.sessionId, makeTermsBytes(), wBadHash.seller.secret)).code, 'INVALID_INPUT', `${tag}: non-hex64 hashTerms -> INVALID_INPUT`);
  } finally {
    wBadHash.close();
  }

  // 4. Exhaustive receive() & take() refusal matrix: WRAP_INVALID, WRONG_SIGNER, MALFORMED, NOT_ADDRESSED, EXPIRED (EX-66/EX-67 unshadowed), NOT_SELLER, NOT_COUNTERPARTY (EX-75), HASH_MISMATCH, REVISION_MISMATCH, EX-10 float clock, close()!
  const wRef = await createWorld(rng, { d1: false, adTtl: 3600, sellerOpts: { messageTtlSeconds: 60 }, buyerOpts: { maxSessions: 1 } });
  try {
    // take() input & ad guards!
    assert.equal((await wRef.buyer.ex.take(123, SET.terms.buyer, wRef.buyer.secret)).code, 'INVALID_INPUT', `${tag}: non-string adKey -> INVALID_INPUT`);
    assert.equal((await wRef.buyer.ex.take(wRef.key, '0x123', wRef.buyer.secret)).code, 'INVALID_INPUT', `${tag}: bad buyerAddress -> INVALID_INPUT`);
    assert.equal((await wRef.buyer.ex.take('missing-key', SET.terms.buyer, wRef.buyer.secret)).code, 'AD_UNAVAILABLE', `${tag}: unknown adKey -> AD_UNAVAILABLE`);
    assert.equal((await wRef.seller.ex.take(wRef.key, SET.terms.buyer, wRef.seller.secret)).code, 'NOT_SELLER', `${tag}: seller taking own ad -> NOT_SELLER`);
    assert.equal((await wRef.buyer.ex.take(wRef.key, SET.terms.buyer, wRef.seller.secret)).code, 'WRONG_SIGNER', `${tag}: wrong secret on take -> WRONG_SIGNER`);

    // Invalid clock on take & receive (negative, float EX-10, unsafe integer EX-10)!
    for (const badNow of [-1, BASE_NOW + 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      wRef.clock.now = badNow;
      assert.equal((await wRef.buyer.ex.take(wRef.key, SET.terms.buyer, wRef.buyer.secret)).code, 'INVALID_INPUT', `${tag}: invalid clock ${badNow} on take -> INVALID_INPUT`);
      assert.equal((await wRef.seller.ex.receive({}, wRef.seller.secret)).code, 'INVALID_INPUT', `${tag}: invalid clock ${badNow} on receive -> INVALID_INPUT`);
    }
    wRef.clock.now = BASE_NOW + 3600;
    assert.equal((await wRef.buyer.ex.take(wRef.key, SET.terms.buyer, wRef.buyer.secret)).code, 'AD_EXPIRED', `${tag}: expired ad on take -> AD_EXPIRED`);
    wRef.clock.now = BASE_NOW;
    wRef.buyer.book.ingest(wRef.ad);

    // Concurrent pendingTakes race: second take for SAME pair wins generation, first returns OUT_OF_ORDER!
    const tRaceA = wRef.buyer.ex.take(wRef.key, SET.terms.buyer, wRef.buyer.secret);
    const tRaceB = wRef.buyer.ex.take(wRef.key, SET.terms.buyer, wRef.buyer.secret);
    const [rA, rB] = await Promise.all([tRaceA, tRaceB]);
    assert.equal(rA.ok === false && rA.code === 'OUT_OF_ORDER' && rB.ok === true, true, `${tag}: concurrent take same pair -> older OUT_OF_ORDER, newer succeeds`);
    const id = rB.value.sessionId;
    const reqId = rB.value.rumorId;
    assert.equal((await wRef.seller.ex.receive(rB.value.recipientWrap, wRef.seller.secret)).ok, true, `${tag}: seller receives winning take`);

    // receive() forged wrap matrix!
    assert.equal((await wRef.seller.ex.receive({ bogus: true }, wRef.seller.secret)).code, 'WRAP_INVALID', `${tag}: bogus wrap -> WRAP_INVALID`);
    assert.equal((await wRef.seller.ex.receive(rB.value.recipientWrap, wRef.buyer.secret)).code, 'WRONG_SIGNER', `${tag}: wrong secret on receive -> WRONG_SIGNER`);

    const validEnvBase = {
      v: 1, type: 'cancel', ad: wRef.address, orderId: wRef.orderId, sender: wRef.buyer.pub, recipient: wRef.seller.pub,
      nonce: reqId, expiresAtSeconds: String(BASE_NOW + 300), termsHash: null, body: { reason: 'declined' },
    };
    const wrapFor = async (from, toPub, env, tagsOverride = null, createdAt = BASE_NOW, kind = 14) => {
      const content = typeof env === 'string' ? env : encodeEnvelope(env);
      const tags = tagsOverride ?? envelopeTags(env);
      return craftWrap(from, toPub, content, tags, createdAt, kind);
    };

    // Wrong rumor kind (kind 1 instead of 14)!
    assert.equal((await wRef.seller.ex.receive(await wrapFor(wRef.buyer, wRef.seller.pub, validEnvBase, null, BASE_NOW, 1), wRef.seller.secret)).code, 'WRAP_INVALID', `${tag}: non-kind-14 rumor rejected by RUMOR_LIMITS`);
    // Invalid envelope JSON!
    assert.equal((await wRef.seller.ex.receive(await wrapFor(wRef.buyer, wRef.seller.pub, 'not-json', [['p', wRef.seller.pub]]), wRef.seller.secret)).code, 'MALFORMED', `${tag}: unparseable envelope -> MALFORMED`);
    // env.sender !== rumor.pubkey!
    assert.equal((await wRef.seller.ex.receive(await wrapFor(wRef.third, wRef.seller.pub, validEnvBase), wRef.seller.secret)).code, 'MALFORMED', `${tag}: env.sender != rumor.pubkey -> MALFORMED`);
    // env.recipient !== self!
    assert.equal((await wRef.seller.ex.receive(await wrapFor(wRef.buyer, wRef.seller.pub, { ...validEnvBase, recipient: wRef.third.pub }), wRef.seller.secret)).code, 'NOT_ADDRESSED', `${tag}: env.recipient != self -> NOT_ADDRESSED`);
    // Tampered tags!
    assert.equal((await wRef.seller.ex.receive(await wrapFor(wRef.buyer, wRef.seller.pub, validEnvBase, [['p', wRef.seller.pub]]), wRef.seller.secret)).code, 'MALFORMED', `${tag}: wrong tag length -> MALFORMED`);
    assert.equal((await wRef.seller.ex.receive(await wrapFor(wRef.buyer, wRef.seller.pub, validEnvBase, [['p', wRef.seller.pub], ['a', wRef.address], ['t', LEGACY_EXCHANGE_TOPIC]]), wRef.seller.secret)).code, 'MALFORMED', `${tag}: legacy topic tag on live receive -> MALFORMED`);
    // Future created_at > now + skew!
    assert.equal((await wRef.seller.ex.receive(await wrapFor(wRef.buyer, wRef.seller.pub, validEnvBase, null, BASE_NOW + MAX_FUTURE_SKEW_SECONDS + 5), wRef.seller.secret)).code, 'MALFORMED', `${tag}: rumor created_at > now+skew -> MALFORMED`);
    // EX-66 unshadowed: expires === now on an UNKNOWN session MUST return EXPIRED (L1044) before UNKNOWN_SESSION!
    assert.equal((await wRef.seller.ex.receive(await wrapFor(wRef.buyer, wRef.seller.pub, { ...validEnvBase, nonce: randHex(rng, 32), expiresAtSeconds: String(BASE_NOW) }), wRef.seller.secret)).code, 'EXPIRED', `${tag}: EX-66 expires === now on unknown session -> EXPIRED`);
    // EX-67 unshadowed: buyer-side (iAmSeller===false) expires > now + MAX_MESSAGE_LIFETIME_SECONDS -> MALFORMED!
    const buyerTooLongEnv = {
      ...validEnvBase, sender: wRef.seller.pub, recipient: wRef.buyer.pub, expiresAtSeconds: String(BASE_NOW + MAX_MESSAGE_LIFETIME_SECONDS + 1),
    };
    assert.equal((await wRef.buyer.ex.receive(await wrapFor(wRef.seller, wRef.buyer.pub, buyerTooLongEnv), wRef.buyer.secret)).code, 'MALFORMED', `${tag}: EX-67 buyer-side expires > now+MAX_MESSAGE_LIFETIME -> MALFORMED`);
    // Seller side: buyer message exceeds max(ttl, defaultMessageTtlSeconds) + skew (900 + 120 = 1020)!
    assert.equal((await wRef.seller.ex.receive(await wrapFor(wRef.buyer, wRef.seller.pub, { ...validEnvBase, expiresAtSeconds: String(BASE_NOW + EXCHANGE_LIMITS.defaultMessageTtlSeconds + MAX_FUTURE_SKEW_SECONDS + 1) }), wRef.seller.secret)).code, 'MALFORMED', `${tag}: seller-side buyer message exceeds default TTL + skew -> MALFORMED`);
    // Buyer receives non-seller message -> NOT_SELLER!
    assert.equal((await wRef.buyer.ex.receive(await wrapFor(wRef.third, wRef.buyer.pub, { ...validEnvBase, sender: wRef.third.pub, recipient: wRef.buyer.pub }), wRef.buyer.secret)).code, 'NOT_SELLER', `${tag}: third party messaging buyer -> NOT_SELLER`);
    // Non-seller sending terms-offer -> NOT_SELLER!
    const fakeOfferEnv = {
      v: 1, type: 'terms-offer', ad: wRef.address, orderId: wRef.orderId, sender: wRef.buyer.pub, recipient: wRef.seller.pub,
      nonce: reqId, expiresAtSeconds: String(BASE_NOW + 300), termsHash: randHex(rng, 32), body: { terms: '{}' },
    };
    assert.equal((await wRef.seller.ex.receive(await wrapFor(wRef.buyer, wRef.seller.pub, fakeOfferEnv), wRef.seller.secret)).code, 'NOT_SELLER', `${tag}: non-seller sending terms-offer -> NOT_SELLER`);
    // Unknown session -> UNKNOWN_SESSION!
    assert.equal((await wRef.seller.ex.receive(await wrapFor(wRef.buyer, wRef.seller.pub, { ...validEnvBase, nonce: randHex(rng, 32) }), wRef.seller.secret)).code, 'UNKNOWN_SESSION', `${tag}: unknown nonce -> UNKNOWN_SESSION`);
    // Seller sends take-request to buyer -> NOT_SELLER!
    const badTakeToBuyer = {
      v: 1, type: 'take-request', ad: wRef.address, orderId: wRef.orderId, sender: wRef.seller.pub, recipient: wRef.buyer.pub,
      nonce: randHex(rng, 32), expiresAtSeconds: String(BASE_NOW + 300), termsHash: null, body: { buyerAddress: SET.terms.buyer, buyerMessagingKey: wRef.seller.pub },
    };
    assert.equal((await wRef.buyer.ex.receive(await wrapFor(wRef.seller, wRef.buyer.pub, badTakeToBuyer), wRef.buyer.secret)).code, 'NOT_SELLER', `${tag}: buyer receiving take-request -> NOT_SELLER`);
    // Cancel in 'taken' carrying non-null termsHash -> HASH_MISMATCH!
    assert.equal((await wRef.seller.ex.receive(await wrapFor(wRef.buyer, wRef.seller.pub, { ...validEnvBase, termsHash: randHex(rng, 32) }), wRef.seller.secret)).code, 'HASH_MISMATCH', `${tag}: pre-offer cancel with non-null termsHash -> HASH_MISMATCH`);
    // Offer with wrong termsHash -> HASH_MISMATCH!
    const termsText = new TextDecoder().decode(makeTermsBytes());
    const badHashOffer = {
      v: 1, type: 'terms-offer', ad: wRef.address, orderId: wRef.orderId, sender: wRef.seller.pub, recipient: wRef.buyer.pub,
      nonce: reqId, expiresAtSeconds: String(BASE_NOW + 300), termsHash: randHex(rng, 32), body: { terms: termsText },
    };
    assert.equal((await wRef.buyer.ex.receive(await wrapFor(wRef.seller, wRef.buyer.pub, badHashOffer), wRef.buyer.secret)).code, 'HASH_MISMATCH', `${tag}: offer with wrong termsHash -> HASH_MISMATCH`);

    // Now do real offer so we can test REVISION_MISMATCH, HASH_MISMATCH, and EX-75 (seller forged terms-reject -> NOT_COUNTERPARTY)!
    const realOffer = await wRef.seller.ex.offer(id, makeTermsBytes(), wRef.seller.secret);
    assert.equal(realOffer.ok, true, `${tag}: real offer on wRef`);
    const gotOff = await wRef.buyer.ex.receive(realOffer.value.recipientWrap, wRef.buyer.secret);
    assert.equal(gotOff.ok, true, `${tag}: buyer gets real offer`);
    const badRevAcc = {
      v: 1, type: 'terms-accept', ad: wRef.address, orderId: wRef.orderId, sender: wRef.buyer.pub, recipient: wRef.seller.pub,
      nonce: reqId, expiresAtSeconds: String(BASE_NOW + 300), termsHash: gotOff.value.termsHash, body: { revision: '99' },
    };
    assert.equal((await wRef.seller.ex.receive(await wrapFor(wRef.buyer, wRef.seller.pub, badRevAcc), wRef.seller.secret)).code, 'REVISION_MISMATCH', `${tag}: accept with wrong revision -> REVISION_MISMATCH`);
    assert.equal((await wRef.seller.ex.receive(await wrapFor(wRef.buyer, wRef.seller.pub, { ...badRevAcc, termsHash: randHex(rng, 32), body: { revision: '1' } }), wRef.seller.secret)).code, 'HASH_MISMATCH', `${tag}: accept with wrong termsHash -> HASH_MISMATCH`);
    // Seller sending terms-accept or terms-reject (EX-75) to buyer -> NOT_COUNTERPARTY!
    assert.equal((await wRef.buyer.ex.receive(await wrapFor(wRef.seller, wRef.buyer.pub, { ...badRevAcc, sender: wRef.seller.pub, recipient: wRef.buyer.pub, body: { revision: '1' } }), wRef.buyer.secret)).code, 'NOT_COUNTERPARTY', `${tag}: seller sending terms-accept -> NOT_COUNTERPARTY`);
    const forgedSellerReject = {
      v: 1, type: 'terms-reject', ad: wRef.address, orderId: wRef.orderId, sender: wRef.seller.pub, recipient: wRef.buyer.pub,
      nonce: reqId, expiresAtSeconds: String(BASE_NOW + 300), termsHash: gotOff.value.termsHash, body: { reason: 'declined' },
    };
    assert.equal((await wRef.buyer.ex.receive(await wrapFor(wRef.seller, wRef.buyer.pub, forgedSellerReject), wRef.buyer.secret)).code, 'NOT_COUNTERPARTY', `${tag}: EX-75 seller forged terms-reject -> NOT_COUNTERPARTY`);

    // close() clears everything and refuses every subsequent operation!
    wRef.seller.ex.close();
    assert.equal(wRef.seller.ex.sessionCount, 0, `${tag}: close clears sessions`);
    assert.equal(wRef.seller.ex.replayIdCount, 0, `${tag}: close clears replay IDs`);
    assert.equal(wRef.seller.ex.session(id), null, `${tag}: session(id) null after close`);
    assert.equal(wRef.seller.ex.select(id).code, 'CLOSED', `${tag}: select after close -> CLOSED`);
    assert.equal((await wRef.seller.ex.take(wRef.key, SET.terms.buyer, wRef.seller.secret)).code, 'CLOSED', `${tag}: take after close -> CLOSED`);
    assert.equal((await wRef.seller.ex.offer(id, makeTermsBytes(), wRef.seller.secret)).code, 'CLOSED', `${tag}: offer after close -> CLOSED`);
    assert.equal((await wRef.seller.ex.cancel(id, 'withdrawn', wRef.seller.secret)).code, 'CLOSED', `${tag}: cancel after close -> CLOSED`);
    assert.equal((await wRef.seller.ex.receive(rB.value.recipientWrap, wRef.seller.secret)).code, 'CLOSED', `${tag}: receive after close -> CLOSED`);
  } finally {
    wRef.close();
  }
});

// ============================================================================
// TEST 3: Sybil Intake Isolation, Replay Bounds & Eviction Policy (REDTEAM-P2-EX2/EX3)
// ============================================================================
test('PBT: createTermsExchange Sybil intake isolation, oldest-first eviction, tombstone hold & replay bounds', async () => {
  const seed = 0x51a7e003;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=exchange-sybil-bounds`;

  const clock = { now: BASE_NOW };
  const seller = await makeParty(rng);
  const otherSeller = await makeParty(rng);
  const buyers = [];
  for (let i = 0; i < 6; i++) buyers.push(await makeParty(rng));

  const sellerBook = createOrderBook({ nowSeconds: () => clock.now, verifier: seller.crypto });
  const orderA = randHex(rng, 32);
  const orderB = randHex(rng, 32);
  const orderOther = randHex(rng, 32);

  const mkAd = (who, orderId, ttlSec = 3600) => createAdEvent(
    who.crypto,
    {
      app: 'p2p-offramp', v: 1, orderId, revision: 1, networkId: 'eip155:31337', assetId: 'native',
      amountMin: '1000000000000000000', amountMax: '2000000000000000000', currency: 'USD', railClass: 'bank-transfer',
      expiresAtSeconds: String(clock.now + ttlSec), maker: who.pub,
    },
    clock.now,
  );

  const adA = await mkAd(seller, orderA);
  const adB = await mkAd(seller, orderB);
  const adOther = await mkAd(otherSeller, orderOther);
  sellerBook.ingest(adA);
  sellerBook.ingest(adB);
  sellerBook.ingest(adOther);

  // Small exact caps: maxSessions=4, maxSessionsPerAd=3, maxIntakeSessions=2, maxIntakeSessionsPerAd=2, maxSeenMessages=6, maxSeenMessagesPerSession=3, messageTtlSeconds=60!
  const sellerEx = createTermsExchange({
    provider: PROVIDER, selfPublicKey: seller.pub, ads: sellerBook, registry: REGISTRY, hashTerms, now: () => clock.now, sha256: nodeSha256,
    maxSessions: 4, maxSessionsPerAd: 3, maxIntakeSessions: 2, maxIntakeSessionsPerAd: 2, maxSeenMessages: 6, maxSeenMessagesPerSession: 3, messageTtlSeconds: 60,
  });
  const buyerExs = buyers.map(b => {
    const book = createOrderBook({ nowSeconds: () => clock.now, verifier: b.crypto });
    book.ingest(adA);
    book.ingest(adB);
    return {
      ...b,
      ex: createTermsExchange({
        provider: PROVIDER, selfPublicKey: b.pub, ads: book, registry: REGISTRY, hashTerms, now: () => clock.now, sha256: nodeSha256, messageTtlSeconds: 60,
      }),
    };
  });
  const keyA = adBookKey(seller.pub, orderA);
  const keyB = adBookKey(seller.pub, orderB);
  const keyOther = adBookKey(otherSeller.pub, orderOther);

  try {
    // 1. Fill adA intake up to maxIntakeSessionsPerAd=2 (buyers[0] at t=0, buyers[1] at t=+10)!
    const t0 = await buyerExs[0].ex.take(keyA, SET.terms.buyer, buyerExs[0].secret);
    assert.equal((await sellerEx.receive(t0.value.recipientWrap, seller.secret)).ok, true, `${tag}: intake 0 admitted on adA`);
    clock.now += 10;
    const t1 = await buyerExs[1].ex.take(keyA, SET.terms.buyer, buyerExs[1].secret);
    assert.equal((await sellerEx.receive(t1.value.recipientWrap, seller.secret)).ok, true, `${tag}: intake 1 admitted on adA`);

    // 3rd anonymous buyer refused LIMIT_EXCEEDED on adA AND on adB (global maxIntakeSessions=2 reached while both hold live replay IDs)!
    const t2A = await buyerExs[2].ex.take(keyA, SET.terms.buyer, buyerExs[2].secret);
    assert.equal((await sellerEx.receive(t2A.value.recipientWrap, seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: 3rd anonymous intake on adA refused LIMIT_EXCEEDED`);
    const t2B = await buyerExs[2].ex.take(keyB, SET.terms.buyer, buyerExs[2].secret);
    assert.equal((await sellerEx.receive(t2B.value.recipientWrap, seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: global maxIntakeSessions=2 blocks intake on adB`);

    // YET seller's OWN buyer-side take on adOther uses reserved non-intake capacity (maxSessions=4 > maxIntake=2)!
    const ownTake = await sellerEx.take(keyOther, SET.terms.buyer, seller.secret);
    assert.equal(ownTake.ok, true, `${tag}: seller's own buyer-side take succeeds despite saturated intake`);
    assert.equal(sellerEx.sessionCount, 3, `${tag}: sessionCount=3 (2 intake + 1 buyer-side)`);

    // 2. Buyer[1] cancels unanswered intake -> tombstone still holds replay ID -> re-take refused OUT_OF_ORDER (no slot refresh)!
    const c1 = await buyerExs[1].ex.cancel(t1.value.sessionId, 'declined', buyerExs[1].secret);
    assert.equal((await sellerEx.receive(c1.value.recipientWrap, seller.secret)).ok, true, `${tag}: seller receives buyer[1] cancel`);
    const reTake1 = await buyerExs[1].ex.take(keyA, SET.terms.buyer, buyerExs[1].secret);
    assert.equal((await sellerEx.receive(reTake1.value.recipientWrap, seller.secret)).code, 'OUT_OF_ORDER', `${tag}: unanswered tombstone holding replay IDs blocks re-take OUT_OF_ORDER`);

    // 3. Pin buyer[0] via select() -> now only buyer[1] tombstone is untrusted, freeing 1 intake slot on adA!
    assert.equal(sellerEx.select(t0.value.sessionId).ok, true, `${tag}: select pins buyer[0]`);
    const t3A = await buyerExs[3].ex.take(keyA, SET.terms.buyer, buyerExs[3].secret);
    assert.equal((await sellerEx.receive(t3A.value.recipientWrap, seller.secret)).ok, true, `${tag}: pinning buyer[0] frees 1 intake slot for buyer[3]`);
    assert.equal(sellerEx.sessionCount, 4, `${tag}: sessionCount at exact maxSessions=4`);

    // 4. Advance clock past buyer[0] (t=60) and buyer[1] (t=70) AND buyer[3] (t=70) replay expiry (+65 -> t=BASE_NOW+75)!
    //    buyer[0] is SELECTED -> NEVER evicted; ownTake is BUYER-SIDE -> NEVER evicted; buyer[1] tombstone is purged!
    clock.now = BASE_NOW + 75;
    assert.equal(sellerEx.replayIdCount, 0, `${tag}: replayIdCount sweeps to 0 after all TTLs expire`);
    const t4B = await buyerExs[4].ex.take(keyB, SET.terms.buyer, buyerExs[4].secret);
    assert.equal((await sellerEx.receive(t4B.value.recipientWrap, seller.secret)).ok, true, `${tag}: expired tombstone purged, admitting buyer[4] on adB`);
    assert.equal(sellerEx.session(t0.value.sessionId) !== null, true, `${tag}: selected buyer[0] survives eviction`);
    assert.equal(sellerEx.session(ownTake.value.sessionId) !== null, true, `${tag}: buyer-side session survives eviction`);
    assert.equal(sellerEx.session(t1.value.sessionId), null, `${tag}: expired tombstone t1 purged`);

    // Now sessions are: [t0 (adA, selected), ownTake (adOther, buyer), t3A (adA, evictable intake), t4B (adB, live intake)].
    // Total=4 (maxSessions=4), intake=2 (t3A evictable, t4B live). A new buyer[5] on adB MUST evict ONLY oldest evictable intake t3A!
    const t5B = await buyerExs[5].ex.take(keyB, SET.terms.buyer, buyerExs[5].secret);
    assert.equal((await sellerEx.receive(t5B.value.recipientWrap, seller.secret)).ok, true, `${tag}: buyer[5] on adB evicts oldest evictable intake t3A`);
    assert.equal(sellerEx.session(t3A.value.sessionId), null, `${tag}: oldest evictable intake t3A displaced`);
    assert.equal(sellerEx.session(t4B.value.sessionId) !== null, true, `${tag}: live intake t4B retained`);
    assert.equal(sellerEx.session(t0.value.sessionId) !== null, true, `${tag}: selected session t0 still protected`);
  } finally {
    sellerEx.close();
    for (const b of buyerExs) b.ex.close();
  }

  // 5. Same-ad-only eviction & maxSeenMessages vs existing session messages + maxSeenMessagesPerSession!
  const wCap = await createWorld(rng, {
    d1: false,
    sellerOpts: { maxSessions: 6, maxSessionsPerAd: 2, maxIntakeSessions: 4, maxIntakeSessionsPerAd: 1, maxSeenMessages: 3, maxSeenMessagesPerSession: 2, messageTtlSeconds: 120 },
  });
  const b2 = await makeParty(rng);
  const b3 = await makeParty(rng);
  const b2Book = createOrderBook({ nowSeconds: () => wCap.clock.now, verifier: b2.crypto });
  const b3Book = createOrderBook({ nowSeconds: () => wCap.clock.now, verifier: b3.crypto });
  b2Book.ingest(wCap.ad);
  b3Book.ingest(wCap.ad);
  const b2Ex = createTermsExchange({ provider: PROVIDER, selfPublicKey: b2.pub, ads: b2Book, registry: REGISTRY, hashTerms, now: () => wCap.clock.now, sha256: nodeSha256, messageTtlSeconds: 120 });
  const b3Ex = createTermsExchange({ provider: PROVIDER, selfPublicKey: b3.pub, ads: b3Book, registry: REGISTRY, hashTerms, now: () => wCap.clock.now, sha256: nodeSha256, messageTtlSeconds: 120 });
  try {
    // Open session 1 with wCap.buyer (seenEntries=1 on seller, pair1 seen=1). Select + offer -> seenEntries=2, pair1 seen=2 (hits maxSeenPerSession=2!).
    const t1 = await wCap.buyer.ex.take(wCap.key, SET.terms.buyer, wCap.buyer.secret);
    assert.equal((await wCap.seller.ex.receive(t1.value.recipientWrap, wCap.seller.secret)).ok, true, `${tag}: cap t1 admitted`);
    const off1 = await wCap.seller.ex.offer(t1.value.sessionId, makeTermsBytes(), wCap.seller.secret);
    assert.equal(off1.ok, true, `${tag}: cap offer1 succeeds (pair1 seen=2 === maxSeenPerSession)`);
    await wCap.buyer.ex.receive(off1.value.recipientWrap, wCap.buyer.secret);
    // 3rd message on pair1 refused LIMIT_EXCEEDED by maxSeenMessagesPerSession=2!
    const acc1 = await wCap.buyer.ex.accept(t1.value.sessionId, makeTermsBytes(), wCap.buyer.secret);
    assert.equal((await wCap.seller.ex.receive(acc1.value.recipientWrap, wCap.seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: 3rd message on pair1 blocked by maxSeenMessagesPerSession=2`);

    // Open session 2 with b2 (seenEntries becomes 3 === maxSeenMessages=3)!
    const t2 = await b2Ex.take(wCap.key, SET.terms.buyer, b2.secret);
    assert.equal((await wCap.seller.ex.receive(t2.value.recipientWrap, wCap.seller.secret)).ok, true, `${tag}: cap t2 reaches maxSeenMessages=3`);
    // Opening session 3 with b3 refused LIMIT_EXCEEDED by total maxSeenMessages=3!
    const t3 = await b3Ex.take(wCap.key, SET.terms.buyer, b3.secret);
    assert.equal((await wCap.seller.ex.receive(t3.value.recipientWrap, wCap.seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: new session opening blocked by maxSeenMessages=3`);
    // YET existing live session t2 CAN still receive an offer/cancel (opening=false bypasses shared maxSeenMessages)!
    const off2 = await wCap.seller.ex.offer(t2.value.sessionId, makeTermsBytes(), wCap.seller.secret);
    assert.equal(off2.ok, true, `${tag}: existing session offer bypasses shared maxSeenMessages cap`);
  } finally {
    wCap.close();
    b2Ex.close();
    b3Ex.close();
  }

  // 6. Unshadowed admission/eviction/purge/default-cap matrix (EX-03,04,06,12,14,20,22,23,26,29,30,31,33,34,35)!
  const takeWrap = async (buyerParty, orderId, nowSec, ttlSec = 60, adSeller = seller) => {
    const addr = adAddress(adSeller.pub, orderId);
    const env = {
      v: 1, type: 'take-request', ad: addr, orderId, sender: buyerParty.pub, recipient: adSeller.pub,
      nonce: randHex(rng, 32), expiresAtSeconds: String(nowSec + ttlSec), termsHash: null,
      body: { buyerAddress: SET.terms.buyer, buyerMessagingKey: buyerParty.pub },
    };
    return craftWrap(buyerParty, adSeller.pub, encodeEnvelope(env), envelopeTags(env), nowSec);
  };
  const cancelWrap = async (buyerParty, orderId, reqId, nowSec, ttlSec = 60) => {
    const addr = adAddress(seller.pub, orderId);
    const env = {
      v: 1, type: 'cancel', ad: addr, orderId, sender: buyerParty.pub, recipient: seller.pub,
      nonce: reqId, expiresAtSeconds: String(nowSec + ttlSec), termsHash: null, body: { reason: 'declined' },
    };
    return craftWrap(buyerParty, seller.pub, encodeEnvelope(env), envelopeTags(env), nowSec);
  };

  // EX-03 (default maxIntakeSessions = 4 - floor(4/4) = 3) & EX-04 (default maxIntakeSessionsPerAd = floor(4/2) = 2)!
  clock.now = BASE_NOW;
  const exDef = createTermsExchange({
    provider: PROVIDER, selfPublicKey: seller.pub, ads: sellerBook, registry: REGISTRY, hashTerms, now: () => clock.now,
    maxSessions: 4, maxSessionsPerAd: 4, messageTtlSeconds: 60,
  });
  try {
    // Default maxIntakeSessionsPerAd=2 on adA: 2 admitted, 3rd on adA refused LIMIT_EXCEEDED (EX-04)!
    assert.equal((await exDef.receive(await takeWrap(buyers[0], orderA, clock.now), seller.secret)).ok, true, `${tag}: EX-04 intake 1 on adA`);
    assert.equal((await exDef.receive(await takeWrap(buyers[1], orderA, clock.now), seller.secret)).ok, true, `${tag}: EX-04 intake 2 on adA`);
    assert.equal((await exDef.receive(await takeWrap(buyers[2], orderA, clock.now), seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: EX-04 default maxIntakeSessionsPerAd=2 blocks 3rd on adA`);
    // Default maxIntakeSessions=3 across adA+adB: 1 more on adB admitted (total intake=3), 4th intake on adB refused LIMIT_EXCEEDED (EX-03), while own buyer-side take succeeds!
    assert.equal((await exDef.receive(await takeWrap(buyers[2], orderB, clock.now), seller.secret)).ok, true, `${tag}: EX-03 3rd total intake on adB admitted`);
    assert.equal((await exDef.receive(await takeWrap(buyers[3], orderB, clock.now), seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: EX-03 default maxIntakeSessions=3 blocks 4th intake`);
    assert.equal((await exDef.take(keyOther, SET.terms.buyer, seller.secret)).ok, true, `${tag}: EX-03 reserved 4th slot open for buyer-side take`);
  } finally {
    exDef.close();
  }

  // EX-06 (maxSeenPerSession clamped to maxSeen=2 even when perSession=5) & EX-12 (sweep at exact now === expiry)!
  const exClamp = createTermsExchange({
    provider: PROVIDER, selfPublicKey: seller.pub, ads: sellerBook, registry: REGISTRY, hashTerms, now: () => clock.now, sha256: nodeSha256,
    maxSeenMessages: 2, maxSeenMessagesPerSession: 5, messageTtlSeconds: 60,
  });
  try {
    const r1 = await exClamp.receive(await takeWrap(buyers[0], orderA, clock.now, 60), seller.secret);
    assert.equal(r1.ok, true, `${tag}: EX-06 take 1 (seen=1)`);
    const o1 = await exClamp.offer(r1.value.sessionId, makeTermsBytes({ orderId: orderA }), seller.secret);
    assert.equal(o1.ok, true, `${tag}: EX-06 offer (seen=2 === clamped maxSeenPerSession)`);
    // 3rd message on SAME live session (opening=false) MUST hit clamped maxSeenPerSession=2 -> LIMIT_EXCEEDED!
    assert.equal((await exClamp.cancel(r1.value.sessionId, 'withdrawn', seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: EX-06 per-session clamped to maxSeen=2`);
    // EX-12: exact boundary now === expiry (BASE_NOW + 60) sweeps BOTH replay IDs to 0!
    clock.now = BASE_NOW + 60;
    assert.equal(exClamp.replayIdCount, 0, `${tag}: EX-12 sweep expires replay IDs at exact now === expiry`);
    clock.now = BASE_NOW;
  } finally {
    exClamp.close();
  }

  // EX-26 unshadowed (seenEntries === maxSeen blocks new take with plenty of session/intake room)!
  const exSeen = createTermsExchange({
    provider: PROVIDER, selfPublicKey: seller.pub, ads: sellerBook, registry: REGISTRY, hashTerms, now: () => clock.now,
    maxSessions: 10, maxSessionsPerAd: 10, maxIntakeSessions: 10, maxIntakeSessionsPerAd: 10, maxSeenMessages: 2, maxSeenMessagesPerSession: 2, messageTtlSeconds: 60,
  });
  try {
    assert.equal((await exSeen.receive(await takeWrap(buyers[0], orderA, clock.now), seller.secret)).ok, true, `${tag}: EX-26 take 1 (seen=1)`);
    assert.equal((await exSeen.receive(await takeWrap(buyers[1], orderA, clock.now), seller.secret)).ok, true, `${tag}: EX-26 take 2 (seen=2 === maxSeen)`);
    assert.equal((await exSeen.receive(await takeWrap(buyers[2], orderA, clock.now), seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: EX-26 seenEntries === maxSeen blocks 3rd take unshadowed`);
  } finally {
    exSeen.close();
  }

  // EX-30 (count(ad) >= maxPerAd with selected sessions) & EX-31 (unshadowed count(ad && untrusted) >= maxIntakePerAd)!
  const exPerAd = createTermsExchange({
    provider: PROVIDER, selfPublicKey: seller.pub, ads: sellerBook, registry: REGISTRY, hashTerms, now: () => clock.now,
    maxSessions: 6, maxSessionsPerAd: 2, maxIntakeSessions: 4, maxIntakeSessionsPerAd: 1, maxSeenMessages: 12, messageTtlSeconds: 60,
  });
  try {
    const a1 = await exPerAd.receive(await takeWrap(buyers[0], orderA, clock.now), seller.secret);
    assert.equal(a1.ok, true, `${tag}: EX-31 1st intake on adA`);
    // EX-31: total=1<6, adA=1<2, totalIntake=1<4, ONLY adA untrusted=1 >= maxIntakePerAd=1!
    assert.equal((await exPerAd.receive(await takeWrap(buyers[1], orderA, clock.now), seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: EX-31 adA untrusted cap=1 blocks 2nd intake unshadowed`);
    exPerAd.select(a1.value.sessionId);
    const a2 = await exPerAd.receive(await takeWrap(buyers[1], orderA, clock.now), seller.secret);
    assert.equal(a2.ok, true, `${tag}: EX-30 2nd session on adA after selecting 1st`);
    exPerAd.select(a2.value.sessionId);
    // EX-30: total=2<6, adA untrusted=0<1, ONLY count(adA)=2 >= maxPerAd=2!
    assert.equal((await exPerAd.receive(await takeWrap(buyers[2], orderA, clock.now), seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: EX-30 count(adA) === maxPerAd blocks 3rd session unshadowed`);
  } finally {
    exPerAd.close();
  }

  // EX-34 (sameAdOnly=true evicts from full adA, preserving older evictable on adB) & EX-35 (break; evicts OLDEST of 2 evictable candidates)!
  const exEvict = createTermsExchange({
    provider: PROVIDER, selfPublicKey: seller.pub, ads: sellerBook, registry: REGISTRY, hashTerms, now: () => clock.now,
    maxSessions: 4, maxSessionsPerAd: 2, maxIntakeSessions: 4, maxIntakeSessionsPerAd: 1, messageTtlSeconds: 30,
  });
  try {
    const oldB = await exEvict.receive(await takeWrap(buyers[0], orderB, clock.now, 30), seller.secret);
    const youngA = await exEvict.receive(await takeWrap(buyers[1], orderA, clock.now, 30), seller.secret);
    assert.equal(oldB.ok && youngA.ok, true, `${tag}: EX-34 seed older adB + younger adA`);
    clock.now = BASE_NOW + 35; // both evictable!
    const newA = await exEvict.receive(await takeWrap(buyers[2], orderA, clock.now, 30), seller.secret);
    assert.equal(newA.ok, true, `${tag}: EX-34 new intake on full adA succeeds`);
    assert.equal(exEvict.session(youngA.value.sessionId), null, `${tag}: EX-34 adA's own intake evicted`);
    assert.equal(exEvict.session(oldB.value.sessionId) !== null, true, `${tag}: EX-34 older intake on adB preserved (sameAdOnly)`);
  } finally {
    exEvict.close();
  }
  clock.now = BASE_NOW;
  const exOldest = createTermsExchange({
    provider: PROVIDER, selfPublicKey: seller.pub, ads: sellerBook, registry: REGISTRY, hashTerms, now: () => clock.now,
    maxSessions: 2, maxSessionsPerAd: 2, maxIntakeSessions: 2, maxIntakeSessionsPerAd: 2, messageTtlSeconds: 30,
  });
  try {
    const first = await exOldest.receive(await takeWrap(buyers[0], orderA, clock.now, 30), seller.secret);
    const second = await exOldest.receive(await takeWrap(buyers[1], orderA, clock.now, 30), seller.secret);
    assert.equal(first.ok && second.ok, true, `${tag}: EX-35 seed two intakes in insertion order`);
    clock.now = BASE_NOW + 35; // BOTH evictable!
    const third = await exOldest.receive(await takeWrap(buyers[2], orderA, clock.now, 30), seller.secret);
    assert.equal(third.ok, true, `${tag}: EX-35 third intake evicts one`);
    assert.equal(exOldest.session(first.value.sessionId), null, `${tag}: EX-35 oldest intake evicted first`);
    assert.equal(exOldest.session(second.value.sessionId) !== null, true, `${tag}: EX-35 younger evictable intake retained (break;)`);
  } finally {
    exOldest.close();
  }

  // EX-14 (finished includes now >= s.adExpires), EX-23 (purge keeps live tombstone holding replay IDs), EX-33 (admit calls purge on dead non-untrusted tombstone)!
  clock.now = BASE_NOW;
  const orderShort = randHex(rng, 32);
  const adShort = await mkAd(seller, orderShort, 30);
  sellerBook.ingest(adShort);
  const exPurge = createTermsExchange({
    provider: PROVIDER, selfPublicKey: seller.pub, ads: sellerBook, registry: REGISTRY, hashTerms, now: () => clock.now,
    maxSessions: 1, maxSessionsPerAd: 1, messageTtlSeconds: 30,
  });
  try {
    // EX-14: selected session on short ad (30s) becomes finished at t+35 -> purged when adB take arrives!
    const sShort = await exPurge.receive(await takeWrap(buyers[0], orderShort, clock.now, 30), seller.secret);
    exPurge.select(sShort.value.sessionId);
    clock.now = BASE_NOW + 35;
    const sAfterExp = await exPurge.receive(await takeWrap(buyers[1], orderB, clock.now, 30), seller.secret);
    assert.equal(sAfterExp.ok && exPurge.session(sShort.value.sessionId) === null, true, `${tag}: EX-14 ad-expired selected session purged on capacity pressure`);

    // EX-23: select sAfterExp, cancel it (finished=true, holdsReplay=true, non-untrusted) -> purge MUST NOT drop it while replay ID is live!
    exPurge.select(sAfterExp.value.sessionId);
    assert.equal((await exPurge.receive(await cancelWrap(buyers[1], orderB, sAfterExp.value.rumorId, clock.now, 30), seller.secret)).ok, true, `${tag}: EX-23 cancel selected session`);
    assert.equal((await exPurge.receive(await takeWrap(buyers[2], orderA, clock.now, 30), seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: EX-23 purge retains live cancelled tombstone holding replay IDs`);
    assert.equal(exPurge.session(sAfterExp.value.sessionId) !== null, true, `${tag}: EX-23 live tombstone remains in sessions`);

    // EX-33: advance past replay expiry -> dead non-untrusted (selected+cancelled) tombstone is NOT evictable, so ONLY admit()'s purge(now) clears it!
    clock.now = BASE_NOW + 70;
    const sAfterPurge = await exPurge.receive(await takeWrap(buyers[2], orderA, clock.now, 30), seller.secret);
    assert.equal(sAfterPurge.ok && exPurge.session(sAfterExp.value.sessionId) === null, true, `${tag}: EX-33 admit() purge clears dead non-untrusted tombstone`);
  } finally {
    exPurge.close();
  }

  // EX-20 (evictable respects s.pins===0) & EX-22 (purge respects s.pins===0)!
  clock.now = BASE_NOW;
  const orderPinShort = randHex(rng, 32);
  const adPinShort = await mkAd(seller, orderPinShort, 50);
  sellerBook.ingest(adPinShort);
  const shaEntered = deferred();
  const shaHold = deferred();
  const exPin = createTermsExchange({
    provider: PROVIDER, selfPublicKey: seller.pub, ads: sellerBook, registry: REGISTRY, hashTerms, now: () => clock.now,
    sha256: async b => {
      shaEntered.resolve();
      await shaHold.promise;
      return nodeSha256(b);
    },
    maxSessions: 1, maxSessionsPerAd: 1, maxIntakeSessions: 1, maxIntakeSessionsPerAd: 1, messageTtlSeconds: 20,
  });
  try {
    const pTake = await exPin.receive(await takeWrap(buyers[0], orderPinShort, clock.now, 20), seller.secret);
    assert.equal(pTake.ok, true, `${tag}: EX-20/22 admit pTake on short ad`);
    clock.now = BASE_NOW + 25; // replay expired (holdsReplay=false), ad still live (25 < 50)!
    const offerInFlight = exPin.offer(pTake.value.sessionId, makeTermsBytes({ orderId: orderPinShort }), seller.secret);
    await shaEntered.promise; // s.pins === 1!
    // EX-20: untrusted intake with holdsReplay=false YET s.pins=1 MUST NOT be evicted!
    assert.equal((await exPin.receive(await takeWrap(buyers[1], orderPinShort, clock.now, 20), seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: EX-20 pinned intake cannot be evicted`);
    // EX-22: advance past adPinShort expiry (55 >= 50 -> finished=true, holdsReplay=false, s.pins=1) -> purge MUST NOT delete pinned session!
    clock.now = BASE_NOW + 55;
    assert.equal((await exPin.receive(await takeWrap(buyers[1], orderB, clock.now, 20), seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: EX-22 pinned finished session cannot be purged`);
    assert.equal(exPin.session(pTake.value.sessionId) !== null, true, `${tag}: EX-22 pinned session retained until offer settles`);
    shaHold.resolve();
    await offerInFlight;
  } finally {
    exPin.close();
  }

  // EX-29 (admit() `previous` lookup checks `other.requestId !== null` so restored legacy checkpoint is not overwritten on ad renewal)!
  clock.now = BASE_NOW;
  const orderLeg = randHex(rng, 32);
  const wLeg = await createWorld(rng, { d1: true, orderId: orderLeg, adTtl: 100 });
  try {
    const doneLeg = await runD1Accepted(wLeg, { bytes: makeTermsBytes({ orderId: orderLeg }) });
    assert.equal(doneLeg.ok, true, `${tag}: EX-29 setup D1 accepted`);
    const legPairId = sessionIdFor(wLeg.address, wLeg.buyer.pub);
    const legN = randHex(rng, 32);
    const legOffEnv = {
      v: 2, type: 'terms-offer', ad: wLeg.address, orderId: orderLeg, sender: wLeg.seller.pub, recipient: wLeg.buyer.pub,
      nonce: legN, expiresAtSeconds: String(BASE_NOW + 100), termsHash: doneLeg.sStmt.termsHash,
      body: { terms: new TextDecoder().decode(doneLeg.bytes), acceptance: makeWire(doneLeg.sStmt) },
    };
    const legAccEnv = {
      v: 2, type: 'terms-accept', ad: wLeg.address, orderId: orderLeg, sender: wLeg.buyer.pub, recipient: wLeg.seller.pub,
      nonce: legN, expiresAtSeconds: String(BASE_NOW + 100), termsHash: doneLeg.sStmt.termsHash,
      body: { revision: '1', acceptance: makeWire(doneLeg.bStmt) },
    };
    const legCp = {
      format: EXCHANGE_CHECKPOINT_FORMAT,
      session: { ...wLeg.seller.ex.checkpoint(doneLeg.id).value.session, id: legPairId },
      history: [
        { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: await craftWrap(wLeg.seller, wLeg.seller.pub, encodeEnvelopeV2(legOffEnv), envelopeTags(legOffEnv, LEGACY_EXCHANGE_TOPIC), BASE_NOW) },
        { type: 'terms-accept', admittedAtSeconds: BASE_NOW, wrap: await craftWrap(wLeg.buyer, wLeg.seller.pub, encodeEnvelopeV2(legAccEnv), envelopeTags(legAccEnv, LEGACY_EXCHANGE_TOPIC), BASE_NOW) },
      ],
    };
    const freshBookLeg = createOrderBook({ nowSeconds: () => wLeg.clock.now, verifier: wLeg.seller.crypto });
    freshBookLeg.ingest(wLeg.ad);
    const exLeg = createTermsExchange({
      provider: PROVIDER, selfPublicKey: wLeg.seller.pub, ads: freshBookLeg, registry: REGISTRY, hashTerms, now: () => wLeg.clock.now, sha256: nodeSha256,
      maxSessions: 2, maxSessionsPerAd: 2, peerAcceptance: { verifier: wLeg.seller.ports.verifier, replay: wLeg.seller.ports.replay },
    });
    try {
      assert.equal((await exLeg.restoreCheckpoint(legCp, wLeg.seller.secret)).ok, true, `${tag}: EX-29 restore legacy checkpoint`);
      wLeg.clock.now = BASE_NOW + 120; // old ad expired -> legacy session finished=true!
      const revisedAd = await createAdEvent(wLeg.seller.crypto, {
        app: 'p2p-offramp', v: 1, orderId: orderLeg, revision: 2, networkId: 'eip155:31337', assetId: 'native',
        amountMin: '1000000000000000000', amountMax: '2000000000000000000', currency: 'USD', railClass: 'bank-transfer',
        expiresAtSeconds: String(wLeg.clock.now + 1800), maker: wLeg.seller.pub,
      }, wLeg.clock.now);
      freshBookLeg.ingest(revisedAd);
      const newTakeW = await takeWrap(wLeg.buyer, orderLeg, wLeg.clock.now, 60, wLeg.seller);
      assert.equal((await exLeg.receive(newTakeW, wLeg.seller.secret)).ok, true, `${tag}: EX-29 new take on revised ad admitted`);
      assert.equal(exLeg.sessionCount === 2 && exLeg.session(legPairId) !== null, true, `${tag}: EX-29 admit preserves legacy requestId=null session alongside new request`);
    } finally {
      exLeg.close();
    }
  } finally {
    wLeg.close();
  }
});

// ============================================================================
// TEST 4: D1 Peer Acceptance Complete Lifecycle, DOWNGRADE, peerBad, Tombstones, BUSY/DUPLICATE & acceptanceStatus
// ============================================================================
test('PBT: D1 peer acceptance lifecycle, DOWNGRADE refusal, peerBad codes, durable tombstones, BUSY/DUPLICATE & acceptanceStatus', async () => {
  const seed = 0x51a7e004;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=exchange-d1`;

  // 1. D1 refuses v1 offer/accept locally (ACCEPTANCE_REQUIRED) and remotely (DOWNGRADE: BOTH terms-offer AND terms-accept EX-64!), while v1 take/cancel/reject work!
  const wDown = await createWorld(rng, { sellerD1: false, buyerD1: true });
  try {
    const t = await wDown.buyer.ex.take(wDown.key, SET.terms.buyer, wDown.buyer.secret);
    assert.equal(t.ok, true, `${tag}: D1 buyer takes ad from v1 seller`);
    await wDown.seller.ex.receive(t.value.recipientWrap, wDown.seller.secret);
    const v1Off = await wDown.seller.ex.offer(t.value.sessionId, makeTermsBytes(), wDown.seller.secret);
    assert.equal((await wDown.buyer.ex.receive(v1Off.value.recipientWrap, wDown.buyer.secret)).code, 'DOWNGRADE', `${tag}: D1 buyer refuses v1 terms-offer as DOWNGRADE`);
    assert.equal(wDown.buyer.ex.session(t.value.sessionId).state, 'taken', `${tag}: state unchanged after DOWNGRADE`);
  } finally {
    wDown.close();
  }
  // EX-64: D1 seller refuses forged v1 terms-accept as DOWNGRADE and stays in 'offered'!
  const wDownAcc = await createWorld(rng, { d1: true });
  try {
    const t = await wDownAcc.buyer.ex.take(wDownAcc.key, SET.terms.buyer, wDownAcc.buyer.secret);
    await wDownAcc.seller.ex.receive(t.value.recipientWrap, wDownAcc.seller.secret);
    const bytes = makeTermsBytes();
    const sSt = await wDownAcc.seller.ex.acceptanceStatement(t.value.sessionId, bytes, String(BASE_NOW + 5000));
    const off = await wDownAcc.seller.ex.offerWithAcceptance(t.value.sessionId, bytes, makeWire(sSt.value), wDownAcc.seller.secret);
    assert.equal(off.ok, true, `${tag}: EX-64 seller offers D1 terms`);
    const v1AccEnv = {
      v: 1, type: 'terms-accept', ad: wDownAcc.address, orderId: wDownAcc.orderId, sender: wDownAcc.buyer.pub, recipient: wDownAcc.seller.pub,
      nonce: t.value.rumorId, expiresAtSeconds: String(BASE_NOW + 600), termsHash: sSt.value.termsHash, body: { revision: '1' },
    };
    const v1AccWrap = await craftWrap(wDownAcc.buyer, wDownAcc.seller.pub, encodeEnvelope(v1AccEnv), envelopeTags(v1AccEnv), BASE_NOW);
    assert.equal((await wDownAcc.seller.ex.receive(v1AccWrap, wDownAcc.seller.secret)).code, 'DOWNGRADE', `${tag}: EX-64 D1 seller refuses v1 terms-accept as DOWNGRADE`);
    assert.equal(wDownAcc.seller.ex.session(t.value.sessionId).state, 'offered', `${tag}: EX-64 seller remains offered`);
  } finally {
    wDownAcc.close();
  }

  // 2. Full D1 lifecycle + acceptanceStatement matrix + verifyStatement/admit/tombstone integrity & peerBad mapping + replayScope + acceptanceStatus!
  const w = await createWorld(rng, { d1: true });
  try {
    const take = await w.buyer.ex.take(w.key, SET.terms.buyer, w.buyer.secret);
    const id = take.value.sessionId;
    await w.seller.ex.receive(take.value.recipientWrap, w.seller.secret);

    // Local v1 offer/accept refused ACCEPTANCE_REQUIRED in D1 mode!
    const bytes = makeTermsBytes();
    assert.equal((await w.seller.ex.offer(id, bytes, w.seller.secret)).code, 'ACCEPTANCE_REQUIRED', `${tag}: D1 seller offer() -> ACCEPTANCE_REQUIRED`);
    assert.equal((await w.buyer.ex.accept(id, bytes, w.buyer.secret)).code, 'ACCEPTANCE_REQUIRED', `${tag}: D1 buyer accept() -> ACCEPTANCE_REQUIRED`);

    // acceptanceStatus before terms: display -> none, accept/fund -> OUT_OF_ORDER, bad purpose -> INVALID_INPUT!
    assert.equal((await w.seller.ex.acceptanceStatus(id, 'bogus')).code, 'INVALID_INPUT', `${tag}: bad acceptanceStatus purpose -> INVALID_INPUT`);
    assert.equal((await w.seller.ex.acceptanceStatus('missing', 'display')).code, 'UNKNOWN_SESSION', `${tag}: unknown session acceptanceStatus -> UNKNOWN_SESSION`);
    const stNone = await w.seller.ex.acceptanceStatus(id, 'display');
    assert.equal(stNone.ok && stNone.value.state === 'none' && stNone.value.termsHash === null && stNone.value.economicPreparationAllowed === false && stNone.value.freshness === 'local-history', true, `${tag}: pre-offer display status is none`);
    assert.equal((await w.seller.ex.acceptanceStatus(id, 'accept')).code, 'OUT_OF_ORDER', `${tag}: pre-offer accept status -> OUT_OF_ORDER`);
    assert.equal((await w.seller.ex.acceptanceStatus(id, 'fund')).code, 'OUT_OF_ORDER', `${tag}: pre-offer fund status -> OUT_OF_ORDER`);

    // acceptanceStatement refusal matrix + EX-46 (reviewForSession acceptBefore === now unshadowed) + D1-13 (exact horizon) + D1-63 (now >= adExpires)!
    assert.equal((await w.seller.ex.acceptanceStatement('missing', bytes, String(BASE_NOW + 5000))).code, 'UNKNOWN_SESSION', `${tag}: unknown session statement -> UNKNOWN_SESSION`);
    assert.equal((await w.seller.ex.acceptanceStatement(id, 'bad', String(BASE_NOW + 5000))).code, 'INVALID_INPUT', `${tag}: non-bytes statement -> INVALID_INPUT`);
    assert.equal((await w.seller.ex.acceptanceStatement(id, bytes, '0')).code, 'INVALID_INPUT', `${tag}: zero notAfter -> INVALID_INPUT`);
    assert.equal((await w.seller.ex.acceptanceStatement(id, bytes, '18446744073709551616')).code, 'INVALID_INPUT', `${tag}: u64 overflow notAfter -> INVALID_INPUT`);
    assert.equal((await w.seller.ex.acceptanceStatement(id, bytes, String(BASE_NOW))).code, 'EXPIRED', `${tag}: notAfter <= now -> EXPIRED`);
    // D1-63: now >= adExpires (with notAfter > now) -> AD_EXPIRED!
    w.clock.now = BASE_NOW + 1800;
    assert.equal((await w.seller.ex.acceptanceStatement(id, bytes, String(BASE_NOW + 5000))).code, 'AD_EXPIRED', `${tag}: D1-63 acceptanceStatement at now >= adExpires -> AD_EXPIRED`);
    w.clock.now = BASE_NOW;
    // EX-46 unshadowed: reviewForSession checks acceptBeforeSeconds <= now (not <) inside acceptanceStatement where readyToCommit does not run!
    assert.equal((await w.seller.ex.acceptanceStatement(id, makeTermsBytes({ acceptBeforeSeconds: String(BASE_NOW) }), String(BASE_NOW + 5000))).code, 'EXPIRED', `${tag}: EX-46 reviewForSession rejects acceptBeforeSeconds === now`);
    assert.equal((await w.buyer.ex.acceptanceStatement(id, bytes, String(BASE_NOW + 5000))).code, 'OUT_OF_ORDER', `${tag}: buyer statement before offer -> OUT_OF_ORDER`);
    // D1-13: exact MAX_PEER_ACCEPT_HORIZON_SECONDS boundary accepted; +10 refused!
    const exactHorizonTerms = makeTermsBytes({ acceptBeforeSeconds: String(BASE_NOW + MAX_PEER_ACCEPT_HORIZON_SECONDS), escrowExpirySeconds: String(BASE_NOW + MAX_PEER_ACCEPT_HORIZON_SECONDS + 86_400) });
    assert.equal((await w.seller.ex.acceptanceStatement(id, exactHorizonTerms, String(BASE_NOW + 5000))).ok, true, `${tag}: D1-13 exact MAX_PEER_ACCEPT_HORIZON_SECONDS accepted`);
    const farTerms = makeTermsBytes({ acceptBeforeSeconds: String(BASE_NOW + MAX_PEER_ACCEPT_HORIZON_SECONDS + 100), escrowExpirySeconds: String(BASE_NOW + MAX_PEER_ACCEPT_HORIZON_SECONDS + 86_400) });
    const horizonRes = await w.seller.ex.acceptanceStatement(id, farTerms, String(BASE_NOW + 5000));
    assert.equal(horizonRes.ok === false && horizonRes.code === 'LIMIT_EXCEEDED' && horizonRes.reason === 'accept-horizon', true, `${tag}: acceptBefore beyond horizon -> LIMIT_EXCEEDED accept-horizon`);
    // D1-64: offerWithAcceptance enforces withinHorizon independently (statement minted at clock+100, then offered at clock)!
    w.clock.now = BASE_NOW + 100;
    const farStmt = await w.seller.ex.acceptanceStatement(id, farTerms, String(BASE_NOW + 5000));
    assert.equal(farStmt.ok, true, `${tag}: D1-64 farStmt valid at clock+100`);
    w.clock.now = BASE_NOW;
    const farOfferRes = await w.seller.ex.offerWithAcceptance(id, farTerms, makeWire(farStmt.value), w.seller.secret);
    assert.equal(farOfferRes.ok === false && farOfferRes.code === 'LIMIT_EXCEEDED' && farOfferRes.reason === 'accept-horizon', true, `${tag}: D1-64 offerWithAcceptance enforces withinHorizon`);

    const sStmt = await w.seller.ex.acceptanceStatement(id, bytes, String(BASE_NOW + 5000));
    assert.equal(sStmt.ok && sStmt.value.binding.role === 'seller' && sStmt.value.binding.ownMessagingKey === w.seller.pub && sStmt.value.binding.counterpartyMessagingKey === w.buyer.pub, true, `${tag}: valid seller acceptanceStatement`);

    // EX-50: v2 build() MAX_ENVELOPE_BYTES guard (16KB valid terms + 2x2048B ERC-1271 sigs > 24_576 -> LIMIT_EXCEEDED, not INVALID_INPUT)!
    const paddedV2Bytes = UTF8.encode(`${new TextDecoder().decode(bytes)}${' '.repeat(MAX_OFFER_TERMS_BYTES - bytes.byteLength)}`);
    const maxSigA = `0x${'ab'.repeat(MAX_PEER_SIGNATURE_BYTES)}`;
    const maxSigB = `0x${'cd'.repeat(MAX_PEER_SIGNATURE_BYTES)}`;
    assert.equal(
      (await w.seller.ex.offerWithAcceptance(id, paddedV2Bytes, makeWire(sStmt.value, { termsSig: maxSigA, bindingSig: maxSigB }), w.seller.secret)).code,
      'LIMIT_EXCEEDED',
      `${tag}: EX-50 v2 envelope > MAX_ENVELOPE_BYTES -> LIMIT_EXCEEDED`,
    );

    // offerWithAcceptance refusal matrix: bad wire, FULL bindingMatches matrix (role, account, termsHash D1-14, ownMessagingKey D1-16, counterpartyMessagingKey D1-17) with 0 verify calls!
    assert.equal((await w.seller.ex.offerWithAcceptance(id, bytes, { bogus: true }, w.seller.secret)).code, 'INVALID_INPUT', `${tag}: bad wire -> INVALID_INPUT`);
    const vCountBind = w.seller.ports.calls.filter(c => c.port === 'verify').length;
    for (const [label, bOver] of [
      ['role', { role: 'buyer' }],
      ['account', { account: randAddress(rng) }],
      ['termsHash-D1-14', { termsHash: randHex(rng, 32) }],
      ['ownKey-D1-16', { ownMessagingKey: randHex(rng, 32) }],
      ['cpKey-D1-17', { counterpartyMessagingKey: randHex(rng, 32) }],
    ]) {
      assert.equal(
        (await w.seller.ex.offerWithAcceptance(id, bytes, makeWire(sStmt.value, { bindingOver: bOver }), w.seller.secret)).code,
        'ACCEPTANCE_REFUSED',
        `${tag} bindingMatches:${label} -> ACCEPTANCE_REFUSED`,
      );
    }
    assert.equal(w.seller.ports.calls.filter(c => c.port === 'verify').length, vCountBind, `${tag}: bindingMatches rejects before verifier.verify`);

    // peerBad complete mapping table + reason validation + D1-01 unknown code sanitization (r.acceptance === 'UNAVAILABLE')!
    for (const [portCode, reason, expectedCode, expectedAcceptance, expectedReason] of [
      ['TOMBSTONED', undefined, 'TOMBSTONED', 'TOMBSTONED', undefined],
      ['CONFLICT', undefined, 'ACCEPTANCE_CONFLICT', 'CONFLICT', undefined],
      ['LIMIT_EXCEEDED', 'per-peer-cap', 'LIMIT_EXCEEDED', 'LIMIT_EXCEEDED', 'per-peer-cap'],
      ['EXPIRED', undefined, 'EXPIRED', 'EXPIRED', undefined],
      ['UNSUPPORTED', 'eip7702-delegated', 'UNSUPPORTED_ACCOUNT', 'UNSUPPORTED', 'eip7702-delegated'],
      ['UNSUPPORTED', 'Bad Reason With Spaces!', 'UNSUPPORTED_ACCOUNT', 'UNSUPPORTED', undefined],
      ['UNAUTHORIZED', undefined, 'ACCEPTANCE_REFUSED', 'UNAUTHORIZED', undefined],
      ['INVALID_INPUT', undefined, 'ACCEPTANCE_REFUSED', 'INVALID_INPUT', undefined],
      ['WRONG_CHAIN', undefined, 'ACCEPTANCE_REFUSED', 'WRONG_CHAIN', undefined],
      ['TIMEOUT', undefined, 'ACCEPTANCE_UNAVAILABLE', 'TIMEOUT', undefined],
      ['LOCKED', undefined, 'ACCEPTANCE_UNAVAILABLE', 'LOCKED', undefined],
      ['UNKNOWN_CUSTOM_CODE', undefined, 'ACCEPTANCE_UNAVAILABLE', 'UNAVAILABLE', undefined],
    ]) {
      w.seller.ports.verifyRefuse = { ok: false, code: portCode, ...(reason ? { reason } : {}) };
      const r = await w.seller.ex.offerWithAcceptance(id, bytes, makeWire(sStmt.value), w.seller.secret);
      assert.equal(
        r.ok === false && r.code === expectedCode && r.acceptance === expectedAcceptance && r.reason === expectedReason,
        true,
        `${tag} peerBad:${portCode}/${reason} -> ${expectedCode}/${expectedAcceptance}`,
      );
    }
    w.seller.ports.verifyRefuse = null;

    // verifyStatement integrity checks (L493-498): every echoed field checked!
    for (const [label, mutate] of [
      ['termsHash', v => ({ ...v, termsHash: randHex(rng, 32) })],
      ['binding-termsHash', v => ({ ...v, binding: { ...v.binding, termsHash: randHex(rng, 32) } })],
      ['binding-role', v => ({ ...v, binding: { ...v.binding, role: 'buyer' } })],
      ['binding-account', v => ({ ...v, binding: { ...v.binding, account: randAddress(rng) } })],
      ['binding-ownKey', v => ({ ...v, binding: { ...v.binding, ownMessagingKey: randHex(rng, 32) } })],
      ['binding-cpKey', v => ({ ...v, binding: { ...v.binding, counterpartyMessagingKey: randHex(rng, 32) } })],
      ['binding-notAfter', v => ({ ...v, binding: { ...v.binding, notAfterSeconds: '9999999999' } })],
      ['bad-scheme', v => ({ ...v, scheme: 'eip7702' })],
      ['economicPrep-true', v => ({ ...v, economicPreparationAllowed: true })],
      ['bad-effNotAfter-fmt', v => ({ ...v, effectiveNotAfterSeconds: '0' })],
      ['effNotAfter-expired', v => ({ ...v, effectiveNotAfterSeconds: String(BASE_NOW) })],
    ]) {
      w.seller.ports.verifyMutate = mutate;
      const r = await w.seller.ex.offerWithAcceptance(id, bytes, makeWire(sStmt.value), w.seller.secret);
      assert.equal(r.ok === false && r.code === 'ACCEPTANCE_UNAVAILABLE' && r.acceptance === 'INTEGRITY_FAILURE', true, `${tag} verifyIntegrity:${label} -> INTEGRITY_FAILURE`);
    }
    w.seller.ports.verifyMutate = null;

    // admitStatement bad status & status() non-boolean tombstoned!
    w.seller.ports.admitOverride = () => ({ ok: true, value: { status: 'bogus' } });
    const badAdmit = await w.seller.ex.offerWithAcceptance(id, bytes, makeWire(sStmt.value), w.seller.secret);
    assert.equal(badAdmit.ok === false && badAdmit.acceptance === 'INTEGRITY_FAILURE', true, `${tag}: bad admit status -> INTEGRITY_FAILURE`);
    w.seller.ports.admitOverride = null;

    w.seller.ports.statusOverride = () => ({ ok: true, value: { tombstoned: 'yes' } });
    const badTomb = await w.seller.ex.offerWithAcceptance(id, bytes, makeWire(sStmt.value), w.seller.secret);
    assert.equal(badTomb.ok === false && badTomb.acceptance === 'INTEGRITY_FAILURE', true, `${tag}: non-bool tombstoned -> INTEGRITY_FAILURE`);
    w.seller.ports.statusOverride = null;

    // Happy D1 offerWithAcceptance (erc1271 scheme + D1-84 caller buffer TOCTOU copy + D1-06/07/08 unselected seller replayScope)!
    w.seller.ports.scheme = 'erc1271';
    const d1CallerBuf = new Uint8Array(bytes);
    const origD1Byte0 = d1CallerBuf[0];
    const offerP = w.seller.ex.offerWithAcceptance(id, d1CallerBuf, makeWire(sStmt.value), w.seller.secret);
    d1CallerBuf[0] ^= 0xff; // D1-84: mutate caller buffer synchronously!
    const offer = await offerP;
    assert.equal(offer.ok && offer.value.state === 'offered', true, `${tag}: D1 offerWithAcceptance succeeds`);
    assert.equal(w.seller.ex.session(id).terms.bytes[0], origD1Byte0, `${tag}: D1-84 offerWithAcceptance copied caller buffer`);
    const sellerAdmitScope = w.seller.ports.calls.filter(c => c.port === 'admit').at(-1).scope;
    assert.equal(
      sellerAdmitScope.peer === w.buyer.pub && sellerAdmitScope.priority === false && sellerAdmitScope.closesAtSeconds === BASE_NOW + 1800,
      true,
      `${tag}: D1-06/07/08 unselected seller replayScope has exact peer, priority=false, closesAtSeconds`,
    );
    assert.equal(
      w.seller.ex.session(id).acceptance.sellerRecorded === true &&
        w.seller.ex.session(id).acceptance.buyerRecorded === false &&
        w.seller.ex.session(id).acceptance.recheckRequired === true,
      true,
      `${tag}: NEW-01 seller SessionView records sellerRecorded=true, buyerRecorded=false, recheckRequired=true`,
    );
    assert.equal((await w.seller.ex.acceptanceStatement(id, bytes, String(BASE_NOW + 5000))).code, 'OUT_OF_ORDER', `${tag}: seller statement after offered -> OUT_OF_ORDER`);

    // Single-flight BUSY on concurrent acceptanceStatus & seller-only acceptanceStatus ('display', 'accept', 'fund') + D1-81 label!
    const holdVerify = deferred();
    w.seller.ports.verifyHold = holdVerify;
    const ac = new AbortController();
    const statusInFlight = w.seller.ex.acceptanceStatus(id, 'accept', ac.signal);
    const busySecond = await w.seller.ex.acceptanceStatus(id, 'display');
    assert.equal(busySecond.code, 'BUSY', `${tag}: concurrent acceptanceStatus while verifying -> BUSY`);
    w.seller.ports.verifyHold = null;
    holdVerify.resolve();
    const stSellerOnly = await statusInFlight;
    assert.equal(
      stSellerOnly.ok &&
        stSellerOnly.value.state === 'seller-verified' &&
        stSellerOnly.value.seller.scheme === 'erc1271' &&
        typeof stSellerOnly.value.seller.label === 'string' &&
        stSellerOnly.value.seller.label.length > 0 &&
        stSellerOnly.value.label === stSellerOnly.value.seller.label,
      true,
      `${tag}: D1-81 seller-only accept status returns seller-verified with non-null role label`,
    );
    assert.equal(w.seller.ports.verifySignal, ac.signal, `${tag}: AbortSignal forwarded to verifier.verify`);
    assert.equal((await w.seller.ex.acceptanceStatus(id, 'fund')).code, 'OUT_OF_ORDER', `${tag}: seller-only fund status -> OUT_OF_ORDER`);

    // Buyer receives v2 offer -> verifies D1-81 non-null acceptance.label AND D1-06/07/08 buyer replayScope (priority=true, peer=seller)!
    const gotOffer = await w.buyer.ex.receive(offer.value.recipientWrap, w.buyer.secret);
    assert.equal(
      gotOffer.ok &&
        gotOffer.value.state === 'offered' &&
        gotOffer.value.acceptance.role === 'seller' &&
        typeof gotOffer.value.acceptance.label === 'string' &&
        gotOffer.value.acceptance.label.length > 0,
      true,
      `${tag}: D1-81 buyer receives D1 v2 offer with non-null label`,
    );
    const buyerAdmitScope = w.buyer.ports.calls.filter(c => c.port === 'admit').at(-1).scope;
    assert.equal(
      buyerAdmitScope.peer === w.seller.pub && buyerAdmitScope.priority === true && buyerAdmitScope.closesAtSeconds === BASE_NOW + 1800,
      true,
      `${tag}: D1-06/07/08 buyer replayScope has exact peer=seller, priority=true, closesAtSeconds`,
    );

    // Buyer acceptanceStatement with mismatched byte AND EX-01 longer matching-prefix -> TERMS_MISMATCH!
    const badBytes = new Uint8Array(bytes);
    badBytes[1] ^= 1;
    assert.equal((await w.buyer.ex.acceptanceStatement(id, badBytes, String(BASE_NOW + 5000))).code, 'TERMS_MISMATCH', `${tag}: buyer acceptanceStatement mismatched bytes -> TERMS_MISMATCH`);
    const longD1Bytes = new Uint8Array(bytes.byteLength + 1);
    longD1Bytes.set(bytes);
    longD1Bytes[bytes.byteLength] = 0x20;
    assert.equal((await w.buyer.ex.acceptanceStatement(id, longD1Bytes, String(BASE_NOW + 5000))).code, 'TERMS_MISMATCH', `${tag}: EX-01 buyer acceptanceStatement longer bytes -> TERMS_MISMATCH`);
    // D1-71: asymmetric notAfter! Seller signed notAfter=BASE_NOW+5000; buyer signs SHORTER notAfter=BASE_NOW+1200!
    const bStmt = await w.buyer.ex.acceptanceStatement(id, bytes, String(BASE_NOW + 1200));
    assert.equal(bStmt.ok && bStmt.value.binding.role === 'buyer', true, `${tag}: valid buyer acceptanceStatement with asymmetric shorter notAfter`);

    // Buyer acceptWithAcceptance re-verifies seller statement FIRST! If seller fails verify, buyer refuses before sending!
    w.buyer.ports.verifyRefuse = req => (req.role === 'seller' ? { ok: false, code: 'UNSUPPORTED', reason: 'eip7702-delegated' } : null);
    const blockedAcc = await w.buyer.ex.acceptWithAcceptance(id, bytes, makeWire(bStmt.value), w.buyer.secret);
    assert.equal(blockedAcc.ok === false && blockedAcc.code === 'UNSUPPORTED_ACCOUNT' && blockedAcc.reason === 'eip7702-delegated', true, `${tag}: acceptWithAcceptance re-verifies seller before signing`);
    w.buyer.ports.verifyRefuse = null;

    // Happy buyer acceptWithAcceptance!
    const acc = await w.buyer.ex.acceptWithAcceptance(id, bytes, makeWire(bStmt.value), w.buyer.secret);
    assert.equal(acc.ok && acc.value.state === 'accepted', true, `${tag}: D1 acceptWithAcceptance succeeds`);

    // Test DUPLICATE while exact same accept rumor is in flight inside seller verifier, AND BUSY for concurrent status!
    const enteredSellerVerify = deferred();
    const holdSellerAccept = deferred();
    const origVerify = w.seller.ports.verifier.verify;
    w.seller.ports.verifier.verify = async (req, sig) => {
      enteredSellerVerify.resolve();
      await holdSellerAccept.promise;
      return origVerify(req, sig);
    };
    const sAcc1 = w.seller.ex.receive(acc.value.recipientWrap, w.seller.secret);
    await enteredSellerVerify.promise;
    const dupInFlight = await w.seller.ex.receive(acc.value.recipientWrap, w.seller.secret);
    assert.equal(dupInFlight.ok === false && dupInFlight.code === 'DUPLICATE', true, `${tag}: identical in-flight rumor -> DUPLICATE`);
    const busyStatus = await w.seller.ex.acceptanceStatus(id, 'display');
    assert.equal(busyStatus.ok === false && busyStatus.code === 'BUSY', true, `${tag}: concurrent acceptanceStatus while v2 receive verifying -> BUSY`);
    w.seller.ports.verifier.verify = origVerify;
    holdSellerAccept.resolve();
    const sAccDone = await sAcc1;
    assert.equal(
      sAccDone.ok &&
        sAccDone.value.state === 'accepted' &&
        sAccDone.value.acceptance.role === 'buyer' &&
        typeof sAccDone.value.acceptance.label === 'string' &&
        sAccDone.value.acceptance.label.length > 0,
      true,
      `${tag}: D1-81 seller receives D1 v2 accept with non-null label`,
    );

    // acceptanceStatus both-verified: display, accept, fund + D1-71 asymmetric MIN vs MAX FUNDING_SAFETY_MARGIN_SECONDS boundary!
    const stBothDisp = await w.seller.ex.acceptanceStatus(id, 'display');
    assert.equal(stBothDisp.ok && stBothDisp.value.state === 'both-verified' && stBothDisp.value.label === BOTH_VERIFIED_LABEL && stBothDisp.value.economicPreparationAllowed === false, true, `${tag}: both-verified display returns BOTH_VERIFIED_LABEL`);
    const stFundOk = await w.seller.ex.acceptanceStatus(id, 'fund');
    assert.equal(stFundOk.ok && stFundOk.value.state === 'both-verified', true, `${tag}: fund status passes when min margin > FUNDING_SAFETY_MARGIN_SECONDS`);

    // D1-71 unshadowed: seller deadline (BASE_NOW+5000) > buyer deadline (BASE_NOW+1200). At buyerDeadline - margin, MIN fails while MAX still has >3800s!
    const buyerEffDeadline = Number(stFundOk.value.buyer.effectiveNotAfterSeconds);
    const sellerEffDeadline = Number(stFundOk.value.seller.effectiveNotAfterSeconds);
    assert.equal(buyerEffDeadline < sellerEffDeadline, true, `${tag}: D1-71 buyer deadline strictly earlier than seller deadline`);
    w.clock.now = buyerEffDeadline - FUNDING_SAFETY_MARGIN_SECONDS;
    const stMarginEq = await w.seller.ex.acceptanceStatus(id, 'fund');
    assert.equal(stMarginEq.ok === false && stMarginEq.code === 'EXPIRED' && stMarginEq.reason === 'funding-margin', true, `${tag}: D1-71 fund status uses MIN deadline at exact FUNDING_SAFETY_MARGIN_SECONDS`);
    w.clock.now = buyerEffDeadline - FUNDING_SAFETY_MARGIN_SECONDS - 1;
    assert.equal((await w.seller.ex.acceptanceStatus(id, 'fund')).ok, true, `${tag}: D1-71 fund status at min-margin+1 succeeds`);
    w.clock.now = BASE_NOW;

    // Display maps verifier EXPIRED -> state 'expired', other refusal -> state 'invalid' (label null)!
    w.seller.ports.verifyRefuse = { ok: false, code: 'EXPIRED' };
    const stExp = await w.seller.ex.acceptanceStatus(id, 'display');
    assert.equal(stExp.ok && stExp.value.state === 'expired' && stExp.value.refusal === 'EXPIRED' && stExp.value.label === null, true, `${tag}: display maps verifier EXPIRED -> state expired`);
    assert.equal((await w.seller.ex.acceptanceStatus(id, 'fund')).code, 'EXPIRED', `${tag}: fund propagates verifier EXPIRED`);
    w.seller.ports.verifyRefuse = { ok: false, code: 'UNAVAILABLE' };
    const stInv = await w.seller.ex.acceptanceStatus(id, 'display');
    assert.equal(stInv.ok && stInv.value.state === 'invalid' && stInv.value.refusal === 'UNAVAILABLE' && stInv.value.label === null, true, `${tag}: display maps verifier UNAVAILABLE -> state invalid`);
    w.seller.ports.verifyRefuse = null;

    // Replay status port failure on 1st AND 2nd (D1-86!) tombstone check in acceptanceStatus!
    w.seller.ports.statusThrow = true;
    const stFail1 = await w.seller.ex.acceptanceStatus(id, 'display');
    assert.equal(stFail1.ok && stFail1.value.state === 'invalid' && stFail1.value.refusal === 'UNAVAILABLE', true, `${tag}: display maps 1st status throw -> invalid`);
    assert.equal((await w.seller.ex.acceptanceStatus(id, 'fund')).code, 'ACCEPTANCE_UNAVAILABLE', `${tag}: fund maps 1st status throw -> ACCEPTANCE_UNAVAILABLE`);
    w.seller.ports.statusThrow = false;

    let statusCallIdx = 0;
    w.seller.ports.statusOverride = () => (++statusCallIdx === 2 ? { ok: true, value: { tombstoned: true } } : undefined);
    const stTomb2 = await w.seller.ex.acceptanceStatus(id, 'display');
    assert.equal(stTomb2.ok && stTomb2.value.state === 'withdrawn' && stTomb2.value.refusal === 'TOMBSTONED', true, `${tag}: 2nd tombstone re-read detects late withdrawal on display`);
    statusCallIdx = 0;
    assert.equal((await w.seller.ex.acceptanceStatus(id, 'fund')).code, 'TOMBSTONED', `${tag}: 2nd tombstone re-read detects late withdrawal on fund`);
    // D1-86: 2nd status() error MUST fail closed (NOT treat as tombstoned=false / authorize funding)!
    statusCallIdx = 0;
    w.seller.ports.statusOverride = () => (++statusCallIdx === 2 ? { ok: false, code: 'UNAVAILABLE' } : undefined);
    const stErr2Disp = await w.seller.ex.acceptanceStatus(id, 'display');
    assert.equal(stErr2Disp.ok && stErr2Disp.value.state === 'invalid' && stErr2Disp.value.refusal === 'UNAVAILABLE' && stErr2Disp.value.label === null, true, `${tag}: D1-86 2nd status() error on display -> invalid`);
    statusCallIdx = 0;
    assert.equal((await w.seller.ex.acceptanceStatus(id, 'fund')).code, 'ACCEPTANCE_UNAVAILABLE', `${tag}: D1-86 2nd status() error on fund -> ACCEPTANCE_UNAVAILABLE`);
    w.seller.ports.statusOverride = null;
  } finally {
    w.close();
  }

  // 3. Durable tombstones on reject/cancel, D1-07 selected priority, D1-09 withdrawn=true with offered state, D1-24/25/26, D1-66/68/77/80/85/87!
  const wTomb = await createWorld(rng, { d1: true });
  try {
    const take = await wTomb.buyer.ex.take(wTomb.key, SET.terms.buyer, wTomb.buyer.secret);
    const id = take.value.sessionId;
    await wTomb.seller.ex.receive(take.value.recipientWrap, wTomb.seller.secret);
    // D1-07: selected seller has replayScope.priority === true!
    wTomb.seller.ex.select(id);
    const bytes = makeTermsBytes();
    const sStmt = await wTomb.seller.ex.acceptanceStatement(id, bytes, String(BASE_NOW + 5000));
    const off = await wTomb.seller.ex.offerWithAcceptance(id, bytes, makeWire(sStmt.value), wTomb.seller.secret);
    assert.equal(wTomb.seller.ports.calls.filter(c => c.port === 'admit').at(-1).scope.priority, true, `${tag}: D1-07 selected seller replayScope has priority=true`);
    await wTomb.buyer.ex.receive(off.value.recipientWrap, wTomb.buyer.secret);
    const bStmt = await wTomb.buyer.ex.acceptanceStatement(id, bytes, String(BASE_NOW + 5000));
    const acc = await wTomb.buyer.ex.acceptWithAcceptance(id, bytes, makeWire(bStmt.value), wTomb.buyer.secret);
    assert.equal(acc.ok, true, `${tag}: buyer produces v2 accept for race test`);

    // Pause seller's verify on incoming v2 accept, then seller cancels (holding tombstone in flight so withdrawing > 0)!
    const enteredVerify = deferred();
    const holdVerify = deferred();
    const origV = wTomb.seller.ports.verifier.verify;
    wTomb.seller.ports.verifier.verify = async (req, sig) => {
      enteredVerify.resolve();
      await holdVerify.promise;
      return origV(req, sig);
    };
    const tombEntered = deferred();
    const tombHold = deferred();
    const origTomb = wTomb.seller.ports.replay.tombstone;
    wTomb.seller.ports.replay.tombstone = async (th, sc) => {
      tombEntered.resolve();
      await tombHold.promise;
      return origTomb(th, sc);
    };

    const incomingAcc = wTomb.seller.ex.receive(acc.value.recipientWrap, wTomb.seller.secret);
    await enteredVerify.promise;
    // Cancel is NOT blocked by exclusive(), starts tombstone write (withdrawing=1)!
    const sellerCancel = wTomb.seller.ex.cancel(id, 'withdrawn', wTomb.seller.secret);
    await tombEntered.promise;
    // Let incomingAcc finish verify while sellerCancel's tombstone is STILL in flight!
    wTomb.seller.ports.verifier.verify = origV;
    holdVerify.resolve();
    const raceRes = await incomingAcc;
    assert.equal(raceRes.ok === false && raceRes.code === 'TOMBSTONED', true, `${tag}: racing local cancel wins over incoming v2 accept -> TOMBSTONED`);
    assert.equal(wTomb.seller.ex.session(id).state, 'offered', `${tag}: state never became accepted during race`);

    // D1-25: while sellerCancel's tombstone is STILL in flight (s.withdrawing=1), a fresh v2 accept refuses TOMBSTONED BEFORE calling status/verify/admit!
    const callsBeforeD25 = wTomb.seller.ports.calls.length;
    const dupAccWrap = await craftWrap(
      wTomb.buyer,
      wTomb.seller.pub,
      encodeEnvelopeV2({
        v: 2, type: 'terms-accept', ad: wTomb.address, orderId: wTomb.orderId, sender: wTomb.buyer.pub, recipient: wTomb.seller.pub,
        nonce: take.value.rumorId, expiresAtSeconds: String(BASE_NOW + 600), termsHash: sStmt.value.termsHash,
        body: { revision: '1', acceptance: makeWire(bStmt.value) },
      }),
      envelopeTags({ recipient: wTomb.seller.pub, ad: wTomb.address, termsHash: sStmt.value.termsHash }),
      BASE_NOW + 1,
    );
    assert.equal((await wTomb.seller.ex.receive(dupAccWrap, wTomb.seller.secret)).code, 'TOMBSTONED', `${tag}: D1-25 incoming v2 accept while withdrawing -> TOMBSTONED`);
    assert.equal(wTomb.seller.ports.calls.length, callsBeforeD25, `${tag}: D1-25 refused before any replay/verifier port calls`);

    // Complete tombstone -> cancel commits!
    wTomb.seller.ports.replay.tombstone = origTomb;
    tombHold.resolve();
    const cancelRes = await sellerCancel;
    assert.equal(cancelRes.ok && cancelRes.value.state === 'cancelled', true, `${tag}: seller cancel finishes after tombstone lands`);
    assert.equal(wTomb.seller.ports.tombstones.has(sStmt.value.termsHash), true, `${tag}: termsHash durably tombstoned`);

    // Status on cancelled session -> display 'withdrawn', accept/fund 'TOMBSTONED'!
    const stCanDisp = await wTomb.seller.ex.acceptanceStatus(id, 'display');
    assert.equal(stCanDisp.ok && stCanDisp.value.state === 'withdrawn' && stCanDisp.value.label === null, true, `${tag}: cancelled D1 display -> withdrawn`);
    assert.equal((await wTomb.seller.ex.acceptanceStatus(id, 'accept')).code, 'TOMBSTONED', `${tag}: cancelled D1 accept -> TOMBSTONED`);
  } finally {
    wTomb.close();
  }

  // D1-77 (incoming post-offer receive(cancel) tombstones termsHash), D1-09 (s.withdrawn===true while s.state==='offered'), D1-24 (receiveStatement withinHorizon), D1-26 (receiveStatement tombstoned 0-verify)!
  const wRecvD1 = await createWorld(rng, { d1: true, adTtl: 3600 });
  try {
    const t = await wRecvD1.buyer.ex.take(wRecvD1.key, SET.terms.buyer, wRecvD1.buyer.secret);
    const id = t.value.sessionId;
    await wRecvD1.seller.ex.receive(t.value.recipientWrap, wRecvD1.seller.secret);
    const bytes = makeTermsBytes({ acceptBeforeSeconds: String(BASE_NOW + 5000) });
    const sSt = await wRecvD1.seller.ex.acceptanceStatement(id, bytes, String(BASE_NOW + 5000));
    const off = await wRecvD1.seller.ex.offerWithAcceptance(id, bytes, makeWire(sSt.value), wRecvD1.seller.secret);
    // D1-26: pre-tombstone termsHash on buyer BEFORE receiving v2 offer -> refused TOMBSTONED with 0 verify calls!
    wRecvD1.buyer.ports.tombstones.add(sSt.value.termsHash);
    const bVerifyBefore26 = wRecvD1.buyer.ports.calls.filter(c => c.port === 'verify').length;
    assert.equal((await wRecvD1.buyer.ex.receive(off.value.recipientWrap, wRecvD1.buyer.secret)).code, 'TOMBSTONED', `${tag}: D1-26 incoming v2 offer for tombstoned terms -> TOMBSTONED`);
    assert.equal(wRecvD1.buyer.ports.calls.filter(c => c.port === 'verify').length, bVerifyBefore26, `${tag}: D1-26 tombstoned incoming offer never calls verifier.verify`);
    wRecvD1.buyer.ports.tombstones.delete(sSt.value.termsHash);
    assert.equal((await wRecvD1.buyer.ex.receive(off.value.recipientWrap, wRecvD1.buyer.secret)).ok, true, `${tag}: buyer receives offer once tombstone cleared`);

    // D1-77: buyer cancels post-offer, seller receives cancel -> seller durably tombstones termsHash!
    const bCan = await wRecvD1.buyer.ex.cancel(id, 'declined', wRecvD1.buyer.secret);
    assert.equal(bCan.ok && bCan.value.state === 'cancelled', true, `${tag}: D1-77 buyer cancels offered session`);
    const sRecvCan = await wRecvD1.seller.ex.receive(bCan.value.recipientWrap, wRecvD1.seller.secret);
    assert.equal(sRecvCan.ok && sRecvCan.value.state === 'cancelled' && wRecvD1.seller.ports.tombstones.has(sSt.value.termsHash), true, `${tag}: D1-77 incoming post-offer cancel durably tombstones termsHash on seller`);
  } finally {
    wRecvD1.close();
  }

  // D1-24: incoming v2 offer whose acceptBeforeSeconds > buyerNow + MAX_PEER_ACCEPT_HORIZON_SECONDS -> LIMIT_EXCEEDED accept-horizon!
  const clockS24 = { now: BASE_NOW + 100 };
  const clockB24 = { now: BASE_NOW };
  const seller24 = await makeParty(rng);
  const buyer24 = await makeParty(rng);
  const order24 = randHex(rng, 32);
  const portsS24 = makeFakePorts();
  const portsB24 = makeFakePorts();
  const bookS24 = createOrderBook({ nowSeconds: () => clockS24.now, verifier: seller24.crypto });
  const bookB24 = createOrderBook({ nowSeconds: () => clockB24.now, verifier: buyer24.crypto });
  const ad24 = await createAdEvent(seller24.crypto, {
    app: 'p2p-offramp', v: 1, orderId: order24, revision: 1, networkId: 'eip155:31337', assetId: 'native',
    amountMin: '1000000000000000000', amountMax: '2000000000000000000', currency: 'USD', railClass: 'bank-transfer',
    expiresAtSeconds: String(BASE_NOW + 3600), maker: seller24.pub,
  }, BASE_NOW);
  bookS24.ingest(ad24);
  bookB24.ingest(ad24);
  const exS24 = createTermsExchange({
    provider: PROVIDER, selfPublicKey: seller24.pub, ads: bookS24, registry: REGISTRY, hashTerms, now: () => clockS24.now, sha256: nodeSha256,
    peerAcceptance: { verifier: portsS24.verifier, replay: portsS24.replay },
  });
  const exB24 = createTermsExchange({
    provider: PROVIDER, selfPublicKey: buyer24.pub, ads: bookB24, registry: REGISTRY, hashTerms, now: () => clockB24.now, sha256: nodeSha256,
    peerAcceptance: { verifier: portsB24.verifier, replay: portsB24.replay },
  });
  try {
    const t24 = await exB24.take(adBookKey(seller24.pub, order24), SET.terms.buyer, buyer24.secret);
    await exS24.receive(t24.value.recipientWrap, seller24.secret);
    const farB24 = makeTermsBytes({ orderId: order24, acceptBeforeSeconds: String(BASE_NOW + MAX_PEER_ACCEPT_HORIZON_SECONDS + 50), escrowExpirySeconds: String(BASE_NOW + MAX_PEER_ACCEPT_HORIZON_SECONDS + 86_400) });
    const st24 = await exS24.acceptanceStatement(t24.value.sessionId, farB24, String(BASE_NOW + 5000));
    const off24 = await exS24.offerWithAcceptance(t24.value.sessionId, farB24, makeWire(st24.value), seller24.secret);
    assert.equal(off24.ok, true, `${tag}: D1-24 seller offers valid terms at clock+100`);
    const recv24 = await exB24.receive(off24.value.recipientWrap, buyer24.secret);
    assert.equal(recv24.ok === false && recv24.code === 'LIMIT_EXCEEDED' && recv24.reason === 'accept-horizon', true, `${tag}: D1-24 receiveStatement rejects acceptBefore beyond buyer horizon`);
  } finally {
    exS24.close();
    exB24.close();
  }

  // D1-09 (s.withdrawn===true while s.state==='offered'), D1-66 (acceptWithAcceptance tombstoned 0-verify), D1-68 (acceptWithAcceptance post-admit cancel race), D1-85 (acceptWithAcceptance pre-check EXPIRED 0-ports), D1-87 (acceptanceStatus purged mid-2nd-status)!
  const wAccD1 = await createWorld(rng, { d1: true, adTtl: 3600 });
  try {
    const t = await wAccD1.buyer.ex.take(wAccD1.key, SET.terms.buyer, wAccD1.buyer.secret);
    const id = t.value.sessionId;
    await wAccD1.seller.ex.receive(t.value.recipientWrap, wAccD1.seller.secret);
    const bytes = makeTermsBytes({ acceptBeforeSeconds: String(BASE_NOW + 2000) });
    const sSt = await wAccD1.seller.ex.acceptanceStatement(id, bytes, String(BASE_NOW + 2000));
    const off = await wAccD1.seller.ex.offerWithAcceptance(id, bytes, makeWire(sSt.value), wAccD1.seller.secret);
    await wAccD1.buyer.ex.receive(off.value.recipientWrap, wAccD1.buyer.secret);
    const bSt = await wAccD1.buyer.ex.acceptanceStatement(id, bytes, String(BASE_NOW + 2000));

    // D1-85: acceptWithAcceptance at acceptBeforeSeconds <= now < adExpires returns EXPIRED with 0 status/verify port calls!
    wAccD1.clock.now = BASE_NOW + 2000;
    const portCalls85 = wAccD1.buyer.ports.calls.length;
    assert.equal((await wAccD1.buyer.ex.acceptWithAcceptance(id, bytes, makeWire(bSt.value), wAccD1.buyer.secret)).code, 'EXPIRED', `${tag}: D1-85 acceptWithAcceptance pre-check EXPIRED`);
    assert.equal(wAccD1.buyer.ports.calls.length, portCalls85, `${tag}: D1-85 acceptWithAcceptance EXPIRED issues 0 port calls`);
    wAccD1.clock.now = BASE_NOW;

    // D1-66: durably tombstoned termsHash refuses acceptWithAcceptance BEFORE verifier.verify!
    wAccD1.buyer.ports.tombstones.add(sSt.value.termsHash);
    const verifyBefore66 = wAccD1.buyer.ports.calls.filter(c => c.port === 'verify').length;
    assert.equal((await wAccD1.buyer.ex.acceptWithAcceptance(id, bytes, makeWire(bSt.value), wAccD1.buyer.secret)).code, 'TOMBSTONED', `${tag}: D1-66 acceptWithAcceptance tombstoned -> TOMBSTONED`);
    assert.equal(wAccD1.buyer.ports.calls.filter(c => c.port === 'verify').length, verifyBefore66, `${tag}: D1-66 refused before verifier.verify`);
    wAccD1.buyer.ports.tombstones.delete(sSt.value.termsHash);

    // D1-09: tombstone succeeds (s.withdrawn=true, s.withdrawing=0) yet clock advances past envelope expires so readyToCommit fails -> s.state STAYS 'offered', YET withdrawnLocally(s) blocks acceptanceStatus!
    const origSTomb = wAccD1.seller.ports.replay.tombstone;
    wAccD1.seller.ports.replay.tombstone = async (th, sc) => {
      const out = await origSTomb(th, sc);
      wAccD1.clock.now = BASE_NOW + 1000; // causes post-tombstone readyToCommit to return EXPIRED!
      return out;
    };
    assert.equal((await wAccD1.seller.ex.cancel(id, 'withdrawn', wAccD1.seller.secret)).code, 'EXPIRED', `${tag}: D1-09 cancel fails readyToCommit after tombstone succeeded`);
    wAccD1.seller.ports.replay.tombstone = origSTomb;
    wAccD1.clock.now = BASE_NOW;
    // Clear replay store tombstone so ONLY s.withdrawn===true on the session detects withdrawal while s.state==='offered' and s.withdrawing===0!
    wAccD1.seller.ports.tombstones.clear();
    assert.equal(wAccD1.seller.ex.session(id).state, 'offered', `${tag}: D1-09 session state stayed offered`);
    assert.equal((await wAccD1.seller.ex.acceptanceStatus(id, 'accept')).code, 'TOMBSTONED', `${tag}: D1-09 s.withdrawn=true blocks acceptanceStatus even while state===offered`);

    // D1-68: buyer acceptWithAcceptance post-admit withdrawnLocally race (buyer cancels while acceptWithAcceptance awaits buyer verify)!
    const bEntV = deferred();
    const bHoldV = deferred();
    const origBV = wAccD1.buyer.ports.verifier.verify;
    wAccD1.buyer.ports.verifier.verify = async (req, sig) => {
      if (req.role === 'buyer') {
        bEntV.resolve();
        await bHoldV.promise;
      }
      return origBV(req, sig);
    };
    const bTombEnt = deferred();
    const bTombHold = deferred();
    const origBTomb = wAccD1.buyer.ports.replay.tombstone;
    wAccD1.buyer.ports.replay.tombstone = async (th, sc) => {
      bTombEnt.resolve();
      await bTombHold.promise;
      return origBTomb(th, sc);
    };
    const accRace = wAccD1.buyer.ex.acceptWithAcceptance(id, bytes, makeWire(bSt.value), wAccD1.buyer.secret);
    await bEntV.promise;
    const buyCancelRace = wAccD1.buyer.ex.cancel(id, 'declined', wAccD1.buyer.secret);
    await bTombEnt.promise;
    wAccD1.buyer.ports.verifier.verify = origBV;
    bHoldV.resolve();
    const accRaceRes = await accRace;
    assert.equal(accRaceRes.ok === false && accRaceRes.code === 'TOMBSTONED', true, `${tag}: D1-68 acceptWithAcceptance post-admit withdrawnLocally -> TOMBSTONED`);
    assert.equal(wAccD1.buyer.ex.session(id).state, 'offered', `${tag}: D1-68 buyer state did not become accepted`);
    wAccD1.buyer.ports.replay.tombstone = origBTomb;
    bTombHold.resolve();
    await buyCancelRace;
  } finally {
    wAccD1.close();
  }

  // D1-87: acceptanceStatus detects sessions.get(sessionId) !== s after 2nd tombstoned() await (session purged on adExpires)!
  const w87 = await createWorld(rng, { d1: true, adTtl: 100, sellerOpts: { maxSessions: 1, maxSessionsPerAd: 1, messageTtlSeconds: 60 }, buyerOpts: { messageTtlSeconds: 60 } });
  const order87B = randHex(rng, 32);
  const ad87B = await createAdEvent(w87.seller.crypto, {
    app: 'p2p-offramp', v: 1, orderId: order87B, revision: 1, networkId: 'eip155:31337', assetId: 'native',
    amountMin: '1000000000000000000', amountMax: '2000000000000000000', currency: 'USD', railClass: 'bank-transfer',
    expiresAtSeconds: String(BASE_NOW + 3600), maker: w87.seller.pub,
  }, BASE_NOW);
  w87.seller.book.ingest(ad87B);
  try {
    const t87 = await w87.buyer.ex.take(w87.key, SET.terms.buyer, w87.buyer.secret);
    const id87 = t87.value.sessionId;
    await w87.seller.ex.receive(t87.value.recipientWrap, w87.seller.secret);
    const b87 = makeTermsBytes();
    const st87 = await w87.seller.ex.acceptanceStatement(id87, b87, String(BASE_NOW + 5000));
    await w87.seller.ex.offerWithAcceptance(id87, b87, makeWire(st87.value), w87.seller.secret);
    const secondStatusEnt = deferred();
    const secondStatusHold = deferred();
    let stCalls87 = 0;
    const origStatus87 = w87.seller.ports.replay.status;
    w87.seller.ports.replay.status = async (th, sc) => {
      stCalls87++;
      if (stCalls87 === 2) {
        secondStatusEnt.resolve();
        await secondStatusHold.promise;
      }
      return origStatus87(th, sc);
    };
    const stInFlight87 = w87.seller.ex.acceptanceStatus(id87, 'accept');
    await secondStatusEnt.promise;
    // Advance past adExpires (100) and replay expiry (60) -> another buyer's take on ad87B purges id87 from sessions!
    w87.clock.now = BASE_NOW + 120;
    const env87B = {
      v: 1, type: 'take-request', ad: adAddress(w87.seller.pub, order87B), orderId: order87B, sender: w87.third.pub, recipient: w87.seller.pub,
      nonce: randHex(rng, 32), expiresAtSeconds: String(w87.clock.now + 60), termsHash: null, body: { buyerAddress: SET.terms.buyer, buyerMessagingKey: w87.third.pub },
    };
    const w87BWrap = await craftWrap(w87.third, w87.seller.pub, encodeEnvelope(env87B), envelopeTags(env87B), w87.clock.now);
    assert.equal((await w87.seller.ex.receive(w87BWrap, w87.seller.secret)).ok, true, `${tag}: D1-87 new take purges expired id87 during 2nd status await`);
    w87.seller.ports.replay.status = origStatus87;
    secondStatusHold.resolve();
    assert.equal((await stInFlight87).code, 'OUT_OF_ORDER', `${tag}: D1-87 acceptanceStatus rejects purged session after 2nd status -> OUT_OF_ORDER`);
  } finally {
    w87.close();
  }

  // NEW-13: acceptanceStatus L995 detects sessions.get(sessionId) !== s immediately after verifyStatement (BEFORE 2nd tombstoned() status call -> OUT_OF_ORDER, not withdrawn)!
  const wNew13 = await createWorld(rng, { d1: true, adTtl: 100, sellerOpts: { maxSessions: 1, maxSessionsPerAd: 1, messageTtlSeconds: 60 }, buyerOpts: { messageTtlSeconds: 60 } });
  const order13B = randHex(rng, 32);
  const ad13B = await createAdEvent(wNew13.seller.crypto, {
    app: 'p2p-offramp', v: 1, orderId: order13B, revision: 1, networkId: 'eip155:31337', assetId: 'native',
    amountMin: '1000000000000000000', amountMax: '2000000000000000000', currency: 'USD', railClass: 'bank-transfer',
    expiresAtSeconds: String(BASE_NOW + 3600), maker: wNew13.seller.pub,
  }, BASE_NOW);
  wNew13.seller.book.ingest(ad13B);
  try {
    const t13 = await wNew13.buyer.ex.take(wNew13.key, SET.terms.buyer, wNew13.buyer.secret);
    const id13 = t13.value.sessionId;
    await wNew13.seller.ex.receive(t13.value.recipientWrap, wNew13.seller.secret);
    const b13 = makeTermsBytes();
    const st13 = await wNew13.seller.ex.acceptanceStatement(id13, b13, String(BASE_NOW + 5000));
    await wNew13.seller.ex.offerWithAcceptance(id13, b13, makeWire(st13.value), wNew13.seller.secret);
    const vEnt13 = deferred();
    const vHold13 = deferred();
    const origV13 = wNew13.seller.ports.verifier.verify;
    wNew13.seller.ports.verifier.verify = async (req, sig) => {
      vEnt13.resolve();
      await vHold13.promise;
      return origV13(req, sig);
    };
    const stInFlight13 = wNew13.seller.ex.acceptanceStatus(id13, 'display');
    await vEnt13.promise;
    wNew13.clock.now = BASE_NOW + 120;
    const env13B = {
      v: 1, type: 'take-request', ad: adAddress(wNew13.seller.pub, order13B), orderId: order13B, sender: wNew13.third.pub, recipient: wNew13.seller.pub,
      nonce: randHex(rng, 32), expiresAtSeconds: String(wNew13.clock.now + 60), termsHash: null, body: { buyerAddress: SET.terms.buyer, buyerMessagingKey: wNew13.third.pub },
    };
    const w13BWrap = await craftWrap(wNew13.third, wNew13.seller.pub, encodeEnvelope(env13B), envelopeTags(env13B), wNew13.clock.now);
    assert.equal((await wNew13.seller.ex.receive(w13BWrap, wNew13.seller.secret)).ok, true, `${tag}: NEW-13 new take purges expired id13 during verifyStatement`);
    assert.equal(wNew13.seller.ex.session(id13), null, `${tag}: NEW-13 id13 evicted from sessions map`);
    wNew13.seller.ports.tombstones.add(st13.value.termsHash);
    const statusCallsBefore13 = wNew13.seller.ports.calls.filter(c => c.port === 'status').length;
    wNew13.seller.ports.verifier.verify = origV13;
    vHold13.resolve();
    const res13 = await stInFlight13;
    assert.equal(res13.ok === false && res13.code === 'OUT_OF_ORDER', true, `${tag}: NEW-13 purged session after verifyStatement returns OUT_OF_ORDER (not withdrawn)`);
    assert.equal(wNew13.seller.ports.calls.filter(c => c.port === 'status').length, statusCallsBefore13, `${tag}: NEW-13 L995 returns before issuing 2nd replay.status call`);
  } finally {
    wNew13.close();
  }

  // Tombstone failure prevents reject state transition & D1-80 restores s.withdrawing=0; tombstoned terms refused BEFORE verifier.verify!
  const wRej = await createWorld(rng, { d1: true });
  try {
    const take = await wRej.buyer.ex.take(wRej.key, SET.terms.buyer, wRej.buyer.secret);
    const id = take.value.sessionId;
    await wRej.seller.ex.receive(take.value.recipientWrap, wRej.seller.secret);
    const bytes = makeTermsBytes();
    const sStmt = await wRej.seller.ex.acceptanceStatement(id, bytes, String(BASE_NOW + 5000));
    const off = await wRej.seller.ex.offerWithAcceptance(id, bytes, makeWire(sStmt.value), wRej.seller.secret);
    await wRej.buyer.ex.receive(off.value.recipientWrap, wRej.buyer.secret);
    // If tombstone port refuses, buyer reject fails, session stays 'offered', AND D1-80 finally decrements s.withdrawing back to 0!
    wRej.buyer.ports.tombstoneRefuse = { ok: false, code: 'UNAVAILABLE' };
    assert.equal((await wRej.buyer.ex.reject(id, 'declined', wRej.buyer.secret)).code, 'ACCEPTANCE_UNAVAILABLE', `${tag}: tombstone failure blocks reject`);
    assert.equal(wRej.buyer.ex.session(id).state, 'offered', `${tag}: session stays offered after tombstone failure`);
    wRej.buyer.ports.tombstoneRefuse = null;
    const stAfterTombFail = await wRej.buyer.ex.acceptanceStatus(id, 'display');
    assert.equal(stAfterTombFail.ok && stAfterTombFail.value.state === 'seller-verified', true, `${tag}: D1-80 failed tombstone finally decremented withdrawing back to 0`);
    const rejOk = await wRej.buyer.ex.reject(id, 'declined', wRej.buyer.secret);
    assert.equal(rejOk.ok && rejOk.value.state === 'rejected', true, `${tag}: reject succeeds once tombstone works`);
    // Seller receives reject -> durably tombstones termsHash!
    const sRej = await wRej.seller.ex.receive(rejOk.value.recipientWrap, wRej.seller.secret);
    assert.equal(sRej.ok && sRej.value.state === 'rejected' && wRej.seller.ports.tombstones.has(sStmt.value.termsHash), true, `${tag}: seller tombstones termsHash on incoming reject`);

    // New take on same ad: re-offering tombstoned termsHash refused TOMBSTONED with 0 verifier.verify calls!
    const t2 = await wRej.buyer.ex.take(wRej.key, SET.terms.buyer, wRej.buyer.secret);
    await wRej.seller.ex.receive(t2.value.recipientWrap, wRej.seller.secret);
    const sStmt2 = await wRej.seller.ex.acceptanceStatement(t2.value.sessionId, bytes, String(BASE_NOW + 5000));
    const verifyCountBefore = wRej.seller.ports.calls.filter(c => c.port === 'verify').length;
    assert.equal((await wRej.seller.ex.offerWithAcceptance(t2.value.sessionId, bytes, makeWire(sStmt2.value), wRej.seller.secret)).code, 'TOMBSTONED', `${tag}: re-offering tombstoned termsHash -> TOMBSTONED`);
    assert.equal(wRej.seller.ports.calls.filter(c => c.port === 'verify').length, verifyCountBefore, `${tag}: tombstoned terms refused BEFORE verifier.verify`);
  } finally {
    wRej.close();
  }
});

// ============================================================================
// TEST 5: checkpoint() & restoreCheckpoint() Complete Recovery Matrix (L552-718)
// ============================================================================
test('PBT: createTermsExchange checkpoint() and restoreCheckpoint() recovery, placeholder, legacy & refusal matrix', async () => {
  const seed = 0x51a7e005;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=exchange-restore`;

  const w = await createWorld(rng, { d1: true });
  try {
    // 1. checkpoint() refuses before accepted, succeeds for BOTH seller (selected=true) and buyer (selected=false) after accepted!
    const take = await w.buyer.ex.take(w.key, SET.terms.buyer, w.buyer.secret);
    const id = take.value.sessionId;
    await w.seller.ex.receive(take.value.recipientWrap, w.seller.secret);
    assert.equal(w.seller.ex.checkpoint('missing').code, 'UNKNOWN_SESSION', `${tag}: unknown checkpoint -> UNKNOWN_SESSION`);
    assert.equal(w.seller.ex.checkpoint(id).code, 'OUT_OF_ORDER', `${tag}: checkpoint in taken -> OUT_OF_ORDER`);
    w.seller.ex.select(id);
    const bytes = makeTermsBytes();
    const sStmt = await w.seller.ex.acceptanceStatement(id, bytes, String(BASE_NOW + 5000));
    const offer = await w.seller.ex.offerWithAcceptance(id, bytes, makeWire(sStmt.value), w.seller.secret);
    assert.equal(w.seller.ex.checkpoint(id).code, 'OUT_OF_ORDER', `${tag}: checkpoint in offered -> OUT_OF_ORDER`);
    await w.buyer.ex.receive(offer.value.recipientWrap, w.buyer.secret);
    const bStmt = await w.buyer.ex.acceptanceStatement(id, bytes, String(BASE_NOW + 5000));
    const acc = await w.buyer.ex.acceptWithAcceptance(id, bytes, makeWire(bStmt.value), w.buyer.secret);
    await w.seller.ex.receive(acc.value.recipientWrap, w.seller.secret);

    const sellerCp = w.seller.ex.checkpoint(id);
    const buyerCp = w.buyer.ex.checkpoint(id);
    assert.equal(sellerCp.ok && sellerCp.value.session.role === 'seller' && sellerCp.value.session.selected === true, true, `${tag}: seller checkpoint captured`);
    assert.equal(buyerCp.ok && buyerCp.value.session.role === 'buyer' && buyerCp.value.session.selected === false, true, `${tag}: buyer checkpoint captured`);

    // 2. Restore into fresh seller & buyer exchanges (using same durable replay store) even AFTER transport envelopes expired!
    const makeFresh = (who, ports, extraOpts = {}) => {
      const book = createOrderBook({ nowSeconds: () => w.clock.now, verifier: who.crypto });
      book.ingest(w.ad);
      return createTermsExchange({
        provider: PROVIDER, selfPublicKey: who.pub, ads: book, registry: REGISTRY, hashTerms, now: () => w.clock.now, sha256: nodeSha256,
        peerAcceptance: { verifier: ports.verifier, replay: ports.replay }, ...extraOpts,
      });
    };

    // Advance past envelope TTL (BASE_NOW + 900 -> BASE_NOW + 1000) while still before acceptBeforeSeconds (1_700_000_000)!
    w.clock.now = BASE_NOW + 1000;
    const freshSeller = makeFresh(w.seller, w.seller.ports);
    const freshBuyer = makeFresh(w.buyer, w.buyer.ports);
    try {
      const restS = await freshSeller.restoreCheckpoint(sellerCp.value, w.seller.secret);
      assert.equal(restS.ok && restS.value.state === 'accepted' && restS.value.id === id && restS.value.selected === true && restS.value.terms.hash === sStmt.value.termsHash, true, `${tag}: fresh seller restores expired-envelope checkpoint`);
      assert.equal(freshSeller.replayIdCount, 0, `${tag}: expired envelope rumorIds not added to replay memory`);
      assert.deepEqual(freshSeller.checkpoint(id).value, sellerCp.value, `${tag}: re-exported checkpoint matches original`);

      // Idempotent restore onto SAME accepted session succeeds!
      const restIdem = await freshSeller.restoreCheckpoint(sellerCp.value, w.seller.secret);
      assert.equal(restIdem.ok && restIdem.value.id === id, true, `${tag}: idempotent restore onto same accepted session succeeds`);

      const restB = await freshBuyer.restoreCheckpoint(buyerCp.value, w.buyer.secret);
      assert.equal(restB.ok && restB.value.state === 'accepted' && restB.value.role === 'buyer', true, `${tag}: fresh buyer restores checkpoint`);

      // acceptanceStatus('fund') works on restored session!
      const stFund = await freshSeller.acceptanceStatus(id, 'fund');
      assert.equal(stFund.ok && stFund.value.state === 'both-verified', true, `${tag}: restored session passes acceptanceStatus(fund)`);
    } finally {
      freshSeller.close();
      freshBuyer.close();
    }

    // 3. replacePlaceholder: redelivered take-request created 'taken' placeholder -> restoreCheckpoint replaces it cleanly!
    w.clock.now = BASE_NOW + 50;
    const placeholderSeller = makeFresh(w.seller, w.seller.ports);
    try {
      assert.equal((await placeholderSeller.receive(take.value.recipientWrap, w.seller.secret)).ok, true, `${tag}: redelivered take creates taken placeholder`);
      assert.equal(placeholderSeller.session(id).state, 'taken', `${tag}: placeholder in taken state`);
      const repRes = await placeholderSeller.restoreCheckpoint(sellerCp.value, w.seller.secret);
      assert.equal(repRes.ok && repRes.value.state === 'accepted' && repRes.value.selected === true, true, `${tag}: restoreCheckpoint replaces compatible taken placeholder`);
      assert.equal(placeholderSeller.replayIdCount, 3, `${tag}: live offer & accept rumorIds recorded alongside take rumorId`);
    } finally {
      placeholderSeller.close();
    }

    // 4. Legacy checkpoint (id === pairId, LEGACY_EXCHANGE_TOPIC tags) restores cleanly!
    const pairId = sessionIdFor(w.address, w.buyer.pub);
    const legNonce = randHex(rng, 32);
    const legOfferEnv = {
      v: 2, type: 'terms-offer', ad: w.address, orderId: w.orderId, sender: w.seller.pub, recipient: w.buyer.pub,
      nonce: legNonce, expiresAtSeconds: String(BASE_NOW + 900), termsHash: sStmt.value.termsHash,
      body: { terms: new TextDecoder().decode(bytes), acceptance: makeWire(sStmt.value) },
    };
    const legAcceptEnv = {
      v: 2, type: 'terms-accept', ad: w.address, orderId: w.orderId, sender: w.buyer.pub, recipient: w.seller.pub,
      nonce: legNonce, expiresAtSeconds: String(BASE_NOW + 900), termsHash: sStmt.value.termsHash,
      body: { revision: '1', acceptance: makeWire(bStmt.value) },
    };
    const legOfferWrap = await craftWrap(w.seller, w.seller.pub, encodeEnvelopeV2(legOfferEnv), envelopeTags(legOfferEnv, LEGACY_EXCHANGE_TOPIC), BASE_NOW);
    const legAcceptWrap = await craftWrap(w.buyer, w.seller.pub, encodeEnvelopeV2(legAcceptEnv), envelopeTags(legAcceptEnv, LEGACY_EXCHANGE_TOPIC), BASE_NOW);
    const legacyCp = {
      format: EXCHANGE_CHECKPOINT_FORMAT,
      session: { ...sellerCp.value.session, id: pairId },
      history: [
        { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: legOfferWrap },
        { type: 'terms-accept', admittedAtSeconds: BASE_NOW, wrap: legAcceptWrap },
      ],
    };
    const legacyEx = makeFresh(w.seller, w.seller.ports);
    try {
      const legRes = await legacyEx.restoreCheckpoint(legacyCp, w.seller.secret);
      assert.equal(legRes.ok && legRes.value.id === pairId && legRes.value.requestId === null && legRes.value.state === 'accepted', true, `${tag}: legacy checkpoint restores cleanly`);
    } finally {
      legacyEx.close();
    }

    // 5. D1-32 & D1-33: sibling conflicts (live selected, pinned, verifying) and stale evictable sibling replacement!
    w.clock.now = BASE_NOW + 50;
    const sibBuyerEx = makeFresh(w.buyer, w.buyer.ports);
    let sibTakeRes;
    try {
      sibTakeRes = await sibBuyerEx.take(w.key, SET.terms.buyer, w.buyer.secret);
    } finally {
      sibBuyerEx.close();
    }
    assert.equal(sibTakeRes.ok, true, `${tag}: D1-32 buyer creates sibling take req2`);
    const id2 = sibTakeRes.value.sessionId;
    assert.notEqual(id2, id, `${tag}: D1-32 req2 has distinct session id on same pair`);

    // 5a. Live selected sibling -> OUT_OF_ORDER!
    const sibSelEx = makeFresh(w.seller, w.seller.ports);
    try {
      assert.equal((await sibSelEx.receive(sibTakeRes.value.recipientWrap, w.seller.secret)).ok, true, `${tag}: D1-32 receive sibling take`);
      assert.equal(sibSelEx.select(id2).ok, true, `${tag}: D1-32 select sibling req2`);
      assert.equal((await sibSelEx.restoreCheckpoint(sellerCp.value, w.seller.secret)).code, 'OUT_OF_ORDER', `${tag}: D1-32 live selected sibling conflicts -> OUT_OF_ORDER`);
    } finally {
      sibSelEx.close();
    }

    // 5b. Unselected expired sibling with pins > 0 (cancel paused in provider.publicKey) -> OUT_OF_ORDER!
    let pkPauseEnter = null;
    let pkPauseHold = null;
    const pausedProvider = {
      ...PROVIDER,
      async publicKey(sk) {
        if (pkPauseEnter !== null) {
          const ent = pkPauseEnter;
          const hld = pkPauseHold;
          pkPauseEnter = null;
          pkPauseHold = null;
          ent.resolve();
          await hld.promise;
        }
        return PROVIDER.publicKey(sk);
      },
    };
    const sibShortBuyer = await createWorld(rng, { d1: true, adTtl: 3600, buyerOpts: { messageTtlSeconds: 30 }, sellerOpts: { messageTtlSeconds: 30 } });
    try {
      const doneSib = await runD1Accepted(sibShortBuyer, { selectSeller: true });
      assert.equal(doneSib.ok, true, `${tag}: D1-33 setup accepted checkpoint`);
      const sibCp = sibShortBuyer.seller.ex.checkpoint(doneSib.id);
      assert.equal(sibCp.ok, true, `${tag}: D1-33 capture checkpoint`);
      // Create a second take req2 on the SAME ad & buyer with 30s TTL:
      const t2BuyerBook = createOrderBook({ nowSeconds: () => sibShortBuyer.clock.now, verifier: sibShortBuyer.buyer.crypto });
      t2BuyerBook.ingest(sibShortBuyer.ad);
      const t2BuyerEx = createTermsExchange({
        provider: PROVIDER, selfPublicKey: sibShortBuyer.buyer.pub, ads: t2BuyerBook, registry: REGISTRY, hashTerms,
        now: () => sibShortBuyer.clock.now, sha256: nodeSha256, messageTtlSeconds: 30,
      });
      const makeSibSeller = (extraOpts = {}) => {
        const sb = createOrderBook({ nowSeconds: () => sibShortBuyer.clock.now, verifier: sibShortBuyer.seller.crypto });
        sb.ingest(sibShortBuyer.ad);
        return createTermsExchange({
          provider: PROVIDER, selfPublicKey: sibShortBuyer.seller.pub, ads: sb, registry: REGISTRY, hashTerms,
          now: () => sibShortBuyer.clock.now, sha256: nodeSha256,
          peerAcceptance: { verifier: sibShortBuyer.seller.ports.verifier, replay: sibShortBuyer.seller.ports.replay },
          ...extraOpts,
        });
      };
      try {
        const req2Take = await t2BuyerEx.take(sibShortBuyer.key, SET.terms.buyer, sibShortBuyer.buyer.secret);
        assert.equal(req2Take.ok, true, `${tag}: D1-33 buyer creates short-TTL req2`);
        const req2Id = req2Take.value.sessionId;

        // Subcase i: unselected req2 whose take expired (evictable=true) is evicted and replaced by restoreCheckpoint even with maxSessions=1!
        const sibEvictEx = makeSibSeller({ maxSessions: 1, maxSessionsPerAd: 1, messageTtlSeconds: 30 });
        try {
          assert.equal((await sibEvictEx.receive(req2Take.value.recipientWrap, sibShortBuyer.seller.secret)).ok, true, `${tag}: D1-33 admit req2 into maxSessions=1`);
          assert.equal(sibEvictEx.sessionCount, 1, `${tag}: D1-33 req2 occupies sole slot`);
          // Before expiry: holdsReplay(req2) === true -> conflicts -> OUT_OF_ORDER!
          assert.equal((await sibEvictEx.restoreCheckpoint(sibCp.value, sibShortBuyer.seller.secret)).code, 'OUT_OF_ORDER', `${tag}: D1-33 non-expired unselected sibling conflicts`);
          // Advance past 30s TTL: evictable(req2) === true -> restoreCheckpoint succeeds, deletes staleSibling req2, sessionCount stays 1!
          sibShortBuyer.clock.now = BASE_NOW + 35;
          const evictRes = await sibEvictEx.restoreCheckpoint(sibCp.value, sibShortBuyer.seller.secret);
          assert.equal(evictRes.ok && evictRes.value.id === doneSib.id && evictRes.value.state === 'accepted', true, `${tag}: D1-33 stale evictable sibling replaced by restoreCheckpoint`);
          assert.equal(sibEvictEx.session(req2Id), null, `${tag}: D1-33 stale sibling deleted from sessions`);
          assert.equal(sibEvictEx.sessionCount, 1, `${tag}: D1-33 sessionCount stays 1 after stale sibling replacement`);
        } finally {
          sibEvictEx.close();
        }

        // Subcase ii: evictable sibling with pins > 0 (cancel paused in publicKey) -> OUT_OF_ORDER!
        sibShortBuyer.clock.now = BASE_NOW;
        const sibPinEx = makeSibSeller({ provider: pausedProvider, messageTtlSeconds: 30 });
        try {
          assert.equal((await sibPinEx.receive(req2Take.value.recipientWrap, sibShortBuyer.seller.secret)).ok, true, `${tag}: D1-33 pins setup admit req2`);
          sibShortBuyer.clock.now = BASE_NOW + 35;
          const pinEnt = deferred();
          const pinHld = deferred();
          pkPauseEnter = pinEnt;
          pkPauseHold = pinHld;
          const pinCancel = sibPinEx.cancel(req2Id, 'withdrawn', sibShortBuyer.seller.secret);
          await pinEnt.promise;
          assert.equal((await sibPinEx.restoreCheckpoint(sibCp.value, sibShortBuyer.seller.secret)).code, 'OUT_OF_ORDER', `${tag}: D1-33 pinned evictable sibling conflicts -> OUT_OF_ORDER`);
          pinHld.resolve();
          assert.equal((await pinCancel).ok, true, `${tag}: D1-33 pinned cancel finishes`);
        } finally {
          pkPauseEnter = null;
          pkPauseHold = null;
          sibPinEx.close();
        }

        // Subcase iii: finished sibling (now >= adExpires) with verifying === true & pins === 0 -> OUT_OF_ORDER!
        sibShortBuyer.clock.now = BASE_NOW;
        const sibVerEx = makeSibSeller({ messageTtlSeconds: 30 });
        try {
          assert.equal((await sibVerEx.receive(req2Take.value.recipientWrap, sibShortBuyer.seller.secret)).ok, true, `${tag}: D1-33 verifying setup admit req2`);
          const bReq2 = makeTermsBytes({ orderId: sibShortBuyer.orderId, sellerNonce: randHex(rng, 32) });
          const stReq2 = await sibVerEx.acceptanceStatement(req2Id, bReq2, String(BASE_NOW + 5000));
          assert.equal(stReq2.ok, true, `${tag}: D1-33 req2 statement`);
          assert.equal((await sibVerEx.offerWithAcceptance(req2Id, bReq2, makeWire(stReq2.value), sibShortBuyer.seller.secret)).ok, true, `${tag}: D1-33 req2 offered`);
          // Advance past adExpires (3600) while before acceptBefore (5000) -> finished(req2, now) === true!
          sibShortBuyer.clock.now = BASE_NOW + 3601;
          const vEnt = deferred();
          const vHld = deferred();
          const origSibV = sibShortBuyer.seller.ports.verifier.verify;
          sibShortBuyer.seller.ports.verifier.verify = async (req, sig) => {
            vEnt.resolve();
            await vHld.promise;
            return origSibV(req, sig);
          };
          const inFlightSt = sibVerEx.acceptanceStatus(req2Id, 'display');
          await vEnt.promise;
          assert.equal((await sibVerEx.restoreCheckpoint(sibCp.value, sibShortBuyer.seller.secret)).code, 'OUT_OF_ORDER', `${tag}: D1-33 finished sibling with verifying=true conflicts -> OUT_OF_ORDER`);
          sibShortBuyer.seller.ports.verifier.verify = origSibV;
          vHld.resolve();
          assert.equal((await inFlightSt).ok, true, `${tag}: D1-33 sibling acceptanceStatus completes`);
          // Once verifying=false and finished=true, restoreCheckpoint succeeds!
          assert.equal((await sibVerEx.restoreCheckpoint(sibCp.value, sibShortBuyer.seller.secret)).ok, true, `${tag}: D1-33 restoreCheckpoint succeeds after sibling verification finishes`);
        } finally {
          sibVerEx.close();
        }
      } finally {
        t2BuyerEx.close();
      }
    } finally {
      sibShortBuyer.close();
    }

    // 6. D1-36, D1-37, D1-38, D1-82: placeholder mismatch, busy (verifying / pins), existing session mismatch, gate() mid-restore state change!
    w.clock.now = BASE_NOW + 50;
    const phMismatchEx = makeFresh(w.seller, w.seller.ports);
    try {
      assert.equal((await phMismatchEx.receive(take.value.recipientWrap, w.seller.secret)).ok, true, `${tag}: D1-36 create taken placeholder`);
      // D1-36: adMin modified (still valid range for reviewForSession!) -> checkpointContext mismatch -> OUT_OF_ORDER!
      assert.equal((await phMismatchEx.restoreCheckpoint({
        ...sellerCp.value,
        session: { ...sellerCp.value.session, adMin: '100000000000000000' },
      }, w.seller.secret)).code, 'OUT_OF_ORDER', `${tag}: D1-36 placeholder checkpointContext adMin mismatch -> OUT_OF_ORDER`);

      // D1-82: gate() detects previous.state changed (taken -> cancelled while terms === null) during async verify -> OUT_OF_ORDER!
      const ent82 = deferred();
      const hld82 = deferred();
      const origV82 = w.seller.ports.verifier.verify;
      w.seller.ports.verifier.verify = async (req, sig) => {
        ent82.resolve();
        await hld82.promise;
        return origV82(req, sig);
      };
      const rest82 = phMismatchEx.restoreCheckpoint(sellerCp.value, w.seller.secret);
      await ent82.promise;
      assert.equal((await phMismatchEx.cancel(id, 'withdrawn', w.seller.secret)).ok, true, `${tag}: D1-82 cancel taken placeholder mid-restore`);
      w.seller.ports.verifier.verify = origV82;
      hld82.resolve();
      assert.equal((await rest82).code, 'OUT_OF_ORDER', `${tag}: D1-82 gate() rejects mid-restore placeholder state change -> OUT_OF_ORDER`);
    } finally {
      phMismatchEx.close();
    }

    // D1-37a (previous.pins > 0 with verifying falsy -> BUSY) & D1-37b (previous.verifying === true with pins === 0 -> BUSY)!
    const phPinEx = makeFresh(w.seller, w.seller.ports, { provider: pausedProvider });
    try {
      assert.equal((await phPinEx.receive(take.value.recipientWrap, w.seller.secret)).ok, true, `${tag}: D1-37a create taken placeholder`);
      const ent37a = deferred();
      const hld37a = deferred();
      pkPauseEnter = ent37a;
      pkPauseHold = hld37a;
      const pinCanc37 = phPinEx.cancel(id, 'withdrawn', w.seller.secret);
      await ent37a.promise;
      assert.equal((await phPinEx.restoreCheckpoint(sellerCp.value, w.seller.secret)).code, 'BUSY', `${tag}: D1-37a previous.pins > 0 -> BUSY`);
      hld37a.resolve();
      await pinCanc37;
    } finally {
      pkPauseEnter = null;
      pkPauseHold = null;
      phPinEx.close();
    }

    const verBusyEx = makeFresh(w.seller, w.seller.ports);
    try {
      assert.equal((await verBusyEx.restoreCheckpoint(sellerCp.value, w.seller.secret)).ok, true, `${tag}: D1-37b & D1-38 restore accepted session`);
      // D1-38b: already-accepted session with selected=true vs checkpoint with selected=false -> OUT_OF_ORDER!
      assert.equal((await verBusyEx.restoreCheckpoint({
        ...sellerCp.value,
        session: { ...sellerCp.value.session, selected: false },
      }, w.seller.secret)).code, 'OUT_OF_ORDER', `${tag}: D1-38 accepted session checkpoint mismatch (selected: false) -> OUT_OF_ORDER`);

      // D1-37b: acceptanceStatus sets previous.verifying=true with pins===0 -> restoreCheckpoint -> BUSY!
      const ent37b = deferred();
      const hld37b = deferred();
      const origV37b = w.seller.ports.verifier.verify;
      w.seller.ports.verifier.verify = async (req, sig) => {
        ent37b.resolve();
        await hld37b.promise;
        return origV37b(req, sig);
      };
      const st37b = verBusyEx.acceptanceStatus(id, 'display');
      await ent37b.promise;
      assert.equal((await verBusyEx.restoreCheckpoint(sellerCp.value, w.seller.secret)).code, 'BUSY', `${tag}: D1-37b previous.verifying=true (pins=0) -> BUSY`);
      w.seller.ports.verifier.verify = origV37b;
      hld37b.resolve();
      assert.equal((await st37b).ok, true, `${tag}: D1-37b acceptanceStatus completes`);
    } finally {
      verBusyEx.close();
    }

    // D1-38a: previous.state === 'offered' (checkpointFor fails -> !existing.ok) -> OUT_OF_ORDER!
    const offeredEx = makeFresh(w.seller, w.seller.ports);
    try {
      assert.equal((await offeredEx.receive(take.value.recipientWrap, w.seller.secret)).ok, true, `${tag}: D1-38a receive take`);
      const off38 = await offeredEx.offerWithAcceptance(id, bytes, makeWire(sStmt.value), w.seller.secret);
      assert.equal(off38.ok, true, `${tag}: D1-38a enter offered state`);
      assert.equal((await offeredEx.restoreCheckpoint(sellerCp.value, w.seller.secret)).code, 'OUT_OF_ORDER', `${tag}: D1-38a offered existing session -> OUT_OF_ORDER`);
    } finally {
      offeredEx.close();
    }

    // 7. D1-39: concurrent opening pendingRestores reservations count against BOTH maxSessions and maxSessionsPerAd!
    const otherBuyer39 = await makeParty(rng);
    const ob39Book = createOrderBook({ nowSeconds: () => w.clock.now, verifier: otherBuyer39.crypto });
    ob39Book.ingest(w.ad);
    const ob39Ports = makeFakePorts();
    const ob39Ex = createTermsExchange({
      provider: PROVIDER, selfPublicKey: otherBuyer39.pub, ads: ob39Book, registry: REGISTRY, hashTerms,
      now: () => w.clock.now, sha256: nodeSha256, peerAcceptance: { verifier: ob39Ports.verifier, replay: ob39Ports.replay },
    });
    const seller39Ex = makeFresh(w.seller, w.seller.ports);
    try {
      const obTake39 = await ob39Ex.take(w.key, SET.terms.buyer, otherBuyer39.secret);
      const obId39 = obTake39.value.sessionId;
      assert.equal((await seller39Ex.receive(obTake39.value.recipientWrap, w.seller.secret)).ok, true, `${tag}: D1-39 receive 2nd buyer take`);
      const b39 = makeTermsBytes({ sellerNonce: randHex(rng, 32) });
      const sSt39 = await seller39Ex.acceptanceStatement(obId39, b39, String(BASE_NOW + 5000));
      const off39 = await seller39Ex.offerWithAcceptance(obId39, b39, makeWire(sSt39.value), w.seller.secret);
      assert.equal((await ob39Ex.receive(off39.value.recipientWrap, otherBuyer39.secret)).ok, true, `${tag}: D1-39 2nd buyer receives offer`);
      const bSt39 = await ob39Ex.acceptanceStatement(obId39, b39, String(BASE_NOW + 5000));
      const acc39 = await ob39Ex.acceptWithAcceptance(obId39, b39, makeWire(bSt39.value), otherBuyer39.secret);
      assert.equal((await seller39Ex.receive(acc39.value.recipientWrap, w.seller.secret)).ok, true, `${tag}: D1-39 seller receives 2nd buyer accept`);
      const cpB39 = seller39Ex.checkpoint(obId39);
      assert.equal(cpB39.ok, true, `${tag}: D1-39 capture 2nd checkpoint on same ad`);

      // Test maxSessions: 1, maxSessionsPerAd: 2 (unshadowed L613!) AND maxSessions: 2, maxSessionsPerAd: 1 (unshadowed L614!)!
      for (const [mS, mA, label] of [[1, 2, 'maxSessions'], [2, 1, 'maxPerAd']]) {
        const resEx = makeFresh(w.seller, w.seller.ports, { maxSessions: mS, maxSessionsPerAd: mA });
        try {
          const ent39 = deferred();
          const hld39 = deferred();
          const origV39 = w.seller.ports.verifier.verify;
          w.seller.ports.verifier.verify = async (req, sig) => {
            ent39.resolve();
            await hld39.promise;
            return origV39(req, sig);
          };
          const inFlight39 = resEx.restoreCheckpoint(sellerCp.value, w.seller.secret);
          await ent39.promise;
          assert.equal((await resEx.restoreCheckpoint(cpB39.value, w.seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: D1-39 concurrent opening reservation hits ${label} -> LIMIT_EXCEEDED`);
          w.seller.ports.verifier.verify = origV39;
          hld39.resolve();
          assert.equal((await inFlight39).ok, true, `${tag}: D1-39 first restore completes (${label})`);
        } finally {
          resEx.close();
        }
      }
    } finally {
      ob39Ex.close();
      seller39Ex.close();
    }

    // 8. Exhaustive restoreCheckpoint refusal matrix (D1-31, D1-41..D1-62, D1-83)!
    w.clock.now = BASE_NOW + 50;
    const refEx = makeFresh(w.seller, w.seller.ports);
    try {
      // Input, signer, abort (D1-31 BEFORE parseExchangeCheckpoint!), concurrent BUSY!
      assert.equal((await refEx.restoreCheckpoint(sellerCp.value, 'bad-secret')).code, 'INVALID_INPUT', `${tag}: non-Uint8Array secret -> INVALID_INPUT`);
      assert.equal((await refEx.restoreCheckpoint(sellerCp.value, new Uint8Array(16))).code, 'INVALID_INPUT', `${tag}: short secret -> INVALID_INPUT`);
      assert.equal((await refEx.restoreCheckpoint(sellerCp.value, w.seller.secret, 'not-signal')).code, 'INVALID_INPUT', `${tag}: non-AbortSignal -> INVALID_INPUT`);
      const preAbort = new AbortController();
      preAbort.abort();
      const abRes = await refEx.restoreCheckpoint(sellerCp.value, w.seller.secret, preAbort.signal);
      assert.equal(abRes.ok === false && abRes.code === 'ACCEPTANCE_UNAVAILABLE' && abRes.acceptance === 'CANCELLED', true, `${tag}: pre-aborted signal -> CANCELLED`);
      const abInvalidRes = await refEx.restoreCheckpoint({ invalid: true }, w.seller.secret, preAbort.signal);
      assert.equal(abInvalidRes.ok === false && abInvalidRes.code === 'ACCEPTANCE_UNAVAILABLE' && abInvalidRes.acceptance === 'CANCELLED', true, `${tag}: D1-31 pre-aborted signal checked before parseExchangeCheckpoint -> CANCELLED`);
      assert.equal((await refEx.restoreCheckpoint({ invalid: true }, w.seller.secret)).code, 'INVALID_INPUT', `${tag}: invalid checkpoint -> INVALID_INPUT`);
      assert.equal((await refEx.restoreCheckpoint(buyerCp.value, w.seller.secret)).code, 'WRONG_SIGNER', `${tag}: buyer checkpoint on seller exchange -> WRONG_SIGNER`);
      assert.equal((await refEx.restoreCheckpoint(sellerCp.value, w.buyer.secret)).code, 'WRONG_SIGNER', `${tag}: wrong secret key -> WRONG_SIGNER`);

      // D1-41: mid-flight abort inside verify caught by gate() -> CANCELLED!
      const ac41 = new AbortController();
      const ent41 = deferred();
      const hld41 = deferred();
      const origV41 = w.seller.ports.verifier.verify;
      w.seller.ports.verifier.verify = async (req, sig) => {
        ent41.resolve();
        await hld41.promise;
        return origV41(req, sig);
      };
      const inFlight41 = refEx.restoreCheckpoint(sellerCp.value, w.seller.secret, ac41.signal);
      await ent41.promise;
      ac41.abort();
      w.seller.ports.verifier.verify = origV41;
      hld41.resolve();
      const res41 = await inFlight41;
      assert.equal(res41.ok === false && res41.code === 'ACCEPTANCE_UNAVAILABLE' && res41.acceptance === 'CANCELLED', true, `${tag}: D1-41 mid-restore abort caught by gate() -> CANCELLED`);

      // Concurrent restore of same saved.id -> BUSY!
      const enteredRestore = deferred();
      const holdRestore = deferred();
      const origV = w.seller.ports.verifier.verify;
      w.seller.ports.verifier.verify = async (req, sig) => {
        enteredRestore.resolve();
        await holdRestore.promise;
        return origV(req, sig);
      };
      const inFlightR = refEx.restoreCheckpoint(sellerCp.value, w.seller.secret);
      await enteredRestore.promise;
      assert.equal((await refEx.restoreCheckpoint(sellerCp.value, w.seller.secret)).code, 'BUSY', `${tag}: concurrent restore same id -> BUSY`);
      w.seller.ports.verifier.verify = origV;
      holdRestore.resolve();
      assert.equal((await inFlightR).ok, true, `${tag}: first restore completes`);

      // completeHistory, envelope-binding, timestamp, horizon, expiry & replay budget refusals!
      const fresh2 = makeFresh(w.seller, w.seller.ports);
      try {
        w.seller.ports.statusOverride = () => ({ ok: true, value: { tombstoned: true, sellerRecorded: true, buyerRecorded: true } });
        assert.equal((await fresh2.restoreCheckpoint(sellerCp.value, w.seller.secret)).code, 'TOMBSTONED', `${tag}: tombstoned ledger -> TOMBSTONED`);
        w.seller.ports.statusOverride = () => ({ ok: true, value: { tombstoned: 'no', sellerRecorded: true, buyerRecorded: true } });
        assert.equal((await fresh2.restoreCheckpoint(sellerCp.value, w.seller.secret)).acceptance, 'INTEGRITY_FAILURE', `${tag}: non-bool tombstoned -> INTEGRITY_FAILURE`);
        w.seller.ports.statusOverride = () => ({ ok: true, value: { tombstoned: false, sellerRecorded: true, buyerRecorded: false } });
        assert.equal((await fresh2.restoreCheckpoint(sellerCp.value, w.seller.secret)).code, 'ACCEPTANCE_REQUIRED', `${tag}: missing buyerRecorded -> ACCEPTANCE_REQUIRED`);
        w.seller.ports.statusOverride = () => ({ ok: true, value: { tombstoned: false, sellerRecorded: false, buyerRecorded: true } });
        assert.equal((await fresh2.restoreCheckpoint(sellerCp.value, w.seller.secret)).code, 'ACCEPTANCE_REQUIRED', `${tag}: missing sellerRecorded -> ACCEPTANCE_REQUIRED`);
        w.seller.ports.statusOverride = null;

        // admit returning 'recorded' instead of 'duplicate' -> INTEGRITY_FAILURE!
        w.seller.ports.admitOverride = () => ({ ok: true, value: { status: 'recorded' } });
        const synthRes = await fresh2.restoreCheckpoint(sellerCp.value, w.seller.secret);
        assert.equal(synthRes.ok === false && synthRes.acceptance === 'INTEGRITY_FAILURE', true, `${tag}: admit returning recorded instead of duplicate -> INTEGRITY_FAILURE`);
        w.seller.ports.admitOverride = null;

        // Post-admit fresh tombstone check (2nd status call returns tombstoned: true)!
        let stCount = 0;
        w.seller.ports.statusOverride = () => (++stCount === 2 ? { ok: true, value: { tombstoned: true, sellerRecorded: true, buyerRecorded: true } } : undefined);
        assert.equal((await fresh2.restoreCheckpoint(sellerCp.value, w.seller.secret)).code, 'TOMBSTONED', `${tag}: post-admit fresh tombstone flip -> TOMBSTONED`);
        w.seller.ports.statusOverride = null;

        // D1-59: clock advances to effectiveNotAfterSeconds during 2nd admit -> post-verify L688 returns EXPIRED!
        let admit59Count = 0;
        w.seller.ports.admitOverride = () => {
          admit59Count++;
          if (admit59Count === 2) w.clock.now = BASE_NOW + 5000;
          return undefined;
        };
        const res59 = await fresh2.restoreCheckpoint(sellerCp.value, w.seller.secret);
        assert.equal(res59.ok === false && res59.code === 'EXPIRED' && res59.acceptance === 'EXPIRED', true, `${tag}: D1-59 post-admit clock reaching effectiveNotAfterSeconds -> EXPIRED`);
        w.seller.ports.admitOverride = null;
        w.clock.now = BASE_NOW + 50;

        // Tampered wrap inside checkpoint -> WRAP_INVALID!
        const badWrap = await signEvent({ kind: 1059, created_at: BASE_NOW, tags: [['p', w.seller.pub]], content: 'not-valid-nip44' }, w.seller.secret, PROVIDER);
        assert.equal((await fresh2.restoreCheckpoint({
          ...sellerCp.value,
          history: [{ type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: badWrap }, sellerCp.value.history[1]],
        }, w.seller.secret)).code, 'WRAP_INVALID', `${tag}: undecryptable history wrap -> WRAP_INVALID`);

        // D1-42 (Critical!): bound checkpoint (id=pairId|reqA) whose offer & accept wraps carry different nonce=reqB -> MALFORMED!
        const wrongReqNonce = randHex(rng, 32);
        const env42Off = { ...legOfferEnv, nonce: wrongReqNonce };
        const env42Acc = { ...legAcceptEnv, nonce: wrongReqNonce };
        const wrap42Off = await craftWrap(w.seller, w.seller.pub, encodeEnvelopeV2(env42Off), envelopeTags(env42Off), BASE_NOW);
        const wrap42Acc = await craftWrap(w.buyer, w.seller.pub, encodeEnvelopeV2(env42Acc), envelopeTags(env42Acc), BASE_NOW);
        assert.equal((await fresh2.restoreCheckpoint({
          ...sellerCp.value,
          history: [
            { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wrap42Off },
            { type: 'terms-accept', admittedAtSeconds: BASE_NOW, wrap: wrap42Acc },
          ],
        }, w.seller.secret)).code, 'MALFORMED', `${tag}: D1-42 bound checkpoint with mismatched envelope nonce -> MALFORMED`);

        // D1-43: bound checkpoint whose offer wrap carries LEGACY_EXCHANGE_TOPIC tags -> MALFORMED!
        const env43Off = { ...legOfferEnv, nonce: take.value.rumorId };
        const wrap43Off = await craftWrap(w.seller, w.seller.pub, encodeEnvelopeV2(env43Off), envelopeTags(env43Off, LEGACY_EXCHANGE_TOPIC), BASE_NOW);
        assert.equal((await fresh2.restoreCheckpoint({
          ...sellerCp.value,
          history: [{ type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wrap43Off }, sellerCp.value.history[1]],
        }, w.seller.secret)).code, 'MALFORMED', `${tag}: D1-43 bound checkpoint with legacy topic tags -> MALFORMED`);

        // D1-46 (unshadowed!): clock.now = BASE_NOW + 900 so admittedAt <= now + skew passes while admittedAt === expires -> MALFORMED!
        w.clock.now = BASE_NOW + 900;
        assert.equal((await fresh2.restoreCheckpoint({
          ...sellerCp.value,
          history: [
            { ...sellerCp.value.history[0], admittedAtSeconds: BASE_NOW + 900 },
            { ...sellerCp.value.history[1], admittedAtSeconds: BASE_NOW + 900 },
          ],
        }, w.seller.secret)).code, 'MALFORMED', `${tag}: D1-46 unshadowed admittedAt >= expires (at now=BASE_NOW+900) -> MALFORMED`);
        w.clock.now = BASE_NOW + 50;

        // admittedAt > now + skew -> MALFORMED!
        assert.equal((await fresh2.restoreCheckpoint({
          ...sellerCp.value,
          history: [
            { ...sellerCp.value.history[0], admittedAtSeconds: w.clock.now + MAX_FUTURE_SKEW_SECONDS + 5 },
            { ...sellerCp.value.history[1], admittedAtSeconds: w.clock.now + MAX_FUTURE_SKEW_SECONDS + 5 },
          ],
        }, w.seller.secret)).code, 'MALFORMED', `${tag}: admittedAt > now+skew -> MALFORMED`);

        // D1-47: expires (BASE_NOW+900) > session.adExpiresAtSeconds (BASE_NOW+500) -> MALFORMED!
        assert.equal((await fresh2.restoreCheckpoint({
          ...sellerCp.value,
          session: { ...sellerCp.value.session, adExpiresAtSeconds: BASE_NOW + 500 },
        }, w.seller.secret)).code, 'MALFORMED', `${tag}: D1-47 expires > session.adExpiresAtSeconds -> MALFORMED`);

        // D1-48: expires > admittedAt + MAX_MESSAGE_LIFETIME_SECONDS (while expires <= adExpires) -> MALFORMED!
        const env48Off = { ...legOfferEnv, nonce: take.value.rumorId, expiresAtSeconds: String(BASE_NOW + MAX_MESSAGE_LIFETIME_SECONDS + 100) };
        const env48Acc = { ...legAcceptEnv, nonce: take.value.rumorId, expiresAtSeconds: String(BASE_NOW + MAX_MESSAGE_LIFETIME_SECONDS + 100) };
        const wrap48Off = await craftWrap(w.seller, w.seller.pub, encodeEnvelopeV2(env48Off), envelopeTags(env48Off), BASE_NOW);
        const wrap48Acc = await craftWrap(w.buyer, w.seller.pub, encodeEnvelopeV2(env48Acc), envelopeTags(env48Acc), BASE_NOW);
        assert.equal((await fresh2.restoreCheckpoint({
          ...sellerCp.value,
          session: { ...sellerCp.value.session, adExpiresAtSeconds: BASE_NOW + 7200 },
          history: [
            { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wrap48Off },
            { type: 'terms-accept', admittedAtSeconds: BASE_NOW, wrap: wrap48Acc },
          ],
        }, w.seller.secret)).code, 'MALFORMED', `${tag}: D1-48 expires > admittedAt + MAX_MESSAGE_LIFETIME_SECONDS -> MALFORMED`);

        // D1-49: rumor.created_at > admittedAt + MAX_FUTURE_SKEW_SECONDS (while rumor.created_at <= clock.now) -> MALFORMED!
        const env49Off = { ...legOfferEnv, nonce: take.value.rumorId };
        const wrap49Off = await craftWrap(w.seller, w.seller.pub, encodeEnvelopeV2(env49Off), envelopeTags(env49Off), BASE_NOW + MAX_FUTURE_SKEW_SECONDS + 10);
        w.clock.now = BASE_NOW + 200;
        assert.equal((await fresh2.restoreCheckpoint({
          ...sellerCp.value,
          history: [{ type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wrap49Off }, sellerCp.value.history[1]],
        }, w.seller.secret)).code, 'MALFORMED', `${tag}: D1-49 rumor.created_at > admittedAt + MAX_FUTURE_SKEW_SECONDS -> MALFORMED`);
        w.clock.now = BASE_NOW + 50;

        // Offer & accept with mismatched revision in accept wrap -> REVISION_MISMATCH!
        const badRevAccEnv = { ...legAcceptEnv, nonce: take.value.rumorId, body: { revision: '9', acceptance: makeWire(bStmt.value) } };
        const badRevWrap = await craftWrap(w.buyer, w.seller.pub, encodeEnvelopeV2(badRevAccEnv), envelopeTags(badRevAccEnv), BASE_NOW);
        assert.equal((await fresh2.restoreCheckpoint({
          ...sellerCp.value,
          history: [sellerCp.value.history[0], { type: 'terms-accept', admittedAtSeconds: BASE_NOW, wrap: badRevWrap }],
        }, w.seller.secret)).code, 'REVISION_MISMATCH', `${tag}: mismatched revision in checkpoint accept -> REVISION_MISMATCH`);

        // Offer & accept with mismatched termsHash -> HASH_MISMATCH!
        const otherHash = randHex(rng, 32);
        const badHashAccEnv = {
          ...legAcceptEnv,
          nonce: take.value.rumorId,
          termsHash: otherHash,
          body: { revision: '1', acceptance: makeWire(bStmt.value, { bindingOver: { termsHash: otherHash } }) },
        };
        const badHashWrap = await craftWrap(w.buyer, w.seller.pub, encodeEnvelopeV2(badHashAccEnv), envelopeTags(badHashAccEnv), BASE_NOW);
        assert.equal((await fresh2.restoreCheckpoint({
          ...sellerCp.value,
          history: [sellerCp.value.history[0], { type: 'terms-accept', admittedAtSeconds: BASE_NOW, wrap: badHashWrap }],
        }, w.seller.secret)).code, 'HASH_MISMATCH', `${tag}: mismatched termsHash between offer & accept -> HASH_MISMATCH`);

        // D1-51: BOTH offer & accept share the same spoofed fakeHash !== hashTerms(reviewed) -> L660 HASH_MISMATCH!
        const fakeBothHash = randHex(rng, 32);
        const env51Off = {
          ...legOfferEnv,
          nonce: take.value.rumorId,
          termsHash: fakeBothHash,
          body: { terms: new TextDecoder().decode(bytes), acceptance: makeWire(sStmt.value, { bindingOver: { termsHash: fakeBothHash } }) },
        };
        const env51Acc = {
          ...legAcceptEnv,
          nonce: take.value.rumorId,
          termsHash: fakeBothHash,
          body: { revision: '1', acceptance: makeWire(bStmt.value, { bindingOver: { termsHash: fakeBothHash } }) },
        };
        const wrap51Off = await craftWrap(w.seller, w.seller.pub, encodeEnvelopeV2(env51Off), envelopeTags(env51Off), BASE_NOW);
        const wrap51Acc = await craftWrap(w.buyer, w.seller.pub, encodeEnvelopeV2(env51Acc), envelopeTags(env51Acc), BASE_NOW);
        assert.equal((await fresh2.restoreCheckpoint({
          ...sellerCp.value,
          history: [
            { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wrap51Off },
            { type: 'terms-accept', admittedAtSeconds: BASE_NOW, wrap: wrap51Acc },
          ],
        }, w.seller.secret)).code, 'HASH_MISMATCH', `${tag}: D1-51 offer & accept sharing spoofed termsHash !== reviewed hash -> HASH_MISMATCH`);

        // D1-83: offer wrap with wrong wire.binding.account -> L665 ACCEPTANCE_REFUSED with 0 status/verify calls!
        const env83Off = {
          ...legOfferEnv,
          nonce: take.value.rumorId,
          body: { terms: new TextDecoder().decode(bytes), acceptance: makeWire(sStmt.value, { bindingOver: { account: randAddress(rng) } }) },
        };
        const wrap83Off = await craftWrap(w.seller, w.seller.pub, encodeEnvelopeV2(env83Off), envelopeTags(env83Off), BASE_NOW);
        const callsBefore83 = w.seller.ports.calls.length;
        const res83 = await fresh2.restoreCheckpoint({
          ...sellerCp.value,
          history: [{ type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wrap83Off }, sellerCp.value.history[1]],
        }, w.seller.secret);
        assert.equal(res83.ok === false && res83.code === 'ACCEPTANCE_REFUSED' && res83.acceptance === 'UNAUTHORIZED', true, `${tag}: D1-83 binding.account mismatch -> ACCEPTANCE_REFUSED`);
        assert.equal(w.seller.ports.calls.length, callsBefore83, `${tag}: D1-83 refused before status/verify port calls`);

        // D1-53: withinHorizon(terms.reviewed, ready.value) fails when clock rewinds 100s behind admittedAt -> LIMIT_EXCEEDED (accept-horizon)!
        const wHoriz = await createWorld(rng, { d1: true, adTtl: 3600 });
        try {
          wHoriz.clock.now = BASE_NOW + 100;
          const horizBytes = makeTermsBytes({
            orderId: wHoriz.orderId,
            acceptBeforeSeconds: String(BASE_NOW + MAX_PEER_ACCEPT_HORIZON_SECONDS + 100),
            escrowExpirySeconds: String(BASE_NOW + MAX_PEER_ACCEPT_HORIZON_SECONDS + 7200),
          });
          const horizDone = await runD1Accepted(wHoriz, { bytes: horizBytes });
          assert.equal(horizDone.ok, true, `${tag}: D1-53 build valid boundary-horizon checkpoint`);
          const horizCp = wHoriz.seller.ex.checkpoint(horizDone.id);
          assert.equal(horizCp.ok, true, `${tag}: D1-53 capture checkpoint`);
          wHoriz.clock.now = BASE_NOW;
          const horizBook = createOrderBook({ nowSeconds: () => wHoriz.clock.now, verifier: wHoriz.seller.crypto });
          horizBook.ingest(wHoriz.ad);
          const horizFresh = createTermsExchange({
            provider: PROVIDER, selfPublicKey: wHoriz.seller.pub, ads: horizBook, registry: REGISTRY, hashTerms,
            now: () => wHoriz.clock.now, sha256: nodeSha256,
            peerAcceptance: { verifier: wHoriz.seller.ports.verifier, replay: wHoriz.seller.ports.replay },
          });
          try {
            const res53 = await horizFresh.restoreCheckpoint(horizCp.value, wHoriz.seller.secret);
            assert.equal(res53.ok === false && res53.code === 'LIMIT_EXCEEDED' && res53.reason === 'accept-horizon', true, `${tag}: D1-53 beyond accept horizon at restore clock -> LIMIT_EXCEEDED`);
          } finally {
            horizFresh.close();
          }
        } finally {
          wHoriz.close();
        }

        // D1-54: admittedAt >= terms.reviewed.acceptBeforeSeconds (while < wire.notAfter & < expires & clock.now < acceptBefore) -> MALFORMED!
        const bytes54 = makeTermsBytes({ acceptBeforeSeconds: String(BASE_NOW + 50), escrowExpirySeconds: String(BASE_NOW + 7200) });
        const rev54 = await reviewTermsBytes(REGISTRY, bytes54, nodeSha256);
        assert.equal(rev54.ok, true, `${tag}: D1-54 review terms`);
        const hash54 = hashTerms(rev54.value);
        const sBind54 = { v: 1, termsHash: hash54, role: 'seller', account: rev54.value.seller, ownMessagingKey: w.seller.pub, counterpartyMessagingKey: w.buyer.pub, notAfterSeconds: String(BASE_NOW + 5000) };
        const bBind54 = { v: 1, termsHash: hash54, role: 'buyer', account: rev54.value.buyer, ownMessagingKey: w.buyer.pub, counterpartyMessagingKey: w.seller.pub, notAfterSeconds: String(BASE_NOW + 5000) };
        const env54Off = { ...legOfferEnv, nonce: take.value.rumorId, termsHash: hash54, body: { terms: new TextDecoder().decode(bytes54), acceptance: { binding: sBind54, termsSignature: SIG_VALID, bindingSignature: SIG_VALID_2 } } };
        const env54Acc = { ...legAcceptEnv, nonce: take.value.rumorId, termsHash: hash54, body: { revision: '1', acceptance: { binding: bBind54, termsSignature: SIG_VALID, bindingSignature: SIG_VALID_2 } } };
        const wrap54Off = await craftWrap(w.seller, w.seller.pub, encodeEnvelopeV2(env54Off), envelopeTags(env54Off), BASE_NOW);
        const wrap54Acc = await craftWrap(w.buyer, w.seller.pub, encodeEnvelopeV2(env54Acc), envelopeTags(env54Acc), BASE_NOW);
        w.clock.now = BASE_NOW + 40;
        assert.equal((await fresh2.restoreCheckpoint({
          ...sellerCp.value,
          history: [
            { type: 'terms-offer', admittedAtSeconds: BASE_NOW + 50, wrap: wrap54Off },
            { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 50, wrap: wrap54Acc },
          ],
        }, w.seller.secret)).code, 'MALFORMED', `${tag}: D1-54 admittedAt >= acceptBeforeSeconds -> MALFORMED`);

        // D1-55: admittedAt >= wire.binding.notAfterSeconds (while < acceptBefore & < expires & clock.now < notAfter) -> MALFORMED!
        const env55Off = {
          ...legOfferEnv,
          nonce: take.value.rumorId,
          body: { terms: new TextDecoder().decode(bytes), acceptance: makeWire(sStmt.value, { bindingOver: { notAfterSeconds: String(BASE_NOW + 50) } }) },
        };
        const wrap55Off = await craftWrap(w.seller, w.seller.pub, encodeEnvelopeV2(env55Off), envelopeTags(env55Off), BASE_NOW);
        assert.equal((await fresh2.restoreCheckpoint({
          ...sellerCp.value,
          history: [
            { type: 'terms-offer', admittedAtSeconds: BASE_NOW + 50, wrap: wrap55Off },
            { ...sellerCp.value.history[1], admittedAtSeconds: BASE_NOW + 50 },
          ],
        }, w.seller.secret)).code, 'MALFORMED', `${tag}: D1-55 admittedAt >= wire.binding.notAfterSeconds -> MALFORMED`);

        // D1-56: acceptBefore - admittedAt > MAX_PEER_ACCEPT_HORIZON_SECONDS (while withinHorizon(reviewed, now) passes!) -> MALFORMED!
        const bytes56 = makeTermsBytes({
          acceptBeforeSeconds: String(BASE_NOW + MAX_PEER_ACCEPT_HORIZON_SECONDS + 50),
          escrowExpirySeconds: String(BASE_NOW + MAX_PEER_ACCEPT_HORIZON_SECONDS + 7200),
        });
        const rev56 = await reviewTermsBytes(REGISTRY, bytes56, nodeSha256);
        assert.equal(rev56.ok, true, `${tag}: D1-56 review terms`);
        const hash56 = hashTerms(rev56.value);
        const sBind56 = { v: 1, termsHash: hash56, role: 'seller', account: rev56.value.seller, ownMessagingKey: w.seller.pub, counterpartyMessagingKey: w.buyer.pub, notAfterSeconds: String(BASE_NOW + 5000) };
        const bBind56 = { v: 1, termsHash: hash56, role: 'buyer', account: rev56.value.buyer, ownMessagingKey: w.buyer.pub, counterpartyMessagingKey: w.seller.pub, notAfterSeconds: String(BASE_NOW + 5000) };
        const env56Off = { ...legOfferEnv, nonce: take.value.rumorId, termsHash: hash56, body: { terms: new TextDecoder().decode(bytes56), acceptance: { binding: sBind56, termsSignature: SIG_VALID, bindingSignature: SIG_VALID_2 } } };
        const env56Acc = { ...legAcceptEnv, nonce: take.value.rumorId, termsHash: hash56, body: { revision: '1', acceptance: { binding: bBind56, termsSignature: SIG_VALID, bindingSignature: SIG_VALID_2 } } };
        const wrap56Off = await craftWrap(w.seller, w.seller.pub, encodeEnvelopeV2(env56Off), envelopeTags(env56Off), BASE_NOW);
        const wrap56Acc = await craftWrap(w.buyer, w.seller.pub, encodeEnvelopeV2(env56Acc), envelopeTags(env56Acc), BASE_NOW);
        w.clock.now = BASE_NOW + 100;
        assert.equal((await fresh2.restoreCheckpoint({
          ...sellerCp.value,
          history: [
            { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wrap56Off },
            { type: 'terms-accept', admittedAtSeconds: BASE_NOW, wrap: wrap56Acc },
          ],
        }, w.seller.secret)).code, 'MALFORMED', `${tag}: D1-56 acceptBefore - admittedAt > MAX_PEER_ACCEPT_HORIZON_SECONDS -> MALFORMED`);
        w.clock.now = BASE_NOW + 50;

        // NEW-09: idempotent restoreCheckpoint on existing accepted session MUST return early at L689 even when seenEntries > maxSeen!
        const wIdem9 = await createWorld(rng, { d1: true, sellerOpts: { maxSeenMessages: 3, maxSeenMessagesPerSession: 3, maxSessions: 4, maxSessionsPerAd: 4 } });
        const otherBuyer9 = await makeParty(rng);
        const ob9Book = createOrderBook({ nowSeconds: () => wIdem9.clock.now, verifier: otherBuyer9.crypto });
        ob9Book.ingest(wIdem9.ad);
        const ob9Ex = createTermsExchange({ provider: PROVIDER, selfPublicKey: otherBuyer9.pub, ads: ob9Book, registry: REGISTRY, hashTerms, now: () => wIdem9.clock.now, sha256: nodeSha256 });
        try {
          // Open 2 sessions (seenEntries=2 < maxSeen=3), then finish offer+accept on session 1 (opening=false -> seenEntries=4 > maxSeen=3)!
          const t9A = await wIdem9.buyer.ex.take(wIdem9.key, SET.terms.buyer, wIdem9.buyer.secret);
          const id9A = t9A.value.sessionId;
          assert.equal((await wIdem9.seller.ex.receive(t9A.value.recipientWrap, wIdem9.seller.secret)).ok, true, `${tag}: NEW-09 seller receives take1`);
          const t9B = await ob9Ex.take(wIdem9.key, SET.terms.buyer, otherBuyer9.secret);
          assert.equal((await wIdem9.seller.ex.receive(t9B.value.recipientWrap, wIdem9.seller.secret)).ok, true, `${tag}: NEW-09 seller receives take2`);
          const b9 = makeTermsBytes({ orderId: wIdem9.orderId });
          const sSt9 = await wIdem9.seller.ex.acceptanceStatement(id9A, b9, String(BASE_NOW + 5000));
          const off9 = await wIdem9.seller.ex.offerWithAcceptance(id9A, b9, makeWire(sSt9.value), wIdem9.seller.secret);
          assert.equal(off9.ok, true, `${tag}: NEW-09 seller offers (seenEntries=3)`);
          assert.equal((await wIdem9.buyer.ex.receive(off9.value.recipientWrap, wIdem9.buyer.secret)).ok, true, `${tag}: NEW-09 buyer receives offer`);
          const bSt9 = await wIdem9.buyer.ex.acceptanceStatement(id9A, b9, String(BASE_NOW + 5000));
          const acc9 = await wIdem9.buyer.ex.acceptWithAcceptance(id9A, b9, makeWire(bSt9.value), wIdem9.buyer.secret);
          assert.equal((await wIdem9.seller.ex.receive(acc9.value.recipientWrap, wIdem9.seller.secret)).ok, true, `${tag}: NEW-09 seller receives accept (seenEntries=4 > maxSeen=3)`);
          assert.equal(wIdem9.seller.ex.replayIdCount, 4, `${tag}: NEW-09 seller replayIdCount=4 exceeds maxSeen=3`);
          const cp9 = wIdem9.seller.ex.checkpoint(id9A);
          assert.equal(cp9.ok, true, `${tag}: NEW-09 export accepted checkpoint`);
          const idemRes9 = await wIdem9.seller.ex.restoreCheckpoint(cp9.value, wIdem9.seller.secret);
          assert.equal(idemRes9.ok && idemRes9.value.id === id9A && idemRes9.value.state === 'accepted', true, `${tag}: NEW-09 idempotent restore returns early at L689 even when seenEntries > maxSeen`);
        } finally {
          ob9Ex.close();
          wIdem9.close();
        }

        // Capacity cap on restore: maxSessions=1 occupied by unrelated session -> LIMIT_EXCEEDED!
        const tightEx = makeFresh(w.seller, w.seller.ports, { maxSessions: 1, maxSessionsPerAd: 1 });
        const otherBuyer = await makeParty(rng);
        const obBook = createOrderBook({ nowSeconds: () => w.clock.now, verifier: otherBuyer.crypto });
        obBook.ingest(w.ad);
        const obEx = createTermsExchange({ provider: PROVIDER, selfPublicKey: otherBuyer.pub, ads: obBook, registry: REGISTRY, hashTerms, now: () => w.clock.now, sha256: nodeSha256 });
        try {
          const obTake = await obEx.take(w.key, SET.terms.buyer, otherBuyer.secret);
          assert.equal((await tightEx.receive(obTake.value.recipientWrap, w.seller.secret)).ok, true, `${tag}: occupy sole slot`);
          assert.equal((await tightEx.restoreCheckpoint(sellerCp.value, w.seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: restore when maxSessions=1 full -> LIMIT_EXCEEDED`);

          // D1-62: total maxSeenMessages cap (maxSeenMessages=2, maxSeenMessagesPerSession=5, 1 slot occupied + 2 live wraps > 2) -> LIMIT_EXCEEDED!
          const tightTotalReplay = makeFresh(w.seller, w.seller.ports, { maxSeenMessages: 2, maxSeenMessagesPerSession: 5, maxSessions: 4, maxSessionsPerAd: 4 });
          try {
            assert.equal((await tightTotalReplay.receive(obTake.value.recipientWrap, w.seller.secret)).ok, true, `${tag}: D1-62 occupy 1 total replay slot`);
            assert.equal((await tightTotalReplay.restoreCheckpoint(sellerCp.value, w.seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: D1-62 seenEntries + live.length > maxSeen -> LIMIT_EXCEEDED`);
          } finally {
            tightTotalReplay.close();
          }
        } finally {
          tightEx.close();
          obEx.close();
        }

        // Replay budget cap on restore: maxSeenMessagesPerSession=1 with 2 live history wraps -> LIMIT_EXCEEDED!
        const tightReplay = makeFresh(w.seller, w.seller.ports, { maxSeenMessagesPerSession: 1 });
        try {
          assert.equal((await tightReplay.restoreCheckpoint(sellerCp.value, w.seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: restore exceeding maxSeenMessagesPerSession -> LIMIT_EXCEEDED`);
          // D1-60 (unshadowed!): at exact envelope expiry (BASE_NOW+900), item.expires > restoredAt is false -> live.length===0 <= 1 -> SUCCEEDS!
          w.clock.now = BASE_NOW + 900;
          const expOk = await tightReplay.restoreCheckpoint(sellerCp.value, w.seller.secret);
          assert.equal(expOk.ok && expOk.value.state === 'accepted' && tightReplay.replayIdCount === 0, true, `${tag}: D1-60 expired envelopes excluded from live replay budget (maxSeenMessagesPerSession=1 succeeds)`);
        } finally {
          w.clock.now = BASE_NOW + 50;
          tightReplay.close();
        }
      } finally {
        fresh2.close();
      }
    } finally {
      refEx.close();
    }
  } finally {
    w.close();
  }
});

// ============================================================================
// TEST 6: Seeded Multi-Party State-Machine & Checkpoint Recovery PBT Loop
// ============================================================================
test('PBT: seeded multi-party v1 & D1 exchange state-machine, replay-bound, tombstone & checkpoint invariants', async () => {
  const seed = 0x51a7e006;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=exchange-pbt-loop`;

  // Deterministic balanced schedule: 2 rounds per (d1 | v1) x (accept | reject | pre-cancel | post-cancel) = 16 rounds!
  const branches = ['accept', 'reject', 'pre-cancel', 'post-cancel'];
  const schedule = [];
  for (let rep = 0; rep < 2; rep++) {
    for (const isD1 of [true, false]) {
      for (const action of branches) schedule.push({ isD1, action });
    }
  }
  const branchCounts = Object.create(null);

  for (let round = 0; round < schedule.length; round++) {
    const { isD1, action } = schedule[round];
    const branchKey = `${isD1 ? 'd1' : 'v1'}:${action}`;
    branchCounts[branchKey] = (branchCounts[branchKey] ?? 0) + 1;
    const orderId = randHex(rng, 32);
    const w = await createWorld(rng, {
      d1: isD1,
      orderId,
      sellerOpts: { maxSessions: 6, maxSessionsPerAd: 4, maxIntakeSessions: 3, maxIntakeSessionsPerAd: 2, maxSeenMessages: 24, maxSeenMessagesPerSession: 8, messageTtlSeconds: 300 },
      buyerOpts: { maxSessions: 6, maxSessionsPerAd: 4, maxSeenMessages: 24, maxSeenMessagesPerSession: 8, messageTtlSeconds: 300 },
    });
    const roundTag = `${tag} round=${round} branch=${branchKey}`;
    try {
      const amount = String(1_000_000_000_000_000_000n + BigInt(Math.floor(rng() * 900_000_000)) * 1_000_000_000n);
      const sellerNonce = randHex(rng, 32);
      const bytes = makeTermsBytes({ orderId, amountBaseUnits: amount, sellerNonce });

      if (isD1 && action === 'accept') {
        const done = await runD1Accepted(w, { bytes, selectSeller: branchCounts[branchKey] === 1 });
        assert.equal(done.ok, true, `${roundTag}: D1 full accept succeeds`);
        assert.equal(w.seller.ex.session(done.id).state, 'accepted', `${roundTag}: seller state accepted`);
        assert.equal(w.buyer.ex.session(done.id).state, 'accepted', `${roundTag}: buyer state accepted`);

        // Duplicate delivery of accept wrap ALWAYS returns DUPLICATE and preserves state!
        assert.equal((await w.seller.ex.receive(done.acc.recipientWrap, w.seller.secret)).code, 'DUPLICATE', `${roundTag}: duplicate accept -> DUPLICATE`);

        // acceptanceStatus invariants!
        const stFund = await w.seller.ex.acceptanceStatus(done.id, 'fund');
        assert.equal(stFund.ok && stFund.value.state === 'both-verified' && stFund.value.economicPreparationAllowed === false && stFund.value.freshness === 'local-history' && stFund.value.label === BOTH_VERIFIED_LABEL, true, `${roundTag}: fund status invariants hold`);

        // Checkpoint round-trip into brand new seller exchange!
        const cp = w.seller.ex.checkpoint(done.id);
        assert.equal(cp.ok, true, `${roundTag}: checkpoint succeeds`);
        const freshBook = createOrderBook({ nowSeconds: () => w.clock.now, verifier: w.seller.crypto });
        freshBook.ingest(w.ad);
        const freshEx = createTermsExchange({
          provider: PROVIDER, selfPublicKey: w.seller.pub, ads: freshBook, registry: REGISTRY, hashTerms, now: () => w.clock.now, sha256: nodeSha256,
          peerAcceptance: { verifier: w.seller.ports.verifier, replay: w.seller.ports.replay },
        });
        try {
          const restored = await freshEx.restoreCheckpoint(cp.value, w.seller.secret);
          assert.equal(restored.ok && restored.value.state === 'accepted' && restored.value.terms.hash === done.sStmt.termsHash, true, `${roundTag}: fresh restore preserves state & termsHash`);
        } finally {
          freshEx.close();
        }
      } else {
        const take = await w.buyer.ex.take(w.key, SET.terms.buyer, w.buyer.secret);
        assert.equal(take.ok, true, `${roundTag}: take succeeds`);
        const id = take.value.sessionId;
        assert.equal((await w.seller.ex.receive(take.value.recipientWrap, w.seller.secret)).ok, true, `${roundTag}: seller receives take`);

        if (action === 'pre-cancel') {
          // Alternate seller and buyer pre-offer cancels deterministically!
          const bySeller = branchCounts[branchKey] === 1;
          const can = bySeller
            ? await w.seller.ex.cancel(id, 'withdrawn', w.seller.secret)
            : await w.buyer.ex.cancel(id, 'declined', w.buyer.secret);
          assert.equal(can.ok && can.value.state === 'cancelled', true, `${roundTag}: pre-offer cancel succeeds`);
          const gotCan = bySeller
            ? await w.buyer.ex.receive(can.value.recipientWrap, w.buyer.secret)
            : await w.seller.ex.receive(can.value.recipientWrap, w.seller.secret);
          assert.equal(gotCan.ok && gotCan.value.state === 'cancelled', true, `${roundTag}: counterparty receives pre-offer cancel`);
          if (isD1) assert.equal(w.seller.ports.tombstones.size, 0, `${roundTag}: pre-offer cancel writes 0 tombstones`);
        } else {
          // Offer -> accept / reject / post-offer cancel!
          let offerMsg;
          let termsHash;
          if (isD1) {
            const st = await w.seller.ex.acceptanceStatement(id, bytes, String(w.clock.now + 5000));
            assert.equal(st.ok, true, `${roundTag}: seller D1 statement`);
            termsHash = st.value.termsHash;
            offerMsg = await w.seller.ex.offerWithAcceptance(id, bytes, makeWire(st.value), w.seller.secret);
          } else {
            offerMsg = await w.seller.ex.offer(id, bytes, w.seller.secret);
            termsHash = w.seller.ex.session(id).terms.hash;
          }
          assert.equal(offerMsg.ok, true, `${roundTag}: offer succeeds`);
          assert.equal((await w.buyer.ex.receive(offerMsg.value.recipientWrap, w.buyer.secret)).ok, true, `${roundTag}: buyer receives offer`);

          if (!isD1 && action === 'accept') {
            const acc = await w.buyer.ex.accept(id, bytes, w.buyer.secret);
            assert.equal(acc.ok && acc.value.state === 'accepted', true, `${roundTag}: v1 accept succeeds`);
            assert.equal((await w.seller.ex.receive(acc.value.recipientWrap, w.seller.secret)).value.state, 'accepted', `${roundTag}: seller receives v1 accept`);
          } else if (action === 'reject') {
            const rej = await w.buyer.ex.reject(id, 'declined', w.buyer.secret);
            assert.equal(rej.ok && rej.value.state === 'rejected', true, `${roundTag}: reject succeeds`);
            assert.equal((await w.seller.ex.receive(rej.value.recipientWrap, w.seller.secret)).value.state, 'rejected', `${roundTag}: seller receives reject`);
            if (isD1) {
              assert.equal(w.buyer.ports.tombstones.has(termsHash) && w.seller.ports.tombstones.has(termsHash), true, `${roundTag}: D1 reject tombstones termsHash on both sides`);
              const stDisp = await w.seller.ex.acceptanceStatus(id, 'display');
              assert.equal(stDisp.ok && stDisp.value.state === 'withdrawn' && stDisp.value.label === null, true, `${roundTag}: D1 rejected display -> withdrawn`);
            }
          } else {
            const can = await w.seller.ex.cancel(id, 'withdrawn', w.seller.secret);
            assert.equal(can.ok && can.value.state === 'cancelled', true, `${roundTag}: post-offer cancel succeeds`);
            assert.equal((await w.buyer.ex.receive(can.value.recipientWrap, w.buyer.secret)).value.state, 'cancelled', `${roundTag}: buyer receives post-offer cancel`);
            if (isD1) {
              assert.equal(w.buyer.ports.tombstones.has(termsHash) && w.seller.ports.tombstones.has(termsHash), true, `${roundTag}: D1 post-offer cancel tombstones termsHash on both sides`);
              assert.equal(w.seller.ex.checkpoint(id).code, 'OUT_OF_ORDER', `${roundTag}: cancelled session cannot export checkpoint`);
            }
          }
        }
      }

      // Global memory & bound invariants on both exchanges!
      assert.equal(w.seller.ex.sessionCount <= 6 && w.buyer.ex.sessionCount <= 6, true, `${roundTag}: sessionCount within maxSessions`);
      assert.equal(w.seller.ex.replayIdCount <= 24 && w.buyer.ex.replayIdCount <= 24, true, `${roundTag}: replayIdCount within maxSeenMessages`);
    } finally {
      w.close();
    }
  }

  for (const mode of ['d1', 'v1']) {
    for (const action of branches) {
      assert.equal(branchCounts[`${mode}:${action}`], 2, `${tag}: branch ${mode}:${action} executed twice`);
    }
  }
});
