/**
 * Deterministic seeded cross-layer D1 Peer-Acceptance, EVM Escrow/Reader/EIP-1271,
 * Exchange Checkpoint, and Solana Policy/Intent/Submit composition PBT suite.
 *
 * Cross-layer targets covered (zero production edits, zero external network):
 *   1. Cross-Layer D1 Peer-Acceptance End-to-End Composition:
 *      Independent offline viem/noble vectors (peer-acceptance-v1.json & peer-acceptance-v2-carrier.json)
 *      <-> packages/wallet/src/{evm-peer-acceptance,evm-peer-verifier,evm-peer-replay,evm-peer-port}.ts
 *      <-> packages/exchange/src/peer-acceptance.ts <-> packages/storage (EncryptedVaultService & EncryptedBackupService)
 *   2. Cross-Layer Native EIP-1271 Contract Acceptance Verifier:
 *      packages/wallet/src/evm-contract-acceptance.ts (createContractAcceptanceVerifier)
 *      with deterministic EIP-1193 RPC fault injection (reorg, code mutation, wrong magic, registry drift, limits, cancellation)
 *   3. Cross-Layer EVM Escrow ABI + Call Builders + Log/Revert Decoders + EIP-1193 Chain Reader:
 *      contracts/evm/abi/BasicEscrow.json (independent Solidity ABI oracle)
 *      <-> packages/wallet/src/{evm-escrow,evm-submit}.ts <-> packages/schemas (ChainObservation)
 *   4. Cross-Layer Exchange Checkpoint + NIP-59 Gift-Wrap Composition:
 *      packages/exchange/src/checkpoint.ts <-> packages/nostr-crypto (createLocalNobleNostrProvider, createSeal, createGiftWrap)
 *   5. Cross-Layer Solana Policy + Intent State Machine + Submit Fault-Injection Composition:
 *      packages/chain-solana/src/{policy,intent,submit,plan,reader,vaultjournal}.ts
 *      <-> packages/storage (EncryptedVaultService) <-> deterministic scripted cluster & Wallet Standard fakes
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
  encodeBase64url,
  parseTradeBinding,
} from '../../../packages/schemas/index.ts';
import {
  domainSeparator,
  evmTermsHash,
  keccak256,
  tradeTermsStructHash,
  verifyEoaSignature,
} from '../../../packages/wallet/src/evm-terms.ts';
import {
  PEER_ACCEPTANCE_TYPE,
  peerAcceptanceHash,
  peerAcceptanceTypedData,
  resolvePeerDomain,
  verifyEoaPeerAcceptance,
} from '../../../packages/wallet/src/evm-peer-acceptance.ts';
import {
  EIP7702_DESIGNATOR_PREFIX,
  PEER_VERIFIER_LIMITS,
  isPeerAcceptanceEvidence,
} from '../../../packages/wallet/src/evm-peer-verifier.ts';
import {
  createEvmPeerAcceptancePorts,
  evmTermsFromReviewed,
} from '../../../packages/wallet/src/evm-peer-port.ts';
import {
  CONTRACT_ACCEPTANCE_LIMITS,
  createContractAcceptanceVerifier,
} from '../../../packages/wallet/src/evm-contract-acceptance.ts';
import {
  ERROR_SIGNATURES,
  EVENT_SIGNATURES,
  EvmEscrowError,
  FUNCTION_SIGNATURES,
  approveAmountFor,
  buildChainObservation,
  buildPendingWithdrawals,
  buildWithdraw,
  decodeEscrowLog,
  decodeEscrowRevert,
  decodeTrade,
  selectorOf,
  stateFromLogs,
  topicOf,
  tradeMatchesTerms,
} from '../../../packages/wallet/src/evm-escrow.ts';
import {
  createEip1193ChainReader,
  escrowCallFor,
} from '../../../packages/wallet/src/evm-submit.ts';

import {
  FUNDING_SAFETY_MARGIN_SECONDS,
  MAX_PEER_ACCEPT_HORIZON_SECONDS,
  MAX_PEER_SIGNATURE_BYTES,
  PEER_ACCEPTANCE_BINDING_VERSION,
  encodeEnvelopeV2,
  parseEnvelopeV2,
  parsePeerAcceptanceBinding,
  parsePeerAcceptanceWire,
} from '../../../packages/exchange/src/peer-acceptance.ts';
import {
  EXCHANGE_CHECKPOINT_FORMAT,
  MAX_EXCHANGE_CHECKPOINT_BYTES,
  checkpointEnvelopeTags,
  checkpointMatchesRequest,
  parseExchangeCheckpoint,
} from '../../../packages/exchange/src/checkpoint.ts';
import {
  LEGACY_EXCHANGE_TOPIC,
  adAddress,
  envelopeTags,
} from '../../../packages/exchange/src/messages.ts';

import {
  KIND_PRIVATE_DIRECT_MESSAGE,
  createGiftWrap,
  createLocalNobleNostrProvider,
  createSeal,
  createUnsignedEvent,
  signEvent,
} from '../../../packages/nostr-crypto/index.ts';
import {
  EncryptedBackupService,
  EncryptedVaultService,
} from '../../../packages/storage/index.ts';
import { VaultStorageError } from '../../../packages/storage/src/idb-vault-store.ts';

import {
  BLOCKHASH_VALIDITY_BLOCKS,
  CLOCK_FAST_PERCENT,
  DEFAULT_FUNDING_SUBMIT_MARGIN_SECONDS,
  DEFAULT_RELEASE_MARGIN_SECONDS,
  FINALIZED_LAG_SLOTS,
  LANDING_BOUND_SECONDS,
  TARGET_SLOT_MILLISECONDS,
  freezeAuthorityPermitted,
  parseFreezeAuthorityPermits,
  settlementActions,
} from '../../../packages/chain-solana/src/policy.ts';
import {
  ERROR_LABEL,
  SOLANA_INTENT_FORMAT,
  SOLANA_TRANSITIONS,
  TERMINAL_STATES,
  checkJournalObservation,
  effectVisible,
  isLegacySignedCancellation,
  isTerminal,
  parseSolanaIntent,
  transitionIntent,
  verifyIntentForTrade,
} from '../../../packages/chain-solana/src/intent.ts';
import {
  MAX_PROCESSING_AGE,
  SEND_CONFIG,
  anchorBlockhash,
  applyObservation,
  cancelIntent,
  failureOf,
  isSolanaSendRpc,
  markAndSend,
  observeIntent,
  prepareIntent,
  recheckPreparedBlockhash,
  signIntent,
  summarizeTransactionError,
} from '../../../packages/chain-solana/src/submit.ts';
import {
  planFund,
  readTrustedSnapshot,
} from '../../../packages/chain-solana/src/plan.ts';
import { SolanaChainReader } from '../../../packages/chain-solana/src/reader.ts';
import { bindTrade } from '../../../packages/chain-solana/src/bind.ts';
import {
  buildFundNative,
  buildPayout,
  buildRefund,
  buildRelease,
} from '../../../packages/chain-solana/src/instructions.ts';
import { compileLegacyMessage } from '../../../packages/chain-solana/src/message.ts';
import { SolanaVaultJournal } from '../../../packages/chain-solana/src/vaultjournal.ts';
import { connectWalletRole } from '../../../packages/chain-solana/src/wallet.ts';
import {
  COMPILED_GENESIS,
  PIN as SUPPORT_PIN,
  PROGRAM as SUPPORT_PROGRAM,
  base58Encode,
  bindingOf,
  makeRegistry as makeSolanaRegistry,
  makeTerms as makeSolanaTerms,
} from '../../../packages/chain-solana/test/support.mjs';
import {
  BUYER as SOL_BUYER,
  CHAIN as SOL_WALLET_CHAIN,
  MARGINS as SOL_MARGINS,
  SELLER as SOL_SELLER,
  makeCluster,
  makeWallet,
} from '../../../packages/chain-solana/test/lifecycle-support.mjs';

const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const ENC = new TextEncoder();
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const ERC1271_MAGIC = `0x1626ba7e${'0'.repeat(56)}`;
const ERC6492_SUFFIX = '6492'.repeat(16);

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

function toHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function randHex(rng, bytes) {
  return toHex(randBytes(rng, bytes));
}

function hexToBytes(hex) {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function sha256Hex(str) {
  return createHash('sha256').update(str, 'utf8').digest('hex');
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

function padWordHex(hexNoPrefix) {
  return hexNoPrefix.padStart(64, '0');
}

function padUintHex(value) {
  return BigInt(value).toString(16).padStart(64, '0');
}

function padAddrHex(addr) {
  return addr.slice(2).toLowerCase().padStart(64, '0');
}

function encodeTradeReturn({ seller, deadline, stateIndex, buyer, token, amount }) {
  return (
    '0x' +
    padAddrHex(seller) +
    padUintHex(deadline) +
    padUintHex(stateIndex) +
    padAddrHex(buyer) +
    padAddrHex(token) +
    padUintHex(amount)
  );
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

function makeEvmRegistry({
  networkId = 'local-evm',
  deploymentId = 'escrow-local-v1',
  chainId = '31337',
  genesisHash,
  escrowAddress,
  escrowCodeHex,
}) {
  const codeHashHex = toHex(keccak256(hexToBytes(escrowCodeHex)));
  const net = Object.freeze({
    id: networkId,
    chain: 'evm',
    chainIdentity: chainId,
    genesisHash,
  });
  const dep = Object.freeze({
    id: deploymentId,
    networkId,
    address: escrowAddress,
    protocolVersion: 1,
    runtime: Object.freeze({
      kind: 'evm-code',
      upgradeable: false,
      keccak256: codeHashHex,
    }),
  });
  return Object.freeze({
    net,
    dep,
    codeHashHex,
    network: id => (id === networkId ? net : undefined),
    deployment: (nid, did) => (nid === networkId && did === deploymentId ? dep : undefined),
  });
}

function makeReviewedFromTerms(terms, chainId, escrowAddress) {
  return Object.freeze({
    orderId: terms.orderId,
    revision: terms.revision,
    network: Object.freeze({ id: terms.networkId, chainId }),
    deployment: Object.freeze({ id: terms.deploymentId, address: escrowAddress }),
    seller: terms.seller,
    buyer: terms.buyer,
    asset: Object.freeze({
      kind: terms.assetKind,
      address: terms.assetKind === 'native' ? null : terms.asset,
    }),
    amountBaseUnits: terms.amountBaseUnits,
    privateAgreementSha256: terms.privateAgreementHash,
    capabilitiesSha256: terms.capabilitiesHash,
    sellerNonce: terms.sellerNonce,
    acceptBeforeSeconds: terms.acceptBeforeSeconds,
    escrowExpirySeconds: terms.escrowExpirySeconds,
  });
}

// ============================================================================
// TEST 1: Cross-Layer D1 Peer-Acceptance End-to-End Composition
// ============================================================================
test('PBT: cross-layer D1 Peer-Acceptance vectors, EOA/ERC-1271/EIP-7702/ERC-6492 verifier, carrier v2 & vault replay/tombstone', async () => {
  const seed = 0x11210001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=cross-layer-d1-peer-acceptance`;

  // 1. Cross-check independent offline viem/noble D1 vectors (v1 & v2 carrier) bit-for-bit!
  const v1Fixture = JSON.parse(await readFile(resolve(ROOT, 'packages/wallet/test/fixtures/peer-acceptance-v1.json'), 'utf8'));
  const v2Fixture = JSON.parse(await readFile(resolve(ROOT, 'packages/wallet/test/fixtures/peer-acceptance-v2-carrier.json'), 'utf8'));

  assert.equal(PEER_ACCEPTANCE_BINDING_VERSION, 1, `${tag}: binding version === 1`);
  assert.equal(MAX_PEER_SIGNATURE_BYTES, 2048, `${tag}: max signature bytes === 2048`);
  assert.equal(MAX_PEER_ACCEPT_HORIZON_SECONDS, 604_800, `${tag}: accept horizon === 604800`);
  assert.equal(FUNDING_SAFETY_MARGIN_SECONDS, 120, `${tag}: funding safety margin === 120`);
  assert.equal(
    toHex(keccak256(ENC.encode(PEER_ACCEPTANCE_TYPE))),
    v2Fixture.peerAcceptanceTypeHash,
    `${tag}: PEER_ACCEPTANCE_TYPE hash matches independent viem oracle`,
  );
  assert.equal(toHex(domainSeparator(v2Fixture.domain)), v2Fixture.domainSeparator, `${tag}: v2 domainSeparator matches viem oracle`);
  assert.equal(toHex(tradeTermsStructHash(v2Fixture.terms)), v2Fixture.tradeTermsStructHash, `${tag}: v2 tradeTermsStructHash matches viem oracle`);
  assert.equal(evmTermsHash(v2Fixture.domain, v2Fixture.terms), v2Fixture.termsHash, `${tag}: v2 termsHash matches viem oracle`);

  for (const vec of v1Fixture.vectors) {
    assert.equal(peerAcceptanceHash(v1Fixture.domain, vec.binding), vec.digest, `${tag} v1=${vec.role}/${vec.assetKind}: peerAcceptanceHash matches viem`);
    assert.equal(verifyEoaSignature(vec.digest, hexToBytes(vec.bindingSignature), vec.binding.account), true, `${tag} v1=${vec.role}/${vec.assetKind}: bindingSignature recovers account`);
    assert.equal(verifyEoaSignature(vec.binding.termsHash, hexToBytes(vec.termsSignature), vec.binding.account), true, `${tag} v1=${vec.role}/${vec.assetKind}: termsSignature recovers account`);
    const typedJson = JSON.parse(peerAcceptanceTypedData(v1Fixture.domain, vec.binding));
    assert.equal(typedJson.primaryType, 'PeerAcceptance', `${tag} v1=${vec.role}/${vec.assetKind}: typedData primaryType === PeerAcceptance`);
    assert.equal(typedJson.message.termsHash, `0x${vec.binding.termsHash}`, `${tag} v1=${vec.role}/${vec.assetKind}: typedData prefixes 0x on termsHash`);
    assert.equal(typedJson.message.role, vec.role === 'seller' ? 0 : 1, `${tag} v1=${vec.role}/${vec.assetKind}: typedData maps role to uint8`);
  }

  for (const envEntry of v2Fixture.envelopes) {
    assert.equal(sha256Hex(envEntry.text), envEntry.sha256, `${tag} carrier=${envEntry.type}: fixture text matches pinned sha256`);
    const parsed = parseEnvelopeV2(envEntry.text);
    assert.ok(parsed !== null, `${tag} carrier=${envEntry.type}: parseEnvelopeV2 accepts viem/noble carrier vector`);
    assert.equal(encodeEnvelopeV2(parsed), envEntry.text, `${tag} carrier=${envEntry.type}: encodeEnvelopeV2 reproduces canonical carrier text bit-for-bit`);
    assert.equal(parsed.type, envEntry.type, `${tag} carrier=${envEntry.type}: envelope type preserved`);
    assert.ok(parsePeerAcceptanceWire(parsed.body.acceptance) !== null, `${tag} carrier=${envEntry.type}: nested wire acceptance valid`);
    assert.ok(parsePeerAcceptanceBinding(parsed.body.acceptance.binding) !== null, `${tag} carrier=${envEntry.type}: nested binding valid`);
    // Negative parseEnvelopeV2 checks: v1 downgrade & mismatched binding.termsHash!
    const rawObj = JSON.parse(envEntry.text);
    assert.equal(parseEnvelopeV2(JSON.stringify({ ...rawObj, v: 1 })), null, `${tag} carrier=${envEntry.type}: parseEnvelopeV2 refuses v1 downgrade`);
    assert.equal(
      parseEnvelopeV2(JSON.stringify({
        ...rawObj,
        body: {
          ...rawObj.body,
          acceptance: {
            ...rawObj.body.acceptance,
            binding: { ...rawObj.body.acceptance.binding, termsHash: randHex(rng, 32) },
          },
        },
      })),
      null,
      `${tag} carrier=${envEntry.type}: parseEnvelopeV2 refuses mismatched binding.termsHash`,
    );
  }

  // Negative checks on exchange peer-acceptance parser (distinct messaging keys, uppercase hex, bad binding version)!
  const validSellerBinding = v2Fixture.statements[0].binding;
  assert.equal(parsePeerAcceptanceBinding({ ...validSellerBinding, v: 2 }), null, `${tag}: binding refuses v !== 1`);
  assert.equal(
    parsePeerAcceptanceBinding({ ...validSellerBinding, counterpartyMessagingKey: validSellerBinding.ownMessagingKey }),
    null,
    `${tag}: binding refuses ownMessagingKey === counterpartyMessagingKey`,
  );
  assert.equal(
    parsePeerAcceptanceWire({
      binding: validSellerBinding,
      termsSignature: '0x' + 'AA'.repeat(65),
      bindingSignature: v2Fixture.statements[0].bindingSignature,
    }),
    null,
    `${tag}: wire refuses uppercase signature hex`,
  );

  // 2. Composed verifyEoaPeerAcceptance + resolvePeerDomain offline check against local registry!
  const genesisHash = `0x${randHex(rng, 32)}`;
  const escrowCodeHex = '0x6080604052600080fd';
  const registry = makeEvmRegistry({
    networkId: v2Fixture.terms.networkId,
    deploymentId: v2Fixture.terms.deploymentId,
    chainId: v2Fixture.domain.chainId,
    genesisHash,
    escrowAddress: v2Fixture.domain.verifyingContract,
    escrowCodeHex,
  });

  const resolvedDomain = resolvePeerDomain(registry, v2Fixture.terms);
  assert.deepEqual({ ...resolvedDomain }, v2Fixture.domain, `${tag}: resolvePeerDomain derives exact EIP-712 domain from local registry`);
  // resolvePeerDomain refuses upgradeable deployments & non-EVM networks!
  const upgradeableRegistry = {
    network: id => registry.network(id),
    deployment: (nid, did) => {
      const d = registry.deployment(nid, did);
      return d ? { ...d, runtime: { ...d.runtime, upgradeable: true } } : undefined;
    },
  };
  assert.equal(resolvePeerDomain(upgradeableRegistry, v2Fixture.terms), null, `${tag}: resolvePeerDomain refuses upgradeable deployment`);
  const nonEvmRegistry = {
    network: id => {
      const n = registry.network(id);
      return n ? { ...n, chain: 'solana' } : undefined;
    },
    deployment: (nid, did) => registry.deployment(nid, did),
  };
  assert.equal(resolvePeerDomain(nonEvmRegistry, v2Fixture.terms), null, `${tag}: resolvePeerDomain refuses non-EVM network`);

  const sellerStmt = v2Fixture.statements[0];
  const buyerStmt = v2Fixture.statements[1];
  const offlineCtx = {
    role: 'seller',
    ownMessagingKey: v2Fixture.messagingKeys.seller,
    counterpartyMessagingKey: v2Fixture.messagingKeys.buyer,
    nowSeconds: '1699990000',
    envelopeExpiresAtSeconds: '1699994000',
  };

  const offlineSellerOk = verifyEoaPeerAcceptance(
    registry,
    v2Fixture.domain,
    v2Fixture.terms,
    offlineCtx,
    {
      binding: sellerStmt.binding,
      termsSignature: hexToBytes(sellerStmt.termsSignature),
      bindingSignature: hexToBytes(sellerStmt.bindingSignature),
    },
  );
  assert.ok(offlineSellerOk !== null, `${tag}: offline verifyEoaPeerAcceptance accepts genuine seller vector`);
  assert.equal(offlineSellerOk.candidateOnly, true, `${tag}: offline verification marks candidateOnly=true`);
  assert.equal(offlineSellerOk.economicPreparationAllowed, false, `${tag}: offline verification marks economicPreparationAllowed=false`);
  assert.equal(offlineSellerOk.effectiveNotAfterSeconds, '1699994000', `${tag}: effectiveNotAfterSeconds clamps to earliest deadline`);

  // Unshadowed registry-domain mismatch check (HIGH-2): sign a genuinely valid proof under spoofed chainId='1'!
  // Verify it FAILS against 31337 registry AND SUCCEEDS against a matching chainId='1' registry!
  const spoofPriv = randBytes(rng, 32);
  spoofPriv[0] = (spoofPriv[0] & 0x7f) | 0x05;
  const spoofAddr = evmAddressFromPrivKey(spoofPriv);
  const spoofTerms = { ...v2Fixture.terms, seller: spoofAddr };
  const domainChain1 = { ...v2Fixture.domain, chainId: '1' };
  const spoofTermsHash1 = evmTermsHash(domainChain1, spoofTerms);
  const spoofBinding1 = {
    v: 1,
    termsHash: spoofTermsHash1,
    role: 'seller',
    account: spoofAddr,
    ownMessagingKey: v2Fixture.messagingKeys.seller,
    counterpartyMessagingKey: v2Fixture.messagingKeys.buyer,
    notAfterSeconds: '1699995000',
  };
  const spoofProof1 = {
    binding: spoofBinding1,
    termsSignature: signEoaLowS(spoofTermsHash1, spoofPriv),
    bindingSignature: signEoaLowS(peerAcceptanceHash(domainChain1, spoofBinding1), spoofPriv),
  };
  const registryChain1 = makeEvmRegistry({
    networkId: spoofTerms.networkId,
    deploymentId: spoofTerms.deploymentId,
    chainId: '1',
    genesisHash,
    escrowAddress: v2Fixture.domain.verifyingContract,
    escrowCodeHex,
  });
  assert.ok(
    verifyEoaPeerAcceptance(registryChain1, domainChain1, spoofTerms, offlineCtx, spoofProof1) !== null,
    `${tag}: positive control confirms spoofProof1 is cryptographically valid under chainId=1`,
  );
  assert.equal(
    verifyEoaPeerAcceptance(registry, domainChain1, spoofTerms, offlineCtx, spoofProof1),
    null,
    `${tag}: unshadowed verifyEoaPeerAcceptance refuses valid chainId=1 proof against chainId=31337 registry`,
  );

  // Unshadowed forged EOA signature checks (HIGH-5): wrong signer's valid low-s 65-byte sig on terms OR binding -> null!
  const wrongKeyTermsSig = signEoaLowS(v2Fixture.termsHash, spoofPriv);
  const wrongKeyBindSig = signEoaLowS(peerAcceptanceHash(v2Fixture.domain, sellerStmt.binding), spoofPriv);
  assert.equal(
    verifyEoaPeerAcceptance(registry, v2Fixture.domain, v2Fixture.terms, offlineCtx, {
      binding: sellerStmt.binding,
      termsSignature: wrongKeyTermsSig,
      bindingSignature: hexToBytes(sellerStmt.bindingSignature),
    }),
    null,
    `${tag}: offline verifyEoaPeerAcceptance refuses forged termsSignature`,
  );
  assert.equal(
    verifyEoaPeerAcceptance(registry, v2Fixture.domain, v2Fixture.terms, offlineCtx, {
      binding: sellerStmt.binding,
      termsSignature: hexToBytes(sellerStmt.termsSignature),
      bindingSignature: wrongKeyBindSig,
    }),
    null,
    `${tag}: offline verifyEoaPeerAcceptance refuses forged bindingSignature`,
  );

  // Unshadowed binding.account !== terms[role] check (MEDIUM-4): valid sigs by spoofAddr while terms.seller !== spoofAddr -> null!
  const mismatchedAcctBinding = { ...sellerStmt.binding, account: spoofAddr };
  assert.equal(
    verifyEoaPeerAcceptance(registry, v2Fixture.domain, v2Fixture.terms, offlineCtx, {
      binding: mismatchedAcctBinding,
      termsSignature: signEoaLowS(v2Fixture.termsHash, spoofPriv),
      bindingSignature: signEoaLowS(peerAcceptanceHash(v2Fixture.domain, mismatchedAcctBinding), spoofPriv),
    }),
    null,
    `${tag}: offline verifyEoaPeerAcceptance refuses valid sigs when binding.account !== terms[role]`,
  );

  // Expired at exact effective deadline boundary (now === deadline) MUST return null!
  const expiredOffline = verifyEoaPeerAcceptance(
    registry,
    v2Fixture.domain,
    v2Fixture.terms,
    { ...offlineCtx, nowSeconds: '1699994000' },
    {
      binding: sellerStmt.binding,
      termsSignature: hexToBytes(sellerStmt.termsSignature),
      bindingSignature: hexToBytes(sellerStmt.bindingSignature),
    },
  );
  assert.equal(expiredOffline, null, `${tag}: verifyEoaPeerAcceptance refuses now >= earliest deadline`);

  // 3. Full composed createEvmPeerAcceptancePorts over EncryptedVaultService + fake EIP-1193 RPC!
  const store = new MemoryVaultStore();
  const vault = new EncryptedVaultService(store, webcrypto, { lifecycle: false });
  const backup = new EncryptedBackupService(store, webcrypto, { ownsStore: false });
  const passA = 'd1-peer-passphrase-alpha';
  const passB = 'd1-peer-passphrase-beta';

  const anchorHash = `0x${randHex(rng, 32)}`;
  const nowSec = 1_699_990_000;
  const contractWalletCode = '0x60806040526004361061001c5700';
  let peerBlockReads = 0;
  let peerWalletCodeReads = 0;
  let peerChainIdReads = 0;
  let peerGenesisReads = 0;
  const ethCallsObserved = [];
  const rpcState = {
    chainIdHex: '0x7a69',
    secondChainIdHex: '0x7a69',
    genesisHash,
    secondGenesisHash: genesisHash,
    blockNumberHex: '0x64',
    blockHash: anchorHash,
    blockTimestampHex: `0x${(nowSec - 10).toString(16)}`,
    escrowCode: escrowCodeHex,
    accountCodeByAddr: new Map([
      [v2Fixture.terms.seller, '0x'],
      [v2Fixture.terms.buyer, '0x'],
    ]),
    erc1271Return: ERC1271_MAGIC,
    reorgRepeatedBlock: false,
    mutateSecondWalletCode: false,
  };

  const rpcRequest = async ({ method, params = [] }) => {
    switch (method) {
      case 'eth_chainId':
        peerChainIdReads++;
        return peerChainIdReads === 1 ? rpcState.chainIdHex : rpcState.secondChainIdHex;
      case 'eth_getBlockByNumber': {
        const tagArg = params[0];
        if (tagArg === '0x0') {
          peerGenesisReads++;
          const gHash = peerGenesisReads === 1 ? rpcState.genesisHash : rpcState.secondGenesisHash;
          return { number: '0x0', hash: gHash, timestamp: '0x1' };
        }
        peerBlockReads++;
        const hash = rpcState.reorgRepeatedBlock && peerBlockReads >= 2 ? `0x${'dd'.repeat(32)}` : rpcState.blockHash;
        return { number: rpcState.blockNumberHex, hash, timestamp: rpcState.blockTimestampHex };
      }
      case 'eth_getCode': {
        const target = String(params[0]).toLowerCase();
        if (target === v2Fixture.domain.verifyingContract) return rpcState.escrowCode;
        peerWalletCodeReads++;
        if (rpcState.mutateSecondWalletCode && peerWalletCodeReads >= 2) return '0x6000';
        return rpcState.accountCodeByAddr.get(target) ?? '0x';
      }
      case 'eth_call':
        ethCallsObserved.push(params);
        return rpcState.erc1271Return;
      default:
        throw new Error(`unexpected rpc ${method}`);
    }
  };

  try {
    const createdA = await vault.create(passA);
    assert.equal(createdA.ok, true, `${tag}: vault.create(passA) succeeds`);
    const sessA = createdA.value;
    const ports = createEvmPeerAcceptancePorts({
      registry,
      request: rpcRequest,
      vault,
      session: sessA,
      timeoutMs: 5_000,
    });
    try {
      const reviewed = makeReviewedFromTerms(v2Fixture.terms, v2Fixture.domain.chainId, v2Fixture.domain.verifyingContract);
      assert.deepEqual(evmTermsFromReviewed(reviewed), v2Fixture.terms, `${tag}: evmTermsFromReviewed maps ReviewedEvmTerms losslessly`);

      const makeReq = (stmt, overrides = {}) => ({
        reviewed,
        termsHash: v2Fixture.termsHash,
        role: stmt.role,
        signerMessagingKey: stmt.binding.ownMessagingKey,
        counterpartyMessagingKey: stmt.binding.counterpartyMessagingKey,
        nowSeconds: nowSec,
        envelopeExpiresAtSeconds: nowSec + 900,
        acceptance: {
          binding: stmt.binding,
          termsSignature: stmt.termsSignature,
          bindingSignature: stmt.bindingSignature,
        },
        ...overrides,
      });

      // (a) EOA happy path -> minted WeakSet evidence + forged EOA sig rejection (HIGH-5)!
      const verifiedSeller = await ports.verifier.verify(makeReq(sellerStmt));
      assert.equal(verifiedSeller.ok, true, `${tag}: EOA seller statement verifies`);
      assert.equal(verifiedSeller.value.scheme, 'eoa', `${tag}: empty-code account classified as eoa`);
      assert.equal(verifiedSeller.value.walletCodeKeccak256, null, `${tag}: EOA walletCodeKeccak256 === null`);
      assert.equal(verifiedSeller.value.economicPreparationAllowed, false, `${tag}: evidence economicPreparationAllowed === false`);
      assert.equal(isPeerAcceptanceEvidence(verifiedSeller.value), true, `${tag}: minted evidence recognized by WeakSet brand`);

      const forgedPortTerms = await ports.verifier.verify(makeReq(sellerStmt, {
        acceptance: {
          binding: sellerStmt.binding,
          termsSignature: `0x${toHex(wrongKeyTermsSig)}`,
          bindingSignature: sellerStmt.bindingSignature,
        },
      }));
      assert.equal(forgedPortTerms.ok === false && forgedPortTerms.code === 'UNAUTHORIZED', true, `${tag}: verifier refuses forged EOA termsSignature with UNAUTHORIZED`);

      const forgedPortBind = await ports.verifier.verify(makeReq(sellerStmt, {
        acceptance: {
          binding: sellerStmt.binding,
          termsSignature: sellerStmt.termsSignature,
          bindingSignature: `0x${toHex(wrongKeyBindSig)}`,
        },
      }));
      assert.equal(forgedPortBind.ok === false && forgedPortBind.code === 'UNAUTHORIZED', true, `${tag}: verifier refuses forged EOA bindingSignature with UNAUTHORIZED`);

      // Unminted structural clone MUST be refused by replay.admit with INVALID_INPUT!
      const scope = {
        ad: adAddress(v2Fixture.messagingKeys.seller, v2Fixture.terms.orderId),
        peer: v2Fixture.messagingKeys.buyer,
        acceptBeforeSeconds: v2Fixture.terms.acceptBeforeSeconds,
        nowSeconds: nowSec,
        closesAtSeconds: nowSec + 3600,
        priority: true,
      };
      const forgedEvidence = structuredClone(verifiedSeller.value);
      assert.equal(isPeerAcceptanceEvidence(forgedEvidence), false, `${tag}: cloned evidence lacks WeakSet brand`);
      const forgedAdmit = await ports.replay.admit(forgedEvidence, scope);
      assert.equal(forgedAdmit.ok === false && forgedAdmit.code === 'INVALID_INPUT', true, `${tag}: replay.admit refuses unminted evidence clone`);

      // (b) Durable replay admission: recorded -> duplicate -> conflict -> tombstone -> TOMBSTONED!
      const admit1 = await ports.replay.admit(verifiedSeller.value, scope);
      assert.equal(admit1.ok && admit1.value.status === 'recorded', true, `${tag}: first seller admission recorded`);
      const admitDup = await ports.replay.admit(verifiedSeller.value, scope);
      assert.equal(admitDup.ok && admitDup.value.status === 'duplicate', true, `${tag}: identical re-admission flagged duplicate`);

      const statusMid = await ports.replay.status(v2Fixture.termsHash, scope);
      assert.equal(
        statusMid.ok && statusMid.value.tombstoned === false && statusMid.value.sellerRecorded === true && statusMid.value.buyerRecorded === false,
        true,
        `${tag}: replay.status reflects sellerRecorded=true, buyerRecorded=false, tombstoned=false`,
      );

      // Different binding for same (termsHash, role='seller') MUST fail CONFLICT (not TOMBSTONED)!
      const altSellerPriv = randBytes(rng, 32);
      altSellerPriv[0] = (altSellerPriv[0] & 0x7f) | 0x03;
      const altSellerAddr = evmAddressFromPrivKey(altSellerPriv);
      const altTerms = { ...v2Fixture.terms, seller: altSellerAddr };
      const altReviewed = makeReviewedFromTerms(altTerms, v2Fixture.domain.chainId, v2Fixture.domain.verifyingContract);
      const altTermsHash = evmTermsHash(v2Fixture.domain, altTerms);
      const altBinding1 = {
        v: 1,
        termsHash: altTermsHash,
        role: 'seller',
        account: altSellerAddr,
        ownMessagingKey: v2Fixture.messagingKeys.seller,
        counterpartyMessagingKey: v2Fixture.messagingKeys.buyer,
        notAfterSeconds: '1699995000',
      };
      const altBinding2 = { ...altBinding1, notAfterSeconds: '1699995001' };
      const altTermsSig = `0x${toHex(signEoaLowS(altTermsHash, altSellerPriv))}`;
      const altBindSig1 = `0x${toHex(signEoaLowS(peerAcceptanceHash(v2Fixture.domain, altBinding1), altSellerPriv))}`;
      const altBindSig2 = `0x${toHex(signEoaLowS(peerAcceptanceHash(v2Fixture.domain, altBinding2), altSellerPriv))}`;
      const altEv1 = await ports.verifier.verify({
        reviewed: altReviewed,
        termsHash: altTermsHash,
        role: 'seller',
        signerMessagingKey: altBinding1.ownMessagingKey,
        counterpartyMessagingKey: altBinding1.counterpartyMessagingKey,
        nowSeconds: nowSec,
        envelopeExpiresAtSeconds: nowSec + 900,
        acceptance: { binding: altBinding1, termsSignature: altTermsSig, bindingSignature: altBindSig1 },
      });
      const altEv2 = await ports.verifier.verify({
        reviewed: altReviewed,
        termsHash: altTermsHash,
        role: 'seller',
        signerMessagingKey: altBinding2.ownMessagingKey,
        counterpartyMessagingKey: altBinding2.counterpartyMessagingKey,
        nowSeconds: nowSec,
        envelopeExpiresAtSeconds: nowSec + 900,
        acceptance: { binding: altBinding2, termsSignature: altTermsSig, bindingSignature: altBindSig2 },
      });
      assert.equal(altEv1.ok && altEv2.ok, true, `${tag}: both distinct-deadline seller statements verify`);
      const altAdmit1 = await ports.replay.admit(altEv1.value, scope);
      assert.equal(altAdmit1.ok && altAdmit1.value.status === 'recorded', true, `${tag}: first alt seller binding recorded`);
      const altConflict = await ports.replay.admit(altEv2.value, scope);
      assert.equal(altConflict.ok === false && altConflict.code === 'CONFLICT', true, `${tag}: conflicting binding for same (termsHash, role) returns CONFLICT`);

      // Tombstoning v2Fixture.termsHash permanently blocks buyer admission with exact code TOMBSTONED!
      const verifiedBuyer = await ports.verifier.verify(makeReq(buyerStmt));
      assert.equal(verifiedBuyer.ok, true, `${tag}: EOA buyer statement verifies`);
      const tombRes = await ports.replay.tombstone(v2Fixture.termsHash, scope);
      assert.equal(tombRes.ok, true, `${tag}: replay.tombstone succeeds`);
      const afterTombStatus = await ports.replay.status(v2Fixture.termsHash, scope);
      assert.equal(afterTombStatus.ok && afterTombStatus.value.tombstoned === true, true, `${tag}: status reports tombstoned=true`);
      const blockedByTomb = await ports.replay.admit(verifiedBuyer.value, scope);
      assert.equal(blockedByTomb.ok === false && blockedByTomb.code === 'TOMBSTONED', true, `${tag}: post-tombstone admission refused with TOMBSTONED`);

      // (c) ERC-1271 contract wallet happy path + eth_call payload/pin check + bad magic + 2nd-getCode TOCTOU!
      ethCallsObserved.length = 0;
      peerWalletCodeReads = 0;
      rpcState.accountCodeByAddr.set(v2Fixture.terms.buyer, contractWalletCode);
      const erc1271Ok = await ports.verifier.verify(makeReq(buyerStmt));
      assert.equal(erc1271Ok.ok && erc1271Ok.value.scheme === 'erc1271', true, `${tag}: deployed contract wallet verified via ERC-1271`);
      assert.equal(
        erc1271Ok.value.walletCodeKeccak256,
        toHex(keccak256(hexToBytes(contractWalletCode))),
        `${tag}: ERC-1271 evidence pins exact walletCodeKeccak256`,
      );
      assert.equal(ethCallsObserved.length, 2, `${tag}: ERC-1271 invokes isValidSignature twice (termsHash & bindingHash)`);
      assert.equal(
        ethCallsObserved[0][0].to === v2Fixture.terms.buyer &&
          ethCallsObserved[0][0].data.startsWith(`0x1626ba7e${v2Fixture.termsHash}`) &&
          ethCallsObserved[0][0].gas === '0x186a0',
        true,
        `${tag}: first ERC-1271 eth_call sends exact isValidSignature(termsHash) with pinned gas`,
      );
      assert.deepEqual(
        ethCallsObserved[0][1],
        { blockHash: anchorHash, requireCanonical: true },
        `${tag}: ERC-1271 eth_call pins EIP-1898 canonical blockHash`,
      );

      rpcState.erc1271Return = '0x' + '00'.repeat(32);
      const erc1271Bad = await ports.verifier.verify(makeReq(buyerStmt));
      assert.equal(erc1271Bad.ok === false && erc1271Bad.code === 'UNAUTHORIZED', true, `${tag}: non-magic ERC-1271 return refused UNAUTHORIZED`);
      rpcState.erc1271Return = ERC1271_MAGIC;

      peerWalletCodeReads = 0;
      rpcState.mutateSecondWalletCode = true;
      const erc1271Toctou = await ports.verifier.verify(makeReq(buyerStmt));
      assert.equal(erc1271Toctou.ok === false && erc1271Toctou.code === 'INTEGRITY_FAILURE', true, `${tag}: ERC-1271 2nd eth_getCode mutation fails INTEGRITY_FAILURE`);
      rpcState.mutateSecondWalletCode = false;

      // (d) D1 mandatory account-class refusals: EIP-7702 delegated, EIP-3541 0xef reserved,
      //     AND unshadowed 64-byte non-ERC-6492 vs 65-byte ERC-6492 suffix checks (HIGH-3)!
      rpcState.accountCodeByAddr.set(v2Fixture.terms.buyer, `${EIP7702_DESIGNATOR_PREFIX}${'11'.repeat(20)}`);
      const eip7702Res = await ports.verifier.verify(makeReq(buyerStmt));
      assert.equal(
        eip7702Res.ok === false && eip7702Res.code === 'UNSUPPORTED' && eip7702Res.reason === 'eip7702-delegated',
        true,
        `${tag}: EIP-7702 delegated account refused UNSUPPORTED/eip7702-delegated`,
      );

      rpcState.accountCodeByAddr.set(v2Fixture.terms.buyer, '0xef000102');
      const eip3541Res = await ports.verifier.verify(makeReq(buyerStmt));
      assert.equal(
        eip3541Res.ok === false && eip3541Res.code === 'UNSUPPORTED' && eip3541Res.reason === 'reserved-code-prefix',
        true,
        `${tag}: EIP-3541 0xef bytecode refused UNSUPPORTED/reserved-code-prefix`,
      );

      rpcState.accountCodeByAddr.set(v2Fixture.terms.buyer, '0x');
      // 65-byte signature ending in 32-byte ERC6492_SUFFIX -> passes length===65, ONLY .endsWith(ERC6492_SUFFIX) refuses!
      const sig65With6492 = `0x${'ab'.repeat(33)}${ERC6492_SUFFIX}`;
      assert.equal(hexToBytes(sig65With6492).length, 65, `${tag}: 65-byte ERC-6492 vector has exact length 65`);
      const erc6492Res = await ports.verifier.verify(makeReq(buyerStmt, {
        acceptance: { binding: buyerStmt.binding, termsSignature: sig65With6492, bindingSignature: buyerStmt.bindingSignature },
      }));
      assert.equal(
        erc6492Res.ok === false && erc6492Res.code === 'UNSUPPORTED' && erc6492Res.reason === 'counterfactual-or-undeployed',
        true,
        `${tag}: unshadowed 65-byte ERC-6492 wrapper refused UNSUPPORTED/counterfactual-or-undeployed`,
      );
      // 64-byte signature WITHOUT ERC6492_SUFFIX -> ONLY length !== 65 refuses!
      const sig64Plain = `0x${'ab'.repeat(64)}`;
      const non65Res = await ports.verifier.verify(makeReq(buyerStmt, {
        acceptance: { binding: buyerStmt.binding, termsSignature: sig64Plain, bindingSignature: buyerStmt.bindingSignature },
      }));
      assert.equal(
        non65Res.ok === false && non65Res.code === 'UNSUPPORTED' && non65Res.reason === 'counterfactual-or-undeployed',
        true,
        `${tag}: unshadowed non-65-byte EOA signature refused UNSUPPORTED/counterfactual-or-undeployed`,
      );

      // (e) Anchor age/future/chain-time-expiry bounds, repeated-block reorg, RPC chainId/genesis, escrow code, reviewed mismatches!
      rpcState.blockTimestampHex = `0x${(nowSec - PEER_VERIFIER_LIMITS.maxAnchorAgeSeconds - 1).toString(16)}`;
      const staleRes = await ports.verifier.verify(makeReq(sellerStmt));
      assert.equal(staleRes.ok === false && staleRes.code === 'UNAVAILABLE' && staleRes.reason === 'stale-block', true, `${tag}: stale anchor block refused UNAVAILABLE/stale-block`);

      rpcState.blockTimestampHex = `0x${(nowSec + PEER_VERIFIER_LIMITS.maxAnchorFutureSeconds + 1).toString(16)}`;
      const futureRes = await ports.verifier.verify(makeReq(sellerStmt));
      assert.equal(futureRes.ok === false && futureRes.code === 'UNAVAILABLE' && futureRes.reason === 'future-block', true, `${tag}: future anchor block refused UNAVAILABLE/future-block`);

      // Anchor chain time >= deadline while local now < deadline and anchor within future-skew bound -> EXPIRED!
      const sellerDeadline = Number(sellerStmt.binding.notAfterSeconds);
      rpcState.blockTimestampHex = `0x${sellerDeadline.toString(16)}`;
      const chainExpiredRes = await ports.verifier.verify(makeReq(sellerStmt, {
        nowSeconds: sellerDeadline - 10,
        envelopeExpiresAtSeconds: sellerDeadline + 60,
      }));
      assert.equal(chainExpiredRes.ok === false && chainExpiredRes.code === 'EXPIRED', true, `${tag}: anchor.timestamp >= deadline fails EXPIRED`);
      rpcState.blockTimestampHex = `0x${(nowSec - 10).toString(16)}`;

      peerBlockReads = 0;
      rpcState.reorgRepeatedBlock = true;
      const reorgRes = await ports.verifier.verify(makeReq(sellerStmt));
      assert.equal(reorgRes.ok === false && reorgRes.code === 'INTEGRITY_FAILURE', true, `${tag}: repeated-block reorg fails INTEGRITY_FAILURE`);
      rpcState.reorgRepeatedBlock = false;

      peerChainIdReads = 0;
      rpcState.chainIdHex = '0x1';
      rpcState.secondChainIdHex = '0x7a69';
      const rpcWrongChain = await ports.verifier.verify(makeReq(sellerStmt));
      assert.equal(rpcWrongChain.ok === false && rpcWrongChain.code === 'WRONG_CHAIN', true, `${tag}: initial RPC eth_chainId mismatch fails WRONG_CHAIN`);
      rpcState.chainIdHex = '0x7a69';

      peerChainIdReads = 0;
      rpcState.secondChainIdHex = '0x1';
      const rpcFinalChainDrift = await ports.verifier.verify(makeReq(sellerStmt));
      assert.equal(rpcFinalChainDrift.ok === false && rpcFinalChainDrift.code === 'WRONG_CHAIN', true, `${tag}: final RPC eth_chainId drift fails WRONG_CHAIN`);
      rpcState.secondChainIdHex = '0x7a69';

      const badPeerGen = `0x${'ee'.repeat(32)}`;
      peerGenesisReads = 0;
      rpcState.genesisHash = badPeerGen;
      rpcState.secondGenesisHash = badPeerGen;
      const rpcWrongGenesis = await ports.verifier.verify(makeReq(sellerStmt));
      assert.equal(rpcWrongGenesis.ok === false && rpcWrongGenesis.code === 'WRONG_CHAIN', true, `${tag}: initial RPC genesisHash mismatch fails WRONG_CHAIN`);
      rpcState.genesisHash = genesisHash;
      rpcState.secondGenesisHash = genesisHash;

      peerGenesisReads = 0;
      rpcState.secondGenesisHash = badPeerGen;
      const rpcFinalGenesisDrift = await ports.verifier.verify(makeReq(sellerStmt));
      assert.equal(rpcFinalGenesisDrift.ok === false && rpcFinalGenesisDrift.code === 'WRONG_CHAIN', true, `${tag}: final RPC genesisHash drift fails WRONG_CHAIN`);
      rpcState.secondGenesisHash = genesisHash;

      rpcState.escrowCode = '0x6000';
      const badEscrowCode = await ports.verifier.verify(makeReq(sellerStmt));
      assert.equal(badEscrowCode.ok === false && badEscrowCode.code === 'INTEGRITY_FAILURE', true, `${tag}: mismatched escrow bytecode fails INTEGRITY_FAILURE`);
      rpcState.escrowCode = escrowCodeHex;

      const wrongReviewedChain = await ports.verifier.verify(makeReq(sellerStmt, {
        reviewed: { ...reviewed, network: { ...reviewed.network, chainId: '11155111' } },
      }));
      assert.equal(wrongReviewedChain.ok === false && wrongReviewedChain.code === 'WRONG_CHAIN', true, `${tag}: reviewed chainId mismatch fails WRONG_CHAIN`);

      const wrongReqTermsHash = await ports.verifier.verify(makeReq(sellerStmt, { termsHash: randHex(rng, 32) }));
      assert.equal(wrongReqTermsHash.ok === false && wrongReqTermsHash.code === 'INTEGRITY_FAILURE', true, `${tag}: request termsHash mismatch fails INTEGRITY_FAILURE`);
    } finally {
      ports.dispose();
    }

    // (f) Fresh-key backup/restore preserves D1 tombstone into Profile B, and vault.lock revokes replay session!
    const exported = await backup.exportWithStatus(sessA.profileId);
    const restored = await backup.restore(exported.bytes, passA, passB);
    const unlockB = await vault.unlock(restored.newProfileId, passB);
    assert.equal(unlockB.ok, true, `${tag}: unlock restored Profile B succeeds`);
    const portsB = createEvmPeerAcceptancePorts({
      registry,
      request: rpcRequest,
      vault,
      session: unlockB.value,
      timeoutMs: 5_000,
    });
    try {
      const scopeB = {
        ad: adAddress(v2Fixture.messagingKeys.seller, v2Fixture.terms.orderId),
        peer: v2Fixture.messagingKeys.buyer,
        acceptBeforeSeconds: v2Fixture.terms.acceptBeforeSeconds,
        nowSeconds: nowSec,
        closesAtSeconds: nowSec + 3600,
        priority: true,
      };
      const restoredStatus = await portsB.replay.status(v2Fixture.termsHash, scopeB);
      assert.equal(restoredStatus.ok && restoredStatus.value.tombstoned === true, true, `${tag}: fresh-key backup/restore preserves D1 tombstone in Profile B`);
      vault.lock(unlockB.value.sessionId);
      const lockedStatus = await portsB.replay.status(v2Fixture.termsHash, scopeB);
      assert.equal(lockedStatus.ok === false && lockedStatus.code === 'LOCKED', true, `${tag}: vault.lock revokes replay port with LOCKED`);
    } finally {
      portsB.dispose();
    }
  } finally {
    backup.dispose();
    vault.dispose();
  }
});

// ============================================================================
// TEST 2: Cross-Layer Native EIP-1271 Contract Acceptance Verifier
// ============================================================================
test('PBT: cross-layer createContractAcceptanceVerifier EIP-1271 read-only observation & RPC fault injection', async () => {
  const seed = 0x11220001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=cross-layer-contract-acceptance`;

  assert.deepEqual(
    CONTRACT_ACCEPTANCE_LIMITS,
    { signatureBytes: 4096, runtimeBytes: 24576, gas: 100000, pending: 2, timeoutMs: 10000 },
    `${tag}: CONTRACT_ACCEPTANCE_LIMITS matches pinned bounds`,
  );

  const v2Fixture = JSON.parse(await readFile(resolve(ROOT, 'packages/wallet/test/fixtures/peer-acceptance-v2-carrier.json'), 'utf8'));
  const genesisHash = `0x${randHex(rng, 32)}`;
  const anchorHash = `0x${randHex(rng, 32)}`;
  const escrowCodeHex = '0x6080604052600080fd';
  const walletCodeHex = '0x60806040526004361061001c57';

  let registry = makeEvmRegistry({
    networkId: v2Fixture.terms.networkId,
    deploymentId: v2Fixture.terms.deploymentId,
    chainId: v2Fixture.domain.chainId,
    genesisHash,
    escrowAddress: v2Fixture.domain.verifyingContract,
    escrowCodeHex,
  });

  // Invalid configuration rejected synchronously!
  assert.throws(
    () => createContractAcceptanceVerifier({ registry, request: null, isCurrent: () => true }),
    `${tag}: rejects non-function request`,
  );
  assert.throws(
    () => createContractAcceptanceVerifier({ registry, request: async () => null, isCurrent: () => true, timeoutMs: 30_001 }),
    `${tag}: rejects timeoutMs > 30000`,
  );

  let monoMs = 1_000;
  let currentOk = true;
  let walletGetCodeCount = 0;
  let blockReadCount = 0;
  let chainIdReadCount = 0;
  let genesisReadCount = 0;
  let lastEthCallParams = null;
  const rpcCfg = {
    chainIdHex: '0x7a69',
    secondChainIdHex: '0x7a69',
    genesisHash,
    secondGenesisHash: genesisHash,
    anchorHash,
    escrowCode: escrowCodeHex,
    walletCode1: walletCodeHex,
    walletCode2: walletCodeHex,
    erc1271Return: ERC1271_MAGIC,
    reorgSecondBlock: false,
    mutateRegistryMidFlight: false,
    clockDeltaOnChainId: 0,
  };

  const proxyRegistry = {
    network: id => registry.network(id),
    deployment: (nid, did) => registry.deployment(nid, did),
  };

  const verifier = createContractAcceptanceVerifier({
    registry: proxyRegistry,
    monotonicNow: () => monoMs,
    timeoutMs: 5_000,
    isCurrent: () => currentOk,
    request: async ({ method, params = [] }) => {
      if (method === 'eth_chainId') {
        chainIdReadCount++;
        if (chainIdReadCount === 1 && rpcCfg.clockDeltaOnChainId !== 0) {
          monoMs += rpcCfg.clockDeltaOnChainId;
        }
        return chainIdReadCount === 1 ? rpcCfg.chainIdHex : rpcCfg.secondChainIdHex;
      }
      if (method === 'eth_getBlockByNumber') {
        if (params[0] === '0x0') {
          genesisReadCount++;
          const gHash = genesisReadCount === 1 ? rpcCfg.genesisHash : rpcCfg.secondGenesisHash;
          return { number: '0x0', hash: gHash, timestamp: '0x1' };
        }
        blockReadCount++;
        const hash = blockReadCount >= 2 && rpcCfg.reorgSecondBlock ? `0x${'ff'.repeat(32)}` : rpcCfg.anchorHash;
        return { number: '0x10', hash, timestamp: '0x6553f100' };
      }
      if (method === 'eth_getCode') {
        const addr = String(params[0]).toLowerCase();
        if (addr === v2Fixture.domain.verifyingContract) return rpcCfg.escrowCode;
        walletGetCodeCount++;
        if (walletGetCodeCount === 2 && rpcCfg.mutateRegistryMidFlight) {
          registry = makeEvmRegistry({
            networkId: v2Fixture.terms.networkId,
            deploymentId: v2Fixture.terms.deploymentId,
            chainId: v2Fixture.domain.chainId,
            genesisHash,
            escrowAddress: v2Fixture.domain.verifyingContract,
            escrowCodeHex,
          });
        }
        return walletGetCodeCount === 1 ? rpcCfg.walletCode1 : rpcCfg.walletCode2;
      }
      if (method === 'eth_call') {
        lastEthCallParams = params;
        return rpcCfg.erc1271Return;
      }
      throw new Error(`unexpected ${method}`);
    },
  });

  const baseInput = () => ({
    domain: v2Fixture.domain,
    terms: v2Fixture.terms,
    role: 'seller',
    walletAccount: v2Fixture.terms.seller,
    signature: randBytes(rng, 96),
    sessionGeneration: 1,
  });

  const resetCounters = () => {
    monoMs = 1_000;
    walletGetCodeCount = 0;
    blockReadCount = 0;
    chainIdReadCount = 0;
    genesisReadCount = 0;
    lastEthCallParams = null;
    currentOk = true;
    rpcCfg.chainIdHex = '0x7a69';
    rpcCfg.secondChainIdHex = '0x7a69';
    rpcCfg.genesisHash = genesisHash;
    rpcCfg.secondGenesisHash = genesisHash;
    rpcCfg.escrowCode = escrowCodeHex;
    rpcCfg.walletCode1 = walletCodeHex;
    rpcCfg.walletCode2 = walletCodeHex;
    rpcCfg.erc1271Return = ERC1271_MAGIC;
    rpcCfg.reorgSecondBlock = false;
    rpcCfg.mutateRegistryMidFlight = false;
    rpcCfg.clockDeltaOnChainId = 0;
  };

  try {
    // 1. Happy path -> frozen non-authoritative observation + exact eth_call payload & EIP-1898 pin!
    resetCounters();
    const okRes = await verifier.verify(baseInput());
    assert.equal(okRes.ok, true, `${tag}: EIP-1271 contract acceptance succeeds`);
    assert.deepEqual(
      okRes.value,
      {
        testOnly: true,
        economicPreparationAllowed: false,
        evidence: 'native-eip1271',
        termsHash: v2Fixture.termsHash,
        role: 'seller',
        account: v2Fixture.terms.seller,
        sessionGeneration: 1,
        chainId: v2Fixture.domain.chainId,
        anchor: { height: '16', hash: anchorHash },
        walletCodeKeccak256: toHex(keccak256(hexToBytes(walletCodeHex))),
      },
      `${tag}: observation returns exact non-authoritative EIP-1271 fields`,
    );
    assert.equal(Object.isFrozen(okRes.value), true, `${tag}: observation is frozen`);
    assert.ok(lastEthCallParams !== null, `${tag}: eth_call invoked during EIP-1271 verification`);
    assert.equal(
      lastEthCallParams[0].to === v2Fixture.terms.seller &&
        lastEthCallParams[0].data.startsWith(`0x1626ba7e${v2Fixture.termsHash}`) &&
        lastEthCallParams[0].gas === '0x186a0',
      true,
      `${tag}: eth_call sends exact isValidSignature(bytes32,bytes) selector, digest, and gas cap`,
    );
    assert.deepEqual(
      lastEthCallParams[1],
      { blockHash: anchorHash, requireCanonical: true },
      `${tag}: eth_call pins canonical EIP-1898 blockHash`,
    );

    // 2. Input & limit refusals (wrong walletAccount, empty sig, oversized > 4096B sig, domain vs registry, pre-aborted signal)!
    const badAcct = await verifier.verify({ ...baseInput(), walletAccount: v2Fixture.terms.buyer });
    assert.equal(badAcct.ok === false && badAcct.error.code === 'INVALID_INPUT', true, `${tag}: mismatched walletAccount fails INVALID_INPUT`);
    const emptySig = await verifier.verify({ ...baseInput(), signature: new Uint8Array(0) });
    assert.equal(emptySig.ok === false && emptySig.error.code === 'LIMIT_EXCEEDED', true, `${tag}: empty 0-byte signature fails LIMIT_EXCEEDED`);
    const hugeSig = await verifier.verify({ ...baseInput(), signature: new Uint8Array(CONTRACT_ACCEPTANCE_LIMITS.signatureBytes + 1) });
    assert.equal(hugeSig.ok === false && hugeSig.error.code === 'LIMIT_EXCEEDED', true, `${tag}: >4096B signature fails LIMIT_EXCEEDED`);
    resetCounters();
    rpcCfg.chainIdHex = '0x1';
    rpcCfg.secondChainIdHex = '0x1';
    const domainMismatch = await verifier.verify({ ...baseInput(), domain: { ...v2Fixture.domain, chainId: '1' } });
    assert.equal(domainMismatch.ok === false && domainMismatch.error.code === 'WRONG_CHAIN', true, `${tag}: caller domain mismatching registry fails WRONG_CHAIN`);
    assert.equal(chainIdReadCount, 0, `${tag}: registry domain mismatch fails fast before any RPC call`);
    resetCounters();
    const ac = new AbortController();
    ac.abort();
    const aborted = await verifier.verify(baseInput(), ac.signal);
    assert.equal(aborted.ok === false && aborted.error.code === 'CANCELLED', true, `${tag}: pre-aborted signal fails CANCELLED`);

    // 3. Monotonic clock & RPC security fault injections!
    resetCounters();
    rpcCfg.clockDeltaOnChainId = -1;
    const backwardClock = await verifier.verify(baseInput());
    assert.equal(backwardClock.ok === false && backwardClock.error.code === 'UNAVAILABLE', true, `${tag}: backward monotonic clock fails UNAVAILABLE`);

    resetCounters();
    rpcCfg.clockDeltaOnChainId = 5_000;
    const timedOut = await verifier.verify(baseInput());
    assert.equal(timedOut.ok === false && timedOut.error.code === 'TIMEOUT', true, `${tag}: elapsed monotonic clock >= timeoutMs fails TIMEOUT`);

    resetCounters();
    rpcCfg.chainIdHex = '0x1';
    const wrongChain = await verifier.verify(baseInput());
    assert.equal(wrongChain.ok === false && wrongChain.error.code === 'WRONG_CHAIN', true, `${tag}: initial wrong eth_chainId fails WRONG_CHAIN`);

    resetCounters();
    rpcCfg.secondChainIdHex = '0x1';
    const finalChainDrift = await verifier.verify(baseInput());
    assert.equal(finalChainDrift.ok === false && finalChainDrift.error.code === 'WRONG_CHAIN', true, `${tag}: final eth_chainId recheck drift fails WRONG_CHAIN`);

    resetCounters();
    const badGen = `0x${'ee'.repeat(32)}`;
    rpcCfg.genesisHash = badGen;
    rpcCfg.secondGenesisHash = badGen;
    const wrongGenesis = await verifier.verify(baseInput());
    assert.equal(wrongGenesis.ok === false && wrongGenesis.error.code === 'WRONG_CHAIN', true, `${tag}: initial wrong genesis hash fails WRONG_CHAIN`);

    resetCounters();
    rpcCfg.secondGenesisHash = `0x${'ee'.repeat(32)}`;
    const finalGenesisDrift = await verifier.verify(baseInput());
    assert.equal(finalGenesisDrift.ok === false && finalGenesisDrift.error.code === 'WRONG_CHAIN', true, `${tag}: final genesis recheck drift fails WRONG_CHAIN`);

    resetCounters();
    rpcCfg.escrowCode = '0x6000';
    const badEscrow = await verifier.verify(baseInput());
    assert.equal(badEscrow.ok === false && badEscrow.error.code === 'INTEGRITY_FAILURE', true, `${tag}: escrow code hash mismatch fails INTEGRITY_FAILURE`);

    resetCounters();
    rpcCfg.erc1271Return = '0x' + '00'.repeat(32);
    const badMagic = await verifier.verify(baseInput());
    assert.equal(badMagic.ok === false && badMagic.error.code === 'UNAUTHORIZED', true, `${tag}: non-magic ERC-1271 return fails UNAUTHORIZED`);

    resetCounters();
    rpcCfg.walletCode2 = '0x60006000';
    const changedCode = await verifier.verify(baseInput());
    assert.equal(changedCode.ok === false && changedCode.error.code === 'INTEGRITY_FAILURE', true, `${tag}: wallet code mutation between reads fails INTEGRITY_FAILURE`);

    resetCounters();
    rpcCfg.reorgSecondBlock = true;
    const reorged = await verifier.verify(baseInput());
    assert.equal(reorged.ok === false && reorged.error.code === 'INTEGRITY_FAILURE', true, `${tag}: anchor reorg between reads fails INTEGRITY_FAILURE`);

    resetCounters();
    currentOk = false;
    const locked = await verifier.verify(baseInput());
    assert.equal(locked.ok === false && locked.error.code === 'LOCKED', true, `${tag}: isCurrent=false fails LOCKED`);

    resetCounters();
    rpcCfg.mutateRegistryMidFlight = true;
    const regDrift = await verifier.verify(baseInput());
    assert.equal(regDrift.ok === false && regDrift.error.code === 'CONFLICT', true, `${tag}: mid-flight registry drift fails CONFLICT`);

    // 4. dispose() immediately refuses subsequent calls with CANCELLED!
    verifier.dispose();
    const afterDispose = await verifier.verify(baseInput());
    assert.equal(afterDispose.ok === false && afterDispose.error.code === 'CANCELLED', true, `${tag}: verify after dispose() returns CANCELLED`);
  } finally {
    verifier.dispose();
  }
});

// ============================================================================
// TEST 3: Cross-Layer BasicEscrow.json ABI Oracle + evm-escrow + evm-submit EIP-1193 Reader
// ============================================================================
test('PBT: cross-layer BasicEscrow.json ABI oracle <-> evm-escrow decoders <-> createEip1193ChainReader', async () => {
  const seed = 0x11230001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=cross-layer-evm-escrow-submit`;

  // 1. Independently derive canonical Solidity ABI signatures & keccak256 selectors/topics from BasicEscrow.json (kills circular oracle)!
  const indepSelector = sig => toHex(keccak256(ENC.encode(sig)).subarray(0, 4));
  const indepTopic = sig => toHex(keccak256(ENC.encode(sig)));
  assert.equal(selectorOf(FUNCTION_SIGNATURES.approve), '095ea7b3', `${tag}: approve selector matches ERC-20 standard 095ea7b3`);
  assert.equal(selectorOf(FUNCTION_SIGNATURES.balanceOf), '70a08231', `${tag}: balanceOf selector matches ERC-20 standard 70a08231`);
  const abi = JSON.parse(await readFile(resolve(ROOT, 'contracts/evm/abi/BasicEscrow.json'), 'utf8'));
  const formatParamType = param => {
    if (param.type.startsWith('tuple')) {
      return `(${param.components.map(formatParamType).join(',')})${param.type.slice('tuple'.length)}`;
    }
    return param.type;
  };
  const abiByKind = { function: new Map(), event: new Map(), error: new Map() };
  for (const item of abi) {
    if (item.type === 'function' || item.type === 'event' || item.type === 'error') {
      const sig = `${item.name}(${(item.inputs ?? []).map(formatParamType).join(',')})`;
      abiByKind[item.type].set(item.name, sig);
    }
  }
  for (const fnName of ['fundNative', 'fundToken', 'release', 'refund', 'withdraw', 'tradeIdOf', 'getTrade', 'pendingWithdrawals']) {
    const abiSig = abiByKind.function.get(fnName);
    assert.equal(FUNCTION_SIGNATURES[fnName], abiSig, `${tag} fn=${fnName}: FUNCTION_SIGNATURES matches BasicEscrow.json ABI`);
    assert.equal(selectorOf(FUNCTION_SIGNATURES[fnName]), indepSelector(abiSig), `${tag} fn=${fnName}: selectorOf matches independent keccak256[0..4]`);
  }
  for (const [evName, sig] of Object.entries(EVENT_SIGNATURES)) {
    const abiSig = abiByKind.event.get(evName);
    assert.equal(sig, abiSig, `${tag} ev=${evName}: EVENT_SIGNATURES matches BasicEscrow.json ABI`);
    assert.equal(topicOf(sig), indepTopic(abiSig), `${tag} ev=${evName}: topicOf matches independent full keccak256`);
  }
  for (const [errName, sig] of Object.entries(ERROR_SIGNATURES)) {
    const abiSig = abiByKind.error.get(errName);
    assert.equal(sig, abiSig, `${tag} err=${errName}: ERROR_SIGNATURES matches BasicEscrow.json ABI`);
    assert.equal(selectorOf(sig), indepSelector(abiSig), `${tag} err=${errName}: error selector matches independent keccak256[0..4]`);
  }

  // 2. Calldata builders (`escrowCallFor`, `buildWithdraw`, `buildPendingWithdrawals`, `approveAmountFor`) & revert decoder!
  const escrow = `0x${randHex(rng, 19)}aa`;
  const token = `0x${randHex(rng, 19)}bb`;
  const seller = `0x${randHex(rng, 19)}11`;
  const buyer = `0x${randHex(rng, 19)}22`;
  const domain = { chainId: '31337', verifyingContract: escrow };
  const nativeTerms = {
    orderId: randHex(rng, 32),
    revision: '1',
    networkId: 'local-evm',
    deploymentId: 'escrow-local-v1',
    seller,
    buyer,
    assetKind: 'native',
    asset: ZERO_ADDRESS,
    amountBaseUnits: '250000000000000000',
    privateAgreementHash: randHex(rng, 32),
    capabilitiesHash: randHex(rng, 32),
    sellerNonce: randHex(rng, 32),
    acceptBeforeSeconds: '1750000600',
    escrowExpirySeconds: '1750007200',
  };
  const erc20Terms = { ...nativeTerms, assetKind: 'erc20', asset: token, amountBaseUnits: '50000000' };
  const nativeTradeId = evmTermsHash(domain, nativeTerms);

  // Tuple ABI layout after 4B selector + 32B head offset: word[6] (offset 2 + 8 + 64 + 6*64 = 458..522) is assetKind (0=native, 1=erc20)!
  const tupleAssetKindWord = callData => callData.slice(2 + 8 + 64 + 6 * 64, 2 + 8 + 64 + 7 * 64);

  const fundNatAction = escrowCallFor({ action: 'fund', domain, terms: nativeTerms });
  assert.equal(fundNatAction.expectedEscrowState, 'absent', `${tag}: native fund expects absent`);
  assert.equal(fundNatAction.call.to, escrow, `${tag}: native fund targets escrow`);
  assert.equal(fundNatAction.call.value, nativeTerms.amountBaseUnits, `${tag}: native fund sends exact principal wei`);
  assert.equal(fundNatAction.call.data.startsWith(`0x${indepSelector(FUNCTION_SIGNATURES.fundNative)}`), true, `${tag}: native fund uses fundNative selector`);
  assert.equal(tupleAssetKindWord(fundNatAction.call.data), padUintHex(0), `${tag}: fundNative encodes assetKind === 0`);

  const fundTokAction = escrowCallFor({ action: 'fund', domain, terms: erc20Terms });
  assert.equal(fundTokAction.expectedEscrowState, 'absent', `${tag}: erc20 fund expects absent`);
  assert.equal(fundTokAction.call.value, '0', `${tag}: erc20 fund sends zero msg.value`);
  assert.equal(fundTokAction.call.data.startsWith(`0x${indepSelector(FUNCTION_SIGNATURES.fundToken)}`), true, `${tag}: erc20 fund uses fundToken selector`);
  assert.equal(tupleAssetKindWord(fundTokAction.call.data), padUintHex(1), `${tag}: fundToken encodes assetKind === 1`);
  assert.equal(approveAmountFor(erc20Terms), erc20Terms.amountBaseUnits, `${tag}: approveAmountFor returns exact principal`);
  assert.throws(() => approveAmountFor(nativeTerms), EvmEscrowError, `${tag}: approveAmountFor refuses native terms`);

  const approveAction = escrowCallFor({ action: 'approve', token, spender: escrow, amountBaseUnits: erc20Terms.amountBaseUnits });
  assert.equal(approveAction.expectedEscrowState, 'absent', `${tag}: approve expects absent`);
  assert.equal(approveAction.call.to, token, `${tag}: approve targets token contract`);
  assert.equal(
    approveAction.call.data,
    `0x095ea7b3${padAddrHex(escrow)}${padUintHex(erc20Terms.amountBaseUnits)}`,
    `${tag}: approve calldata exact`,
  );
  const relAction = escrowCallFor({ action: 'release', escrow, tradeId: nativeTradeId });
  assert.equal(relAction.expectedEscrowState, 'funded', `${tag}: release expects funded`);
  assert.equal(relAction.call.data, `0x${indepSelector(FUNCTION_SIGNATURES.release)}${padWordHex(nativeTradeId)}`, `${tag}: release calldata exact`);
  const refAction = escrowCallFor({ action: 'refund', escrow, tradeId: nativeTradeId });
  assert.equal(refAction.expectedEscrowState, 'funded', `${tag}: refund expects funded`);
  assert.equal(refAction.call.data, `0x${indepSelector(FUNCTION_SIGNATURES.refund)}${padWordHex(nativeTradeId)}`, `${tag}: refund calldata exact`);

  const withdrawCall = buildWithdraw(escrow, buyer, ZERO_ADDRESS);
  assert.equal(withdrawCall.to, escrow, `${tag}: withdraw targets escrow`);
  assert.equal(withdrawCall.data, `0x${indepSelector(FUNCTION_SIGNATURES.withdraw)}${padAddrHex(buyer)}${padAddrHex(ZERO_ADDRESS)}`, `${tag}: withdraw calldata exact`);
  const pendingCall = buildPendingWithdrawals(escrow, buyer, token);
  assert.equal(pendingCall.data, `0x${indepSelector(FUNCTION_SIGNATURES.pendingWithdrawals)}${padAddrHex(buyer)}${padAddrHex(token)}`, `${tag}: pendingWithdrawals calldata exact`);

  // Revert decoding (zero-arg, typed-arg, and unknown selector refusal)!
  assert.deepEqual(decodeEscrowRevert(`0x${indepSelector(ERROR_SIGNATURES.NothingToWithdraw)}`), { name: 'NothingToWithdraw', args: [] }, `${tag}: decodes zero-arg NothingToWithdraw`);
  const revInvalidState = decodeEscrowRevert(`0x${indepSelector(ERROR_SIGNATURES.InvalidState)}${padWordHex(nativeTradeId)}${padUintHex(2)}`);
  assert.deepEqual(revInvalidState, { name: 'InvalidState', args: [nativeTradeId, '2'] }, `${tag}: decodes InvalidState(bytes32,uint8)`);
  const revDeadline = decodeEscrowRevert(`0x${indepSelector(ERROR_SIGNATURES.DeadlineOutOfRange)}${padUintHex(100)}${padUintHex(1800)}${padUintHex(86400)}`);
  assert.deepEqual(revDeadline, { name: 'DeadlineOutOfRange', args: ['100', '1800', '86400'] }, `${tag}: decodes DeadlineOutOfRange(uint64,uint256,uint256)`);
  assert.throws(
    () => decodeEscrowRevert('0xdeadbeef'),
    err => err instanceof EvmEscrowError && err.code === 'INTEGRITY_FAILURE',
    `${tag}: unknown revert selector fails INTEGRITY_FAILURE`,
  );

  // 3. Log decoding, stateFromLogs folding, decodeTrade invariants, tradeMatchesTerms & buildChainObservation!
  const fundedLog = {
    address: escrow,
    topics: [`0x${indepTopic(EVENT_SIGNATURES.Funded)}`, `0x${nativeTradeId}`, `0x${padAddrHex(seller)}`, `0x${padAddrHex(buyer)}`],
    data: `0x${padAddrHex(ZERO_ADDRESS)}${padUintHex(nativeTerms.amountBaseUnits)}${padUintHex(nativeTerms.escrowExpirySeconds)}`,
  };
  const releasedLog = {
    address: escrow,
    topics: [`0x${indepTopic(EVENT_SIGNATURES.Released)}`, `0x${nativeTradeId}`, `0x${padAddrHex(buyer)}`],
    data: `0x${padAddrHex(ZERO_ADDRESS)}${padUintHex(nativeTerms.amountBaseUnits)}`,
  };
  const deferredLog = {
    address: escrow,
    topics: [`0x${indepTopic(EVENT_SIGNATURES.PayoutDeferred)}`, `0x${nativeTradeId}`, `0x${padAddrHex(buyer)}`],
    data: `0x${padAddrHex(ZERO_ADDRESS)}${padUintHex(nativeTerms.amountBaseUnits)}`,
  };
  const withdrawnLog = {
    address: escrow,
    topics: [`0x${indepTopic(EVENT_SIGNATURES.Withdrawn)}`, `0x${padAddrHex(buyer)}`, `0x${padAddrHex(buyer)}`],
    data: `0x${padAddrHex(ZERO_ADDRESS)}${padUintHex(nativeTerms.amountBaseUnits)}`,
  };
  assert.equal(decodeEscrowLog(escrow, fundedLog).kind, 'Funded', `${tag}: decodes Funded log`);
  assert.equal(decodeEscrowLog(escrow, withdrawnLog).kind, 'Withdrawn', `${tag}: decodes Withdrawn log`);
  assert.throws(
    () => decodeEscrowLog(escrow, { ...fundedLog, address: token }),
    err => err instanceof EvmEscrowError && err.code === 'INTEGRITY_FAILURE',
    `${tag}: foreign-contract log refused INTEGRITY_FAILURE`,
  );
  assert.equal(stateFromLogs(escrow, nativeTradeId, [fundedLog, releasedLog, deferredLog, withdrawnLog]), 'released', `${tag}: stateFromLogs folds Funded->Released->PayoutDeferred->Withdrawn to released`);
  assert.throws(
    () => stateFromLogs(escrow, nativeTradeId, [releasedLog]),
    err => err instanceof EvmEscrowError && err.code === 'INTEGRITY_FAILURE',
    `${tag}: out-of-order Released without Funded refused`,
  );
  assert.throws(
    () => stateFromLogs(escrow, nativeTradeId, [fundedLog, fundedLog]),
    err => err instanceof EvmEscrowError && err.code === 'INTEGRITY_FAILURE',
    `${tag}: duplicate Funded log refused`,
  );

  // decodeTrade absent/non-zero & funded zero-party/zero-amount invariants (HIGH-6)!
  const absentAllZero = encodeTradeReturn({ seller: ZERO_ADDRESS, deadline: '0', stateIndex: 0, buyer: ZERO_ADDRESS, token: ZERO_ADDRESS, amount: '0' });
  assert.equal(decodeTrade(absentAllZero).state, 'absent', `${tag}: decodeTrade accepts canonical all-zero absent trade`);
  assert.throws(
    () => decodeTrade(encodeTradeReturn({ seller: ZERO_ADDRESS, deadline: '0', stateIndex: 0, buyer: ZERO_ADDRESS, token: ZERO_ADDRESS, amount: '1' })),
    err => err instanceof EvmEscrowError && err.code === 'INTEGRITY_FAILURE',
    `${tag}: decodeTrade refuses absent trade with non-zero amount`,
  );
  for (const [badLabel, badTrade] of [
    ['zero-seller', { seller: ZERO_ADDRESS, deadline: nativeTerms.escrowExpirySeconds, stateIndex: 1, buyer, token: ZERO_ADDRESS, amount: nativeTerms.amountBaseUnits }],
    ['zero-buyer', { seller, deadline: nativeTerms.escrowExpirySeconds, stateIndex: 1, buyer: ZERO_ADDRESS, token: ZERO_ADDRESS, amount: nativeTerms.amountBaseUnits }],
    ['zero-amount', { seller, deadline: nativeTerms.escrowExpirySeconds, stateIndex: 1, buyer, token: ZERO_ADDRESS, amount: '0' }],
  ]) {
    assert.throws(
      () => decodeTrade(encodeTradeReturn(badTrade)),
      err => err instanceof EvmEscrowError && err.code === 'INTEGRITY_FAILURE',
      `${tag} badTrade=${badLabel}: decodeTrade refuses corrupt funded trade`,
    );
  }

  const fundedReturn = encodeTradeReturn({
    seller,
    deadline: nativeTerms.escrowExpirySeconds,
    stateIndex: 1,
    buyer,
    token: ZERO_ADDRESS,
    amount: nativeTerms.amountBaseUnits,
  });
  const decodedTrade = decodeTrade(fundedReturn);
  assert.equal(decodedTrade.state, 'funded', `${tag}: decodeTrade decodes funded state`);
  assert.equal(tradeMatchesTerms(decodedTrade, nativeTerms), true, `${tag}: tradeMatchesTerms matches genuine terms`);
  assert.equal(tradeMatchesTerms(decodedTrade, { ...nativeTerms, seller: `0x${'9'.repeat(40)}` }), false, `${tag}: tradeMatchesTerms detects seller mismatch`);
  assert.equal(tradeMatchesTerms(decodedTrade, { ...nativeTerms, buyer: `0x${'8'.repeat(40)}` }), false, `${tag}: tradeMatchesTerms detects buyer mismatch`);
  assert.equal(tradeMatchesTerms(decodedTrade, { ...nativeTerms, assetKind: 'erc20', asset: token }), false, `${tag}: tradeMatchesTerms detects token mismatch`);
  assert.equal(tradeMatchesTerms(decodedTrade, { ...nativeTerms, amountBaseUnits: '250000000000000001' }), false, `${tag}: tradeMatchesTerms detects amount mismatch`);
  assert.equal(tradeMatchesTerms(decodedTrade, { ...nativeTerms, escrowExpirySeconds: '1750007201' }), false, `${tag}: tradeMatchesTerms detects deadline mismatch`);

  const binding = parseTradeBinding({ chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-local-v1', tradeId: nativeTradeId });
  const blockHash10 = `0x${randHex(rng, 32)}`;
  const obsOk = buildChainObservation(escrow, {
    binding,
    generation: 1,
    requestSequence: 2,
    getTradeReturn: fundedReturn,
    logs: [fundedLog],
    anchor: { height: '16', hash: blockHash10 },
    finality: 'finalized',
    observedAt: 1750000100,
  });
  assert.equal(obsOk.state, 'funded', `${tag}: buildChainObservation succeeds when getTrade & logs agree`);
  assert.throws(
    () => buildChainObservation(escrow, {
      binding,
      generation: 1,
      requestSequence: 2,
      getTradeReturn: fundedReturn,
      logs: [fundedLog, releasedLog],
      anchor: { height: '16', hash: blockHash10 },
      finality: 'finalized',
      observedAt: 1750000100,
    }),
    err => err instanceof EvmEscrowError && err.code === 'INTEGRITY_FAILURE',
    `${tag}: buildChainObservation refuses getTrade vs logs disagreement`,
  );

  // 4. createEip1193ChainReader end-to-end reads & fault injection!
  const txHash1 = `0x${randHex(rng, 32)}`;
  let headBlockReads = 0;
  let readerRpcCalls = 0;
  let abortMidFlight = null;
  const readerRpc = {
    getTradeReturn: fundedReturn,
    escrowCode: '0x6080',
    reorgHead: false,
    wrongTxHash: false,
    wrongReceiptHash: false,
  };
  const reader = createEip1193ChainReader({
    escrow,
    now: () => 1750000200,
    request: async ({ method, params = [] }) => {
      readerRpcCalls++;
      if (abortMidFlight !== null) {
        abortMidFlight.abort();
      }
      switch (method) {
        case 'eth_chainId':
          return '0x7a69';
        case 'eth_getBlockByNumber': {
          headBlockReads++;
          const numHex = params[0] === 'latest' || params[0] === 'finalized' ? '0x10' : params[0];
          const hash = readerRpc.reorgHead && headBlockReads >= 2 ? `0x${'dd'.repeat(32)}` : blockHash10;
          return { number: numHex, hash };
        }
        case 'eth_getTransactionCount':
          return '0x5';
        case 'eth_getTransactionByHash':
          return {
            hash: readerRpc.wrongTxHash ? `0x${'cc'.repeat(32)}` : txHash1,
            from: seller,
            to: escrow,
            nonce: '0x5',
            input: fundNatAction.call.data,
            value: `0x${BigInt(nativeTerms.amountBaseUnits).toString(16)}`,
            blockNumber: '0x10',
            blockHash: blockHash10,
            transactionIndex: '0x0',
          };
        case 'eth_getTransactionReceipt':
          return {
            transactionHash: readerRpc.wrongReceiptHash ? `0x${'bb'.repeat(32)}` : txHash1,
            blockNumber: '0x10',
            blockHash: blockHash10,
            status: '0x1',
            transactionIndex: '0x0',
            from: seller,
            to: escrow,
          };
        case 'eth_call':
          return readerRpc.getTradeReturn;
        case 'eth_getCode':
          return readerRpc.escrowCode;
        default:
          throw new Error(`unexpected ${method}`);
      }
    },
  });

  const sigOk = new AbortController().signal;
  const cidRes = await reader.chainId(sigOk);
  assert.equal(cidRes.ok && cidRes.value === '31337', true, `${tag}: reader.chainId decodes 31337`);
  const headRes = await reader.head('finalized', sigOk);
  assert.equal(headRes.ok && headRes.value.number === '16' && headRes.value.hash === blockHash10, true, `${tag}: reader.head('finalized') matches`);
  const nonceRes = await reader.transactionCount(seller, 'latest', sigOk);
  assert.equal(nonceRes.ok && nonceRes.value === '5', true, `${tag}: reader.transactionCount decodes 5`);
  const txRes = await reader.transaction(txHash1, sigOk);
  assert.equal(txRes.ok && txRes.value.from === seller && txRes.value.nonce === '5', true, `${tag}: reader.transaction validates fields`);
  const rcptRes = await reader.receipt(txHash1, sigOk);
  assert.equal(rcptRes.ok && rcptRes.value.status === 'success', true, `${tag}: reader.receipt decodes status=success`);

  headBlockReads = 0;
  const stateRes = await reader.escrowState(binding, '16', sigOk, blockHash10);
  assert.equal(stateRes.ok && stateRes.value === 'funded', true, `${tag}: reader.escrowState returns funded at pinned block`);

  // Reorg during escrowState MUST fail INTEGRITY_FAILURE!
  headBlockReads = 0;
  readerRpc.reorgHead = true;
  const reorgState = await reader.escrowState(binding, '16', sigOk, blockHash10);
  assert.equal(reorgState.ok === false && reorgState.error.code === 'INTEGRITY_FAILURE', true, `${tag}: reorg during escrowState fails INTEGRITY_FAILURE`);
  readerRpc.reorgHead = false;

  // Pre-deployment empty return + empty code -> 'absent'; deployed contract empty return -> INTEGRITY_FAILURE!
  headBlockReads = 0;
  readerRpc.getTradeReturn = '0x';
  readerRpc.escrowCode = '0x';
  const preDeployState = await reader.escrowState(binding, '16', sigOk, blockHash10);
  assert.equal(preDeployState.ok && preDeployState.value === 'absent', true, `${tag}: pre-deployment empty return + empty code resolves to absent`);
  headBlockReads = 0;
  readerRpc.escrowCode = '0x6080';
  const corruptEmptyReturn = await reader.escrowState(binding, '16', sigOk, blockHash10);
  assert.equal(corruptEmptyReturn.ok === false && corruptEmptyReturn.error.code === 'INTEGRITY_FAILURE', true, `${tag}: deployed contract returning 0x fails INTEGRITY_FAILURE`);

  // Reorg between block reads MUST fail INTEGRITY_FAILURE!
  headBlockReads = 0;
  readerRpc.getTradeReturn = fundedReturn;
  readerRpc.reorgHead = true;
  const reorgObs = await reader.escrowObservation(binding, { signal: sigOk, generation: 1, requestSequence: 3 });
  assert.equal(reorgObs.ok === false && reorgObs.error.code === 'INTEGRITY_FAILURE', true, `${tag}: reorg during escrowObservation fails INTEGRITY_FAILURE`);

  // Genuine escrowObservation succeeds with finality='pending'!
  headBlockReads = 0;
  readerRpc.reorgHead = false;
  const goodObs = await reader.escrowObservation(binding, { signal: sigOk, generation: 1, requestSequence: 4 });
  assert.equal(goodObs.ok && goodObs.value.state === 'funded' && goodObs.value.finality === 'pending', true, `${tag}: escrowObservation reports funded/pending`);

  // Hostile RPC returning wrong txHash (transaction & receipt) MUST fail INTEGRITY_FAILURE!
  readerRpc.wrongTxHash = true;
  const badTxRes = await reader.transaction(txHash1, sigOk);
  assert.equal(badTxRes.ok === false && badTxRes.error.code === 'INTEGRITY_FAILURE', true, `${tag}: mismatched txHash from RPC fails INTEGRITY_FAILURE`);
  readerRpc.wrongTxHash = false;

  readerRpc.wrongReceiptHash = true;
  const badRcptRes = await reader.receipt(txHash1, sigOk);
  assert.equal(badRcptRes.ok === false && badRcptRes.error.code === 'INTEGRITY_FAILURE', true, `${tag}: mismatched receipt transactionHash from RPC fails INTEGRITY_FAILURE`);
  readerRpc.wrongReceiptHash = false;

  // Pre-aborted signal MUST fail CANCELLED with ZERO RPC calls; post-await abort MUST also return CANCELLED!
  const callsBeforePreAbort = readerRpcCalls;
  const abortedAc = new AbortController();
  abortedAc.abort();
  const cancelledCid = await reader.chainId(abortedAc.signal);
  assert.equal(cancelledCid.ok === false && cancelledCid.error.code === 'CANCELLED', true, `${tag}: pre-aborted signal returns CANCELLED`);
  assert.equal(readerRpcCalls, callsBeforePreAbort, `${tag}: pre-aborted signal performs zero RPC calls`);

  const midAc = new AbortController();
  abortMidFlight = midAc;
  const postAwaitCancelled = await reader.chainId(midAc.signal);
  abortMidFlight = null;
  assert.equal(postAwaitCancelled.ok === false && postAwaitCancelled.error.code === 'CANCELLED', true, `${tag}: post-await abort returns CANCELLED`);
});

// ============================================================================
// TEST 4: Cross-Layer Exchange Checkpoint + NIP-59 Gift-Wrap Composition
// ============================================================================
test('PBT: cross-layer ExchangeCheckpoint parsing, seller-first ordering, legacy/bound tags & NIP-59 wrap verification', async () => {
  const seed = 0x11240001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=cross-layer-exchange-checkpoint`;

  const provider = createLocalNobleNostrProvider();
  const sellerSk = randBytes(rng, 32);
  sellerSk[0] = (sellerSk[0] & 0x7f) | 0x01;
  const buyerSk = randBytes(rng, 32);
  buyerSk[0] = (buyerSk[0] & 0x7f) | 0x02;
  const sellerIdent = { secretKey: sellerSk, publicKey: await provider.publicKey(sellerSk) };
  const buyerIdent = { secretKey: buyerSk, publicKey: await provider.publicKey(buyerSk) };

  const orderId = randHex(rng, 32);
  const ad = adAddress(sellerIdent.publicKey, orderId);
  const nonce = randHex(rng, 32);
  const termsHash = randHex(rng, 32);
  const buyerAddress = `0x${randHex(rng, 19)}44`;
  const nowSec = 1_750_000_000;

  const offerRumor = createUnsignedEvent(sellerIdent.publicKey, {
    kind: KIND_PRIVATE_DIRECT_MESSAGE,
    created_at: nowSec,
    tags: [['p', buyerIdent.publicKey]],
    content: JSON.stringify({ type: 'terms-offer', orderId }),
  });
  const acceptRumor = createUnsignedEvent(buyerIdent.publicKey, {
    kind: KIND_PRIVATE_DIRECT_MESSAGE,
    created_at: nowSec + 5,
    tags: [['p', sellerIdent.publicKey]],
    content: JSON.stringify({ type: 'terms-accept', orderId }),
  });
  const offerSeal = await createSeal(offerRumor, sellerIdent.secretKey, sellerIdent.publicKey, provider, nowSec);
  const offerWrap = await createGiftWrap(offerSeal, sellerIdent.publicKey, provider, nowSec);
  const acceptSeal = await createSeal(acceptRumor, buyerIdent.secretKey, sellerIdent.publicKey, provider, nowSec + 5);
  const acceptWrap = await createGiftWrap(acceptSeal, sellerIdent.publicKey, provider, nowSec + 5);

  const pairId = `${ad}|${buyerIdent.publicKey}`;
  const boundSession = {
    id: `${pairId}|${nonce}`,
    role: 'seller',
    ad,
    orderId,
    seller: sellerIdent.publicKey,
    buyer: buyerIdent.publicKey,
    buyerAddress,
    adExpiresAtSeconds: nowSec + 3600,
    adMin: '1000',
    adMax: '5000',
    adNetwork: 'local-evm',
    adAsset: 'native',
    adCurrency: 'USD',
    selected: true,
  };
  const legacySession = { ...boundSession, id: pairId };

  // 1. Supply history in BUYER-FIRST order -> parseExchangeCheckpoint MUST canonicalize to SELLER-FIRST & deep-freeze!
  const parsedBound = parseExchangeCheckpoint({
    format: EXCHANGE_CHECKPOINT_FORMAT,
    session: boundSession,
    history: [
      { type: 'terms-accept', admittedAtSeconds: nowSec + 5, wrap: acceptWrap },
      { type: 'terms-offer', admittedAtSeconds: nowSec, wrap: offerWrap },
    ],
  });
  assert.ok(parsedBound !== null, `${tag}: valid bound checkpoint parses`);
  assert.equal(Object.isFrozen(parsedBound) && Object.isFrozen(parsedBound.history), true, `${tag}: parsed checkpoint & history are frozen`);
  assert.equal(parsedBound.history[0].type, 'terms-offer', `${tag}: canonical history puts terms-offer first`);
  assert.equal(parsedBound.history[1].type, 'terms-accept', `${tag}: canonical history puts terms-accept second`);

  // Inclusive equal boundaries (adMin === adMax & offer.admittedAtSeconds === accept.admittedAtSeconds) MUST succeed!
  const parsedEqualBounds = parseExchangeCheckpoint({
    format: EXCHANGE_CHECKPOINT_FORMAT,
    session: { ...boundSession, adMin: '5000', adMax: '5000' },
    history: [
      { type: 'terms-offer', admittedAtSeconds: nowSec, wrap: offerWrap },
      { type: 'terms-accept', admittedAtSeconds: nowSec, wrap: acceptWrap },
    ],
  });
  assert.ok(parsedEqualBounds !== null, `${tag}: inclusive adMin === adMax and equal admittedAtSeconds parse cleanly`);

  // 2. Request matching & topic tag selection (bound vs legacy)!
  assert.equal(checkpointMatchesRequest(parsedBound.session, nonce), true, `${tag}: bound checkpoint matches its own request nonce`);
  assert.equal(checkpointMatchesRequest(parsedBound.session, randHex(rng, 32)), false, `${tag}: bound checkpoint refuses foreign request nonce`);
  const envStub = { recipient: buyerIdent.publicKey, ad, termsHash };
  assert.deepEqual(checkpointEnvelopeTags(parsedBound.session, envStub), envelopeTags(envStub), `${tag}: bound checkpoint uses current exchange topic tags`);

  const parsedLegacy = parseExchangeCheckpoint({
    format: EXCHANGE_CHECKPOINT_FORMAT,
    session: legacySession,
    history: [
      { type: 'terms-offer', admittedAtSeconds: nowSec, wrap: offerWrap },
      { type: 'terms-accept', admittedAtSeconds: nowSec + 5, wrap: acceptWrap },
    ],
  });
  assert.ok(parsedLegacy !== null, `${tag}: valid legacy checkpoint parses`);
  assert.equal(checkpointMatchesRequest(parsedLegacy.session, randHex(rng, 32)), true, `${tag}: legacy checkpoint matches any nonce`);
  assert.deepEqual(
    checkpointEnvelopeTags(parsedLegacy.session, envStub),
    envelopeTags(envStub, LEGACY_EXCHANGE_TOPIC),
    `${tag}: legacy checkpoint uses LEGACY_EXCHANGE_TOPIC tags`,
  );

  // 3. Exhaustive structural, cryptographic, temporal, and MAX_EXCHANGE_CHECKPOINT_BYTES refusals!
  const badTamperedWrap = { ...offerWrap, sig: (offerWrap.sig[0] === 'a' ? 'b' : 'a') + offerWrap.sig.slice(1) };
  const getterSession = { ...boundSession };
  Object.defineProperty(getterSession, 'selected', { enumerable: true, get: () => true });

  // Unshadowed buyer === seller session: session.id validly matches `${ad}|${seller}|${nonce}` so ONLY buyer === seller rejects!
  const selfBuyerSession = {
    ...boundSession,
    buyer: sellerIdent.publicKey,
    id: `${ad}|${sellerIdent.publicKey}|${nonce}`,
  };

  // Unshadowed MAX_EXCHANGE_CHECKPOINT_BYTES (> 196_608) refusal:
  // Each kind-1059 wrap has 85,000 `"` bytes (<= 90,000 maxContentBytes, ~170KB JSON <= 196,608 per wrap),
  // so verifyEventSync passes on BOTH wraps, while combined serialized checkpoint (~341KB) exceeds 196,608!
  const wrapLimits = { maxContentBytes: 90_000, maxTags: 4, maxTagItems: 4, maxTagItemBytes: 256, maxJsonBytes: MAX_EXCHANGE_CHECKPOINT_BYTES, allowedKinds: [1059] };
  const bigContent = '"'.repeat(85_000);
  const bigWrap1 = await signEvent({ kind: 1059, created_at: nowSec, tags: [['p', sellerIdent.publicKey]], content: bigContent }, sellerIdent.secretKey, provider, wrapLimits);
  const bigWrap2 = await signEvent({ kind: 1059, created_at: nowSec + 1, tags: [['p', sellerIdent.publicKey]], content: bigContent }, buyerIdent.secretKey, provider, wrapLimits);
  const oversizedCheckpoint = {
    format: EXCHANGE_CHECKPOINT_FORMAT,
    session: boundSession,
    history: [
      { type: 'terms-offer', admittedAtSeconds: nowSec, wrap: bigWrap1 },
      { type: 'terms-accept', admittedAtSeconds: nowSec + 5, wrap: bigWrap2 },
    ],
  };
  assert.equal(ENC.encode(JSON.stringify(oversizedCheckpoint)).byteLength > MAX_EXCHANGE_CHECKPOINT_BYTES, true, `${tag}: oversized checkpoint exceeds 196608 serialized bytes`);

  const badCheckpoints = [
    ['wrong-format', { format: 'wrong/v1', session: boundSession, history: [{ type: 'terms-offer', admittedAtSeconds: nowSec, wrap: offerWrap }, { type: 'terms-accept', admittedAtSeconds: nowSec + 5, wrap: acceptWrap }] }],
    ['buyer-selected-true', { format: EXCHANGE_CHECKPOINT_FORMAT, session: { ...boundSession, role: 'buyer', selected: true }, history: [{ type: 'terms-offer', admittedAtSeconds: nowSec, wrap: offerWrap }, { type: 'terms-accept', admittedAtSeconds: nowSec + 5, wrap: acceptWrap }] }],
    ['min-gt-max', { format: EXCHANGE_CHECKPOINT_FORMAT, session: { ...boundSession, adMin: '6000', adMax: '5000' }, history: [{ type: 'terms-offer', admittedAtSeconds: nowSec, wrap: offerWrap }, { type: 'terms-accept', admittedAtSeconds: nowSec + 5, wrap: acceptWrap }] }],
    ['zero-ad-expiry', { format: EXCHANGE_CHECKPOINT_FORMAT, session: { ...boundSession, adExpiresAtSeconds: 0 }, history: [{ type: 'terms-offer', admittedAtSeconds: nowSec, wrap: offerWrap }, { type: 'terms-accept', admittedAtSeconds: nowSec + 5, wrap: acceptWrap }] }],
    ['buyer-eq-seller-unshadowed', { format: EXCHANGE_CHECKPOINT_FORMAT, session: selfBuyerSession, history: [{ type: 'terms-offer', admittedAtSeconds: nowSec, wrap: offerWrap }, { type: 'terms-accept', admittedAtSeconds: nowSec + 5, wrap: acceptWrap }] }],
    ['duplicate-type', { format: EXCHANGE_CHECKPOINT_FORMAT, session: boundSession, history: [{ type: 'terms-offer', admittedAtSeconds: nowSec, wrap: offerWrap }, { type: 'terms-offer', admittedAtSeconds: nowSec + 5, wrap: acceptWrap }] }],
    ['duplicate-wrap-id', { format: EXCHANGE_CHECKPOINT_FORMAT, session: boundSession, history: [{ type: 'terms-offer', admittedAtSeconds: nowSec, wrap: offerWrap }, { type: 'terms-accept', admittedAtSeconds: nowSec + 5, wrap: offerWrap }] }],
    ['offer-after-accept', { format: EXCHANGE_CHECKPOINT_FORMAT, session: boundSession, history: [{ type: 'terms-offer', admittedAtSeconds: nowSec + 10, wrap: offerWrap }, { type: 'terms-accept', admittedAtSeconds: nowSec + 5, wrap: acceptWrap }] }],
    ['tampered-wrap-sig', { format: EXCHANGE_CHECKPOINT_FORMAT, session: boundSession, history: [{ type: 'terms-offer', admittedAtSeconds: nowSec, wrap: badTamperedWrap }, { type: 'terms-accept', admittedAtSeconds: nowSec + 5, wrap: acceptWrap }] }],
    ['getter-trap-session', { format: EXCHANGE_CHECKPOINT_FORMAT, session: getterSession, history: [{ type: 'terms-offer', admittedAtSeconds: nowSec, wrap: offerWrap }, { type: 'terms-accept', admittedAtSeconds: nowSec + 5, wrap: acceptWrap }] }],
    ['three-history-items', { format: EXCHANGE_CHECKPOINT_FORMAT, session: boundSession, history: [{ type: 'terms-offer', admittedAtSeconds: nowSec, wrap: offerWrap }, { type: 'terms-accept', admittedAtSeconds: nowSec + 5, wrap: acceptWrap }, { type: 'terms-accept', admittedAtSeconds: nowSec + 6, wrap: acceptWrap }] }],
    ['oversized-checkpoint-bytes', oversizedCheckpoint],
  ];
  for (const [label, bad] of badCheckpoints) {
    assert.equal(parseExchangeCheckpoint(bad), null, `${tag} bad=${label}: parseExchangeCheckpoint returns null`);
  }
  assert.equal(MAX_EXCHANGE_CHECKPOINT_BYTES, 196_608, `${tag}: MAX_EXCHANGE_CHECKPOINT_BYTES === 196608`);
});

// ============================================================================
// TEST 5: Cross-Layer Solana Policy + Intent State Machine + Submit Fault Injection
// ============================================================================
test('PBT: cross-layer Solana policy, 9x9 intent transition matrix, D9 sendMarked fault injection & reconciliation', async () => {
  const seed = 0x11250001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=cross-layer-solana-policy-intent-submit`;

  // 1. Solana policy constants, freeze-authority permits & settlementActions!
  assert.equal(BLOCKHASH_VALIDITY_BLOCKS, 150, `${tag}: BLOCKHASH_VALIDITY_BLOCKS === 150`);
  assert.equal(FINALIZED_LAG_SLOTS, 32, `${tag}: FINALIZED_LAG_SLOTS === 32`);
  assert.equal(TARGET_SLOT_MILLISECONDS, 400, `${tag}: TARGET_SLOT_MILLISECONDS === 400`);
  assert.equal(CLOCK_FAST_PERCENT, 250, `${tag}: CLOCK_FAST_PERCENT === 250`);
  assert.equal(LANDING_BOUND_SECONDS, 182, `${tag}: LANDING_BOUND_SECONDS === 182`);
  assert.equal(DEFAULT_FUNDING_SUBMIT_MARGIN_SECONDS, '300', `${tag}: DEFAULT_FUNDING_SUBMIT_MARGIN_SECONDS === 300`);
  assert.equal(DEFAULT_RELEASE_MARGIN_SECONDS, '300', `${tag}: DEFAULT_RELEASE_MARGIN_SECONDS === 300`);

  assert.equal(parseFreezeAuthorityPermits(undefined).size, 0, `${tag}: undefined permits yields empty map`);
  const mintA = base58Encode(randBytes(rng, 32));
  const authA = base58Encode(randBytes(rng, 32));
  const authB = base58Encode(randBytes(rng, 32));
  const permits = parseFreezeAuthorityPermits([{ mint: mintA, freezeAuthority: authA }]);
  assert.equal(freezeAuthorityPermitted(permits, mintA, null), true, `${tag}: null freezeAuthority always permitted`);
  assert.equal(freezeAuthorityPermitted(permits, mintA, authA), true, `${tag}: exact permitted freezeAuthority accepted`);
  assert.equal(freezeAuthorityPermitted(permits, mintA, authB), false, `${tag}: rotated freezeAuthority refused`);
  assert.equal(freezeAuthorityPermitted(permits, base58Encode(randBytes(rng, 32)), authA), false, `${tag}: unpermitted mint refused`);

  // 64 unique permits allowed; 65th, duplicate mint, and accessor getter MUST throw exact fixed message!
  const permitErrMatcher = { message: 'Invalid Solana freeze-authority permits.' };
  const maxPermits = Array.from({ length: 64 }, () => ({ mint: base58Encode(randBytes(rng, 32)), freezeAuthority: authA }));
  assert.equal(parseFreezeAuthorityPermits(maxPermits).size, 64, `${tag}: 64 unique permits accepted`);
  assert.throws(() => parseFreezeAuthorityPermits([...maxPermits, { mint: base58Encode(randBytes(rng, 32)), freezeAuthority: authA }]), permitErrMatcher, `${tag}: 65th permit refused`);
  assert.throws(() => parseFreezeAuthorityPermits([{ mint: mintA, freezeAuthority: authA }, { mint: mintA, freezeAuthority: authB }]), permitErrMatcher, `${tag}: duplicate mint refused`);
  const getterPermit = { freezeAuthority: authA };
  Object.defineProperty(getterPermit, 'mint', { enumerable: true, get: () => mintA });
  assert.throws(() => parseFreezeAuthorityPermits([getterPermit]), permitErrMatcher, `${tag}: getter-trap permit refused`);

  const mkSnap = (state, deadlineSeconds, timestampSeconds) => ({
    escrow: state === null ? null : { state, deadlineSeconds },
    live: { timestampSeconds },
  });
  const actBeforeMargin = settlementActions(mkSnap('funded', '2000', '1699'), '300');
  assert.equal(actBeforeMargin.ok && actBeforeMargin.value.release === true && actBeforeMargin.value.refund === false, true, `${tag}: funded before release margin opens release only`);
  const actInMargin = settlementActions(mkSnap('funded', '2000', '1700'), '300');
  assert.equal(actInMargin.ok && actInMargin.value.release === false && actInMargin.value.refund === false, true, `${tag}: funded inside release margin closes both release and refund`);
  const actAtDeadline = settlementActions(mkSnap('funded', '2000', '2000'), '300');
  assert.equal(actAtDeadline.ok && actAtDeadline.value.release === false && actAtDeadline.value.refund === true, true, `${tag}: funded at deadline opens refund only`);
  const actUnfunded = settlementActions(mkSnap(null, '2000', '1500'), '300');
  assert.equal(actUnfunded.ok && actUnfunded.value.release === false && actUnfunded.value.refund === false, true, `${tag}: absent escrow opens neither release nor refund`);
  // Unshadowed funded && guard on release: 'released' escrow with timestamp well before release margin (releaseOpen===true) MUST still yield release=false!
  const actAlreadyReleased = settlementActions(mkSnap('released', '2000', '1500'), '300');
  assert.equal(actAlreadyReleased.ok && actAlreadyReleased.value.release === false && actAlreadyReleased.value.refund === false, true, `${tag}: already-released escrow before margin closes release (unshadowed)`);
  const actBadMargin = settlementActions(mkSnap('funded', '2000', '1500'), 'not-a-number');
  assert.equal(actBadMargin.ok === false && actBadMargin.error.code === 'INVALID_INPUT', true, `${tag}: invalid releaseMargin fails INVALID_INPUT`);

  // 2. Exhaustive 9x9 Solana intent transition matrix + legacy signed cancellation + effectVisible + checkJournalObservation!
  const registry = makeSolanaRegistry();
  const solTerms = makeSolanaTerms('native', { seller: SOL_SELLER.address, buyer: SOL_BUYER.address, sellerNonce: randHex(rng, 32) });
  const solBinding = bindingOf(solTerms);
  const bound = bindTrade(registry, solBinding, solTerms);
  const bh = base58Encode(randBytes(rng, 32));
  const fundIx = buildFundNative(bound).value;
  const msgBytes = compileLegacyMessage(SOL_SELLER.address, [fundIx], bh);
  const msgB64 = Buffer.from(msgBytes).toString('base64');
  const sigB58 = base58Encode(ed25519.sign(msgBytes, SOL_SELLER.seed));
  const profileId = randHex(rng, 16);

  const mkIntent = (state, overrides = {}) => {
    const needsSig = state !== 'prepared' && state !== 'dropped' && state !== 'cancelled';
    const needsMark = state === 'sendMarked' || state === 'sent' || state === 'unknown';
    const outcome = state === 'finalized' ? { slot: '50', err: null }
      : state === 'failed' ? { slot: '50', err: 'InstructionError:0:Custom:6004' } : null;
    return parseSolanaIntent({
      format: SOLANA_INTENT_FORMAT,
      intentId: encodeBase64url(randBytes(rng, 32)),
      binding: solBinding,
      genesisHash: COMPILED_GENESIS,
      programId: SUPPORT_PROGRAM,
      programDataSha256: SUPPORT_PIN,
      escrow: bound.escrow.address,
      action: 'fund',
      role: 'seller',
      feePayer: SOL_SELLER.address,
      expectedEscrowState: 'absent',
      message: msgB64,
      blockhash: bh,
      blockhashSlot: '10',
      lastValidBlockHeight: '160',
      signature: needsSig ? sigB58 : null,
      state,
      sendMarkedAt: needsMark ? 1005 : null,
      outcome,
      replacementOf: null,
      originProfileId: profileId,
      createdAt: 1000,
      updatedAt: 1010,
      ...overrides,
    });
  };

  const allStates = Object.keys(SOLANA_TRANSITIONS);
  assert.equal(allStates.length, 9, `${tag}: SOLANA_TRANSITIONS covers all 9 states`);
  assert.deepEqual(TERMINAL_STATES, ['finalized', 'failed', 'dropped', 'cancelled'], `${tag}: TERMINAL_STATES exact`);

  for (const from of allStates) {
    const cur = mkIntent(from);
    assert.equal(isTerminal(cur), TERMINAL_STATES.includes(from), `${tag} from=${from}: isTerminal matches unsigned terminal states`);
    for (const to of allStates) {
      const allowed = SOLANA_TRANSITIONS[from].includes(to);
      const changes = to === 'signed' ? { signature: sigB58 }
        : to === 'finalized' ? { outcome: { slot: '60', err: null } }
          : to === 'failed' ? { outcome: { slot: '60', err: 'AccountInUse' } } : {};
      if (allowed) {
        // Test backward clock clamping (`now = 999 < 1010`) AND forward advance (`now = 1025 > 1010`)!
        const nextBack = transitionIntent(cur, to, 999, changes);
        assert.equal(nextBack.state, to, `${tag} ${from}->${to}: legal transition succeeds`);
        assert.equal(nextBack.updatedAt, 1010, `${tag} ${from}->${to}: updatedAt never moves backwards`);
        const nextFwd = transitionIntent(cur, to, 1025, changes);
        assert.equal(nextFwd.updatedAt, 1025, `${tag} ${from}->${to}: updatedAt advances when now > current.updatedAt`);
        if (to === 'sendMarked') {
          assert.equal(nextBack.sendMarkedAt, 1010, `${tag} ${from}->${to}: sendMarkedAt pinned on mark`);
        } else if (cur.sendMarkedAt !== null) {
          assert.equal(nextBack.sendMarkedAt, cur.sendMarkedAt, `${tag} ${from}->${to}: sendMarkedAt never cleared (D9)`);
        }
      } else {
        assert.throws(
          () => transitionIntent(cur, to, 1020, changes),
          err => failureOf(err) === 'CONFLICT',
          `${tag} ${from}->${to}: illegal transition refused with CONFLICT`,
        );
      }
    }
  }

  // Legacy signed cancellation: NOT terminal, CAN transition to finalized/failed/dropped, CANNOT transition to sendMarked!
  const legacySignedCancel = mkIntent('cancelled', { signature: sigB58 });
  assert.equal(isLegacySignedCancellation(legacySignedCancel), true, `${tag}: signed cancelled record flagged as legacy signed cancellation`);
  assert.equal(isTerminal(legacySignedCancel), false, `${tag}: legacy signed cancellation is NOT terminal until reconciled`);
  assert.equal(transitionIntent(legacySignedCancel, 'dropped', 1020).state, 'dropped', `${tag}: legacy signed cancellation reconciles to dropped`);
  assert.equal(transitionIntent(legacySignedCancel, 'finalized', 1020, { outcome: { slot: '60', err: null } }).state, 'finalized', `${tag}: legacy signed cancellation reconciles to finalized`);
  assert.equal(transitionIntent(legacySignedCancel, 'failed', 1020, { outcome: { slot: '60', err: 'AccountInUse' } }).state, 'failed', `${tag}: legacy signed cancellation reconciles to failed`);
  assert.throws(
    () => transitionIntent(legacySignedCancel, 'sendMarked', 1020),
    err => failureOf(err) === 'CONFLICT',
    `${tag}: legacy signed cancellation cannot transition to sendMarked`,
  );

  // verifyIntentForTrade binding/chain/pin/escrow checks + effectVisible across ALL 4 actions + checkJournalObservation!
  const validFundIntent = mkIntent('finalized');
  verifyIntentForTrade(validFundIntent, bound);
  assert.throws(() => verifyIntentForTrade(mkIntent('prepared', { genesisHash: base58Encode(randBytes(rng, 32)) }), bound), err => failureOf(err) === 'WRONG_CHAIN', `${tag}: wrong genesisHash fails WRONG_CHAIN`);
  assert.throws(() => verifyIntentForTrade(mkIntent('prepared', { programDataSha256: randHex(rng, 32) }), bound), err => failureOf(err) === 'WRONG_CHAIN', `${tag}: wrong programDataSha256 pin fails WRONG_CHAIN`);
  assert.throws(() => verifyIntentForTrade(mkIntent('prepared', { escrow: base58Encode(randBytes(rng, 32)) }), bound), err => failureOf(err) === 'INTEGRITY_FAILURE', `${tag}: wrong escrow PDA fails INTEGRITY_FAILURE`);

  const mkActionIntent = (action, expectedEscrowState, ix) => {
    const mBytes = compileLegacyMessage(SOL_SELLER.address, [ix], bh);
    return mkIntent('finalized', {
      action,
      expectedEscrowState,
      message: Buffer.from(mBytes).toString('base64'),
      signature: base58Encode(ed25519.sign(mBytes, SOL_SELLER.seed)),
    });
  };
  const releaseIntent = mkActionIntent('release', 'funded', buildRelease(bound).value);
  const refundIntent = mkActionIntent('refund', 'funded', buildRefund(bound).value);
  const payoutIntent = mkActionIntent('payout', 'released', buildPayout(bound, 'released').value);
  assert.equal(effectVisible(validFundIntent, 'funded', false), true, `${tag}: finalized fund effect visible on funded`);
  assert.equal(effectVisible(validFundIntent, 'absent', false), false, `${tag}: finalized fund effect NOT visible on absent`);
  assert.equal(effectVisible(releaseIntent, 'released', false), true, `${tag}: finalized release effect visible on released`);
  assert.equal(effectVisible(releaseIntent, 'funded', false), false, `${tag}: finalized release effect NOT visible on funded`);
  assert.equal(effectVisible(refundIntent, 'refunded', false), true, `${tag}: finalized refund effect visible on refunded`);
  assert.equal(effectVisible(refundIntent, 'funded', false), false, `${tag}: finalized refund effect NOT visible on funded`);
  assert.equal(effectVisible(payoutIntent, 'released', true), true, `${tag}: finalized payout effect visible when released & paidOut=true`);
  assert.equal(effectVisible(payoutIntent, 'released', false), false, `${tag}: finalized payout effect NOT visible when paidOut=false`);

  checkJournalObservation([validFundIntent], '50', 'funded', false);
  assert.throws(() => checkJournalObservation([validFundIntent], '49', 'funded', false), err => failureOf(err) === 'INTEGRITY_FAILURE', `${tag}: slot rollback behind outcome.slot fails INTEGRITY_FAILURE`);
  assert.throws(() => checkJournalObservation([validFundIntent], '55', 'absent', false), err => failureOf(err) === 'INTEGRITY_FAILURE', `${tag}: missing finalized effect fails INTEGRITY_FAILURE`);

  // 3. Submit helpers (`SEND_CONFIG`, `isSolanaSendRpc`, `summarizeTransactionError`) + full D9 fault-injection pipeline over real EncryptedVaultService!
  assert.equal(MAX_PROCESSING_AGE, 150, `${tag}: MAX_PROCESSING_AGE === 150`);
  assert.deepEqual(SEND_CONFIG, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }, `${tag}: SEND_CONFIG disables preflight and retries`);
  assert.equal(isSolanaSendRpc({ sendTransaction: async () => '' }), true, `${tag}: isSolanaSendRpc accepts valid port`);
  assert.equal(isSolanaSendRpc({}), false, `${tag}: isSolanaSendRpc refuses missing sendTransaction`);
  assert.equal(isSolanaSendRpc(null), false, `${tag}: isSolanaSendRpc refuses null`);

  for (const [errInput, expected] of [
    ['AccountInUse', 'AccountInUse'],
    [{ BlockhashNotFound: null }, 'BlockhashNotFound'],
    [{ InstructionError: [0, { Custom: 6004 }] }, 'InstructionError:0:Custom:6004'],
    [{ InstructionError: [2, 'InvalidAccountData'] }, 'InstructionError:2:InvalidAccountData'],
    [{ InstructionError: [999, 'Overflow'] }, 'Unrecognized'],
    ['bad error with spaces!', 'Unrecognized'],
  ]) {
    const label = summarizeTransactionError(errInput);
    assert.equal(label, expected, `${tag} txErr=${expected}: summarizeTransactionError exact`);
    assert.equal(ERROR_LABEL.test(label), true, `${tag} txErr=${expected}: summary satisfies ERROR_LABEL regex`);
  }

  // Real EncryptedVaultService + SolanaVaultJournal + scripted cluster + Wallet Standard fake!
  const store = new MemoryVaultStore();
  const vault = new EncryptedVaultService(store, webcrypto, { lifecycle: false });
  const cluster = makeCluster(solTerms, { absent: true });
  const walletFake = makeWallet([SOL_SELLER, SOL_BUYER]);
  let clockTick = 1_000;
  let randCounter = 1;

  try {
    const created = await vault.create('solana-submit-passphrase');
    assert.equal(created.ok, true, `${tag}: vault.create succeeds for Solana submit test`);
    const journal = new SolanaVaultJournal(vault, created.value);
    try {
      const ctx = {
        rpc: cluster.rpc,
        sendRpc: cluster.sendRpc,
        journal,
        clock: { now: () => clockTick++ },
        random: len => {
          const out = new Uint8Array(len);
          for (let i = 0; i < len; i++) out[i] = ((randCounter * 37 + i * 13) & 0xff) || 1;
          randCounter++;
          return out;
        },
        timeoutMs: 2_000,
        floors: new Map(),
      };

      const chainReader = new SolanaChainReader({ registry, rpc: cluster.rpc, timeoutMs: 2_000 });
      try {
        const snapRes = await readTrustedSnapshot(chainReader, bound, {
          generation: 1,
          requestSequence: 1,
          signal: new AbortController().signal,
        });
        assert.equal(snapRes.ok, true, `${tag}: readTrustedSnapshot succeeds on scripted cluster`);
        const planRes = planFund(bound, snapRes.value, 'seller', SOL_MARGINS);
        assert.equal(planRes.ok, true, `${tag}: planFund builds valid native funding plan`);
        const plan = planRes.value;

        // anchorBlockhash returns finalized blockhash with lastValidBlockHeight === height + 150,
        // and refuses mismatched lastValidBlockHeight & wrong genesisHash!
        const anchored = await anchorBlockhash(ctx, bound, plan);
        assert.equal(anchored.lastValidBlockHeight, cluster.height + MAX_PROCESSING_AGE, `${tag}: anchorBlockhash binds exact lastValidBlockHeight`);

        cluster.handle = input => {
          if (input.method === 'getLatestBlockhash') {
            return { context: { slot: cluster.slot }, value: { blockhash: cluster.hashOf(cluster.slot), lastValidBlockHeight: cluster.height + MAX_PROCESSING_AGE - 1 } };
          }
          return undefined;
        };
        await assert.rejects(
          () => anchorBlockhash(ctx, bound, plan),
          err => failureOf(err) === 'INTEGRITY_FAILURE',
          `${tag}: anchorBlockhash refuses lastValidBlockHeight !== height + 150`,
        );
        cluster.handle = input => (input.method === 'getGenesisHash' ? base58Encode(randBytes(rng, 32)) : undefined);
        await assert.rejects(
          () => anchorBlockhash(ctx, bound, plan),
          err => failureOf(err) === 'WRONG_CHAIN',
          `${tag}: anchorBlockhash refuses mismatched genesisHash`,
        );
        cluster.handle = undefined;

        // Cancel path on unsigned prepared intent: prepare -> recheckPreparedBlockhash -> cancelIntent -> cancelled!
        const prepCancel = await prepareIntent(ctx, bound, plan, null);
        assert.equal(prepCancel.record.state, 'prepared', `${tag}: prepareIntent writes prepared record`);
        await recheckPreparedBlockhash(ctx, bound, prepCancel.record, plan);
        // recheckPreparedBlockhash refuses height > lastValidBlockHeight with EXPIRED (even while isBlockhashValid=true)!
        cluster.handle = input => (input.method === 'getBlockHeight' ? Number(prepCancel.record.lastValidBlockHeight) + 1 : undefined);
        await assert.rejects(
          () => recheckPreparedBlockhash(ctx, bound, prepCancel.record, plan),
          err => failureOf(err) === 'EXPIRED',
          `${tag}: recheckPreparedBlockhash refuses blockHeight > lastValidBlockHeight with EXPIRED`,
        );
        // recheckPreparedBlockhash refuses expired blockhash when isBlockhashValid returns false!
        cluster.handle = input => (input.method === 'isBlockhashValid' ? { context: { slot: cluster.slot }, value: false } : undefined);
        await assert.rejects(
          () => recheckPreparedBlockhash(ctx, bound, prepCancel.record, plan),
          err => failureOf(err) === 'EXPIRED',
          `${tag}: recheckPreparedBlockhash refuses invalid blockhash with EXPIRED`,
        );
        cluster.handle = undefined;

        const cancelled = await cancelIntent(ctx, bound, prepCancel);
        assert.equal(cancelled.record.state === 'cancelled' && cancelled.record.signature === null, true, `${tag}: cancelIntent cancels unsigned prepared intent`);

        // Full D9 fault-injection path: prepare -> signIntent -> markAndSend (RPC throws!) -> state='unknown', sendMarkedAt preserved, EXACTLY 1 send call with exact SEND_CONFIG!
        const prep2 = await prepareIntent(ctx, bound, plan, null);
        const sessionRes = await connectWalletRole(walletFake.wallet, bound, 'seller', SOL_WALLET_CHAIN);
        assert.equal(sessionRes.ok, true, `${tag}: connectWalletRole binds seller Wallet Standard session`);
        const signedStored = await signIntent(ctx, bound, prep2, sessionRes.value);
        assert.equal(signedStored.record.state, 'signed', `${tag}: signIntent validates wallet signature and writes signed`);

        // Cancelling a SIGNED intent MUST fail CONFLICT!
        await assert.rejects(
          () => cancelIntent(ctx, bound, signedStored),
          err => failureOf(err) === 'CONFLICT',
          `${tag}: cancelIntent refuses already-signed intent with CONFLICT`,
        );

        // Inject RPC broadcast failure AFTER sendMarked CAS write!
        cluster.sendBehavior = () => { throw new Error('simulated-rpc-socket-reset'); };
        const afterFaultSend = await markAndSend(ctx, bound, signedStored, signedStored.signed);
        assert.equal(cluster.sendCalls.length, 1, `${tag}: markAndSend broadcasts EXACTLY once (never auto-resends on error)`);
        assert.deepEqual(cluster.sendCalls[0].rpcOptions, SEND_CONFIG, `${tag}: sendOnce forwards exact SEND_CONFIG (skipPreflight=true, maxRetries=0)`);
        assert.equal(afterFaultSend.record.state, 'unknown', `${tag}: thrown sendTransaction transitions sendMarked -> unknown`);
        assert.equal(typeof afterFaultSend.record.sendMarkedAt === 'number', true, `${tag}: sendMarkedAt preserved after uncertain broadcast (D9)`);

        // Observe while height === lastValidBlockHeight -> MUST stay 'open' (inclusive boundary, off-by-one guard)!
        const lastValid = Number(afterFaultSend.record.lastValidBlockHeight);
        cluster.advance(lastValid - cluster.height, 60);
        assert.equal(cluster.height, lastValid, `${tag}: cluster height equals exact lastValidBlockHeight`);
        const obsAtBoundary = await observeIntent(ctx, bound, afterFaultSend.record);
        assert.equal(obsAtBoundary.kind, 'open', `${tag}: height === lastValidBlockHeight remains open (not prematurely dropped)`);

        // Advance 1 more block past lastValidBlockHeight:
        // FIRST test truncated RPC ledger history (firstAvailableBlock > blockhashSlot) -> MUST stay 'open' (HIGH-8)!
        cluster.advance(1, 1);
        assert.equal(cluster.height, lastValid + 1, `${tag}: cluster height exceeds lastValidBlockHeight by 1`);
        cluster.firstAvailableBlock = Number(afterFaultSend.record.blockhashSlot) + 1;
        const obsPruned = await observeIntent(ctx, bound, afterFaultSend.record);
        assert.equal(obsPruned.kind, 'open', `${tag}: pruned RPC history (firstAvailableBlock > blockhashSlot) stays open instead of falsely dropping`);

        // THEN restore full ledger history (firstAvailableBlock = 0) -> definitively 'dropped' -> applyObservation writes 'dropped' while keeping sendMarkedAt!
        cluster.firstAvailableBlock = 0;
        const obsDropped = await observeIntent(ctx, bound, afterFaultSend.record);
        assert.equal(obsDropped.kind, 'dropped', `${tag}: height > lastValidBlockHeight with absent status & full history observes dropped`);
        const appliedDrop = await applyObservation(ctx, bound, afterFaultSend, obsDropped);
        assert.equal(appliedDrop.record.state, 'dropped', `${tag}: applyObservation transitions unknown -> dropped`);
        assert.equal(appliedDrop.record.sendMarkedAt, afterFaultSend.record.sendMarkedAt, `${tag}: terminal dropped record retains monotonic sendMarkedAt (D9)`);
      } finally {
        chainReader.dispose();
      }
    } finally {
      journal.dispose();
    }
  } finally {
    vault.dispose();
  }
});
