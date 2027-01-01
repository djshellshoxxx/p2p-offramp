/**
 * Deterministic seeded cross-layer differential & compositional property-based invariant suite.
 *
 * Cross-layer compositions & targets covered (zero production edits, zero external network):
 *   1. G16 EVM Terms + Private Agreement + EIP-712 Differential Oracle:
 *      packages/domain <-> packages/schemas <-> packages/wallet (evm-terms & evm-agreement)
 *      <-> independent offline js-sha3/elliptic fixture vectors (g16-evm-independent.json)
 *   2. G16 Solana Terms + PDA + Borsh FundArgs + Instructions + Legacy Message Differential Oracle:
 *      packages/domain <-> packages/chain-solana (bind, address, instructions, message, plan)
 *      <-> contracts/solana/localnet/driver.mjs <-> contracts/solana/vectors/derive.mjs
 *   3. Nostr NIP-17/NIP-59 + TradeChat + Exchange Private Negotiation Composition:
 *      packages/nostr-crypto (provider, event, nip59, nip17) <-> packages/exchange (messages, machine)
 *   4. Encrypted Vault + Backup/Restore + SolanaVaultJournal (v1->v2 Migration & Cross-Profile Isolation)
 *      + PersonalizationService (SavedReviewFavorites) Composition:
 *      packages/storage (EncryptedVaultService, EncryptedBackupService)
 *      <-> packages/chain-solana (SolanaVaultJournal) <-> packages/personalization (createSavedReviewFavorites)
 *   5. QR Envelope Codec Differential Oracle:
 *      packages/qr (createQrEnvelope, encodeQrText, decodeQrText, attachInviteSignature, inviteSigningDigest)
 *      <-> independent text-only oracle scripts/lib/qr-browser-fixture.mjs (readPublicEnvelope)
 *   6. Exhaustive Mutation-Hardened Invariants for scripts/fixtures/update-attempts.ts:
 *      AttemptLedger & MAX_UPDATE_ATTEMPTS = 32
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ed25519 } from '@noble/curves/ed25519.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';

import {
  encodeCapabilities,
  encodePrivateAgreement,
  encodeSolanaTerms,
  sha256Hex as domainSha256Hex,
} from '../../../packages/domain/index.ts';
import {
  encodeBase64url,
  encodeSavedReviewPayload,
  parseTradeBinding,
} from '../../../packages/schemas/index.ts';
import { parseEvmAgreementInput } from '../../../packages/schemas/src/evm-agreement-input.ts';
import {
  TRADE_TERMS_TYPE,
  domainSeparator,
  evmTermsHash,
  keccak256,
  tradeTermsStructHash,
  verifyEoaAcceptance,
  verifyEoaSignature,
} from '../../../packages/wallet/src/evm-terms.ts';
import { verifyEvmAgreementBundle } from '../../../packages/wallet/src/evm-agreement.ts';

import {
  associatedTokenAddress,
  escrowAddress as chainEscrowAddress,
  vaultAddress as chainVaultAddress,
} from '../../../packages/chain-solana/src/address.ts';
import { bindTrade } from '../../../packages/chain-solana/src/bind.ts';
import {
  buildFundNative,
  buildFundSpl,
  buildPayout,
  buildRefund,
  buildRelease,
} from '../../../packages/chain-solana/src/instructions.ts';
import {
  compileLegacyMessage as chainCompileLegacyMessage,
  parseLegacyMessage,
} from '../../../packages/chain-solana/src/message.ts';
import { verifyPlanMessage } from '../../../packages/chain-solana/src/plan.ts';
import {
  SOLANA_VAULT_JOURNAL_FORMAT,
  SOLANA_VAULT_JOURNAL_FORMAT_V2,
  SolanaVaultJournal,
  solanaJournalRecordId,
} from '../../../packages/chain-solana/src/vaultjournal.ts';
import {
  COMPILED_GENESIS,
  PIN as SUPPORT_PIN,
  PROGRAM as SUPPORT_PROGRAM,
  bindingOf,
  makeRegistry,
  makeTerms,
} from '../../../packages/chain-solana/test/support.mjs';
import {
  BUYER as SOL_BUYER,
  SELLER as SOL_SELLER,
} from '../../../packages/chain-solana/test/lifecycle-support.mjs';

import {
  GENESIS_HASH_ASCII,
  OPEN_MINT,
  PROGRAM_ID,
  SPL_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  ataAddress,
  base58Encode,
  compileLegacyMessage as driverCompileLegacyMessage,
  decodeKey,
  equalBytes,
  escrowAddress,
  fundNativeIx,
  fundSplIx,
  keypairFromSeed,
  meta as driverMeta,
  payoutNativeIx,
  payoutSplIx,
  refundIx,
  releaseIx,
  termsHash as driverTermsHash,
  toHex,
  transferIx,
  vaultAddress,
} from '../../../contracts/solana/localnet/driver.mjs';
import { findAta, findProgramAddress } from '../../../contracts/solana/vectors/derive.mjs';

import {
  KIND_GIFT_WRAP,
  createLocalNobleNostrProvider,
  createTradeChat,
  tradeConversationId,
  verifyEventSync,
} from '../../../packages/nostr-crypto/index.ts';
import {
  adAddress,
  encodeEnvelope,
  parseEnvelope,
  transition as exchangeTransition,
} from '../../../packages/exchange/index.ts';

import {
  BackupError,
  EncryptedBackupService,
  EncryptedVaultService,
} from '../../../packages/storage/index.ts';
import { VaultStorageError } from '../../../packages/storage/src/idb-vault-store.ts';
import {
  REVIEW_FAVORITES_RECORD_ID,
  createSavedReviewFavorites,
} from '../../../packages/personalization/index.ts';

import {
  attachInviteSignature,
  createQrEnvelope,
  decodeQrText,
  encodeQrText,
  inviteSigningDigest,
  isSecretLike,
} from '../../../packages/qr/index.ts';
import { readPublicEnvelope } from '../../../scripts/lib/qr-browser-fixture.mjs';
import {
  AttemptLedger,
  MAX_UPDATE_ATTEMPTS,
} from '../../../scripts/fixtures/update-attempts.ts';

const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const ENC = new TextEncoder();
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randBytes(rng, len) {
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = Math.floor(rng() * 256);
  return out;
}

function randHex(rng, bytes) {
  return toHex(randBytes(rng, bytes));
}

function sha256BytesAsync(bytes) {
  return createHash('sha256').update(bytes).digest();
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function evmAddressFromPrivKey(privKeyBytes) {
  const pubUncompressed = secp256k1.getPublicKey(privKeyBytes, false);
  return `0x${toHex(keccak256(pubUncompressed.subarray(1)).subarray(12))}`;
}

function signEoaLowS(digestHex, privKeyBytes) {
  const digest = hexToBytes(digestHex);
  const sig = secp256k1.sign(digest, privKeyBytes, { prehash: false, lowS: true, format: 'recovered' });
  const rsv = new Uint8Array(65);
  rsv.set(sig.subarray(1, 65), 0);
  rsv[64] = 27 + sig[0];
  return rsv;
}

function malleateHighS(rsv) {
  const s = rsv.subarray(32, 64).reduce((acc, b) => (acc << 8n) | BigInt(b), 0n);
  const highS = SECP256K1_N - s;
  const out = new Uint8Array(rsv);
  let rest = highS;
  for (let i = 63; i >= 32; i--) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  out[64] = rsv[64] === 27 ? 28 : 27;
  return out;
}

class MemoryVaultStore {
  rows = new Map();
  writes = 0;
  listeners = new Set();
  async get(profileId) {
    return structuredClone(this.rows.get(profileId));
  }
  async add(envelope, options) {
    options?.assertCurrent?.();
    if (options?.signal?.aborted) throw new VaultStorageError('CANCELLED');
    if (this.rows.has(envelope.profileId)) throw new VaultStorageError('ALREADY_EXISTS');
    this.rows.set(envelope.profileId, structuredClone(envelope));
    this.writes++;
  }
  async compareAndSwap(expected, next, options) {
    options?.assertCurrent?.();
    if (options?.signal?.aborted) throw new VaultStorageError('CANCELLED');
    if (JSON.stringify(this.rows.get(expected.profileId)) !== JSON.stringify(expected)) {
      throw new VaultStorageError('CONFLICT');
    }
    this.rows.set(next.profileId, structuredClone(next));
    this.writes++;
  }
  async listProfileIds() {
    return Object.freeze({ profileIds: Object.freeze([...this.rows.keys()]), truncated: false });
  }
  subscribeInvalidation(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

// ============================================================================
// TEST 1: Cross-Layer G16 EVM Terms + Private Agreement + EIP-712 Differential Oracle
// ============================================================================
test('PBT: cross-layer G16 EVM differential oracle (independent vectors <-> domain <-> schemas <-> wallet)', async () => {
  const seed = 0x11110001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=cross-layer-g16-evm`;

  // 1. Cross-check independent offline js-sha3 + elliptic oracle vectors against packages/wallet/src/evm-terms.ts!
  const fixturePath = resolve(ROOT, 'packages/wallet/test/fixtures/g16-evm-independent.json');
  const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
  assert.equal(fixture.version, 1, `${tag}: independent G16 EVM vector fixture version === 1`);
  assert.ok(fixture.vectors.length >= 6, `${tag}: independent G16 EVM vector fixture has >= 6 vectors`);

  const computedTypeHash = toHex(keccak256(ENC.encode(TRADE_TERMS_TYPE)));
  for (const vec of fixture.vectors) {
    assert.equal(computedTypeHash, vec.typeHash, `${tag} vec=${vec.id}: TRADE_TERMS_TYPE hash matches independent oracle`);
    assert.equal(toHex(domainSeparator(vec.domain)), vec.domainSeparator, `${tag} vec=${vec.id}: domainSeparator matches independent oracle`);
    assert.equal(toHex(tradeTermsStructHash(vec.terms)), vec.structHash, `${tag} vec=${vec.id}: structHash matches independent oracle`);
    assert.equal(evmTermsHash(vec.domain, vec.terms), vec.termsHash, `${tag} vec=${vec.id}: evmTermsHash matches independent oracle`);
    if (Array.isArray(vec.acceptances)) {
      for (const acc of vec.acceptances) {
        const sigBytes = hexToBytes(acc.signature);
        assert.equal(verifyEoaSignature(vec.termsHash, sigBytes, acc.account), true, `${tag} vec=${vec.id} role=${acc.role}: independent elliptic signature verifies`);
        assert.equal(verifyEoaAcceptance(vec.domain, vec.terms, acc.role, sigBytes), true, `${tag} vec=${vec.id} role=${acc.role}: verifyEoaAcceptance verifies`);
        const otherRole = acc.role === 'seller' ? 'buyer' : 'seller';
        assert.equal(verifyEoaAcceptance(vec.domain, vec.terms, otherRole, sigBytes), false, `${tag} vec=${vec.id} role=${acc.role}: cross-role replay refused`);
        assert.throws(() => verifyEoaSignature(vec.termsHash, malleateHighS(sigBytes), acc.account), `${tag} vec=${vec.id} role=${acc.role}: EIP-2 high-s twin refused`);
      }
    }
  }

  // 2. 24 seeded randomized end-to-end native & ERC-20 agreements across domain -> schemas -> wallet!
  for (let i = 0; i < 24; i++) {
    const sellerPriv = randBytes(rng, 32);
    const buyerPriv = randBytes(rng, 32);
    sellerPriv[0] = (sellerPriv[0] & 0x7f) | 0x01;
    buyerPriv[0] = (buyerPriv[0] & 0x7f) | 0x02;
    const seller = evmAddressFromPrivKey(sellerPriv);
    const buyer = evmAddressFromPrivKey(buyerPriv);
    assert.notEqual(seller, buyer, `${tag} iter=${i}: distinct seller and buyer EOAs`);

    const isErc20 = i % 2 === 1;
    const orderId = randHex(rng, 32);
    const revision = String(1 + (i % 5));
    const capabilities = i % 3 === 0 ? [] : [{ id: `cap-${i}`, version: '1', policyHash: randHex(rng, 32) }];
    const privateAgreement = {
      v: 1,
      orderId,
      revision,
      fiatCurrency: isErc20 ? 'EUR' : 'USD',
      fiatMinorUnits: String(10_000 + i * 137),
      fiatScale: 2,
      paymentInstructions: `SYNTHETIC-FIAT-REF-${i}-${randHex(rng, 4)}`,
      capabilities,
      agreementSalt: randHex(rng, 32),
    };
    const privateAgreementHash = await domainSha256Hex(encodePrivateAgreement(privateAgreement));
    const capabilitiesHash = await domainSha256Hex(encodeCapabilities(capabilities));

    const domain = {
      chainId: String(isErc20 ? 11155111 : 31337),
      verifyingContract: `0x${randHex(rng, 19)}01`,
    };
    const terms = {
      orderId,
      revision,
      networkId: isErc20 ? 'sepolia' : 'local-evm',
      deploymentId: `escrow-v${1 + (i % 3)}`,
      seller,
      buyer,
      assetKind: isErc20 ? 'erc20' : 'native',
      asset: isErc20 ? `0x${randHex(rng, 19)}02` : `0x${'0'.repeat(40)}`,
      amountBaseUnits: String(1_000_000n + BigInt(i) * 987_654n),
      privateAgreementHash,
      capabilitiesHash,
      sellerNonce: randHex(rng, 32),
      acceptBeforeSeconds: String(1_750_000_000 + i * 60),
      escrowExpirySeconds: String(1_750_007_200 + i * 60),
    };
    const termsHash = evmTermsHash(domain, terms);
    const sellerSig = signEoaLowS(termsHash, sellerPriv);
    const buyerSig = signEoaLowS(termsHash, buyerPriv);

    const bundle = {
      privateAgreement,
      domain,
      terms,
      acceptances: [
        { termsHash, role: 'seller', walletAccount: seller, signature: sellerSig },
        { termsHash, role: 'buyer', walletAccount: buyer, signature: buyerSig },
      ],
    };

    // Layer 2 (packages/schemas): parseEvmAgreementInput produces isolated deep-frozen snapshot!
    const parsed = parseEvmAgreementInput(bundle);
    assert.equal(Object.isFrozen(parsed), true, `${tag} iter=${i}: parsed agreement snapshot is frozen`);
    assert.equal(parsed.acceptances[0].signature.buffer !== sellerSig.buffer, true, `${tag} iter=${i}: schema snapshot isolates signature buffer`);

    // Layer 3 (packages/wallet): verifyEvmAgreementBundle accepts genuine bundle!
    const verified = await verifyEvmAgreementBundle(parsed, { isCurrent: () => true });
    assert.equal(verified.ok, true, `${tag} iter=${i}: verifyEvmAgreementBundle succeeds`);
    assert.deepEqual(
      verified.value,
      { testOnly: true, economicPreparationAllowed: false, termsHash, accounts: { seller, buyer } },
      `${tag} iter=${i}: verified bundle returns exact non-authoritative metadata & termsHash`,
    );

    if (i < 4) {
      // Cross-domain replay MUST fail INTEGRITY_FAILURE!
      const badDomain = await verifyEvmAgreementBundle(
        { ...bundle, domain: { ...domain, chainId: String(BigInt(domain.chainId) + 1n) } },
        { isCurrent: () => true },
      );
      assert.equal(badDomain.ok === false && badDomain.error.code === 'INTEGRITY_FAILURE', true, `${tag} iter=${i}: cross-chainId replay fails INTEGRITY_FAILURE`);

      // Private agreement tamper without updating terms.privateAgreementHash MUST fail INTEGRITY_FAILURE!
      const badPrivate = await verifyEvmAgreementBundle(
        { ...bundle, privateAgreement: { ...privateAgreement, paymentInstructions: privateAgreement.paymentInstructions + '!' } },
        { isCurrent: () => true },
      );
      assert.equal(badPrivate.ok === false && badPrivate.error.code === 'INTEGRITY_FAILURE', true, `${tag} iter=${i}: tampered paymentInstructions fails INTEGRITY_FAILURE`);

      // Role-swap signature replay MUST fail UNAUTHORIZED!
      const swappedSigs = await verifyEvmAgreementBundle(
        {
          ...bundle,
          acceptances: [
            { termsHash, role: 'seller', walletAccount: seller, signature: buyerSig },
            { termsHash, role: 'buyer', walletAccount: buyer, signature: sellerSig },
          ],
        },
        { isCurrent: () => true },
      );
      assert.equal(swappedSigs.ok === false && swappedSigs.error.code === 'UNAUTHORIZED', true, `${tag} iter=${i}: swapped seller/buyer signatures fail UNAUTHORIZED`);

      // High-s malleated twin MUST fail INVALID_INPUT!
      const malleated = await verifyEvmAgreementBundle(
        {
          ...bundle,
          acceptances: [
            { termsHash, role: 'seller', walletAccount: seller, signature: malleateHighS(sellerSig) },
            { termsHash, role: 'buyer', walletAccount: buyer, signature: buyerSig },
          ],
        },
        { isCurrent: () => true },
      );
      assert.equal(malleated.ok === false && malleated.error.code === 'INVALID_INPUT', true, `${tag} iter=${i}: high-s malleated signature refused`);

      // Stale session (isCurrent=false) & aborted AbortSignal MUST fail CANCELLED!
      const stale = await verifyEvmAgreementBundle(parsed, { isCurrent: () => false });
      assert.equal(stale.ok === false && stale.error.code === 'CANCELLED', true, `${tag} iter=${i}: stale session returns CANCELLED`);
      const ac = new AbortController();
      ac.abort();
      const aborted = await verifyEvmAgreementBundle(parsed, { isCurrent: () => true, signal: ac.signal });
      assert.equal(aborted.ok === false && aborted.error.code === 'CANCELLED', true, `${tag} iter=${i}: aborted signal returns CANCELLED`);
    }
  }
});

// ============================================================================
// TEST 2: Cross-Layer G16 Solana Terms + PDA + Instructions + Plan/Message Differential Oracle
// ============================================================================
test('PBT: cross-layer G16 Solana differential oracle (domain <-> chain-solana <-> localnet driver <-> derive)', async () => {
  const seed = 0x11120001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=cross-layer-g16-solana`;

  const compiledGenesisBase58 = base58Encode(ENC.encode(GENESIS_HASH_ASCII));
  const emptyCapsHex = await domainSha256Hex(encodeCapabilities([]));
  const emptyCapsBytes = hexToBytes(emptyCapsHex);
  const registry = makeRegistry({ genesis: compiledGenesisBase58, program: PROGRAM_ID, mint: OPEN_MINT });

  for (let i = 0; i < 24; i++) {
    const isSpl = i % 2 === 1;
    const sellerKp = keypairFromSeed(randBytes(rng, 32));
    const buyerKp = keypairFromSeed(randBytes(rng, 32));
    const order32 = randBytes(rng, 32);
    const privHash32 = randBytes(rng, 32);
    const nonce32 = randBytes(rng, 32);
    const revision = BigInt(1 + (i % 7));
    const amount = 500_000n + BigInt(i) * 12_345n;
    const acceptBefore = 1_750_000_900n + BigInt(i * 30);
    const expiry = 1_750_010_000n + BigInt(i * 30);

    const fundArgs = {
      orderId: order32,
      buyer: buyerKp.address,
      privateAgreementHash: privHash32,
      capabilitiesHash: emptyCapsBytes,
      sellerNonce: nonce32,
      revision,
      amount,
      acceptBefore,
      expiry,
    };

    const solTerms = {
      genesisHash: compiledGenesisBase58,
      programId: PROGRAM_ID,
      orderId: toHex(order32),
      seller: sellerKp.address,
      buyer: buyerKp.address,
      assetKind: isSpl ? 'spl' : 'native',
      mint: isSpl ? OPEN_MINT : null,
      tokenProgram: isSpl ? SPL_PROGRAM_ID : null,
      privateAgreementHash: toHex(privHash32),
      capabilitiesHash: emptyCapsHex,
      sellerNonce: toHex(nonce32),
      revision: revision.toString(),
      amountBaseUnits: amount.toString(),
      acceptBeforeSeconds: acceptBefore.toString(),
      escrowExpirySeconds: expiry.toString(),
    };

    // 1. Differential termsHash: packages/domain vs contracts/solana/localnet/driver.mjs!
    const domainHash = await domainSha256Hex(encodeSolanaTerms(solTerms));
    const drvHash = driverTermsHash({
      seller: sellerKp.address,
      mint: isSpl ? OPEN_MINT : null,
      tokenProgram: isSpl ? SPL_PROGRAM_ID : null,
      assetKind: isSpl ? 2 : 0,
      args: fundArgs,
    });
    assert.equal(drvHash, domainHash, `${tag} iter=${i} spl=${isSpl}: driver termsHash matches domain encodeSolanaTerms bit-for-bit`);

    // 2. Differential PDAs & ATAs: packages/chain-solana/src/address.ts vs driver.mjs vs derive.mjs!
    const chainEsc = chainEscrowAddress(PROGRAM_ID, sellerKp.address, toHex(nonce32));
    const drvEsc = escrowAddress(sellerKp.address, nonce32);
    const rawEsc = findProgramAddress([ENC.encode('p2p-offramp-escrow-v1'), sellerKp.publicKey, nonce32], decodeKey(PROGRAM_ID));
    assert.deepEqual(drvEsc, { address: chainEsc.address, bump: chainEsc.bump }, `${tag} iter=${i}: chain-solana & driver escrow PDA match`);
    assert.deepEqual(drvEsc, { address: base58Encode(rawEsc.address), bump: rawEsc.bump }, `${tag} iter=${i}: driver & derive escrow PDA match`);

    const chainVlt = chainVaultAddress(PROGRAM_ID, chainEsc.address);
    const drvVlt = vaultAddress(drvEsc.address);
    assert.deepEqual(drvVlt, { address: chainVlt.address, bump: chainVlt.bump }, `${tag} iter=${i}: chain-solana & driver vault PDA match`);

    const chainBuyerAta = associatedTokenAddress(buyerKp.address, OPEN_MINT);
    const drvBuyerAta = ataAddress(buyerKp.address, OPEN_MINT);
    const rawBuyerAta = base58Encode(findAta(buyerKp.publicKey, decodeKey(OPEN_MINT)).address);
    assert.equal(chainBuyerAta.address, drvBuyerAta, `${tag} iter=${i}: chain-solana & driver ATA match`);
    assert.equal(drvBuyerAta, rawBuyerAta, `${tag} iter=${i}: driver & derive ATA match`);

    // 3. Differential Instructions (programId, exact accounts/keys, exact discriminator + 192B Borsh data)!
    const binding = bindingOf(solTerms);
    assert.equal(binding.tradeId, domainHash, `${tag} iter=${i}: bindingOf tradeId matches domain encodeSolanaTerms`);
    const bound = bindTrade(registry, binding, solTerms);
    assert.equal(bound.escrow.address, drvEsc.address, `${tag} iter=${i}: bindTrade derives identical escrow PDA`);

    const assertSameIx = (label, chainRes, drvIx) => {
      assert.equal(chainRes.ok, true, `${tag} iter=${i} ix=${label}: chain-solana builder succeeds`);
      const cIx = chainRes.value;
      assert.equal(cIx.programId, drvIx.programId, `${tag} iter=${i} ix=${label}: identical programId`);
      assert.deepEqual(cIx.accounts, drvIx.keys, `${tag} iter=${i} ix=${label}: identical ordered account metas`);
      assert.equal(equalBytes(cIx.data, drvIx.data), true, `${tag} iter=${i} ix=${label}: identical discriminator + args bytes`);
    };

    const sellerAta = ataAddress(sellerKp.address, OPEN_MINT);
    if (isSpl) {
      assertSameIx('fund_spl', buildFundSpl(bound, sellerAta), fundSplIx({
        seller: sellerKp.address, escrow: drvEsc.address, mint: OPEN_MINT, sellerToken: sellerAta, vault: drvVlt.address, args: fundArgs,
      }));
      assertSameIx('payout_spl_released', buildPayout(bound, 'released'), payoutSplIx({
        escrow: drvEsc.address, vault: drvVlt.address, mint: OPEN_MINT, destination: drvBuyerAta,
      }));
      assertSameIx('payout_spl_refunded', buildPayout(bound, 'refunded'), payoutSplIx({
        escrow: drvEsc.address, vault: drvVlt.address, mint: OPEN_MINT, destination: sellerAta,
      }));
    } else {
      assertSameIx('fund_native', buildFundNative(bound), fundNativeIx({ seller: sellerKp.address, escrow: drvEsc.address, args: fundArgs }));
      assertSameIx('payout_native_released', buildPayout(bound, 'released'), payoutNativeIx(drvEsc.address, buyerKp.address));
      assertSameIx('payout_native_refunded', buildPayout(bound, 'refunded'), payoutNativeIx(drvEsc.address, sellerKp.address));
    }
    assertSameIx('release', buildRelease(bound), releaseIx(sellerKp.address, drvEsc.address));
    assertSameIx('refund', buildRefund(bound), refundIx(drvEsc.address));

    // 4. Differential Legacy Message compilation + verifyPlanMessage tamper resistance!
    if (i < 6) {
      const blockhash = base58Encode(randBytes(rng, 32));
      const fundChainIx = isSpl ? buildFundSpl(bound, sellerAta).value : buildFundNative(bound).value;
      const chainMsg = chainCompileLegacyMessage(sellerKp.address, [fundChainIx], blockhash);
      const drvCompiled = driverCompileLegacyMessage(
        sellerKp.address,
        [{ programId: fundChainIx.programId, keys: fundChainIx.accounts.map(a => driverMeta(a.pubkey, a.isSigner, a.isWritable)), data: fundChainIx.data }],
        blockhash,
      );
      const parsedChain = parseLegacyMessage(chainMsg);
      const parsedDrv = parseLegacyMessage(drvCompiled.message);
      assert.deepEqual(parsedChain.header, parsedDrv.header, `${tag} iter=${i}: chain & driver legacy headers match`);
      assert.equal(parsedChain.recentBlockhash, parsedDrv.recentBlockhash, `${tag} iter=${i}: blockhashes match`);
      assert.equal(equalBytes(parsedChain.instructions[0].data, parsedDrv.instructions[0].data), true, `${tag} iter=${i}: compiled instruction data matches`);

      // verifyPlanMessage accepts exact canonical fund message!
      const verifiedShape = verifyPlanMessage(bound, 'fund', 'absent', sellerKp.address, chainMsg);
      assert.equal(verifiedShape.action, 'fund', `${tag} iter=${i}: verifyPlanMessage accepts canonical fund message`);

      // Smuggling an extra System Program transfer alongside fund MUST be refused by verifyPlanMessage!
      const smuggled = chainCompileLegacyMessage(
        sellerKp.address,
        [
          fundChainIx,
          {
            programId: SYSTEM_PROGRAM_ID,
            accounts: [
              { pubkey: sellerKp.address, isSigner: true, isWritable: true },
              { pubkey: buyerKp.address, isSigner: false, isWritable: true },
            ],
            data: transferIx(sellerKp.address, buyerKp.address, 1n).data,
          },
        ],
        blockhash,
      );
      assert.throws(() => verifyPlanMessage(bound, 'fund', 'absent', sellerKp.address, smuggled), `${tag} iter=${i}: smuggled extra System Program instruction refused by verifyPlanMessage`);

      // Wrong role/feePayer (buyer signing seller's release) MUST be refused!
      const relIx = buildRelease(bound).value;
      const relMsg = chainCompileLegacyMessage(sellerKp.address, [relIx], blockhash);
      assert.equal(verifyPlanMessage(bound, 'release', 'funded', sellerKp.address, relMsg).action, 'release', `${tag} iter=${i}: seller release accepted`);
      assert.throws(() => verifyPlanMessage(bound, 'release', 'funded', buyerKp.address, relMsg), `${tag} iter=${i}: wrong feePayer refused on release`);
    }
  }
});

// ============================================================================
// TEST 3: Cross-Layer Nostr NIP-17/NIP-59 + TradeChat + Exchange Private Negotiation Composition
// ============================================================================
test('PBT: cross-layer Nostr NIP-17/NIP-59 gift wrap, TradeChat binding isolation & Exchange envelope composition', async () => {
  const seed = 0x11130001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=cross-layer-nostr-exchange`;

  const provider = createLocalNobleNostrProvider();
  const sellerIdent = await provider.generate();
  const buyerIdent = await provider.generate();
  const eavesdropperIdent = await provider.generate();

  const tradeIdA = randHex(rng, 32);
  const tradeIdB = randHex(rng, 32);
  const bindingA = parseTradeBinding({ chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-v1', tradeId: tradeIdA });
  const bindingB = parseTradeBinding({ chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-v1', tradeId: tradeIdB });

  // 1. Conversation ID symmetry & domain separation!
  const convAB = tradeConversationId(bindingA, [sellerIdent.publicKey, buyerIdent.publicKey]);
  const convBA = tradeConversationId(bindingA, [buyerIdent.publicKey, sellerIdent.publicKey]);
  const convOtherTrade = tradeConversationId(bindingB, [sellerIdent.publicKey, buyerIdent.publicKey]);
  assert.equal(convAB, convBA, `${tag}: tradeConversationId is symmetric in participant order`);
  assert.notEqual(convAB, convOtherTrade, `${tag}: tradeConversationId is domain-separated per tradeId`);

  let nowSec = 1_750_000_000;
  const clock = () => nowSec++;

  const sellerChatRes = createTradeChat({
    binding: bindingA,
    participants: [sellerIdent.publicKey, buyerIdent.publicKey],
    selfPublicKey: sellerIdent.publicKey,
    provider,
    now: clock,
  });
  const buyerChatRes = createTradeChat({
    binding: bindingA,
    participants: [buyerIdent.publicKey, sellerIdent.publicKey],
    selfPublicKey: buyerIdent.publicKey,
    provider,
    now: clock,
  });
  const buyerChatOtherTradeRes = createTradeChat({
    binding: bindingB,
    participants: [buyerIdent.publicKey, sellerIdent.publicKey],
    selfPublicKey: buyerIdent.publicKey,
    provider,
    now: clock,
  });
  assert.equal(sellerChatRes.ok && buyerChatRes.ok && buyerChatOtherTradeRes.ok, true, `${tag}: createTradeChat succeeds for all valid sessions`);
  const sellerChat = sellerChatRes.value;
  const buyerChat = buyerChatRes.value;
  const buyerChatOther = buyerChatOtherTradeRes.value;
  assert.equal(sellerChat.conversationId, buyerChat.conversationId, `${tag}: seller and buyer derive identical conversationId`);

  // 2. Composed Exchange Envelope v1 encrypted inside NIP-17/NIP-59 gift wrap!
  const orderId = randHex(rng, 32);
  const adAddr = adAddress(sellerIdent.publicKey, orderId);
  const buyerEvmAddr = `0x${randHex(rng, 19)}07`;
  const secretToken = `SECRET-FIAT-IBAN-${randHex(rng, 8)}`;
  const takeEnv = {
    v: 1,
    type: 'take-request',
    ad: adAddr,
    orderId,
    sender: buyerIdent.publicKey,
    recipient: sellerIdent.publicKey,
    nonce: randHex(rng, 32),
    expiresAtSeconds: String(nowSec + 600),
    termsHash: null,
    body: { buyerAddress: buyerEvmAddr, buyerMessagingKey: buyerIdent.publicKey },
  };
  const encodedTake = encodeEnvelope(takeEnv);
  assert.deepEqual(parseEnvelope(encodedTake), takeEnv, `${tag}: exchange encodeEnvelope/parseEnvelope round-trips take-request cleanly`);

  const offerEnv = {
    v: 1,
    type: 'terms-offer',
    ad: adAddr,
    orderId,
    sender: sellerIdent.publicKey,
    recipient: buyerIdent.publicKey,
    nonce: takeEnv.nonce,
    expiresAtSeconds: String(nowSec + 600),
    termsHash: tradeIdA,
    body: { terms: JSON.stringify({ note: secretToken, tradeId: tradeIdA }) },
  };
  const encodedOffer = encodeEnvelope(offerEnv);
  assert.deepEqual(parseEnvelope(encodedOffer), offerEnv, `${tag}: exchange encodeEnvelope/parseEnvelope round-trips terms-offer cleanly`);

  // Buyer sends take envelope and Seller replies with secret-bearing terms-offer over NIP-17 trade chat!
  const sentRes = await buyerChat.send(encodedTake, buyerIdent.secretKey);
  assert.equal(sentRes.ok, true, `${tag}: buyer NIP-17 send succeeds`);
  const { recipientWrap, selfWrap, rumor } = sentRes.value;

  const sentOfferRes = await sellerChat.send(encodedOffer, sellerIdent.secretKey);
  assert.equal(sentOfferRes.ok, true, `${tag}: seller NIP-17 terms-offer send succeeds`);

  // Verify BIP-340 signature & ZERO plaintext / metadata leakage in outer gift wrap!
  assert.equal(recipientWrap.kind, KIND_GIFT_WRAP, `${tag}: outer wrap uses NIP-59 kind 1059`);
  assert.equal(verifyEventSync(recipientWrap).id, recipientWrap.id, `${tag}: outer recipientWrap passes BIP-340 signature verification`);
  assert.equal(verifyEventSync(selfWrap).id, selfWrap.id, `${tag}: outer selfWrap passes BIP-340 signature verification`);
  assert.equal(verifyEventSync(sentOfferRes.value.recipientWrap).id, sentOfferRes.value.recipientWrap.id, `${tag}: outer offer wrap passes BIP-340 signature verification`);
  assert.notEqual(recipientWrap.pubkey, buyerIdent.publicKey, `${tag}: recipientWrap uses ephemeral pubkey (hides sender)`);
  assert.notEqual(recipientWrap.pubkey, sellerIdent.publicKey, `${tag}: recipientWrap ephemeral pubkey differs from recipient`);
  const buyerWrapJson = JSON.stringify(recipientWrap);
  const sellerWrapJson = JSON.stringify(sentOfferRes.value.recipientWrap);
  for (const [label, json] of [['buyer-wrap', buyerWrapJson], ['seller-wrap', sellerWrapJson]]) {
    assert.equal(json.includes(secretToken), false, `${tag} ${label}: outer gift wrap leaks zero plaintext secret`);
    assert.equal(json.includes(buyerEvmAddr), false, `${tag} ${label}: outer gift wrap leaks zero buyer EVM address`);
    assert.equal(json.includes(tradeIdA), false, `${tag} ${label}: outer gift wrap leaks zero tradeId`);
    assert.equal(json.includes(convAB), false, `${tag} ${label}: outer gift wrap leaks zero conversationId`);
  }
  assert.equal(buyerWrapJson.includes(buyerIdent.publicKey), false, `${tag}: buyer->seller wrap hides sender pubkey`);
  assert.equal(sellerWrapJson.includes(sellerIdent.publicKey), false, `${tag}: seller->buyer wrap hides sender pubkey`);

  // Seller receives, authenticates author, parses inner Exchange envelope, and advances exchange state machine!
  const recvRes = await sellerChat.receive(recipientWrap, sellerIdent.secretKey);
  assert.equal(recvRes.ok, true, `${tag}: seller decrypts & authenticates buyer NIP-17 wrap`);
  assert.equal(recvRes.value.duplicate, false, `${tag}: first delivery is not a duplicate`);
  assert.equal(recvRes.value.message.author, buyerIdent.publicKey, `${tag}: authenticated author === buyer`);
  assert.equal(recvRes.value.message.direction, 'inbound', `${tag}: direction === inbound`);
  assert.equal(recvRes.value.message.rumorId, rumor.id, `${tag}: rumorId preserved`);
  assert.deepEqual(parseEnvelope(recvRes.value.message.content), takeEnv, `${tag}: decrypted inner exchange envelope matches bit-for-bit`);

  // Exchange state machine enforces D1/D9 transitions (null -> taken -> offered -> accepted; never skips or un-terminates)!
  assert.equal(exchangeTransition(null, 'take-request', 'buyer'), 'taken', `${tag}: null -> taken via buyer take-request`);
  assert.equal(exchangeTransition('taken', 'terms-offer', 'seller'), 'offered', `${tag}: taken -> offered via seller terms-offer`);
  assert.equal(exchangeTransition('offered', 'terms-accept', 'buyer'), 'accepted', `${tag}: offered -> accepted via buyer terms-accept`);
  assert.equal(exchangeTransition('taken', 'terms-accept', 'buyer'), null, `${tag}: cannot skip terms-offer directly to terms-accept`);
  assert.equal(exchangeTransition('accepted', 'cancel', 'buyer'), null, `${tag}: terminal accepted state rejects cancel`);

  // Replay deduplication on same wrap!
  const dupRes = await sellerChat.receive(recipientWrap, sellerIdent.secretKey);
  assert.equal(dupRes.ok === true && dupRes.value.duplicate === true, true, `${tag}: duplicate wrap flagged duplicate=true`);

  // Self-copy decryption yields outbound direction!
  const selfRecv = await buyerChat.receive(selfWrap, buyerIdent.secretKey);
  assert.equal(selfRecv.ok === true && selfRecv.value.message.direction === 'outbound', true, `${tag}: self-copy wrap decrypts as outbound`);

  // Security refusals: wrong key, cross-trade replay, tampered signature, closed chat!
  const wrongKeyRecv = await sellerChat.receive(recipientWrap, eavesdropperIdent.secretKey);
  assert.equal(wrongKeyRecv.ok, false, `${tag}: eavesdropper key cannot unwrap gift wrap`);

  const crossTradeRecv = await buyerChatOther.receive(selfWrap, buyerIdent.secretKey);
  assert.equal(crossTradeRecv.ok, false, `${tag}: cross-trade wrap rejected by trade/conversation binding check`);

  const tamperedWrap = { ...recipientWrap, sig: (recipientWrap.sig[0] === 'a' ? 'b' : 'a') + recipientWrap.sig.slice(1) };
  const tamperedRecv = await sellerChat.receive(tamperedWrap, sellerIdent.secretKey);
  assert.equal(tamperedRecv.ok, false, `${tag}: tampered BIP-340 signature rejected`);

  sellerChat.close();
  const afterClose = await sellerChat.send('blocked', sellerIdent.secretKey);
  assert.equal(afterClose.ok === false && afterClose.error.code === 'LOCKED', true, `${tag}: closed trade chat refuses send with LOCKED`);
});

// ============================================================================
// TEST 4: Cross-Layer Encrypted Vault + Backup/Restore + SolanaVaultJournal (v1->v2) + Personalization
// ============================================================================
test('PBT: cross-layer EncryptedVault + Backup/Restore + SolanaVaultJournal v1->v2 + SavedReviewFavorites isolation', async () => {
  const seed = 0x11140001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=cross-layer-vault-journal-backup`;

  const store = new MemoryVaultStore();
  const vault = new EncryptedVaultService(store, webcrypto, { lifecycle: false });
  const backup = new EncryptedBackupService(store, webcrypto, { ownsStore: false });
  const passA = 'synthetic-vault-passphrase-alpha-1';
  const passB = 'synthetic-vault-passphrase-beta-2';

  try {
    // 1. Create Profile A, open SolanaVaultJournal & SavedReviewFavorites!
    const createRes = await vault.create(passA);
    assert.equal(createRes.ok, true, `${tag}: vault.create(passA) succeeds`);
    const sessA = createRes.value;

    const terms = makeTerms('native', { seller: SOL_SELLER.address, buyer: SOL_BUYER.address });
    const binding = bindingOf(terms);
    const registry = makeRegistry();
    const bound = bindTrade(registry, binding, terms);
    const blockhash = base58Encode(randBytes(rng, 32));
    const fundIx = buildFundNative(bound).value;
    const msgBytes = chainCompileLegacyMessage(SOL_SELLER.address, [fundIx], blockhash);
    const msgB64 = Buffer.from(msgBytes).toString('base64');
    const sigBytes = ed25519.sign(msgBytes, SOL_SELLER.seed);
    const sigB58 = base58Encode(sigBytes);

    const intentId1 = encodeBase64url(randBytes(rng, 32));
    const preparedIntent = {
      format: 'p2p-offramp/solana-intent/v1',
      intentId: intentId1,
      binding,
      genesisHash: COMPILED_GENESIS,
      programId: SUPPORT_PROGRAM,
      programDataSha256: SUPPORT_PIN,
      escrow: bound.escrow.address,
      action: 'fund',
      role: 'seller',
      feePayer: SOL_SELLER.address,
      expectedEscrowState: 'absent',
      message: msgB64,
      blockhash,
      blockhashSlot: '100',
      lastValidBlockHeight: '250',
      signature: null,
      state: 'prepared',
      sendMarkedAt: null,
      outcome: null,
      replacementOf: null,
      originProfileId: sessA.profileId,
      createdAt: 1000,
      updatedAt: 1000,
    };

    const savedReviewId = randHex(rng, 16);
    const missingReviewId = randHex(rng, 16);
    const journalA = new SolanaVaultJournal(vault, sessA);
    try {
      // Write v1 prepared -> signed -> sendMarked, then migrate cleanly to v2!
      const w1 = await journalA.write(binding, 0, preparedIntent);
      assert.equal(w1.ok && w1.value === 1, true, `${tag}: v1 journal writes prepared intent at rev 1`);

      const signedIntent = { ...preparedIntent, state: 'signed', signature: sigB58, updatedAt: 1001 };
      const w2 = await journalA.write(binding, 1, signedIntent);
      assert.equal(w2.ok && w2.value === 2, true, `${tag}: v1 journal advances prepared -> signed at rev 2`);

      const markedIntent = { ...signedIntent, state: 'sendMarked', sendMarkedAt: 1002, updatedAt: 1002 };
      const w3 = await journalA.write(binding, 2, markedIntent);
      assert.equal(w3.ok && w3.value === 3, true, `${tag}: v1 journal advances signed -> sendMarked at rev 3`);

      // Verify raw encrypted record in vault uses exact v1 format & permanent locator ID!
      const jRecId = solanaJournalRecordId(binding);
      const rawV1 = await vault.read(sessA.sessionId, jRecId);
      assert.equal(rawV1.ok && rawV1.value.schemaVersion === 1, true, `${tag}: vault holds v1 journal record under permanent id`);
      assert.equal(
        JSON.parse(Buffer.from(rawV1.value.payload, 'base64url').toString('utf8')).format,
        SOLANA_VAULT_JOURNAL_FORMAT,
        `${tag}: v1 vault payload carries permanent v1 format`,
      );

      // Migrate v1 -> v2 on the SAME permanent locator row!
      const mig = await journalA.migrate(binding, 3);
      assert.equal(mig.ok && mig.value.version === 2 && mig.value.entries.length === 1, true, `${tag}: v1 -> v2 migration preserves entry`);
      const rawV2 = await vault.read(sessA.sessionId, jRecId);
      assert.equal(rawV2.ok && rawV2.value.schemaVersion === 2, true, `${tag}: migrated journal overwrites same row with schemaVersion=2`);
      assert.equal(
        JSON.parse(Buffer.from(rawV2.value.payload, 'base64url').toString('utf8')).format,
        SOLANA_VAULT_JOURNAL_FORMAT_V2,
        `${tag}: migrated vault payload carries v2 format`,
      );

      // Also persist a genuine canonical saved review + favorite in Profile A via PersonalizationService!
      const favsARes = createSavedReviewFavorites({ vault, session: sessA });
      assert.equal(favsARes.ok, true, `${tag}: createSavedReviewFavorites succeeds`);
      const favsA = favsARes.value;
      try {
        const curFavs = await favsA.list();
        assert.equal(curFavs.ok, true, `${tag}: favorites.list succeeds before commit`);
        assert.deepEqual(curFavs.value.recordIds, [], `${tag}: fresh profile starts with 0 favorites`);
        const badFav = await favsA.set(missingReviewId, true, curFavs.value.revision);
        assert.equal(badFav.ok === false && badFav.error.code === 'NOT_FOUND', true, `${tag}: cannot favorite non-existent saved review`);

        // Commit genuine saved review record, then favorite it!
        const savedRec = {
          id: savedReviewId,
          kind: 'trade',
          schemaVersion: 1,
          payload: encodeSavedReviewPayload('synthetic-sample', ENC.encode('{"saved":true}')),
        };
        const commitReview = await vault.commit(sessA.sessionId, curFavs.value.revision, [{ op: 'put', record: savedRec }]);
        assert.equal(commitReview.ok, true, `${tag}: commits canonical saved review record`);
        const setFav = await favsA.set(savedReviewId, true, commitReview.value);
        assert.equal(setFav.ok === true && setFav.value.favorite === true && setFav.value.persisted === true, true, `${tag}: favorites.set persists favorite for saved review`);
        const favRec = await vault.read(sessA.sessionId, REVIEW_FAVORITES_RECORD_ID);
        assert.equal(favRec.ok && favRec.value.kind === 'preference', true, `${tag}: favorites stored under REVIEW_FAVORITES_RECORD_ID preference row`);
      } finally {
        favsA.dispose();
      }
    } finally {
      journalA.dispose();
    }

    // 2. Export encrypted backup -> verify tampered checksum & wrong passphrase fail closed -> fresh-key restore into Profile B!
    const exported = await backup.exportWithStatus(sessA.profileId);
    assert.equal(exported.authentication, 'not-checked', `${tag}: backup export reports authentication=not-checked`);
    assert.equal(Buffer.from(exported.bytes).toString('utf8').includes(intentId1), false, `${tag}: exported backup leaks zero plaintext intentId`);

    // Corrupt checksum in exported JSON -> CHECKSUM_MISMATCH!
    const backupObj = JSON.parse(Buffer.from(exported.bytes).toString('utf8'));
    const badChecksumBytes = ENC.encode(JSON.stringify({ ...backupObj, checksum: '0'.repeat(64) }));
    await assert.rejects(
      () => backup.restore(badChecksumBytes, passA, passB),
      err => err instanceof BackupError && err.code === 'CHECKSUM_MISMATCH',
      `${tag}: corrupted backup checksum fails with CHECKSUM_MISMATCH`,
    );

    // Wrong source passphrase -> AUTHENTICATION_FAILED!
    await assert.rejects(
      () => backup.restore(exported.bytes, 'wrong-passphrase-123', passB),
      err => err instanceof BackupError && err.code === 'AUTHENTICATION_FAILED',
      `${tag}: wrong source passphrase fails with AUTHENTICATION_FAILED`,
    );

    // Genuine fresh-key restore creates a DISTINCT newProfileId with all 3 preserved records (journal v2 + saved review + favorites)!
    const receipt = await backup.restore(exported.bytes, passA, passB);
    assert.equal(receipt.sourceProfileId, sessA.profileId, `${tag}: restore receipt names sourceProfileId`);
    assert.notEqual(receipt.newProfileId, sessA.profileId, `${tag}: fresh-key restore mints distinct newProfileId`);
    assert.equal(receipt.revision, 0, `${tag}: fresh-key restore resets revision to 0`);
    assert.equal(receipt.records, 3, `${tag}: fresh-key restore preserves all 3 records (journal, saved review, favorites)`);

    // 3. Unlock Profile B -> verify preserved v2 journal & favorites, cross-profile originProfileId isolation, and lease revocation!
    const unlockB = await vault.unlock(receipt.newProfileId, passB);
    assert.equal(unlockB.ok, true, `${tag}: unlock restored Profile B succeeds`);
    const sessB = unlockB.value;
    const favsBRes = createSavedReviewFavorites({ vault, session: sessB });
    assert.equal(favsBRes.ok, true, `${tag}: createSavedReviewFavorites opens on restored Profile B`);
    const favsB = favsBRes.value;
    try {
      const listB = await favsB.list();
      assert.equal(listB.ok, true, `${tag}: restored Profile B reads favorites`);
      assert.deepEqual(listB.value.recordIds, [savedReviewId], `${tag}: restored Profile B preserves favorite recordIds`);
      const unfavoriteB = await favsB.set(savedReviewId, false, listB.value.revision);
      assert.equal(unfavoriteB.ok && unfavoriteB.value.favorite === false, true, `${tag}: Profile B can independently unfavorite restored review`);
      // Verify Profile A's favorites were NOT mutated by Profile B!
      const favsACheckRes = createSavedReviewFavorites({ vault, session: sessA });
      assert.equal(favsACheckRes.ok, true, `${tag}: Profile A favorites handle still valid`);
      try {
        const listA = await favsACheckRes.value.list();
        assert.deepEqual(listA.value.recordIds, [savedReviewId], `${tag}: Profile B mutation leaves Profile A favorites untouched`);
      } finally {
        favsACheckRes.value.dispose();
      }
    } finally {
      favsB.dispose();
    }

    const journalB = new SolanaVaultJournal(vault, sessB);
    try {
      const snapB = await journalB.read(binding);
      assert.equal(snapB.ok && snapB.value.version === 2 && snapB.value.entries.length === 1, true, `${tag}: Profile B reads preserved v2 reservation entry`);
      const entry = snapB.value.entries[0];
      assert.equal(entry.intent.intentId, intentId1, `${tag}: preserved entry keeps exact intentId`);
      assert.equal(entry.intent.originProfileId, sessA.profileId, `${tag}: fresh-key restore NEVER rewrites originProfileId`);
      assert.equal(entry.intent.state, 'sendMarked', `${tag}: fresh-key restore NEVER clears sendMarked state (D9)`);

      // Profile B MUST NOT be allowed to forge a new reservation claiming Profile A's originProfileId!
      const forgedReserve = await journalB.reserve(
        binding,
        snapB.value.revision,
        { ...preparedIntent, intentId: encodeBase64url(randBytes(rng, 32)), originProfileId: sessA.profileId },
        null,
        null,
      );
      assert.equal(forgedReserve.ok === false && forgedReserve.error.code === 'CONFLICT', true, `${tag}: cross-profile reserve with foreign originProfileId refused with CONFLICT`);

      // Profile B CAN reconcile an imported sendMarked intent to terminal dropped (observation is global), proving non-blocking reconciliation!
      const identity = {
        binding,
        intentId: entry.intent.intentId,
        originProfileId: entry.intent.originProfileId,
        generation: entry.generation,
      };
      const dropped = { ...entry.intent, state: 'dropped', updatedAt: 2000 };
      const reconcileRes = await journalB.update(binding, snapB.value.revision, identity, dropped);
      assert.equal(reconcileRes.ok, true, `${tag}: restored Profile B can reconcile imported sendMarked intent to terminal dropped`);

      // Once locked, journalB lease is immediately revoked!
      vault.lock(sessB.sessionId);
      const afterLock = await journalB.read(binding);
      assert.equal(afterLock.ok === false && afterLock.error.code === 'LOCKED', true, `${tag}: locking vault immediately revokes SolanaVaultJournal lease`);
    } finally {
      journalB.dispose();
    }
  } finally {
    backup.dispose();
    vault.dispose();
  }
});

// ============================================================================
// TEST 5: Cross-Layer QR Envelope Codec Differential Oracle (packages/qr <-> qr-browser-fixture)
// ============================================================================
test('PBT: cross-layer QR envelope differential oracle (packages/qr <-> independent readPublicEnvelope)', async () => {
  const seed = 0x11150001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=cross-layer-qr-differential`;

  const now = 1_750_000_000;
  const chains = ['evm:11155111', `solana:${COMPILED_GENESIS}`];
  const deps = { sha256: sha256BytesAsync, nowSeconds: () => now, randomBytes: n => randBytes(rng, n) };
  const decodeCtx = { sha256: sha256BytesAsync, nowSeconds: () => now, chains };

  const inviteSigner = keypairFromSeed(randBytes(rng, 32));
  const authorPubHex = randHex(rng, 32);
  const inviteOrderId = randHex(rng, 32);
  const inviteTermsHash = randHex(rng, 32);

  // 1. Differential round-trip across ALL 5 QR envelope types (including Solana & Ed25519-signed trade-invite)!
  const cases = [
    ['public-address-evm', { type: 'public-address', chain: 'evm:11155111', payload: { address: `0x${randHex(rng, 19)}01` } }],
    ['public-address-solana', { type: 'public-address', chain: `solana:${COMPILED_GENESIS}`, payload: { address: SOL_SELLER.address } }],
    ['payment-request', { type: 'payment-request', chain: 'evm:11155111', payload: { recipient: `0x${randHex(rng, 19)}02`, asset: 'native', amount: '250000000000000000' } }],
    ['trade-invite-unsigned', { type: 'trade-invite', chain: 'evm:11155111', lifetimeSeconds: 600, payload: { ad: adAddress(authorPubHex, inviteOrderId), termsHash: inviteTermsHash } }],
    ['release-fingerprint', { type: 'release-fingerprint', chain: null, payload: { channel: 'sepolia-testnet', releaseId: 'rel-20261231', sequence: 4, manifestSha256: randHex(rng, 32) } }],
    ['recovery-fingerprint', { type: 'recovery-fingerprint', chain: null, payload: { format: 'p2p-offramp-backup/v1', byteLength: 4096, sha256: randHex(rng, 32) } }],
  ];

  const assertReviewMatchesEnvelope = (review, env, label) => {
    assert.equal(review.authority, 'none', `${tag} type=${label}: QR review grants authority=none`);
    assert.equal(review.type, env.type, `${tag} type=${label}: review.type matches independent oracle`);
    assert.equal(review.v, env.v, `${tag} type=${label}: review.v matches independent oracle`);
    assert.equal(review.requestId, env.requestId, `${tag} type=${label}: review.requestId matches independent oracle`);
    assert.equal(review.createdAt, env.createdAt, `${tag} type=${label}: review.createdAt matches independent oracle`);
    assert.equal(review.expiresAt, env.expiresAt, `${tag} type=${label}: review.expiresAt matches independent oracle`);
    assert.equal(review.chain, env.chain, `${tag} type=${label}: review.chain matches independent oracle`);
    assert.equal(review.originHint, env.originHint, `${tag} type=${label}: review.originHint matches independent oracle`);
    assert.deepEqual(review.payload, env.payload, `${tag} type=${label}: review.payload matches independent oracle`);
    assert.equal(review.payloadSha256, env.payloadSha256, `${tag} type=${label}: review.payloadSha256 matches independent oracle`);
  };

  const encodeDeps = { sha256: sha256BytesAsync, nowSeconds: () => now };
  let signedInviteText = null;
  for (const [label, input] of cases) {
    const created = await createQrEnvelope(input, deps);
    assert.equal(created.ok, true, `${tag} type=${label}: createQrEnvelope succeeds (${JSON.stringify(created)})`);
    const env = created.envelope;

    if (label === 'trade-invite-unsigned') {
      const encoded = await encodeQrText(env, encodeDeps);
      assert.equal(encoded.ok, true, `${tag} type=${label}: encodeQrText succeeds`);
      const independent = readPublicEnvelope(encoded.text);
      assert.deepEqual(independent, env, `${tag} type=${label}: independent readPublicEnvelope matches production envelope bit-for-bit`);
      const decoded = await decodeQrText(encoded.text, decodeCtx);
      assert.equal(decoded.ok, true, `${tag} type=${label}: decodeQrText succeeds`);
      assertReviewMatchesEnvelope(decoded.review, independent, label);
      assert.equal(decoded.review.authenticated, false, `${tag}: unsigned trade-invite is unauthenticated`);

      // Also attach a real Ed25519 invite signature and verify both oracles agree!
      const digestRes = await inviteSigningDigest(env, sha256BytesAsync);
      assert.equal(digestRes.ok, true, `${tag}: inviteSigningDigest succeeds`);
      const sig = ed25519.sign(digestRes.digest, inviteSigner.seed);
      const signedRes = attachInviteSignature(env, {
        profile: 'test-ed25519-v1',
        publicKey: toHex(inviteSigner.publicKey),
        value: toHex(sig),
      });
      assert.equal(signedRes.ok, true, `${tag}: attachInviteSignature succeeds`);
      const signedEnc = await encodeQrText(signedRes.envelope, encodeDeps);
      assert.equal(signedEnc.ok, true, `${tag}: encodeQrText succeeds for signed trade-invite`);
      signedInviteText = signedEnc.text;
      const indepSigned = readPublicEnvelope(signedInviteText);
      assert.deepEqual(indepSigned, signedRes.envelope, `${tag}: independent readPublicEnvelope matches signed trade-invite`);

      const verifier = {
        profile: 'test-ed25519-v1',
        publicKeyBytes: 32,
        signatureBytes: 64,
        async verify({ digest: d, signature: s }) {
          const ok = ed25519.verify(hexToBytes(s.value), d, hexToBytes(s.publicKey));
          return ok ? { ok: true, publicKey: s.publicKey, boundTo: authorPubHex } : { ok: false };
        },
      };
      const verifiedDecode = await decodeQrText(signedInviteText, { ...decodeCtx, inviteVerifier: verifier, requireInviteSignature: true });
      assert.equal(
        verifiedDecode.ok && verifiedDecode.review.signature === 'verified' && verifiedDecode.review.authenticated === true,
        true,
        `${tag}: signed trade-invite authenticates via verifier`,
      );
      assertReviewMatchesEnvelope(verifiedDecode.review, indepSigned, 'trade-invite-signed');
      continue;
    }

    const encoded = await encodeQrText(env, encodeDeps);
    assert.equal(encoded.ok, true, `${tag} type=${label}: encodeQrText succeeds`);
    const independent = readPublicEnvelope(encoded.text);
    assert.deepEqual(independent, env, `${tag} type=${label}: independent readPublicEnvelope matches production envelope bit-for-bit`);
    const decoded = await decodeQrText(encoded.text, decodeCtx);
    assert.equal(decoded.ok, true, `${tag} type=${label}: decodeQrText succeeds`);
    assertReviewMatchesEnvelope(decoded.review, independent, label);
  }

  // 2. Differential refusal agreement across malformed/tampered encodings!
  assert.equal(typeof signedInviteText, 'string', `${tag}: captured signed invite text`);
  const bodyOnly = signedInviteText.slice('P2POFFRAMP:1:'.length);
  for (const [label, badText] of [
    ['wrong-version-prefix', 'P2POFFRAMP:2:' + bodyOnly],
    ['spoofed-13char-prefix', 'WRONGPREFI:1:' + bodyOnly],
    ['over-3085-chars', 'P2POFFRAMP:1:' + '0'.repeat(3073)],
    ['mod3-eq-1', 'P2POFFRAMP:1:' + bodyOnly + '0'],
    ['bad-base45-char', 'P2POFFRAMP:1:a' + bodyOnly.slice(1)],
    ['walletconnect-uri', 'wc:00e46b69-d0cc-4b3e-b6a2-cee442f97188@1?bridge=https://bridge.walletconnect.org&key=deadbeef'],
    ['nostr-nsec-secret', 'nsec1' + 'a'.repeat(58)],
  ]) {
    const prod = await decodeQrText(badText, decodeCtx);
    assert.equal(prod.ok, false, `${tag} diffBad=${label}: production decodeQrText refuses`);
    assert.throws(() => readPublicEnvelope(badText), `${tag} diffBad=${label}: independent readPublicEnvelope also refuses`);
  }
  assert.equal(isSecretLike('nsec1' + 'a'.repeat(58)), true, `${tag}: isSecretLike detects nsec1 private key`);
});

// ============================================================================
// TEST 6: scripts/fixtures/update-attempts.ts (AttemptLedger & MAX_UPDATE_ATTEMPTS)
// ============================================================================
test('PBT: scripts/fixtures/update-attempts.ts AttemptLedger synchronous admission, redaction, isolation & cap=32', async () => {
  const seed = 0x11160001;
  const tag = `seed=0x${seed.toString(16)} tag=update-attempts-ledger`;

  assert.equal(MAX_UPDATE_ATTEMPTS, 32, `${tag}: MAX_UPDATE_ATTEMPTS === 32`);
  const ledger = new AttemptLedger();

  // 1. Non-function run rejected with INVALID_UPDATE_ATTEMPT without consuming capacity!
  for (const [label, badRun] of [
    ['null', null],
    ['undefined', undefined],
    ['number', 42],
    ['object', {}],
  ]) {
    assert.throws(() => ledger.start(badRun), { message: 'INVALID_UPDATE_ATTEMPT' }, `${tag} badRun=${label}: throws INVALID_UPDATE_ATTEMPT`);
  }

  // 2. Invalid / unknown IDs rejected by both read() and wait() with UNKNOWN_UPDATE_ATTEMPT!
  for (const [label, badId] of [
    ['zero', 0],
    ['neg', -1],
    ['float', 1.5],
    ['nan', Number.NaN],
    ['inf', Number.POSITIVE_INFINITY],
    ['string', '1'],
    ['null', null],
    ['unallocated-1', 1],
  ]) {
    assert.throws(() => ledger.read(badId), { message: 'UNKNOWN_UPDATE_ATTEMPT' }, `${tag} badRead=${label}: throws UNKNOWN_UPDATE_ATTEMPT`);
    assert.throws(() => ledger.wait(badId), { message: 'UNKNOWN_UPDATE_ATTEMPT' }, `${tag} badWait=${label}: throws UNKNOWN_UPDATE_ATTEMPT`);
  }

  // 3. Synchronous admission BEFORE callback executes + frozen pending & completed snapshots!
  let syncRan = false;
  let observedPendingInsideRun = null;
  let id1 = 0;
  id1 = ledger.start(async () => {
    syncRan = true;
    observedPendingInsideRun = ledger.read(id1);
    return { revision: 1 };
  });
  assert.equal(id1, 1, `${tag}: first valid start returns id === 1 (invalid starts consumed 0 slots)`);
  assert.equal(syncRan, false, `${tag}: callback does not run synchronously during start()`);
  const pendingSnap = ledger.read(id1);
  assert.deepEqual(pendingSnap, { id: 1, state: 'pending' }, `${tag}: pending snapshot exists synchronously upon start()`);
  assert.equal(Object.isFrozen(pendingSnap), true, `${tag}: pending snapshot is frozen`);

  const res1 = await ledger.wait(id1);
  assert.deepEqual(res1, { revision: 1 }, `${tag}: wait(1) resolves with exact result`);
  assert.deepEqual(observedPendingInsideRun, { id: 1, state: 'pending' }, `${tag}: callback observed its own pending state`);
  const doneSnap = ledger.read(id1);
  assert.deepEqual(doneSnap, { id: 1, state: 'completed', result: { revision: 1 } }, `${tag}: completed snapshot matches result`);
  assert.equal(Object.isFrozen(doneSnap), true, `${tag}: completed snapshot is frozen`);

  // 4. Failure redaction on read() vs exact original error preserved on wait() (both async reject and sync throw inside run)!
  const secretAsyncErr = new TypeError('secret-async-detail-0xdead');
  const id2 = ledger.start(async () => { throw secretAsyncErr; });
  assert.equal(id2, 2, `${tag}: second attempt id === 2`);
  await assert.rejects(() => ledger.wait(id2), err => err === secretAsyncErr, `${tag}: wait(2) preserves original async error identity`);
  const failSnap2 = ledger.read(id2);
  assert.deepEqual(failSnap2, { id: 2, state: 'failed', error: 'UPDATE_ATTEMPT_FAILED' }, `${tag}: read(2) exposes redacted fixed label`);
  assert.equal(Object.isFrozen(failSnap2), true, `${tag}: failed snapshot is frozen`);

  const secretSyncErr = new RangeError('secret-sync-detail-0xbeef');
  const id3 = ledger.start(() => { throw secretSyncErr; });
  assert.equal(id3, 3, `${tag}: sync-throwing callback still returns id === 3 synchronously`);
  await assert.rejects(() => ledger.wait(id3), err => err === secretSyncErr, `${tag}: wait(3) preserves original sync-thrown error`);
  assert.deepEqual(ledger.read(id3), { id: 3, state: 'failed', error: 'UPDATE_ATTEMPT_FAILED' }, `${tag}: sync throw transitions to redacted failed snapshot`);

  // 5. Out-of-order concurrent correlation: later attempt finishing first MUST NOT complete or mutate earlier attempt!
  let resolveSlow;
  const slowGate = new Promise(done => { resolveSlow = done; });
  const idSlow = ledger.start(async () => {
    await slowGate;
    return 'slow-winner';
  });
  const idFast = ledger.start(async () => 'fast-winner');
  assert.equal(idSlow === 4 && idFast === 5, true, `${tag}: concurrent attempts assigned distinct monotonic ids 4 and 5`);
  assert.equal(await ledger.wait(idFast), 'fast-winner', `${tag}: fast attempt completes independently`);
  assert.deepEqual(ledger.read(idFast), { id: 5, state: 'completed', result: 'fast-winner' }, `${tag}: fast snapshot completed`);
  assert.deepEqual(ledger.read(idSlow), { id: 4, state: 'pending' }, `${tag}: slow attempt remains pending when fast attempt finishes`);
  resolveSlow();
  assert.equal(await ledger.wait(idSlow), 'slow-winner', `${tag}: slow attempt resolves cleanly after gate opens`);
  assert.deepEqual(ledger.read(idSlow), { id: 4, state: 'completed', result: 'slow-winner' }, `${tag}: slow snapshot completed without clobbering fast snapshot`);
  assert.deepEqual(ledger.read(idFast), { id: 5, state: 'completed', result: 'fast-winner' }, `${tag}: fast snapshot unchanged after slow completes`);

  // 6. Exact capacity boundary: fill up to 32 (PASS), 33rd refuses with UPDATE_ATTEMPT_LIMIT without creating id 33!
  for (let n = 6; n <= MAX_UPDATE_ATTEMPTS; n++) {
    const allocated = ledger.start(async () => n * 10);
    assert.equal(allocated, n, `${tag} slot=${n}: exact monotonic id allocated`);
  }
  assert.equal(await ledger.wait(32), 320, `${tag}: 32nd attempt (exact cap) succeeds`);
  assert.deepEqual(ledger.read(32), { id: 32, state: 'completed', result: 320 }, `${tag}: 32nd snapshot completed`);
  assert.throws(() => ledger.start(async () => 330), { message: 'UPDATE_ATTEMPT_LIMIT' }, `${tag}: 33rd attempt refused with UPDATE_ATTEMPT_LIMIT`);
  assert.throws(() => ledger.read(33), { message: 'UNKNOWN_UPDATE_ATTEMPT' }, `${tag}: refused 33rd attempt did not allocate id 33`);
  assert.throws(() => ledger.wait(33), { message: 'UNKNOWN_UPDATE_ATTEMPT' }, `${tag}: wait(33) throws UNKNOWN_UPDATE_ATTEMPT`);
});
