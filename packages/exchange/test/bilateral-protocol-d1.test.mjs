// Comprehensive functional, adversarial, and regression tests for bilateral trade protocol & D1 peer acceptance:
// - Objective 2: Request-bound buyer cancellation of refused/stale offers & symmetric seller cancellation
// - Objective 3 (C06-L12-W2): Listing withdrawal, conflict, consumption, and latest/finalized funding-observation veto
// - Objective 4 (L03-4): Acceptance deadline & D1 horizon enforcement at exchange boundaries
// - Objective 5: Renegotiation tombstones, delayed/reordered messages, concurrent buyers, checkpoint JSON & settlement binding
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { RegistryService } from '../../domain/src/registry.ts';
import { TERMS_REVIEW_FORMAT } from '../../domain/index.ts';
import { evmTermsHash } from '../../wallet/src/evm-terms.ts';
import { createUnsignedEvent, createSeal, createGiftWrap, createLocalNobleNostrProvider } from '../../nostr-crypto/index.ts';
import { createAdEvent, createDeletionEvent, createOrderBook } from '../../relay/index.ts';
import {
  createRelayEventCrypto, createTermsExchange, adAddress, adBookKey, encodeEnvelope, envelopeTags, encodeEnvelopeV2,
  serializeExchangeCheckpoint, parseExchangeCheckpointJson, MAX_PEER_ACCEPT_HORIZON_SECONDS,
} from '../index.ts';

const dir = new URL('../../domain/test/fixtures/local-evm-scenario/', import.meta.url);
const scenario = JSON.parse(await readFile(new URL('scenario.json', dir), 'utf8'));
const registry = new RegistryService();
assert.equal((await registry.load(new Uint8Array(await readFile(new URL('registry.json', dir))), scenario.registrySha256)).ok, true);

const provider = createLocalNobleNostrProvider();
const NOW = 1_699_990_000;
const set = scenario.sets.native;
const ORDER = set.terms.orderId;
const ZERO = `0x${'0'.repeat(40)}`;
const ANCHOR_HASH = '0x' + '11'.repeat(32);
const SIG = '0x' + 'ab'.repeat(65);
const utf8 = new TextEncoder();

const termsBytes = (terms = set.terms) => utf8.encode(JSON.stringify({ format: TERMS_REVIEW_FORMAT, terms, privateAgreement: set.privateAgreementInput }));
const hashTerms = r => evmTermsHash({ chainId: r.network.chainId, verifyingContract: r.deployment.address }, {
  orderId: r.orderId, revision: r.revision, networkId: r.network.id, deploymentId: r.deployment.id, seller: r.seller, buyer: r.buyer,
  assetKind: r.asset.kind, asset: r.asset.address ?? ZERO, amountBaseUnits: r.amountBaseUnits, privateAgreementHash: r.privateAgreementSha256,
  capabilitiesHash: r.capabilitiesSha256, sellerNonce: r.sellerNonce, acceptBeforeSeconds: r.acceptBeforeSeconds, escrowExpirySeconds: r.escrowExpirySeconds,
});
const nodeSha256 = async bytes => { const d = createHash('sha256').update(bytes).digest(); return d.buffer.slice(d.byteOffset, d.byteOffset + 32); };
const ok = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const fail = (result, code, reason) => {
  assert.equal(result.ok, false, `expected ${code}, got ${JSON.stringify(result)}`);
  assert.equal(result.code, code, JSON.stringify(result));
  if (reason !== undefined) assert.equal(result.reason, reason, JSON.stringify(result));
  return result;
};
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

function fakePorts() {
  const calls = [], tombstones = new Set(), bindings = new Map();
  const ports = {
    calls, tombstones, bindings, refuse: null, scheme: 'eoa', hold: null, replayRefuse: null, tombstoneHold: null, tombstoneRefuse: null,
    verifier: {
      async verify(request) {
        calls.push({ port: 'verify', request });
        if (ports.hold) await ports.hold.promise;
        if (ports.refuse) return typeof ports.refuse === 'function' ? ports.refuse(request) : ports.refuse;
        const b = request.acceptance.binding;
        const deadline = [BigInt(b.notAfterSeconds), BigInt(request.reviewed.acceptBeforeSeconds),
          ...(request.envelopeExpiresAtSeconds === null ? [] : [BigInt(request.envelopeExpiresAtSeconds)])].reduce((x, y) => x < y ? x : y);
        if (BigInt(request.nowSeconds) >= deadline) return { ok: false, code: 'EXPIRED' };
        return {
          ok: true,
          value: Object.freeze({
            scheme: ports.scheme, binding: b, termsHash: request.termsHash, bindingHash: 'cd'.repeat(32),
            effectiveNotAfterSeconds: deadline.toString(), anchor: { height: '16', hash: '0x' + '12'.repeat(32), timestamp: String(request.nowSeconds) },
            finality: 'unfinalized', economicPreparationAllowed: false,
          }),
        };
      },
    },
    replay: {
      async admit(evidence, scope) {
        calls.push({ port: 'admit', evidence, scope });
        if (ports.replayRefuse) return ports.replayRefuse;
        if (tombstones.has(evidence.termsHash)) return { ok: false, code: 'TOMBSTONED' };
        const key = `${evidence.termsHash}:${evidence.binding.role}`, previous = bindings.get(key);
        if (previous && JSON.stringify(previous) !== JSON.stringify(evidence.binding)) return { ok: false, code: 'CONFLICT' };
        bindings.set(key, evidence.binding);
        return { ok: true, value: { status: previous ? 'duplicate' : 'recorded' } };
      },
      async tombstone(termsHash, scope) {
        calls.push({ port: 'tombstone', termsHash, scope });
        if (ports.tombstoneHold) await ports.tombstoneHold.promise;
        if (ports.tombstoneRefuse) return ports.tombstoneRefuse;
        tombstones.add(termsHash);
        return { ok: true, value: undefined };
      },
      async status(termsHash) {
        calls.push({ port: 'status', termsHash });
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

async function party() {
  const k = await provider.generate();
  return { secret: k.secretKey, pub: k.publicKey, crypto: await createRelayEventCrypto(provider, k.secretKey) };
}

function makeAd(seller, overrides = {}, createdAt = NOW) {
  return createAdEvent(seller.crypto, {
    app: 'p2p-offramp', v: 1, orderId: ORDER, revision: 1, networkId: 'eip155:31337', assetId: 'native',
    amountMin: '1000000000000000000', amountMax: '2000000000000000000', currency: 'USD', railClass: 'bank-transfer',
    expiresAtSeconds: String(createdAt + 1800), maker: seller.pub, ...overrides,
  }, createdAt);
}

async function world({ d1 = true, now = NOW, sellerObserver, buyerObserver } = {}) {
  const clock = { now }, seller = await party(), buyer = await party(), buyer2 = await party();
  const make = (who, observer) => {
    const ports = d1 ? fakePorts() : null;
    const book = createOrderBook({ nowSeconds: () => clock.now, verifier: who.crypto });
    const ex = createTermsExchange({
      provider, selfPublicKey: who.pub, ads: book, registry, hashTerms, now: () => clock.now, sha256: nodeSha256,
      ...(ports ? { peerAcceptance: { verifier: ports.verifier, replay: ports.replay } } : {}),
      ...(observer ? { fundingObserver: observer } : {}),
    });
    return { book, ex, ports };
  };
  const s = make(seller, sellerObserver), b = make(buyer, buyerObserver), b2 = make(buyer2);
  const ad = await makeAd(seller, {}, now);
  for (const peer of [s, b, b2]) assert.equal(peer.book.ingest(ad), 'accepted');
  return {
    clock, ad, seller: { ...seller, ...s }, buyer: { ...buyer, ...b }, buyer2: { ...buyer2, ...b2 },
    key: adBookKey(seller.pub, ORDER), address: adAddress(seller.pub, ORDER),
    close() { s.ex.close(); b.ex.close(); b2.ex.close(); seller.crypto.dispose(); buyer.crypto.dispose(); buyer2.crypto.dispose(); },
  };
}

const wire = statement => ({ binding: { ...statement.binding }, termsSignature: SIG, bindingSignature: SIG });

async function craft(from, to, content, tags, createdAt = NOW) {
  const rumor = createUnsignedEvent(from.pub, { kind: 14, created_at: createdAt, tags, content });
  return createGiftWrap(await createSeal(rumor, from.secret, to.pub, provider, createdAt), to.pub, provider, createdAt);
}

async function toTaken(w, buyer = w.buyer) {
  const take = ok(await buyer.ex.take(w.key, set.terms.buyer, buyer.secret));
  ok(await w.seller.ex.receive(take.recipientWrap, w.seller.secret));
  return { id: take.sessionId, take };
}

async function toOfferedD1(w, { buyer = w.buyer, terms = set.terms, notAfter = NOW + 5000, deliver = true } = {}) {
  const { id, take } = await toTaken(w, buyer);
  const bytes = termsBytes(terms);
  const st = ok(await w.seller.ex.acceptanceStatement(id, bytes, String(notAfter)));
  const offer = ok(await w.seller.ex.offerWithAcceptance(id, bytes, wire(st), w.seller.secret));
  if (deliver) ok(await buyer.ex.receive(offer.recipientWrap, buyer.secret));
  return { id, take, bytes, st, offer };
}

async function toAcceptedD1(w, opts = {}) {
  const offered = await toOfferedD1(w, opts);
  const buyer = opts.buyer ?? w.buyer;
  const notAfter = opts.notAfter ?? NOW + 5000;
  const bst = ok(await buyer.ex.acceptanceStatement(offered.id, offered.bytes, String(notAfter)));
  const accept = ok(await buyer.ex.acceptWithAcceptance(offered.id, offered.bytes, wire(bst), buyer.secret));
  ok(await w.seller.ex.receive(accept.recipientWrap, w.seller.secret));
  return { ...offered, bst, accept };
}

// ---------- Objective 2: Request-bound cancellation of refused / stale offers ----------

test('Obj 2: buyer cancelling a D1-refused offer cleanly terminates seller take, tombstones offered terms, and enables immediate re-take', async () => {
  for (const [refusalCode, expectedReceive] of [
    ['UNAUTHORIZED', 'ACCEPTANCE_REFUSED'],
    ['UNSUPPORTED', 'UNSUPPORTED_ACCOUNT'],
  ]) {
    const w = await world();
    try {
      const { id, offer, st } = await toOfferedD1(w, { deliver: false });
      w.buyer.ports.refuse = { ok: false, code: refusalCode };
      fail(await w.buyer.ex.receive(offer.recipientWrap, w.buyer.secret), expectedReceive);
      // Buyer remains taken with no admitted terms; seller is offered with st.termsHash.
      assert.equal(w.buyer.ex.session(id).state, 'taken');
      assert.equal(w.buyer.ex.session(id).terms, null);
      assert.equal(w.seller.ex.session(id).state, 'offered');
      assert.equal(w.seller.ex.session(id).terms.hash, st.termsHash);

      // Buyer cancels the refused offer: sends termsHash bound to the refused offer.
      const cancel = ok(await w.buyer.ex.cancel(id, 'declined', w.buyer.secret));
      assert.equal(cancel.state, 'cancelled');
      assert.equal(w.buyer.ports.tombstones.has(st.termsHash), true, 'buyer durably tombstones refused terms');

      // Seller receives buyer's cancel: terminates the take cleanly (NO dangling offer / HASH_MISMATCH) and tombstones termsHash.
      const gotCancel = ok(await w.seller.ex.receive(cancel.recipientWrap, w.seller.secret));
      assert.equal(gotCancel.state, 'cancelled');
      assert.equal(gotCancel.termsHash, st.termsHash);
      assert.equal(w.seller.ex.session(id).state, 'cancelled');
      assert.equal(w.seller.ports.tombstones.has(st.termsHash), true, 'seller durably tombstones cancelled terms');

      // Buyer can immediately re-take on the same advert and complete a fresh trade with a new nonce.
      w.buyer.ports.refuse = null;
      const freshTerms = { ...set.terms, sellerNonce: 'ef'.repeat(32) };
      const done = await toAcceptedD1(w, { terms: freshTerms });
      assert.notEqual(done.id, id);
      assert.equal(w.seller.ex.session(done.id).state, 'accepted');
      assert.equal(w.buyer.ex.session(done.id).state, 'accepted');
    } finally { w.close(); }
  }
});

test('Obj 2: buyer cancels offers refused for expired envelope, v1 downgrade, review failure, or hash mismatch without stranding seller', async () => {
  // Case A: offer envelope expires in transit while advert is still live.
  {
    const w = await world();
    try {
      const { id, offer, st } = await toOfferedD1(w, { deliver: false });
      w.clock.now = NOW + 901; // offer envelope (ttl 900s) expired; advert (1800s) still live
      fail(await w.buyer.ex.receive(offer.recipientWrap, w.buyer.secret), 'EXPIRED');
      assert.equal(w.buyer.ex.session(id).state, 'taken');
      assert.equal(w.seller.ex.session(id).state, 'offered');
      const cancel = ok(await w.buyer.ex.cancel(id, 'expired', w.buyer.secret));
      const got = ok(await w.seller.ex.receive(cancel.recipientWrap, w.seller.secret));
      assert.equal(got.state, 'cancelled');
      assert.equal(w.seller.ports.tombstones.has(st.termsHash), true);
    } finally { w.close(); }
  }
  // Case B: v1 downgrade offer in D1 mode refused DOWNGRADE, then buyer cancels cleanly.
  {
    const w = await world({ d1: true });
    try {
      const { id, take } = await toTaken(w);
      const fakeHash = evmTermsHash(scenario.domain, set.terms);
      const v1Offer = {
        v: 1, type: 'terms-offer', ad: w.address, orderId: ORDER, sender: w.seller.pub, recipient: w.buyer.pub,
        nonce: take.rumorId, expiresAtSeconds: String(NOW + 600), termsHash: fakeHash,
        body: { terms: new TextDecoder().decode(termsBytes()) },
      };
      const wrap = await craft(w.seller, w.buyer, encodeEnvelope(v1Offer), envelopeTags(v1Offer));
      fail(await w.buyer.ex.receive(wrap, w.buyer.secret), 'DOWNGRADE');
      assert.equal(w.buyer.ex.session(id).state, 'taken');
      // Buyer cancels and carries the refused offer hash.
      const cancel = ok(await w.buyer.ex.cancel(id, 'declined', w.buyer.secret));
      assert.equal(cancel.state, 'cancelled');
    } finally { w.close(); }
  }
  // Case C: v1 exchange where buyer refuses offer with REVIEW_FAILED (corrupt/untrusted terms) then cancels; seller cancels cleanly.
  {
    const w = await world({ d1: false });
    try {
      const { id, take } = await toTaken(w);
      const offer = ok(await w.seller.ex.offer(id, termsBytes(), w.seller.secret));
      // Craft a modified offer with mismatched hash from seller so buyer refuses HASH_MISMATCH, then buyer cancels using the seller's real hash.
      const badTermsHash = evmTermsHash(scenario.domain, set.terms);
      const bogusEnv = {
        v: 1, type: 'terms-offer', ad: w.address, orderId: ORDER, sender: w.seller.pub, recipient: w.buyer.pub,
        nonce: take.rumorId, expiresAtSeconds: String(NOW + 600), termsHash: badTermsHash,
        body: { terms: '{"not":"valid-review-doc"}' },
      };
      const bogusWrap = await craft(w.seller, w.buyer, encodeEnvelope(bogusEnv), envelopeTags(bogusEnv));
      fail(await w.buyer.ex.receive(bogusWrap, w.buyer.secret), 'REVIEW_FAILED');
      const cancel = ok(await w.buyer.ex.cancel(id, 'declined', w.buyer.secret));
      const got = ok(await w.seller.ex.receive(cancel.recipientWrap, w.seller.secret));
      assert.equal(got.state, 'cancelled');
      assert.equal(w.seller.ex.session(id).state, 'cancelled');
      assert.ok(offer);
    } finally { w.close(); }
  }
});

test('Obj 2: symmetric seller cancel while buyer has not admitted offer cleanly cancels buyer take and blocks delayed offer', async () => {
  const w = await world();
  try {
    const { id, offer, st } = await toOfferedD1(w, { deliver: false });
    // Seller offers then cancels before buyer ever receives the offer.
    const sellerCancel = ok(await w.seller.ex.cancel(id, 'withdrawn', w.seller.secret));
    assert.equal(w.seller.ports.tombstones.has(st.termsHash), true);
    assert.equal(w.buyer.ex.session(id).state, 'taken');

    // Buyer receives seller's cancel carrying termsHash: transitions cleanly to cancelled (NOT HASH_MISMATCH).
    const gotCancel = ok(await w.buyer.ex.receive(sellerCancel.recipientWrap, w.buyer.secret));
    assert.equal(gotCancel.state, 'cancelled');
    assert.equal(w.buyer.ex.session(id).state, 'cancelled');

    // Delayed offer arriving afterwards is strictly refused OUT_OF_ORDER.
    fail(await w.buyer.ex.receive(offer.recipientWrap, w.buyer.secret), 'OUT_OF_ORDER');
    assert.equal(w.buyer.ex.session(id).state, 'cancelled');
  } finally { w.close(); }
});

test('Obj 2: buyer cancel of refused offer never affects concurrent buyer B take, prior requestId, or accepted trades', async () => {
  const w = await world();
  try {
    // Buyer A gets refused offer; Buyer B gets valid offer on the SAME advert.
    const a = await toOfferedD1(w, { buyer: w.buyer, terms: set.terms, deliver: false });
    const bTerms = { ...set.terms, sellerNonce: 'bc'.repeat(32) };
    const b = await toOfferedD1(w, { buyer: w.buyer2, terms: bTerms, deliver: true });

    w.buyer.ports.refuse = { ok: false, code: 'UNAUTHORIZED' };
    fail(await w.buyer.ex.receive(a.offer.recipientWrap, w.buyer.secret), 'ACCEPTANCE_REFUSED');
    const cancelA = ok(await w.buyer.ex.cancel(a.id, 'declined', w.buyer.secret));
    ok(await w.seller.ex.receive(cancelA.recipientWrap, w.seller.secret));

    assert.equal(w.seller.ex.session(a.id).state, 'cancelled');
    assert.equal(w.seller.ex.session(b.id).state, 'offered', 'Buyer B take on same ad is untouched');
    assert.equal(w.buyer2.ex.session(b.id).state, 'offered');

    // Buyer B completes acceptance cleanly.
    const bst = ok(await w.buyer2.ex.acceptanceStatement(b.id, b.bytes, String(NOW + 5000)));
    const accB = ok(await w.buyer2.ex.acceptWithAcceptance(b.id, b.bytes, wire(bst), w.buyer2.secret));
    ok(await w.seller.ex.receive(accB.recipientWrap, w.seller.secret));
    assert.equal(w.seller.ex.session(b.id).state, 'accepted');

    // Cancel targeting accepted trade is strictly refused OUT_OF_ORDER.
    fail(await w.buyer2.ex.cancel(b.id, 'withdrawn', w.buyer2.secret), 'OUT_OF_ORDER');
    const forgedCancelB = {
      v: 1, type: 'cancel', ad: w.address, orderId: ORDER, sender: w.buyer2.pub, recipient: w.seller.pub,
      nonce: b.take.rumorId, expiresAtSeconds: String(NOW + 600), termsHash: b.st.termsHash, body: { reason: 'withdrawn' },
    };
    fail(await w.seller.ex.receive(await craft(w.buyer2, w.seller, encodeEnvelope(forgedCancelB), envelopeTags(forgedCancelB)), w.seller.secret), 'OUT_OF_ORDER');
    assert.equal(w.seller.ex.session(b.id).state, 'accepted');

    // Replaying Buyer A's already-processed cancel returns DUPLICATE, and a fresh delayed cancel for Buyer A's old requestId returns UNKNOWN_SESSION.
    w.buyer.ports.refuse = null;
    const a2 = await toTaken(w, w.buyer);
    fail(await w.seller.ex.receive(cancelA.recipientWrap, w.seller.secret), 'DUPLICATE');
    const delayedCancelOldA = {
      v: 1, type: 'cancel', ad: w.address, orderId: ORDER, sender: w.buyer.pub, recipient: w.seller.pub,
      nonce: a.take.rumorId, expiresAtSeconds: String(NOW + 600), termsHash: a.st.termsHash, body: { reason: 'withdrawn' },
    };
    fail(await w.seller.ex.receive(await craft(w.buyer, w.seller, encodeEnvelope(delayedCancelOldA), envelopeTags(delayedCancelOldA)), w.seller.secret), 'UNKNOWN_SESSION');
    assert.equal(w.seller.ex.session(a2.id).state, 'taken');
  } finally { w.close(); }
});

// ---------- Objective 3 (C06-L12-W2): Listing withdrawal, conflict, consumption & funding-observation veto ----------

test('C06-L12-W2: listing withdrawal via NIP-09 deletion or local tombstone refuses new takes, select, and initial offers while allowing already-offered private terms to finish acceptance', async () => {
  // Part 1: NIP-09 deletion in OrderBook refuses new takes and initial offers, while already-offered private terms can still be accepted.
  {
    const w = await world();
    try {
      const { id, bytes } = await toOfferedD1(w);
      const taken2 = await toTaken(w, w.buyer2);
      const del = await createDeletionEvent(w.seller.crypto, w.seller.pub, ORDER, NOW);
      assert.equal(w.buyer.book.ingest(del), 'accepted');
      assert.equal(w.seller.book.ingest(del), 'accepted');
      // New takes, select, and initial offers on the withdrawn listing are refused.
      fail(await w.buyer.ex.take(w.key, set.terms.buyer, w.buyer.secret), 'AD_UNAVAILABLE');
      fail(w.seller.ex.select(taken2.id), 'AD_UNAVAILABLE');
      fail(await w.seller.ex.acceptanceStatement(taken2.id, bytes, String(NOW + 5000)), 'AD_UNAVAILABLE');
      // Already-offered session completes acceptance cleanly under its own deadlines.
      const bst = ok(await w.buyer.ex.acceptanceStatement(id, bytes, String(NOW + 5000)));
      const acc = ok(await w.buyer.ex.acceptWithAcceptance(id, bytes, wire(bst), w.buyer.secret));
      assert.equal(ok(await w.seller.ex.receive(acc.recipientWrap, w.seller.secret)).state, 'accepted');
    } finally { w.close(); }
  }
  // Part 2: Local withdrawListing tombstone blocks new takes, select, and initial offers while preserving already-offered and already-accepted sessions.
  {
    const w = await world();
    try {
      const accepted = await toAcceptedD1(w, { buyer: w.buyer, terms: set.terms });
      const b2Terms = { ...set.terms, sellerNonce: '12'.repeat(32) };
      const offered2 = await toOfferedD1(w, { buyer: w.buyer2, terms: b2Terms, deliver: false });
      const bst2 = ok(await w.buyer2.ex.receive(offered2.offer.recipientWrap, w.buyer2.secret));
      assert.equal(bst2.state, 'offered');
      const buyer2Statement = ok(await w.buyer2.ex.acceptanceStatement(offered2.id, offered2.bytes, String(NOW + 5000)));
      const delayedAccept2 = ok(await w.buyer2.ex.acceptWithAcceptance(offered2.id, offered2.bytes, wire(buyer2Statement), w.buyer2.secret));

      // Withdraw listing locally on seller (no funded terms on offered2 -> succeeds).
      const withdrawn = ok(await w.seller.ex.withdrawListing(w.key));
      assert.equal(withdrawn.ad, w.address);
      assert.equal(withdrawn.withdrawnAtSeconds, NOW);

      // Already-offered buyer2 acceptance still completes on seller after public listing withdrawal.
      assert.equal(ok(await w.seller.ex.receive(delayedAccept2.recipientWrap, w.seller.secret)).state, 'accepted');
      assert.equal(w.seller.ex.session(offered2.id).state, 'accepted');

      // New take-requests on the withdrawn listing are refused on seller.
      const buyer3 = await party();
      const book3 = createOrderBook({ nowSeconds: () => w.clock.now, verifier: buyer3.crypto });
      assert.equal(book3.ingest(w.ad), 'accepted');
      const ex3 = createTermsExchange({ provider, selfPublicKey: buyer3.pub, ads: book3, registry, hashTerms, now: () => w.clock.now, sha256: nodeSha256 });
      const takeFrom3 = ok(await ex3.take(w.key, set.terms.buyer, buyer3.secret));
      fail(await w.seller.ex.receive(takeFrom3.recipientWrap, w.seller.secret), 'AD_UNAVAILABLE', 'ad-withdrawn');
      ex3.close(); buyer3.crypto.dispose();

      // Local withdrawListing on buyer still refuses new takes and unreceived initial offers.
      const w3 = await world();
      try {
        const o3 = await toOfferedD1(w3, { deliver: false });
        ok(await w3.buyer.ex.withdrawListing(w3.address));
        fail(await w3.buyer.ex.receive(o3.offer.recipientWrap, w3.buyer.secret), 'AD_UNAVAILABLE', 'ad-withdrawn');
        fail(await w3.buyer.ex.take(w3.key, set.terms.buyer, w3.buyer.secret), 'AD_UNAVAILABLE', 'ad-withdrawn');
      } finally { w3.close(); }

      // Buyer who already received an offer before withdrawListing can still accept under its own deadlines.
      const w4 = await world();
      try {
        const o4 = await toOfferedD1(w4);
        const bst4 = ok(await w4.buyer.ex.acceptanceStatement(o4.id, o4.bytes, String(NOW + 5000)));
        ok(await w4.buyer.ex.withdrawListing(w4.key));
        const acc4 = ok(await w4.buyer.ex.acceptWithAcceptance(o4.id, o4.bytes, wire(bst4), w4.buyer.secret));
        assert.equal(w4.buyer.ex.session(o4.id).state, 'accepted');
        assert.equal(ok(await w4.seller.ex.receive(acc4.recipientWrap, w4.seller.secret)).state, 'accepted');
      } finally { w4.close(); }

      // Already-accepted session (Buyer 1) is preserved and remains fully usable for status, checkpoint, and binding checks.
      assert.equal(w.seller.ex.session(accepted.id).state, 'accepted');
      assert.equal(ok(await w.seller.ex.acceptanceStatus(accepted.id, 'fund')).state, 'both-verified');
      assert.equal(ok(w.seller.ex.assertTermsBinding(accepted.id, accepted.st.termsHash)).termsHash, accepted.st.termsHash);
      ok(w.seller.ex.checkpoint(accepted.id));
    } finally { w.close(); }
  }
});

test('C06-L12-W2: conflicting listing (same-revision equivocation or parameter mutation) refuses new offers while allowing already-offered sessions to accept', async () => {
  // Same-revision equivocation in OrderBook -> conflict on initial offer, while already-offered session can finish acceptance.
  {
    const w = await world();
    try {
      const taken = await toTaken(w, w.buyer2);
      const { id, bytes } = await toOfferedD1(w);
      const equivocating = await makeAd(w.seller, { revision: 1, amountMax: '1999999999999999999' }, NOW);
      assert.equal(w.buyer.book.ingest(equivocating), 'conflict');
      assert.equal(w.seller.book.ingest(equivocating), 'conflict');
      fail(await w.seller.ex.acceptanceStatement(taken.id, bytes, String(NOW + 5000)), 'AD_UNAVAILABLE', 'ad-conflict');
      const bst = ok(await w.buyer.ex.acceptanceStatement(id, bytes, String(NOW + 5000)));
      const acc = ok(await w.buyer.ex.acceptWithAcceptance(id, bytes, wire(bst), w.buyer.secret));
      assert.equal(ok(await w.seller.ex.receive(acc.recipientWrap, w.seller.secret)).state, 'accepted');
    } finally { w.close(); }
  }
  // Higher revision mutating advert parameters -> refuses new initial offer on old take, while already-offered v1 session still accepts.
  {
    const w = await world({ d1: false });
    try {
      const taken = await toTaken(w, w.buyer2);
      const { id } = await toTaken(w);
      const offer = ok(await w.seller.ex.offer(id, termsBytes(), w.seller.secret));
      ok(await w.buyer.ex.receive(offer.recipientWrap, w.buyer.secret));
      const mutated = await makeAd(w.seller, { revision: 2, currency: 'EUR' }, NOW + 1);
      assert.equal(w.seller.book.ingest(mutated), 'replaced');
      assert.equal(w.buyer.book.ingest(mutated), 'replaced');
      fail(await w.seller.ex.offer(taken.id, termsBytes(), w.seller.secret), 'AD_UNAVAILABLE', 'ad-conflict');
      const accepted = ok(await w.buyer.ex.accept(id, termsBytes(), w.buyer.secret));
      assert.equal(ok(await w.seller.ex.receive(accepted.recipientWrap, w.seller.secret)).state, 'accepted');
    } finally { w.close(); }
  }
});

test('C06-L12-W2: authoritative latest-block & finalized funding observations VETO cancel, reject, and listing withdrawal without tombstoning', async () => {
  for (const finality of ['latest', 'finalized']) {
    let observedState = 'funded';
    const observeCalls = [];
    const observer = {
      async observe(request) {
        observeCalls.push(request);
        return {
          ok: true,
          value: { termsHash: request.termsHash, state: observedState, finality, anchorHeight: '42', anchorHash: ANCHOR_HASH, canonical: true },
        };
      },
    };
    const w = await world({ sellerObserver: observer, buyerObserver: observer });
    try {
      const { id, st } = await toOfferedD1(w);
      const expectedReason = finality === 'finalized' ? 'funded-finalized' : 'funded-latest';

      // 1) Local seller cancel vetoed.
      fail(await w.seller.ex.cancel(id, 'withdrawn', w.seller.secret), 'FUNDED_VETO', expectedReason);
      assert.equal(w.seller.ex.session(id).state, 'offered');
      assert.equal(w.seller.ports.tombstones.size, 0, 'no tombstone written on vetoed cancel');

      // 2) Local buyer reject & cancel vetoed.
      fail(await w.buyer.ex.reject(id, 'declined', w.buyer.secret), 'FUNDED_VETO', expectedReason);
      fail(await w.buyer.ex.cancel(id, 'withdrawn', w.buyer.secret), 'FUNDED_VETO', expectedReason);
      assert.equal(w.buyer.ex.session(id).state, 'offered');
      assert.equal(w.buyer.ports.tombstones.size, 0);

      // 3) Listing withdrawal vetoed while offered terms are funded.
      fail(await w.seller.ex.withdrawListing(w.key), 'FUNDED_VETO', expectedReason);

      // 4) Remote cancel and remote reject from counterparty vetoed on seller.
      const nonce = w.seller.ex.session(id).requestId;
      const remoteCancel = { v: 1, type: 'cancel', ad: w.address, orderId: ORDER, sender: w.buyer.pub, recipient: w.seller.pub, nonce, expiresAtSeconds: String(NOW + 600), termsHash: st.termsHash, body: { reason: 'withdrawn' } };
      const remoteReject = { v: 1, type: 'terms-reject', ad: w.address, orderId: ORDER, sender: w.buyer.pub, recipient: w.seller.pub, nonce, expiresAtSeconds: String(NOW + 600), termsHash: st.termsHash, body: { reason: 'declined' } };
      fail(await w.seller.ex.receive(await craft(w.buyer, w.seller, encodeEnvelope(remoteCancel), envelopeTags(remoteCancel)), w.seller.secret), 'FUNDED_VETO', expectedReason);
      fail(await w.seller.ex.receive(await craft(w.buyer, w.seller, encodeEnvelope(remoteReject), envelopeTags(remoteReject)), w.seller.secret), 'FUNDED_VETO', expectedReason);
      assert.equal(w.seller.ex.session(id).state, 'offered');
      assert.equal(w.seller.ports.tombstones.size, 0);

      // 5) Once latched, even a later absent observer answer cannot un-veto the funded escrow.
      observedState = 'absent';
      fail(await w.seller.ex.cancel(id, 'withdrawn', w.seller.secret), 'FUNDED_VETO', expectedReason);
      fail(await w.seller.ex.withdrawListing(w.key), 'FUNDED_VETO', expectedReason);
      assert.ok(observeCalls.length >= 1);
    } finally { w.close(); }
  }
});

test('C06-L12-W2: failing, unknown, non-canonical, or mismatched funding observer fails closed (FUNDING_CHECK_UNAVAILABLE)', async () => {
  const cases = [
    ['throws', async () => { throw new Error('rpc down'); }, 'observer-error'],
    ['refused', async () => ({ ok: false, reason: 'timeout' }), 'timeout'],
    ['unknown-state', async req => ({ ok: true, value: { termsHash: req.termsHash, state: 'unknown', finality: 'latest', anchorHeight: '10', anchorHash: ANCHOR_HASH } }), 'funding-unknown'],
    ['non-canonical', async req => ({ ok: true, value: { termsHash: req.termsHash, state: 'absent', finality: 'latest', anchorHeight: '10', anchorHash: ANCHOR_HASH, canonical: false } }), 'non-canonical'],
    ['wrong-hash', async () => ({ ok: true, value: { termsHash: 'ff'.repeat(32), state: 'absent', finality: 'finalized', anchorHeight: '10', anchorHash: ANCHOR_HASH } }), 'terms-mismatch'],
  ];
  for (const [name, observe, expectedReason] of cases) {
    const w = await world({ sellerObserver: { observe } });
    try {
      const { id } = await toOfferedD1(w);
      fail(await w.seller.ex.cancel(id, 'withdrawn', w.seller.secret), 'FUNDING_CHECK_UNAVAILABLE', expectedReason);
      fail(await w.seller.ex.withdrawListing(w.key), 'FUNDING_CHECK_UNAVAILABLE', expectedReason);
      assert.equal(w.seller.ex.session(id).state, 'offered', name);
      assert.equal(w.seller.ports.tombstones.size, 0, name);
    } finally { w.close(); }
  }
});

test('C06-L12-W2: recordFundingObservation consumes listing for competing buyers while allowing the funded trade itself to complete', async () => {
  const w = await world();
  try {
    const a = await toOfferedD1(w, { buyer: w.buyer, terms: set.terms });
    const bTerms = { ...set.terms, sellerNonce: 'de'.repeat(32) };
    const b = await toOfferedD1(w, { buyer: w.buyer2, terms: bTerms });

    // Wrong hash rejected HASH_MISMATCH; non-canonical rejected INVALID_INPUT.
    fail(w.seller.ex.recordFundingObservation(a.id, { termsHash: '00'.repeat(32), state: 'funded', finality: 'latest', anchorHeight: '50', anchorHash: ANCHOR_HASH }), 'HASH_MISMATCH');
    fail(w.seller.ex.recordFundingObservation(a.id, { termsHash: a.st.termsHash, state: 'funded', finality: 'latest', anchorHeight: '50', anchorHash: ANCHOR_HASH, canonical: false }), 'INVALID_INPUT', 'non-canonical');

    // Record authoritative latest-block funding on Trade A.
    ok(w.seller.ex.recordFundingObservation(a.id, { termsHash: a.st.termsHash, state: 'funded', finality: 'latest', anchorHeight: '50', anchorHash: ANCHOR_HASH }));

    // Competing Buyer B's acceptance on the SAME consumed listing is refused AD_UNAVAILABLE (ad-consumed).
    const bstB = ok(await w.buyer2.ex.acceptanceStatement(b.id, b.bytes, String(NOW + 5000)));
    const accB = ok(await w.buyer2.ex.acceptWithAcceptance(b.id, b.bytes, wire(bstB), w.buyer2.secret));
    fail(await w.seller.ex.receive(accB.recipientWrap, w.seller.secret), 'AD_UNAVAILABLE', 'ad-consumed');
    assert.equal(w.seller.ex.session(b.id).state, 'offered');

    // Trade A's own buyer acceptance still succeeds because consumedBy === Trade A's termsHash.
    const bstA = ok(await w.buyer.ex.acceptanceStatement(a.id, a.bytes, String(NOW + 5000)));
    const accA = ok(await w.buyer.ex.acceptWithAcceptance(a.id, a.bytes, wire(bstA), w.buyer.secret));
    assert.equal(ok(await w.seller.ex.receive(accA.recipientWrap, w.seller.secret)).state, 'accepted');
  } finally { w.close(); }
});

// ---------- Objective 4 (L03-4) at Exchange Boundaries ----------

test('L03-4: exchange refuses expired or beyond-horizon notAfterSeconds across statement, offer, accept, and receive before verifier calls', async () => {
  const w = await world();
  try {
    const { id } = await toTaken(w);
    const bytes = termsBytes();
    const farNotAfter = String(NOW + MAX_PEER_ACCEPT_HORIZON_SECONDS + 1);
    const beforeCalls = w.seller.ports.calls.length;

    fail(await w.seller.ex.acceptanceStatement(id, bytes, String(NOW)), 'EXPIRED');
    fail(await w.seller.ex.acceptanceStatement(id, bytes, farNotAfter), 'LIMIT_EXCEEDED', 'accept-horizon');

    const validSt = ok(await w.seller.ex.acceptanceStatement(id, bytes, String(NOW + 5000)));
    fail(await w.seller.ex.offerWithAcceptance(id, bytes, { ...wire(validSt), binding: { ...validSt.binding, notAfterSeconds: String(NOW) } }, w.seller.secret), 'EXPIRED');
    fail(await w.seller.ex.offerWithAcceptance(id, bytes, { ...wire(validSt), binding: { ...validSt.binding, notAfterSeconds: farNotAfter } }, w.seller.secret), 'LIMIT_EXCEEDED', 'accept-horizon');
    assert.equal(w.seller.ports.calls.length, beforeCalls, 'zero verifier/replay calls for invalid deadlines');

    // Also test inbound beyond-horizon v2 offer on buyer side.
    const buyerBefore = w.buyer.ports.calls.length;
    const farWire = { ...wire(validSt), binding: { ...validSt.binding, notAfterSeconds: farNotAfter } };
    const env = {
      v: 2, type: 'terms-offer', ad: w.address, orderId: ORDER, sender: w.seller.pub, recipient: w.buyer.pub,
      nonce: w.buyer.ex.session(id).requestId, expiresAtSeconds: String(NOW + 600), termsHash: validSt.termsHash,
      body: { terms: new TextDecoder().decode(bytes), acceptance: farWire },
    };
    const wrap = await craft(w.seller, w.buyer, encodeEnvelopeV2(env), envelopeTags(env));
    fail(await w.buyer.ex.receive(wrap, w.buyer.secret), 'LIMIT_EXCEEDED', 'accept-horizon');
    assert.equal(w.buyer.ports.calls.length, buyerBefore, 'zero buyer verifier calls for beyond-horizon offer');
  } finally { w.close(); }
});

// ---------- Objective 5: Renegotiation tombstones, races, checkpoint JSON & settlement binding ----------

test('Obj 5: renegotiation after reject/cancel preserves D1 tombstones keyed by (termsHash, role); fresh nonce succeeds', async () => {
  const w = await world();
  try {
    const first = await toOfferedD1(w);
    const rej = ok(await w.buyer.ex.reject(first.id, 'declined', w.buyer.secret));
    ok(await w.seller.ex.receive(rej.recipientWrap, w.seller.secret));
    assert.equal(w.seller.ports.tombstones.has(first.st.termsHash), true);
    assert.equal(w.buyer.ports.tombstones.has(first.st.termsHash), true);

    // Re-take on the same advert.
    const second = await toTaken(w);
    assert.notEqual(second.id, first.id);

    // Attempting to re-offer the SAME tombstoned termsHash is refused TOMBSTONED before sending.
    const staleSt = ok(await w.seller.ex.acceptanceStatement(second.id, first.bytes, String(NOW + 5000)));
    fail(await w.seller.ex.offerWithAcceptance(second.id, first.bytes, wire(staleSt), w.seller.secret), 'TOMBSTONED');

    // Renegotiating with fresh sellerNonce produces a distinct termsHash and completes cleanly.
    const freshTerms = { ...set.terms, sellerNonce: '99'.repeat(32) };
    const freshBytes = termsBytes(freshTerms);
    const freshSt = ok(await w.seller.ex.acceptanceStatement(second.id, freshBytes, String(NOW + 5000)));
    assert.notEqual(freshSt.termsHash, first.st.termsHash);
    const freshOffer = ok(await w.seller.ex.offerWithAcceptance(second.id, freshBytes, wire(freshSt), w.seller.secret));
    ok(await w.buyer.ex.receive(freshOffer.recipientWrap, w.buyer.secret));
    const freshBst = ok(await w.buyer.ex.acceptanceStatement(second.id, freshBytes, String(NOW + 5000)));
    const freshAcc = ok(await w.buyer.ex.acceptWithAcceptance(second.id, freshBytes, wire(freshBst), w.buyer.secret));
    ok(await w.seller.ex.receive(freshAcc.recipientWrap, w.seller.secret));
    assert.equal(w.seller.ex.session(second.id).state, 'accepted');
    assert.equal(w.buyer.ex.session(second.id).state, 'accepted');
  } finally { w.close(); }
});

test('Obj 5: seller cancel racing with in-flight buyer offer verification durably tombstones the offer and blocks activation', async () => {
  const w = await world();
  try {
    const { id, offer, st } = await toOfferedD1(w, { deliver: false });
    const held = deferred();
    w.buyer.ports.hold = held;
    const receiving = w.buyer.ex.receive(offer.recipientWrap, w.buyer.secret);
    while (!w.buyer.ports.calls.some(c => c.port === 'verify')) await new Promise(r => setImmediate(r));

    // Seller cancels while buyer is verifying the offer.
    const sellerCancel = ok(await w.seller.ex.cancel(id, 'withdrawn', w.seller.secret));
    w.buyer.ports.hold = null;
    const cancelRes = ok(await w.buyer.ex.receive(sellerCancel.recipientWrap, w.buyer.secret));
    assert.equal(cancelRes.state, 'cancelled');
    assert.equal(w.buyer.ports.tombstones.has(st.termsHash), true, 'racing seller cancel durably tombstones pending offer');

    held.resolve();
    const offerRes = await receiving;
    assert.equal(offerRes.ok, false);
    assert.ok(['TOMBSTONED', 'OUT_OF_ORDER'].includes(offerRes.code), JSON.stringify(offerRes));
    assert.equal(w.buyer.ex.session(id).state, 'cancelled');
    assert.equal(w.buyer.ex.session(id).terms, null);
  } finally { w.close(); }
});

test('Obj 5: cross-session checkpoint JSON serialization, tampered/mismatched rejection, and assertTermsBinding', async () => {
  const w = await world();
  try {
    const accepted = await toAcceptedD1(w);
    const cp = ok(w.seller.ex.checkpoint(accepted.id));

    // Canonical JSON serialization round-trips and rejects duplicate keys / wrong recipient tag / zero or post-expiry admittedAt.
    const json = serializeExchangeCheckpoint(cp);
    assert.ok(typeof json === 'string' && json.length > 0);
    assert.deepEqual(parseExchangeCheckpointJson(json), cp);
    assert.equal(parseExchangeCheckpointJson(json.replace('"format":', '"format":"x","format":')), null, 'duplicate JSON keys rejected');

    const zeroAdmit = structuredClone(cp);
    zeroAdmit.history[0].admittedAtSeconds = 0;
    assert.equal(serializeExchangeCheckpoint(zeroAdmit), null, 'admittedAtSeconds === 0 rejected');

    const lateAdmit = structuredClone(cp);
    lateAdmit.history[0].admittedAtSeconds = cp.session.adExpiresAtSeconds;
    lateAdmit.history[1].admittedAtSeconds = cp.session.adExpiresAtSeconds;
    assert.equal(serializeExchangeCheckpoint(lateAdmit), null, 'admittedAtSeconds >= adExpires rejected');

    const wrongRecipient = structuredClone(cp);
    wrongRecipient.history[1].wrap = accepted.accept.selfWrap; // addressed to buyer, not seller
    assert.equal(serializeExchangeCheckpoint(wrongRecipient), null, 'wrong recipient p-tag rejected at parse time');

    // Cross-session restore from JSON string enforces expectedTermsHash and binds settlement actions.
    w.seller.ex.close();
    const restoredEx = createTermsExchange({
      provider, selfPublicKey: w.seller.pub, ads: { revalidate() { throw new Error('restore must not reopen ad'); } },
      registry, hashTerms, now: () => w.clock.now, sha256: nodeSha256,
      peerAcceptance: { verifier: w.seller.ports.verifier, replay: w.seller.ports.replay },
    });
    try {
      // Mismatched expectedTermsHash fails closed without installing session.
      fail(await restoredEx.restoreCheckpoint(json, w.seller.secret, { expectedTermsHash: 'ff'.repeat(32) }), 'HASH_MISMATCH');
      assert.equal(restoredEx.sessionCount, 0);

      // Invalid options (hostile accessor / bad hash) fail closed.
      fail(await restoredEx.restoreCheckpoint(json, w.seller.secret, { expectedTermsHash: 'not-hex' }), 'INVALID_INPUT');

      // Matching expectedTermsHash restores cleanly from serialized JSON.
      const restored = ok(await restoredEx.restoreCheckpoint(json, w.seller.secret, { expectedTermsHash: accepted.st.termsHash }));
      assert.equal(restored.state, 'accepted');
      assert.equal(restored.terms.hash, accepted.st.termsHash);

      // assertTermsBinding binds settlement actions strictly to canonical accepted termsHash.
      const binding = ok(restoredEx.assertTermsBinding(accepted.id, accepted.st.termsHash));
      assert.equal(binding.termsHash, accepted.st.termsHash);
      assert.equal(binding.sellerAccount, set.terms.seller);
      assert.equal(binding.buyerAccount, set.terms.buyer);
      assert.equal(binding.sellerMessagingKey, w.seller.pub);
      assert.equal(binding.buyerMessagingKey, w.buyer.pub);
      assert.equal(binding.mode, 'd1');
      assert.equal(binding.economicPreparationAllowed, false);
      assert.equal(Object.isFrozen(binding), true);

      fail(restoredEx.assertTermsBinding(accepted.id, '00'.repeat(32)), 'HASH_MISMATCH');
      fail(restoredEx.assertTermsBinding(accepted.id, 'bad'), 'INVALID_INPUT');
      fail(restoredEx.assertTermsBinding('missing', accepted.st.termsHash), 'UNKNOWN_SESSION');
    } finally { restoredEx.close(); }
  } finally { w.close(); }
});

test('Obj 5: delayed/reordered offers, acceptances, rejections, and cancels from a prior take cannot affect a new take on the same ad', async () => {
  const w = await world();
  try {
    // Prior take #1 reaches offered on both sides; craft delayed accept, reject, and cancel wraps from take #1.
    const first = await toOfferedD1(w);
    const oldNonce = w.seller.ex.session(first.id).requestId;
    const oldBuyerCancel = ok(await w.buyer.ex.cancel(first.id, 'withdrawn', w.buyer.secret));
    const oldSellerCancel = ok(await w.seller.ex.cancel(first.id, 'withdrawn', w.seller.secret));
    const delayedAccept = {
      v: 2, type: 'terms-accept', ad: w.address, orderId: ORDER, sender: w.buyer.pub, recipient: w.seller.pub,
      nonce: oldNonce, expiresAtSeconds: String(NOW + 600), termsHash: first.st.termsHash,
      body: {
        revision: '1',
        acceptance: {
          binding: { v: 1, termsHash: first.st.termsHash, role: 'buyer', account: set.terms.buyer,
            ownMessagingKey: w.buyer.pub, counterpartyMessagingKey: w.seller.pub, notAfterSeconds: String(NOW + 5000) },
          termsSignature: SIG, bindingSignature: SIG,
        },
      },
    };
    const delayedAcceptWrap = await craft(w.buyer, w.seller, encodeEnvelopeV2(delayedAccept), envelopeTags(delayedAccept));
    const delayedReject = {
      v: 1, type: 'terms-reject', ad: w.address, orderId: ORDER, sender: w.buyer.pub, recipient: w.seller.pub,
      nonce: oldNonce, expiresAtSeconds: String(NOW + 600), termsHash: first.st.termsHash, body: { reason: 'declined' },
    };
    const delayedRejectWrap = await craft(w.buyer, w.seller, encodeEnvelope(delayedReject), envelopeTags(delayedReject));

    // Open fresh take #2 with fresh terms on the same advert.
    const freshTerms = { ...set.terms, sellerNonce: '77'.repeat(32) };
    const second = await toOfferedD1(w, { terms: freshTerms });
    assert.notEqual(second.id, first.id);

    const delayedOffer = {
      v: 2, type: 'terms-offer', ad: w.address, orderId: ORDER, sender: w.seller.pub, recipient: w.buyer.pub,
      nonce: oldNonce, expiresAtSeconds: String(NOW + 601), termsHash: first.st.termsHash,
      body: { terms: new TextDecoder().decode(first.bytes), acceptance: wire(first.st) },
    };
    const delayedOfferWrap = await craft(w.seller, w.buyer, encodeEnvelopeV2(delayedOffer), envelopeTags(delayedOffer));

    // Deliver all delayed messages from take #1: NONE can cancel, reject, replace, or authorize take #2.
    fail(await w.buyer.ex.receive(first.offer.recipientWrap, w.buyer.secret), 'DUPLICATE');
    fail(await w.buyer.ex.receive(delayedOfferWrap, w.buyer.secret), 'UNKNOWN_SESSION');
    fail(await w.buyer.ex.receive(oldSellerCancel.recipientWrap, w.buyer.secret), 'UNKNOWN_SESSION');
    fail(await w.seller.ex.receive(oldBuyerCancel.recipientWrap, w.seller.secret), 'UNKNOWN_SESSION');
    fail(await w.seller.ex.receive(delayedAcceptWrap, w.seller.secret), 'UNKNOWN_SESSION');
    fail(await w.seller.ex.receive(delayedRejectWrap, w.seller.secret), 'UNKNOWN_SESSION');

    assert.equal(w.seller.ex.session(second.id).state, 'offered');
    assert.equal(w.seller.ex.session(second.id).terms.hash, second.st.termsHash);
    assert.equal(w.buyer.ex.session(second.id).state, 'offered');
    assert.equal(w.buyer.ex.session(second.id).terms.hash, second.st.termsHash);
    assert.equal(w.seller.ports.tombstones.has(second.st.termsHash), false);
    assert.equal(w.buyer.ports.tombstones.has(second.st.termsHash), false);
  } finally { w.close(); }
});

// ---------- Read-only listing facts (duet-0ad63e68ed, duet-cdf60dc1cd) and request identity under reordering ----------

test('listingStatus reports only the observed consumed and withdrawn facts, for either key form, and changes nothing', async () => {
  const w = await world();
  try {
    const status = (peer, key = w.key) => ok(peer.ex.listingStatus(key));
    assert.deepEqual(status(w.seller), { consumed: false, withdrawn: false });
    const a = await toOfferedD1(w), b = await toTaken(w, w.buyer2);
    // An offer, an unfunded observation and somebody else's take do not consume a listing.
    ok(w.seller.ex.recordFundingObservation(a.id, { termsHash: a.st.termsHash, state: 'absent', finality: 'finalized', anchorHeight: '50', anchorHash: ANCHOR_HASH }));
    assert.deepEqual(status(w.seller), { consumed: false, withdrawn: false });
    ok(w.seller.ex.recordFundingObservation(a.id, { termsHash: a.st.termsHash, state: 'funded', finality: 'latest', anchorHeight: '51', anchorHash: ANCHOR_HASH }));
    const before = [w.seller.ex.session(a.id), w.seller.ex.session(b.id), w.seller.ex.sessionCount, w.seller.ex.replayIdCount];
    for (const key of [w.key, w.address]) {
      const value = status(w.seller, key);
      assert.deepEqual(value, { consumed: true, withdrawn: false }); assert.equal(Object.isFrozen(value), true);
    }
    assert.deepEqual([w.seller.ex.session(a.id), w.seller.ex.session(b.id), w.seller.ex.sessionCount, w.seller.ex.replayIdCount], before);
    // A consumed listing stays consumed after its advert is edited or deleted; another listing is unaffected.
    assert.equal(w.seller.book.ingest(await makeAd(w.seller, { revision: 2 }, NOW + 1)), 'replaced');
    assert.equal(status(w.seller).consumed, true);
    assert.deepEqual(status(w.seller, adBookKey(w.seller.pub, 'ee'.repeat(32))), { consumed: false, withdrawn: false });
    // The fact is local: another party has not observed it, and withdrawal is a separate flag.
    assert.deepEqual(status(w.buyer2), { consumed: false, withdrawn: false });
    ok(await w.buyer2.ex.withdrawListing(w.key));
    assert.deepEqual(status(w.buyer2, w.address), { consumed: false, withdrawn: true });
    for (const bad of ['', 'x', null, 7, {}, `${w.key} `]) fail(w.seller.ex.listingStatus(bad), 'INVALID_INPUT');
    w.seller.ex.close(); fail(w.seller.ex.listingStatus(w.key), 'CLOSED');
  } finally { w.close(); }
});

test('staleTakes names exactly the unanswered takes whose listing changed its asset, amount, currency or network', async () => {
  for (const change of [{ currency: 'EUR' }, { amountMin: '1000000000000000001' }, { amountMax: '1999999999999999999' }, { assetId: 'usdc' }, { networkId: 'eip155:1' }]) {
    const w = await world({ d1: false });
    try {
      const stale = peer => ok(peer.ex.staleTakes(w.key));
      const open = await toTaken(w, w.buyer2), answered = await toTaken(w);
      ok(await w.seller.ex.offer(answered.id, termsBytes(), w.seller.secret));
      assert.deepEqual(stale(w.seller), []);
      // A revision that only moves the expiry binds the old request to the same economics.
      assert.equal(w.seller.book.ingest(await makeAd(w.seller, { revision: 2 }, NOW + 1)), 'replaced');
      assert.deepEqual(stale(w.seller), []);
      const changed = await makeAd(w.seller, { revision: 3, ...change }, NOW + 2);
      for (const peer of [w.seller, w.buyer2]) assert.equal(peer.book.ingest(changed), 'replaced');
      const list = stale(w.seller);
      assert.deepEqual(list, [open.id], JSON.stringify(change)); assert.equal(Object.isFrozen(list), true);
      assert.deepEqual(ok(w.seller.ex.staleTakes(w.address)), list);
      assert.deepEqual(stale(w.buyer2), [open.id], 'the buyer can see that its own request is stale');
      // It is the same rule that refuses the offer, and asking neither selects nor ends the request.
      fail(await w.seller.ex.offer(open.id, termsBytes(), w.seller.secret), 'AD_UNAVAILABLE', 'ad-conflict');
      assert.equal(w.seller.ex.session(open.id).state, 'taken'); assert.equal(w.seller.ex.session(open.id).selected, false);
      ok(await w.seller.ex.cancel(open.id, 'withdrawn', w.seller.secret));
      assert.deepEqual(stale(w.seller), [], 'a finished request is no longer unanswered');
    } finally { w.close(); }
  }
});

test('staleTakes refuses instead of answering "none" when the current advert cannot be read', async () => {
  const w = await world({ d1: false });
  try {
    await toTaken(w);
    for (const bad of ['', null, `${w.key}x`]) fail(w.seller.ex.staleTakes(bad), 'INVALID_INPUT');
    assert.equal(ok(w.seller.ex.staleTakes(w.key)).length, 0);
    assert.equal(w.seller.ex.staleTakes(adBookKey(w.seller.pub, 'ee'.repeat(32))).ok, false);
    w.seller.book.ingest(await createDeletionEvent(w.seller.crypto, w.seller.pub, ORDER, NOW + 1));
    assert.equal(w.seller.ex.staleTakes(w.key).ok, false);
    w.seller.ex.close(); fail(w.seller.ex.staleTakes(w.key), 'CLOSED');
  } finally { w.close(); }
});

test('no delivery order of an old request\'s cancels and offer can end or answer the same buyer\'s newer request', async () => {
  const permutations = list => list.length < 2 ? [list] : list.flatMap((item, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map(rest => [item, ...rest]));
  for (const order of permutations(['cancel', 'cancel-copy', 'cancel-null', 'take'])) {
    const w = await world({ d1: false });
    try {
      const first = await toTaken(w);
      const offer = ok(await w.seller.ex.offer(first.id, termsBytes(), w.seller.secret));
      ok(await w.buyer.ex.receive(offer.recipientWrap, w.buyer.secret));
      const cancel = ok(await w.buyer.ex.cancel(first.id, 'withdrawn', w.buyer.secret));
      // The same buyer crafts a second, hash-free cancel for the old request (a delayed pre-offer cancel).
      const env = { v: 1, type: 'cancel', ad: w.address, orderId: ORDER, sender: w.buyer.pub, recipient: w.seller.pub,
        nonce: first.take.rumorId, expiresAtSeconds: String(NOW + 600), termsHash: null, body: { reason: 'withdrawn' } };
      const second = ok(await w.buyer.ex.take(w.key, set.terms.buyer, w.buyer.secret));
      const wraps = { cancel: cancel.recipientWrap, 'cancel-copy': cancel.recipientWrap, take: second.recipientWrap,
        'cancel-null': await craft(w.buyer, w.seller, encodeEnvelope(env), envelopeTags(env)) };
      let live = false;
      for (const item of order) {
        const got = await w.seller.ex.receive(wraps[item], w.seller.secret);
        if (item === 'take') live = got.ok;
        // Until the old request ends the seller refuses the new one; once admitted nothing old may touch it.
        if (live) assert.equal(w.seller.ex.session(second.sessionId).state, 'taken', order.join());
      }
      if (!live) ok(await w.seller.ex.receive(wraps.take, w.seller.secret)); // relay redelivery
      for (const item of ['cancel', 'cancel-copy', 'cancel-null']) assert.equal((await w.seller.ex.receive(wraps[item], w.seller.secret)).ok, false);
      assert.equal(w.seller.ex.session(second.sessionId).state, 'taken', order.join());
      // The old offer, delivered again to the buyer, does not answer the new request.
      assert.equal((await w.buyer.ex.receive(offer.recipientWrap, w.buyer.secret)).ok, false);
      assert.equal(w.buyer.ex.session(second.sessionId).state, 'taken'); assert.equal(w.buyer.ex.session(second.sessionId).terms, null);
    } finally { w.close(); }
  }
});

test('two concurrent buyers cannot end or accept each other\'s request, and one buyer cannot hold two', async () => {
  const w = await world({ d1: false });
  try {
    const a = await toTaken(w), b = await toTaken(w, w.buyer2);
    const offerB = ok(await w.seller.ex.offer(b.id, termsBytes(), w.seller.secret));
    const envelope = (type, nonce, termsHash, body) => ({ v: 1, type, ad: w.address, orderId: ORDER, sender: w.buyer.pub, recipient: w.seller.pub,
      nonce, expiresAtSeconds: String(NOW + 600), termsHash, body });
    const hash = w.seller.ex.session(b.id).terms.hash;
    // Buyer A signs messages that name buyer B's request, with and without B's real terms hash.
    for (const env of [envelope('cancel', b.take.rumorId, null, { reason: 'withdrawn' }), envelope('cancel', b.take.rumorId, hash, { reason: 'withdrawn' }),
      envelope('terms-reject', b.take.rumorId, hash, { reason: 'declined' }), envelope('terms-accept', b.take.rumorId, hash, { revision: '1' })])
      fail(await w.seller.ex.receive(await craft(w.buyer, w.seller, encodeEnvelope(env), envelopeTags(env)), w.seller.secret), 'UNKNOWN_SESSION');
    fail(await w.buyer.ex.receive(offerB.recipientWrap, w.buyer.secret), 'WRAP_INVALID');
    // The same buyer asking twice: refused locally, and a crafted second take is refused by the seller.
    fail(await w.buyer.ex.take(w.key, set.terms.buyer, w.buyer.secret), 'OUT_OF_ORDER');
    const again = envelope('take-request', 'ab'.repeat(32), null, { buyerAddress: set.terms.buyer, buyerMessagingKey: w.buyer.pub });
    fail(await w.seller.ex.receive(await craft(w.buyer, w.seller, encodeEnvelope(again), envelopeTags(again)), w.seller.secret), 'OUT_OF_ORDER');
    fail(await w.seller.ex.receive(a.take.recipientWrap, w.seller.secret), 'DUPLICATE');
    // An accept that overtakes its offer is refused, and works once the buyer has the offer.
    const early = envelope('terms-accept', a.take.rumorId, hash, { revision: '1' });
    assert.equal((await w.seller.ex.receive(await craft(w.buyer, w.seller, encodeEnvelope(early), envelopeTags(early)), w.seller.secret)).ok, false);
    assert.equal(w.seller.ex.session(a.id).state, 'taken'); assert.equal(w.seller.ex.session(b.id).state, 'offered');
    ok(await w.buyer2.ex.receive(offerB.recipientWrap, w.buyer2.secret));
    const accept = ok(await w.buyer2.ex.accept(b.id, termsBytes(), w.buyer2.secret));
    assert.equal(ok(await w.seller.ex.receive(accept.recipientWrap, w.seller.secret)).state, 'accepted');
    fail(await w.seller.ex.receive(accept.recipientWrap, w.seller.secret), 'DUPLICATE');
    assert.equal(w.seller.ex.session(a.id).state, 'taken');
  } finally { w.close(); }
});
