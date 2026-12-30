/** D1 Option B offline EOA primitive. No transport, wallet prompt, account-code classification, durable replay
 * admission or economic authority: the composed path (evm-peer-verifier.ts classifies the account from pinned code,
 * evm-peer-replay.ts admits durably, packages/exchange carries version 2) builds on it. The proposed fields still need
 * independent protocol review. The EIP-712 domain is checked against the caller's locally loaded registry entry. */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import type { RegistryLookup } from '../../domain/index.ts';
import { intentData } from '../../schemas/index.ts';
import { EvmTermsError, MAX_ACCEPT_CLOCK_SKEW_SECONDS, MAX_ACCEPT_HORIZON_SECONDS, addressWord, bytes32Word, domainSeparator, eip712Digest, evmTermsHash, keccak256,
  snapshotEvmDomain, snapshotEvmTerms, uintWord, validateTradeTermsDeadline, verifyEoaSignature,
  type EvmDomainInput, type EvmTermsInput, type EvmTermsErrorCode } from './evm-terms.ts';

export const PEER_ACCEPTANCE_TYPE = 'PeerAcceptance(uint8 v,bytes32 termsHash,uint8 role,address account,bytes32 ownMessagingKey,bytes32 counterpartyMessagingKey,uint64 notAfterSeconds)';
export const MAX_PEER_ACCEPT_HORIZON_SECONDS = MAX_ACCEPT_HORIZON_SECONDS;
export const FUNDING_SAFETY_MARGIN_SECONDS = MAX_ACCEPT_CLOCK_SKEW_SECONDS;
const FIELDS = ['v', 'termsHash', 'role', 'account', 'ownMessagingKey', 'counterpartyMessagingKey', 'notAfterSeconds'];
const CONTEXT_FIELDS = ['role', 'ownMessagingKey', 'counterpartyMessagingKey', 'nowSeconds', 'envelopeExpiresAtSeconds'];
const U64 = (1n << 64n) - 1n;
const byteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!;
const hex = (bytes: Uint8Array): string => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
const fail = (code: EvmTermsErrorCode = 'INVALID_INPUT', message?: string): never => { throw new EvmTermsError(code, message); };
export interface PeerAcceptanceV1 {
  readonly v: 1; readonly termsHash: string; readonly role: 'seller' | 'buyer'; readonly account: string;
  readonly ownMessagingKey: string; readonly counterpartyMessagingKey: string; readonly notAfterSeconds: string;
}
export interface EoaPeerContext {
  /** All fields come from the locally authenticated session, never the peer proof. */
  readonly role: 'seller' | 'buyer'; readonly ownMessagingKey: string; readonly counterpartyMessagingKey: string;
  readonly nowSeconds: string; readonly envelopeExpiresAtSeconds: string;
}
export interface CandidateEoaPeerProof {
  readonly binding: PeerAcceptanceV1; readonly termsSignature: Uint8Array; readonly bindingSignature: Uint8Array;
}
export interface CandidateEoaPeerVerification {
  readonly candidateOnly: true; readonly economicPreparationAllowed: false;
  readonly termsHash: string; readonly bindingHash: string; readonly effectiveNotAfterSeconds: string;
}
function seconds(value: unknown, zero = false): string {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,19})$/.test(value)) return fail();
  const number = BigInt(value);
  if (number > U64 || !zero && number === 0n) return fail();
  return value;
}
function role(value: unknown): 'seller' | 'buyer' {
  if (value !== 'seller' && value !== 'buyer') return fail();
  return value;
}
function messagingKey(value: unknown): string {
  const x = bytes32Word(value), compressed = new Uint8Array(33);
  compressed[0] = 2; compressed.set(x, 1);
  try { secp256k1.Point.fromBytes(compressed).assertValidity(); } catch { return fail(); }
  return value as string;
}
/** Snapshots exact own data fields without invoking foreign getters or coercions. */
export function snapshotPeerAcceptance(input: unknown): Readonly<PeerAcceptanceV1> {
  try {
    const raw = intentData(input, FIELDS);
    if (raw.v !== 1) return fail();
    bytes32Word(raw.termsHash); addressWord(raw.account);
    const ownMessagingKey = messagingKey(raw.ownMessagingKey), counterpartyMessagingKey = messagingKey(raw.counterpartyMessagingKey);
    if (ownMessagingKey === counterpartyMessagingKey) return fail();
    return Object.freeze({ v: 1, termsHash: raw.termsHash as string, role: role(raw.role), account: raw.account as string,
      ownMessagingKey, counterpartyMessagingKey, notAfterSeconds: seconds(raw.notAfterSeconds) });
  } catch { return fail(); }
}
/** EIP-712 digest, hex without 0x. Domain remains P2POfframp/version 1.
 * Separate struct name and v prevent treating a TradeTerms signature as this binding. */
export function peerAcceptanceHash(domain: EvmDomainInput, input: PeerAcceptanceV1): string {
  const stableDomain = snapshotEvmDomain(domain), binding = snapshotPeerAcceptance(input);
  const words = [keccak256(new TextEncoder().encode(PEER_ACCEPTANCE_TYPE)), uintWord(1n, 255n), bytes32Word(binding.termsHash),
    uintWord(binding.role === 'seller' ? 0n : 1n, 255n), addressWord(binding.account), bytes32Word(binding.ownMessagingKey),
    bytes32Word(binding.counterpartyMessagingKey), uintWord(BigInt(binding.notAfterSeconds), U64)];
  const encoded = new Uint8Array(words.length * 32);
  words.forEach((word, index) => encoded.set(word, index * 32));
  return hex(eip712Digest(domainSeparator(stableDomain), keccak256(encoded)));
}
/** Registry view used for domain trust: the locally loaded, approved registry (RegistryService satisfies it). */
export type PeerRegistryView = Pick<RegistryLookup, 'network' | 'deployment'>;
/**
 * The EIP-712 domain for `terms`, derived only from the local registry entry named by terms.networkId/deploymentId:
 * an EVM network, a protocol-version-1 non-upgradeable escrow deployment. Null when the registry has no such entry.
 * Message fields never contribute to the domain.
 */
export function resolvePeerDomain(registry: PeerRegistryView, terms: EvmTermsInput): Readonly<EvmDomainInput> | null {
  const stable = snapshotEvmTerms(terms);
  let network, deployment;
  try {
    network = registry.network(stable.networkId); deployment = registry.deployment(stable.networkId, stable.deploymentId);
  } catch { return fail(); }
  if (!network || !deployment || network.chain !== 'evm' || deployment.protocolVersion !== 1 || deployment.runtime.kind !== 'evm-code' ||
      deployment.runtime.upgradeable !== false || typeof network.chainIdentity !== 'string' || typeof deployment.address !== 'string') return null;
  return snapshotEvmDomain({ chainId: network.chainIdentity, verifyingContract: deployment.address });
}
function signatureCopy(value: unknown): Uint8Array<ArrayBuffer> {
  try {
    if (!(value instanceof Uint8Array) || byteLength.call(value) !== 65) return fail();
    return new Uint8Array(value);
  } catch { return fail(); }
}
/** Verify both EOA signatures against locally reviewed terms and authenticated
 * messaging context. Null means valid-shaped but mismatched/expired proof, including
 * a caller `domain` that differs from the local registry entry for the terms'
 * network and deployment (or no such entry); malformed input throws the fixed
 * INVALID_INPUT error. Caller buffers stay owned by the caller. This does not
 * determine EOA-vs-contract/delegated account type, persist replay/tombstone state,
 * attest chain time, or grant funding authority. */
export function verifyEoaPeerAcceptance(registry: PeerRegistryView, domain: EvmDomainInput, terms: EvmTermsInput, context: EoaPeerContext,
  input: CandidateEoaPeerProof): Readonly<CandidateEoaPeerVerification> | null {
  const owned: Uint8Array[] = [];
  try {
    const stableDomain = snapshotEvmDomain(domain), stableTerms = snapshotEvmTerms(terms);
    // Reviewer Low: never trust a caller-supplied domain; it must equal the locally loaded registry entry.
    const trusted = resolvePeerDomain(registry, stableTerms);
    if (trusted === null || trusted.chainId !== stableDomain.chainId || trusted.verifyingContract !== stableDomain.verifyingContract) {
      // Still validate the remaining inputs so malformed data keeps its fixed INVALID_INPUT outcome.
      intentData(context, CONTEXT_FIELDS); intentData(input, ['binding', 'termsSignature', 'bindingSignature']);
      return null;
    }
    const expected = intentData(context, CONTEXT_FIELDS), proof = intentData(input, ['binding', 'termsSignature', 'bindingSignature']);
    const binding = snapshotPeerAcceptance(proof.binding), expectedRole = role(expected.role);
    const ownKey = messagingKey(expected.ownMessagingKey), counterpartyKey = messagingKey(expected.counterpartyMessagingKey);
    if (ownKey === counterpartyKey) return fail();
    const now = BigInt(seconds(expected.nowSeconds, true)), envelopeExpiry = BigInt(seconds(expected.envelopeExpiresAtSeconds));
    const termsSignature = signatureCopy(proof.termsSignature); owned.push(termsSignature);
    const bindingSignature = signatureCopy(proof.bindingSignature); owned.push(bindingSignature);
    const termsHash = evmTermsHash(stableDomain, stableTerms), bindingHash = peerAcceptanceHash(stableDomain, binding);
    const acceptBefore = BigInt(seconds(stableTerms.acceptBeforeSeconds)), bindingNotAfter = BigInt(binding.notAfterSeconds);
    const deadline = [bindingNotAfter, acceptBefore, envelopeExpiry]
      .reduce((earliest, value) => value < earliest ? value : earliest);
    const horizon = BigInt(MAX_PEER_ACCEPT_HORIZON_SECONDS);
    const termsDeadline = validateTradeTermsDeadline(stableTerms, { nowSeconds: expected.nowSeconds as string, maxAcceptHorizonSeconds: MAX_PEER_ACCEPT_HORIZON_SECONDS });
    if (binding.termsHash !== termsHash || binding.role !== expectedRole || binding.account !== stableTerms[expectedRole] ||
        binding.ownMessagingKey !== ownKey || binding.counterpartyMessagingKey !== counterpartyKey ||
        now >= deadline || !termsDeadline.ok || bindingNotAfter - now > horizon) return null;
    if (!verifyEoaSignature(termsHash, termsSignature, binding.account) ||
        !verifyEoaSignature(bindingHash, bindingSignature, binding.account)) return null;
    return Object.freeze({ candidateOnly: true, economicPreparationAllowed: false, termsHash, bindingHash,
      effectiveNotAfterSeconds: deadline.toString() });
  } catch { return fail(); }
  finally { for (const bytes of owned) bytes.fill(0); }
}

export interface PeerAcceptanceTypedDataDeadlineOptions {
  readonly terms: EvmTermsInput;
  readonly nowSeconds: string | number;
  readonly maxAcceptHorizonSeconds?: number;
  readonly minMarginSeconds?: number;
  readonly requireFundableWindow?: boolean;
}
const TYPED_DATA_DEADLINE_KEYS = ['terms', 'nowSeconds', 'maxAcceptHorizonSeconds', 'minMarginSeconds', 'requireFundableWindow'] as const;

/** EIP-712 struct members of PEER_ACCEPTANCE_TYPE, in encoding order (derived from that one string). */
export const PEER_ACCEPTANCE_FIELDS: readonly Readonly<{ name: string; type: string }>[] = Object.freeze(
  PEER_ACCEPTANCE_TYPE.slice('PeerAcceptance('.length, -1).split(',')
    .map(member => { const [type, name] = member.split(' '); return Object.freeze({ name: name!, type: type! }); }));
/** Exact eth_signTypedData_v4 JSON whose EIP-712 digest is peerAcceptanceHash(domain, input).
 * Both inputs are re-validated/snapshotted; the domain is always P2POfframp/version 1.
 * When `deadlineOptions` is supplied (L03-4), enforces terms binding, acceptance deadline, D1 horizon and
 * G16 funding window before any wallet signing prompt. */
export function peerAcceptanceTypedData(domain: EvmDomainInput, input: PeerAcceptanceV1,
  deadlineOptions?: PeerAcceptanceTypedDataDeadlineOptions): string {
  const stableDomain = snapshotEvmDomain(domain), binding = snapshotPeerAcceptance(input);
  if (deadlineOptions !== undefined) {
    let raw: Record<string, unknown>;
    try {
      if (typeof deadlineOptions !== 'object' || deadlineOptions === null || Array.isArray(deadlineOptions)) return fail();
      const prototype = Object.getPrototypeOf(deadlineOptions);
      if (prototype !== Object.prototype && prototype !== null) return fail();
      const ownKeys = Reflect.ownKeys(deadlineOptions);
      if (ownKeys.length < 2 || ownKeys.some(key => typeof key !== 'string' || !(TYPED_DATA_DEADLINE_KEYS as readonly string[]).includes(key))) return fail();
      raw = Object.create(null) as Record<string, unknown>;
      for (const key of ownKeys) {
        const descriptor = Object.getOwnPropertyDescriptor(deadlineOptions, key);
        if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return fail();
        raw[key as string] = descriptor.value;
      }
    } catch { return fail(); }
    const stableTerms = snapshotEvmTerms(raw.terms as EvmTermsInput);
    const termsHash = evmTermsHash(stableDomain, stableTerms);
    if (binding.termsHash !== termsHash || binding.account !== stableTerms[binding.role]) return fail('INVALID_INPUT');
    const rawNow = raw.nowSeconds;
    let now: bigint;
    if (typeof rawNow === 'number') {
      if (!Number.isSafeInteger(rawNow) || rawNow < 0) return fail();
      now = BigInt(rawNow);
    } else {
      now = BigInt(seconds(rawNow, true));
    }
    const maxHorizon = raw.maxAcceptHorizonSeconds === undefined ? MAX_PEER_ACCEPT_HORIZON_SECONDS : raw.maxAcceptHorizonSeconds;
    const minMargin = raw.minMarginSeconds === undefined ? 0 : raw.minMarginSeconds;
    const requireFundableWindow = raw.requireFundableWindow === undefined ? true : raw.requireFundableWindow;
    if (typeof maxHorizon !== 'number' || !Number.isSafeInteger(maxHorizon) || maxHorizon < 1 || maxHorizon > MAX_PEER_ACCEPT_HORIZON_SECONDS ||
        typeof minMargin !== 'number' || !Number.isSafeInteger(minMargin) || minMargin < 0 || minMargin > MAX_PEER_ACCEPT_HORIZON_SECONDS ||
        typeof requireFundableWindow !== 'boolean') return fail();
    const checked = validateTradeTermsDeadline(stableTerms, { nowSeconds: now.toString(), maxAcceptHorizonSeconds: maxHorizon, minMarginSeconds: minMargin, requireFundableWindow });
    if (!checked.ok) {
      if (checked.code === 'EXPIRED') return fail('EXPIRED', 'Peer acceptance deadline expired.');
      if (checked.code === 'HORIZON_EXCEEDED') return fail('LIMIT_EXCEEDED', 'Peer acceptance horizon exceeded.');
      return fail('INVALID_INPUT');
    }
    const bindingNotAfter = BigInt(binding.notAfterSeconds);
    if (now + BigInt(minMargin) >= bindingNotAfter) return fail('EXPIRED', 'Peer acceptance binding deadline expired.');
    if (bindingNotAfter - now > BigInt(maxHorizon)) return fail('LIMIT_EXCEEDED', 'Peer acceptance binding horizon exceeded.');
  }
  return JSON.stringify({
    types: { EIP712Domain: [['name', 'string'], ['version', 'string'], ['chainId', 'uint256'], ['verifyingContract', 'address']].map(([name, type]) => ({ name, type })),
      PeerAcceptance: PEER_ACCEPTANCE_FIELDS.map(({ name, type }) => ({ name, type })) },
    primaryType: 'PeerAcceptance',
    domain: { name: 'P2POfframp', version: '1', chainId: stableDomain.chainId, verifyingContract: stableDomain.verifyingContract },
    message: { v: 1, termsHash: `0x${binding.termsHash}`, role: binding.role === 'seller' ? 0 : 1, account: binding.account,
      ownMessagingKey: `0x${binding.ownMessagingKey}`, counterpartyMessagingKey: `0x${binding.counterpartyMessagingKey}`,
      notAfterSeconds: binding.notAfterSeconds },
  });
}

export interface BilateralEoaPeerContext {
  readonly sellerMessagingKey: string;
  readonly buyerMessagingKey: string;
  readonly nowSeconds: string;
  readonly sellerEnvelopeExpiresAtSeconds?: string;
  readonly buyerEnvelopeExpiresAtSeconds?: string;
  readonly purpose?: 'accept' | 'fund';
}
export interface BilateralEoaPeerProofs {
  readonly seller: CandidateEoaPeerProof;
  readonly buyer: CandidateEoaPeerProof;
}
export interface BilateralEoaPeerVerification {
  readonly candidateOnly: true;
  readonly economicPreparationAllowed: false;
  readonly termsHash: string;
  readonly sellerBindingHash: string;
  readonly buyerBindingHash: string;
  readonly effectiveNotAfterSeconds: string;
}
const BILATERAL_CONTEXT_KEYS = ['sellerMessagingKey', 'buyerMessagingKey', 'nowSeconds',
  'sellerEnvelopeExpiresAtSeconds', 'buyerEnvelopeExpiresAtSeconds', 'purpose'] as const;

/**
 * L03-4 bilateral D1 EOA verification: verifies both seller and buyer statements against the local registry domain,
 * identical termsHash, reciprocal messaging keys, strict deadlines, D1 acceptance horizon, G16 funding window,
 * and (when purpose === 'fund') the 120-second funding safety margin.
 */
export function verifyBilateralEoaPeerAcceptance(registry: PeerRegistryView, domain: EvmDomainInput, terms: EvmTermsInput,
  context: BilateralEoaPeerContext, proofs: BilateralEoaPeerProofs): Readonly<BilateralEoaPeerVerification> | null {
  try {
    if (typeof context !== 'object' || context === null || Array.isArray(context)) return fail();
    const proto = Object.getPrototypeOf(context);
    if (proto !== Object.prototype && proto !== null) return fail();
    const ownKeys = Reflect.ownKeys(context);
    if (ownKeys.length < 3 || ownKeys.some(key => typeof key !== 'string' || !(BILATERAL_CONTEXT_KEYS as readonly string[]).includes(key))) return fail();
    const ctx = Object.create(null) as Record<string, unknown>;
    for (const key of ownKeys) {
      const d = Object.getOwnPropertyDescriptor(context, key);
      if (!d || !d.enumerable || !('value' in d)) return fail();
      ctx[key as string] = d.value;
    }
    const stableDomain = snapshotEvmDomain(domain), stableTerms = snapshotEvmTerms(terms);
    const stableProofs = intentData(proofs, ['seller', 'buyer']);
    const sellerKey = messagingKey(ctx.sellerMessagingKey), buyerKey = messagingKey(ctx.buyerMessagingKey);
    if (sellerKey === buyerKey) return fail();
    const nowStr = seconds(ctx.nowSeconds, true), now = BigInt(nowStr);
    const purpose = ctx.purpose === undefined ? 'accept' : ctx.purpose;
    if (purpose !== 'accept' && purpose !== 'fund') return fail();
    const fallbackExpiry = seconds(stableTerms.acceptBeforeSeconds);
    const sellerEnvelope = ctx.sellerEnvelopeExpiresAtSeconds === undefined ? fallbackExpiry : seconds(ctx.sellerEnvelopeExpiresAtSeconds);
    const buyerEnvelope = ctx.buyerEnvelopeExpiresAtSeconds === undefined ? fallbackExpiry : seconds(ctx.buyerEnvelopeExpiresAtSeconds);
    const sellerVerified = verifyEoaPeerAcceptance(registry, stableDomain, stableTerms,
      { role: 'seller', ownMessagingKey: sellerKey, counterpartyMessagingKey: buyerKey, nowSeconds: nowStr, envelopeExpiresAtSeconds: sellerEnvelope },
      stableProofs.seller as CandidateEoaPeerProof);
    const buyerVerified = verifyEoaPeerAcceptance(registry, stableDomain, stableTerms,
      { role: 'buyer', ownMessagingKey: buyerKey, counterpartyMessagingKey: sellerKey, nowSeconds: nowStr, envelopeExpiresAtSeconds: buyerEnvelope },
      stableProofs.buyer as CandidateEoaPeerProof);
    if (sellerVerified === null || buyerVerified === null) return null;
    if (sellerVerified.termsHash !== buyerVerified.termsHash) return null;
    const sellerDeadline = BigInt(sellerVerified.effectiveNotAfterSeconds), buyerDeadline = BigInt(buyerVerified.effectiveNotAfterSeconds);
    const effective = sellerDeadline < buyerDeadline ? sellerDeadline : buyerDeadline;
    if (purpose === 'fund' && effective - now <= BigInt(FUNDING_SAFETY_MARGIN_SECONDS)) return null;
    return Object.freeze({
      candidateOnly: true as const,
      economicPreparationAllowed: false as const,
      termsHash: sellerVerified.termsHash,
      sellerBindingHash: sellerVerified.bindingHash,
      buyerBindingHash: buyerVerified.bindingHash,
      effectiveNotAfterSeconds: effective.toString(),
    });
  } catch { return fail(); }
}
