/**
 * Solana peer acceptance (D1 Option B in Solana-native form). Verify only: no wallet, transport or key, and no
 * economic authority. Each party's wallet signs two Solana off-chain v1 messages (offchain.ts): the terms consent
 * (identical bytes for both parties; signers seller and buyer) and its own peer acceptance (signer: that wallet),
 * which binds role, wallet, both messaging keys, the registry ids, genesis, program, termsHash and expiry.
 * A terms signature without the acceptance is never a peer acceptance. Formats: docs/acceptance.md.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type { CoreError, CoreErrorCode, CoreResult, RecoveryAction } from '../../schemas/index.ts';
import { isBoundSolanaTrade, type BoundSolanaTrade } from './bind.ts';
import { SolanaFailure } from './codec.ts';
import {
  decodeOffchainMessageV1, encodeOffchainMessageV1, MAX_OFFCHAIN_MESSAGE_BYTES, OFFCHAIN_VERSION,
  verifyEd25519StrictAll,
} from './offchain.ts';

export const SOLANA_TERMS_CONSENT_DOMAIN = 'p2p-offramp/solana/terms-consent/v1';
export const SOLANA_PEER_ACCEPTANCE_DOMAIN = 'p2p-offramp/solana/peer-acceptance/v1';
export const TERMS_CONSENT_SENTENCE = 'Off-chain consent to the escrow terms below. Signing it moves no funds.';
export const PEER_ACCEPTANCE_SENTENCE = 'Off-chain acceptance binding this wallet to two chat keys. It moves no funds.';

export type SolanaRole = 'seller' | 'buyer';
export interface SolanaTermsConsentV1 {
  readonly v: 1; readonly networkId: string; readonly deploymentId: string; readonly genesisHash: string;
  readonly programId: string; readonly seller: string; readonly buyer: string; readonly termsHash: string;
}
export interface SolanaPeerAcceptanceV1 {
  readonly v: 1; readonly role: SolanaRole; readonly wallet: string; readonly ownMessagingKey: string;
  readonly counterpartyMessagingKey: string; readonly networkId: string; readonly deploymentId: string;
  readonly genesisHash: string; readonly programId: string; readonly termsHash: string;
  readonly notAfterSeconds: string;
}
/** What a wallet is asked to sign: `text` for `solana:signOffchainMessage`, `message` for `solana:signMessage`. */
export interface SolanaSigningRequest<T> {
  readonly statement: T; readonly text: string; readonly requiredSigners: readonly string[];
  readonly message: Uint8Array;
}
/** Every field comes from the locally authenticated session. `own` always means the signer of the proof. */
export interface SolanaPeerContext {
  readonly role: SolanaRole; readonly ownMessagingKey: string; readonly counterpartyMessagingKey: string;
  readonly nowSeconds: string; readonly envelopeExpiresAtSeconds: string;
}
/** The untrusted part: one statement and two 64-byte Ed25519 signatures by the statement's wallet. */
export interface SolanaPeerProof {
  readonly statement: SolanaPeerAcceptanceV1; readonly termsSignature: Uint8Array;
  readonly acceptanceSignature: Uint8Array;
}
export interface SolanaPeerVerification {
  readonly candidateOnly: true; readonly economicPreparationAllowed: false;
  readonly statement: SolanaPeerAcceptanceV1; readonly termsMessageSha256: string;
  readonly acceptanceMessageSha256: string; readonly effectiveNotAfterSeconds: string;
}
export interface SolanaAcceptanceDraft {
  readonly role: SolanaRole; readonly ownMessagingKey: string; readonly counterpartyMessagingKey: string;
  readonly notAfterSeconds: string;
}

const NativeArray = Array;
const NativeBigInt = BigInt;
const NativeNumber = Number;
const NativeUint8Array = Uint8Array;
const NativeWeakMap = WeakMap;
const arrayIsArray = Array.isArray;
const arrayProto = Array.prototype;
const numberIsSafeInteger = Number.isSafeInteger;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectProto = Object.prototype;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringFromCharCode = String.fromCharCode;
const stringSlice = String.prototype.slice;
const stringValueOf = String.prototype.valueOf;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const solanaFailureProto = SolanaFailure.prototype;
const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype);
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get!;
const typedArraySet = objectGetOwnPropertyDescriptor(typedArrayProto, 'set')!.value as (
  src: ArrayLike<number>, offset?: number,
) => void;

const hashSha256 = sha256;
const SecpPoint = secp256k1.Point;
const secpFromBytes = SecpPoint.fromBytes.bind(SecpPoint);
const secpAssertValidity = (objectGetPrototypeOf(SecpPoint.BASE) as Record<string, () => void>).assertValidity!;
const cryptoGlobal = globalThis.crypto;
const getRandomValuesFn = cryptoGlobal && typeof cryptoGlobal.getRandomValues === 'function'
  ? cryptoGlobal.getRandomValues.bind(cryptoGlobal)
  : null;

const SIGNING_DOMAIN = new NativeUint8Array([
  0xff, 0x73, 0x6f, 0x6c, 0x61, 0x6e, 0x61, 0x20, 0x6f, 0x66, 0x66, 0x63, 0x68, 0x61, 0x69, 0x6e,
]);
const DOMAIN_BYTES = 16;
const U64_MAX = (1n << 64n) - 1n;
const HEX = '0123456789abcdef';
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < BASE58.length; i++) table[BASE58.charCodeAt(i)] = i;
  return table;
})();
const MIN_OFFCHAIN_BYTES = DOMAIN_BYTES + 2 + 32 + 1;
const OWNED_FAILURES = new NativeWeakMap<object, CoreErrorCode>();
let diagnosticSequence = 0n;

const TERMS_FIELDS = objectFreeze([
  'v', 'networkId', 'deploymentId', 'genesisHash', 'programId', 'seller', 'buyer', 'termsHash',
]);
const ACCEPTANCE_FIELDS = objectFreeze([
  'v', 'role', 'wallet', 'ownMessagingKey', 'counterpartyMessagingKey', 'networkId',
  'deploymentId', 'genesisHash', 'programId', 'termsHash', 'notAfterSeconds',
]);
const CONTEXT_FIELDS = objectFreeze([
  'role', 'ownMessagingKey', 'counterpartyMessagingKey', 'nowSeconds', 'envelopeExpiresAtSeconds',
]);
const PROOF_FIELDS = objectFreeze(['statement', 'termsSignature', 'acceptanceSignature']);
const DRAFT_FIELDS = objectFreeze(['role', 'ownMessagingKey', 'counterpartyMessagingKey', 'notAfterSeconds']);
type Layout<T> = readonly (readonly [string, keyof T])[];
/** Line labels in signed order; the statement field each line carries. */
const TERMS_LINES: Layout<SolanaTermsConsentV1> = objectFreeze([
  objectFreeze(['network', 'networkId'] as const),
  objectFreeze(['deployment', 'deploymentId'] as const),
  objectFreeze(['genesis', 'genesisHash'] as const),
  objectFreeze(['program', 'programId'] as const),
  objectFreeze(['seller', 'seller'] as const),
  objectFreeze(['buyer', 'buyer'] as const),
  objectFreeze(['terms-sha256', 'termsHash'] as const),
]);
const ACCEPTANCE_LINES: Layout<SolanaPeerAcceptanceV1> = objectFreeze([
  objectFreeze(['role', 'role'] as const),
  objectFreeze(['wallet', 'wallet'] as const),
  objectFreeze(['own-messaging-key', 'ownMessagingKey'] as const),
  objectFreeze(['counterparty-messaging-key', 'counterpartyMessagingKey'] as const),
  objectFreeze(['network', 'networkId'] as const),
  objectFreeze(['deployment', 'deploymentId'] as const),
  objectFreeze(['genesis', 'genesisHash'] as const),
  objectFreeze(['program', 'programId'] as const),
  objectFreeze(['terms-sha256', 'termsHash'] as const),
  objectFreeze(['not-after', 'notAfterSeconds'] as const),
]);

function byteLen(bytes: Uint8Array): number {
  return reflectApply(typedArrayByteLengthGet, bytes, []) as number;
}

function def(target: object, key: PropertyKey, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = false;
  desc.configurable = false;
  objectDefineProperty(target, key, desc);
}

function ownProp(target: object, key: string): unknown {
  if (!objectHasOwn(target, key)) return undefined;
  const desc = objectGetOwnPropertyDescriptor(target, key);
  return desc !== undefined && objectHasOwn(desc, 'value') ? desc.value : undefined;
}

function isOwnEnumData(desc: PropertyDescriptor | undefined): desc is PropertyDescriptor & { value: unknown } {
  return desc !== undefined && objectHasOwn(desc, 'enumerable') && desc.enumerable === true &&
    objectHasOwn(desc, 'value');
}

function isTypedArray(value: object): boolean {
  try { return reflectApply(typedArrayTagGet, value, []) !== undefined; } catch { return false; }
}

function isBoxedString(value: object): boolean {
  try { reflectApply(stringValueOf, value, []); return true; } catch { return false; }
}

function failLocal(code: CoreErrorCode = 'INTEGRITY_FAILURE'): never {
  const err = objectCreate(solanaFailureProto) as Record<string, unknown>;
  def(err, 'name', 'SolanaFailure');
  def(err, 'message', 'Solana read failed.');
  def(err, 'code', code);
  reflectApply(weakMapSet, OWNED_FAILURES, [err, code]);
  throw err;
}

/** Unforgeable module-private WeakMap lookup only: never trusts external prototype/descriptor shapes. */
function ownFailureCode(error: unknown, fallback: CoreErrorCode): CoreErrorCode {
  if (typeof error !== 'object' || error === null) return fallback;
  const owned = reflectApply(weakMapGet, OWNED_FAILURES, [error]) as CoreErrorCode | undefined;
  return owned !== undefined ? owned : fallback;
}

function copyBytesBounded(input: unknown, minimum: number, maximum: number): Uint8Array {
  if (typeof input !== 'object' || input === null) return failLocal('INVALID_INPUT');
  let length: number;
  try {
    if (reflectApply(typedArrayTagGet, input, []) !== 'Uint8Array') return failLocal('INVALID_INPUT');
    length = reflectApply(typedArrayByteLengthGet, input, []) as number;
  } catch { return failLocal('INVALID_INPUT'); }
  if (length > maximum) return failLocal('LIMIT_EXCEEDED');
  if (length < minimum) return failLocal('INVALID_INPUT');
  const out = new NativeUint8Array(length);
  try {
    reflectApply(typedArraySet, out, [input]);
  } catch { return failLocal('INVALID_INPUT'); }
  return out;
}

function createOperationIdLocal(): string {
  const bytes = new NativeUint8Array(16);
  try {
    if (!getRandomValuesFn) throw new Error();
    getRandomValuesFn(bytes);
    let out = '';
    for (let i = 0; i < 16; i++) {
      const b = bytes[i]!;
      out += HEX[(b >> 4) & 0x0f]! + HEX[b & 0x0f]!;
    }
    return out;
  } catch {
    diagnosticSequence = (diagnosticSequence + 1n) & U64_MAX;
    let tail = '';
    for (let shift = 60n; shift >= 0n; shift -= 4n) {
      tail += HEX[NativeNumber((diagnosticSequence >> shift) & 0x0fn)]!;
    }
    return '0000000000000000' + tail;
  } finally {
    for (let i = 0; i < 16; i++) bytes[i] = 0;
  }
}

function errorMeta(code: CoreErrorCode): { readonly action: RecoveryAction; readonly key: string } {
  const m = (action: RecoveryAction, key: string) => {
    const out = objectCreate(null) as Record<string, unknown>;
    out.action = action;
    out.key = key;
    return out as unknown as { readonly action: RecoveryAction; readonly key: string };
  };
  switch (code) {
    case 'INVALID_INPUT': return m('edit-input', 'core.error.invalid_input');
    case 'UNSUPPORTED_VERSION': return m('export', 'core.error.unsupported_version');
    case 'UNSUPPORTED_PROVIDER': return m('change-provider', 'core.error.unsupported_provider');
    case 'WRONG_CHAIN': return m('reconnect', 'core.error.wrong_chain');
    case 'UNAUTHORIZED': return m('reconnect', 'core.error.unauthorized');
    case 'USER_REJECTED': return m('none', 'core.error.user_rejected');
    case 'LOCKED': return m('unlock', 'core.error.locked');
    case 'CONFLICT': return m('reload', 'core.error.conflict');
    case 'UNAVAILABLE': return m('change-provider', 'core.error.unavailable');
    case 'TIMEOUT': return m('change-provider', 'core.error.timeout');
    case 'CANCELLED': return m('none', 'core.error.cancelled');
    case 'LIMIT_EXCEEDED': return m('none', 'core.error.limit_exceeded');
    case 'INTEGRITY_FAILURE': return m('change-provider', 'core.error.integrity_failure');
    case 'BROADCAST_UNKNOWN': return m('reconcile', 'core.error.broadcast_unknown');
    case 'EXPIRED': return m('edit-input', 'core.error.expired');
    default: return m('edit-input', 'core.error.invalid_input');
  }
}

function createReadOnlyError(code: CoreErrorCode): CoreError {
  const info = errorMeta(code);
  const err = objectCreate(objectProto) as Record<string, unknown>;
  def(err, 'code', code);
  def(err, 'retryable', code === 'TIMEOUT' || code === 'UNAVAILABLE');
  def(err, 'action', info.action);
  def(err, 'correlationId', createOperationIdLocal());
  def(err, 'messageKey', info.key);
  return objectFreeze(err) as unknown as CoreError;
}

function encodeBase58Local(bytes: Uint8Array): string {
  const len = byteLen(bytes);
  let value = 0n;
  for (let i = 0; i < len; i++) value = (value << 8n) | NativeBigInt(bytes[i]!);
  let out = '';
  while (value > 0n) {
    out = BASE58[NativeNumber(value % 58n)]! + out;
    value /= 58n;
  }
  let prefix = '';
  for (let i = 0; i < len && bytes[i] === 0; i++) prefix += '1';
  return prefix + out;
}

function decodeKey32(input: unknown, code: CoreErrorCode = 'INVALID_INPUT'): Uint8Array {
  if (typeof input !== 'string' || input.length < 32 || input.length > 44) return failLocal(code);
  let value = 0n;
  let leading = 0;
  let inPrefix = true;
  for (let i = 0; i < input.length; i++) {
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (ch >= 128) return failLocal(code);
    const digit = BASE58_MAP[ch]!;
    if (digit < 0) return failLocal(code);
    if (inPrefix && digit === 0) leading++;
    else inPrefix = false;
    value = value * 58n + NativeBigInt(digit);
  }
  const body = new NativeUint8Array(32);
  let bodyLen = 0;
  for (let rest = value; rest > 0n; rest >>= 8n) {
    if (bodyLen >= 32) return failLocal(code);
    body[bodyLen++] = NativeNumber(rest & 0xffn);
  }
  if (leading + bodyLen !== 32) return failLocal(code);
  const out = new NativeUint8Array(32);
  for (let i = 0; i < bodyLen; i++) out[leading + i] = body[bodyLen - 1 - i]!;
  if (encodeBase58Local(out) !== input) return failLocal(code);
  return out;
}

function hexLocal(bytes: Uint8Array): string {
  const len = byteLen(bytes);
  let out = '';
  for (let i = 0; i < len; i++) {
    const b = bytes[i]!;
    out += HEX[(b >> 4) & 0x0f]! + HEX[b & 0x0f]!;
  }
  return out;
}

function fromHex32Local(input: unknown, code: CoreErrorCode = 'INVALID_INPUT'): Uint8Array {
  if (typeof input !== 'string' || input.length !== 64) return failLocal(code);
  const out = new NativeUint8Array(32);
  for (let i = 0; i < 32; i++) {
    const hi = hexNibble(reflectApply(stringCharCodeAt, input, [i * 2]) as number);
    const lo = hexNibble(reflectApply(stringCharCodeAt, input, [i * 2 + 1]) as number);
    if (hi < 0 || lo < 0) return failLocal(code);
    out[i] = (hi << 4) | lo;
  }
  return out;
}

function hexNibble(ch: number): number {
  if (ch >= 48 && ch <= 57) return ch - 48;
  if (ch >= 97 && ch <= 102) return ch - 87;
  return -1;
}

function decimalU64Local(input: unknown, code: CoreErrorCode = 'INVALID_INPUT'): bigint {
  if (typeof input !== 'string' || input.length < 1 || input.length > 20) return failLocal(code);
  const first = reflectApply(stringCharCodeAt, input, [0]) as number;
  if (first < 48 || first > 57) return failLocal(code);
  if (input.length > 1 && first === 48) return failLocal(code);
  let value = NativeBigInt(first - 48);
  for (let i = 1; i < input.length; i++) {
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (ch < 48 || ch > 57) return failLocal(code);
    value = value * 10n + NativeBigInt(ch - 48);
  }
  if (value > U64_MAX) return failLocal(code);
  return value;
}

function u64ToDecimal(value: bigint): string {
  if (value === 0n) return '0';
  let rest = value;
  let out = '';
  while (rest > 0n) {
    out = stringFromCharCode(48 + NativeNumber(rest % 10n)) + out;
    rest /= 10n;
  }
  return out;
}

function equalBytesLocal(a: Uint8Array, b: Uint8Array): boolean {
  const len = byteLen(a);
  if (len !== byteLen(b)) return false;
  for (let i = 0; i < len; i++) if (a[i] !== b[i]) return false;
  return true;
}

function asciiEncode(text: string): Uint8Array {
  const out = new NativeUint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const ch = reflectApply(stringCharCodeAt, text, [i]) as number;
    if (ch !== 0x0a && (ch < 0x20 || ch > 0x7e)) return failLocal('INVALID_INPUT');
    out[i] = ch;
  }
  return out;
}

/** Exact own enumerable data fields; accessors are never invoked. */
export function exactData(input: unknown, fields: readonly string[]): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || arrayIsArray(input)) return failLocal('INVALID_INPUT');
    if (isTypedArray(input) || isBoxedString(input)) return failLocal('INVALID_INPUT');
    const prototype: unknown = objectGetPrototypeOf(input);
    if (prototype !== objectProto && prototype !== null) return failLocal('INVALID_INPUT');
    if (!arrayIsArray(fields) || objectGetPrototypeOf(fields) !== arrayProto) return failLocal('INVALID_INPUT');
    const lenDesc = objectGetOwnPropertyDescriptor(fields, 'length');
    if (
      !lenDesc || !objectHasOwn(lenDesc, 'value') || typeof lenDesc.value !== 'number' ||
      !numberIsSafeInteger(lenDesc.value) || lenDesc.value < 0 || lenDesc.value > 64
    ) {
      return failLocal('INVALID_INPUT');
    }
    const fieldCount = lenDesc.value;
    const expected = objectCreate(null) as Record<string, true>;
    const fieldNames = new NativeArray<string>(fieldCount);
    for (let i = 0; i < fieldCount; i++) {
      const fDesc = objectGetOwnPropertyDescriptor(fields, i);
      if (!isOwnEnumData(fDesc) || typeof fDesc.value !== 'string') return failLocal('INVALID_INPUT');
      expected[fDesc.value] = true;
      def(fieldNames, i, fDesc.value);
    }
    if (expected['0'] !== true && objectHasOwn(input, '0')) return failLocal('INVALID_INPUT');
    if (expected['length'] !== true && objectHasOwn(input, 'length')) return failLocal('INVALID_INPUT');
    const keys = reflectOwnKeys(input);
    if (keys.length !== fieldCount) return failLocal('INVALID_INPUT');
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      if (typeof key !== 'string' || expected[key] !== true) return failLocal('INVALID_INPUT');
    }
    const copy = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < fieldCount; i++) {
      const field = fieldNames[i]!;
      const descriptor = objectGetOwnPropertyDescriptor(input, field);
      if (!isOwnEnumData(descriptor)) return failLocal('INVALID_INPUT');
      def(copy, field, descriptor.value);
    }
    return copy;
  } catch { return failLocal('INVALID_INPUT'); }
}

function isAsciiAlnum(ch: number): boolean {
  return (ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122);
}

/** Registry id grammar (schemas/registry.ts): bounded, so a statement stays far below the message limit. */
function registryId(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 64) return failLocal('INVALID_INPUT');
  const first = reflectApply(stringCharCodeAt, value, [0]) as number;
  if (!isAsciiAlnum(first)) return failLocal('INVALID_INPUT');
  let prevDot = false;
  for (let i = 1; i < value.length; i++) {
    const ch = reflectApply(stringCharCodeAt, value, [i]) as number;
    const isDot = ch === 46;
    if (isDot && prevDot) return failLocal('INVALID_INPUT');
    if (!isAsciiAlnum(ch) && !isDot && ch !== 95 && ch !== 45) return failLocal('INVALID_INPUT');
    prevDot = isDot;
  }
  return value;
}

const solanaKey = (value: unknown): string => { decodeKey32(value, 'INVALID_INPUT'); return value as string; };
const digest = (value: unknown): string => { fromHex32Local(value, 'INVALID_INPUT'); return value as string; };
function role(value: unknown): SolanaRole {
  if (value !== 'seller' && value !== 'buyer') return failLocal('INVALID_INPUT');
  return value;
}

/** BIP-340 x-only key: 64 lowercase hex that lifts to a secp256k1 point (NIP-01 pubkey form). */
export function messagingKey(value: unknown): string {
  const x = fromHex32Local(value, 'INVALID_INPUT');
  const compressed = new NativeUint8Array(33);
  compressed[0] = 2;
  for (let i = 0; i < 32; i++) compressed[1 + i] = x[i]!;
  try {
    const pt = secpFromBytes(compressed);
    reflectApply(secpAssertValidity, pt, []);
  } catch { return failLocal('INVALID_INPUT'); }
  finally {
    for (let i = 0; i < 32; i++) x[i] = 0;
    for (let i = 0; i < 33; i++) compressed[i] = 0;
  }
  return value as string;
}

function seconds(value: unknown, allowZero: boolean): bigint {
  const parsed = decimalU64Local(value, 'INVALID_INPUT');
  if (!allowZero && parsed === 0n) return failLocal('INVALID_INPUT');
  return parsed;
}

function termsConsent(input: unknown): SolanaTermsConsentV1 {
  const raw = exactData(input, TERMS_FIELDS);
  if (raw.v !== 1) return failLocal('UNSUPPORTED_VERSION');
  const seller = solanaKey(raw.seller);
  const buyer = solanaKey(raw.buyer);
  if (seller === buyer) return failLocal('INVALID_INPUT');
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'v', 1);
  def(out, 'networkId', registryId(raw.networkId));
  def(out, 'deploymentId', registryId(raw.deploymentId));
  def(out, 'genesisHash', solanaKey(raw.genesisHash));
  def(out, 'programId', solanaKey(raw.programId));
  def(out, 'seller', seller);
  def(out, 'buyer', buyer);
  def(out, 'termsHash', digest(raw.termsHash));
  return objectFreeze(out) as unknown as SolanaTermsConsentV1;
}

/** Validates an untrusted statement object into a frozen copy. */
export function snapshotPeerAcceptance(input: unknown): SolanaPeerAcceptanceV1 {
  const raw = exactData(input, ACCEPTANCE_FIELDS);
  if (raw.v !== 1) return failLocal('UNSUPPORTED_VERSION');
  const own = messagingKey(raw.ownMessagingKey);
  const counterparty = messagingKey(raw.counterpartyMessagingKey);
  if (own === counterparty) return failLocal('INVALID_INPUT');
  seconds(raw.notAfterSeconds, false);
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'v', 1);
  def(out, 'role', role(raw.role));
  def(out, 'wallet', solanaKey(raw.wallet));
  def(out, 'ownMessagingKey', own);
  def(out, 'counterpartyMessagingKey', counterparty);
  def(out, 'networkId', registryId(raw.networkId));
  def(out, 'deploymentId', registryId(raw.deploymentId));
  def(out, 'genesisHash', solanaKey(raw.genesisHash));
  def(out, 'programId', solanaKey(raw.programId));
  def(out, 'termsHash', digest(raw.termsHash));
  def(out, 'notAfterSeconds', raw.notAfterSeconds as string);
  return objectFreeze(out) as unknown as SolanaPeerAcceptanceV1;
}

function bodyText<T extends object>(domain: string, sentence: string, layout: Layout<T>, value: T): string {
  let out = domain + '\n' + sentence;
  for (let i = 0; i < layout.length; i++) {
    const pair = layout[i]!;
    const v = ownProp(value, pair[1] as string);
    if (typeof v !== 'string') return failLocal('INVALID_INPUT');
    out += '\n' + pair[0] + ': ' + v;
  }
  return out;
}

const termsText = (statement: SolanaTermsConsentV1): string =>
  bodyText(SOLANA_TERMS_CONSENT_DOMAIN, TERMS_CONSENT_SENTENCE, TERMS_LINES, statement);
const acceptanceText = (statement: SolanaPeerAcceptanceV1): string =>
  bodyText(SOLANA_PEER_ACCEPTANCE_DOMAIN, PEER_ACCEPTANCE_SENTENCE, ACCEPTANCE_LINES, statement);

function encodeWrapped(signers: readonly Uint8Array[], body: Uint8Array): Uint8Array {
  if (DOMAIN_BYTES + 2 + 32 * signers.length + byteLen(body) > MAX_OFFCHAIN_MESSAGE_BYTES) {
    return failLocal('LIMIT_EXCEEDED');
  }
  try { return encodeOffchainMessageV1(signers, body); } catch { return failLocal('INVALID_INPUT'); }
}

const termsMessage = (statement: SolanaTermsConsentV1): Uint8Array =>
  encodeWrapped([decodeKey32(statement.seller), decodeKey32(statement.buyer)], asciiEncode(termsText(statement)));
const acceptanceMessage = (statement: SolanaPeerAcceptanceV1): Uint8Array =>
  encodeWrapped([decodeKey32(statement.wallet)], asciiEncode(acceptanceText(statement)));

/** Terms consent rebuilt from the locally bound trade (registry ids and native identities), never a message. */
function termsConsentOf(trade: BoundSolanaTrade): SolanaTermsConsentV1 {
  if (!isBoundSolanaTrade(trade)) return failLocal('INVALID_INPUT');
  const binding = ownProp(trade, 'binding');
  const network = ownProp(trade, 'network');
  const deployment = ownProp(trade, 'deployment');
  const terms = ownProp(trade, 'terms');
  const termsHash = ownProp(trade, 'termsHash');
  if (
    typeof binding !== 'object' || binding === null ||
    typeof network !== 'object' || network === null ||
    typeof deployment !== 'object' || deployment === null ||
    typeof terms !== 'object' || terms === null
  ) {
    return failLocal('INVALID_INPUT');
  }
  const raw = objectCreate(null) as Record<string, unknown>;
  def(raw, 'v', 1);
  def(raw, 'networkId', ownProp(binding, 'networkId'));
  def(raw, 'deploymentId', ownProp(binding, 'deploymentId'));
  def(raw, 'genesisHash', ownProp(network, 'genesisHash'));
  def(raw, 'programId', ownProp(deployment, 'address'));
  def(raw, 'seller', ownProp(terms, 'seller'));
  def(raw, 'buyer', ownProp(terms, 'buyer'));
  def(raw, 'termsHash', termsHash);
  return termsConsent(raw);
}

function request<T>(
  statement: T, text: string, signers: readonly string[], message: Uint8Array,
): SolanaSigningRequest<T> {
  const signerList = new NativeArray<string>(signers.length);
  for (let i = 0; i < signers.length; i++) def(signerList, i, signers[i]!);
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'statement', statement);
  def(out, 'text', text);
  def(out, 'requiredSigners', objectFreeze(signerList));
  def(out, 'message', message);
  return objectFreeze(out) as unknown as SolanaSigningRequest<T>;
}

function okResult<T>(value: T): CoreResult<T> {
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'ok', true);
  def(out, 'value', value);
  return out as unknown as CoreResult<T>;
}

function errResult(code: CoreErrorCode): CoreResult<never> {
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'ok', false);
  def(out, 'error', createReadOnlyError(code));
  return out as unknown as CoreResult<never>;
}

function result<T>(work: () => T): CoreResult<T> {
  try { return okResult(work()); } catch (error) {
    return errResult(ownFailureCode(error, 'INVALID_INPUT'));
  }
}

/** Signing request for the terms consent; both parties sign these identical bytes. */
export function solanaTermsConsentRequest(
  trade: BoundSolanaTrade,
): CoreResult<SolanaSigningRequest<SolanaTermsConsentV1>> {
  return result(() => {
    const statement = termsConsentOf(trade);
    return request(statement, termsText(statement), [statement.seller, statement.buyer], termsMessage(statement));
  });
}

/** Signing request for one party's peer acceptance; the wallet is the role's account in the bound terms. */
export function solanaPeerAcceptanceRequest(
  trade: BoundSolanaTrade, draft: SolanaAcceptanceDraft,
): CoreResult<SolanaSigningRequest<SolanaPeerAcceptanceV1>> {
  return result(() => {
    const consent = termsConsentOf(trade);
    const raw = exactData(draft, DRAFT_FIELDS);
    const signer = role(raw.role);
    const input = objectCreate(null) as Record<string, unknown>;
    def(input, 'v', 1);
    def(input, 'role', signer);
    def(input, 'wallet', signer === 'seller' ? consent.seller : consent.buyer);
    def(input, 'ownMessagingKey', raw.ownMessagingKey);
    def(input, 'counterpartyMessagingKey', raw.counterpartyMessagingKey);
    def(input, 'networkId', consent.networkId);
    def(input, 'deploymentId', consent.deploymentId);
    def(input, 'genesisHash', consent.genesisHash);
    def(input, 'programId', consent.programId);
    def(input, 'termsHash', consent.termsHash);
    def(input, 'notAfterSeconds', raw.notAfterSeconds);
    const statement = snapshotPeerAcceptance(input);
    return request(statement, acceptanceText(statement), [statement.wallet], acceptanceMessage(statement));
  });
}

function isForeignVersionLine(line: string, domain: string): boolean {
  const prefixLen = domain.length - 1;
  if (line.length <= prefixLen || line.length > prefixLen + 3) return false;
  for (let i = 0; i < prefixLen; i++) {
    if (reflectApply(stringCharCodeAt, line, [i]) !== reflectApply(stringCharCodeAt, domain, [i])) return false;
  }
  const suffixLen = line.length - prefixLen;
  const first = reflectApply(stringCharCodeAt, line, [prefixLen]) as number;
  if (first < 48 || first > 57) return false;
  if (suffixLen > 1 && first === 48) return false;
  for (let i = 1; i < suffixLen; i++) {
    const ch = reflectApply(stringCharCodeAt, line, [prefixLen + i]) as number;
    if (ch < 48 || ch > 57) return false;
  }
  return true;
}

/** Splits a profile body into exactly `count` LF-separated lines; the first two are fixed text. */
function lines(body: Uint8Array, domain: string, sentence: string, count: number): string[] {
  const expectedTotal = count + 2;
  const parts = new NativeArray<string>(expectedTotal);
  const bodyLen = byteLen(body);
  let partIdx = 0;
  let cur = '';
  for (let i = 0; i < bodyLen; i++) {
    const b = body[i]!;
    if (b === 0x0a) {
      if (partIdx === 0 && cur !== domain) {
        return failLocal(isForeignVersionLine(cur, domain) ? 'UNSUPPORTED_VERSION' : 'INVALID_INPUT');
      }
      if (partIdx >= expectedTotal - 1) return failLocal('INVALID_INPUT');
      def(parts, partIdx++, cur);
      cur = '';
    } else {
      cur += stringFromCharCode(b);
    }
  }
  if (partIdx === 0 && cur !== domain) {
    return failLocal(isForeignVersionLine(cur, domain) ? 'UNSUPPORTED_VERSION' : 'INVALID_INPUT');
  }
  def(parts, partIdx++, cur);
  if (parts[0] !== domain) {
    return failLocal(isForeignVersionLine(parts[0]!, domain) ? 'UNSUPPORTED_VERSION' : 'INVALID_INPUT');
  }
  if (partIdx !== expectedTotal || parts[1] !== sentence) return failLocal('INVALID_INPUT');
  const out = new NativeArray<string>(count);
  for (let i = 0; i < count; i++) def(out, i, parts[i + 2]!);
  return out;
}

function startsWithAscii(text: string, prefix: string): boolean {
  if (text.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (reflectApply(stringCharCodeAt, text, [i]) !== reflectApply(stringCharCodeAt, prefix, [i])) return false;
  }
  return true;
}

function fields<T>(values: readonly string[], layout: Layout<T>): Record<string, unknown> {
  const out = objectCreate(null) as Record<string, unknown>;
  def(out, 'v', 1);
  for (let index = 0; index < layout.length; index++) {
    const pair = layout[index]!;
    const prefix = pair[0] + ': ';
    const line = values[index]!;
    if (!startsWithAscii(line, prefix)) return failLocal('INVALID_INPUT');
    def(out, pair[1] as string, reflectApply(stringSlice, line, [prefix.length]) as string);
  }
  return out;
}

function decodeOffchainWrapped(rawBytes: Uint8Array) {
  try {
    return decodeOffchainMessageV1(rawBytes);
  } catch {
    let domainMatches = true;
    for (let i = 0; i < DOMAIN_BYTES; i++) {
      if (rawBytes[i] !== SIGNING_DOMAIN[i]) { domainMatches = false; break; }
    }
    return failLocal(domainMatches && rawBytes[DOMAIN_BYTES] !== OFFCHAIN_VERSION
      ? 'UNSUPPORTED_VERSION' : 'INVALID_INPUT');
  }
}

/** Strict decode of signed bytes; the re-encoding must reproduce them exactly. */
function decodeTermsConsent(bytes: unknown): SolanaTermsConsentV1 {
  const rawBytes = copyBytesBounded(bytes, MIN_OFFCHAIN_BYTES, MAX_OFFCHAIN_MESSAGE_BYTES);
  const message = decodeOffchainWrapped(rawBytes);
  if (message.signers.length !== 2) return failLocal('INVALID_INPUT');
  const raw = fields(lines(message.body, SOLANA_TERMS_CONSENT_DOMAIN, TERMS_CONSENT_SENTENCE, TERMS_LINES.length),
    TERMS_LINES);
  const statement = termsConsent(raw);
  if (!equalBytesLocal(termsMessage(statement), rawBytes)) return failLocal('INVALID_INPUT');
  return statement;
}

function decodePeerAcceptance(bytes: unknown): SolanaPeerAcceptanceV1 {
  const rawBytes = copyBytesBounded(bytes, MIN_OFFCHAIN_BYTES, MAX_OFFCHAIN_MESSAGE_BYTES);
  const message = decodeOffchainWrapped(rawBytes);
  if (message.signers.length !== 1) return failLocal('INVALID_INPUT');
  const raw = fields(lines(message.body, SOLANA_PEER_ACCEPTANCE_DOMAIN, PEER_ACCEPTANCE_SENTENCE,
    ACCEPTANCE_LINES.length), ACCEPTANCE_LINES);
  const statement = snapshotPeerAcceptance(raw);
  if (statement.wallet !== encodeBase58Local(message.signers[0]!)) return failLocal('INVALID_INPUT');
  if (!equalBytesLocal(acceptanceMessage(statement), rawBytes)) return failLocal('INVALID_INPUT');
  return statement;
}

export const decodeSolanaTermsConsent = (bytes: unknown): CoreResult<SolanaTermsConsentV1> =>
  result(() => decodeTermsConsent(bytes));
export const decodeSolanaPeerAcceptance = (bytes: unknown): CoreResult<SolanaPeerAcceptanceV1> =>
  result(() => decodePeerAcceptance(bytes));

/**
 * Throwing core shared with the replay ledger. Order: malformed INVALID_INPUT; foreign registry ids, genesis or
 * program WRONG_CHAIN; other terms, role, wallet or messaging keys UNAUTHORIZED; `now >= min(notAfter,
 * acceptBefore, envelope expiry)` EXPIRED; then both strict Ed25519 signatures by the role's wallet, else
 * UNAUTHORIZED. No cryptography runs on a statement that does not match the local trade and session.
 */
export function checkSolanaPeerAcceptance(
  trade: BoundSolanaTrade, contextInput: SolanaPeerContext, proofInput: SolanaPeerProof,
): SolanaPeerVerification {
  let termsSignature: Uint8Array | null = null;
  let acceptanceSignature: Uint8Array | null = null;
  try {
    const consent = termsConsentOf(trade);
    const context = exactData(contextInput, CONTEXT_FIELDS);
    const proof = exactData(proofInput, PROOF_FIELDS);
    const expectedRole = role(context.role);
    const own = messagingKey(context.ownMessagingKey);
    const counterparty = messagingKey(context.counterpartyMessagingKey);
    if (own === counterparty) return failLocal('INVALID_INPUT');
    const now = seconds(context.nowSeconds, true);
    const envelopeExpiry = seconds(context.envelopeExpiresAtSeconds, false);
    const statement = snapshotPeerAcceptance(proof.statement);
    try {
      termsSignature = copyBytesBounded(proof.termsSignature, 64, 64);
      acceptanceSignature = copyBytesBounded(proof.acceptanceSignature, 64, 64);
    } catch { return failLocal('INVALID_INPUT'); }
    if (
      statement.networkId !== consent.networkId || statement.deploymentId !== consent.deploymentId ||
      statement.genesisHash !== consent.genesisHash || statement.programId !== consent.programId
    ) {
      return failLocal('WRONG_CHAIN');
    }
    const expectedWallet = expectedRole === 'seller' ? consent.seller : consent.buyer;
    if (
      statement.termsHash !== consent.termsHash || statement.role !== expectedRole ||
      statement.wallet !== expectedWallet || statement.ownMessagingKey !== own ||
      statement.counterpartyMessagingKey !== counterparty
    ) {
      return failLocal('UNAUTHORIZED');
    }
    const tradeTerms = ownProp(trade, 'terms') as object;
    const notAfter = decimalU64Local(statement.notAfterSeconds, 'INVALID_INPUT');
    const acceptBefore = seconds(ownProp(tradeTerms, 'acceptBeforeSeconds'), true);
    let deadline = notAfter < acceptBefore ? notAfter : acceptBefore;
    if (envelopeExpiry < deadline) deadline = envelopeExpiry;
    if (now >= deadline) return failLocal('EXPIRED');
    const wallet = decodeKey32(statement.wallet, 'INVALID_INPUT');
    const terms = termsMessage(consent);
    const acceptance = acceptanceMessage(statement);
    if (!verifyEd25519StrictAll(wallet, [[termsSignature, terms], [acceptanceSignature, acceptance]])) {
      return failLocal('UNAUTHORIZED');
    }
    const out = objectCreate(objectProto) as Record<string, unknown>;
    def(out, 'candidateOnly', true);
    def(out, 'economicPreparationAllowed', false);
    def(out, 'statement', statement);
    def(out, 'termsMessageSha256', hexLocal(hashSha256(terms)));
    def(out, 'acceptanceMessageSha256', hexLocal(hashSha256(acceptance)));
    def(out, 'effectiveNotAfterSeconds', u64ToDecimal(deadline));
    return objectFreeze(out) as unknown as SolanaPeerVerification;
  } finally {
    if (termsSignature !== null) for (let i = 0; i < 64; i++) termsSignature[i] = 0;
    if (acceptanceSignature !== null) for (let i = 0; i < 64; i++) acceptanceSignature[i] = 0;
  }
}

/** Valid result is candidate-only: it authenticates wallet consent and grants no funding authority. */
export function verifySolanaPeerAcceptance(
  trade: BoundSolanaTrade, context: SolanaPeerContext, proof: SolanaPeerProof,
): CoreResult<SolanaPeerVerification> {
  return result(() => checkSolanaPeerAcceptance(trade, context, proof));
}
