import test from 'node:test';
import assert from 'node:assert/strict';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { encodePrivateAgreement, encodeCapabilities } from '../../domain/index.ts';
import { adAddress, encodeEnvelopeV2 } from '../../exchange/index.ts';
import {
  TRADE_TERMS_TYPE,
  DOMAIN_TYPE,
  EvmTermsError,
  keccak256,
  uintWord,
  addressWord,
  bytes32Word,
  stringWord,
  eip712Digest,
  domainSeparator,
  tradeTermsStructHash,
  evmTermsHash,
  verifyEoaSignature,
  verifyEoaAcceptance,
} from '../src/evm-terms.ts';
import {
  PEER_ACCEPTANCE_TYPE,
  snapshotPeerAcceptance,
  peerAcceptanceHash,
  resolvePeerDomain,
  verifyEoaPeerAcceptance,
  peerAcceptanceTypedData,
} from '../src/evm-peer-acceptance.ts';
import {
  MAX_PEER_MESSAGE_LIFETIME_SECONDS,
  parseCandidatePeerEnvelope,
  verifyCandidatePeerEnvelope,
} from '../src/evm-peer-envelope.ts';
import {
  EvmEscrowError,
  selectorOf,
  topicOf,
  FUNCTION_SIGNATURES,
  EVENT_SIGNATURES,
  ERROR_SIGNATURES,
  buildFundNative,
  buildFundToken,
  buildTradeIdOf,
  buildRelease,
  buildRefund,
  buildGetTrade,
  buildWithdraw,
  approveAmountFor,
  buildErc20Approve,
  buildPendingWithdrawals,
  buildErc20BalanceOf,
  decodeEscrowLog,
  decodeTrade,
  tradeMatchesTerms,
  stateFromLogs,
  buildChainObservation,
  decodeEscrowRevert,
} from '../src/evm-escrow.ts';
import { verifyEvmAgreementBundle } from '../src/evm-agreement.ts';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HEX = '0123456789abcdef';
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const U64_MAX = (1n << 64n) - 1n;
const U256_MAX = (1n << 256n) - 1n;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const utf8 = new TextEncoder();

// Independent literal EIP-712 type strings (never imported from SUT inside independent hash oracles).
const EXPECTED_DOMAIN_TYPE = 'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)';
const EXPECTED_TRADE_TERMS_TYPE =
  'TradeTerms(uint8 v,bytes32 orderId,uint64 revision,string networkId,string deploymentId,address seller,' +
  'address buyer,uint8 assetKind,address asset,uint256 amountBaseUnits,bytes32 privateAgreementHash,bytes32 capabilitiesHash,' +
  'bytes32 sellerNonce,uint64 acceptBeforeSeconds,uint64 escrowExpirySeconds,uint8 mode)';
const EXPECTED_PEER_ACCEPTANCE_TYPE =
  'PeerAcceptance(uint8 v,bytes32 termsHash,uint8 role,address account,bytes32 ownMessagingKey,bytes32 counterpartyMessagingKey,uint64 notAfterSeconds)';

// Independent literal BasicEscrow custom-error ABI signatures (20 total).
const EXPECTED_ERROR_SIGNATURES = Object.freeze({
  InvalidTerms: 'InvalidTerms()',
  SellerNonceUsed: 'SellerNonceUsed(address,bytes32)',
  AcceptanceExpired: 'AcceptanceExpired(uint64)',
  TradeIdUsed: 'TradeIdUsed(bytes32)',
  InvalidBuyer: 'InvalidBuyer(address)',
  ZeroAmount: 'ZeroAmount()',
  UnsupportedAsset: 'UnsupportedAsset(address)',
  DeadlineOutOfRange: 'DeadlineOutOfRange(uint64,uint256,uint256)',
  IncorrectDeposit: 'IncorrectDeposit(uint256,uint256)',
  InvalidState: 'InvalidState(bytes32,uint8)',
  Unauthorized: 'Unauthorized(address)',
  DeadlinePassed: 'DeadlinePassed(uint64)',
  DeadlineNotReached: 'DeadlineNotReached(uint64)',
  InsufficientGas: 'InsufficientGas(uint256,uint256)',
  NothingToWithdraw: 'NothingToWithdraw()',
  WithdrawalFailed: 'WithdrawalFailed()',
  InvalidAllowlistEntry: 'InvalidAllowlistEntry(address)',
  AllowlistTooLarge: 'AllowlistTooLarge(uint256)',
  ReentrancyGuardReentrantCall: 'ReentrancyGuardReentrantCall()',
  SafeERC20FailedOperation: 'SafeERC20FailedOperation(address)',
});

const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));
const toHex = bytes => Buffer.from(bytes).toString('hex');
const fromHex = str => Uint8Array.from(Buffer.from(str, 'hex'));

function randHex(rng, length) {
  let out = '';
  for (let i = 0; i < length; i++) out += HEX[Math.floor(rng() * 16)];
  return out;
}

function randBytes(rng, length) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = Math.floor(rng() * 256);
  return out;
}

function randSecpKey(rng) {
  for (;;) {
    const sk = randBytes(rng, 32);
    const val = BigInt(`0x${toHex(sk)}`);
    if (val > 0n && val < SECP256K1_N) return sk;
  }
}

function evmAddressOf(sk) {
  const uncompressed = secp256k1.getPublicKey(sk, false);
  return `0x${toHex(keccak_256(uncompressed.subarray(1)).subarray(12))}`;
}

function xOnlyKeyOf(sk) {
  return toHex(secp256k1.getPublicKey(sk, true).subarray(1));
}

function signEoaDigest(sk, digestHex) {
  const raw = secp256k1.sign(fromHex(digestHex), sk, { prehash: false, format: 'recovered', lowS: true });
  return Uint8Array.from([...raw.subarray(1), raw[0] + 27]);
}

function randNonZeroAddress(rng) {
  for (;;) {
    const addr = `0x${randHex(rng, 40)}`;
    if (addr !== ZERO_ADDRESS) return addr;
  }
}

function wordHexFromBigInt(val) {
  return val.toString(16).padStart(64, '0');
}

function wordHexFromAddress(addr) {
  return `000000000000000000000000${addr.slice(2)}`;
}

function concatBytes(parts) {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function assertDeepFrozen(value, ctx) {
  if (value === null || typeof value !== 'object' || value instanceof Uint8Array) return;
  assert.equal(Object.isFrozen(value), true, `expected frozen (${ctx})`);
  for (const key of Reflect.ownKeys(value)) {
    assertDeepFrozen(value[key], `${ctx}.${String(key)}`);
  }
}

function assertTermsThrows(fn, ctx) {
  assert.throws(
    fn,
    err => err instanceof EvmTermsError && err.code === 'INVALID_INPUT',
    `expected EvmTermsError(INVALID_INPUT) (${ctx})`,
  );
}

function assertEscrowThrows(fn, code, ctx) {
  assert.throws(
    fn,
    err => err instanceof EvmEscrowError && err.code === code,
    `expected EvmEscrowError(${code}) (${ctx})`,
  );
}

function makeRegistry(networkId, deploymentId, chainId, verifyingContract, overrides = {}) {
  const net = {
    id: networkId,
    chain: 'evm',
    chainIdentity: chainId,
    genesisHash: `0x${'a'.repeat(64)}`,
    finality: { kind: 'evm-finalized-tag' },
    assets: [{ id: 'native', kind: 'native', address: null }],
    ...(overrides.network ?? {}),
  };
  const dep = {
    id: deploymentId,
    protocolVersion: 1,
    address: verifyingContract,
    runtime: { kind: 'evm-code', keccak256: 'b'.repeat(64), upgradeable: false },
    supportedAssetIds: ['native'],
    ...(overrides.deployment ?? {}),
  };
  return {
    network: id => (id === networkId ? net : null),
    deployment: (n, d) => (n === networkId && d === deploymentId ? dep : null),
  };
}

function independentDomainSep(domain) {
  const typeHash = keccak_256(utf8.encode(EXPECTED_DOMAIN_TYPE));
  const nameHash = keccak_256(utf8.encode('P2POfframp'));
  const verHash = keccak_256(utf8.encode('1'));
  const chainWord = fromHex(wordHexFromBigInt(BigInt(domain.chainId)));
  const addrWord = fromHex(wordHexFromAddress(domain.verifyingContract));
  return keccak_256(concatBytes([typeHash, nameHash, verHash, chainWord, addrWord]));
}

function independentTermsHash(domain, terms) {
  const typeHash = keccak_256(utf8.encode(EXPECTED_TRADE_TERMS_TYPE));
  const structHash = keccak_256(concatBytes([
    typeHash,
    fromHex(wordHexFromBigInt(1n)),
    fromHex(terms.orderId),
    fromHex(wordHexFromBigInt(BigInt(terms.revision))),
    keccak_256(utf8.encode(terms.networkId)),
    keccak_256(utf8.encode(terms.deploymentId)),
    fromHex(wordHexFromAddress(terms.seller)),
    fromHex(wordHexFromAddress(terms.buyer)),
    fromHex(wordHexFromBigInt(terms.assetKind === 'native' ? 0n : 1n)),
    fromHex(wordHexFromAddress(terms.asset)),
    fromHex(wordHexFromBigInt(BigInt(terms.amountBaseUnits))),
    fromHex(terms.privateAgreementHash),
    fromHex(terms.capabilitiesHash),
    fromHex(terms.sellerNonce),
    fromHex(wordHexFromBigInt(BigInt(terms.acceptBeforeSeconds))),
    fromHex(wordHexFromBigInt(BigInt(terms.escrowExpirySeconds))),
    fromHex(wordHexFromBigInt(0n)),
  ]));
  const domSep = independentDomainSep(domain);
  return toHex(keccak_256(concatBytes([Uint8Array.of(0x19, 0x01), domSep, structHash])));
}

function independentPeerAcceptanceHash(domain, binding) {
  const typeHash = keccak_256(utf8.encode(EXPECTED_PEER_ACCEPTANCE_TYPE));
  const structHash = keccak_256(concatBytes([
    typeHash,
    fromHex(wordHexFromBigInt(1n)),
    fromHex(binding.termsHash),
    fromHex(wordHexFromBigInt(binding.role === 'seller' ? 0n : 1n)),
    fromHex(wordHexFromAddress(binding.account)),
    fromHex(binding.ownMessagingKey),
    fromHex(binding.counterpartyMessagingKey),
    fromHex(wordHexFromBigInt(BigInt(binding.notAfterSeconds))),
  ]));
  const domSep = independentDomainSep(domain);
  return toHex(keccak_256(concatBytes([Uint8Array.of(0x19, 0x01), domSep, structHash])));
}

test('PBT: EIP-712 TradeTerms, PeerAcceptanceV1, and PeerEnvelopeV2 enforce independent keccak parity, low-s recovery, registry pinning, deadlines, and zero-getter reflection', () => {
  assert.equal(DOMAIN_TYPE, EXPECTED_DOMAIN_TYPE, 'seed=0x0 tag=wallet-eip712-types DOMAIN_TYPE exact');
  assert.equal(TRADE_TERMS_TYPE, EXPECTED_TRADE_TERMS_TYPE, 'seed=0x0 tag=wallet-eip712-types TRADE_TERMS_TYPE exact');
  assert.equal(PEER_ACCEPTANCE_TYPE, EXPECTED_PEER_ACCEPTANCE_TYPE, 'seed=0x0 tag=wallet-eip712-types PEER_ACCEPTANCE_TYPE exact');

  const seeds = [0x9a110001, 0x9a110002];

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    for (let i = 0; i < 20; i++) {
      const ctx = `seed=0x${seed.toString(16)} tag=wallet-eip712 iter=${i}`;
      const sellerSk = randSecpKey(rng);
      const buyerSk = randSecpKey(rng);
      const seller = evmAddressOf(sellerSk);
      const buyer = evmAddressOf(buyerSk);
      if (seller === buyer) continue;

      const sellerMsgKey = xOnlyKeyOf(randSecpKey(rng));
      const buyerMsgKey = xOnlyKeyOf(randSecpKey(rng));
      if (sellerMsgKey === buyerMsgKey) continue;

      let contract = randNonZeroAddress(rng);
      while (contract === seller || contract === buyer) contract = randNonZeroAddress(rng);

      const chainId = i === 0 ? '1' : i === 1 ? U256_MAX.toString() : String(randInt(rng, 2, 100_000));
      const domain = { chainId, verifyingContract: contract };
      const isNative = i % 2 === 0;
      const asset = isNative ? ZERO_ADDRESS : randNonZeroAddress(rng);
      const networkId = `net-${randHex(rng, 6)}`;
      const deploymentId = `escrow-${i}`;
      const acceptBefore = randInt(rng, 20_000, 900_000);
      const escrowExpiry = acceptBefore + randInt(rng, 3600, 100_000);
      const terms = {
        orderId: randHex(rng, 64),
        revision: i === 1 ? U64_MAX.toString() : String(randInt(rng, 1, 1_000_000)),
        networkId,
        deploymentId,
        seller,
        buyer,
        assetKind: isNative ? 'native' : 'erc20',
        asset,
        amountBaseUnits: i === 1 ? U256_MAX.toString() : (BigInt(randInt(rng, 1, 10_000_000)) * 10n ** 12n).toString(),
        privateAgreementHash: randHex(rng, 64),
        capabilitiesHash: randHex(rng, 64),
        sellerNonce: randHex(rng, 64),
        acceptBeforeSeconds: String(acceptBefore),
        escrowExpirySeconds: String(escrowExpiry),
      };

      // 1) Independent raw Keccak EIP-712 parity for TradeTerms + randomized keccak256 check.
      const randomBlob = randBytes(rng, randInt(rng, 0, 128));
      assert.deepEqual(keccak256(randomBlob), keccak_256(randomBlob), `${ctx} keccak256 random parity`);
      const expectedTermsHash = independentTermsHash(domain, terms);
      const actualTermsHash = evmTermsHash(domain, terms);
      assert.equal(actualTermsHash, expectedTermsHash, `${ctx} independent evmTermsHash parity`);
      assert.deepEqual(domainSeparator(domain), independentDomainSep(domain), `${ctx} domainSeparator parity`);
      assert.equal(toHex(eip712Digest(domainSeparator(domain), tradeTermsStructHash(terms))), expectedTermsHash, `${ctx} eip712Digest parity`);

      // Field sensitivity (spot-check across domain and terms fields).
      const mutatedField = pick(rng, ['orderId', 'revision', 'networkId', 'deploymentId', 'amountBaseUnits', 'privateAgreementHash', 'capabilitiesHash', 'sellerNonce', 'acceptBeforeSeconds', 'escrowExpirySeconds']);
      const mutatedTerms = {
        ...terms,
        [mutatedField]: mutatedField.endsWith('Hash') || mutatedField === 'orderId' || mutatedField === 'sellerNonce'
          ? (terms[mutatedField][0] === '0' ? '1' : '0') + terms[mutatedField].slice(1)
          : mutatedField === 'networkId' || mutatedField === 'deploymentId'
            ? `${terms[mutatedField]}-x`
            : terms[mutatedField] === '1' ? '2' : '1',
      };
      assert.notEqual(evmTermsHash(domain, mutatedTerms), actualTermsHash, `${ctx} mutating ${mutatedField} changes termsHash`);
      assert.notEqual(evmTermsHash({ ...domain, verifyingContract: randNonZeroAddress(rng) }, terms), actualTermsHash, `${ctx} verifyingContract sensitivity`);

      // 2) EOA acceptance signing + high-s malleability refusal.
      const sellerTermsSig = signEoaDigest(sellerSk, actualTermsHash);
      const buyerTermsSig = signEoaDigest(buyerSk, actualTermsHash);
      assert.equal(verifyEoaAcceptance(domain, terms, 'seller', sellerTermsSig), true, `${ctx} seller EOA ok`);
      assert.equal(verifyEoaAcceptance(domain, terms, 'buyer', buyerTermsSig), true, `${ctx} buyer EOA ok`);
      assert.equal(verifyEoaAcceptance(domain, terms, 'buyer', sellerTermsSig), false, `${ctx} seller sig rejected for buyer`);
      assert.equal(verifyEoaAcceptance(domain, terms, 'seller', buyerTermsSig), false, `${ctx} buyer sig rejected for seller`);

      // Malleate low-s -> high-s (N - s) and flip v: MUST throw INVALID_INPUT (EIP-2 enforcement)!
      const sVal = BigInt(`0x${toHex(sellerTermsSig.subarray(32, 64))}`);
      const highS = SECP256K1_N - sVal;
      const malleated = Uint8Array.from([
        ...sellerTermsSig.subarray(0, 32),
        ...fromHex(highS.toString(16).padStart(64, '0')),
        sellerTermsSig[64] === 27 ? 28 : 27,
      ]);
      assertTermsThrows(() => verifyEoaSignature(actualTermsHash, malleated, seller), `${ctx} high-s malleation refused`);

      // 3) PeerAcceptanceV1 digest parity, full typedData JSON parity, effective deadline min(), and non-shadowed registry domain pinning.
      const role = i % 2 === 0 ? 'seller' : 'buyer';
      const ownSk = role === 'seller' ? sellerSk : buyerSk;
      const ownAddr = role === 'seller' ? seller : buyer;
      const ownMsg = role === 'seller' ? sellerMsgKey : buyerMsgKey;
      const peerMsg = role === 'seller' ? buyerMsgKey : sellerMsgKey;
      const bindingNotAfter = acceptBefore + randInt(rng, -500, 500);
      const envExpiry = acceptBefore + randInt(rng, -500, 500);
      const minDeadline = [BigInt(bindingNotAfter), BigInt(acceptBefore), BigInt(envExpiry)].reduce((a, b) => (a < b ? a : b));

      const binding = {
        v: 1,
        termsHash: actualTermsHash,
        role,
        account: ownAddr,
        ownMessagingKey: ownMsg,
        counterpartyMessagingKey: peerMsg,
        notAfterSeconds: String(bindingNotAfter),
      };
      const expectedBindingHash = independentPeerAcceptanceHash(domain, binding);
      const actualBindingHash = peerAcceptanceHash(domain, binding);
      assert.equal(actualBindingHash, expectedBindingHash, `${ctx} independent peerAcceptanceHash parity`);
      assert.notEqual(actualBindingHash, actualTermsHash, `${ctx} bindingHash domain-separated from termsHash`);

      const typedJson = JSON.parse(peerAcceptanceTypedData(domain, binding));
      assert.deepEqual(
        typedJson,
        {
          types: {
            EIP712Domain: [
              { name: 'name', type: 'string' },
              { name: 'version', type: 'string' },
              { name: 'chainId', type: 'uint256' },
              { name: 'verifyingContract', type: 'address' },
            ],
            PeerAcceptance: [
              { name: 'v', type: 'uint8' },
              { name: 'termsHash', type: 'bytes32' },
              { name: 'role', type: 'uint8' },
              { name: 'account', type: 'address' },
              { name: 'ownMessagingKey', type: 'bytes32' },
              { name: 'counterpartyMessagingKey', type: 'bytes32' },
              { name: 'notAfterSeconds', type: 'uint64' },
            ],
          },
          primaryType: 'PeerAcceptance',
          domain: {
            name: 'P2POfframp',
            version: '1',
            chainId: domain.chainId,
            verifyingContract: domain.verifyingContract,
          },
          message: {
            v: 1,
            termsHash: `0x${actualTermsHash}`,
            role: role === 'seller' ? 0 : 1,
            account: ownAddr,
            ownMessagingKey: `0x${ownMsg}`,
            counterpartyMessagingKey: `0x${peerMsg}`,
            notAfterSeconds: binding.notAfterSeconds,
          },
        },
        `${ctx} full peerAcceptanceTypedData JSON parity`,
      );

      const registry = makeRegistry(networkId, deploymentId, chainId, contract);
      const resolvedDom = resolvePeerDomain(registry, terms);
      assert.notEqual(resolvedDom, null, `${ctx} resolvePeerDomain non-null`);
      assert.equal(Object.getPrototypeOf(resolvedDom), null, `${ctx} resolvePeerDomain null prototype`);
      assert.equal(Object.isFrozen(resolvedDom), true, `${ctx} resolvePeerDomain frozen`);
      assert.deepEqual({ ...resolvedDom }, domain, `${ctx} resolvePeerDomain matches`);

      const termsSig = role === 'seller' ? sellerTermsSig : buyerTermsSig;
      const bindingSig = signEoaDigest(ownSk, actualBindingHash);
      const termsSigSnap = termsSig.slice();
      const bindingSigSnap = bindingSig.slice();

      const peerCtxAtEdge = {
        role,
        ownMessagingKey: ownMsg,
        counterpartyMessagingKey: peerMsg,
        nowSeconds: (minDeadline - 1n).toString(),
        envelopeExpiresAtSeconds: String(envExpiry),
      };
      const verified = verifyEoaPeerAcceptance(registry, domain, terms, peerCtxAtEdge, {
        binding,
        termsSignature: termsSig,
        bindingSignature: bindingSig,
      });
      assert.notEqual(verified, null, `${ctx} verifyEoaPeerAcceptance ok at deadline-1`);
      assertDeepFrozen(verified, `${ctx} verified frozen`);
      assert.equal(verified.candidateOnly, true, `${ctx} candidateOnly`);
      assert.equal(verified.economicPreparationAllowed, false, `${ctx} economicPreparationAllowed=false`);
      assert.equal(verified.termsHash, actualTermsHash, `${ctx} verified termsHash`);
      assert.equal(verified.bindingHash, actualBindingHash, `${ctx} verified bindingHash`);
      assert.equal(verified.effectiveNotAfterSeconds, minDeadline.toString(), `${ctx} effective deadline is exact min`);
      // Caller signature buffers MUST remain owned/unmodified by caller.
      assert.deepEqual(termsSig, termsSigSnap, `${ctx} caller termsSig untouched`);
      assert.deepEqual(bindingSig, bindingSigSnap, `${ctx} caller bindingSig untouched`);

      // At exact deadline -> null (expired).
      assert.equal(
        verifyEoaPeerAcceptance(registry, domain, terms, { ...peerCtxAtEdge, nowSeconds: minDeadline.toString() }, {
          binding,
          termsSignature: termsSig,
          bindingSignature: bindingSig,
        }),
        null,
        `${ctx} verifyEoaPeerAcceptance null at exact deadline`,
      );

      // Non-shadowed registry domain pinning (both wrong chainId and wrong verifyingContract):
      // construct a cryptographically valid proof for the spoofed domain, confirm it passes a matching registry,
      // then prove the real registry refuses it with null!
      if (i < 4) {
        const altDomains = [
          { ...domain, chainId: chainId === '1' ? '2' : '1' },
          { ...domain, verifyingContract: randNonZeroAddress(rng) },
        ];
        for (const [altIdx, altDom] of altDomains.entries()) {
          if (altDom.chainId === domain.chainId && altDom.verifyingContract === domain.verifyingContract) continue;
          const altTermsHash = evmTermsHash(altDom, terms);
          const altBinding = { ...binding, termsHash: altTermsHash };
          const altBindingHash = peerAcceptanceHash(altDom, altBinding);
          const altProof = {
            binding: altBinding,
            termsSignature: signEoaDigest(ownSk, altTermsHash),
            bindingSignature: signEoaDigest(ownSk, altBindingHash),
          };
          const altReg = makeRegistry(networkId, deploymentId, altDom.chainId, altDom.verifyingContract);
          assert.notEqual(
            verifyEoaPeerAcceptance(altReg, altDom, terms, peerCtxAtEdge, altProof),
            null,
            `${ctx} spoofed domain proof valid against matching registry[${altIdx}]`,
          );
          assert.equal(
            verifyEoaPeerAcceptance(registry, altDom, terms, peerCtxAtEdge, altProof),
            null,
            `${ctx} real registry pins domain and refuses spoofed domain[${altIdx}]`,
          );
        }
      }

      // 4) CandidatePeerEnvelopeV2 round-trip and exact MAX_PEER_MESSAGE_LIFETIME_SECONDS (3600s ok vs 3601s null).
      const ad = adAddress(sellerMsgKey, terms.orderId);
      const envNow = minDeadline - 10n > 100n ? minDeadline - 10n : 1n;
      const envExpOk = envNow + MAX_PEER_MESSAGE_LIFETIME_SECONDS;
      const envV2 = {
        v: 2,
        type: role === 'seller' ? 'terms-offer' : 'terms-accept',
        ad,
        orderId: terms.orderId,
        sender: ownMsg,
        recipient: peerMsg,
        nonce: randHex(rng, 64),
        expiresAtSeconds: envExpOk.toString(),
        termsHash: actualTermsHash,
        body: role === 'seller'
          ? {
              terms: JSON.stringify(terms),
              acceptance: {
                binding,
                termsSignature: `0x${toHex(termsSig)}`,
                bindingSignature: `0x${toHex(bindingSig)}`,
              },
            }
          : {
              revision: terms.revision,
              acceptance: {
                binding,
                termsSignature: `0x${toHex(termsSig)}`,
                bindingSignature: `0x${toHex(bindingSig)}`,
              },
            },
      };
      const envWire = encodeEnvelopeV2(envV2);
      assert.notEqual(parseCandidatePeerEnvelope(envWire), null, `${ctx} parseCandidatePeerEnvelope ok`);
      const envAuthCtx = { sender: ownMsg, recipient: peerMsg, ad, nowSeconds: envNow.toString() };
      const envVerified = verifyCandidatePeerEnvelope(registry, domain, terms, envAuthCtx, envWire);
      assert.notEqual(envVerified, null, `${ctx} verifyCandidatePeerEnvelope exact +3600s ok`);
      assert.equal(envVerified.termsHash, actualTermsHash, `${ctx} envVerified termsHash`);

      const envWireOver = encodeEnvelopeV2({ ...envV2, expiresAtSeconds: (envNow + MAX_PEER_MESSAGE_LIFETIME_SECONDS + 1n).toString() });
      assert.equal(
        verifyCandidatePeerEnvelope(registry, domain, terms, envAuthCtx, envWireOver),
        null,
        `${ctx} verifyCandidatePeerEnvelope +3601s refused`,
      );
    }
  }

  // Exact edges: hostile getters (0 hits), upgradeable/wrong-version registry refusal, non-EOA 66-byte sig,
  // and Uint8Array subclass subarray / byteLength / Symbol.iterator tamper defenses.
  const ctxEdge = 'seed=0x9a1100ff tag=wallet-eip712-edges';
  const rngE = mulberry32(0x9a1100ff);
  const skA = randSecpKey(rngE);
  const skB = randSecpKey(rngE);
  const addrA = evmAddressOf(skA);
  const addrB = evmAddressOf(skB);
  const msgA = xOnlyKeyOf(randSecpKey(rngE));
  const msgB = xOnlyKeyOf(randSecpKey(rngE));
  const dom = { chainId: '31337', verifyingContract: `0x${'22'.repeat(20)}` };
  const t0 = {
    orderId: 'a'.repeat(64),
    revision: '1',
    networkId: 'local-evm',
    deploymentId: 'escrow-v1',
    seller: addrA,
    buyer: addrB,
    assetKind: 'native',
    asset: ZERO_ADDRESS,
    amountBaseUnits: '100',
    privateAgreementHash: 'b'.repeat(64),
    capabilitiesHash: 'c'.repeat(64),
    sellerNonce: 'd'.repeat(64),
    acceptBeforeSeconds: '10000',
    escrowExpirySeconds: '20000',
  };
  assert.equal(resolvePeerDomain(makeRegistry('local-evm', 'escrow-v1', '31337', dom.verifyingContract, { deployment: { runtime: { kind: 'evm-code', keccak256: 'b'.repeat(64), upgradeable: true } } }), t0), null, `${ctxEdge} upgradeable registry refused`);
  assert.equal(resolvePeerDomain(makeRegistry('local-evm', 'escrow-v1', '31337', dom.verifyingContract, { deployment: { protocolVersion: 2 } }), t0), null, `${ctxEdge} protocolVersion 2 refused`);
  assert.equal(resolvePeerDomain(makeRegistry('local-evm', 'escrow-v1', '31337', dom.verifyingContract, { network: { chain: 'solana' } }), t0), null, `${ctxEdge} non-evm registry refused`);

  let getterHits = 0;
  const badDom = { ...dom };
  Object.defineProperty(badDom, 'chainId', { enumerable: true, get() { getterHits++; return '31337'; } });
  assertTermsThrows(() => domainSeparator(badDom), `${ctxEdge} getter domain`);

  const badTerms = { ...t0 };
  Object.defineProperty(badTerms, 'orderId', { enumerable: true, get() { getterHits++; return t0.orderId; } });
  assertTermsThrows(() => tradeTermsStructHash(badTerms), `${ctxEdge} getter terms`);

  const dig = evmTermsHash(dom, t0);
  const badBinding = {
    v: 1,
    termsHash: dig,
    role: 'seller',
    account: addrA,
    ownMessagingKey: msgA,
    counterpartyMessagingKey: msgB,
    notAfterSeconds: '9000',
  };
  Object.defineProperty(badBinding, 'account', { enumerable: true, get() { getterHits++; return addrA; } });
  assertTermsThrows(() => snapshotPeerAcceptance(badBinding), `${ctxEdge} getter binding`);
  assert.equal(getterHits, 0, `${ctxEdge} zero getter invocations`);

  // EIP-55 uppercase address (explicit mixed case without .replace), zero r/s, r >= N, invalid v, word bounds, stringWord keccak parity.
  const validSig = signEoaDigest(skA, dig);
  const upperAddr = `0x${addrA.slice(2).toUpperCase()}`;
  assert.notEqual(upperAddr, addrA, `${ctxEdge} upperAddr has hex letters`);
  assertTermsThrows(() => verifyEoaSignature(dig, validSig, upperAddr), `${ctxEdge} uppercase address`);
  assertTermsThrows(() => verifyEoaSignature(dig, Uint8Array.from([...new Uint8Array(32), ...validSig.subarray(32)]), addrA), `${ctxEdge} r=0`);
  assertTermsThrows(() => verifyEoaSignature(dig, Uint8Array.from([...validSig.subarray(0, 32), ...new Uint8Array(32), 27]), addrA), `${ctxEdge} s=0`);
  assertTermsThrows(() => verifyEoaSignature(dig, Uint8Array.from([...fromHex(SECP256K1_N.toString(16)), ...validSig.subarray(32)]), addrA), `${ctxEdge} r=N`);
  assertTermsThrows(() => verifyEoaSignature(dig, Uint8Array.from([...validSig.subarray(0, 64), 26]), addrA), `${ctxEdge} v=26`);
  assertTermsThrows(() => verifyEoaSignature(dig, Uint8Array.from([...validSig.subarray(0, 64), 29]), addrA), `${ctxEdge} v=29`);
  assertTermsThrows(() => uintWord(-1n, U64_MAX), `${ctxEdge} negative uintWord`);
  assertTermsThrows(() => uintWord(U64_MAX + 1n, U64_MAX), `${ctxEdge} overflow uintWord`);
  assertTermsThrows(() => addressWord(ZERO_ADDRESS, false), `${ctxEdge} zero addressWord`);
  assertTermsThrows(() => bytes32Word('A'.repeat(64)), `${ctxEdge} uppercase bytes32Word`);
  assert.deepEqual(stringWord('abc'), keccak_256(utf8.encode('abc')), `${ctxEdge} stringWord exact keccak256`);

  // Hostile Uint8Array subclasses overriding subarray(), [Symbol.iterator], and byteLength: intrinsic buffer bytes MUST govern!
  const sBig = BigInt(`0x${toHex(validSig.subarray(32, 64))}`);
  const highTwin = Uint8Array.from([
    ...validSig.subarray(0, 32),
    ...fromHex((SECP256K1_N - sBig).toString(16).padStart(64, '0')),
    validSig[64] === 27 ? 28 : 27,
  ]);
  class LyingSubarraySig extends Uint8Array {
    subarray(start, end) {
      return validSig.subarray(start, end);
    }
  }
  class LyingIteratorSig extends Uint8Array {
    *[Symbol.iterator]() {
      yield* validSig;
    }
  }
  class LyingLengthSig extends Uint8Array {
    get byteLength() {
      return 65;
    }
  }
  assertTermsThrows(() => verifyEoaSignature(dig, new LyingSubarraySig(highTwin), addrA), `${ctxEdge} subclass subarray tamper refused`);
  assertTermsThrows(() => verifyEoaSignature(dig, new LyingIteratorSig(highTwin), addrA), `${ctxEdge} subclass iterator tamper refused`);
  assertTermsThrows(() => verifyEoaSignature(dig, new LyingLengthSig(validSig.subarray(0, 64)), addrA), `${ctxEdge} subclass byteLength tamper refused`);
  const validBinding = {
    v: 1,
    termsHash: dig,
    role: 'seller',
    account: addrA,
    ownMessagingKey: msgA,
    counterpartyMessagingKey: msgB,
    notAfterSeconds: '9000',
  };
  const validBindSig = signEoaDigest(skA, peerAcceptanceHash(dom, validBinding));
  const regEdge = makeRegistry('local-evm', 'escrow-v1', '31337', dom.verifyingContract);
  assertTermsThrows(
    () => verifyEoaPeerAcceptance(regEdge, dom, t0, {
      role: 'seller',
      ownMessagingKey: msgA,
      counterpartyMessagingKey: msgB,
      nowSeconds: '1000',
      envelopeExpiresAtSeconds: '9000',
    }, {
      binding: validBinding,
      termsSignature: new LyingLengthSig(validSig.subarray(0, 64)),
      bindingSignature: validBindSig,
    }),
    `${ctxEdge} peerAcceptance subclass byteLength tamper refused`,
  );

  const erc1271Env = encodeEnvelopeV2({
    v: 2,
    type: 'terms-offer',
    ad: adAddress(msgA, t0.orderId),
    orderId: t0.orderId,
    sender: msgA,
    recipient: msgB,
    nonce: 'f'.repeat(64),
    expiresAtSeconds: '9000',
    termsHash: dig,
    body: {
      terms: 't',
      acceptance: {
        binding: validBinding,
        termsSignature: `0x${'aa'.repeat(66)}`,
        bindingSignature: `0x${'bb'.repeat(65)}`,
      },
    },
  });
  assert.equal(parseCandidatePeerEnvelope(erc1271Env), null, `${ctxEdge} 66-byte sig refused by EOA candidate parser`);
});

test('PBT: BasicEscrow calldata builders, decodeTrade, decodeEscrowLog, stateFromLogs, buildChainObservation, and decodeEscrowRevert enforce exact ABI round-trips and integrity bounds', () => {
  const seeds = [0x9a120001, 0x9a120002];

  // Independent selector & topic verification across ALL FUNCTION, EVENT, and ERROR signatures.
  for (const [name, sig] of Object.entries(FUNCTION_SIGNATURES)) {
    const expected = toHex(keccak_256(utf8.encode(sig)).subarray(0, 4));
    assert.equal(selectorOf(sig), expected, `seed=0x0 tag=wallet-abi-selector fn=${name}`);
  }
  for (const [name, sig] of Object.entries(EVENT_SIGNATURES)) {
    const expected = toHex(keccak_256(utf8.encode(sig)));
    assert.equal(topicOf(sig), expected, `seed=0x0 tag=wallet-abi-topic ev=${name}`);
  }
  assert.deepEqual(ERROR_SIGNATURES, EXPECTED_ERROR_SIGNATURES, 'seed=0x0 tag=wallet-abi-error exact 20 ERROR_SIGNATURES');
  for (const [name, sig] of Object.entries(EXPECTED_ERROR_SIGNATURES)) {
    const expected = toHex(keccak_256(utf8.encode(sig)).subarray(0, 4));
    assert.equal(selectorOf(sig), expected, `seed=0x0 tag=wallet-abi-error err=${name}`);
  }

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    for (let i = 0; i < 20; i++) {
      const ctx = `seed=0x${seed.toString(16)} tag=wallet-escrow-abi iter=${i}`;
      const escrow = randNonZeroAddress(rng);
      let seller = randNonZeroAddress(rng);
      while (seller === escrow) seller = randNonZeroAddress(rng);
      let buyer = randNonZeroAddress(rng);
      while (buyer === escrow || buyer === seller) buyer = randNonZeroAddress(rng);
      const isNative = i % 2 === 0;
      const token = isNative ? ZERO_ADDRESS : randNonZeroAddress(rng);
      const domain = { chainId: String(randInt(rng, 1, 50_000)), verifyingContract: escrow };
      const amount = i === 0 ? U256_MAX.toString() : (BigInt(randInt(rng, 1, 9_999_999)) * 10n ** 15n).toString();
      const deadline = i === 0 ? U64_MAX.toString() : String(randInt(rng, 1000, 9_000_000));
      // Exercise single-word AND exact 32-byte, 33-byte (2-word), and 64-byte (2-word exact) dynamic ABI strings!
      const netLen = i === 0 ? 32 : i === 1 ? 33 : i === 2 ? 64 : randInt(rng, 4, 50);
      const depLen = i === 0 ? 33 : i === 1 ? 64 : i === 2 ? 32 : randInt(rng, 4, 50);
      const networkId = `n${randHex(rng, netLen - 1)}`;
      const deploymentId = `d${randHex(rng, depLen - 1)}`;
      const terms = {
        orderId: randHex(rng, 64),
        revision: String(randInt(rng, 1, 100_000)),
        networkId,
        deploymentId,
        seller,
        buyer,
        assetKind: isNative ? 'native' : 'erc20',
        asset: token,
        amountBaseUnits: amount,
        privateAgreementHash: randHex(rng, 64),
        capabilitiesHash: randHex(rng, 64),
        sellerNonce: randHex(rng, 64),
        acceptBeforeSeconds: String(randInt(rng, 1, 10_000)),
        escrowExpirySeconds: deadline,
      };
      const expectedTradeId = evmTermsHash(domain, terms);

      // 1) Fund/TradeIdOf/Release/Refund/GetTrade/Withdraw/Approve/BalanceOf calldata builders & independent ABI decode.
      const fundCall = isNative ? buildFundNative(domain, terms) : buildFundToken(domain, terms);
      assertDeepFrozen(fundCall, `${ctx} fundCall frozen`);
      assert.equal(fundCall.to, escrow, `${ctx} fundCall.to`);
      assert.equal(fundCall.tradeId, expectedTradeId, `${ctx} fundCall.tradeId`);
      assert.equal(fundCall.value, isNative ? amount : '0', `${ctx} fundCall.value`);
      const expectedFnSel = selectorOf(isNative ? FUNCTION_SIGNATURES.fundNative : FUNCTION_SIGNATURES.fundToken);
      assert.equal(fundCall.data.slice(0, 10), `0x${expectedFnSel}`, `${ctx} fund selector`);

      // Independently decode ABI tuple from fundCall.data including multi-word padding & exact total length!
      const bodyHex = fundCall.data.slice(10);
      const netPadWords = Math.ceil(netLen / 32);
      const depPadWords = Math.ceil(depLen / 32);
      const expectedTotalWords = 1 + 14 + (1 + netPadWords) + (1 + depPadWords);
      assert.equal(bodyHex.length, expectedTotalWords * 64, `${ctx} exact calldata word count`);
      const wordAt = idx => bodyHex.slice(idx * 64, (idx + 1) * 64);
      assert.equal(BigInt(`0x${wordAt(0)}`), 32n, `${ctx} outer tuple offset=32`);
      // Tuple starts at word 1:
      assert.equal(wordAt(1), terms.orderId, `${ctx} tuple.orderId`);
      assert.equal(BigInt(`0x${wordAt(2)}`).toString(), terms.revision, `${ctx} tuple.revision`);
      const netOff = Number(BigInt(`0x${wordAt(3)}`)) / 32;
      const depOff = Number(BigInt(`0x${wordAt(4)}`)) / 32;
      assert.equal(netOff, 14, `${ctx} networkId offset=14*32`);
      assert.equal(depOff, 14 + 1 + netPadWords, `${ctx} deploymentId offset after padded networkId`);
      assert.equal(`0x${wordAt(5).slice(24)}`, seller, `${ctx} tuple.seller`);
      assert.equal(`0x${wordAt(6).slice(24)}`, buyer, `${ctx} tuple.buyer`);
      assert.equal(BigInt(`0x${wordAt(7)}`), isNative ? 0n : 1n, `${ctx} tuple.assetKind`);
      assert.equal(`0x${wordAt(8).slice(24)}`, token, `${ctx} tuple.asset`);
      assert.equal(BigInt(`0x${wordAt(9)}`).toString(), amount, `${ctx} tuple.amount`);
      assert.equal(wordAt(10), terms.privateAgreementHash, `${ctx} tuple.privateAgreementHash`);
      assert.equal(wordAt(11), terms.capabilitiesHash, `${ctx} tuple.capabilitiesHash`);
      assert.equal(wordAt(12), terms.sellerNonce, `${ctx} tuple.sellerNonce`);
      assert.equal(BigInt(`0x${wordAt(13)}`).toString(), terms.acceptBeforeSeconds, `${ctx} tuple.acceptBeforeSeconds`);
      assert.equal(BigInt(`0x${wordAt(14)}`).toString(), deadline, `${ctx} tuple.escrowExpirySeconds`);
      const decodeDynStr = (startWord, padWords) => {
        const len = Number(BigInt(`0x${wordAt(startWord)}`));
        const rawHex = bodyHex.slice((startWord + 1) * 64, (startWord + 1) * 64 + len * 2);
        const padHex = bodyHex.slice((startWord + 1) * 64 + len * 2, (startWord + 1 + padWords) * 64);
        assert.match(padHex, /^0*$/, `${ctx} dynamic string tail padding zero`);
        return new TextDecoder().decode(fromHex(rawHex));
      };
      assert.equal(decodeDynStr(1 + netOff, netPadWords), networkId, `${ctx} tuple.networkId decoded`);
      assert.equal(decodeDynStr(1 + depOff, depPadWords), deploymentId, `${ctx} tuple.deploymentId decoded`);

      // Opposite fund builder MUST refuse INVALID_INPUT; tradeIdOf shares identical tuple payload!
      if (isNative) {
        assertEscrowThrows(() => buildFundToken(domain, terms), 'INVALID_INPUT', `${ctx} buildFundToken refuses native`);
        assertEscrowThrows(() => approveAmountFor(terms), 'INVALID_INPUT', `${ctx} approveAmountFor refuses native`);
      } else {
        assertEscrowThrows(() => buildFundNative(domain, terms), 'INVALID_INPUT', `${ctx} buildFundNative refuses erc20`);
        assert.equal(approveAmountFor(terms), amount, `${ctx} approveAmountFor exact principal`);
        const appCall = buildErc20Approve(token, escrow, amount);
        assert.equal(appCall.to, token, `${ctx} approve.to`);
        assert.equal(appCall.value, '0', `${ctx} approve.value`);
        assert.equal(appCall.data, `0x${selectorOf(FUNCTION_SIGNATURES.approve)}${wordHexFromAddress(escrow)}${wordHexFromBigInt(BigInt(amount))}`, `${ctx} approve data`);
        const balCall = buildErc20BalanceOf(token, seller);
        assert.equal(balCall.data, `0x${selectorOf(FUNCTION_SIGNATURES.balanceOf)}${wordHexFromAddress(seller)}`, `${ctx} balanceOf data`);
      }
      const tidCall = buildTradeIdOf(domain, terms);
      assert.equal(tidCall.data.slice(10), fundCall.data.slice(10), `${ctx} tradeIdOf tuple bytes identical to fund`);
      assert.equal(buildRelease(escrow, expectedTradeId).data, `0x${selectorOf(FUNCTION_SIGNATURES.release)}${expectedTradeId}`, `${ctx} release data`);
      assert.equal(buildRefund(escrow, expectedTradeId).data, `0x${selectorOf(FUNCTION_SIGNATURES.refund)}${expectedTradeId}`, `${ctx} refund data`);
      assert.equal(buildGetTrade(escrow, expectedTradeId).data, `0x${selectorOf(FUNCTION_SIGNATURES.getTrade)}${expectedTradeId}`, `${ctx} getTrade data`);
      assert.equal(buildWithdraw(escrow, buyer, token).data, `0x${selectorOf(FUNCTION_SIGNATURES.withdraw)}${wordHexFromAddress(buyer)}${wordHexFromAddress(token)}`, `${ctx} withdraw data`);
      assert.equal(buildPendingWithdrawals(escrow, buyer, token).data, `0x${selectorOf(FUNCTION_SIGNATURES.pendingWithdrawals)}${wordHexFromAddress(buyer)}${wordHexFromAddress(token)}`, `${ctx} pendingWithdrawals data`);

      // 2) decodeTrade + tradeMatchesTerms round-trip AND single-field mutation sensitivity across all 5 fields!
      const encodeGetTrade = (st, s = seller, d = deadline, b = buyer, tok = token, amt = amount) =>
        st === 0
          ? `0x${'0'.repeat(384)}`
          : `0x${wordHexFromAddress(s)}${wordHexFromBigInt(BigInt(d))}${wordHexFromBigInt(BigInt(st))}${wordHexFromAddress(b)}${wordHexFromAddress(tok)}${wordHexFromBigInt(BigInt(amt))}`;

      const stateIdx = pick(rng, [0, 1, 2, 3]);
      const stateNames = ['absent', 'funded', 'released', 'refunded'];
      const rawTrade = encodeGetTrade(stateIdx);
      const decoded = decodeTrade(rawTrade);
      assertDeepFrozen(decoded, `${ctx} decodeTrade frozen`);
      assert.equal(decoded.state, stateNames[stateIdx], `${ctx} decodeTrade state`);
      assert.equal(tradeMatchesTerms(decoded, terms), stateIdx !== 0, `${ctx} tradeMatchesTerms parity`);
      if (stateIdx !== 0) {
        const otherAddr = randNonZeroAddress(rng);
        const altToken = token === ZERO_ADDRESS ? randNonZeroAddress(rng) : ZERO_ADDRESS;
        const altAmt = amount === '1' ? '2' : '1';
        const altDeadline = deadline === '1' ? '2' : '1';
        for (const [mut, label] of [
          [{ ...decoded, seller: otherAddr === seller ? buyer : otherAddr }, 'seller'],
          [{ ...decoded, buyer: otherAddr === buyer ? seller : otherAddr }, 'buyer'],
          [{ ...decoded, token: altToken }, 'token'],
          [{ ...decoded, amount: altAmt }, 'amount'],
          [{ ...decoded, deadline: altDeadline }, 'deadline'],
        ]) {
          assert.equal(tradeMatchesTerms(mut, terms), false, `${ctx} tradeMatchesTerms rejects mutated ${label}`);
        }
      }

      // 3) All 5 EscrowEvent decodings + stateful stateFromLogs + buildChainObservation consistency!
      const caller = randNonZeroAddress(rng);
      const makeLog = (kind, extraTopics, dataWords, emitAddr = escrow) => ({
        address: emitAddr,
        topics: [`0x${topicOf(EVENT_SIGNATURES[kind])}`, ...extraTopics],
        data: `0x${dataWords.join('')}`,
      });
      const fundedLog = makeLog('Funded', [`0x${expectedTradeId}`, `0x${wordHexFromAddress(seller)}`, `0x${wordHexFromAddress(buyer)}`], [wordHexFromAddress(token), wordHexFromBigInt(BigInt(amount)), wordHexFromBigInt(BigInt(deadline))]);
      const releasedLog = makeLog('Released', [`0x${expectedTradeId}`, `0x${wordHexFromAddress(buyer)}`], [wordHexFromAddress(token), wordHexFromBigInt(BigInt(amount))]);
      const refundedLog = makeLog('Refunded', [`0x${expectedTradeId}`, `0x${wordHexFromAddress(seller)}`, `0x${wordHexFromAddress(caller)}`], [wordHexFromAddress(token), wordHexFromBigInt(BigInt(amount))]);
      const deferredLog = makeLog('PayoutDeferred', [`0x${expectedTradeId}`, `0x${wordHexFromAddress(buyer)}`], [wordHexFromAddress(token), wordHexFromBigInt(BigInt(amount))]);
      const withdrawnLog = makeLog('Withdrawn', [`0x${wordHexFromAddress(buyer)}`, `0x${wordHexFromAddress(caller)}`], [wordHexFromAddress(token), wordHexFromBigInt(BigInt(amount))]);
      const otherTradeLog = makeLog('Funded', [`0x${randHex(rng, 64)}`, `0x${wordHexFromAddress(seller)}`, `0x${wordHexFromAddress(buyer)}`], [wordHexFromAddress(token), wordHexFromBigInt(1n), wordHexFromBigInt(100n)]);

      assert.deepEqual(decodeEscrowLog(escrow, fundedLog), { kind: 'Funded', tradeId: expectedTradeId, seller, buyer, token, amount, deadline }, `${ctx} decode Funded`);
      assert.deepEqual(decodeEscrowLog(escrow, releasedLog), { kind: 'Released', tradeId: expectedTradeId, buyer, token, amount }, `${ctx} decode Released`);
      assert.deepEqual(decodeEscrowLog(escrow, refundedLog), { kind: 'Refunded', tradeId: expectedTradeId, seller, caller, token, amount }, `${ctx} decode Refunded`);
      assert.deepEqual(decodeEscrowLog(escrow, deferredLog), { kind: 'PayoutDeferred', tradeId: expectedTradeId, recipient: buyer, token, amount }, `${ctx} decode PayoutDeferred`);
      assert.deepEqual(decodeEscrowLog(escrow, withdrawnLog), { kind: 'Withdrawn', recipient: buyer, caller, token, amount }, `${ctx} decode Withdrawn`);

      const matchingLogs =
        stateIdx === 0
          ? [otherTradeLog, withdrawnLog]
          : stateIdx === 1
            ? [otherTradeLog, fundedLog, withdrawnLog]
            : stateIdx === 2
              ? [fundedLog, releasedLog, deferredLog, withdrawnLog]
              : [fundedLog, refundedLog, deferredLog];
      assert.equal(stateFromLogs(escrow, expectedTradeId, matchingLogs), stateNames[stateIdx], `${ctx} stateFromLogs matches`);

      const obs = buildChainObservation(escrow, {
        binding: { chain: 'evm', networkId, deploymentId, tradeId: expectedTradeId },
        generation: i + 1,
        requestSequence: i + 2,
        getTradeReturn: rawTrade,
        logs: matchingLogs,
        anchor: { height: String(i + 10), hash: `0x${randHex(rng, 64)}` },
        finality: 'finalized',
        observedAt: 1000 + i,
      });
      assert.equal(obs.state, stateNames[stateIdx], `${ctx} buildChainObservation state`);

      // Contradictory logs vs getTradeReturn MUST throw INTEGRITY_FAILURE!
      const badLogs = stateIdx === 1 ? [fundedLog, releasedLog] : [fundedLog];
      assertEscrowThrows(
        () => buildChainObservation(escrow, {
          binding: { chain: 'evm', networkId, deploymentId, tradeId: expectedTradeId },
          generation: 1,
          requestSequence: 1,
          getTradeReturn: rawTrade,
          logs: badLogs,
          anchor: { height: '10', hash: `0x${'c'.repeat(64)}` },
          finality: 'finalized',
          observedAt: 1000,
        }),
        'INTEGRITY_FAILURE',
        `${ctx} contradictory logs vs returnData`,
      );
    }
  }

  // Exhaustive decodeEscrowRevert over ALL 20 independent EXPECTED_ERROR_SIGNATURES using independent raw keccak_256 selectors + corruption matrix.
  const ctxRev = 'seed=0x9a1200ff tag=wallet-escrow-reverts-and-edges';
  const rngR = mulberry32(0x9a1200ff);
  for (const [name, sig] of Object.entries(EXPECTED_ERROR_SIGNATURES)) {
    const types = sig.slice(sig.indexOf('(') + 1, -1).split(',').filter(Boolean);
    const expectedArgs = [];
    const encodedWords = [];
    for (const t of types) {
      if (t === 'address') {
        const a = randNonZeroAddress(rngR);
        expectedArgs.push(a);
        encodedWords.push(wordHexFromAddress(a));
      } else if (t === 'bytes32') {
        const h = randHex(rngR, 64);
        expectedArgs.push(h);
        encodedWords.push(h);
      } else if (t === 'uint8') {
        const v = BigInt(randInt(rngR, 0, 255));
        expectedArgs.push(v.toString());
        encodedWords.push(wordHexFromBigInt(v));
      } else if (t === 'uint64') {
        const v = BigInt(randInt(rngR, 0, 1_000_000));
        expectedArgs.push(v.toString());
        encodedWords.push(wordHexFromBigInt(v));
      } else {
        const v = BigInt(randInt(rngR, 0, 1_000_000)) * 10n ** 18n;
        expectedArgs.push(v.toString());
        encodedWords.push(wordHexFromBigInt(v));
      }
    }
    const rawSel = toHex(keccak_256(utf8.encode(sig)).subarray(0, 4));
    const rev = decodeEscrowRevert(`0x${rawSel}${encodedWords.join('')}`);
    assertDeepFrozen(rev, `${ctxRev} revert ${name} frozen`);
    assert.deepEqual(rev, { name, args: expectedArgs }, `${ctxRev} revert ${name} roundtrip`);
  }

  // Illegal log transitions, wrong emitting address, corrupt decodeTrade, corrupt reverts (uint8, uint64, dirty address), seller===verifyingContract.
  const esc = `0x${'33'.repeat(20)}`;
  const tid = 'a'.repeat(64);
  const sA = `0x${'11'.repeat(20)}`;
  const bA = `0x${'22'.repeat(20)}`;
  const fLog = { address: esc, topics: [`0x${topicOf(EVENT_SIGNATURES.Funded)}`, `0x${tid}`, `0x${wordHexFromAddress(sA)}`, `0x${wordHexFromAddress(bA)}`], data: `0x${wordHexFromAddress(ZERO_ADDRESS)}${wordHexFromBigInt(10n)}${wordHexFromBigInt(20n)}` };
  const relLog = { address: esc, topics: [`0x${topicOf(EVENT_SIGNATURES.Released)}`, `0x${tid}`, `0x${wordHexFromAddress(bA)}`], data: `0x${wordHexFromAddress(ZERO_ADDRESS)}${wordHexFromBigInt(10n)}` };
  const refLog = { address: esc, topics: [`0x${topicOf(EVENT_SIGNATURES.Refunded)}`, `0x${tid}`, `0x${wordHexFromAddress(sA)}`, `0x${wordHexFromAddress(sA)}`], data: `0x${wordHexFromAddress(ZERO_ADDRESS)}${wordHexFromBigInt(10n)}` };
  const defLog = { address: esc, topics: [`0x${topicOf(EVENT_SIGNATURES.PayoutDeferred)}`, `0x${tid}`, `0x${wordHexFromAddress(bA)}`], data: `0x${wordHexFromAddress(ZERO_ADDRESS)}${wordHexFromBigInt(10n)}` };

  for (const [badSeq, label] of [
    [[relLog], 'released-without-funded'],
    [[refLog], 'refunded-without-funded'],
    [[fLog, fLog], 'double-funded'],
    [[fLog, relLog, refLog], 'released-then-refunded'],
    [[fLog, defLog], 'deferred-while-still-funded'],
    [[{ ...fLog, address: `0x${'99'.repeat(20)}` }], 'foreign-emitter'],
  ]) {
    assertEscrowThrows(() => stateFromLogs(esc, tid, badSeq), 'INTEGRITY_FAILURE', `${ctxRev} ${label}`);
  }

  // Corrupt decodeTrade: non-zero absent, state=4, dirty upper address byte, deadline >= 2^64, zero amount on funded.
  assertEscrowThrows(() => decodeTrade(`0x${'0'.repeat(382)}01`), 'INTEGRITY_FAILURE', `${ctxRev} nonzero absent`);
  assertEscrowThrows(() => decodeTrade(`0x${wordHexFromAddress(sA)}${wordHexFromBigInt(10n)}${wordHexFromBigInt(4n)}${wordHexFromAddress(bA)}${wordHexFromAddress(ZERO_ADDRESS)}${wordHexFromBigInt(10n)}`), 'INTEGRITY_FAILURE', `${ctxRev} state=4`);
  assertEscrowThrows(() => decodeTrade(`0x01${wordHexFromAddress(sA).slice(2)}${wordHexFromBigInt(10n)}${wordHexFromBigInt(1n)}${wordHexFromAddress(bA)}${wordHexFromAddress(ZERO_ADDRESS)}${wordHexFromBigInt(10n)}`), 'INTEGRITY_FAILURE', `${ctxRev} dirty upper addr byte`);
  assertEscrowThrows(() => decodeTrade(`0x${wordHexFromAddress(sA)}${wordHexFromBigInt(1n << 64n)}${wordHexFromBigInt(1n)}${wordHexFromAddress(bA)}${wordHexFromAddress(ZERO_ADDRESS)}${wordHexFromBigInt(10n)}`), 'INTEGRITY_FAILURE', `${ctxRev} deadline 2^64`);
  assertEscrowThrows(() => decodeTrade(`0x${wordHexFromAddress(sA)}${wordHexFromBigInt(10n)}${wordHexFromBigInt(1n)}${wordHexFromAddress(bA)}${wordHexFromAddress(ZERO_ADDRESS)}${wordHexFromBigInt(0n)}`), 'INTEGRITY_FAILURE', `${ctxRev} funded zero amount`);
  assertEscrowThrows(() => decodeEscrowRevert('0xdeadbeef'), 'INTEGRITY_FAILURE', `${ctxRev} unknown revert selector`);
  assertEscrowThrows(() => decodeEscrowRevert('0x1234'), 'INTEGRITY_FAILURE', `${ctxRev} short revert`);
  assertEscrowThrows(() => decodeEscrowRevert(`0x${toHex(keccak_256(utf8.encode(EXPECTED_ERROR_SIGNATURES.InvalidState)).subarray(0, 4))}${tid}${wordHexFromBigInt(256n)}`), 'INTEGRITY_FAILURE', `${ctxRev} uint8 overflow revert`);
  assertEscrowThrows(() => decodeEscrowRevert(`0x${toHex(keccak_256(utf8.encode(EXPECTED_ERROR_SIGNATURES.DeadlinePassed)).subarray(0, 4))}${wordHexFromBigInt(1n << 64n)}`), 'INTEGRITY_FAILURE', `${ctxRev} uint64 overflow revert`);
  assertEscrowThrows(() => decodeEscrowRevert(`0x${toHex(keccak_256(utf8.encode(EXPECTED_ERROR_SIGNATURES.Unauthorized)).subarray(0, 4))}01${wordHexFromAddress(sA).slice(2)}`), 'INTEGRITY_FAILURE', `${ctxRev} dirty upper addr revert`);
  assertEscrowThrows(
    () => buildFundNative({ chainId: '31337', verifyingContract: sA }, {
      orderId: tid,
      revision: '1',
      networkId: 'local-evm',
      deploymentId: 'escrow-v1',
      seller: sA,
      buyer: bA,
      assetKind: 'native',
      asset: ZERO_ADDRESS,
      amountBaseUnits: '10',
      privateAgreementHash: tid,
      capabilitiesHash: tid,
      sellerNonce: tid,
      acceptBeforeSeconds: '10',
      escrowExpirySeconds: '20',
    }),
    'INVALID_INPUT',
    `${ctxRev} seller===verifyingContract refused`,
  );
});

test('PBT: verifyEvmAgreementBundle enforces bilateral EOA commitments, SHA-256 bindings, D4 empty capabilities, abort/isCurrent fencing, and zero-getter reflection', async () => {
  const rng = mulberry32(0x9a130001);

  const buildBundle = (i, opts = {}) => {
    const sellerSk = opts.sellerSk ?? randSecpKey(rng);
    const buyerSk = opts.buyerSk ?? randSecpKey(rng);
    const seller = evmAddressOf(sellerSk);
    const buyer = evmAddressOf(buyerSk);
    const orderId = opts.orderId ?? randHex(rng, 64);
    const revision = opts.revision ?? String(randInt(rng, 1, 1000));
    const privateAgreement = {
      v: 1,
      orderId: opts.privOrderId ?? orderId,
      revision: opts.privRevision ?? revision,
      fiatCurrency: pick(rng, ['USD', 'EUR', 'CAD', 'GBP']),
      fiatMinorUnits: String(randInt(rng, 100, 1_000_000)),
      fiatScale: 2,
      paymentInstructions: `PRIVATE-INST-${randHex(rng, 8)}`,
      capabilities: [], // D4 core count-zero capabilities
      agreementSalt: randHex(rng, 64),
    };
    const privHash = opts.privHashOverride ?? toHex(sha256(encodePrivateAgreement(privateAgreement)));
    const capHash = opts.capHashOverride ?? toHex(sha256(encodeCapabilities(privateAgreement.capabilities)));
    const domain = { chainId: String(randInt(rng, 1, 50_000)), verifyingContract: randNonZeroAddress(rng) };
    const terms = {
      orderId,
      revision,
      networkId: 'local-evm',
      deploymentId: 'escrow-v1',
      seller,
      buyer,
      assetKind: i % 2 === 0 ? 'native' : 'erc20',
      asset: i % 2 === 0 ? ZERO_ADDRESS : randNonZeroAddress(rng),
      amountBaseUnits: String(randInt(rng, 1, 1_000_000)),
      privateAgreementHash: privHash,
      capabilitiesHash: capHash,
      sellerNonce: randHex(rng, 64),
      acceptBeforeSeconds: '10000',
      escrowExpirySeconds: '20000',
    };
    const tHash = evmTermsHash(domain, terms);
    const sellerSig = signEoaDigest(sellerSk, tHash);
    const buyerSig = signEoaDigest(buyerSk, tHash);
    const acceptances = i % 2 === 0
      ? [
          { termsHash: tHash, role: 'seller', walletAccount: seller, signature: sellerSig },
          { termsHash: tHash, role: 'buyer', walletAccount: buyer, signature: buyerSig },
        ]
      : [
          { termsHash: tHash, role: 'buyer', walletAccount: buyer, signature: buyerSig },
          { termsHash: tHash, role: 'seller', walletAccount: seller, signature: sellerSig },
        ];
    return { privateAgreement, domain, terms, acceptances, tHash, sellerSig, buyerSig };
  };

  for (let i = 0; i < 12; i++) {
    const ctx = `seed=0x9a130001 tag=wallet-agreement-bundle iter=${i}`;
    const b = buildBundle(i);
    const sSnap = b.sellerSig.slice();
    const bSnap = b.buyerSig.slice();
    const res = await verifyEvmAgreementBundle(
      { privateAgreement: b.privateAgreement, domain: b.domain, terms: b.terms, acceptances: b.acceptances },
      { isCurrent: () => true },
    );
    assert.equal(res.ok, true, `${ctx} bundle ok`);
    assertDeepFrozen(res.value, `${ctx} value frozen`);
    assert.equal(res.value.testOnly, true, `${ctx} testOnly`);
    assert.equal(res.value.economicPreparationAllowed, false, `${ctx} economicPreparationAllowed=false`);
    assert.equal(res.value.termsHash, b.tHash, `${ctx} termsHash`);
    assert.deepEqual(res.value.accounts, { seller: b.terms.seller, buyer: b.terms.buyer }, `${ctx} accounts`);
    // Caller signature buffers remain untouched; result leaks no private instructions or salt.
    assert.deepEqual(b.sellerSig, sSnap, `${ctx} caller sellerSig preserved`);
    assert.deepEqual(b.buyerSig, bSnap, `${ctx} caller buyerSig preserved`);
    assert.doesNotMatch(JSON.stringify(res.value), /PRIVATE-INST|agreementSalt|paymentInstructions/, `${ctx} zero private leakage`);
  }

  // Non-shadowed fault matrix: orderId & revision mismatch WITH genuine SHA-256 + valid sigs (isolates evm-agreement.ts:73),
  // capabilitiesHash mismatch WITH valid sigs (isolates line 85), walletAccount mismatch WITH valid sig (isolates line 76),
  // lying byteLength Uint8Array subclass, duplicate role, >2 acceptances, pre/mid-flight abort, isCurrent=false, hostile getters.
  const ctxF = 'seed=0x9a1300ff tag=wallet-agreement-faults';
  const base = buildBundle(0);
  const rawBase = { privateAgreement: base.privateAgreement, domain: base.domain, terms: base.terms, acceptances: base.acceptances };

  const assertFail = (res, code, label) => {
    assert.equal(res.ok, false, `${ctxF} ${label} expected refusal ${code}`);
    assert.equal(res.error.code, code, `${ctxF} ${label} exact code ${code}`);
  };

  assertFail(
    await verifyEvmAgreementBundle({ ...rawBase, privateAgreement: { ...base.privateAgreement, paymentInstructions: 'TAMPERED' } }, { isCurrent: () => true }),
    'INTEGRITY_FAILURE',
    'tampered privateAgreement hash mismatch',
  );
  // Isolate evm-agreement.ts:73 (orderId mismatch & revision mismatch) with matching privateAgreementHash and valid bilateral sigs!
  const bOrderMis = buildBundle(0, { orderId: 'a'.repeat(64), privOrderId: 'b'.repeat(64) });
  assertFail(
    await verifyEvmAgreementBundle(
      { privateAgreement: bOrderMis.privateAgreement, domain: bOrderMis.domain, terms: bOrderMis.terms, acceptances: bOrderMis.acceptances },
      { isCurrent: () => true },
    ),
    'INTEGRITY_FAILURE',
    'isolated orderId mismatch with valid privHash and sigs',
  );
  const bRevMis = buildBundle(0, { revision: '1', privRevision: '2' });
  assertFail(
    await verifyEvmAgreementBundle(
      { privateAgreement: bRevMis.privateAgreement, domain: bRevMis.domain, terms: bRevMis.terms, acceptances: bRevMis.acceptances },
      { isCurrent: () => true },
    ),
    'INTEGRITY_FAILURE',
    'isolated revision mismatch with valid privHash and sigs',
  );
  // Isolate evm-agreement.ts:85 (capabilitiesHash mismatch) with valid privHash and valid bilateral sigs!
  const bCapMis = buildBundle(0, { capHashOverride: '0'.repeat(64) });
  assertFail(
    await verifyEvmAgreementBundle(
      { privateAgreement: bCapMis.privateAgreement, domain: bCapMis.domain, terms: bCapMis.terms, acceptances: bCapMis.acceptances },
      { isCurrent: () => true },
    ),
    'INTEGRITY_FAILURE',
    'isolated capabilitiesHash mismatch with valid sigs',
  );
  assertFail(
    await verifyEvmAgreementBundle({
      ...rawBase,
      acceptances: [{ ...base.acceptances[0], termsHash: '0'.repeat(64) }, base.acceptances[1]],
    }, { isCurrent: () => true }),
    'INTEGRITY_FAILURE',
    'acceptance termsHash mismatch',
  );
  // Isolate evm-agreement.ts:76: acceptance.walletAccount !== terms[role] while keeping valid seller signature!
  assertFail(
    await verifyEvmAgreementBundle({
      ...rawBase,
      acceptances: [{ ...base.acceptances[0], walletAccount: base.terms.buyer }, base.acceptances[1]],
    }, { isCurrent: () => true }),
    'UNAUTHORIZED',
    'isolated walletAccount mismatch with genuine seller sig',
  );
  assertFail(
    await verifyEvmAgreementBundle({
      ...rawBase,
      acceptances: [{ ...base.acceptances[0], signature: base.buyerSig }, base.acceptances[1]],
    }, { isCurrent: () => true }),
    'UNAUTHORIZED',
    'swapped signature',
  );
  class LyingBundleSig extends Uint8Array {
    get byteLength() {
      return 65;
    }
  }
  assertFail(
    await verifyEvmAgreementBundle({
      ...rawBase,
      acceptances: [{ ...base.acceptances[0], signature: new LyingBundleSig(base.sellerSig.subarray(0, 64)) }, base.acceptances[1]],
    }, { isCurrent: () => true }),
    'INVALID_INPUT',
    'lying byteLength Uint8Array subclass in acceptance',
  );
  assertFail(
    await verifyEvmAgreementBundle({
      ...rawBase,
      acceptances: [base.acceptances[0], { ...base.acceptances[1], role: base.acceptances[0].role }],
    }, { isCurrent: () => true }),
    'INVALID_INPUT',
    'duplicate role',
  );
  assertFail(
    await verifyEvmAgreementBundle({
      ...rawBase,
      acceptances: [base.acceptances[0], base.acceptances[1], base.acceptances[0]],
    }, { isCurrent: () => true }),
    'LIMIT_EXCEEDED',
    '3 acceptances LIMIT_EXCEEDED',
  );

  // Pre-aborted, isCurrent()=false, and mid-flight abort during sha256!
  const preAc = new AbortController();
  preAc.abort();
  assertFail(await verifyEvmAgreementBundle(rawBase, { isCurrent: () => true, signal: preAc.signal }), 'CANCELLED', 'pre-aborted');
  assertFail(await verifyEvmAgreementBundle(rawBase, { isCurrent: () => false }), 'CANCELLED', 'isCurrent false');

  const midAc = new AbortController();
  let shaEntered;
  let releaseSha;
  const shaEnteredP = new Promise(r => { shaEntered = r; });
  const shaGateP = new Promise(r => { releaseSha = r; });
  const pendingMid = verifyEvmAgreementBundle(rawBase, {
    isCurrent: () => true,
    signal: midAc.signal,
    async sha256(bytes) {
      shaEntered();
      await shaGateP;
      return globalThis.crypto.subtle.digest('SHA-256', bytes);
    },
  });
  await shaEnteredP;
  midAc.abort();
  releaseSha();
  assertFail(await pendingMid, 'CANCELLED', 'mid-flight abort');

  let bundleGetterHits = 0;
  const getterPriv = { ...base.privateAgreement };
  Object.defineProperty(getterPriv, 'agreementSalt', { enumerable: true, get() { bundleGetterHits++; return base.privateAgreement.agreementSalt; } });
  assertFail(await verifyEvmAgreementBundle({ ...rawBase, privateAgreement: getterPriv }, { isCurrent: () => true }), 'INVALID_INPUT', 'getter privateAgreement');
  assert.equal(bundleGetterHits, 0, `${ctxF} zero getter invocations`);
});
