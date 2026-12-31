/** Offline EOA-only view of the D1 version 2 carrier. The wire format has one definition: packages/exchange
 * `parseEnvelopeV2` (the live carrier). This module narrows it to fixed 65-byte EOA signatures and valid BIP-340 key
 * points for the fixed vectors. Parsing is not channel authentication, account classification, replay admission or
 * permission to prepare a transaction; the exchange composition (evm-peer-port.ts) does those. */
import { parseEnvelopeV2, MAX_ENVELOPE_BYTES, MAX_OFFER_TERMS_BYTES, type ExchangeEnvelopeV2 } from '../../exchange/index.ts';
import { snapshotEvmTerms, type EvmDomainInput, type EvmTermsInput } from './evm-terms.ts';
import { snapshotPeerAcceptance, verifyEoaPeerAcceptance, type CandidateEoaPeerVerification, type PeerRegistryView } from './evm-peer-acceptance.ts';

const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const NativeBigInt = BigInt;
const NativeUint8Array = Uint8Array;
const stringCharCodeAt = String.prototype.charCodeAt;
const typedArrayFill = (objectGetPrototypeOf(NativeUint8Array.prototype) as { fill: (this: Uint8Array, value: number) => Uint8Array }).fill;

// Same ceilings as the exchange carrier (one wire format). EOA signatures are exactly 65 bytes here; the exchange
// carrier separately allows contract-wallet signatures up to MAX_PEER_SIGNATURE_BYTES within the same aggregate cap.
export const MAX_PEER_ENVELOPE_BYTES = MAX_ENVELOPE_BYTES;
export const MAX_PEER_TERMS_BYTES = MAX_OFFER_TERMS_BYTES;
export const MAX_PEER_MESSAGE_LIFETIME_SECONDS = 3_600n;
const U64 = (1n << 64n) - 1n;
const CONTEXT_KEYS: readonly string[] = objectFreeze(['sender', 'recipient', 'ad', 'nowSeconds']);

export type CandidatePeerEnvelopeV2 = ExchangeEnvelopeV2;
export interface AuthenticatedPeerEnvelopeContext {
  /** Supplied by the locally authenticated conversation, never from the carrier.
   * The recipient is this client, sender is its expected peer, and ad is the
   * conversation's selected advertisement. Clock is trusted local input. */
  readonly sender: string; readonly recipient: string; readonly ad: string; readonly nowSeconds: string;
}

function keyInList(key: string, keys: readonly string[]): boolean {
  for (let i = 0; i < keys.length; i++) if (keys[i] === key) return true;
  return false;
}

function exactData(input: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (typeof input !== 'object' || input === null || arrayIsArray(input)) return null;
  const proto: unknown = objectGetPrototypeOf(input);
  if (proto !== objectPrototype && proto !== null) return null;
  const own = reflectOwnKeys(input);
  if (own.length !== keys.length) return null;
  for (let i = 0; i < own.length; i++) {
    const k = own[i];
    if (typeof k !== 'string' || !keyInList(k, keys)) return null;
  }
  const out = objectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    const desc = objectGetOwnPropertyDescriptor(input, k);
    if (!desc || !objectHasOwn(desc, 'value') || desc.enumerable !== true) return null;
    out[k] = desc.value;
  }
  return out;
}

function hexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function isEoaSignatureHex(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 132) return false;
  if (reflectApply(stringCharCodeAt, value, [0]) !== 48 || reflectApply(stringCharCodeAt, value, [1]) !== 120) return false;
  for (let i = 2; i < 132; i++) {
    if (hexNibble(reflectApply(stringCharCodeAt, value, [i])) < 0) return false;
  }
  return true;
}

function decodeEoaSignatureHex(value: string): Uint8Array<ArrayBuffer> {
  const out = new NativeUint8Array(65);
  for (let i = 0; i < 65; i++) {
    const hi = hexNibble(reflectApply(stringCharCodeAt, value, [2 + i * 2]));
    const lo = hexNibble(reflectApply(stringCharCodeAt, value, [3 + i * 2]));
    out[i] = (hi << 4) | lo;
  }
  return out;
}

function seconds(value: unknown, allowZero = false): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 20) return false;
  const first = reflectApply(stringCharCodeAt, value, [0]);
  if (value.length === 1) {
    if (first === 48) return allowZero;
    if (first < 49 || first > 57) return false;
  } else {
    if (first < 49 || first > 57) return false;
    for (let i = 1; i < value.length; i++) {
      const c = reflectApply(stringCharCodeAt, value, [i]);
      if (c < 48 || c > 57) return false;
    }
  }
  return NativeBigInt(value) <= U64;
}

/** Strict bounded JSON parser (the exchange's version 2 parser, narrowed to EOA vectors). v1 negotiation and
 * terms-only proofs cannot be upgraded to D1 acceptance. The returned tree contains immutable scalar data. */
export function parseCandidatePeerEnvelope(text: unknown): Readonly<CandidatePeerEnvelopeV2> | null {
  try {
    const envelope = parseEnvelopeV2(text);
    if (envelope === null) return null;
    const acceptance = envelope.body.acceptance;
    if (!isEoaSignatureHex(acceptance.termsSignature) || !isEoaSignatureHex(acceptance.bindingSignature)) return null;
    snapshotPeerAcceptance(acceptance.binding); // valid secp256k1 key points
    return envelope;
  } catch { return null; }
}

/** Offline composition only: callers first authenticate NIP-17 and independently
 * review terms using their registry. The domain must equal the local registry entry.
 * This never discovers an account scheme or persists replay history. A valid result
 * still has no economic authority. */
export function verifyCandidatePeerEnvelope(registry: PeerRegistryView, domain: EvmDomainInput, terms: EvmTermsInput,
  context: AuthenticatedPeerEnvelopeContext, text: unknown): Readonly<CandidateEoaPeerVerification> | null {
  let termsSignature: Uint8Array<ArrayBuffer> | undefined;
  let bindingSignature: Uint8Array<ArrayBuffer> | undefined;
  try {
    const envelope = parseCandidatePeerEnvelope(text);
    if (!envelope) return null;
    const trusted = exactData(context, CONTEXT_KEYS);
    if (!trusted) return null;
    const reviewed = snapshotEvmTerms(terms);
    if (
      trusted.sender !== envelope.sender ||
      trusted.recipient !== envelope.recipient ||
      trusted.ad !== envelope.ad ||
      !seconds(trusted.nowSeconds, true) ||
      !seconds(envelope.expiresAtSeconds, false) ||
      reviewed.orderId !== envelope.orderId ||
      (objectHasOwn(envelope.body, 'revision') && reviewed.revision !== (envelope.body as { readonly revision: string }).revision)
    ) return null;
    const now = NativeBigInt(trusted.nowSeconds);
    const expiry = NativeBigInt(envelope.expiresAtSeconds);
    if (now >= expiry || expiry - now > MAX_PEER_MESSAGE_LIFETIME_SECONDS) return null;
    termsSignature = decodeEoaSignatureHex(envelope.body.acceptance.termsSignature);
    bindingSignature = decodeEoaSignatureHex(envelope.body.acceptance.bindingSignature);
    return verifyEoaPeerAcceptance(registry, domain, reviewed, {
      role: envelope.body.acceptance.binding.role,
      ownMessagingKey: envelope.sender,
      counterpartyMessagingKey: envelope.recipient,
      nowSeconds: trusted.nowSeconds,
      envelopeExpiresAtSeconds: envelope.expiresAtSeconds,
    }, { binding: envelope.body.acceptance.binding, termsSignature, bindingSignature });
  } catch { return null; }
  finally {
    if (termsSignature) reflectApply(typedArrayFill, termsSignature, [0]);
    if (bindingSignature) reflectApply(typedArrayFill, bindingSignature, [0]);
  }
}
