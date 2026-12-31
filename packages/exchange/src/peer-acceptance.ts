/**
 * D1 Option B peer-acceptance carrier: version 2 envelopes for `terms-offer` and `terms-accept`, and the ports through
 * which the exchange verifies and durably admits wallet acceptance statements.
 *
 * Each statement is two wallet signatures by the account the reviewed terms name for the sender's role: one over the
 * EIP-712 TradeTerms digest (the termsHash) and one over the EIP-712 PeerAcceptance binding (termsHash, role, account,
 * both messaging keys, notAfterSeconds) in the same registry-derived domain. Neither signature alone is accepted.
 *
 * This package stays wallet- and chain-free. Signature checks, account classification from pinned native code,
 * ERC-1271 reads and the encrypted replay ledger are injected by composition (packages/wallet/src/evm-peer-port.ts
 * implements both ports); nothing here imports packages/wallet.
 *
 * Authority: a verified acceptance is a point-in-time communication fact about two wallet statements. It never funds,
 * approves, releases or refunds; chain observation stays the only funding authority, and the escrow lets the seller fund
 * without any acceptance. After funding, acceptance state never vetoes release, refund or payout.
 */
import type { ReviewedEvmTerms } from '../../domain/index.ts';
import type { Role } from './machine.ts';
import { isEvmAddress, isHex64, MAX_ENVELOPE_BYTES, MAX_OFFER_TERMS_BYTES, parseAdAddress } from './messages.ts';

/** Struct version inside the signed PeerAcceptance binding (distinct from the envelope version). */
export const PEER_ACCEPTANCE_BINDING_VERSION = 1;
/** Decoded bytes per signature. EOA signatures must be exactly 65 bytes; contract-wallet (ERC-1271) signatures may use
 * up to this many. Both signatures, the binding and (for an offer) the terms share the unchanged 24,576-byte envelope cap,
 * so an offer with the largest terms and the largest contract signatures is refused before sending (LIMIT_EXCEEDED). */
export const MAX_PEER_SIGNATURE_BYTES = 2048;
/** acceptBeforeSeconds may be at most this far ahead when a statement is admitted. Bounds each replay-ledger entry's
 * life: entries retire only after the terms deadline (plus grace), so terms cannot pin ledger capacity indefinitely. */
export const MAX_PEER_ACCEPT_HORIZON_SECONDS = 604_800;
/** Funding rechecks require the statement to stay valid at least this long (block.timestamp vs local clock skew). */
export const FUNDING_SAFETY_MARGIN_SECONDS = 120;

export type PeerMessageType = 'terms-offer' | 'terms-accept';
export interface PeerAcceptanceBinding {
  readonly v: 1; readonly termsHash: string; readonly role: Role; readonly account: string;
  /** Always the signer's messaging key, also when the local client is the recipient. */
  readonly ownMessagingKey: string; readonly counterpartyMessagingKey: string;
  /** Positive canonical decimal seconds (uint64). */
  readonly notAfterSeconds: string;
}
/** Wire acceptance: the binding plus both signatures as canonical lowercase 0x-prefixed hex. No scheme field: the
 * verifier derives EOA vs contract wallet from pinned native code, never from the sender. */
export interface PeerAcceptanceWire {
  readonly binding: PeerAcceptanceBinding; readonly termsSignature: string; readonly bindingSignature: string;
}
export type PeerOfferBody = { readonly terms: string; readonly acceptance: PeerAcceptanceWire };
export type PeerAcceptBody = { readonly revision: string; readonly acceptance: PeerAcceptanceWire };
export interface ExchangeEnvelopeV2 {
  readonly v: 2; readonly type: PeerMessageType;
  readonly ad: string; readonly orderId: string; readonly sender: string; readonly recipient: string;
  /** Authenticated take rumor ID, shared with the v1 control messages. */
  readonly nonce: string; readonly expiresAtSeconds: string; readonly termsHash: string;
  readonly body: PeerOfferBody | PeerAcceptBody;
}

/** Refusal vocabulary shared by both ports. */
export type PeerAcceptanceCode = 'INVALID_INPUT' | 'UNAUTHORIZED' | 'EXPIRED' | 'WRONG_CHAIN' | 'UNSUPPORTED' | 'TOMBSTONED'
  | 'CONFLICT' | 'LIMIT_EXCEEDED' | 'UNAVAILABLE' | 'TIMEOUT' | 'CANCELLED' | 'LOCKED' | 'INTEGRITY_FAILURE';
export type PeerPortResult<T> = { readonly ok: true; readonly value: T } |
  { readonly ok: false; readonly code: PeerAcceptanceCode; readonly reason?: string };

/** Everything here comes from the locally authenticated session and local review, except `acceptance`. */
export interface PeerVerificationRequest {
  /** Terms reviewed locally against the local registry (network and deployment are registry values). */
  readonly reviewed: ReviewedEvmTerms;
  /** The exchange's own hashTerms(reviewed); the verifier recomputes it from its registry and must agree. */
  readonly termsHash: string;
  /** Role of the signer, fixed by the session (who sent or is sending), never by the message. */
  readonly role: Role;
  /** Signer's authenticated messaging key (NIP-17 seal author, or self when sending) and the other party's key. */
  readonly signerMessagingKey: string; readonly counterpartyMessagingKey: string;
  /** Trusted local unix seconds. */
  readonly nowSeconds: number;
  /** Authenticated envelope deadline on arrival; null when rechecking a stored statement. */
  readonly envelopeExpiresAtSeconds: number | null;
  readonly acceptance: PeerAcceptanceWire;
}
/** Verified statement metadata. Never contains signature bytes. */
export interface PeerVerifiedEvidence {
  readonly scheme: 'eoa' | 'erc1271';
  readonly binding: PeerAcceptanceBinding;
  readonly termsHash: string; readonly bindingHash: string;
  /** min(acceptBeforeSeconds, notAfterSeconds), plus the envelope expiry on arrival. */
  readonly effectiveNotAfterSeconds: string;
  /** Block whose code and ERC-1271 answers were read. Not finalized; rechecked before display and economic actions. */
  readonly anchor: { readonly height: string; readonly hash: string; readonly timestamp: string };
  readonly finality: 'unfinalized';
  readonly economicPreparationAllowed: false;
}
export interface PeerAcceptanceVerifierPort {
  verify(request: PeerVerificationRequest, signal?: AbortSignal): Promise<PeerPortResult<PeerVerifiedEvidence>>;
}
export interface PeerReplayScope {
  /** Advertisement address of the session and the counterparty's messaging key, for per-ad and per-peer quotas. */
  readonly ad: string; readonly peer: string;
  /** Terms deadline that the termsHash commits to; entries retire after it (plus a small skew). */
  readonly acceptBeforeSeconds: string;
  readonly nowSeconds: number;
  /** The session's end (advert expiry): a statement never accepted by then can no longer progress and frees quota. */
  readonly closesAtSeconds: number;
  /** Selected seller-side or buyer-side session: exempt from per-peer/per-ad quotas and may use reserved capacity. */
  readonly priority: boolean;
}
/** Durable, encrypted replay and cancellation memory keyed by (termsHash, role). Called only after authenticated receipt
 * (or before a local send) and only for the live session's own statements. */
export interface PeerReplayStorePort {
  /** Record a statement returned by this composition's verifier. Identical binding: duplicate (signature bytes never
   * compared). Different binding for the same (termsHash, role): CONFLICT. Tombstoned termsHash: TOMBSTONED. */
  admit(evidence: PeerVerifiedEvidence, scope: PeerReplayScope): Promise<PeerPortResult<{ readonly status: 'recorded' | 'duplicate' }>>;
  /** Irreversibly refuse every later statement for termsHash (cancel/reject). Idempotent. */
  tombstone(termsHash: string, scope: PeerReplayScope): Promise<PeerPortResult<void>>;
  /** Persisted-fresh read for display and economic rechecks. `tombstoned` is also true when the terms deadline is at or
   * below the store's retirement high-water mark, so a retired tombstone is never resurrected. */
  status(termsHash: string, scope: PeerReplayScope): Promise<PeerPortResult<{ readonly tombstoned: boolean;
    /** Complete admitted history is required for checkpoint restoration. Older ports without these flags cannot restore. */
    readonly sellerRecorded?: boolean; readonly buyerRecorded?: boolean }>>;
}
export interface PeerAcceptanceOptions {
  readonly verifier: PeerAcceptanceVerifierPort;
  readonly replay: PeerReplayStorePort;
}

const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const NativeArray = Array;
const NativeNumber = Number;
const numberIsFinite = Number.isFinite;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringFromCharCode = String.fromCharCode;
const stringSlice = String.prototype.slice;
const NativeTypeError = TypeError;

const U64_MAX_STR = '18446744073709551615';
const HEX_DIGITS = '0123456789abcdef';
const INVALID_JSON = Symbol('INVALID_JSON');
const MAX_JSON_NODES = 4096;

const ENVELOPE_KEYS = objectFreeze(['v', 'type', 'ad', 'orderId', 'sender', 'recipient', 'nonce', 'expiresAtSeconds', 'termsHash', 'body'] as const);
const BINDING_KEYS = objectFreeze(['v', 'termsHash', 'role', 'account', 'ownMessagingKey', 'counterpartyMessagingKey', 'notAfterSeconds'] as const);
const WIRE_KEYS = objectFreeze(['binding', 'termsSignature', 'bindingSignature'] as const);
const OFFER_BODY_KEYS = objectFreeze(['terms', 'acceptance'] as const);
const ACCEPT_BODY_KEYS = objectFreeze(['revision', 'acceptance'] as const);

function charCode(text: string, index: number): number {
  return reflectApply(stringCharCodeAt, text, [index]);
}
function sliceText(text: string, start: number, end: number): string {
  return reflectApply(stringSlice, text, [start, end]);
}
function setIndex<T>(array: T[], index: number, value: T): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(array, index, desc);
}
function defineOwnData(target: Record<string, unknown>, key: string, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || arrayIsArray(value)) return false;
  const proto: unknown = objectGetPrototypeOf(value);
  return proto === objectPrototype || proto === null;
}
function readOwnData(target: Record<string, unknown>, key: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const desc = objectGetOwnPropertyDescriptor(target, key);
  if (!desc || desc.enumerable !== true || !objectHasOwn(desc, 'value')) return { ok: false };
  return { ok: true, value: desc.value };
}
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = charCode(text, i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = charCode(text, i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}
function hexNibble(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  return -1;
}
function isLowerHexRange(text: string, start: number, length: number): boolean {
  if (start + length > text.length) return false;
  for (let i = start; i < start + length; i++) {
    const code = charCode(text, i);
    const digit = code >= 0x30 && code <= 0x39;
    const lower = code >= 0x61 && code <= 0x66;
    if (!digit && !lower) return false;
  }
  return true;
}
function isCanonicalPositiveDigits(value: unknown, maxLen: number): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLen) return false;
  const first = charCode(value, 0);
  if (first < 0x31 || first > 0x39) return false;
  for (let i = 1; i < value.length; i++) {
    const code = charCode(value, i);
    if (code < 0x30 || code > 0x39) return false;
  }
  return true;
}
function uint64(value: unknown): value is string {
  return isCanonicalPositiveDigits(value, 20) && (value.length < 20 || value <= U64_MAX_STR);
}
function uint64NonNegative(value: unknown): value is string {
  return value === '0' || uint64(value);
}
function hex4(code: number): string {
  return (
    HEX_DIGITS[(code >> 12) & 0xf]! +
    HEX_DIGITS[(code >> 8) & 0xf]! +
    HEX_DIGITS[(code >> 4) & 0xf]! +
    HEX_DIGITS[code & 0xf]!
  );
}
function jsonQuote(text: string): string {
  let out = '"';
  let chunkStart = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const code = charCode(text, i);
    let escaped: string | null = null;
    if (code === 0x22) escaped = '\\"';
    else if (code === 0x5c) escaped = '\\\\';
    else if (code === 0x08) escaped = '\\b';
    else if (code === 0x0c) escaped = '\\f';
    else if (code === 0x0a) escaped = '\\n';
    else if (code === 0x0d) escaped = '\\r';
    else if (code === 0x09) escaped = '\\t';
    else if (code < 0x20) escaped = `\\u00${HEX_DIGITS[(code >> 4) & 0xf]!}${HEX_DIGITS[code & 0xf]!}`;
    else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < len) {
        const next = charCode(text, i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          i++;
          continue;
        }
      }
      escaped = `\\u${hex4(code)}`;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      escaped = `\\u${hex4(code)}`;
    }
    if (escaped !== null) {
      if (i > chunkStart) out += sliceText(text, chunkStart, i);
      out += escaped;
      chunkStart = i + 1;
    }
  }
  if (chunkStart < len) out += sliceText(text, chunkStart, len);
  return `${out}"`;
}
function parseStrictJson(text: unknown, maxBytes: number, maxDepth: number): unknown {
  if (typeof text !== 'string' || text.length > maxBytes || utf8ByteLength(text) > maxBytes) return INVALID_JSON;
  const len = text.length;
  let index = 0;
  let nodes = 0;
  const skipSpace = (): void => {
    while (index < len) {
      const c = charCode(text, index);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) index++;
      else break;
    }
  };
  const readString = (): string | typeof INVALID_JSON => {
    index++;
    let out = '';
    let chunkStart = index;
    while (index < len) {
      const c = charCode(text, index);
      if (c < 0x20) return INVALID_JSON;
      if (c === 0x22) {
        if (index > chunkStart) out += sliceText(text, chunkStart, index);
        index++;
        return out;
      }
      if (c === 0x5c) {
        if (index > chunkStart) out += sliceText(text, chunkStart, index);
        index++;
        if (index >= len) return INVALID_JSON;
        const esc = charCode(text, index);
        if (esc === 0x22) { out += '"'; index++; }
        else if (esc === 0x5c) { out += '\\'; index++; }
        else if (esc === 0x2f) { out += '/'; index++; }
        else if (esc === 0x62) { out += '\b'; index++; }
        else if (esc === 0x66) { out += '\f'; index++; }
        else if (esc === 0x6e) { out += '\n'; index++; }
        else if (esc === 0x72) { out += '\r'; index++; }
        else if (esc === 0x74) { out += '\t'; index++; }
        else if (esc === 0x75) {
          if (index + 4 >= len) return INVALID_JSON;
          const n0 = hexNibble(charCode(text, index + 1));
          const n1 = hexNibble(charCode(text, index + 2));
          const n2 = hexNibble(charCode(text, index + 3));
          const n3 = hexNibble(charCode(text, index + 4));
          if (n0 < 0 || n1 < 0 || n2 < 0 || n3 < 0) return INVALID_JSON;
          out += stringFromCharCode((n0 << 12) | (n1 << 8) | (n2 << 4) | n3);
          index += 5;
        } else {
          return INVALID_JSON;
        }
        chunkStart = index;
        continue;
      }
      index++;
    }
    return INVALID_JSON;
  };
  const readValue = (depth: number): unknown => {
    if (++nodes > MAX_JSON_NODES) return INVALID_JSON;
    skipSpace();
    if (index >= len) return INVALID_JSON;
    const c = charCode(text, index);
    if (c === 0x7b) {
      if (depth >= maxDepth) return INVALID_JSON;
      index++;
      skipSpace();
      const out: Record<string, unknown> = {};
      if (index < len && charCode(text, index) === 0x7d) { index++; return out; }
      const seen = objectCreate(null) as Record<string, true>;
      for (;;) {
        skipSpace();
        if (index >= len || charCode(text, index) !== 0x22) return INVALID_JSON;
        const key = readString();
        if (key === INVALID_JSON || key === '__proto__' || seen[key] === true) return INVALID_JSON;
        seen[key] = true;
        skipSpace();
        if (index >= len || charCode(text, index) !== 0x3a) return INVALID_JSON;
        index++;
        const val = readValue(depth + 1);
        if (val === INVALID_JSON) return INVALID_JSON;
        defineOwnData(out, key, val);
        skipSpace();
        if (index < len && charCode(text, index) === 0x2c) { index++; continue; }
        if (index < len && charCode(text, index) === 0x7d) { index++; return out; }
        return INVALID_JSON;
      }
    }
    if (c === 0x5b) {
      if (depth >= maxDepth) return INVALID_JSON;
      index++;
      skipSpace();
      const out: unknown[] = new NativeArray();
      if (index < len && charCode(text, index) === 0x5d) { index++; return out; }
      let outLen = 0;
      for (;;) {
        const val = readValue(depth + 1);
        if (val === INVALID_JSON) return INVALID_JSON;
        setIndex(out, outLen++, val);
        skipSpace();
        if (index < len && charCode(text, index) === 0x2c) { index++; continue; }
        if (index < len && charCode(text, index) === 0x5d) { index++; return out; }
        return INVALID_JSON;
      }
    }
    if (c === 0x22) return readString();
    if (c === 0x74) {
      if (index + 4 <= len && sliceText(text, index, index + 4) === 'true') { index += 4; return true; }
      return INVALID_JSON;
    }
    if (c === 0x66) {
      if (index + 5 <= len && sliceText(text, index, index + 5) === 'false') { index += 5; return false; }
      return INVALID_JSON;
    }
    if (c === 0x6e) {
      if (index + 4 <= len && sliceText(text, index, index + 4) === 'null') { index += 4; return null; }
      return INVALID_JSON;
    }
    if (c === 0x2d || (c >= 0x30 && c <= 0x39)) {
      const start = index;
      if (c === 0x2d) index++;
      if (index >= len) return INVALID_JSON;
      const first = charCode(text, index);
      if (first === 0x30) {
        index++;
      } else if (first >= 0x31 && first <= 0x39) {
        index++;
        while (index < len) {
          const d = charCode(text, index);
          if (d >= 0x30 && d <= 0x39) index++;
          else break;
        }
      } else {
        return INVALID_JSON;
      }
      if (index < len && charCode(text, index) === 0x2e) {
        index++;
        const fracStart = index;
        while (index < len) {
          const d = charCode(text, index);
          if (d >= 0x30 && d <= 0x39) index++;
          else break;
        }
        if (index === fracStart) return INVALID_JSON;
      }
      if (index < len) {
        const exp = charCode(text, index);
        if (exp === 0x65 || exp === 0x45) {
          index++;
          if (index < len) {
            const sign = charCode(text, index);
            if (sign === 0x2b || sign === 0x2d) index++;
          }
          const expStart = index;
          while (index < len) {
            const d = charCode(text, index);
            if (d >= 0x30 && d <= 0x39) index++;
            else break;
          }
          if (index === expStart) return INVALID_JSON;
        }
      }
      const parsed = NativeNumber(sliceText(text, start, index));
      if (!numberIsFinite(parsed)) return INVALID_JSON;
      return parsed;
    }
    return INVALID_JSON;
  };
  const result = readValue(0);
  if (result === INVALID_JSON) return INVALID_JSON;
  skipSpace();
  if (index !== len) return INVALID_JSON;
  return result;
}

/** Own enumerable data properties exactly equal to `keys`, plain prototype, no accessors. */
function exact(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  try {
    if (!isPlainObject(value)) return null;
    const own = reflectOwnKeys(value);
    if (own.length !== keys.length) return null;
    const copy = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const descriptor = objectGetOwnPropertyDescriptor(value, key);
      if (!descriptor || descriptor.enumerable !== true || !objectHasOwn(descriptor, 'value')) return null;
      copy[key] = descriptor.value;
    }
    return copy;
  } catch { return null; }
}
/** Canonical lowercase 0x hex of 1..MAX_PEER_SIGNATURE_BYTES bytes. */
export function isPeerSignatureHex(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 4 && value.length <= 2 + 2 * MAX_PEER_SIGNATURE_BYTES &&
    (value.length & 1) === 0 && charCode(value, 0) === 0x30 && charCode(value, 1) === 0x78 &&
    isLowerHexRange(value, 2, value.length - 2);
}
/** Strict snapshot of a binding: exact keys, canonical lowercase hex, distinct keys, positive uint64 deadline. */
export function parsePeerAcceptanceBinding(input: unknown): Readonly<PeerAcceptanceBinding> | null {
  const raw = exact(input, BINDING_KEYS);
  if (raw === null || raw.v !== PEER_ACCEPTANCE_BINDING_VERSION || !isHex64(raw.termsHash) || (raw.role !== 'seller' && raw.role !== 'buyer') ||
      !isEvmAddress(raw.account) || !isHex64(raw.ownMessagingKey) || !isHex64(raw.counterpartyMessagingKey) ||
      raw.ownMessagingKey === raw.counterpartyMessagingKey || !uint64(raw.notAfterSeconds)) return null;
  const out: Record<string, unknown> = {};
  defineOwnData(out, 'v', 1);
  defineOwnData(out, 'termsHash', raw.termsHash);
  defineOwnData(out, 'role', raw.role);
  defineOwnData(out, 'account', raw.account);
  defineOwnData(out, 'ownMessagingKey', raw.ownMessagingKey);
  defineOwnData(out, 'counterpartyMessagingKey', raw.counterpartyMessagingKey);
  defineOwnData(out, 'notAfterSeconds', raw.notAfterSeconds);
  return objectFreeze(out) as unknown as Readonly<PeerAcceptanceBinding>;
}
/** Strict, deep-frozen copy of a wire acceptance (no scheme or authority fields). */
export function parsePeerAcceptanceWire(input: unknown): Readonly<PeerAcceptanceWire> | null {
  const raw = exact(input, WIRE_KEYS);
  if (raw === null || !isPeerSignatureHex(raw.termsSignature) || !isPeerSignatureHex(raw.bindingSignature)) return null;
  const binding = parsePeerAcceptanceBinding(raw.binding);
  if (binding === null) return null;
  const out: Record<string, unknown> = {};
  defineOwnData(out, 'binding', binding);
  defineOwnData(out, 'termsSignature', raw.termsSignature);
  defineOwnData(out, 'bindingSignature', raw.bindingSignature);
  return objectFreeze(out) as unknown as Readonly<PeerAcceptanceWire>;
}

/**
 * Strict parse of version 2 rumor content. Returns null for any deviation. A version 1 envelope, a body without its
 * acceptance, or an acceptance without its binding or either signature is null: there is no downgrade to terms-only
 * or `{revision}`-only acceptance. The binding must name the sender as signer, the recipient as counterparty, the
 * envelope termsHash and the role implied by the type (offer: seller, the advert author; accept: buyer).
 * Parsing is not authentication, terms review, signature verification or replay admission.
 */
export function parseEnvelopeV2(text: unknown): Readonly<ExchangeEnvelopeV2> | null {
  const parsed = parseStrictJson(text, MAX_ENVELOPE_BYTES, 4);
  if (parsed === INVALID_JSON) return null;
  const raw = exact(parsed, ENVELOPE_KEYS);
  if (raw === null || raw.v !== 2 || (raw.type !== 'terms-offer' && raw.type !== 'terms-accept')) return null;
  const type = raw.type, address = parseAdAddress(raw.ad);
  if (address === null || raw.orderId !== address.orderId || !isHex64(raw.sender) || !isHex64(raw.recipient) || raw.sender === raw.recipient ||
      !isHex64(raw.nonce) || !isHex64(raw.termsHash) || !isCanonicalPositiveDigits(raw.expiresAtSeconds, 12)) return null;
  const sender = raw.sender, recipient = raw.recipient, termsHash = raw.termsHash;
  if (address.author !== (type === 'terms-offer' ? sender : recipient)) return null;
  const body = exact(raw.body, type === 'terms-offer' ? OFFER_BODY_KEYS : ACCEPT_BODY_KEYS);
  if (body === null) return null;
  const acceptance = parsePeerAcceptanceWire(body.acceptance);
  if (acceptance === null) return null;
  const binding = acceptance.binding;
  if (binding.role !== (type === 'terms-offer' ? 'seller' : 'buyer') || binding.termsHash !== termsHash ||
      binding.ownMessagingKey !== sender || binding.counterpartyMessagingKey !== recipient) return null;
  const stableBodyObj: Record<string, unknown> = {};
  if (type === 'terms-offer') {
    const terms = body.terms;
    if (typeof terms !== 'string' || terms.length === 0 || terms.length > MAX_OFFER_TERMS_BYTES || utf8ByteLength(terms) > MAX_OFFER_TERMS_BYTES) return null;
    defineOwnData(stableBodyObj, 'terms', terms);
    defineOwnData(stableBodyObj, 'acceptance', acceptance);
  } else {
    if (!uint64(body.revision)) return null;
    defineOwnData(stableBodyObj, 'revision', body.revision);
    defineOwnData(stableBodyObj, 'acceptance', acceptance);
  }
  const out: Record<string, unknown> = {};
  defineOwnData(out, 'v', 2);
  defineOwnData(out, 'type', type);
  defineOwnData(out, 'ad', raw.ad as string);
  defineOwnData(out, 'orderId', raw.orderId as string);
  defineOwnData(out, 'sender', sender);
  defineOwnData(out, 'recipient', recipient);
  defineOwnData(out, 'nonce', raw.nonce);
  defineOwnData(out, 'expiresAtSeconds', raw.expiresAtSeconds);
  defineOwnData(out, 'termsHash', termsHash);
  defineOwnData(out, 'body', objectFreeze(stableBodyObj));
  return objectFreeze(out) as unknown as Readonly<ExchangeEnvelopeV2>;
}
/** Canonical field order, matching the v1 envelope order. */
export function encodeEnvelopeV2(envelope: ExchangeEnvelopeV2): string {
  const raw = exact(envelope, ENVELOPE_KEYS);
  if (raw === null || raw.v !== 2 || (raw.type !== 'terms-offer' && raw.type !== 'terms-accept')) {
    throw new NativeTypeError('INVALID_ENVELOPE');
  }
  const type = raw.type;
  const address = parseAdAddress(raw.ad);
  if (address === null || raw.orderId !== address.orderId || !isHex64(raw.sender) || !isHex64(raw.recipient) ||
      raw.sender === raw.recipient || !isHex64(raw.nonce) || !isHex64(raw.termsHash) ||
      !isCanonicalPositiveDigits(raw.expiresAtSeconds, 12)) {
    throw new NativeTypeError('INVALID_ENVELOPE');
  }
  const sender = raw.sender;
  const recipient = raw.recipient;
  const termsHash = raw.termsHash;
  if (address.author !== (type === 'terms-offer' ? sender : recipient)) {
    throw new NativeTypeError('INVALID_ENVELOPE');
  }
  const body = exact(raw.body, type === 'terms-offer' ? OFFER_BODY_KEYS : ACCEPT_BODY_KEYS);
  if (body === null) throw new NativeTypeError('INVALID_ENVELOPE');
  const acceptance = parsePeerAcceptanceWire(body.acceptance);
  if (acceptance === null) throw new NativeTypeError('INVALID_ENVELOPE');
  const b = acceptance.binding;
  if (b.role !== (type === 'terms-offer' ? 'seller' : 'buyer') || b.termsHash !== termsHash ||
      b.ownMessagingKey !== sender || b.counterpartyMessagingKey !== recipient) {
    throw new NativeTypeError('INVALID_ENVELOPE');
  }
  let firstKey: 'terms' | 'revision';
  let firstVal: string;
  if (type === 'terms-offer') {
    if (typeof body.terms !== 'string' || body.terms.length === 0) throw new NativeTypeError('INVALID_ENVELOPE');
    firstKey = 'terms';
    firstVal = body.terms;
  } else {
    if (!uint64(body.revision)) throw new NativeTypeError('INVALID_ENVELOPE');
    firstKey = 'revision';
    firstVal = body.revision;
  }
  const bindingJson =
    `{"v":1,"termsHash":${jsonQuote(b.termsHash)},"role":${jsonQuote(b.role)},"account":${jsonQuote(b.account)},` +
    `"ownMessagingKey":${jsonQuote(b.ownMessagingKey)},"counterpartyMessagingKey":${jsonQuote(b.counterpartyMessagingKey)},` +
    `"notAfterSeconds":${jsonQuote(b.notAfterSeconds)}}`;
  const acceptanceJson =
    `{"binding":${bindingJson},"termsSignature":${jsonQuote(acceptance.termsSignature)},"bindingSignature":${jsonQuote(acceptance.bindingSignature)}}`;
  const bodyJson = `{"${firstKey}":${jsonQuote(firstVal)},"acceptance":${acceptanceJson}}`;
  return `{"v":2,"type":${jsonQuote(type)},"ad":${jsonQuote(raw.ad as string)},"orderId":${jsonQuote(raw.orderId as string)},` +
    `"sender":${jsonQuote(sender)},"recipient":${jsonQuote(recipient)},"nonce":${jsonQuote(raw.nonce)},` +
    `"expiresAtSeconds":${jsonQuote(raw.expiresAtSeconds)},"termsHash":${jsonQuote(termsHash)},"body":${bodyJson}}`;
}

/** Per-role acceptance view. Never contains signature bytes. */
export interface PeerAcceptanceRoleView {
  readonly role: Role; readonly account: string; readonly scheme: 'eoa' | 'erc1271';
  readonly termsHash: string; readonly notAfterSeconds: string; readonly effectiveNotAfterSeconds: string;
  readonly anchorHeight: string; readonly anchorHash: string; readonly finality: 'unfinalized';
  /** Trusted local seconds of the verification behind this view. */
  readonly checkedAtSeconds: number;
  /** Null when the terms are being or were withdrawn locally (a cancel/reject tombstone), even if the statement verified. */
  readonly label: string | null;
}
export type PeerAcceptanceState = 'none' | 'seller-verified' | 'both-verified' | 'withdrawn' | 'expired' | 'invalid';
export interface PeerAcceptanceStatus {
  readonly termsHash: string | null;
  readonly state: PeerAcceptanceState;
  readonly seller: PeerAcceptanceRoleView | null; readonly buyer: PeerAcceptanceRoleView | null;
  /** First refusal behind `invalid`/`expired`, for diagnostics; never a signature or provider message. */
  readonly refusal: PeerAcceptanceCode | null;
  /** Display text, or null when nothing may be shown as accepted. Version 1 `{revision}` never produces a label. */
  readonly label: string | null;
  /** Replay and cancellation memory is this profile's local history. A restored or other profile cannot see tombstones
   * recorded elsewhere or after its backup, so no status claims global freshness. */
  readonly freshness: 'local-history';
  readonly economicPreparationAllowed: false;
}
/** Display label for one verified statement. Contract-wallet answers are point-in-time reads of an unfinalized block. */
export function peerRoleLabel(evidence: Pick<PeerVerifiedEvidence, 'scheme' | 'anchor' | 'binding'>): string {
  let scheme: unknown;
  let height: unknown;
  let role: unknown;
  let account: unknown;
  try {
    if (!isPlainObject(evidence)) throw new NativeTypeError('INVALID_EVIDENCE');
    const schemeRes = readOwnData(evidence, 'scheme');
    const anchorRes = readOwnData(evidence, 'anchor');
    const bindingRes = readOwnData(evidence, 'binding');
    if (!schemeRes.ok || !anchorRes.ok || !bindingRes.ok || !isPlainObject(anchorRes.value) || !isPlainObject(bindingRes.value)) {
      throw new NativeTypeError('INVALID_EVIDENCE');
    }
    const heightRes = readOwnData(anchorRes.value, 'height');
    const roleRes = readOwnData(bindingRes.value, 'role');
    const accountRes = readOwnData(bindingRes.value, 'account');
    if (!heightRes.ok || !roleRes.ok || !accountRes.ok) throw new NativeTypeError('INVALID_EVIDENCE');
    scheme = schemeRes.value;
    height = heightRes.value;
    role = roleRes.value;
    account = accountRes.value;
  } catch {
    throw new NativeTypeError('INVALID_EVIDENCE');
  }
  if ((role !== 'seller' && role !== 'buyer') || (scheme !== 'eoa' && scheme !== 'erc1271') ||
      !uint64NonNegative(height) || !isEvmAddress(account)) {
    throw new NativeTypeError('INVALID_EVIDENCE');
  }
  return scheme === 'erc1271'
    ? `${role}: accepted by contract wallet at block ${height} (unfinalized)`
    : `${role}: signed by wallet ${account}`;
}
export const BOTH_VERIFIED_LABEL = 'signatures verified for both wallets';
