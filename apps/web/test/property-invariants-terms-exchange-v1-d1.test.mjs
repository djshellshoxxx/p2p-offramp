import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { RegistryService } from '../../../packages/domain/src/registry.ts';
import { TERMS_REVIEW_FORMAT } from '../../../packages/domain/index.ts';
import { encodePrivateAgreement } from '../../../packages/domain/src/trade-terms.ts';
import { evmTermsHash } from '../../../packages/wallet/src/evm-terms.ts';
import {
  createGiftWrap,
  createLocalNobleNostrProvider,
  createSeal,
  createUnsignedEvent,
  signEvent,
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
} = {}) {
  const privateAgreement = {
    ...SET.privateAgreementInput,
    orderId,
    revision,
    fiatCurrency,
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

  // 2. Happy parses: seller bound, buyer bound, legacy id, reversed history sorted seller-first, equal adMin===adMax, admittedAtSeconds===0!
  const parsedBound = parseExchangeCheckpoint(mkCheckpoint());
  assert.equal(parsedBound !== null && Object.isFrozen(parsedBound) && Object.isFrozen(parsedBound.session) && Object.isFrozen(parsedBound.history), true, `${tag}: valid bound checkpoint parsed & frozen`);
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

  // 3. Exhaustive rejection matrix covering every guard in checkpoint.ts!
  class CustomProto {}
  class SubArr extends Array {}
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
  const getterArr = [
    { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wOffer },
    { type: 'terms-accept', admittedAtSeconds: BASE_NOW + 5, wrap: wAccept },
  ];
  Object.defineProperty(getterArr, '0', { enumerable: true, get() { return { type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: wOffer }; } });
  const wrongKindWrap = await signEvent({ kind: 1, created_at: BASE_NOW, tags: [['p', seller.pub]], content: 'bad-kind' }, seller.secret, PROVIDER);
  const tooManyTagsWrap = await signEvent({
    kind: 1059, created_at: BASE_NOW, tags: [['p', seller.pub], ['a', '1'], ['b', '2'], ['c', '3'], ['d', '4']], content: 'ok',
  }, seller.secret, PROVIDER, { ...cpWrapLimits, maxTags: 6 });
  const badSigWrap = { ...wOffer, sig: '00'.repeat(64) };
  // Two valid kind-1059 wraps whose individual UTF-8 content <= 90_000 and individual JSON <= 196_608,
  // but combined checkpoint JSON > MAX_EXCHANGE_CHECKPOINT_BYTES (196_608) — kills L97 size bound unshadowed!
  const bigContent = '"'.repeat(60_000); // 60_000 UTF-8 bytes <= 90_000, ~120_000 JSON bytes each -> ~240_000 combined!
  const bigWrap1 = await signEvent({ kind: 1059, created_at: BASE_NOW, tags: [['p', seller.pub]], content: bigContent }, seller.secret, PROVIDER, cpWrapLimits);
  const bigWrap2 = await signEvent({ kind: 1059, created_at: BASE_NOW + 1, tags: [['p', seller.pub]], content: bigContent }, buyer.secret, PROVIDER, cpWrapLimits);

  const invalidCases = [
    ['null-root', null],
    ['primitive-root', 'str'],
    ['array-root', []],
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
    ['buyer-bad-hex', mkCheckpoint({ buyer: 'ABCD'.repeat(16) })],
    ['buyer-equals-seller', mkCheckpoint({ buyer: seller.pub })],
    ['bad-role', mkCheckpoint({ role: 'arbiter' })],
    ['bad-buyerAddress', mkCheckpoint({ buyerAddress: '0x1234' })],
    ['adExpires-zero', mkCheckpoint({ adExpiresAtSeconds: 0 })],
    ['adExpires-neg', mkCheckpoint({ adExpiresAtSeconds: -1 })],
    ['adExpires-float', mkCheckpoint({ adExpiresAtSeconds: 100.5 })],
    ['adExpires-ge-1e12', mkCheckpoint({ adExpiresAtSeconds: 1_000_000_000_000 })],
    ['adMin-zero', mkCheckpoint({ adMin: '0' })],
    ['adMin-leading-zero', mkCheckpoint({ adMin: '01' })],
    ['adMin-too-long', mkCheckpoint({ adMin: `1${'0'.repeat(39)}` })],
    ['adMax-zero', mkCheckpoint({ adMax: '0' })],
    ['adMin-gt-adMax-bigint', mkCheckpoint({ adMin: '100000000000000000001', adMax: '100000000000000000000' })],
    ['adNetwork-empty', mkCheckpoint({ adNetwork: '' })],
    ['adNetwork-upper', mkCheckpoint({ adNetwork: 'EIP155:1' })],
    ['adNetwork-too-long', mkCheckpoint({ adNetwork: 'a'.repeat(65) })],
    ['adAsset-empty', mkCheckpoint({ adAsset: '' })],
    ['adAsset-slash', mkCheckpoint({ adAsset: 'erc20/usdc' })],
    ['adAsset-too-long', mkCheckpoint({ adAsset: 'a'.repeat(129) })],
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

  // 2. Full v1 happy lifecycle + select + own selfWrap + defensive bytes copy + v1/D1 boundary checks!
  const w = await createWorld(rng, { d1: false });
  try {
    const take = await w.buyer.ex.take(w.key, SET.terms.buyer, w.buyer.secret);
    assert.equal(take.ok && take.value.type === 'take-request' && take.value.state === 'taken', true, `${tag}: v1 buyer take succeeds`);
    const id = take.value.sessionId;
    assert.equal(w.buyer.ex.sessionCount, 1, `${tag}: buyer sessionCount=1`);
    assert.equal(w.buyer.ex.replayIdCount, 1, `${tag}: buyer replayIdCount=1`);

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

    // Seller offers canonical terms; verify reviewForSession refusal matrix BEFORE happy offer!
    const bytes = makeTermsBytes();
    assert.equal((await w.buyer.ex.offer(id, bytes, w.buyer.secret)).code, 'NOT_SELLER', `${tag}: buyer offer -> NOT_SELLER`);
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
    assert.equal((await w.seller.ex.offer(id, bytes, w.buyer.secret)).code, 'WRONG_SIGNER', `${tag}: wrong secret on offer -> WRONG_SIGNER`);

    // Happy v1 offer -> buyer receive -> buyer accept -> seller receive!
    const offer = await w.seller.ex.offer(id, bytes, w.seller.secret);
    assert.equal(offer.ok && offer.value.state === 'offered' && offer.value.type === 'terms-offer', true, `${tag}: v1 offer succeeds`);
    assert.equal(w.seller.ex.select(id).code, 'OUT_OF_ORDER', `${tag}: select after offered -> OUT_OF_ORDER`);
    assert.equal((await w.seller.ex.offer(id, bytes, w.seller.secret)).code, 'OUT_OF_ORDER', `${tag}: double offer -> OUT_OF_ORDER`);

    // Defensive copy of terms.bytes in SessionView!
    const view1 = w.seller.ex.session(id);
    assert.equal(Object.isFrozen(view1) && !('acceptance' in view1), true, `${tag}: v1 SessionView frozen & lacks acceptance`);
    const origFirstByte = view1.terms.bytes[0];
    view1.terms.bytes[0] ^= 0xff;
    assert.equal(w.seller.ex.session(id).terms.bytes[0], origFirstByte, `${tag}: mutating returned SessionView bytes does not mutate internal terms`);

    const bOffer = await w.buyer.ex.receive(offer.value.recipientWrap, w.buyer.secret);
    assert.equal(bOffer.ok && bOffer.value.state === 'offered' && bOffer.value.termsHash === view1.terms.hash, true, `${tag}: buyer receives v1 offer`);

    // Buyer accept guards: non-Uint8Array, wrong role, modified bytes, expired acceptBefore!
    assert.equal((await w.seller.ex.accept(id, bytes, w.seller.secret)).code, 'NOT_COUNTERPARTY', `${tag}: seller accept -> NOT_COUNTERPARTY`);
    assert.equal((await w.buyer.ex.accept(id, 'bad', w.buyer.secret)).code, 'INVALID_INPUT', `${tag}: non-Uint8Array accept -> INVALID_INPUT`);
    const mutatedBytes = new Uint8Array(bytes);
    mutatedBytes[0] ^= 1;
    assert.equal((await w.buyer.ex.accept(id, mutatedBytes, w.buyer.secret)).code, 'TERMS_MISMATCH', `${tag}: modified bytes on accept -> TERMS_MISMATCH`);
    w.clock.now = Number(SET.terms.acceptBeforeSeconds);
    assert.equal((await w.buyer.ex.accept(id, bytes, w.buyer.secret)).code, 'AD_EXPIRED', `${tag}: accept past adExpires -> AD_EXPIRED`);
    w.clock.now = BASE_NOW;

    const accept = await w.buyer.ex.accept(id, bytes, w.buyer.secret);
    assert.equal(accept.ok && accept.value.state === 'accepted', true, `${tag}: v1 buyer accept succeeds`);
    const sAccept = await w.seller.ex.receive(accept.value.recipientWrap, w.seller.secret);
    assert.equal(sAccept.ok && sAccept.value.state === 'accepted', true, `${tag}: seller receives v1 accept`);
    // Cannot cancel or reject once accepted!
    assert.equal((await w.buyer.ex.cancel(id, 'declined', w.buyer.secret)).code, 'OUT_OF_ORDER', `${tag}: cancel after accepted -> OUT_OF_ORDER`);
    assert.equal((await w.buyer.ex.reject(id, 'declined', w.buyer.secret)).code, 'OUT_OF_ORDER', `${tag}: reject after accepted -> OUT_OF_ORDER`);
  } finally {
    w.close();
  }

  // 3. Registry network id ('local-evm') ad match vs wrong adNetwork refusal, hashTerms fault, reject/cancel & re-take!
  const wNet = await createWorld(rng, { d1: false, adNetwork: 'local-evm' });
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
    // After rejected (offered session was NOT untrusted intake!), buyer CAN re-take immediately!
    const t2 = await wNet.buyer.ex.take(wNet.key, SET.terms.buyer, wNet.buyer.secret);
    assert.equal(t2.ok && t2.value.sessionId !== t.value.sessionId, true, `${tag}: buyer re-takes after rejected`);
    const sT2 = await wNet.seller.ex.receive(t2.value.recipientWrap, wNet.seller.secret);
    assert.equal(sT2.ok && sT2.value.sessionId === t2.value.sessionId, true, `${tag}: seller accepts re-take after offered+rejected`);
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
  let badHashMode = 'throw';
  const wBadNet = await createWorld(rng, {
    d1: false,
    adNetwork: 'eip155:999',
    sellerOpts: { hashTerms: r => (badHashMode === 'throw' ? (() => { throw new Error('h'); })() : badHashMode === 'bad' ? 'not-hex' : hashTerms(r)) },
  });
  try {
    const t = await wBadNet.buyer.ex.take(wBadNet.key, SET.terms.buyer, wBadNet.buyer.secret);
    await wBadNet.seller.ex.receive(t.value.recipientWrap, wBadNet.seller.secret);
    assert.equal((await wBadNet.seller.ex.offer(t.value.sessionId, makeTermsBytes(), wBadNet.seller.secret)).code, 'AD_MISMATCH', `${tag}: wrong adNetwork -> AD_MISMATCH`);
  } finally {
    wBadNet.close();
  }
  const wBadHash = await createWorld(rng, {
    d1: false,
    sellerOpts: { hashTerms: r => (badHashMode === 'throw' ? (() => { throw new Error('h'); })() : 'not-hex64') },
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

  // 4. Exhaustive receive() & take() refusal matrix: WRAP_INVALID, WRONG_SIGNER, MALFORMED, NOT_ADDRESSED, EXPIRED, NOT_SELLER, NOT_COUNTERPARTY, HASH_MISMATCH, REVISION_MISMATCH, AD_UNAVAILABLE, AD_EXPIRED, pendingTakes races, close()!
  const wRef = await createWorld(rng, { d1: false, sellerOpts: { messageTtlSeconds: 60 }, buyerOpts: { maxSessions: 1 } });
  try {
    // take() input & ad guards!
    assert.equal((await wRef.buyer.ex.take(123, SET.terms.buyer, wRef.buyer.secret)).code, 'INVALID_INPUT', `${tag}: non-string adKey -> INVALID_INPUT`);
    assert.equal((await wRef.buyer.ex.take(wRef.key, '0x123', wRef.buyer.secret)).code, 'INVALID_INPUT', `${tag}: bad buyerAddress -> INVALID_INPUT`);
    assert.equal((await wRef.buyer.ex.take('missing-key', SET.terms.buyer, wRef.buyer.secret)).code, 'AD_UNAVAILABLE', `${tag}: unknown adKey -> AD_UNAVAILABLE`);
    assert.equal((await wRef.seller.ex.take(wRef.key, SET.terms.buyer, wRef.seller.secret)).code, 'NOT_SELLER', `${tag}: seller taking own ad -> NOT_SELLER`);
    assert.equal((await wRef.buyer.ex.take(wRef.key, SET.terms.buyer, wRef.seller.secret)).code, 'WRONG_SIGNER', `${tag}: wrong secret on take -> WRONG_SIGNER`);

    // Invalid clock on take & receive!
    wRef.clock.now = -1;
    assert.equal((await wRef.buyer.ex.take(wRef.key, SET.terms.buyer, wRef.buyer.secret)).code, 'INVALID_INPUT', `${tag}: negative clock on take -> INVALID_INPUT`);
    assert.equal((await wRef.seller.ex.receive({}, wRef.seller.secret)).code, 'INVALID_INPUT', `${tag}: negative clock on receive -> INVALID_INPUT`);
    wRef.clock.now = BASE_NOW + 1800;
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
    // Expired envelope (expires <= now)!
    assert.equal((await wRef.seller.ex.receive(await wrapFor(wRef.buyer, wRef.seller.pub, { ...validEnvBase, expiresAtSeconds: String(BASE_NOW) }), wRef.seller.secret)).code, 'EXPIRED', `${tag}: expires <= now -> EXPIRED`);
    // Excessive lifetime > MAX_MESSAGE_LIFETIME_SECONDS!
    assert.equal((await wRef.seller.ex.receive(await wrapFor(wRef.buyer, wRef.seller.pub, { ...validEnvBase, expiresAtSeconds: String(BASE_NOW + MAX_MESSAGE_LIFETIME_SECONDS + 1) }), wRef.seller.secret)).code, 'MALFORMED', `${tag}: expires > now+MAX_MESSAGE_LIFETIME -> MALFORMED`);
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

    // Now do real offer so we can test REVISION_MISMATCH and HASH_MISMATCH on accept & cancel!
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
    // Seller sending terms-accept to buyer -> NOT_COUNTERPARTY!
    assert.equal((await wRef.buyer.ex.receive(await wrapFor(wRef.seller, wRef.buyer.pub, { ...badRevAcc, sender: wRef.seller.pub, recipient: wRef.buyer.pub, body: { revision: '1' } }), wRef.buyer.secret)).code, 'NOT_COUNTERPARTY', `${tag}: seller sending terms-accept -> NOT_COUNTERPARTY`);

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
});

// ============================================================================
// TEST 4: D1 Peer Acceptance Complete Lifecycle, DOWNGRADE, peerBad, Tombstones, BUSY/DUPLICATE & acceptanceStatus
// ============================================================================
test('PBT: D1 peer acceptance lifecycle, DOWNGRADE refusal, peerBad codes, durable tombstones, BUSY/DUPLICATE & acceptanceStatus', async () => {
  const seed = 0x51a7e004;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=exchange-d1`;

  // 1. D1 refuses v1 offer/accept locally (ACCEPTANCE_REQUIRED) and remotely (DOWNGRADE), while v1 take/cancel/reject work!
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

  // 2. Full D1 lifecycle + acceptanceStatement matrix + verifyStatement/admit/tombstone integrity & peerBad mapping + acceptanceStatus!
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

    // acceptanceStatement refusal matrix!
    assert.equal((await w.seller.ex.acceptanceStatement('missing', bytes, String(BASE_NOW + 5000))).code, 'UNKNOWN_SESSION', `${tag}: unknown session statement -> UNKNOWN_SESSION`);
    assert.equal((await w.seller.ex.acceptanceStatement(id, 'bad', String(BASE_NOW + 5000))).code, 'INVALID_INPUT', `${tag}: non-bytes statement -> INVALID_INPUT`);
    assert.equal((await w.seller.ex.acceptanceStatement(id, bytes, '0')).code, 'INVALID_INPUT', `${tag}: zero notAfter -> INVALID_INPUT`);
    assert.equal((await w.seller.ex.acceptanceStatement(id, bytes, '18446744073709551616')).code, 'INVALID_INPUT', `${tag}: u64 overflow notAfter -> INVALID_INPUT`);
    assert.equal((await w.seller.ex.acceptanceStatement(id, bytes, String(BASE_NOW))).code, 'EXPIRED', `${tag}: notAfter <= now -> EXPIRED`);
    assert.equal((await w.buyer.ex.acceptanceStatement(id, bytes, String(BASE_NOW + 5000))).code, 'OUT_OF_ORDER', `${tag}: buyer statement before offer -> OUT_OF_ORDER`);
    const farTerms = makeTermsBytes({ acceptBeforeSeconds: String(BASE_NOW + MAX_PEER_ACCEPT_HORIZON_SECONDS + 10), escrowExpirySeconds: String(BASE_NOW + MAX_PEER_ACCEPT_HORIZON_SECONDS + 86_400) });
    const horizonRes = await w.seller.ex.acceptanceStatement(id, farTerms, String(BASE_NOW + 5000));
    assert.equal(horizonRes.ok === false && horizonRes.code === 'LIMIT_EXCEEDED' && horizonRes.reason === 'accept-horizon', true, `${tag}: acceptBefore beyond horizon -> LIMIT_EXCEEDED accept-horizon`);

    const sStmt = await w.seller.ex.acceptanceStatement(id, bytes, String(BASE_NOW + 5000));
    assert.equal(sStmt.ok && sStmt.value.binding.role === 'seller' && sStmt.value.binding.ownMessagingKey === w.seller.pub && sStmt.value.binding.counterpartyMessagingKey === w.buyer.pub, true, `${tag}: valid seller acceptanceStatement`);

    // offerWithAcceptance refusal matrix: bad wire, binding mismatch, peerBad codes, verifyStatement integrity, admit integrity!
    assert.equal((await w.seller.ex.offerWithAcceptance(id, bytes, { bogus: true }, w.seller.secret)).code, 'INVALID_INPUT', `${tag}: bad wire -> INVALID_INPUT`);
    assert.equal((await w.seller.ex.offerWithAcceptance(id, bytes, makeWire(sStmt.value, { bindingOver: { role: 'buyer' } }), w.seller.secret)).code, 'ACCEPTANCE_REFUSED', `${tag}: wrong role in wire -> ACCEPTANCE_REFUSED`);
    assert.equal((await w.seller.ex.offerWithAcceptance(id, bytes, makeWire(sStmt.value, { bindingOver: { account: randAddress(rng) } }), w.seller.secret)).code, 'ACCEPTANCE_REFUSED', `${tag}: wrong account in wire -> ACCEPTANCE_REFUSED`);

    // peerBad complete mapping table + reason validation!
    for (const [portCode, reason, expectedCode, expectedReason] of [
      ['TOMBSTONED', undefined, 'TOMBSTONED', undefined],
      ['CONFLICT', undefined, 'ACCEPTANCE_CONFLICT', undefined],
      ['LIMIT_EXCEEDED', 'per-peer-cap', 'LIMIT_EXCEEDED', 'per-peer-cap'],
      ['EXPIRED', undefined, 'EXPIRED', undefined],
      ['UNSUPPORTED', 'eip7702-delegated', 'UNSUPPORTED_ACCOUNT', 'eip7702-delegated'],
      ['UNSUPPORTED', 'Bad Reason With Spaces!', 'UNSUPPORTED_ACCOUNT', undefined],
      ['UNAUTHORIZED', undefined, 'ACCEPTANCE_REFUSED', undefined],
      ['INVALID_INPUT', undefined, 'ACCEPTANCE_REFUSED', undefined],
      ['WRONG_CHAIN', undefined, 'ACCEPTANCE_REFUSED', undefined],
      ['TIMEOUT', undefined, 'ACCEPTANCE_UNAVAILABLE', undefined],
      ['LOCKED', undefined, 'ACCEPTANCE_UNAVAILABLE', undefined],
      ['UNKNOWN_CUSTOM_CODE', undefined, 'ACCEPTANCE_UNAVAILABLE', undefined],
    ]) {
      w.seller.ports.verifyRefuse = { ok: false, code: portCode, ...(reason ? { reason } : {}) };
      const r = await w.seller.ex.offerWithAcceptance(id, bytes, makeWire(sStmt.value), w.seller.secret);
      assert.equal(r.ok === false && r.code === expectedCode && r.reason === expectedReason, true, `${tag} peerBad:${portCode}/${reason} -> ${expectedCode}`);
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

    // Happy D1 offerWithAcceptance (erc1271 scheme too!) + buyer receive!
    w.seller.ports.scheme = 'erc1271';
    const offer = await w.seller.ex.offerWithAcceptance(id, bytes, makeWire(sStmt.value), w.seller.secret);
    assert.equal(offer.ok && offer.value.state === 'offered', true, `${tag}: D1 offerWithAcceptance succeeds`);
    assert.equal(w.seller.ex.session(id).acceptance.sellerRecorded === true && w.seller.ex.session(id).acceptance.buyerRecorded === false, true, `${tag}: seller SessionView records sellerRecorded=true`);
    assert.equal((await w.seller.ex.acceptanceStatement(id, bytes, String(BASE_NOW + 5000))).code, 'OUT_OF_ORDER', `${tag}: seller statement after offered -> OUT_OF_ORDER`);

    // Single-flight BUSY on concurrent acceptanceStatus & seller-only acceptanceStatus ('display', 'accept', 'fund')!
    const holdVerify = deferred();
    w.seller.ports.verifyHold = holdVerify;
    const ac = new AbortController();
    const statusInFlight = w.seller.ex.acceptanceStatus(id, 'accept', ac.signal);
    const busySecond = await w.seller.ex.acceptanceStatus(id, 'display');
    assert.equal(busySecond.code, 'BUSY', `${tag}: concurrent acceptanceStatus while verifying -> BUSY`);
    w.seller.ports.verifyHold = null;
    holdVerify.resolve();
    const stSellerOnly = await statusInFlight;
    assert.equal(stSellerOnly.ok && stSellerOnly.value.state === 'seller-verified' && stSellerOnly.value.seller.scheme === 'erc1271', true, `${tag}: seller-only accept status returns seller-verified`);
    assert.equal(w.seller.ports.verifySignal, ac.signal, `${tag}: AbortSignal forwarded to verifier.verify`);
    assert.equal((await w.seller.ex.acceptanceStatus(id, 'fund')).code, 'OUT_OF_ORDER', `${tag}: seller-only fund status -> OUT_OF_ORDER`);

    // Buyer receives v2 offer -> single-flight DUPLICATE for identical in-flight rumor & BUSY for concurrent verify!
    const holdBuyer = deferred();
    w.buyer.ports.verifyHold = holdBuyer;
    const bRecv1 = w.buyer.ex.receive(offer.value.recipientWrap, w.buyer.secret);
    // Let bRecv1 pass unwrapGiftWrap into verifier.verify by polling? No polling needed: check once after awaiting unwrap?
    // Actually unwrapGiftWrap is async crypto; await status/verify entry cleanly via a callback!
    const bRecv1Done = bRecv1;
    w.buyer.ports.verifyHold = null;
    holdBuyer.resolve();
    const gotOffer = await bRecv1Done;
    assert.equal(gotOffer.ok && gotOffer.value.state === 'offered' && gotOffer.value.acceptance.role === 'seller', true, `${tag}: buyer receives D1 v2 offer`);

    // Buyer acceptanceStatement with mismatched bytes -> TERMS_MISMATCH!
    const badBytes = new Uint8Array(bytes);
    badBytes[1] ^= 1;
    assert.equal((await w.buyer.ex.acceptanceStatement(id, badBytes, String(BASE_NOW + 5000))).code, 'TERMS_MISMATCH', `${tag}: buyer acceptanceStatement mismatched bytes -> TERMS_MISMATCH`);
    const bStmt = await w.buyer.ex.acceptanceStatement(id, bytes, String(BASE_NOW + 5000));
    assert.equal(bStmt.ok && bStmt.value.binding.role === 'buyer', true, `${tag}: valid buyer acceptanceStatement`);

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
    assert.equal(sAccDone.ok && sAccDone.value.state === 'accepted' && sAccDone.value.acceptance.role === 'buyer', true, `${tag}: seller receives D1 v2 accept`);

    // acceptanceStatus both-verified: display, accept, fund + exact FUNDING_SAFETY_MARGIN_SECONDS boundary!
    const stBothDisp = await w.seller.ex.acceptanceStatus(id, 'display');
    assert.equal(stBothDisp.ok && stBothDisp.value.state === 'both-verified' && stBothDisp.value.label === BOTH_VERIFIED_LABEL && stBothDisp.value.economicPreparationAllowed === false, true, `${tag}: both-verified display returns BOTH_VERIFIED_LABEL`);
    const stFundOk = await w.seller.ex.acceptanceStatus(id, 'fund');
    assert.equal(stFundOk.ok && stFundOk.value.state === 'both-verified', true, `${tag}: fund status passes when margin > FUNDING_SAFETY_MARGIN_SECONDS`);

    // Exact boundary: effectiveNotAfter - now === FUNDING_SAFETY_MARGIN_SECONDS -> EXPIRED funding-margin!
    const effDeadline = Number(stFundOk.value.seller.effectiveNotAfterSeconds);
    w.clock.now = effDeadline - FUNDING_SAFETY_MARGIN_SECONDS;
    const stMarginEq = await w.seller.ex.acceptanceStatus(id, 'fund');
    assert.equal(stMarginEq.ok === false && stMarginEq.code === 'EXPIRED' && stMarginEq.reason === 'funding-margin', true, `${tag}: fund status at exact FUNDING_SAFETY_MARGIN_SECONDS -> EXPIRED funding-margin`);
    w.clock.now = effDeadline - FUNDING_SAFETY_MARGIN_SECONDS - 1;
    assert.equal((await w.seller.ex.acceptanceStatus(id, 'fund')).ok, true, `${tag}: fund status at margin+1 succeeds`);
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

    // Replay status port failure on 1st vs 2nd tombstone check in acceptanceStatus!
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
    w.seller.ports.statusOverride = null;
  } finally {
    w.close();
  }

  // 3. Durable tombstones on reject/cancel & racing withdrawal vs incoming v2 accept (L1134)!
  const wTomb = await createWorld(rng, { d1: true });
  try {
    const take = await wTomb.buyer.ex.take(wTomb.key, SET.terms.buyer, wTomb.buyer.secret);
    const id = take.value.sessionId;
    await wTomb.seller.ex.receive(take.value.recipientWrap, wTomb.seller.secret);
    const bytes = makeTermsBytes();
    const sStmt = await wTomb.seller.ex.acceptanceStatement(id, bytes, String(BASE_NOW + 5000));
    const off = await wTomb.seller.ex.offerWithAcceptance(id, bytes, makeWire(sStmt.value), wTomb.seller.secret);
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

  // Tombstone failure prevents reject state transition; tombstoned terms refused BEFORE verifier.verify!
  const wRej = await createWorld(rng, { d1: true });
  try {
    const take = await wRej.buyer.ex.take(wRej.key, SET.terms.buyer, wRej.buyer.secret);
    const id = take.value.sessionId;
    await wRej.seller.ex.receive(take.value.recipientWrap, wRej.seller.secret);
    const bytes = makeTermsBytes();
    const sStmt = await wRej.seller.ex.acceptanceStatement(id, bytes, String(BASE_NOW + 5000));
    const off = await wRej.seller.ex.offerWithAcceptance(id, bytes, makeWire(sStmt.value), wRej.seller.secret);
    await wRej.buyer.ex.receive(off.value.recipientWrap, wRej.buyer.secret);
    // If tombstone port refuses, buyer reject fails AND session stays 'offered'!
    wRej.buyer.ports.tombstoneRefuse = { ok: false, code: 'UNAVAILABLE' };
    assert.equal((await wRej.buyer.ex.reject(id, 'declined', wRej.buyer.secret)).code, 'ACCEPTANCE_UNAVAILABLE', `${tag}: tombstone failure blocks reject`);
    assert.equal(wRej.buyer.ex.session(id).state, 'offered', `${tag}: session stays offered after tombstone failure`);
    wRej.buyer.ports.tombstoneRefuse = null;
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

    // 5. Exhaustive restoreCheckpoint refusal matrix!
    const refEx = makeFresh(w.seller, w.seller.ports);
    try {
      // Input, signer, abort, concurrent BUSY!
      assert.equal((await refEx.restoreCheckpoint(sellerCp.value, 'bad-secret')).code, 'INVALID_INPUT', `${tag}: non-Uint8Array secret -> INVALID_INPUT`);
      assert.equal((await refEx.restoreCheckpoint(sellerCp.value, new Uint8Array(16))).code, 'INVALID_INPUT', `${tag}: short secret -> INVALID_INPUT`);
      assert.equal((await refEx.restoreCheckpoint(sellerCp.value, w.seller.secret, 'not-signal')).code, 'INVALID_INPUT', `${tag}: non-AbortSignal -> INVALID_INPUT`);
      const preAbort = new AbortController();
      preAbort.abort();
      const abRes = await refEx.restoreCheckpoint(sellerCp.value, w.seller.secret, preAbort.signal);
      assert.equal(abRes.ok === false && abRes.code === 'ACCEPTANCE_UNAVAILABLE' && abRes.acceptance === 'CANCELLED', true, `${tag}: pre-aborted signal -> CANCELLED`);
      assert.equal((await refEx.restoreCheckpoint({ invalid: true }, w.seller.secret)).code, 'INVALID_INPUT', `${tag}: invalid checkpoint -> INVALID_INPUT`);
      assert.equal((await refEx.restoreCheckpoint(buyerCp.value, w.seller.secret)).code, 'WRONG_SIGNER', `${tag}: buyer checkpoint on seller exchange -> WRONG_SIGNER`);
      assert.equal((await refEx.restoreCheckpoint(sellerCp.value, w.buyer.secret)).code, 'WRONG_SIGNER', `${tag}: wrong secret key -> WRONG_SIGNER`);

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

      // completeHistory refusals: tombstoned, non-boolean tombstoned, missing sellerRecorded / buyerRecorded, admit returning 'recorded' instead of 'duplicate', expired effectiveNotAfter!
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

        // Tampered wrap inside checkpoint: bad wrap ciphertext -> WRAP_INVALID; mismatched termsHash -> HASH_MISMATCH; wrong revision -> REVISION_MISMATCH; admittedAt >= expires -> MALFORMED!
        const badWrap = await signEvent({ kind: 1059, created_at: BASE_NOW, tags: [['p', w.seller.pub]], content: 'not-valid-nip44' }, w.seller.secret, PROVIDER);
        assert.equal((await fresh2.restoreCheckpoint({
          ...sellerCp.value,
          history: [{ type: 'terms-offer', admittedAtSeconds: BASE_NOW, wrap: badWrap }, sellerCp.value.history[1]],
        }, w.seller.secret)).code, 'WRAP_INVALID', `${tag}: undecryptable history wrap -> WRAP_INVALID`);

        // admittedAt >= expires -> MALFORMED!
        assert.equal((await fresh2.restoreCheckpoint({
          ...sellerCp.value,
          history: [
            { ...sellerCp.value.history[0], admittedAtSeconds: BASE_NOW + 900 },
            { ...sellerCp.value.history[1], admittedAtSeconds: BASE_NOW + 900 },
          ],
        }, w.seller.secret)).code, 'MALFORMED', `${tag}: admittedAt >= expires -> MALFORMED`);

        // admittedAt > now + skew -> MALFORMED!
        assert.equal((await fresh2.restoreCheckpoint({
          ...sellerCp.value,
          history: [
            { ...sellerCp.value.history[0], admittedAtSeconds: w.clock.now + MAX_FUTURE_SKEW_SECONDS + 5 },
            { ...sellerCp.value.history[1], admittedAtSeconds: w.clock.now + MAX_FUTURE_SKEW_SECONDS + 5 },
          ],
        }, w.seller.secret)).code, 'MALFORMED', `${tag}: admittedAt > now+skew -> MALFORMED`);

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
        } finally {
          tightEx.close();
          obEx.close();
        }

        // Replay budget cap on restore: maxSeenMessagesPerSession=1 with 2 live history wraps -> LIMIT_EXCEEDED!
        const tightReplay = makeFresh(w.seller, w.seller.ports, { maxSeenMessagesPerSession: 1 });
        try {
          assert.equal((await tightReplay.restoreCheckpoint(sellerCp.value, w.seller.secret)).code, 'LIMIT_EXCEEDED', `${tag}: restore exceeding maxSeenMessagesPerSession -> LIMIT_EXCEEDED`);
        } finally {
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

  const ROUNDS = 10;
  for (let round = 0; round < ROUNDS; round++) {
    const isD1 = round % 2 === 0;
    const orderId = randHex(rng, 32);
    const w = await createWorld(rng, {
      d1: isD1,
      orderId,
      sellerOpts: { maxSessions: 6, maxSessionsPerAd: 4, maxIntakeSessions: 3, maxIntakeSessionsPerAd: 2, maxSeenMessages: 24, maxSeenMessagesPerSession: 8, messageTtlSeconds: 300 },
      buyerOpts: { maxSessions: 6, maxSessionsPerAd: 4, maxSeenMessages: 24, maxSeenMessagesPerSession: 8, messageTtlSeconds: 300 },
    });
    const roundTag = `${tag} round=${round} mode=${isD1 ? 'd1' : 'v1'}`;
    try {
      const actionPick = Math.floor(rng() * 3); // 0=accept (+checkpoint if D1), 1=reject, 2=cancel
      const amount = String(1_000_000_000_000_000_000n + BigInt(Math.floor(rng() * 900_000_000)) * 1_000_000_000n);
      const sellerNonce = randHex(rng, 32);
      const bytes = makeTermsBytes({ orderId, amountBaseUnits: amount, sellerNonce });

      if (isD1 && actionPick === 0) {
        const done = await runD1Accepted(w, { bytes, selectSeller: round % 4 === 0 });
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

        if (actionPick === 2 && rng() < 0.5) {
          // Pre-offer cancel by buyer or seller!
          const bySeller = rng() < 0.5;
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

          if (!isD1 && actionPick === 0) {
            const acc = await w.buyer.ex.accept(id, bytes, w.buyer.secret);
            assert.equal(acc.ok && acc.value.state === 'accepted', true, `${roundTag}: v1 accept succeeds`);
            assert.equal((await w.seller.ex.receive(acc.value.recipientWrap, w.seller.secret)).value.state, 'accepted', `${roundTag}: seller receives v1 accept`);
          } else if (actionPick === 1) {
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
});
