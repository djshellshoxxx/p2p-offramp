import test from 'node:test';
import assert from 'node:assert/strict';
import { ed25519 } from '@noble/curves/ed25519.js';
import { encodeSolanaTerms } from '../../domain/index.ts';
import { adAddress, encodeEnvelopeV2, parseEnvelopeV2 } from '../../exchange/index.ts';
import { EncryptedVaultService } from '../../storage/src/vault-service.ts';
import { VaultStorageError } from '../../storage/src/idb-vault-store.ts';
import { encodeBase64 } from '../src/message.ts';
import {
  createSolanaPeerAcceptancePorts, encodeSolanaPeerEnvelope, isSolanaPeerVerifiedEvidence,
  MAX_SOLANA_MESSAGE_LIFETIME_SECONDS, MAX_SOLANA_OFFER_TERMS_BYTES, MAX_SOLANA_PEER_ENVELOPE_BYTES,
  parseSolanaPeerAcceptanceWire, parseSolanaPeerEnvelope, SOLANA_BOTH_VERIFIED_LABEL,
  SOLANA_PEER_ACCEPT_HORIZON_SECONDS, SOLANA_PEER_ENVELOPE_FORMAT, summarizeSolanaPeerAcceptanceStatus,
  verifySolanaPeerEnvelope,
} from '../src/peer-port-contract.ts';
import { boundTrade, KEYS, NOW, proofFor, SEEDS, WALLETS } from './acceptance-support.mjs';
import { key, makeRegistry, ok, shaHex } from './support.mjs';

const pass = 'synthetic solana peer port passphrase';
class MemoryStore {
  rows = new Map();
  subscribeInvalidation() { return () => {}; }
  async get(id) { return structuredClone(this.rows.get(id)); }
  async add(row, options) { options?.assertCurrent?.(); this.rows.set(row.profileId, structuredClone(row)); }
  async compareAndSwap(expected, next, options) {
    options?.assertCurrent?.();
    if (JSON.stringify(this.rows.get(expected.profileId)) !== JSON.stringify(expected)) {
      throw new VaultStorageError('CONFLICT');
    }
    this.rows.set(next.profileId, structuredClone(next));
  }
}

async function makePorts(t, registry = makeRegistry()) {
  const store = new MemoryStore();
  const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
  const session = ok(await vault.create(pass));
  const clock = { now: String(NOW), nowSeconds() { return this.now; } };
  const ports = createSolanaPeerAcceptancePorts({ registry, vault, session, clock });
  t.after(() => { ports.dispose(); vault.dispose(); });
  return { store, vault, session, clock, ports, registry };
}

function wireFromProof(proof) {
  return {
    statement: { ...proof.statement },
    termsSignatureBase64: encodeBase64(proof.termsSignature),
    acceptanceSignatureBase64: encodeBase64(proof.acceptanceSignature),
  };
}

function makeSolanaEnvelope(trade, type = 'terms-offer', overrides = {}) {
  const role = type === 'terms-offer' ? 'seller' : 'buyer';
  const sender = KEYS[role];
  const recipient = KEYS[role === 'seller' ? 'buyer' : 'seller'];
  const proof = overrides.proof ?? proofFor(trade, role, overrides.draft ?? {}, overrides.seed);
  const acceptance = overrides.acceptance ?? wireFromProof(proof);
  const ad = adAddress(KEYS.seller, trade.terms.orderId);
  const body = type === 'terms-offer'
    ? { terms: overrides.termsText ?? JSON.stringify(trade.terms), acceptance }
    : { revision: overrides.revision ?? trade.terms.revision, acceptance };
  return {
    format: SOLANA_PEER_ENVELOPE_FORMAT, chain: 'solana', v: 2, type, ad,
    orderId: trade.terms.orderId, sender, recipient, nonce: '1'.repeat(64),
    expiresAtSeconds: String(NOW + 1800), termsHash: trade.termsHash, body,
    ...overrides.top,
  };
}

function makeEvmEnvelopeV2(orderId, termsHash) {
  return encodeEnvelopeV2({
    v: 2, type: 'terms-offer', ad: adAddress(KEYS.seller, orderId), orderId,
    sender: KEYS.seller, recipient: KEYS.buyer, nonce: '2'.repeat(64),
    expiresAtSeconds: String(NOW + 1800), termsHash,
    body: {
      terms: '{"evm":true}',
      acceptance: {
        binding: {
          v: 1, termsHash, role: 'seller', account: `0x${'ab'.repeat(20)}`,
          ownMessagingKey: KEYS.seller, counterpartyMessagingKey: KEYS.buyer,
          notAfterSeconds: String(NOW + 300),
        },
        termsSignature: `0x${'11'.repeat(65)}`,
        bindingSignature: `0x${'22'.repeat(65)}`,
      },
    },
  });
}

test('Solana v2 envelope encodes, parses, verifies both seller offer and buyer accept with no authority', () => {
  const trade = boundTrade('port-happy');
  const registry = makeRegistry();
  const offerEnv = makeSolanaEnvelope(trade, 'terms-offer');
  const offerJson = encodeSolanaPeerEnvelope(offerEnv);
  assert.equal(offerJson.ok, true);
  const parsedOffer = parseSolanaPeerEnvelope(offerJson.value);
  assert.equal(parsedOffer.ok, true);
  assert.deepEqual(parsedOffer.value, offerEnv);
  assert.equal(Object.isFrozen(parsedOffer.value), true);

  const verifiedSeller = verifySolanaPeerEnvelope(registry, trade.binding, trade.terms, {
    sender: KEYS.seller, recipient: KEYS.buyer, ad: offerEnv.ad, nowSeconds: String(NOW),
  }, offerJson.value);
  assert.equal(verifiedSeller.ok, true);
  assert.equal(verifiedSeller.value.economicPreparationAllowed, false);
  assert.equal(verifiedSeller.value.candidateOnly, true);
  assert.equal(verifiedSeller.value.scheme, 'solana-offchain-v1-ed25519');
  assert.equal('termsSignature' in verifiedSeller.value, false);
  assert.equal('acceptanceSignature' in verifiedSeller.value, false);

  const acceptEnv = makeSolanaEnvelope(trade, 'terms-accept');
  const acceptJson = encodeSolanaPeerEnvelope(acceptEnv);
  assert.equal(acceptJson.ok, true);
  const verifiedBuyer = verifySolanaPeerEnvelope(registry, trade.binding, trade.terms, {
    sender: KEYS.buyer, recipient: KEYS.seller, ad: acceptEnv.ad, nowSeconds: String(NOW),
  }, acceptJson.value);
  assert.equal(verifiedBuyer.ok, true);
  assert.equal(verifiedBuyer.value.statement.role, 'buyer');
  assert.equal(verifiedBuyer.value.economicPreparationAllowed, false);
});

test('strict cross-chain domain separation refuses EVM/Solana cross-parsing in both directions', () => {
  const trade = boundTrade('port-cross-chain');
  const evmJson = makeEvmEnvelopeV2(trade.terms.orderId, trade.termsHash);
  // Sanity: EVM envelope parses under EVM parseEnvelopeV2.
  assert.notEqual(parseEnvelopeV2(evmJson), null);
  // EVM envelope MUST fail Solana parser.
  const solanaRejectsEvm = parseSolanaPeerEnvelope(evmJson);
  assert.equal(solanaRejectsEvm.ok, false);
  assert.equal(solanaRejectsEvm.code, 'INVALID_INPUT');

  // Solana envelope MUST fail EVM parseEnvelopeV2!
  const solanaEnv = makeSolanaEnvelope(trade, 'terms-offer');
  const solanaJson = encodeSolanaPeerEnvelope(solanaEnv);
  assert.equal(solanaJson.ok, true);
  assert.equal(parseEnvelopeV2(solanaJson.value), null);

  // Explicit wrong chain discriminator gives WRONG_CHAIN.
  const wrongChain = JSON.stringify({ ...solanaEnv, chain: 'evm' });
  const wrongChainRes = parseSolanaPeerEnvelope(wrongChain);
  assert.equal(wrongChainRes.ok, false);
  assert.equal(wrongChainRes.code, 'WRONG_CHAIN');
});

test('bare/downgraded signatures, extra keys, wrong lengths, and oversize payloads fail closed', () => {
  const trade = boundTrade('port-downgrades');
  const env = makeSolanaEnvelope(trade, 'terms-offer');
  const cases = [
    ['v1 downgrade', JSON.stringify({ ...env, v: 1 }), 'UNSUPPORTED'],
    ['unknown format version', JSON.stringify({ ...env, format: 'p2p-offramp/solana/peer-envelope/v3' }),
      'UNSUPPORTED'],
    ['bare offer without acceptance', JSON.stringify({ ...env, body: { terms: 'x' } }), 'INVALID_INPUT'],
    ['bare accept without acceptance', JSON.stringify({
      ...makeSolanaEnvelope(trade, 'terms-accept'), body: { revision: '1' },
    }), 'INVALID_INPUT'],
    ['missing acceptance signature', JSON.stringify({
      ...env, body: { terms: 'x', acceptance: {
        statement: env.body.acceptance.statement,
        termsSignatureBase64: env.body.acceptance.termsSignatureBase64,
      } },
    }), 'INVALID_INPUT'],
    ['extra top-level key', JSON.stringify({ ...env, authority: true }), 'INVALID_INPUT'],
    ['extra statement key', JSON.stringify({
      ...env, body: { ...env.body, acceptance: {
        ...env.body.acceptance, statement: { ...env.body.acceptance.statement, extra: 1 },
      } },
    }), 'INVALID_INPUT'],
    ['63-byte signature', JSON.stringify({
      ...env, body: { ...env.body, acceptance: {
        ...env.body.acceptance, termsSignatureBase64: encodeBase64(new Uint8Array(63).fill(1)),
      } },
    }), 'INVALID_INPUT'],
    ['65-byte EVM-length signature', JSON.stringify({
      ...env, body: { ...env.body, acceptance: {
        ...env.body.acceptance, termsSignatureBase64: encodeBase64(new Uint8Array(65).fill(1)),
      } },
    }), 'INVALID_INPUT'],
    ['all-zero 64-byte signature', JSON.stringify({
      ...env, body: { ...env.body, acceptance: {
        ...env.body.acceptance, termsSignatureBase64: encodeBase64(new Uint8Array(64)),
      } },
    }), 'INVALID_INPUT'],
    ['EVM 0x hex signature', JSON.stringify({
      ...env, body: { ...env.body, acceptance: {
        ...env.body.acceptance, termsSignatureBase64: `0x${'11'.repeat(64)}`,
      } },
    }), 'INVALID_INPUT'],
    ['duplicate JSON key', '{"v":2,"v":2}', 'INVALID_INPUT'],
    ['oversize offer terms', JSON.stringify({
      ...env, body: { ...env.body, terms: 'x'.repeat(MAX_SOLANA_OFFER_TERMS_BYTES + 1) },
    }), 'LIMIT_EXCEEDED'],
    ['oversize envelope', ' '.repeat(MAX_SOLANA_PEER_ENVELOPE_BYTES + 1), 'LIMIT_EXCEEDED'],
  ];
  for (const [name, text, expectedCode] of cases) {
    const res = parseSolanaPeerEnvelope(text);
    assert.equal(res.ok, false, name);
    assert.equal(res.code, expectedCode, name);
  }
  // Accessor trap on wire acceptance is refused without invocation.
  let reads = 0;
  const trapped = { ...env.body.acceptance };
  Object.defineProperty(trapped, 'termsSignatureBase64', { enumerable: true, get() { reads++; return ''; } });
  assert.equal(parseSolanaPeerAcceptanceWire(trapped).ok, false);
  assert.equal(reads, 0);
});

test('swapped keys, raw G16 signature, wrong genesis/program/registry, and deadline/horizon violations fail', () => {
  const trade = boundTrade('port-adversarial');
  const registry = makeRegistry();
  const baseOffer = makeSolanaEnvelope(trade, 'terms-offer');
  const auth = { sender: KEYS.seller, recipient: KEYS.buyer, ad: baseOffer.ad, nowSeconds: String(NOW) };

  // Swapped Nostr keys in authenticated context vs envelope -> UNAUTHORIZED.
  const offerJson = encodeSolanaPeerEnvelope(baseOffer).value;
  assert.equal(verifySolanaPeerEnvelope(registry, trade.binding, trade.terms, {
    ...auth, sender: KEYS.buyer, recipient: KEYS.seller,
  }, offerJson).code, 'UNAUTHORIZED');

  // Signed by wrong wallet (buyer seed signing seller's statement) -> UNAUTHORIZED.
  const wrongWalletEnv = makeSolanaEnvelope(trade, 'terms-offer', { seed: SEEDS.buyer });
  assert.equal(verifySolanaPeerEnvelope(registry, trade.binding, trade.terms, auth,
    encodeSolanaPeerEnvelope(wrongWalletEnv).value).code, 'UNAUTHORIZED');

  // Raw G16 bytes signed directly (missing off-chain v1 preamble) -> UNAUTHORIZED.
  const rawG16Sig = ed25519.sign(encodeSolanaTerms(trade.terms), SEEDS.seller);
  const rawProof = proofFor(trade, 'seller');
  const rawEnv = makeSolanaEnvelope(trade, 'terms-offer', {
    proof: { ...rawProof, termsSignature: rawG16Sig },
  });
  assert.equal(verifySolanaPeerEnvelope(registry, trade.binding, trade.terms, auth,
    encodeSolanaPeerEnvelope(rawEnv).value).code, 'UNAUTHORIZED');

  // Terms signature reused in acceptance slot -> UNAUTHORIZED.
  const reusedSigEnv = makeSolanaEnvelope(trade, 'terms-offer', {
    proof: { ...rawProof, acceptanceSignature: rawProof.termsSignature },
  });
  assert.equal(verifySolanaPeerEnvelope(registry, trade.binding, trade.terms, auth,
    encodeSolanaPeerEnvelope(reusedSigEnv).value).code, 'UNAUTHORIZED');

  // Wrong genesis hash in statement -> WRONG_CHAIN.
  const badGenesisEnv = makeSolanaEnvelope(trade, 'terms-offer', {
    acceptance: {
      ...wireFromProof(rawProof),
      statement: { ...rawProof.statement, genesisHash: key('wrong-genesis') },
    },
  });
  assert.equal(verifySolanaPeerEnvelope(registry, trade.binding, trade.terms, auth,
    encodeSolanaPeerEnvelope(badGenesisEnv).value).code, 'WRONG_CHAIN');

  // Wrong program ID in statement -> WRONG_CHAIN.
  const badProgramEnv = makeSolanaEnvelope(trade, 'terms-offer', {
    acceptance: {
      ...wireFromProof(rawProof),
      statement: { ...rawProof.statement, programId: key('wrong-program') },
    },
  });
  assert.equal(verifySolanaPeerEnvelope(registry, trade.binding, trade.terms, auth,
    encodeSolanaPeerEnvelope(badProgramEnv).value).code, 'WRONG_CHAIN');

  // Wrong registry entry (unknown networkId) -> UNSUPPORTED.
  assert.equal(verifySolanaPeerEnvelope(registry, { ...trade.binding, networkId: 'unknown-net' }, trade.terms,
    auth, offerJson).code, 'UNSUPPORTED');

  // Expired envelope or statement -> EXPIRED.
  assert.equal(verifySolanaPeerEnvelope(registry, trade.binding, trade.terms, {
    ...auth, nowSeconds: String(NOW + 300),
  }, offerJson).code, 'EXPIRED');

  // Envelope lifetime beyond MAX_SOLANA_MESSAGE_LIFETIME_SECONDS (3600s) -> LIMIT_EXCEEDED.
  const longLife = makeSolanaEnvelope(trade, 'terms-offer', {
    top: { expiresAtSeconds: String(NOW + MAX_SOLANA_MESSAGE_LIFETIME_SECONDS + 1) },
  });
  assert.equal(verifySolanaPeerEnvelope(registry, trade.binding, trade.terms, auth,
    encodeSolanaPeerEnvelope(longLife).value).code, 'LIMIT_EXCEEDED');

  // Terms acceptBefore beyond 7-day horizon -> LIMIT_EXCEEDED.
  const farTrade = boundTrade('port-far-horizon', {
    acceptBeforeSeconds: String(NOW + SOLANA_PEER_ACCEPT_HORIZON_SECONDS + 1),
    escrowExpirySeconds: String(NOW + SOLANA_PEER_ACCEPT_HORIZON_SECONDS + 3600),
  });
  const farEnv = makeSolanaEnvelope(farTrade, 'terms-offer');
  assert.equal(verifySolanaPeerEnvelope(registry, farTrade.binding, farTrade.terms, {
    sender: KEYS.seller, recipient: KEYS.buyer, ad: farEnv.ad, nowSeconds: String(NOW),
  }, encodeSolanaPeerEnvelope(farEnv).value).code, 'LIMIT_EXCEEDED');
});

test('createSolanaPeerAcceptancePorts verifies, admits, deduplicates, detects conflicts and tombstones', async t => {
  const { ports } = await makePorts(t);
  const trade = boundTrade('port-ledger');
  const sellerWire = wireFromProof(proofFor(trade, 'seller'));
  const buyerWire = wireFromProof(proofFor(trade, 'buyer'));

  const sellerVer = await ports.verifier.verify({
    binding: trade.binding, terms: trade.terms, termsHash: trade.termsHash, role: 'seller',
    signerMessagingKey: KEYS.seller, counterpartyMessagingKey: KEYS.buyer,
    nowSeconds: NOW, envelopeExpiresAtSeconds: NOW + 1800, acceptance: sellerWire,
  });
  assert.equal(sellerVer.ok, true);
  assert.equal(isSolanaPeerVerifiedEvidence(sellerVer.value), true);
  assert.equal(sellerVer.value.economicPreparationAllowed, false);

  const buyerVer = await ports.verifier.verify({
    binding: trade.binding, terms: trade.terms, termsHash: trade.termsHash, role: 'buyer',
    signerMessagingKey: KEYS.buyer, counterpartyMessagingKey: KEYS.seller,
    nowSeconds: NOW, envelopeExpiresAtSeconds: null, acceptance: buyerWire,
  });
  assert.equal(buyerVer.ok, true);

  // Concurrent calls serialize cleanly without spurious CONFLICT.
  const [admit1, admitDup, admitBuyer] = await Promise.all([
    ports.replay.admit(sellerVer.value),
    ports.replay.admit(sellerVer.value),
    ports.replay.admit(buyerVer.value),
  ]);
  assert.deepEqual(admit1, { ok: true, value: { status: 'recorded', economicPreparationAllowed: false } });
  assert.deepEqual(admitDup, { ok: true, value: { status: 'duplicate', economicPreparationAllowed: false } });
  assert.deepEqual(admitBuyer, { ok: true, value: { status: 'recorded', economicPreparationAllowed: false } });

  const statusBoth = await ports.replay.status(trade);
  assert.deepEqual(statusBoth, {
    ok: true,
    value: {
      tombstoned: false, sellerRecorded: true, buyerRecorded: true,
      freshness: 'local-history', economicPreparationAllowed: false,
    },
  });

  // Unbranded / forged copy of verified evidence is refused by replay.admit.
  const forged = structuredClone(sellerVer.value);
  assert.equal(isSolanaPeerVerifiedEvidence(forged), false);
  assert.deepEqual(await ports.replay.admit(forged), { ok: false, code: 'INVALID_INPUT' });

  // Conflicting seller acceptance (different notAfterSeconds) returns CONFLICT (not TOMBSTONED).
  const altSellerVer = await ports.verifier.verify({
    binding: trade.binding, terms: trade.terms, termsHash: trade.termsHash, role: 'seller',
    signerMessagingKey: KEYS.seller, counterpartyMessagingKey: KEYS.buyer,
    nowSeconds: NOW, envelopeExpiresAtSeconds: NOW + 1800,
    acceptance: wireFromProof(proofFor(trade, 'seller', { notAfterSeconds: String(NOW + 450) })),
  });
  assert.equal(altSellerVer.ok, true);
  assert.deepEqual(await ports.replay.admit(altSellerVer.value), { ok: false, code: 'CONFLICT' });

  // Tombstone transitions subsequent admission to TOMBSTONED and clears recorded flags.
  assert.equal((await ports.replay.tombstone({ binding: trade.binding, terms: trade.terms })).ok, true);
  assert.deepEqual(await ports.replay.admit(sellerVer.value), { ok: false, code: 'TOMBSTONED' });
  const afterTomb = await ports.replay.status(trade);
  assert.deepEqual(afterTomb, {
    ok: true,
    value: {
      tombstoned: true, sellerRecorded: false, buyerRecorded: false,
      freshness: 'local-history', economicPreparationAllowed: false,
    },
  });

  // Status summary helper enforces economicPreparationAllowed === false in every state.
  const bothSummary = summarizeSolanaPeerAcceptanceStatus({
    termsHash: trade.termsHash, seller: sellerVer.value, buyer: buyerVer.value,
    tombstoned: false, checkedAtSeconds: String(NOW),
  });
  assert.equal(bothSummary.state, 'both-verified');
  assert.equal(bothSummary.label, SOLANA_BOTH_VERIFIED_LABEL);
  assert.equal(bothSummary.economicPreparationAllowed, false);
  const withdrawnSummary = summarizeSolanaPeerAcceptanceStatus({
    termsHash: trade.termsHash, seller: sellerVer.value, buyer: buyerVer.value,
    tombstoned: true, checkedAtSeconds: String(NOW),
  });
  assert.equal(withdrawnSummary.state, 'withdrawn');
  assert.equal(withdrawnSummary.label, null);
  assert.equal(withdrawnSummary.economicPreparationAllowed, false);
  const expiredSummary = summarizeSolanaPeerAcceptanceStatus({
    termsHash: trade.termsHash, seller: sellerVer.value, buyer: null,
    tombstoned: false, checkedAtSeconds: String(NOW + 300),
  });
  assert.equal(expiredSummary.state, 'expired');
  assert.equal(expiredSummary.economicPreparationAllowed, false);
});

test('port enforces mismatched termsHash, abort signal, cross-port isolation, and disposal', async t => {
  const first = await makePorts(t);
  const second = await makePorts(t);
  const trade = boundTrade('port-dispose');
  const wire = wireFromProof(proofFor(trade, 'seller'));

  // Mismatched termsHash -> INTEGRITY_FAILURE.
  const badHash = await first.ports.verifier.verify({
    binding: trade.binding, terms: trade.terms, termsHash: shaHex(new Uint8Array([9])), role: 'seller',
    signerMessagingKey: KEYS.seller, counterpartyMessagingKey: KEYS.buyer,
    nowSeconds: NOW, envelopeExpiresAtSeconds: NOW + 1800, acceptance: wire,
  });
  assert.deepEqual(badHash, { ok: false, code: 'INTEGRITY_FAILURE' });

  // Aborted signal -> CANCELLED.
  const controller = new AbortController();
  controller.abort();
  const aborted = await first.ports.verifier.verify({
    binding: trade.binding, terms: trade.terms, termsHash: trade.termsHash, role: 'seller',
    signerMessagingKey: KEYS.seller, counterpartyMessagingKey: KEYS.buyer,
    nowSeconds: NOW, envelopeExpiresAtSeconds: NOW + 1800, acceptance: wire,
  }, controller.signal);
  assert.deepEqual(aborted, { ok: false, code: 'CANCELLED' });

  // Evidence from port 1 cannot be admitted by port 2!
  const verified = await first.ports.verifier.verify({
    binding: trade.binding, terms: trade.terms, termsHash: trade.termsHash, role: 'seller',
    signerMessagingKey: KEYS.seller, counterpartyMessagingKey: KEYS.buyer,
    nowSeconds: NOW, envelopeExpiresAtSeconds: NOW + 1800, acceptance: wire,
  });
  assert.equal(verified.ok, true);
  assert.deepEqual(await second.ports.replay.admit(verified.value), { ok: false, code: 'INVALID_INPUT' });

  // Disposal cancels every subsequent operation.
  first.ports.dispose();
  assert.deepEqual(await first.ports.replay.admit(verified.value), { ok: false, code: 'CANCELLED' });
  assert.deepEqual(await first.ports.replay.tombstone(trade), { ok: false, code: 'CANCELLED' });
  assert.deepEqual(await first.ports.replay.status(trade), { ok: false, code: 'CANCELLED' });
  assert.deepEqual(await first.ports.verifier.verify({
    binding: trade.binding, terms: trade.terms, termsHash: trade.termsHash, role: 'seller',
    signerMessagingKey: KEYS.seller, counterpartyMessagingKey: KEYS.buyer,
    nowSeconds: NOW, envelopeExpiresAtSeconds: NOW + 1800, acceptance: wire,
  }), { ok: false, code: 'CANCELLED' });
  assert.equal(WALLETS.seller.length >= 32, true);
});
