/**
 * Solana D1 peer-negotiation envelope codec, verifier port, and encrypted replay-ledger adapter (L10-2).
 *
 * Implements the exchange peer-acceptance port contract cleanly for Solana without importing wallet, app, or
 * exchange internals: strict domain separation from EVM envelopes and transactions, two-signature Solana
 * off-chain v1 proofs only (no bare or downgraded signatures), exact-key parsing, horizon and payload caps,
 * and `economicPreparationAllowed: false` on every output (finalized on-chain funding remains sole authority).
 */
import type { SolanaTermsInput } from '../../domain/index.ts';
import {
  parseStrictJsonBytes, type CoreErrorCode, type CoreResult, type TradeBinding, type VaultService,
  type VaultSession, type VaultSessionAuthority,
} from '../../schemas/index.ts';
import {
  checkSolanaPeerAcceptance, exactData, messagingKey, snapshotPeerAcceptance, type SolanaPeerAcceptanceV1,
  type SolanaPeerContext, type SolanaPeerProof, type SolanaRole,
} from './acceptance.ts';
import {
  bindTrade, deepFreeze, isBoundSolanaTrade, type BoundSolanaTrade, type SolanaRegistryView,
} from './bind.ts';
import { decimalU64, decodeBase64, fail, failureCode, fromHex32 } from './codec.ts';
import { encodeBase64 } from './message.ts';
import { MAX_TERMS_HORIZON_SECONDS, SolanaPeerReplayLedger, type SolanaLedgerClock } from './replay.ts';

export const SOLANA_PEER_ENVELOPE_FORMAT = 'p2p-offramp/solana/peer-envelope/v2';
export const SOLANA_PEER_ENVELOPE_VERSION = 2;
export const SOLANA_PEER_SIGNATURE_BYTES = 64;
export const MAX_SOLANA_PEER_ENVELOPE_BYTES = 24_576;
export const MAX_SOLANA_OFFER_TERMS_BYTES = 16_384;
export const MAX_SOLANA_MESSAGE_LIFETIME_SECONDS = 3_600;
export const SOLANA_PEER_ACCEPT_HORIZON_SECONDS = MAX_TERMS_HORIZON_SECONDS;
export const SOLANA_BOTH_VERIFIED_LABEL = 'signatures verified for both Solana wallets';

export type SolanaPeerMessageType = 'terms-offer' | 'terms-accept';

/** Exchange-aligned refusal vocabulary for Solana peer-acceptance ports. */
export type SolanaPeerAcceptanceCode =
  | 'INVALID_INPUT' | 'UNAUTHORIZED' | 'EXPIRED' | 'WRONG_CHAIN' | 'UNSUPPORTED' | 'TOMBSTONED'
  | 'CONFLICT' | 'LIMIT_EXCEEDED' | 'UNAVAILABLE' | 'TIMEOUT' | 'CANCELLED' | 'LOCKED' | 'INTEGRITY_FAILURE';

export type SolanaPeerPortResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: SolanaPeerAcceptanceCode; readonly reason?: string };

/** Untrusted wire acceptance: one SolanaPeerAcceptanceV1 statement plus two exact 64-byte base64 Ed25519 sigs. */
export interface SolanaPeerAcceptanceWire {
  readonly statement: SolanaPeerAcceptanceV1;
  readonly termsSignatureBase64: string;
  readonly acceptanceSignatureBase64: string;
}

export interface SolanaPeerOfferBody {
  readonly terms: string;
  readonly acceptance: SolanaPeerAcceptanceWire;
}

export interface SolanaPeerAcceptBody {
  readonly revision: string;
  readonly acceptance: SolanaPeerAcceptanceWire;
}

/** Domain-separated Solana version 2 peer-negotiation envelope (mutually exclusive with EVM v2 envelopes). */
export interface SolanaPeerEnvelopeV2 {
  readonly format: typeof SOLANA_PEER_ENVELOPE_FORMAT;
  readonly chain: 'solana';
  readonly v: typeof SOLANA_PEER_ENVELOPE_VERSION;
  readonly type: SolanaPeerMessageType;
  readonly ad: string;
  readonly orderId: string;
  readonly sender: string;
  readonly recipient: string;
  readonly nonce: string;
  readonly expiresAtSeconds: string;
  readonly termsHash: string;
  readonly body: SolanaPeerOfferBody | SolanaPeerAcceptBody;
}

export interface SolanaPeerVerificationRequest {
  readonly binding: TradeBinding;
  readonly terms: SolanaTermsInput;
  readonly termsHash: string;
  readonly role: SolanaRole;
  readonly signerMessagingKey: string;
  readonly counterpartyMessagingKey: string;
  readonly nowSeconds: number | string;
  readonly envelopeExpiresAtSeconds: number | string | null;
  readonly acceptance: SolanaPeerAcceptanceWire;
}

/** Verified Solana candidate evidence. Never carries signature bytes and never grants economic authority. */
export interface SolanaPeerVerifiedEvidence {
  readonly chain: 'solana';
  readonly scheme: 'solana-offchain-v1-ed25519';
  readonly candidateOnly: true;
  readonly economicPreparationAllowed: false;
  readonly finality: 'offchain-candidate';
  readonly binding: TradeBinding;
  readonly statement: SolanaPeerAcceptanceV1;
  readonly termsHash: string;
  readonly termsMessageSha256: string;
  readonly acceptanceMessageSha256: string;
  readonly effectiveNotAfterSeconds: string;
}

export interface SolanaPeerReplayAdmission {
  readonly status: 'recorded' | 'duplicate';
  readonly economicPreparationAllowed: false;
}

export interface SolanaPeerReplayStatusView {
  readonly tombstoned: boolean;
  readonly sellerRecorded: boolean;
  readonly buyerRecorded: boolean;
  readonly freshness: 'local-history';
  readonly economicPreparationAllowed: false;
}

export type SolanaTradeRef = BoundSolanaTrade | { readonly binding: TradeBinding; readonly terms: SolanaTermsInput };

export interface SolanaPeerVerifierPort {
  verify(
    request: SolanaPeerVerificationRequest, signal?: AbortSignal,
  ): Promise<SolanaPeerPortResult<SolanaPeerVerifiedEvidence>>;
}

export interface SolanaPeerReplayPort {
  admit(evidence: SolanaPeerVerifiedEvidence): Promise<SolanaPeerPortResult<SolanaPeerReplayAdmission>>;
  tombstone(trade: SolanaTradeRef): Promise<SolanaPeerPortResult<void>>;
  status(trade: SolanaTradeRef): Promise<SolanaPeerPortResult<SolanaPeerReplayStatusView>>;
}

export interface SolanaPeerPortOptions {
  readonly registry: SolanaRegistryView;
  readonly vault: Pick<VaultService, 'read' | 'commit'> & VaultSessionAuthority;
  readonly session: VaultSession;
  readonly clock: SolanaLedgerClock;
}

export interface SolanaPeerPorts {
  readonly verifier: SolanaPeerVerifierPort;
  readonly replay: SolanaPeerReplayPort;
  dispose(): void;
}

export interface AuthenticatedSolanaEnvelopeContext {
  readonly sender: string;
  readonly recipient: string;
  readonly ad: string;
  readonly nowSeconds: string;
}

export interface SolanaPeerRoleStatusView {
  readonly role: SolanaRole;
  readonly wallet: string;
  readonly scheme: 'solana-offchain-v1-ed25519';
  readonly termsHash: string;
  readonly notAfterSeconds: string;
  readonly effectiveNotAfterSeconds: string;
  readonly finality: 'offchain-candidate';
  readonly checkedAtSeconds: string;
  readonly label: string | null;
}

export type SolanaPeerAcceptanceState =
  | 'none' | 'seller-verified' | 'both-verified' | 'withdrawn' | 'expired' | 'invalid';

export interface SolanaPeerAcceptanceStatus {
  readonly chain: 'solana';
  readonly termsHash: string | null;
  readonly state: SolanaPeerAcceptanceState;
  readonly seller: SolanaPeerRoleStatusView | null;
  readonly buyer: SolanaPeerRoleStatusView | null;
  readonly refusal: SolanaPeerAcceptanceCode | null;
  readonly label: string | null;
  readonly freshness: 'local-history';
  readonly economicPreparationAllowed: false;
}

const ENVELOPE_KEYS = Object.freeze([
  'format', 'chain', 'v', 'type', 'ad', 'orderId', 'sender', 'recipient',
  'nonce', 'expiresAtSeconds', 'termsHash', 'body',
]);
const WIRE_KEYS = Object.freeze(['statement', 'termsSignatureBase64', 'acceptanceSignatureBase64']);
const REQUEST_KEYS = Object.freeze([
  'binding', 'terms', 'termsHash', 'role', 'signerMessagingKey', 'counterpartyMessagingKey',
  'nowSeconds', 'envelopeExpiresAtSeconds', 'acceptance',
]);
const AUTH_CONTEXT_KEYS = Object.freeze(['sender', 'recipient', 'ad', 'nowSeconds']);
const AD_PATTERN = /^30078:([0-9a-f]{64}):p2p-offramp:v1:([0-9a-f]{64})$/;
const BASE64_SIG_LENGTH = 88;
const LIFETIME = BigInt(MAX_SOLANA_MESSAGE_LIFETIME_SECONDS);
const HORIZON = BigInt(SOLANA_PEER_ACCEPT_HORIZON_SECONDS);
const utf8 = new TextEncoder();

interface InternalAdmission {
  readonly trade: BoundSolanaTrade;
  readonly context: Omit<SolanaPeerContext, 'nowSeconds'>;
  readonly proof: SolanaPeerProof;
}

const EVIDENCE_BRAND = new WeakSet<object>();
export const isSolanaPeerVerifiedEvidence = (value: unknown): value is SolanaPeerVerifiedEvidence =>
  typeof value === 'object' && value !== null && EVIDENCE_BRAND.has(value);

const ok = <T>(value: T): SolanaPeerPortResult<T> => Object.freeze({ ok: true as const, value });
const err = (code: SolanaPeerAcceptanceCode): SolanaPeerPortResult<never> =>
  Object.freeze({ ok: false as const, code });

function mapCoreCode(code: CoreErrorCode): SolanaPeerAcceptanceCode {
  if (code === 'UNSUPPORTED_PROVIDER' || code === 'UNSUPPORTED_VERSION') return 'UNSUPPORTED';
  if (code === 'USER_REJECTED' || code === 'BROADCAST_UNKNOWN') return 'UNAVAILABLE';
  return code;
}

function secondsBigInt(value: unknown, allowZero: boolean): bigint {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return fail('INVALID_INPUT');
    if (!allowZero && value === 0) return fail('INVALID_INPUT');
    return BigInt(value);
  }
  const parsed = decimalU64(value);
  if (!allowZero && parsed === 0n) return fail('INVALID_INPUT');
  return parsed;
}

/** Strict RFC 4648 base64 decoding of an exact 64-byte non-zero Ed25519 signature. */
function decodeSignatureBase64(input: unknown): Uint8Array {
  if (typeof input !== 'string' || input.length !== BASE64_SIG_LENGTH) return fail('INVALID_INPUT');
  let bytes: Uint8Array;
  try { bytes = decodeBase64(input, BASE64_SIG_LENGTH); } catch { return fail('INVALID_INPUT'); }
  if (bytes.length !== SOLANA_PEER_SIGNATURE_BYTES || encodeBase64(bytes) !== input) return fail('INVALID_INPUT');
  if (bytes.every(byte => byte === 0)) return fail('INVALID_INPUT');
  return bytes;
}

function parseAd(ad: unknown): { readonly author: string; readonly orderId: string } {
  if (typeof ad !== 'string') return fail('INVALID_INPUT');
  const match = AD_PATTERN.exec(ad);
  if (match === null) return fail('INVALID_INPUT');
  return { author: messagingKey(match[1]), orderId: match[2]! };
}

/** Validates an untrusted Solana wire acceptance object (no signature verification yet). */
export function parseSolanaPeerAcceptanceWire(
  input: unknown,
): SolanaPeerPortResult<Readonly<SolanaPeerAcceptanceWire>> {
  try {
    const raw = exactData(input, WIRE_KEYS);
    const statement = snapshotPeerAcceptance(raw.statement);
    const termsSig = decodeSignatureBase64(raw.termsSignatureBase64);
    const acceptSig = decodeSignatureBase64(raw.acceptanceSignatureBase64);
    termsSig.fill(0);
    acceptSig.fill(0);
    return ok(deepFreeze<SolanaPeerAcceptanceWire>({
      statement,
      termsSignatureBase64: raw.termsSignatureBase64 as string,
      acceptanceSignatureBase64: raw.acceptanceSignatureBase64 as string,
    }));
  } catch (error) {
    return err(mapCoreCode(failureCode(error, 'INVALID_INPUT')));
  }
}

function checkPreEnvelopeDiscriminators(parsed: unknown): SolanaPeerAcceptanceCode | null {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 'INVALID_INPUT';
  const proto: unknown = Object.getPrototypeOf(parsed);
  if (proto !== Object.prototype && proto !== null) return 'INVALID_INPUT';
  const chainDesc = Object.getOwnPropertyDescriptor(parsed, 'chain');
  if (chainDesc && 'value' in chainDesc && chainDesc.value !== 'solana') return 'WRONG_CHAIN';
  const vDesc = Object.getOwnPropertyDescriptor(parsed, 'v');
  if (vDesc && 'value' in vDesc && vDesc.value !== SOLANA_PEER_ENVELOPE_VERSION) return 'UNSUPPORTED';
  const formatDesc = Object.getOwnPropertyDescriptor(parsed, 'format');
  if (formatDesc && 'value' in formatDesc && typeof formatDesc.value === 'string' &&
      formatDesc.value !== SOLANA_PEER_ENVELOPE_FORMAT) {
    return formatDesc.value.startsWith('p2p-offramp/solana/peer-envelope/') ? 'UNSUPPORTED' : 'INVALID_INPUT';
  }
  return null;
}

/**
 * Strict bounded parser for Solana version 2 peer-negotiation rumor JSON.
 * Refuses EVM v2 envelopes, v1 downgrades, bare terms/revision bodies, duplicate JSON keys,
 * unknown fields, oversize payloads, wrong signature lengths, and swapped role/messaging keys.
 */
export function parseSolanaPeerEnvelope(text: unknown): SolanaPeerPortResult<Readonly<SolanaPeerEnvelopeV2>> {
  try {
    if (typeof text !== 'string') return err('INVALID_INPUT');
    if (text.length > MAX_SOLANA_PEER_ENVELOPE_BYTES) return err('LIMIT_EXCEEDED');
    const encoded = utf8.encode(text);
    if (encoded.byteLength > MAX_SOLANA_PEER_ENVELOPE_BYTES) return err('LIMIT_EXCEEDED');
    let parsed: unknown;
    try { parsed = parseStrictJsonBytes(encoded, MAX_SOLANA_PEER_ENVELOPE_BYTES); }
    catch (error) {
      const code = typeof error === 'object' && error !== null &&
        Object.getOwnPropertyDescriptor(error, 'code')?.value === 'LIMIT_EXCEEDED'
        ? 'LIMIT_EXCEEDED' : 'INVALID_INPUT';
      return err(code);
    }
    const earlyRefusal = checkPreEnvelopeDiscriminators(parsed);
    if (earlyRefusal !== null) return err(earlyRefusal);
    const raw = exactData(parsed, ENVELOPE_KEYS);
    if (raw.format !== SOLANA_PEER_ENVELOPE_FORMAT || raw.chain !== 'solana' ||
        raw.v !== SOLANA_PEER_ENVELOPE_VERSION) return err('INVALID_INPUT');
    if (raw.type !== 'terms-offer' && raw.type !== 'terms-accept') return err('INVALID_INPUT');
    const type: SolanaPeerMessageType = raw.type;
    const ad = parseAd(raw.ad);
    if (raw.orderId !== ad.orderId) return err('INVALID_INPUT');
    const sender = messagingKey(raw.sender);
    const recipient = messagingKey(raw.recipient);
    if (sender === recipient) return err('INVALID_INPUT');
    if (ad.author !== (type === 'terms-offer' ? sender : recipient)) return err('UNAUTHORIZED');
    fromHex32(raw.nonce);
    fromHex32(raw.termsHash);
    secondsBigInt(raw.expiresAtSeconds, false);
    const body = exactData(raw.body, type === 'terms-offer' ? ['terms', 'acceptance'] : ['revision', 'acceptance']);
    const wire = parseSolanaPeerAcceptanceWire(body.acceptance);
    if (!wire.ok) return wire;
    const statement = wire.value.statement;
    if (statement.role !== (type === 'terms-offer' ? 'seller' : 'buyer') ||
        statement.termsHash !== raw.termsHash || statement.ownMessagingKey !== sender ||
        statement.counterpartyMessagingKey !== recipient) {
      return err('UNAUTHORIZED');
    }
    let stableBody: SolanaPeerOfferBody | SolanaPeerAcceptBody;
    if (type === 'terms-offer') {
      if (typeof body.terms !== 'string' || body.terms.length === 0) return err('INVALID_INPUT');
      if (body.terms.length > MAX_SOLANA_OFFER_TERMS_BYTES ||
          utf8.encode(body.terms).byteLength > MAX_SOLANA_OFFER_TERMS_BYTES) {
        return err('LIMIT_EXCEEDED');
      }
      stableBody = { terms: body.terms, acceptance: wire.value };
    } else {
      secondsBigInt(body.revision, false);
      stableBody = { revision: body.revision as string, acceptance: wire.value };
    }
    return ok(deepFreeze<SolanaPeerEnvelopeV2>({
      format: SOLANA_PEER_ENVELOPE_FORMAT, chain: 'solana', v: SOLANA_PEER_ENVELOPE_VERSION, type,
      ad: raw.ad as string, orderId: raw.orderId as string, sender, recipient,
      nonce: raw.nonce as string, expiresAtSeconds: raw.expiresAtSeconds as string,
      termsHash: raw.termsHash as string, body: stableBody,
    }));
  } catch (error) {
    return err(mapCoreCode(failureCode(error, 'INVALID_INPUT')));
  }
}

/** Validates and canonically serializes a Solana version 2 peer-negotiation envelope. */
export function encodeSolanaPeerEnvelope(envelope: SolanaPeerEnvelopeV2): SolanaPeerPortResult<string> {
  try {
    const raw = exactData(envelope, ENVELOPE_KEYS);
    const bodyRaw = raw.type === 'terms-offer'
      ? exactData(raw.body, ['terms', 'acceptance'])
      : raw.type === 'terms-accept' ? exactData(raw.body, ['revision', 'acceptance']) : fail('INVALID_INPUT');
    const wire = parseSolanaPeerAcceptanceWire(bodyRaw.acceptance);
    if (!wire.ok) return wire;
    const st = wire.value.statement;
    const acceptance = {
      statement: {
        v: st.v, role: st.role, wallet: st.wallet, ownMessagingKey: st.ownMessagingKey,
        counterpartyMessagingKey: st.counterpartyMessagingKey, networkId: st.networkId,
        deploymentId: st.deploymentId, genesisHash: st.genesisHash, programId: st.programId,
        termsHash: st.termsHash, notAfterSeconds: st.notAfterSeconds,
      },
      termsSignatureBase64: wire.value.termsSignatureBase64,
      acceptanceSignatureBase64: wire.value.acceptanceSignatureBase64,
    };
    const body = raw.type === 'terms-offer'
      ? { terms: bodyRaw.terms, acceptance }
      : { revision: bodyRaw.revision, acceptance };
    const json = JSON.stringify({
      format: raw.format, chain: raw.chain, v: raw.v, type: raw.type, ad: raw.ad, orderId: raw.orderId,
      sender: raw.sender, recipient: raw.recipient, nonce: raw.nonce, expiresAtSeconds: raw.expiresAtSeconds,
      termsHash: raw.termsHash, body,
    });
    const reparsed = parseSolanaPeerEnvelope(json);
    if (!reparsed.ok) return reparsed;
    return ok(json);
  } catch (error) {
    return err(mapCoreCode(failureCode(error, 'INVALID_INPUT')));
  }
}

function verifyBoundProof(
  trade: BoundSolanaTrade, role: SolanaRole, signerKey: string, counterpartyKey: string,
  now: bigint, envelopeExpiry: bigint | null, wire: SolanaPeerAcceptanceWire,
): { readonly evidence: SolanaPeerVerifiedEvidence; readonly admission: InternalAdmission } {
  const acceptBefore = decimalU64(trade.terms.acceptBeforeSeconds);
  if (envelopeExpiry !== null) {
    if (now >= envelopeExpiry) fail('EXPIRED');
    if (envelopeExpiry - now > LIFETIME) fail('LIMIT_EXCEEDED');
  }
  if (acceptBefore > now && acceptBefore - now > HORIZON) fail('LIMIT_EXCEEDED');
  const termsSignature = decodeSignatureBase64(wire.termsSignatureBase64);
  const acceptanceSignature = decodeSignatureBase64(wire.acceptanceSignatureBase64);
  const effectiveEnvelopeExpiry = (envelopeExpiry ?? BigInt(wire.statement.notAfterSeconds)).toString();
  const context: SolanaPeerContext = {
    role, ownMessagingKey: signerKey, counterpartyMessagingKey: counterpartyKey,
    nowSeconds: now.toString(), envelopeExpiresAtSeconds: effectiveEnvelopeExpiry,
  };
  let verified;
  try {
    verified = checkSolanaPeerAcceptance(trade, context, {
      statement: wire.statement, termsSignature, acceptanceSignature,
    });
  } catch (error) {
    termsSignature.fill(0);
    acceptanceSignature.fill(0);
    throw error;
  }
  const evidence = deepFreeze<SolanaPeerVerifiedEvidence>({
    chain: 'solana', scheme: 'solana-offchain-v1-ed25519', candidateOnly: true,
    economicPreparationAllowed: false, finality: 'offchain-candidate',
    binding: { ...trade.binding }, statement: verified.statement, termsHash: trade.termsHash,
    termsMessageSha256: verified.termsMessageSha256, acceptanceMessageSha256: verified.acceptanceMessageSha256,
    effectiveNotAfterSeconds: verified.effectiveNotAfterSeconds,
  });
  EVIDENCE_BRAND.add(evidence);
  const admission: InternalAdmission = {
    trade,
    context: Object.freeze({
      role, ownMessagingKey: signerKey, counterpartyMessagingKey: counterpartyKey,
      envelopeExpiresAtSeconds: effectiveEnvelopeExpiry,
    }),
    proof: { statement: verified.statement, termsSignature, acceptanceSignature },
  };
  return { evidence, admission };
}

/**
 * Offline single-call envelope verification against locally bound terms and an authenticated NIP-17 session.
 * Performs no replay persistence and grants no economic preparation or funding authority.
 */
export function verifySolanaPeerEnvelope(
  registry: SolanaRegistryView, binding: TradeBinding, terms: SolanaTermsInput,
  contextInput: AuthenticatedSolanaEnvelopeContext, text: unknown,
): SolanaPeerPortResult<SolanaPeerVerifiedEvidence> {
  let admission: InternalAdmission | undefined;
  try {
    const parsed = parseSolanaPeerEnvelope(text);
    if (!parsed.ok) return parsed;
    const envelope = parsed.value;
    const auth = exactData(contextInput, AUTH_CONTEXT_KEYS);
    const sender = messagingKey(auth.sender);
    const recipient = messagingKey(auth.recipient);
    if (sender === recipient) return err('INVALID_INPUT');
    const now = secondsBigInt(auth.nowSeconds, true);
    if (sender !== envelope.sender || recipient !== envelope.recipient || auth.ad !== envelope.ad) {
      return err('UNAUTHORIZED');
    }
    const trade = bindTrade(registry, binding, terms);
    if (trade.terms.orderId !== envelope.orderId || trade.termsHash !== envelope.termsHash) {
      return err('UNAUTHORIZED');
    }
    if ('revision' in envelope.body && trade.terms.revision !== envelope.body.revision) {
      return err('UNAUTHORIZED');
    }
    const envelopeExpiry = secondsBigInt(envelope.expiresAtSeconds, false);
    const checked = verifyBoundProof(
      trade, envelope.body.acceptance.statement.role, sender, recipient, now, envelopeExpiry,
      envelope.body.acceptance,
    );
    admission = checked.admission;
    return ok(checked.evidence);
  } catch (error) {
    return err(mapCoreCode(failureCode(error, 'INVALID_INPUT')));
  } finally {
    admission?.proof.termsSignature.fill(0);
    admission?.proof.acceptanceSignature.fill(0);
  }
}

function resolveTradeRef(registry: SolanaRegistryView, input: SolanaTradeRef): BoundSolanaTrade {
  if (isBoundSolanaTrade(input)) {
    return bindTrade(registry, input.binding, input.terms);
  }
  const raw = exactData(input, ['binding', 'terms']);
  return bindTrade(registry, raw.binding as TradeBinding, raw.terms as SolanaTermsInput);
}

/**
 * Composition factory implementing Solana verifier and encrypted replay-ledger ports with serialized vault
 * commits, `TOMBSTONED` vs `CONFLICT` disambiguation, and strict `economicPreparationAllowed: false`.
 */
export function createSolanaPeerAcceptancePorts(options: SolanaPeerPortOptions): SolanaPeerPorts {
  if (typeof options !== 'object' || options === null) fail('INVALID_INPUT');
  const { registry, vault, session, clock } = options;
  const ledger = new SolanaPeerReplayLedger(vault, session, clock);
  const verifiedByPort = new WeakMap<SolanaPeerVerifiedEvidence, InternalAdmission>();
  const ownedSignatures = new Set<Uint8Array>();
  let disposed = false;
  let tail: Promise<unknown> = Promise.resolve();

  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work, work);
    tail = next.then(() => undefined, () => undefined);
    return next;
  };
  const mapResult = <T>(result: CoreResult<T>): SolanaPeerPortResult<T> =>
    result.ok ? ok(result.value) : err(mapCoreCode(result.error.code));

  const verifier: SolanaPeerVerifierPort = Object.freeze({
    async verify(
      requestInput: SolanaPeerVerificationRequest, signal?: AbortSignal,
    ): Promise<SolanaPeerPortResult<SolanaPeerVerifiedEvidence>> {
      if (disposed || signal?.aborted) return err('CANCELLED');
      try {
        const raw = exactData(requestInput, REQUEST_KEYS);
        if (raw.role !== 'seller' && raw.role !== 'buyer') return err('INVALID_INPUT');
        const signer = messagingKey(raw.signerMessagingKey);
        const counterparty = messagingKey(raw.counterpartyMessagingKey);
        if (signer === counterparty) return err('INVALID_INPUT');
        fromHex32(raw.termsHash);
        const now = secondsBigInt(raw.nowSeconds, true);
        const envelopeExpiry = raw.envelopeExpiresAtSeconds === null
          ? null : secondsBigInt(raw.envelopeExpiresAtSeconds, false);
        const trade = bindTrade(registry, raw.binding as TradeBinding, raw.terms as SolanaTermsInput);
        if (trade.termsHash !== raw.termsHash) return err('INTEGRITY_FAILURE');
        const wire = parseSolanaPeerAcceptanceWire(raw.acceptance);
        if (!wire.ok) return wire;
        const { evidence, admission } = verifyBoundProof(
          trade, raw.role, signer, counterparty, now, envelopeExpiry, wire.value,
        );
        if (disposed || signal?.aborted) {
          admission.proof.termsSignature.fill(0);
          admission.proof.acceptanceSignature.fill(0);
          return err('CANCELLED');
        }
        verifiedByPort.set(evidence, admission);
        ownedSignatures.add(admission.proof.termsSignature);
        ownedSignatures.add(admission.proof.acceptanceSignature);
        return ok(evidence);
      } catch (error) {
        return err(mapCoreCode(failureCode(error, 'INVALID_INPUT')));
      }
    },
  });

  const replay: SolanaPeerReplayPort = Object.freeze({
    admit(evidence: SolanaPeerVerifiedEvidence): Promise<SolanaPeerPortResult<SolanaPeerReplayAdmission>> {
      if (disposed) return Promise.resolve(err('CANCELLED'));
      if (!isSolanaPeerVerifiedEvidence(evidence)) return Promise.resolve(err('INVALID_INPUT'));
      const entry = verifiedByPort.get(evidence);
      if (!entry) return Promise.resolve(err('INVALID_INPUT'));
      return serial(async () => {
        if (disposed) return err('CANCELLED');
        const result = await ledger.admit(entry.trade, entry.context, entry.proof);
        if (result.ok) {
          return ok(Object.freeze({
            status: result.value.status, economicPreparationAllowed: false as const,
          }));
        }
        if (result.error.code !== 'CONFLICT') return err(mapCoreCode(result.error.code));
        const current = await ledger.status(entry.trade);
        return err(current.ok && current.value.tombstoned ? 'TOMBSTONED' : 'CONFLICT');
      });
    },
    tombstone(tradeRef: SolanaTradeRef): Promise<SolanaPeerPortResult<void>> {
      if (disposed) return Promise.resolve(err('CANCELLED'));
      let bound: BoundSolanaTrade;
      try { bound = resolveTradeRef(registry, tradeRef); }
      catch (error) { return Promise.resolve(err(mapCoreCode(failureCode(error, 'INVALID_INPUT')))); }
      return serial(async () => {
        if (disposed) return err('CANCELLED');
        return mapResult(await ledger.tombstone(bound));
      });
    },
    status(tradeRef: SolanaTradeRef): Promise<SolanaPeerPortResult<SolanaPeerReplayStatusView>> {
      if (disposed) return Promise.resolve(err('CANCELLED'));
      let bound: BoundSolanaTrade;
      try { bound = resolveTradeRef(registry, tradeRef); }
      catch (error) { return Promise.resolve(err(mapCoreCode(failureCode(error, 'INVALID_INPUT')))); }
      return serial(async () => {
        if (disposed) return err('CANCELLED');
        const result = await ledger.status(bound);
        if (!result.ok) return err(mapCoreCode(result.error.code));
        return ok(Object.freeze({
          tombstoned: result.value.tombstoned, sellerRecorded: result.value.seller,
          buyerRecorded: result.value.buyer, freshness: 'local-history' as const,
          economicPreparationAllowed: false as const,
        }));
      });
    },
  });

  return Object.freeze({
    verifier,
    replay,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const sigBytes of ownedSignatures) sigBytes.fill(0);
      ownedSignatures.clear();
      ledger.dispose();
    },
  });
}

/** Display label for one verified Solana peer-acceptance statement. */
export function solanaPeerRoleLabel(evidence: Pick<SolanaPeerVerifiedEvidence, 'statement'>): string {
  const who = evidence.statement.role === 'seller' ? 'seller' : 'buyer';
  return `${who}: signed by Solana wallet ${evidence.statement.wallet}`;
}

/** Pure UI status summary over verified Solana evidence and local replay status (no authority). */
export function summarizeSolanaPeerAcceptanceStatus(input: {
  readonly termsHash: string | null;
  readonly seller: SolanaPeerVerifiedEvidence | null;
  readonly buyer: SolanaPeerVerifiedEvidence | null;
  readonly tombstoned: boolean;
  readonly checkedAtSeconds: string;
  readonly refusal?: SolanaPeerAcceptanceCode | null;
}): SolanaPeerAcceptanceStatus {
  const now = decimalU64(input.checkedAtSeconds);
  const toRole = (evidence: SolanaPeerVerifiedEvidence | null): SolanaPeerRoleStatusView | null => {
    if (evidence === null) return null;
    if (!isSolanaPeerVerifiedEvidence(evidence)) return fail('INVALID_INPUT');
    return Object.freeze({
      role: evidence.statement.role, wallet: evidence.statement.wallet, scheme: evidence.scheme,
      termsHash: evidence.termsHash, notAfterSeconds: evidence.statement.notAfterSeconds,
      effectiveNotAfterSeconds: evidence.effectiveNotAfterSeconds, finality: evidence.finality,
      checkedAtSeconds: now.toString(), label: input.tombstoned ? null : solanaPeerRoleLabel(evidence),
    });
  };
  const seller = toRole(input.seller);
  const buyer = toRole(input.buyer);
  const refusal = input.refusal ?? null;
  if (input.tombstoned) {
    return deepFreeze<SolanaPeerAcceptanceStatus>({
      chain: 'solana', termsHash: input.termsHash, state: 'withdrawn', seller, buyer,
      refusal: refusal ?? 'TOMBSTONED', label: null, freshness: 'local-history', economicPreparationAllowed: false,
    });
  }
  const expired = [seller, buyer].some(role => role !== null && BigInt(role.effectiveNotAfterSeconds) <= now);
  if (expired || refusal === 'EXPIRED') {
    return deepFreeze<SolanaPeerAcceptanceStatus>({
      chain: 'solana', termsHash: input.termsHash, state: 'expired', seller, buyer,
      refusal: 'EXPIRED', label: null, freshness: 'local-history', economicPreparationAllowed: false,
    });
  }
  if (refusal !== null) {
    return deepFreeze<SolanaPeerAcceptanceStatus>({
      chain: 'solana', termsHash: input.termsHash, state: 'invalid', seller, buyer,
      refusal, label: null, freshness: 'local-history', economicPreparationAllowed: false,
    });
  }
  if (seller !== null && buyer !== null) {
    return deepFreeze<SolanaPeerAcceptanceStatus>({
      chain: 'solana', termsHash: input.termsHash, state: 'both-verified', seller, buyer,
      refusal: null, label: SOLANA_BOTH_VERIFIED_LABEL, freshness: 'local-history', economicPreparationAllowed: false,
    });
  }
  if (seller !== null) {
    return deepFreeze<SolanaPeerAcceptanceStatus>({
      chain: 'solana', termsHash: input.termsHash, state: 'seller-verified', seller, buyer,
      refusal: null, label: seller.label, freshness: 'local-history', economicPreparationAllowed: false,
    });
  }
  return deepFreeze<SolanaPeerAcceptanceStatus>({
    chain: 'solana', termsHash: input.termsHash, state: 'none', seller: null, buyer: null,
    refusal: null, label: null, freshness: 'local-history', economicPreparationAllowed: false,
  });
}
