/**
 * Durable replay and tombstone memory for Solana peer acceptances, kept in one encrypted vault record through
 * the injected vault port. Stored history can only refuse an admission; it never replaces signature checks.
 *
 * Bounded (review finding A-L3): at most MAX_ACCEPTANCE_ENTRIES live terms and a separate MAX_TOMBSTONES, so a
 * flood of acceptances cannot use the space cancellations need. An entry is evicted only once its terms'
 * `acceptBeforeSeconds` has passed, when no acceptance for it can verify any more; the eviction watermark keeps
 * that true if the clock later moves back. Terms whose deadline is more than MAX_TERMS_HORIZON_SECONDS ahead are
 * refused, so every slot frees within that horizon. No clear, delete, automatic retry or network call exists.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import type {
  CoreError, CoreErrorCode, CoreResult, PrivateRecordV1, RecoveryAction, Result, VaultService, VaultSession,
  VaultSessionAuthority, VaultSessionLease,
} from '../../schemas/index.ts';
import {
  exactData, snapshotPeerAcceptance, verifySolanaPeerAcceptance, type SolanaPeerAcceptanceV1,
  type SolanaPeerContext, type SolanaPeerProof, type SolanaPeerVerification, type SolanaRole,
} from './acceptance.ts';
import { isBoundSolanaTrade, type BoundSolanaTrade } from './bind.ts';
import { SolanaFailure } from './codec.ts';

const NativeArray = Array;
const NativeBigInt = BigInt;
const NativeNumber = Number;
const NativeUint8Array = Uint8Array;
const NativeWeakMap = WeakMap;
const arrayIsArray = Array.isArray;
const arrayProto = Array.prototype;
const mathCeil = Math.ceil;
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
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const utf8Decode = TextDecoder.prototype.decode;
const cryptoGlobal = globalThis.crypto;
const getRandomValuesFn = cryptoGlobal && typeof cryptoGlobal.getRandomValues === 'function'
  ? cryptoGlobal.getRandomValues.bind(cryptoGlobal)
  : null;

const U64_MAX = (1n << 64n) - 1n;
const HEX = '0123456789abcdef';
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64URL_MAP = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < B64URL.length; i++) table[B64URL.charCodeAt(i)] = i;
  return table;
})();
const OWNED_FAILURES = new NativeWeakMap<object, CoreErrorCode>();
let diagnosticSequence = 0n;

function byteLen(bytes: Uint8Array): number {
  return reflectApply(typedArrayByteLengthGet, bytes, []) as number;
}

function asciiBytes(text: string): Uint8Array {
  const out = new NativeUint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = reflectApply(stringCharCodeAt, text, [i]) as number;
  return out;
}

function hexLocal(bytes: Uint8Array, length = byteLen(bytes)): string {
  let out = '';
  for (let i = 0; i < length; i++) {
    const b = bytes[i]!;
    out += HEX[(b >> 4) & 0x0f]! + HEX[b & 0x0f]!;
  }
  return out;
}

export const SOLANA_PEER_REPLAY_FORMAT = 'p2p-offramp/solana/peer-replay/v1';
export const SOLANA_PEER_REPLAY_RECORD_ID = hexLocal(hashSha256(asciiBytes(SOLANA_PEER_REPLAY_FORMAT)), 16);
export const MAX_ACCEPTANCE_ENTRIES = 64;
export const MAX_TOMBSTONES = 64;
/** Same bound as the longest escrow (G16 MAX_ESCROW_SECONDS); an implementation bound for review. */
export const MAX_TERMS_HORIZON_SECONDS = 604_800;
const HORIZON = NativeBigInt(MAX_TERMS_HORIZON_SECONDS);
const MAX_RECORD_BYTES = 131_072;

type VaultPort = Pick<VaultService, 'read' | 'commit'> & VaultSessionAuthority;
/** Injected local clock: canonical u64 decimal seconds. */
export interface SolanaLedgerClock { nowSeconds(): string }
export type SolanaLedgerContext = Omit<SolanaPeerContext, 'nowSeconds'>;
export interface SolanaAdmission extends SolanaPeerVerification { readonly status: 'recorded' | 'duplicate' }
export interface SolanaReplayStatus { readonly tombstoned: boolean; readonly seller: boolean; readonly buyer: boolean }

interface Party {
  readonly wallet: string; readonly ownMessagingKey: string; readonly counterpartyMessagingKey: string;
  readonly notAfterSeconds: string;
}
interface Entry {
  readonly termsHash: string; readonly acceptBeforeSeconds: string; readonly networkId: string;
  readonly deploymentId: string; readonly genesisHash: string; readonly programId: string;
  seller: Party | null; buyer: Party | null;
}
interface Tombstone { readonly termsHash: string; readonly acceptBeforeSeconds: string }
interface State { watermark: bigint; acceptances: Entry[]; tombstones: Tombstone[] }

const RECORD_FIELDS = objectFreeze(['id', 'kind', 'schemaVersion', 'payload']);
const TOP_FIELDS = objectFreeze(['format', 'watermarkSeconds', 'acceptances', 'tombstones']);
const TOMBSTONE_FIELDS = objectFreeze(['termsHash', 'acceptBeforeSeconds']);
const ENTRY_FIELDS = objectFreeze([
  'termsHash', 'acceptBeforeSeconds', 'networkId', 'deploymentId', 'genesisHash', 'programId', 'seller', 'buyer',
]);
const PARTY_FIELDS = objectFreeze(['wallet', 'ownMessagingKey', 'counterpartyMessagingKey', 'notAfterSeconds']);
const STATEMENT_FIELDS = objectFreeze([
  'v', 'role', 'wallet', 'ownMessagingKey', 'counterpartyMessagingKey', 'networkId',
  'deploymentId', 'genesisHash', 'programId', 'termsHash', 'notAfterSeconds',
]);
const LEDGER_CTX_FIELDS = objectFreeze([
  'role', 'ownMessagingKey', 'counterpartyMessagingKey', 'envelopeExpiresAtSeconds',
]);
const PROOF_FIELDS = objectFreeze(['statement', 'termsSignature', 'acceptanceSignature']);

function def(target: object, key: PropertyKey, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = false;
  desc.configurable = false;
  objectDefineProperty(target, key, desc);
}

function defMut(target: object, key: PropertyKey, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = true;
  desc.configurable = true;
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

function zeroize(bytes: Uint8Array): void {
  const len = byteLen(bytes);
  for (let i = 0; i < len; i++) bytes[i] = 0;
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

function copyBytes64(input: unknown): Uint8Array {
  if (typeof input !== 'object' || input === null) return failLocal('INVALID_INPUT');
  let length: number;
  try {
    if (reflectApply(typedArrayTagGet, input, []) !== 'Uint8Array') return failLocal('INVALID_INPUT');
    length = reflectApply(typedArrayByteLengthGet, input, []) as number;
  } catch { return failLocal('INVALID_INPUT'); }
  if (length !== 64) return failLocal('INVALID_INPUT');
  const out = new NativeUint8Array(64);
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
    return hexLocal(bytes, 16);
  } catch {
    diagnosticSequence = (diagnosticSequence + 1n) & U64_MAX;
    let tail = '';
    for (let shift = 60n; shift >= 0n; shift -= 4n) {
      tail += HEX[NativeNumber((diagnosticSequence >> shift) & 0x0fn)]!;
    }
    return '0000000000000000' + tail;
  } finally { zeroize(bytes); }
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

function createWriteError(code: CoreErrorCode, operationId: string): CoreError {
  const info = errorMeta(code);
  const err = objectCreate(objectProto) as Record<string, unknown>;
  def(err, 'code', code);
  def(err, 'retryable', false);
  def(err, 'action', info.action);
  def(err, 'correlationId', operationId);
  def(err, 'messageKey', info.key);
  return objectFreeze(err) as unknown as CoreError;
}

function hexNibble(ch: number): number {
  if (ch >= 48 && ch <= 57) return ch - 48;
  if (ch >= 97 && ch <= 102) return ch - 87;
  return -1;
}

function hexNibbleAny(ch: number): number {
  if (ch >= 48 && ch <= 57) return ch - 48;
  if (ch >= 65 && ch <= 70) return ch - 55;
  if (ch >= 97 && ch <= 102) return ch - 87;
  return -1;
}

function assertHex32(input: unknown, code: CoreErrorCode): string {
  if (typeof input !== 'string' || input.length !== 64) return failLocal(code);
  for (let i = 0; i < 64; i++) {
    if (hexNibble(reflectApply(stringCharCodeAt, input, [i]) as number) < 0) return failLocal(code);
  }
  return input;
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

function encodeBase64urlLocal(bytes: Uint8Array): string {
  let out = '';
  const len = byteLen(bytes);
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += B64URL[(n >> 18) & 63]! + B64URL[(n >> 12) & 63]! + B64URL[(n >> 6) & 63]! + B64URL[n & 63]!;
  }
  if (i < len) {
    const b0 = bytes[i]!;
    if (i + 1 < len) {
      const b1 = bytes[i + 1]!;
      out += B64URL[(b0 >> 2) & 63]! + B64URL[((b0 & 3) << 4) | ((b1 >> 4) & 15)]! + B64URL[(b1 & 15) << 2]!;
    } else {
      out += B64URL[(b0 >> 2) & 63]! + B64URL[(b0 & 3) << 4]!;
    }
  }
  return out;
}

function decodeBase64urlLocal(input: unknown, minBytes: number, maxBytes: number): Uint8Array {
  if (typeof input !== 'string') return failLocal('INTEGRITY_FAILURE');
  const maxChars = mathCeil((maxBytes * 4) / 3);
  const len = input.length;
  if (len > maxChars || len % 4 === 1) return failLocal('INTEGRITY_FAILURE');
  const rem = len % 4;
  const fullGroups = (len - rem) / 4;
  const outLen = fullGroups * 3 + (rem === 2 ? 1 : rem === 3 ? 2 : 0);
  if (outLen < minBytes || outLen > maxBytes) return failLocal('INTEGRITY_FAILURE');
  const out = new NativeUint8Array(outLen);
  let oi = 0;
  let pos = 0;
  for (let g = 0; g < fullGroups; g++) {
    const c0 = reflectApply(stringCharCodeAt, input, [pos++]) as number;
    const c1 = reflectApply(stringCharCodeAt, input, [pos++]) as number;
    const c2 = reflectApply(stringCharCodeAt, input, [pos++]) as number;
    const c3 = reflectApply(stringCharCodeAt, input, [pos++]) as number;
    if (c0 >= 128 || c1 >= 128 || c2 >= 128 || c3 >= 128) return failLocal('INTEGRITY_FAILURE');
    const v0 = B64URL_MAP[c0]!;
    const v1 = B64URL_MAP[c1]!;
    const v2 = B64URL_MAP[c2]!;
    const v3 = B64URL_MAP[c3]!;
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return failLocal('INTEGRITY_FAILURE');
    out[oi++] = (v0 << 2) | (v1 >> 4);
    out[oi++] = ((v1 & 15) << 4) | (v2 >> 2);
    out[oi++] = ((v2 & 3) << 6) | v3;
  }
  if (rem === 2) {
    const c0 = reflectApply(stringCharCodeAt, input, [pos++]) as number;
    const c1 = reflectApply(stringCharCodeAt, input, [pos++]) as number;
    if (c0 >= 128 || c1 >= 128) return failLocal('INTEGRITY_FAILURE');
    const v0 = B64URL_MAP[c0]!;
    const v1 = B64URL_MAP[c1]!;
    if (v0 < 0 || v1 < 0 || (v1 & 15) !== 0) return failLocal('INTEGRITY_FAILURE');
    out[oi++] = (v0 << 2) | (v1 >> 4);
  } else if (rem === 3) {
    const c0 = reflectApply(stringCharCodeAt, input, [pos++]) as number;
    const c1 = reflectApply(stringCharCodeAt, input, [pos++]) as number;
    const c2 = reflectApply(stringCharCodeAt, input, [pos++]) as number;
    if (c0 >= 128 || c1 >= 128 || c2 >= 128) return failLocal('INTEGRITY_FAILURE');
    const v0 = B64URL_MAP[c0]!;
    const v1 = B64URL_MAP[c1]!;
    const v2 = B64URL_MAP[c2]!;
    if (v0 < 0 || v1 < 0 || v2 < 0 || (v2 & 3) !== 0) return failLocal('INTEGRITY_FAILURE');
    out[oi++] = (v0 << 2) | (v1 >> 4);
    out[oi++] = ((v1 & 15) << 4) | (v2 >> 2);
  }
  return out;
}

class StrictJsonParser {
  #index = 0;
  #nodes = 0;
  readonly #source: string;
  readonly #len: number;
  constructor(source: string) { this.#source = source; this.#len = source.length; }
  #ch(i: number): number { return i < this.#len ? (reflectApply(stringCharCodeAt, this.#source, [i]) as number) : -1; }
  #ws(): void {
    while (this.#index < this.#len) {
      const c = this.#ch(this.#index);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) this.#index++;
      else break;
    }
  }
  #string(): string {
    if (this.#ch(this.#index++) !== 0x22) return failLocal('INTEGRITY_FAILURE');
    let out = '';
    while (this.#index < this.#len) {
      const c = this.#ch(this.#index++);
      if (c === 0x22) return out;
      if (c < 0x20) return failLocal('INTEGRITY_FAILURE');
      if (c === 0x5c) {
        if (this.#index >= this.#len) return failLocal('INTEGRITY_FAILURE');
        const esc = this.#ch(this.#index++);
        if (esc === 0x22) out += '"';
        else if (esc === 0x5c) out += '\\';
        else if (esc === 0x2f) out += '/';
        else if (esc === 0x62) out += '\b';
        else if (esc === 0x66) out += '\f';
        else if (esc === 0x6e) out += '\n';
        else if (esc === 0x72) out += '\r';
        else if (esc === 0x74) out += '\t';
        else if (esc === 0x75) {
          if (this.#index + 4 > this.#len) return failLocal('INTEGRITY_FAILURE');
          let cp = 0;
          for (let j = 0; j < 4; j++) {
            const nib = hexNibbleAny(this.#ch(this.#index++));
            if (nib < 0) return failLocal('INTEGRITY_FAILURE');
            cp = (cp << 4) | nib;
          }
          out += stringFromCharCode(cp);
        } else return failLocal('INTEGRITY_FAILURE');
      } else {
        out += stringFromCharCode(c);
      }
    }
    return failLocal('INTEGRITY_FAILURE');
  }
  #literal(word: string, value: unknown): unknown {
    for (let i = 0; i < word.length; i++) {
      if (this.#ch(this.#index + i) !== (reflectApply(stringCharCodeAt, word, [i]) as number)) {
        return failLocal('INTEGRITY_FAILURE');
      }
    }
    this.#index += word.length;
    return value;
  }
  #value(depth: number): unknown {
    if (depth > 6 || ++this.#nodes > 50_000) return failLocal('INTEGRITY_FAILURE');
    this.#ws();
    const c = this.#ch(this.#index);
    if (c === 0x22) return this.#string();
    if (c === 0x74) return this.#literal('true', true);
    if (c === 0x66) return this.#literal('false', false);
    if (c === 0x6e) return this.#literal('null', null);
    if (c === 0x5b) {
      this.#index++;
      this.#ws();
      const items = new NativeArray<unknown>();
      if (this.#ch(this.#index) === 0x5d) { this.#index++; return items; }
      for (;;) {
        def(items, items.length, this.#value(depth + 1));
        this.#ws();
        const sep = this.#ch(this.#index++);
        if (sep === 0x5d) return items;
        if (sep !== 0x2c || items.length >= 256) return failLocal('INTEGRITY_FAILURE');
      }
    }
    if (c === 0x7b) {
      this.#index++;
      this.#ws();
      const obj = objectCreate(null) as Record<string, unknown>;
      if (this.#ch(this.#index) === 0x7d) { this.#index++; return obj; }
      for (let count = 0; ; count++) {
        this.#ws();
        if (this.#ch(this.#index) !== 0x22 || count >= 32) return failLocal('INTEGRITY_FAILURE');
        const key = this.#string();
        if (objectHasOwn(obj, key) || key === '__proto__' || key === 'constructor' || key === 'prototype') {
          return failLocal('INTEGRITY_FAILURE');
        }
        this.#ws();
        if (this.#ch(this.#index++) !== 0x3a) return failLocal('INTEGRITY_FAILURE');
        def(obj, key, this.#value(depth + 1));
        this.#ws();
        const sep = this.#ch(this.#index++);
        if (sep === 0x7d) return obj;
        if (sep !== 0x2c) return failLocal('INTEGRITY_FAILURE');
      }
    }
    if (c < 48 || c > 57) return failLocal('INTEGRITY_FAILURE');
    let num = 0;
    let digits = 0;
    if (c === 48) {
      this.#index++;
      const next = this.#ch(this.#index);
      if (next >= 48 && next <= 57) return failLocal('INTEGRITY_FAILURE');
      return 0;
    }
    while (this.#index < this.#len) {
      const d = this.#ch(this.#index);
      if (d < 48 || d > 57) break;
      if (++digits > 16) return failLocal('INTEGRITY_FAILURE');
      num = num * 10 + (d - 48);
      this.#index++;
    }
    if (!numberIsSafeInteger(num)) return failLocal('INTEGRITY_FAILURE');
    return num;
  }
  parse(): unknown {
    const val = this.#value(0);
    this.#ws();
    if (this.#index !== this.#len) return failLocal('INTEGRITY_FAILURE');
    return val;
  }
}

function parseStrictJsonBytesLocal(bytes: Uint8Array, maxBytes: number): unknown {
  if (byteLen(bytes) > maxBytes) return failLocal('INTEGRITY_FAILURE');
  let text: string;
  try { text = reflectApply(utf8Decode, utf8Decoder, [bytes]) as string; } catch {
    return failLocal('INTEGRITY_FAILURE');
  }
  if (text.length > 0 && (reflectApply(stringCharCodeAt, text, [0]) as number) === 0xfeff) {
    return failLocal('INTEGRITY_FAILURE');
  }
  return new StrictJsonParser(text).parse();
}

function exactIntegrityData(input: unknown, fields: readonly string[]): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || arrayIsArray(input)) return failLocal('INTEGRITY_FAILURE');
    if (isTypedArray(input) || isBoxedString(input)) return failLocal('INTEGRITY_FAILURE');
    const proto: unknown = objectGetPrototypeOf(input);
    if (proto !== objectProto && proto !== null) return failLocal('INTEGRITY_FAILURE');
    const expected = objectCreate(null) as Record<string, true>;
    for (let i = 0; i < fields.length; i++) expected[fields[i]!] = true;
    if (expected['0'] !== true && objectHasOwn(input, '0')) return failLocal('INTEGRITY_FAILURE');
    if (expected['length'] !== true && objectHasOwn(input, 'length')) return failLocal('INTEGRITY_FAILURE');
    const keys = reflectOwnKeys(input);
    if (keys.length !== fields.length) return failLocal('INTEGRITY_FAILURE');
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (typeof k !== 'string' || expected[k] !== true) return failLocal('INTEGRITY_FAILURE');
    }
    const copy = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]!;
      const desc = objectGetOwnPropertyDescriptor(input, f);
      if (!isOwnEnumData(desc)) return failLocal('INTEGRITY_FAILURE');
      def(copy, f, desc.value);
    }
    return copy;
  } catch { return failLocal('INTEGRITY_FAILURE'); }
}

function exactArray(input: unknown, maxLen: number): unknown[] {
  if (typeof input !== 'object' || input === null) return failLocal('INTEGRITY_FAILURE');
  let isArr: boolean;
  let proto: unknown;
  try {
    isArr = arrayIsArray(input);
    proto = objectGetPrototypeOf(input);
  } catch { return failLocal('INTEGRITY_FAILURE'); }
  if (!isArr || proto !== arrayProto) return failLocal('INTEGRITY_FAILURE');
  let lenDesc: PropertyDescriptor | undefined;
  try { lenDesc = objectGetOwnPropertyDescriptor(input, 'length'); } catch { return failLocal('INTEGRITY_FAILURE'); }
  if (
    !lenDesc || !objectHasOwn(lenDesc, 'value') || typeof lenDesc.value !== 'number' ||
    !numberIsSafeInteger(lenDesc.value) || lenDesc.value < 0 || lenDesc.value > maxLen
  ) {
    return failLocal('INTEGRITY_FAILURE');
  }
  const len = lenDesc.value;
  let keys: (string | symbol)[];
  try { keys = reflectOwnKeys(input); } catch { return failLocal('INTEGRITY_FAILURE'); }
  if (keys.length !== len + 1) return failLocal('INTEGRITY_FAILURE');
  const out = new NativeArray<unknown>(len);
  for (let i = 0; i < len; i++) {
    let desc: PropertyDescriptor | undefined;
    try { desc = objectGetOwnPropertyDescriptor(input, i); } catch { return failLocal('INTEGRITY_FAILURE'); }
    if (!isOwnEnumData(desc)) return failLocal('INTEGRITY_FAILURE');
    def(out, i, desc.value);
  }
  return out;
}

function statementOf(entry: Entry, role: SolanaRole, party: Record<string, unknown>): SolanaPeerAcceptanceV1 {
  const input = objectCreate(null) as Record<string, unknown>;
  def(input, 'v', 1);
  def(input, 'role', role);
  def(input, 'wallet', party.wallet);
  def(input, 'ownMessagingKey', party.ownMessagingKey);
  def(input, 'counterpartyMessagingKey', party.counterpartyMessagingKey);
  def(input, 'notAfterSeconds', party.notAfterSeconds);
  def(input, 'networkId', entry.networkId);
  def(input, 'deploymentId', entry.deploymentId);
  def(input, 'genesisHash', entry.genesisHash);
  def(input, 'programId', entry.programId);
  def(input, 'termsHash', entry.termsHash);
  try { return snapshotPeerAcceptance(input); } catch { return failLocal('INTEGRITY_FAILURE'); }
}

function partyOf(statement: SolanaPeerAcceptanceV1): Party {
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'wallet', statement.wallet);
  def(out, 'ownMessagingKey', statement.ownMessagingKey);
  def(out, 'counterpartyMessagingKey', statement.counterpartyMessagingKey);
  def(out, 'notAfterSeconds', statement.notAfterSeconds);
  return objectFreeze(out) as unknown as Party;
}

const reciprocal = (seller: Party, buyer: Party): boolean =>
  seller.wallet !== buyer.wallet &&
  seller.ownMessagingKey === buyer.counterpartyMessagingKey &&
  buyer.ownMessagingKey === seller.counterpartyMessagingKey;

const samePartyAs = (left: Party, right: Party): boolean =>
  left.wallet === right.wallet && left.ownMessagingKey === right.ownMessagingKey &&
  left.counterpartyMessagingKey === right.counterpartyMessagingKey && left.notAfterSeconds === right.notAfterSeconds;

const byHash = (a: { readonly termsHash: string }, b: { readonly termsHash: string }): number =>
  a.termsHash < b.termsHash ? -1 : a.termsHash > b.termsHash ? 1 : 0;

function sortByHash<T extends { readonly termsHash: string }>(items: readonly T[]): T[] {
  const out = new NativeArray<T>(items.length);
  for (let i = 0; i < items.length; i++) {
    const cur = items[i]!;
    let pos = i;
    while (pos > 0 && byHash(out[pos - 1]!, cur) > 0) {
      defMut(out, pos, out[pos - 1]!);
      pos--;
    }
    defMut(out, pos, cur);
  }
  return out;
}

function makeTombstone(termsHash: string, acceptBeforeSeconds: string): Tombstone {
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'termsHash', termsHash);
  def(out, 'acceptBeforeSeconds', acceptBeforeSeconds);
  return objectFreeze(out) as unknown as Tombstone;
}

function makeEntry(
  termsHash: string, acceptBeforeSeconds: string, networkId: string, deploymentId: string,
  genesisHash: string, programId: string, seller: Party | null, buyer: Party | null,
): Entry {
  const out = objectCreate(null) as Record<string, unknown>;
  out.termsHash = termsHash;
  out.acceptBeforeSeconds = acceptBeforeSeconds;
  out.networkId = networkId;
  out.deploymentId = deploymentId;
  out.genesisHash = genesisHash;
  out.programId = programId;
  out.seller = seller;
  out.buyer = buyer;
  return out as unknown as Entry;
}

/** Strict decode of the persisted record; anything foreign or inconsistent is INTEGRITY_FAILURE, never overwritten. */
function decode(record: PrivateRecordV1 | null): State {
  if (record === null) {
    const empty = objectCreate(null) as Record<string, unknown>;
    empty.watermark = 0n;
    empty.acceptances = new NativeArray<Entry>();
    empty.tombstones = new NativeArray<Tombstone>();
    return empty as unknown as State;
  }
  let bytes: Uint8Array | undefined;
  try {
    const rec = exactIntegrityData(record, RECORD_FIELDS);
    if (rec.kind !== 'preference' || rec.id !== SOLANA_PEER_REPLAY_RECORD_ID) return failLocal('INTEGRITY_FAILURE');
    if (rec.schemaVersion !== 1) return failLocal('UNSUPPORTED_VERSION');
    bytes = decodeBase64urlLocal(rec.payload, 1, MAX_RECORD_BYTES);
    const raw = exactIntegrityData(parseStrictJsonBytesLocal(bytes, MAX_RECORD_BYTES), TOP_FIELDS);
    if (raw.format !== SOLANA_PEER_REPLAY_FORMAT) return failLocal('UNSUPPORTED_VERSION');
    const watermark = decimalU64Local(raw.watermarkSeconds, 'INTEGRITY_FAILURE');
    const rawAcceptances = exactArray(raw.acceptances, MAX_ACCEPTANCE_ENTRIES);
    const rawTombstones = exactArray(raw.tombstones, MAX_TOMBSTONES);
    const deadline = (value: unknown): string => {
      if (decimalU64Local(value, 'INTEGRITY_FAILURE') <= watermark) return failLocal('INTEGRITY_FAILURE');
      return value as string;
    };
    const seen = objectCreate(null) as Record<string, true>;
    const tombstones = new NativeArray<Tombstone>(rawTombstones.length);
    for (let i = 0; i < rawTombstones.length; i++) {
      const row = exactIntegrityData(rawTombstones[i], TOMBSTONE_FIELDS);
      const termsHash = assertHex32(row.termsHash, 'INTEGRITY_FAILURE');
      const acceptBefore = deadline(row.acceptBeforeSeconds);
      if (seen[termsHash] === true) return failLocal('INTEGRITY_FAILURE');
      seen[termsHash] = true;
      const item = makeTombstone(termsHash, acceptBefore);
      if (i > 0 && byHash(tombstones[i - 1]!, item) >= 0) return failLocal('INTEGRITY_FAILURE');
      defMut(tombstones, i, item);
    }
    const acceptances = new NativeArray<Entry>(rawAcceptances.length);
    for (let i = 0; i < rawAcceptances.length; i++) {
      const row = exactIntegrityData(rawAcceptances[i], ENTRY_FIELDS);
      const termsHash = assertHex32(row.termsHash, 'INTEGRITY_FAILURE');
      const acceptBefore = deadline(row.acceptBeforeSeconds);
      if (
        typeof row.networkId !== 'string' || typeof row.deploymentId !== 'string' ||
        typeof row.genesisHash !== 'string' || typeof row.programId !== 'string'
      ) {
        return failLocal('INTEGRITY_FAILURE');
      }
      if (seen[termsHash] === true) return failLocal('INTEGRITY_FAILURE');
      seen[termsHash] = true;
      const entry = makeEntry(
        termsHash, acceptBefore, row.networkId, row.deploymentId, row.genesisHash, row.programId, null, null,
      );
      if (row.seller !== null) {
        entry.seller = partyOf(statementOf(entry, 'seller', exactIntegrityData(row.seller, PARTY_FIELDS)));
      }
      if (row.buyer !== null) {
        entry.buyer = partyOf(statementOf(entry, 'buyer', exactIntegrityData(row.buyer, PARTY_FIELDS)));
      }
      if (!entry.seller && !entry.buyer) return failLocal('INTEGRITY_FAILURE');
      if (entry.seller && entry.buyer && !reciprocal(entry.seller, entry.buyer)) {
        return failLocal('INTEGRITY_FAILURE');
      }
      if (i > 0 && byHash(acceptances[i - 1]!, entry) >= 0) return failLocal('INTEGRITY_FAILURE');
      defMut(acceptances, i, entry);
    }
    const state = objectCreate(null) as Record<string, unknown>;
    state.watermark = watermark;
    state.acceptances = acceptances;
    state.tombstones = tombstones;
    return state as unknown as State;
  } catch (error) {
    return failLocal(ownFailureCode(error, 'INTEGRITY_FAILURE'));
  } finally {
    if (bytes !== undefined) zeroize(bytes);
  }
}

function serializeParty(party: Party | null): string {
  if (party === null) return 'null';
  return '{"wallet":"' + party.wallet + '","ownMessagingKey":"' + party.ownMessagingKey +
    '","counterpartyMessagingKey":"' + party.counterpartyMessagingKey +
    '","notAfterSeconds":"' + party.notAfterSeconds + '"}';
}

function serializeStateJson(state: State): string {
  const sortedAcc = sortByHash(state.acceptances);
  const sortedTomb = sortByHash(state.tombstones);
  let out = '{"format":"' + SOLANA_PEER_REPLAY_FORMAT + '","watermarkSeconds":"' +
    u64ToDecimal(state.watermark) + '","acceptances":[';
  for (let i = 0; i < sortedAcc.length; i++) {
    const e = sortedAcc[i]!;
    if (i > 0) out += ',';
    out += '{"termsHash":"' + e.termsHash + '","acceptBeforeSeconds":"' + e.acceptBeforeSeconds +
      '","networkId":"' + e.networkId + '","deploymentId":"' + e.deploymentId +
      '","genesisHash":"' + e.genesisHash + '","programId":"' + e.programId +
      '","seller":' + serializeParty(e.seller) + ',"buyer":' + serializeParty(e.buyer) + '}';
  }
  out += '],"tombstones":[';
  for (let i = 0; i < sortedTomb.length; i++) {
    const t = sortedTomb[i]!;
    if (i > 0) out += ',';
    out += '{"termsHash":"' + t.termsHash + '","acceptBeforeSeconds":"' + t.acceptBeforeSeconds + '"}';
  }
  return out + ']}';
}

function encode(state: State): PrivateRecordV1 {
  const bytes = asciiBytes(serializeStateJson(state));
  try {
    if (byteLen(bytes) > MAX_RECORD_BYTES) return failLocal('LIMIT_EXCEEDED');
    const out = objectCreate(objectProto) as Record<string, unknown>;
    def(out, 'id', SOLANA_PEER_REPLAY_RECORD_ID);
    def(out, 'kind', 'preference');
    def(out, 'schemaVersion', 1);
    def(out, 'payload', encodeBase64urlLocal(bytes));
    return out as unknown as PrivateRecordV1;
  } finally { zeroize(bytes); }
}

/** Drops entries whose acceptance deadline has passed and raises the watermark to the latest dropped deadline. */
function evict(state: State, now: bigint): boolean {
  let dropped = false;
  const keptAcc = new NativeArray<Entry>();
  for (let i = 0; i < state.acceptances.length; i++) {
    const row = state.acceptances[i]!;
    const value = decimalU64Local(row.acceptBeforeSeconds, 'INTEGRITY_FAILURE');
    if (value <= now) {
      dropped = true;
      if (value > state.watermark) state.watermark = value;
    } else {
      defMut(keptAcc, keptAcc.length, row);
    }
  }
  const keptTomb = new NativeArray<Tombstone>();
  for (let i = 0; i < state.tombstones.length; i++) {
    const row = state.tombstones[i]!;
    const value = decimalU64Local(row.acceptBeforeSeconds, 'INTEGRITY_FAILURE');
    if (value <= now) {
      dropped = true;
      if (value > state.watermark) state.watermark = value;
    } else {
      defMut(keptTomb, keptTomb.length, row);
    }
  }
  if (!dropped) return false;
  state.acceptances = keptAcc;
  state.tombstones = keptTomb;
  return true;
}

function vaultValue<T>(result: unknown): T {
  let isOk: unknown;
  let valueDesc: PropertyDescriptor | undefined;
  let code: unknown;
  try {
    if (typeof result !== 'object' || result === null) return failLocal('UNAVAILABLE');
    isOk = ownProp(result, 'ok');
    if (isOk === true) {
      if (!objectHasOwn(result, 'value')) return failLocal('UNAVAILABLE');
      valueDesc = objectGetOwnPropertyDescriptor(result, 'value');
      if (valueDesc === undefined || !objectHasOwn(valueDesc, 'value')) return failLocal('UNAVAILABLE');
      return valueDesc.value as T;
    }
    const errObj = ownProp(result, 'error');
    code = typeof errObj === 'object' && errObj !== null ? ownProp(errObj, 'code') : undefined;
  } catch {
    return failLocal('UNAVAILABLE');
  }
  if (
    code === 'LOCKED' || code === 'CONFLICT' || code === 'CANCELLED' || code === 'LIMIT_EXCEEDED' ||
    code === 'UNSUPPORTED_VERSION'
  ) {
    return failLocal(code);
  }
  if (code === 'QUOTA_EXCEEDED' || code === 'REKEY_REQUIRED') return failLocal('LIMIT_EXCEEDED');
  return failLocal('UNAVAILABLE');
}

interface Snapshot {
  readonly context: SolanaLedgerContext; readonly proof: SolanaPeerProof; readonly owned: Uint8Array[];
}

/** Copies every caller-owned value before the first await; accessors are never invoked. */
function snapshot(contextInput: unknown, proofInput: unknown): Snapshot {
  const owned = new NativeArray<Uint8Array>();
  try {
    let context: Record<string, unknown>;
    let proof: Record<string, unknown>;
    let rawStmt: Record<string, unknown>;
    try {
      context = exactData(contextInput, LEDGER_CTX_FIELDS);
      proof = exactData(proofInput, PROOF_FIELDS);
    } catch { return failLocal('INVALID_INPUT'); }
    const termsSignature = copyBytes64(proof.termsSignature);
    defMut(owned, owned.length, termsSignature);
    const acceptanceSignature = copyBytes64(proof.acceptanceSignature);
    defMut(owned, owned.length, acceptanceSignature);
    try { rawStmt = exactData(proof.statement, STATEMENT_FIELDS); } catch { return failLocal('INVALID_INPUT'); }
    if (rawStmt.v !== 1) return failLocal('UNSUPPORTED_VERSION');
    let statement: SolanaPeerAcceptanceV1;
    try { statement = snapshotPeerAcceptance(rawStmt); } catch { return failLocal('INVALID_INPUT'); }
    const ctxObj = objectCreate(objectProto) as Record<string, unknown>;
    def(ctxObj, 'role', context.role);
    def(ctxObj, 'ownMessagingKey', context.ownMessagingKey);
    def(ctxObj, 'counterpartyMessagingKey', context.counterpartyMessagingKey);
    def(ctxObj, 'envelopeExpiresAtSeconds', context.envelopeExpiresAtSeconds);
    const proofObj = objectCreate(objectProto) as Record<string, unknown>;
    def(proofObj, 'statement', statement);
    def(proofObj, 'termsSignature', termsSignature);
    def(proofObj, 'acceptanceSignature', acceptanceSignature);
    const out = objectCreate(null) as Record<string, unknown>;
    out.context = objectFreeze(ctxObj);
    out.proof = proofObj;
    out.owned = owned;
    return out as unknown as Snapshot;
  } catch (error) {
    for (let i = 0; i < owned.length; i++) zeroize(owned[i]!);
    const code = ownFailureCode(error, 'INVALID_INPUT');
    return failLocal(code === 'UNSUPPORTED_VERSION' ? 'UNSUPPORTED_VERSION' : 'INVALID_INPUT');
  }
}

function makeOkResult<T>(value: T): CoreResult<T> {
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'ok', true);
  def(out, 'value', value);
  return out as unknown as CoreResult<T>;
}

function makeErrResult(code: CoreErrorCode, operationId: string): CoreResult<never> {
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'ok', false);
  def(out, 'error', createWriteError(code, operationId));
  return out as unknown as CoreResult<never>;
}

function makeAdmission(verified: SolanaPeerVerification, status: 'recorded' | 'duplicate'): SolanaAdmission {
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'candidateOnly', verified.candidateOnly);
  def(out, 'economicPreparationAllowed', verified.economicPreparationAllowed);
  def(out, 'statement', verified.statement);
  def(out, 'termsMessageSha256', verified.termsMessageSha256);
  def(out, 'acceptanceMessageSha256', verified.acceptanceMessageSha256);
  def(out, 'effectiveNotAfterSeconds', verified.effectiveNotAfterSeconds);
  def(out, 'status', status);
  return objectFreeze(out) as unknown as SolanaAdmission;
}

function makeMutationList(
  record: PrivateRecordV1,
): readonly { readonly op: 'put'; readonly record: PrivateRecordV1 }[] {
  const item = objectCreate(objectProto) as Record<string, unknown>;
  def(item, 'op', 'put');
  def(item, 'record', record);
  const list = new NativeArray<{ readonly op: 'put'; readonly record: PrivateRecordV1 }>(1);
  def(list, 0, item);
  return list;
}

/** Session-scoped. A CONFLICT from the vault means another session wrote first: reopen and retry by hand. */
export class SolanaPeerReplayLedger {
  readonly #vault: VaultPort;
  readonly #lease: VaultSessionLease;
  readonly #clock: SolanaLedgerClock;
  #closed = false;
  #busy = false;
  constructor(vault: VaultPort, session: VaultSession, clock: SolanaLedgerClock) {
    let validPorts = false;
    try {
      validPorts = typeof vault === 'object' && vault !== null &&
        typeof vault.read === 'function' && typeof vault.commit === 'function' &&
        typeof vault.captureSession === 'function' &&
        typeof clock === 'object' && clock !== null && typeof clock.nowSeconds === 'function';
    } catch {
      failLocal('INVALID_INPUT');
    }
    if (!validPorts) failLocal('INVALID_INPUT');
    this.#vault = vault;
    this.#clock = clock;
    let captured: Result<VaultSessionLease>;
    try { captured = vault.captureSession(session, () => { this.#closed = true; }); } catch {
      failLocal('UNAVAILABLE');
    }
    const lease = vaultValue<VaultSessionLease>(captured);
    let validLease = false;
    try {
      validLease = typeof lease === 'object' && lease !== null &&
        typeof lease.current === 'function' && typeof lease.dispose === 'function';
    } catch {
      failLocal('UNAVAILABLE');
    }
    if (!validLease) failLocal('UNAVAILABLE');
    this.#lease = lease;
  }
  #current(): { readonly sessionId: string; readonly revision: number } {
    if (this.#closed) return failLocal('LOCKED');
    let sessionId: unknown;
    let revision: unknown;
    try {
      const current = this.#lease.current();
      if (this.#closed || typeof current !== 'object' || current === null) return failLocal('LOCKED');
      sessionId = ownProp(current, 'sessionId');
      revision = ownProp(current, 'revision');
    } catch { return failLocal('LOCKED'); }
    if (typeof sessionId !== 'string' || typeof revision !== 'number' || !numberIsSafeInteger(revision)) {
      return failLocal('LOCKED');
    }
    const out = objectCreate(null) as Record<string, unknown>;
    out.sessionId = sessionId;
    out.revision = revision;
    return out as unknown as { readonly sessionId: string; readonly revision: number };
  }
  /** Effective time never runs below the watermark, so an evicted entry cannot become admissible again. */
  #now(state: State): bigint {
    let clock: bigint;
    try { clock = decimalU64Local(this.#clock.nowSeconds(), 'UNAVAILABLE'); } catch { return failLocal('UNAVAILABLE'); }
    return clock > state.watermark ? clock : state.watermark;
  }
  async #run<T>(work: (state: State, now: bigint) => { result: T; changed: boolean }): Promise<CoreResult<T>> {
    const operationId = createOperationIdLocal();
    if (this.#busy) return makeErrResult('CONFLICT', operationId);
    this.#busy = true;
    try {
      const session = this.#current();
      let readRes: unknown;
      try { readRes = await this.#vault.read(session.sessionId, SOLANA_PEER_REPLAY_RECORD_ID); } catch {
        return failLocal('UNAVAILABLE');
      }
      const record = vaultValue<PrivateRecordV1 | null>(readRes);
      let guardError: unknown;
      const guard = () => {
        try { if (this.#current().revision !== session.revision) failLocal('CONFLICT'); }
        catch (err) { guardError = err; throw err; }
      };
      guard();
      const state = decode(record);
      const now = this.#now(state);
      const evicted = evict(state, now);
      const outcome = work(state, now);
      const mutations = outcome.changed || evicted ? makeMutationList(encode(state)) : new NativeArray<never>(0);
      // Even an unchanged result runs the vault's empty-commit freshness check against persisted state.
      let commitRes: unknown;
      guardError = undefined;
      try {
        commitRes = await this.#vault.commit(session.sessionId, session.revision, mutations, undefined, guard);
      } catch (error) {
        if (guardError !== undefined && error === guardError) throw error;
        return failLocal('UNAVAILABLE');
      }
      vaultValue(commitRes);
      this.#current();
      return makeOkResult(outcome.result);
    } catch (error) {
      return makeErrResult(ownFailureCode(error, 'UNAVAILABLE'), operationId);
    } finally { this.#busy = false; }
  }

  /** Verifies the proof at the ledger's effective time, then records it by (termsHash, role). */
  async admit(
    trade: BoundSolanaTrade, context: SolanaLedgerContext, proof: SolanaPeerProof,
  ): Promise<CoreResult<SolanaAdmission>> {
    let copy: Snapshot;
    try {
      if (!isBoundSolanaTrade(trade)) return await this.#run(() => failLocal('INVALID_INPUT'));
      copy = snapshot(context, proof);
    } catch (error) {
      const code = ownFailureCode(error, 'INVALID_INPUT');
      return await this.#run(() => failLocal(code === 'UNSUPPORTED_VERSION' ? 'UNSUPPORTED_VERSION' : 'INVALID_INPUT'));
    }
    const owned = copy.owned;
    try {
      return await this.#run<SolanaAdmission>((state, now) => {
        const peerCtx = objectCreate(objectProto) as Record<string, unknown>;
        def(peerCtx, 'role', copy.context.role);
        def(peerCtx, 'ownMessagingKey', copy.context.ownMessagingKey);
        def(peerCtx, 'counterpartyMessagingKey', copy.context.counterpartyMessagingKey);
        def(peerCtx, 'nowSeconds', u64ToDecimal(now));
        def(peerCtx, 'envelopeExpiresAtSeconds', copy.context.envelopeExpiresAtSeconds);
        const verRes = verifySolanaPeerAcceptance(trade, peerCtx as unknown as SolanaPeerContext, copy.proof);
        if (!verRes.ok) return failLocal(verRes.error.code);
        const verified = verRes.value;
        const statement = verified.statement;
        const tradeTerms = ownProp(trade, 'terms') as object;
        const acceptBefore = ownProp(tradeTerms, 'acceptBeforeSeconds') as string;
        if (decimalU64Local(acceptBefore, 'INVALID_INPUT') - now > HORIZON) return failLocal('LIMIT_EXCEEDED');
        for (let i = 0; i < state.tombstones.length; i++) {
          if (state.tombstones[i]!.termsHash === statement.termsHash) return failLocal('CONFLICT');
        }
        const party = partyOf(statement);
        const other: SolanaRole = statement.role === 'seller' ? 'buyer' : 'seller';
        let entry: Entry | undefined;
        for (let i = 0; i < state.acceptances.length; i++) {
          if (state.acceptances[i]!.termsHash === statement.termsHash) { entry = state.acceptances[i]!; break; }
        }
        if (
          entry && (
            entry.networkId !== statement.networkId || entry.deploymentId !== statement.deploymentId ||
            entry.genesisHash !== statement.genesisHash || entry.programId !== statement.programId
          )
        ) {
          return failLocal('CONFLICT');
        }
        const previous = entry ? (statement.role === 'seller' ? entry.seller : entry.buyer) : null;
        if (previous) {
          if (!samePartyAs(previous, party)) return failLocal('CONFLICT');
          const res = objectCreate(null) as Record<string, unknown>;
          res.changed = false;
          res.result = makeAdmission(verified, 'duplicate');
          return res as unknown as { result: SolanaAdmission; changed: boolean };
        }
        if (entry) {
          const counterpart = other === 'seller' ? entry.seller! : entry.buyer!;
          const sellerParty = statement.role === 'seller' ? party : counterpart;
          const buyerParty = statement.role === 'seller' ? counterpart : party;
          if (!reciprocal(sellerParty, buyerParty)) return failLocal('CONFLICT');
        } else {
          if (state.acceptances.length >= MAX_ACCEPTANCE_ENTRIES) return failLocal('LIMIT_EXCEEDED');
          entry = makeEntry(
            statement.termsHash, acceptBefore, statement.networkId, statement.deploymentId,
            statement.genesisHash, statement.programId, null, null,
          );
          defMut(state.acceptances, state.acceptances.length, entry);
        }
        if (statement.role === 'seller') entry.seller = party;
        else entry.buyer = party;
        const res = objectCreate(null) as Record<string, unknown>;
        res.changed = true;
        res.result = makeAdmission(verified, 'recorded');
        return res as unknown as { result: SolanaAdmission; changed: boolean };
      });
    } finally {
      for (let i = 0; i < owned.length; i++) zeroize(owned[i]!);
    }
  }

  /** Only a locally authenticated cancel/reject handler may call this. Irreversible until the terms expire. */
  tombstone(trade: BoundSolanaTrade): Promise<CoreResult<void>> {
    if (!isBoundSolanaTrade(trade)) return this.#run(() => failLocal('INVALID_INPUT'));
    const termsHash = ownProp(trade, 'termsHash');
    const tradeTerms = ownProp(trade, 'terms');
    if (typeof termsHash !== 'string' || typeof tradeTerms !== 'object' || tradeTerms === null) {
      return this.#run(() => failLocal('INVALID_INPUT'));
    }
    let acceptBefore: bigint;
    try { acceptBefore = decimalU64Local(ownProp(tradeTerms, 'acceptBeforeSeconds'), 'INVALID_INPUT'); } catch {
      return this.#run(() => failLocal('INVALID_INPUT'));
    }
    return this.#run((state, now) => {
      if (acceptBefore <= now) {
        // Already unverifiable; the watermark records that no acceptance for it may ever be admitted.
        const out = objectCreate(null) as Record<string, unknown>;
        out.result = undefined;
        if (acceptBefore <= state.watermark) { out.changed = false; return out as { result: void; changed: boolean }; }
        state.watermark = acceptBefore;
        out.changed = true;
        return out as { result: void; changed: boolean };
      }
      for (let i = 0; i < state.tombstones.length; i++) {
        if (state.tombstones[i]!.termsHash === termsHash) {
          const out = objectCreate(null) as Record<string, unknown>;
          out.changed = false;
          out.result = undefined;
          return out as { result: void; changed: boolean };
        }
      }
      if (acceptBefore - now > HORIZON || state.tombstones.length >= MAX_TOMBSTONES) {
        return failLocal('LIMIT_EXCEEDED');
      }
      const nextAcc = new NativeArray<Entry>();
      for (let i = 0; i < state.acceptances.length; i++) {
        if (state.acceptances[i]!.termsHash !== termsHash) defMut(nextAcc, nextAcc.length, state.acceptances[i]!);
      }
      state.acceptances = nextAcc;
      defMut(state.tombstones, state.tombstones.length, makeTombstone(termsHash, u64ToDecimal(acceptBefore)));
      const out = objectCreate(null) as Record<string, unknown>;
      out.changed = true;
      out.result = undefined;
      return out as { result: void; changed: boolean };
    });
  }

  /** Read-only view for display; it grants nothing. */
  status(trade: BoundSolanaTrade): Promise<CoreResult<SolanaReplayStatus>> {
    if (!isBoundSolanaTrade(trade)) return this.#run(() => failLocal('INVALID_INPUT'));
    const termsHash = ownProp(trade, 'termsHash');
    if (typeof termsHash !== 'string') return this.#run(() => failLocal('INVALID_INPUT'));
    return this.#run(state => {
      let entry: Entry | undefined;
      for (let i = 0; i < state.acceptances.length; i++) {
        if (state.acceptances[i]!.termsHash === termsHash) { entry = state.acceptances[i]!; break; }
      }
      let tombstoned = false;
      for (let i = 0; i < state.tombstones.length; i++) {
        if (state.tombstones[i]!.termsHash === termsHash) { tombstoned = true; break; }
      }
      const view = objectCreate(objectProto) as Record<string, unknown>;
      def(view, 'tombstoned', tombstoned);
      def(view, 'seller', entry !== undefined && entry.seller !== null);
      def(view, 'buyer', entry !== undefined && entry.buyer !== null);
      const out = objectCreate(null) as Record<string, unknown>;
      out.changed = false;
      out.result = objectFreeze(view);
      return out as { result: SolanaReplayStatus; changed: boolean };
    });
  }
  dispose(): void { this.#closed = true; this.#lease.dispose(); }
}
