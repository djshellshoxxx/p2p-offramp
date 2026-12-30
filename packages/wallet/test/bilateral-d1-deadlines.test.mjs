// L03-4 bilateral TradeTerms & D1 peer-acceptance deadline, horizon, funding-window, and port verification tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { hashTypedData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { schnorr } from '@noble/curves/secp256k1.js';
import { RegistryService, reviewTermsBytes, TERMS_REVIEW_FORMAT } from '../../domain/index.ts';
import { EncryptedVaultService } from '../../storage/src/vault-service.ts';
import { VaultStorageError } from '../../storage/src/idb-vault-store.ts';
import {
  keccak256, evmTermsHash, tradeTermsTypedData, validateTradeTermsDeadline, verifyEoaAcceptance, verifyBilateralEoaAcceptance,
  MAX_ACCEPT_HORIZON_SECONDS, MIN_ESCROW_WINDOW_SECONDS, MAX_ESCROW_WINDOW_SECONDS, MAX_ACCEPT_CLOCK_SKEW_SECONDS,
} from '../src/evm-terms.ts';
import {
  peerAcceptanceHash, peerAcceptanceTypedData, verifyEoaPeerAcceptance, verifyBilateralEoaPeerAcceptance,
  MAX_PEER_ACCEPT_HORIZON_SECONDS, FUNDING_SAFETY_MARGIN_SECONDS,
} from '../src/evm-peer-acceptance.ts';
import { createEvmPeerAcceptancePorts } from '../src/evm-peer-port.ts';
import { adAddress } from '../../exchange/index.ts';

const dir = new URL('../../domain/test/fixtures/local-evm-scenario/', import.meta.url);
const scenario = JSON.parse(await readFile(new URL('scenario.json', dir), 'utf8'));
const registryRaw = JSON.parse(await readFile(new URL('registry.json', dir), 'utf8'));
const registryBytes = new Uint8Array(await readFile(new URL('registry.json', dir)));
const registry = new RegistryService();
assert.equal((await registry.load(registryBytes, scenario.registrySha256)).ok, true);

const NOW = 1_699_990_000;
const domain = scenario.domain;
const sellerAccount = privateKeyToAccount('0x' + scenario.testOnlyKeys.seller.privateKeyHex);
const buyerAccount = privateKeyToAccount('0x' + scenario.testOnlyKeys.buyer.privateKeyHex);
const sellerMsgKey = Buffer.from(schnorr.getPublicKey(new Uint8Array(32).fill(11))).toString('hex');
const buyerMsgKey = Buffer.from(schnorr.getPublicKey(new Uint8Array(32).fill(22))).toString('hex');
const thirdMsgKey = Buffer.from(schnorr.getPublicKey(new Uint8Array(32).fill(33))).toString('hex');
const hexToBytes = hex => new Uint8Array(Buffer.from(hex.slice(2), 'hex'));
const bytesToHex = bytes => '0x' + Buffer.from(bytes).toString('hex');
const sha256 = async bytes => { const d = createHash('sha256').update(bytes).digest(); return d.buffer.slice(d.byteOffset, d.byteOffset + 32); };

async function signTradeTerms(account, dom, terms) {
  const digest = evmTermsHash(dom, terms);
  return hexToBytes(await account.sign({ hash: '0x' + digest }));
}

async function signD1Proof(role, account, dom, terms, ownKey, peerKey, notAfterSeconds) {
  const termsHash = evmTermsHash(dom, terms);
  const binding = {
    v: 1, termsHash, role, account: terms[role],
    ownMessagingKey: ownKey, counterpartyMessagingKey: peerKey, notAfterSeconds: String(notAfterSeconds),
  };
  const typed = JSON.parse(peerAcceptanceTypedData(dom, binding));
  const termsSignature = hexToBytes(await account.sign({ hash: '0x' + termsHash }));
  const bindingSignature = hexToBytes(await account.signTypedData({
    domain: { ...typed.domain, chainId: BigInt(typed.domain.chainId) },
    types: { PeerAcceptance: typed.types.PeerAcceptance },
    primaryType: 'PeerAcceptance',
    message: { ...typed.message, notAfterSeconds: BigInt(typed.message.notAfterSeconds) },
  }));
  return { binding, termsSignature, bindingSignature };
}

class MemoryVaultStore {
  rows = new Map();
  subscribeInvalidation() { return () => {}; }
  async get(id) { return structuredClone(this.rows.get(id)); }
  async add(row, options) { options?.assertCurrent?.(); this.rows.set(row.profileId, structuredClone(row)); }
  async compareAndSwap(expected, next, options) {
    options?.assertCurrent?.();
    if (JSON.stringify(this.rows.get(expected.profileId)) !== JSON.stringify(expected)) throw new VaultStorageError('CONFLICT');
    this.rows.set(next.profileId, structuredClone(next));
  }
}

test('L03-4: validateTradeTermsDeadline & tradeTermsTypedData enforce acceptance deadline, 7-day horizon, and G16 fundable window', () => {
  assert.equal(MAX_ACCEPT_HORIZON_SECONDS, 604_800);
  assert.equal(MIN_ESCROW_WINDOW_SECONDS, 1_800);
  assert.equal(MAX_ESCROW_WINDOW_SECONDS, 604_800);
  assert.equal(MAX_ACCEPT_CLOCK_SKEW_SECONDS, 120);

  for (const kind of ['native', 'erc20']) {
    const terms = scenario.sets[kind].terms;
    const valid = validateTradeTermsDeadline(terms, { nowSeconds: NOW });
    assert.deepEqual(valid, {
      ok: true,
      acceptBeforeSeconds: terms.acceptBeforeSeconds,
      escrowExpirySeconds: terms.escrowExpirySeconds,
      remainingSeconds: String(BigInt(terms.acceptBeforeSeconds) - BigInt(NOW)),
    });
    const json = tradeTermsTypedData(domain, terms, { nowSeconds: NOW });
    const parsed = JSON.parse(json);
    assert.equal(parsed.primaryType, 'TradeTerms');
    const viemDigest = hashTypedData({
      domain: { ...parsed.domain, chainId: BigInt(parsed.domain.chainId) },
      types: { TradeTerms: parsed.types.TradeTerms },
      primaryType: 'TradeTerms',
      message: {
        ...parsed.message,
        revision: BigInt(parsed.message.revision),
        amountBaseUnits: BigInt(parsed.message.amountBaseUnits),
        acceptBeforeSeconds: BigInt(parsed.message.acceptBeforeSeconds),
        escrowExpirySeconds: BigInt(parsed.message.escrowExpirySeconds),
      },
    }).slice(2);
    assert.equal(viemDigest, evmTermsHash(domain, terms));
  }

  const base = scenario.sets.native.terms;
  // Exact boundary: acceptBefore - 1 passes, acceptBefore fails EXPIRED.
  const exactOk = { ...base, acceptBeforeSeconds: String(NOW + 1), escrowExpirySeconds: String(NOW + MIN_ESCROW_WINDOW_SECONDS) };
  assert.equal(validateTradeTermsDeadline(exactOk, { nowSeconds: NOW }).ok, true);
  assert.deepEqual(validateTradeTermsDeadline({ ...exactOk, acceptBeforeSeconds: String(NOW) }, { nowSeconds: NOW }), { ok: false, code: 'EXPIRED' });
  assert.throws(() => tradeTermsTypedData(domain, { ...exactOk, acceptBeforeSeconds: String(NOW) }, { nowSeconds: NOW }), e => e.code === 'EXPIRED');

  // Margin boundary: 120s funding safety margin.
  const atMargin = { ...base, acceptBeforeSeconds: String(NOW + 120), escrowExpirySeconds: String(NOW + 7200) };
  assert.deepEqual(validateTradeTermsDeadline(atMargin, { nowSeconds: NOW, minMarginSeconds: 120 }), { ok: false, code: 'EXPIRED' });
  assert.equal(validateTradeTermsDeadline({ ...atMargin, acceptBeforeSeconds: String(NOW + 121) }, { nowSeconds: NOW, minMarginSeconds: 120 }).ok, true);

  // 7-day D1 acceptance horizon boundary.
  const atHorizon = { ...base, acceptBeforeSeconds: String(NOW + MAX_ACCEPT_HORIZON_SECONDS), escrowExpirySeconds: String(NOW + MAX_ACCEPT_HORIZON_SECONDS + 3600) };
  assert.equal(validateTradeTermsDeadline(atHorizon, { nowSeconds: NOW }).ok, true);
  const pastHorizon = { ...atHorizon, acceptBeforeSeconds: String(NOW + MAX_ACCEPT_HORIZON_SECONDS + 1) };
  assert.deepEqual(validateTradeTermsDeadline(pastHorizon, { nowSeconds: NOW }), { ok: false, code: 'HORIZON_EXCEEDED' });
  assert.throws(() => tradeTermsTypedData(domain, pastHorizon, { nowSeconds: NOW }), e => e.code === 'LIMIT_EXCEEDED');

  // G16 fundable escrow window:
  // 1) Too short to ever satisfy escrowExpiry - t >= 1800.
  const tooShort = { ...base, acceptBeforeSeconds: String(NOW + 600), escrowExpirySeconds: String(NOW + MIN_ESCROW_WINDOW_SECONDS - 1) };
  assert.deepEqual(validateTradeTermsDeadline(tooShort, { nowSeconds: NOW }), { ok: false, code: 'UNFUNDABLE_WINDOW' });
  assert.throws(() => tradeTermsTypedData(domain, tooShort, { nowSeconds: NOW }), e => e.code === 'INVALID_INPUT');

  // 2) Escrow expiry so far past acceptBefore that earliest fundable time > acceptBefore - 1.
  const unreachable = { ...base, acceptBeforeSeconds: String(NOW + 600), escrowExpirySeconds: String(NOW + 600 + MAX_ESCROW_WINDOW_SECONDS) };
  assert.deepEqual(validateTradeTermsDeadline(unreachable, { nowSeconds: NOW }), { ok: false, code: 'UNFUNDABLE_WINDOW' });

  // 3) Slightly beyond 604800 from now, but still fundable at t = now + 1 < acceptBefore (matches localnet fixture).
  const barelyFundable = { ...base, acceptBeforeSeconds: String(NOW + 600), escrowExpirySeconds: String(NOW + MAX_ESCROW_WINDOW_SECONDS + 1) };
  assert.equal(validateTradeTermsDeadline(barelyFundable, { nowSeconds: NOW }).ok, true);

  // Hostile accessor and malformed options fail closed without touching getter.
  let touched = 0;
  const hostile = { nowSeconds: NOW };
  Object.defineProperty(hostile, 'minMarginSeconds', { enumerable: true, get() { touched++; return 0; } });
  assert.deepEqual(validateTradeTermsDeadline(base, hostile), { ok: false, code: 'INVALID_INPUT' });
  assert.equal(touched, 0);
  for (const badNow of [-1, Number.NaN, 1.5, 'bad', null]) {
    assert.deepEqual(validateTradeTermsDeadline(base, { nowSeconds: badNow }), { ok: false, code: 'INVALID_INPUT' });
  }
});

test('L03-4: verifyEoaAcceptance and verifyBilateralEoaAcceptance enforce deadlines, horizon, window, and canonical binding', async () => {
  const base = scenario.sets.native.terms;
  const sellerSig = await signTradeTerms(sellerAccount, domain, base);
  const buyerSig = await signTradeTerms(buyerAccount, domain, base);

  // Valid bilateral EOA verification.
  const verified = verifyBilateralEoaAcceptance(domain, base, { seller: sellerSig, buyer: buyerSig }, { nowSeconds: NOW });
  assert.deepEqual(verified, {
    termsHash: evmTermsHash(domain, base),
    seller: base.seller,
    buyer: base.buyer,
    acceptBeforeSeconds: base.acceptBeforeSeconds,
    escrowExpirySeconds: base.escrowExpirySeconds,
    remainingSeconds: String(BigInt(base.acceptBeforeSeconds) - BigInt(NOW)),
    economicPreparationAllowed: false,
  });
  assert.equal(Object.isFrozen(verified), true);

  // Single-role verification with deadlineOptions.
  assert.equal(verifyEoaAcceptance(domain, base, 'seller', sellerSig, { nowSeconds: NOW }), true);
  assert.equal(verifyEoaAcceptance(domain, base, 'buyer', buyerSig, { nowSeconds: NOW }), true);

  // Expired fails closed even with cryptographically valid signatures.
  assert.equal(verifyEoaAcceptance(domain, base, 'seller', sellerSig, { nowSeconds: Number(base.acceptBeforeSeconds) }), false);
  assert.equal(verifyBilateralEoaAcceptance(domain, base, { seller: sellerSig, buyer: buyerSig }, { nowSeconds: Number(base.acceptBeforeSeconds) }), null);

  // Margin boundary enforced for bilateral funding checks.
  assert.equal(verifyBilateralEoaAcceptance(domain, base, { seller: sellerSig, buyer: buyerSig },
    { nowSeconds: Number(base.acceptBeforeSeconds) - 120, minMarginSeconds: 120 }), null);
  assert.ok(verifyBilateralEoaAcceptance(domain, base, { seller: sellerSig, buyer: buyerSig },
    { nowSeconds: Number(base.acceptBeforeSeconds) - 121, minMarginSeconds: 120 }));

  // Beyond 7-day horizon fails closed even with valid signatures.
  const farTerms = { ...base, acceptBeforeSeconds: String(NOW + MAX_ACCEPT_HORIZON_SECONDS + 10), escrowExpirySeconds: String(NOW + MAX_ACCEPT_HORIZON_SECONDS + 3600) };
  const farSeller = await signTradeTerms(sellerAccount, domain, farTerms);
  const farBuyer = await signTradeTerms(buyerAccount, domain, farTerms);
  assert.equal(verifyEoaAcceptance(domain, farTerms, 'seller', farSeller, { nowSeconds: NOW }), false);
  assert.equal(verifyBilateralEoaAcceptance(domain, farTerms, { seller: farSeller, buyer: farBuyer }, { nowSeconds: NOW }), null);

  // Swapped roles, foreign domain, or tampered terms fail closed.
  assert.equal(verifyBilateralEoaAcceptance(domain, base, { seller: buyerSig, buyer: sellerSig }, { nowSeconds: NOW }), null);
  assert.equal(verifyBilateralEoaAcceptance({ ...domain, chainId: '1' }, base, { seller: sellerSig, buyer: buyerSig }, { nowSeconds: NOW }), null);
  assert.equal(verifyBilateralEoaAcceptance(domain, { ...base, amountBaseUnits: '1' }, { seller: sellerSig, buyer: buyerSig }, { nowSeconds: NOW }), null);
});

test('L03-4: peerAcceptanceTypedData, verifyEoaPeerAcceptance, and verifyBilateralEoaPeerAcceptance enforce D1 deadlines & reciprocity', async () => {
  assert.equal(MAX_PEER_ACCEPT_HORIZON_SECONDS, 604_800);
  assert.equal(FUNDING_SAFETY_MARGIN_SECONDS, 120);
  const base = scenario.sets.native.terms;
  const sellerProof = await signD1Proof('seller', sellerAccount, domain, base, sellerMsgKey, buyerMsgKey, NOW + 5000);
  const buyerProof = await signD1Proof('buyer', buyerAccount, domain, base, buyerMsgKey, sellerMsgKey, NOW + 4000);

  // peerAcceptanceTypedData with deadlineOptions enforces terms binding, account, deadline, and 7-day horizon.
  const typedJson = peerAcceptanceTypedData(domain, sellerProof.binding, { terms: base, nowSeconds: NOW });
  assert.equal(JSON.parse(typedJson).primaryType, 'PeerAcceptance');
  assert.throws(() => peerAcceptanceTypedData(domain, { ...sellerProof.binding, notAfterSeconds: String(NOW) }, { terms: base, nowSeconds: NOW }),
    e => e.code === 'EXPIRED');
  assert.throws(() => peerAcceptanceTypedData(domain, { ...sellerProof.binding, notAfterSeconds: String(NOW + MAX_PEER_ACCEPT_HORIZON_SECONDS + 1) },
    { terms: base, nowSeconds: NOW }), e => e.code === 'LIMIT_EXCEEDED');
  assert.throws(() => peerAcceptanceTypedData(domain, { ...sellerProof.binding, account: base.buyer }, { terms: base, nowSeconds: NOW }),
    e => e.code === 'INVALID_INPUT');

  // Direct verifyEoaPeerAcceptance refuses beyond-horizon acceptBefore AND beyond-horizon notAfter AND unfundable window.
  const farAcceptTerms = { ...base, acceptBeforeSeconds: String(NOW + MAX_PEER_ACCEPT_HORIZON_SECONDS + 1), escrowExpirySeconds: String(NOW + MAX_PEER_ACCEPT_HORIZON_SECONDS + 3600) };
  const farAcceptProof = await signD1Proof('seller', sellerAccount, domain, farAcceptTerms, sellerMsgKey, buyerMsgKey, NOW + 5000);
  assert.equal(verifyEoaPeerAcceptance(registry, domain, farAcceptTerms,
    { role: 'seller', ownMessagingKey: sellerMsgKey, counterpartyMessagingKey: buyerMsgKey, nowSeconds: String(NOW), envelopeExpiresAtSeconds: String(NOW + 600) },
    farAcceptProof), null);

  const farNotAfterProof = await signD1Proof('seller', sellerAccount, domain, base, sellerMsgKey, buyerMsgKey, NOW + MAX_PEER_ACCEPT_HORIZON_SECONDS + 1);
  assert.equal(verifyEoaPeerAcceptance(registry, domain, base,
    { role: 'seller', ownMessagingKey: sellerMsgKey, counterpartyMessagingKey: buyerMsgKey, nowSeconds: String(NOW), envelopeExpiresAtSeconds: String(NOW + 600) },
    farNotAfterProof), null);

  const unfundableTerms = { ...base, acceptBeforeSeconds: String(NOW + 600), escrowExpirySeconds: String(NOW + 1799) };
  const unfundableProof = await signD1Proof('seller', sellerAccount, domain, unfundableTerms, sellerMsgKey, buyerMsgKey, NOW + 500);
  assert.equal(verifyEoaPeerAcceptance(registry, domain, unfundableTerms,
    { role: 'seller', ownMessagingKey: sellerMsgKey, counterpartyMessagingKey: buyerMsgKey, nowSeconds: String(NOW), envelopeExpiresAtSeconds: String(NOW + 600) },
    unfundableProof), null);

  // Bilateral D1 verification: valid reciprocal proofs succeed and take min(seller, buyer) deadline.
  const verified = verifyBilateralEoaPeerAcceptance(registry, domain, base,
    { sellerMessagingKey: sellerMsgKey, buyerMessagingKey: buyerMsgKey, nowSeconds: String(NOW) },
    { seller: sellerProof, buyer: buyerProof });
  assert.deepEqual(verified, {
    candidateOnly: true,
    economicPreparationAllowed: false,
    termsHash: evmTermsHash(domain, base),
    sellerBindingHash: peerAcceptanceHash(domain, sellerProof.binding),
    buyerBindingHash: peerAcceptanceHash(domain, buyerProof.binding),
    effectiveNotAfterSeconds: String(NOW + 4000),
  });
  assert.equal(Object.isFrozen(verified), true);

  // purpose: 'fund' enforces 120s funding safety margin.
  assert.equal(verifyBilateralEoaPeerAcceptance(registry, domain, base,
    { sellerMessagingKey: sellerMsgKey, buyerMessagingKey: buyerMsgKey, nowSeconds: String(NOW + 4000 - 120), purpose: 'fund' },
    { seller: sellerProof, buyer: buyerProof }), null);
  assert.ok(verifyBilateralEoaPeerAcceptance(registry, domain, base,
    { sellerMessagingKey: sellerMsgKey, buyerMessagingKey: buyerMsgKey, nowSeconds: String(NOW + 4000 - 121), purpose: 'fund' },
    { seller: sellerProof, buyer: buyerProof }));

  // Non-reciprocal messaging keys fail closed.
  const mismatchedBuyer = await signD1Proof('buyer', buyerAccount, domain, base, buyerMsgKey, thirdMsgKey, NOW + 4000);
  assert.equal(verifyBilateralEoaPeerAcceptance(registry, domain, base,
    { sellerMessagingKey: sellerMsgKey, buyerMessagingKey: buyerMsgKey, nowSeconds: String(NOW) },
    { seller: sellerProof, buyer: mismatchedBuyer }), null);
});

test('L03-4: evm-peer-port refuses expired, beyond-horizon, unfundable, and over-lifetime proofs BEFORE any RPC call, and enforces anchor skew', async () => {
  const store = new MemoryVaultStore();
  const vault = new EncryptedVaultService(store, globalThis.crypto, { lifecycle: false });
  const created = await vault.create('test-passphrase-123456');
  assert.equal(created.ok, true);
  const session = created.value;

  const escrowCode = '0x6001';
  const patchedRaw = structuredClone(registryRaw);
  patchedRaw.networks[0].deployments[0].runtime.keccak256 = Buffer.from(keccak256(hexToBytes(escrowCode))).toString('hex');
  const patchedBytes = new TextEncoder().encode(JSON.stringify(patchedRaw));
  const portRegistry = new RegistryService();
  assert.equal((await portRegistry.load(patchedBytes, createHash('sha256').update(patchedBytes).digest('hex'))).ok, true);

  let rpcCalls = 0;
  let blockTimestamp = NOW;
  const request = async ({ method, params }) => {
    rpcCalls++;
    if (method === 'eth_chainId') return '0x' + BigInt(domain.chainId).toString(16);
    if (method === 'eth_getBlockByNumber') {
      if (params[0] === '0x0') return { number: '0x0', hash: patchedRaw.networks[0].genesisHash, timestamp: '0x0' };
      return { number: '0x10', hash: '0x' + '11'.repeat(32), timestamp: '0x' + BigInt(blockTimestamp).toString(16) };
    }
    if (method === 'eth_getCode') {
      if (params[0].toLowerCase() === domain.verifyingContract.toLowerCase()) return escrowCode;
      return '0x';
    }
    throw new Error(`unexpected RPC ${method}`);
  };
  const ports = createEvmPeerAcceptancePorts({ registry: portRegistry, request, vault, session });
  const reviewOf = async terms => {
    const bytes = new TextEncoder().encode(JSON.stringify({
      format: TERMS_REVIEW_FORMAT, terms, privateAgreement: scenario.sets.native.privateAgreementInput,
    }));
    const r = await reviewTermsBytes(portRegistry, bytes, sha256);
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.value;
  };
  const baseTerms = scenario.sets.native.terms;
  const baseReviewed = await reviewOf(baseTerms);
  const makeWire = async (terms, notAfter) => {
    const proof = await signD1Proof('seller', sellerAccount, domain, terms, sellerMsgKey, buyerMsgKey, notAfter);
    return {
      binding: proof.binding,
      termsSignature: bytesToHex(proof.termsSignature),
      bindingSignature: bytesToHex(proof.bindingSignature),
    };
  };

  try {
    // 1) Expired terms acceptBefore -> EXPIRED with 0 RPC calls.
    const wire1 = await makeWire(baseTerms, NOW + 5000);
    const expiredTerms = await ports.verifier.verify({
      reviewed: baseReviewed, termsHash: evmTermsHash(domain, baseTerms), role: 'seller',
      signerMessagingKey: sellerMsgKey, counterpartyMessagingKey: buyerMsgKey,
      nowSeconds: Number(baseTerms.acceptBeforeSeconds), envelopeExpiresAtSeconds: null, acceptance: wire1,
    });
    assert.equal(expiredTerms.ok, false);
    assert.equal(expiredTerms.code, 'EXPIRED');
    assert.equal(rpcCalls, 0);

    // 2) Beyond 7-day acceptBefore horizon -> LIMIT_EXCEEDED (accept-horizon) with 0 RPC calls.
    const farTerms = { ...baseTerms, acceptBeforeSeconds: String(NOW + MAX_PEER_ACCEPT_HORIZON_SECONDS + 1), escrowExpirySeconds: String(NOW + MAX_PEER_ACCEPT_HORIZON_SECONDS + 3600) };
    const farReviewed = await reviewOf(farTerms);
    const farWire = await makeWire(farTerms, NOW + 5000);
    const farRes = await ports.verifier.verify({
      reviewed: farReviewed, termsHash: evmTermsHash(domain, farTerms), role: 'seller',
      signerMessagingKey: sellerMsgKey, counterpartyMessagingKey: buyerMsgKey,
      nowSeconds: NOW, envelopeExpiresAtSeconds: NOW + 600, acceptance: farWire,
    });
    assert.equal(farRes.ok, false);
    assert.equal(farRes.code, 'LIMIT_EXCEEDED');
    assert.equal(farRes.reason, 'accept-horizon');
    assert.equal(rpcCalls, 0);

    // 3) Beyond 7-day binding notAfterSeconds -> LIMIT_EXCEEDED (accept-horizon) with 0 RPC calls.
    const farBindingWire = await makeWire(baseTerms, NOW + MAX_PEER_ACCEPT_HORIZON_SECONDS + 1);
    const farBindingRes = await ports.verifier.verify({
      reviewed: baseReviewed, termsHash: evmTermsHash(domain, baseTerms), role: 'seller',
      signerMessagingKey: sellerMsgKey, counterpartyMessagingKey: buyerMsgKey,
      nowSeconds: NOW, envelopeExpiresAtSeconds: NOW + 600, acceptance: farBindingWire,
    });
    assert.equal(farBindingRes.ok, false);
    assert.equal(farBindingRes.code, 'LIMIT_EXCEEDED');
    assert.equal(farBindingRes.reason, 'accept-horizon');
    assert.equal(rpcCalls, 0);

    // 4) Unfundable G16 escrow window -> EXPIRED (unfundable-window) with 0 RPC calls.
    const shortEscrowTerms = { ...baseTerms, acceptBeforeSeconds: String(NOW + 600), escrowExpirySeconds: String(NOW + 1799) };
    const shortEscrowReviewed = await reviewOf(shortEscrowTerms);
    const shortEscrowWire = await makeWire(shortEscrowTerms, NOW + 500);
    const shortEscrowRes = await ports.verifier.verify({
      reviewed: shortEscrowReviewed, termsHash: evmTermsHash(domain, shortEscrowTerms), role: 'seller',
      signerMessagingKey: sellerMsgKey, counterpartyMessagingKey: buyerMsgKey,
      nowSeconds: NOW, envelopeExpiresAtSeconds: NOW + 600, acceptance: shortEscrowWire,
    });
    assert.equal(shortEscrowRes.ok, false);
    assert.equal(shortEscrowRes.code, 'EXPIRED');
    assert.equal(shortEscrowRes.reason, 'unfundable-window');
    assert.equal(rpcCalls, 0);

    // 5) Over-lifetime envelope (> 3600s) -> LIMIT_EXCEEDED (envelope-lifetime) with 0 RPC calls.
    const overEnvRes = await ports.verifier.verify({
      reviewed: baseReviewed, termsHash: evmTermsHash(domain, baseTerms), role: 'seller',
      signerMessagingKey: sellerMsgKey, counterpartyMessagingKey: buyerMsgKey,
      nowSeconds: NOW, envelopeExpiresAtSeconds: NOW + 3601, acceptance: wire1,
    });
    assert.equal(overEnvRes.ok, false);
    assert.equal(overEnvRes.code, 'LIMIT_EXCEEDED');
    assert.equal(overEnvRes.reason, 'envelope-lifetime');
    assert.equal(rpcCalls, 0);

    // 6) Valid proof succeeds at current anchor; stale/future/post-deadline anchor is refused.
    const okRes = await ports.verifier.verify({
      reviewed: baseReviewed, termsHash: evmTermsHash(domain, baseTerms), role: 'seller',
      signerMessagingKey: sellerMsgKey, counterpartyMessagingKey: buyerMsgKey,
      nowSeconds: NOW, envelopeExpiresAtSeconds: NOW + 600, acceptance: wire1,
    });
    assert.equal(okRes.ok, true, JSON.stringify(okRes));
    assert.ok(rpcCalls > 0);

    blockTimestamp = NOW - 901;
    const staleRes = await ports.verifier.verify({
      reviewed: baseReviewed, termsHash: evmTermsHash(domain, baseTerms), role: 'seller',
      signerMessagingKey: sellerMsgKey, counterpartyMessagingKey: buyerMsgKey,
      nowSeconds: NOW, envelopeExpiresAtSeconds: NOW + 600, acceptance: wire1,
    });
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.code, 'UNAVAILABLE');
    assert.equal(staleRes.reason, 'stale-block');

    blockTimestamp = NOW + 301;
    const futureRes = await ports.verifier.verify({
      reviewed: baseReviewed, termsHash: evmTermsHash(domain, baseTerms), role: 'seller',
      signerMessagingKey: sellerMsgKey, counterpartyMessagingKey: buyerMsgKey,
      nowSeconds: NOW, envelopeExpiresAtSeconds: NOW + 600, acceptance: wire1,
    });
    assert.equal(futureRes.ok, false);
    assert.equal(futureRes.code, 'UNAVAILABLE');
    assert.equal(futureRes.reason, 'future-block');

    // 7) Replay port refuses beyond-horizon acceptBeforeSeconds on admit() with genuine verified evidence.
    const replayFar = await ports.replay.admit(okRes.value, {
      ad: adAddress(sellerMsgKey, baseTerms.orderId), peer: buyerMsgKey,
      acceptBeforeSeconds: String(NOW + MAX_PEER_ACCEPT_HORIZON_SECONDS + 1),
      nowSeconds: NOW, closesAtSeconds: NOW + 1800, priority: true,
    });
    assert.equal(replayFar.ok, false);
    assert.equal(replayFar.code, 'LIMIT_EXCEEDED');
    assert.equal(replayFar.reason, 'accept-horizon');

    // 8) Cross-role admission with conflicting acceptBeforeSeconds for the same termsHash fails CONFLICT.
    blockTimestamp = NOW;
    const buyerProof = await signD1Proof('buyer', buyerAccount, domain, baseTerms, buyerMsgKey, sellerMsgKey, NOW + 5000);
    const buyerWire = {
      binding: buyerProof.binding,
      termsSignature: bytesToHex(buyerProof.termsSignature),
      bindingSignature: bytesToHex(buyerProof.bindingSignature),
    };
    const okBuyerRes = await ports.verifier.verify({
      reviewed: baseReviewed, termsHash: evmTermsHash(domain, baseTerms), role: 'buyer',
      signerMessagingKey: buyerMsgKey, counterpartyMessagingKey: sellerMsgKey,
      nowSeconds: NOW, envelopeExpiresAtSeconds: NOW + 600, acceptance: buyerWire,
    });
    assert.equal(okBuyerRes.ok, true, JSON.stringify(okBuyerRes));

    const validScope = {
      ad: adAddress(sellerMsgKey, baseTerms.orderId), peer: buyerMsgKey,
      acceptBeforeSeconds: baseTerms.acceptBeforeSeconds,
      nowSeconds: NOW, closesAtSeconds: NOW + 1800, priority: true,
    };
    const admittedSeller = await ports.replay.admit(okRes.value, validScope);
    assert.equal(admittedSeller.ok, true, JSON.stringify(admittedSeller));
    const mismatchedBuyer = await ports.replay.admit(okBuyerRes.value, {
      ...validScope,
      acceptBeforeSeconds: String(Number(baseTerms.acceptBeforeSeconds) + 60),
    });
    assert.equal(mismatchedBuyer.ok, false);
    assert.equal(mismatchedBuyer.code, 'CONFLICT');

    // Matching acceptBeforeSeconds succeeds cleanly for the buyer role.
    const admittedBuyer = await ports.replay.admit(okBuyerRes.value, validScope);
    assert.equal(admittedBuyer.ok, true, JSON.stringify(admittedBuyer));

    // 9) Optional maxAnchorAgeSeconds allows longer localnet anchor age while keeping 900s default and rejecting out-of-range values.
    for (const invalidAge of [0, -1, 1.5, 86_401, Number.NaN]) {
      assert.throws(() => createEvmPeerAcceptancePorts({ registry: portRegistry, request, vault, session, maxAnchorAgeSeconds: invalidAge }), TypeError);
    }
    const localnetPorts = createEvmPeerAcceptancePorts({ registry: portRegistry, request, vault, session, maxAnchorAgeSeconds: 3600 });
    try {
      blockTimestamp = NOW - 1800;
      const idleLocalRes = await localnetPorts.verifier.verify({
        reviewed: baseReviewed, termsHash: evmTermsHash(domain, baseTerms), role: 'seller',
        signerMessagingKey: sellerMsgKey, counterpartyMessagingKey: buyerMsgKey,
        nowSeconds: NOW, envelopeExpiresAtSeconds: NOW + 600, acceptance: wire1,
      });
      assert.equal(idleLocalRes.ok, true, JSON.stringify(idleLocalRes));

      blockTimestamp = NOW - 3601;
      const tooOldLocalRes = await localnetPorts.verifier.verify({
        reviewed: baseReviewed, termsHash: evmTermsHash(domain, baseTerms), role: 'seller',
        signerMessagingKey: sellerMsgKey, counterpartyMessagingKey: buyerMsgKey,
        nowSeconds: NOW, envelopeExpiresAtSeconds: NOW + 600, acceptance: wire1,
      });
      assert.equal(tooOldLocalRes.ok, false);
      assert.equal(tooOldLocalRes.code, 'UNAVAILABLE');
      assert.equal(tooOldLocalRes.reason, 'stale-block');
    } finally {
      localnetPorts.dispose();
    }
  } finally {
    ports.dispose();
    vault.dispose();
  }
});
