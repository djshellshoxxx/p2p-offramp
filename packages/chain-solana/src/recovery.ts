/**
 * Portable recovery for the original funded escrow (documented in the Solana RECOVERY.md). A self-contained document
 * (`p2p-offramp/solana-escrow-recovery/v1`) holds only public data: network and deployment identity, the G16 terms
 * with their bytes and hash, the escrow and vault PDAs, the two role keys and the asset. It holds no key, seed,
 * signature, wallet data or private agreement content (only its hash, which is part of the terms).
 *
 * `parseRecoveryDocument` recomputes every derived value. `recoveryRegistry` turns the document into a one-network
 * registry view, so the ordinary finalized reader (genesis, immutable program, ProgramData pin, Clock) checks the
 * chain without the app's registry. `recoveryExits` lists the exits a fresh finalized snapshot allows, and
 * `buildRecoveryMessage` plans and compiles the chosen exit with the same C-L2 rules as the client.
 */
import { encodeSolanaTerms, type SolanaTermsInput } from '../../domain/index.ts';
import type {
  AssetV1, CoreError, CoreErrorCode, CoreResult, DeploymentV1, NetworkV1, RecoveryAction, TradeBinding,
} from '../../schemas/index.ts';
import { sha256 } from '@noble/hashes/sha2.js';
import { escrowAddress, programDataAddress, vaultAddress } from './address.ts';
import { bindSolanaTrade, isBoundSolanaTrade, type BoundSolanaTrade, type SolanaRegistryView } from './bind.ts';
import { SolanaFailure } from './codec.ts';
import { encodeBase64, unsignedTransaction } from './message.ts';
import {
  compilePlan, isTrustedSnapshot, planPayout, planRefund, planRelease, type PayoutOptions, type SolanaMargins,
  type SolanaMessagePlan, type SolanaRole,
} from './plan.ts';
import type { SolanaEscrowSnapshot } from './reader.ts';

export const SOLANA_RECOVERY_FORMAT = 'p2p-offramp/solana-escrow-recovery/v1';
export type RecoveryExit = 'release' | 'refund' | 'payout';
export interface SolanaRecoveryDocument {
  readonly format: typeof SOLANA_RECOVERY_FORMAT;
  readonly network: {
    readonly networkId: string; readonly environment: NetworkV1['environment']; readonly genesisHash: string;
    readonly deploymentId: string; readonly programId: string; readonly programDataAddress: string;
    readonly programDataSha256: string; readonly artifactSha256: string;
  };
  readonly terms: SolanaTermsInput; readonly termsBytesBase64: string; readonly termsHash: string;
  readonly escrow: { readonly address: string; readonly bump: number };
  readonly vault: { readonly address: string; readonly bump: number } | null;
  readonly roles: { readonly seller: string; readonly buyer: string };
  readonly asset: {
    readonly id: string; readonly kind: 'native' | 'spl'; readonly mint: string | null; readonly decimals: number;
  };
}
export interface RecoveryExitState {
  readonly exit: RecoveryExit; readonly roles: readonly SolanaRole[]; readonly open: boolean;
  readonly reason: 'open' | 'not-funded' | 'deadline-margin' | 'before-deadline' | 'not-terminal' | 'paid-out' |
    'vault-frozen' | 'rent-shortfall' | 'rent-unknown';
}
export interface RecoveryExits {
  readonly state: SolanaEscrowSnapshot['observation']['state']; readonly paidOut: boolean;
  readonly chainTimeSeconds: string; readonly deadlineSeconds: string; readonly exits: readonly RecoveryExitState[];
}

const NativeArray = Array;
const NativeBigInt = BigInt;
const NativeNumber = Number;
const NativeUint8Array = Uint8Array;
const NativeWeakMap = WeakMap;
const arrayIsArray = Array.isArray;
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
const stringValueOf = String.prototype.valueOf;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const solanaFailureProto = SolanaFailure.prototype;
const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype);
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get!;
const cryptoGlobal = globalThis.crypto;
const getRandomValuesFn = cryptoGlobal && typeof cryptoGlobal.getRandomValues === 'function'
  ? cryptoGlobal.getRandomValues.bind(cryptoGlobal)
  : null;

const U64_MAX = (1n << 64n) - 1n;
const MAX_RELEASE_MARGIN = 604_800n;
const HEX = '0123456789abcdef';
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < BASE58.length; i++) table[BASE58.charCodeAt(i)] = i;
  return table;
})();
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_MAP = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < BASE64.length; i++) table[BASE64.charCodeAt(i)] = i;
  return table;
})();

const OWNED_FAILURES = new NativeWeakMap<object, CoreErrorCode>();
let diagnosticSequence = 0n;

const DOC_FIELDS = objectFreeze([
  'format', 'network', 'terms', 'termsBytesBase64', 'termsHash', 'escrow', 'vault', 'roles', 'asset',
]);
const NETWORK_FIELDS = objectFreeze([
  'networkId', 'environment', 'genesisHash', 'deploymentId', 'programId', 'programDataAddress',
  'programDataSha256', 'artifactSha256',
]);
const TERMS_KEYS = objectFreeze([
  'acceptBeforeSeconds', 'amountBaseUnits', 'assetKind', 'buyer', 'capabilitiesHash', 'escrowExpirySeconds',
  'genesisHash', 'mint', 'orderId', 'privateAgreementHash', 'programId', 'revision', 'seller', 'sellerNonce',
  'tokenProgram',
]);
const PDA_FIELDS = objectFreeze(['address', 'bump']);
const ROLE_FIELDS = objectFreeze(['seller', 'buyer']);
const ASSET_FIELDS = objectFreeze(['id', 'kind', 'mint', 'decimals']);
const MARGIN_FIELDS = objectFreeze(['submitMarginSeconds', 'releaseMarginSeconds']);
const EMPTY_ENDPOINTS = objectFreeze(new NativeArray<string>(0));

function def(target: object, key: PropertyKey, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = false;
  desc.configurable = false;
  objectDefineProperty(target, key, desc);
}

function ownProp(target: object, key: PropertyKey): unknown {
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

function ownFailureCode(error: unknown, fallback: CoreErrorCode): CoreErrorCode {
  if (typeof error !== 'object' || error === null) return fallback;
  const owned = reflectApply(weakMapGet, OWNED_FAILURES, [error]) as CoreErrorCode | undefined;
  return owned !== undefined ? owned : fallback;
}

function createOperationIdLocal(): string {
  const bytes = new NativeUint8Array(16);
  try {
    if (getRandomValuesFn) {
      getRandomValuesFn(bytes);
      let out = '';
      for (let i = 0; i < 16; i++) {
        const b = bytes[i]!;
        out += HEX[(b >> 4) & 0x0f]! + HEX[b & 0x0f]!;
      }
      return out;
    }
  } catch {
    // Fall through to monotonic sequence fallback.
  } finally {
    for (let i = 0; i < 16; i++) bytes[i] = 0;
  }
  diagnosticSequence = (diagnosticSequence + 1n) & U64_MAX;
  let tail = '';
  for (let shift = 60n; shift >= 0n; shift -= 4n) {
    tail += HEX[NativeNumber((diagnosticSequence >> shift) & 0x0fn)]!;
  }
  return '0000000000000000' + tail;
}

function errorMeta(code: CoreErrorCode): {
  readonly code: CoreErrorCode; readonly action: RecoveryAction; readonly retryable: boolean; readonly key: string;
} {
  const m = (c: CoreErrorCode, action: RecoveryAction, retryable: boolean, key: string) => {
    const out = objectCreate(null) as Record<string, unknown>;
    out.code = c;
    out.action = action;
    out.retryable = retryable;
    out.key = key;
    return out as unknown as {
      readonly code: CoreErrorCode; readonly action: RecoveryAction; readonly retryable: boolean; readonly key: string;
    };
  };
  switch (code) {
    case 'INVALID_INPUT': return m(code, 'edit-input', false, 'core.error.invalid_input');
    case 'UNSUPPORTED_VERSION': return m(code, 'export', false, 'core.error.unsupported_version');
    case 'UNSUPPORTED_PROVIDER': return m(code, 'change-provider', false, 'core.error.unsupported_provider');
    case 'WRONG_CHAIN': return m(code, 'reconnect', false, 'core.error.wrong_chain');
    case 'UNAUTHORIZED': return m(code, 'reconnect', false, 'core.error.unauthorized');
    case 'USER_REJECTED': return m(code, 'none', false, 'core.error.user_rejected');
    case 'LOCKED': return m(code, 'unlock', false, 'core.error.locked');
    case 'CONFLICT': return m(code, 'reload', false, 'core.error.conflict');
    case 'UNAVAILABLE': return m(code, 'change-provider', true, 'core.error.unavailable');
    case 'TIMEOUT': return m(code, 'change-provider', true, 'core.error.timeout');
    case 'CANCELLED': return m(code, 'none', false, 'core.error.cancelled');
    case 'LIMIT_EXCEEDED': return m(code, 'none', false, 'core.error.limit_exceeded');
    case 'INTEGRITY_FAILURE': return m(code, 'change-provider', false, 'core.error.integrity_failure');
    case 'BROADCAST_UNKNOWN': return m(code, 'reconcile', false, 'core.error.broadcast_unknown');
    case 'EXPIRED': return m(code, 'edit-input', false, 'core.error.expired');
    default: return m('INVALID_INPUT', 'edit-input', false, 'core.error.invalid_input');
  }
}

function createReadOnlyError(code: CoreErrorCode): CoreError {
  const info = errorMeta(code);
  const err = objectCreate(objectProto) as Record<string, unknown>;
  def(err, 'code', info.code);
  def(err, 'retryable', info.retryable);
  def(err, 'action', info.action);
  def(err, 'correlationId', createOperationIdLocal());
  def(err, 'messageKey', info.key);
  return objectFreeze(err) as unknown as CoreError;
}

function failure(error: unknown): CoreResult<never> {
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'ok', false);
  def(out, 'error', createReadOnlyError(ownFailureCode(error, 'INVALID_INPUT')));
  return out as unknown as CoreResult<never>;
}

function result<T>(work: () => T): CoreResult<T> {
  try {
    const out = objectCreate(objectProto) as Record<string, unknown>;
    def(out, 'ok', true);
    def(out, 'value', work());
    return out as unknown as CoreResult<T>;
  } catch (error) {
    return failure(error);
  }
}

function value<T>(built: CoreResult<T>): T {
  if (ownProp(built, 'ok') === true) return ownProp(built, 'value') as T;
  const err = ownProp(built, 'error');
  const code = typeof err === 'object' && err !== null ? ownProp(err, 'code') : undefined;
  return failLocal(typeof code === 'string' ? code as CoreErrorCode : 'INVALID_INPUT');
}

function exactDataLocal(input: unknown, fields: readonly string[], code: CoreErrorCode): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || arrayIsArray(input)) return failLocal(code);
    if (isTypedArray(input) || isBoxedString(input)) return failLocal(code);
    const proto: unknown = objectGetPrototypeOf(input);
    if (proto !== objectProto && proto !== null) return failLocal(code);
    const expected = objectCreate(null) as Record<string, true>;
    for (let i = 0; i < fields.length; i++) expected[fields[i]!] = true;
    if (expected['0'] !== true && objectHasOwn(input, '0')) return failLocal(code);
    if (expected['length'] !== true && objectHasOwn(input, 'length')) return failLocal(code);
    const copy = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]!;
      const desc = objectGetOwnPropertyDescriptor(input, f);
      if (!isOwnEnumData(desc)) return failLocal(code);
      def(copy, f, desc.value);
    }
    const keys = reflectOwnKeys(input);
    if (keys.length !== fields.length) return failLocal(code);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (typeof k !== 'string' || expected[k] !== true) return failLocal(code);
    }
    return copy;
  } catch { return failLocal(code); }
}

function registryId(input: unknown): string {
  if (typeof input !== 'string' || input.length < 1 || input.length > 64) return failLocal('INVALID_INPUT');
  const first = reflectApply(stringCharCodeAt, input, [0]) as number;
  const firstOk = (first >= 65 && first <= 90) || (first >= 97 && first <= 122) || (first >= 48 && first <= 57);
  if (!firstOk) return failLocal('INVALID_INPUT');
  let prevDot = false;
  for (let i = 1; i < input.length; i++) {
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    const ok = (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) ||
      ch === 46 || ch === 95 || ch === 45;
    if (!ok) return failLocal('INVALID_INPUT');
    if (ch === 46) {
      if (prevDot) return failLocal('INVALID_INPUT');
      prevDot = true;
    } else {
      prevDot = false;
    }
  }
  return input;
}

function assertHex64(input: unknown): string {
  if (typeof input !== 'string' || input.length !== 64) return failLocal('INVALID_INPUT');
  for (let i = 0; i < 64; i++) {
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((ch >= 48 && ch <= 57) || (ch >= 97 && ch <= 102))) return failLocal('INVALID_INPUT');
  }
  return input;
}

function encodeBase58Local(bytes: Uint8Array): string {
  let num = 0n;
  for (let i = 0; i < 32; i++) num = (num << 8n) | NativeBigInt(bytes[i]!);
  let out = '';
  while (num > 0n) {
    out = BASE58[NativeNumber(num % 58n)]! + out;
    num /= 58n;
  }
  let prefix = '';
  for (let i = 0; i < 32 && bytes[i] === 0; i++) prefix += '1';
  return prefix + out;
}

function canonicalKeyLocal(input: unknown, code: CoreErrorCode): string {
  if (typeof input !== 'string' || input.length < 32 || input.length > 44) return failLocal(code);
  let num = 0n;
  let leading = 0;
  let inPrefix = true;
  for (let i = 0; i < input.length; i++) {
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (ch >= 128) return failLocal(code);
    const digit = BASE58_MAP[ch]!;
    if (digit < 0) return failLocal(code);
    if (inPrefix && digit === 0) leading++;
    else inPrefix = false;
    num = num * 58n + NativeBigInt(digit);
  }
  const body = new NativeUint8Array(32);
  let bodyLen = 0;
  for (let rest = num; rest > 0n; rest >>= 8n) {
    if (bodyLen >= 32) return failLocal(code);
    body[bodyLen++] = NativeNumber(rest & 0xffn);
  }
  if (leading + bodyLen !== 32) return failLocal(code);
  const out = new NativeUint8Array(32);
  for (let i = 0; i < bodyLen; i++) out[leading + i] = body[bodyLen - 1 - i]!;
  if (encodeBase58Local(out) !== input) return failLocal(code);
  return input;
}

function decodeBase64Local(input: unknown, maxBytes: number): Uint8Array {
  const rem = maxBytes % 3;
  const maxChars = ((maxBytes - rem) / 3 + (rem === 0 ? 0 : 1)) * 4;
  if (typeof input !== 'string' || input.length === 0 || input.length > maxChars || (input.length & 3) !== 0) {
    return failLocal('INVALID_INPUT');
  }
  const len = input.length;
  let pad = 0;
  if (reflectApply(stringCharCodeAt, input, [len - 1]) === 61) pad++;
  if (reflectApply(stringCharCodeAt, input, [len - 2]) === 61) pad++;
  if (pad === 1 && reflectApply(stringCharCodeAt, input, [len - 2]) === 61) return failLocal('INVALID_INPUT');
  const outLen = (len >> 2) * 3 - pad;
  if (outLen <= 0 || outLen > maxBytes) return failLocal('INVALID_INPUT');
  const out = new NativeUint8Array(outLen);
  let o = 0;
  const fullGroups = pad > 0 ? len - 4 : len;
  for (let i = 0; i < fullGroups; i += 4) {
    const c0 = reflectApply(stringCharCodeAt, input, [i]) as number;
    const c1 = reflectApply(stringCharCodeAt, input, [i + 1]) as number;
    const c2 = reflectApply(stringCharCodeAt, input, [i + 2]) as number;
    const c3 = reflectApply(stringCharCodeAt, input, [i + 3]) as number;
    if (c0 >= 128 || c1 >= 128 || c2 >= 128 || c3 >= 128) return failLocal('INVALID_INPUT');
    const v0 = BASE64_MAP[c0]!;
    const v1 = BASE64_MAP[c1]!;
    const v2 = BASE64_MAP[c2]!;
    const v3 = BASE64_MAP[c3]!;
    if ((v0 | v1 | v2 | v3) < 0) return failLocal('INVALID_INPUT');
    const n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[o++] = (n >> 16) & 0xff;
    out[o++] = (n >> 8) & 0xff;
    out[o++] = n & 0xff;
  }
  if (pad > 0) {
    const i = len - 4;
    const c0 = reflectApply(stringCharCodeAt, input, [i]) as number;
    const c1 = reflectApply(stringCharCodeAt, input, [i + 1]) as number;
    if (c0 >= 128 || c1 >= 128) return failLocal('INVALID_INPUT');
    const v0 = BASE64_MAP[c0]!;
    const v1 = BASE64_MAP[c1]!;
    if ((v0 | v1) < 0) return failLocal('INVALID_INPUT');
    if (pad === 2) {
      if ((v1 & 0x0f) !== 0) return failLocal('INVALID_INPUT');
      out[o++] = (v0 << 2) | (v1 >> 4);
    } else {
      const c2 = reflectApply(stringCharCodeAt, input, [i + 2]) as number;
      if (c2 >= 128) return failLocal('INVALID_INPUT');
      const v2 = BASE64_MAP[c2]!;
      if (v2 < 0 || (v2 & 0x03) !== 0) return failLocal('INVALID_INPUT');
      const n = (v0 << 12) | (v1 << 6) | v2;
      out[o++] = (n >> 10) & 0xff;
      out[o++] = (n >> 2) & 0xff;
    }
  }
  return out;
}

function equalBytesLocal(a: Uint8Array, b: Uint8Array): boolean {
  const aLen = reflectApply(typedArrayByteLengthGet, a, []) as number;
  const bLen = reflectApply(typedArrayByteLengthGet, b, []) as number;
  if (aLen !== bLen) return false;
  let diff = 0;
  for (let i = 0; i < aLen; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function hexLocal(bytes: Uint8Array): string {
  const len = reflectApply(typedArrayByteLengthGet, bytes, []) as number;
  let out = '';
  for (let i = 0; i < len; i++) {
    const b = bytes[i]!;
    out += HEX[(b >> 4) & 0x0f]! + HEX[b & 0x0f]!;
  }
  return out;
}

function decimalU64Local(input: unknown): bigint {
  if (typeof input !== 'string' || input.length < 1 || input.length > 20) return failLocal('INVALID_INPUT');
  const first = reflectApply(stringCharCodeAt, input, [0]) as number;
  if (first < 48 || first > 57) return failLocal('INVALID_INPUT');
  if (input.length > 1 && first === 48) return failLocal('INVALID_INPUT');
  let num = NativeBigInt(first - 48);
  for (let i = 1; i < input.length; i++) {
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (ch < 48 || ch > 57) return failLocal('INVALID_INPUT');
    num = num * 10n + NativeBigInt(ch - 48);
  }
  if (num > U64_MAX) return failLocal('INVALID_INPUT');
  return num;
}

function parseMarginsLocal(input: unknown): SolanaMargins {
  const raw = exactDataLocal(input, MARGIN_FIELDS, 'INVALID_INPUT');
  decimalU64Local(raw.submitMarginSeconds);
  decimalU64Local(raw.releaseMarginSeconds);
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'submitMarginSeconds', raw.submitMarginSeconds);
  def(out, 'releaseMarginSeconds', raw.releaseMarginSeconds);
  return objectFreeze(out) as unknown as SolanaMargins;
}

function pda(input: unknown): { readonly address: string; readonly bump: number } {
  const raw = exactDataLocal(input, PDA_FIELDS, 'INVALID_INPUT');
  if (typeof raw.bump !== 'number' || !numberIsSafeInteger(raw.bump) || raw.bump < 0 || raw.bump > 255) {
    return failLocal('INVALID_INPUT');
  }
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'address', canonicalKeyLocal(raw.address, 'INVALID_INPUT'));
  def(out, 'bump', raw.bump);
  return objectFreeze(out) as unknown as { readonly address: string; readonly bump: number };
}

/** Document for a bound trade, written when the trade is funded (or any time after). */
export function createRecoveryDocument(trade: BoundSolanaTrade): CoreResult<SolanaRecoveryDocument> {
  return result(() => {
    if (!isBoundSolanaTrade(trade)) return failLocal('INVALID_INPUT');
    const deployment = ownProp(trade, 'deployment') as DeploymentV1;
    const runtime = ownProp(deployment, 'runtime') as DeploymentV1['runtime'];
    if (ownProp(runtime, 'kind') !== 'solana-program') return failLocal('UNSUPPORTED_PROVIDER');
    const tradeTerms = ownProp(trade, 'terms') as SolanaTermsInput;
    const terms = objectCreate(objectProto) as Record<string, unknown>;
    for (let i = 0; i < TERMS_KEYS.length; i++) {
      const k = TERMS_KEYS[i]!;
      def(terms, k, ownProp(tradeTerms, k));
    }
    const networkObj = ownProp(trade, 'network') as NetworkV1;
    const net = objectCreate(objectProto) as Record<string, unknown>;
    def(net, 'networkId', ownProp(networkObj, 'id'));
    def(net, 'environment', ownProp(networkObj, 'environment'));
    def(net, 'genesisHash', ownProp(networkObj, 'genesisHash'));
    def(net, 'deploymentId', ownProp(deployment, 'id'));
    def(net, 'programId', ownProp(deployment, 'address'));
    def(net, 'programDataAddress', ownProp(trade, 'programDataAddress'));
    def(net, 'programDataSha256', ownProp(runtime, 'programDataSha256'));
    def(net, 'artifactSha256', ownProp(deployment, 'artifactSha256'));
    const tradeEscrow = ownProp(trade, 'escrow') as { readonly address: string; readonly bump: number };
    const escrow = objectCreate(objectProto) as Record<string, unknown>;
    def(escrow, 'address', ownProp(tradeEscrow, 'address'));
    def(escrow, 'bump', ownProp(tradeEscrow, 'bump'));
    const tradeVault = ownProp(trade, 'vault') as { readonly address: string; readonly bump: number } | null;
    let vault: unknown = null;
    if (tradeVault !== null) {
      const v = objectCreate(objectProto) as Record<string, unknown>;
      def(v, 'address', ownProp(tradeVault, 'address'));
      def(v, 'bump', ownProp(tradeVault, 'bump'));
      vault = v;
    }
    const roles = objectCreate(objectProto) as Record<string, unknown>;
    def(roles, 'seller', ownProp(tradeTerms, 'seller'));
    def(roles, 'buyer', ownProp(tradeTerms, 'buyer'));
    const tradeAsset = ownProp(trade, 'asset') as AssetV1;
    const asset = objectCreate(objectProto) as Record<string, unknown>;
    def(asset, 'id', ownProp(tradeAsset, 'id'));
    def(asset, 'kind', ownProp(tradeTerms, 'assetKind'));
    def(asset, 'mint', ownProp(tradeTerms, 'mint'));
    def(asset, 'decimals', ownProp(tradeAsset, 'decimals'));
    const doc = objectCreate(objectProto) as Record<string, unknown>;
    def(doc, 'format', SOLANA_RECOVERY_FORMAT);
    def(doc, 'network', net);
    def(doc, 'terms', terms);
    def(doc, 'termsBytesBase64', encodeBase64(encodeSolanaTerms(tradeTerms)));
    def(doc, 'termsHash', ownProp(trade, 'termsHash'));
    def(doc, 'escrow', escrow);
    def(doc, 'vault', vault);
    def(doc, 'roles', roles);
    def(doc, 'asset', asset);
    return parseRecoveryDocument(doc);
  });
}

/** Strict parse; every derived field (terms bytes, hash, PDAs, ProgramData address, roles, asset) is recomputed. */
export function parseRecoveryDocument(input: unknown): SolanaRecoveryDocument {
  const raw = exactDataLocal(input, DOC_FIELDS, 'INVALID_INPUT');
  if (raw.format !== SOLANA_RECOVERY_FORMAT) return failLocal('UNSUPPORTED_VERSION');
  const net = exactDataLocal(raw.network, NETWORK_FIELDS, 'INVALID_INPUT');
  const env = net.environment;
  if (env !== 'local' && env !== 'testnet' && env !== 'mainnet') return failLocal('INVALID_INPUT');
  const networkObj = objectCreate(objectProto) as Record<string, unknown>;
  def(networkObj, 'networkId', registryId(net.networkId));
  def(networkObj, 'environment', env);
  def(networkObj, 'genesisHash', canonicalKeyLocal(net.genesisHash, 'INVALID_INPUT'));
  def(networkObj, 'deploymentId', registryId(net.deploymentId));
  def(networkObj, 'programId', canonicalKeyLocal(net.programId, 'INVALID_INPUT'));
  def(networkObj, 'programDataAddress', canonicalKeyLocal(net.programDataAddress, 'INVALID_INPUT'));
  def(networkObj, 'programDataSha256', assertHex64(net.programDataSha256));
  def(networkObj, 'artifactSha256', assertHex64(net.artifactSha256));
  const network = objectFreeze(networkObj) as unknown as SolanaRecoveryDocument['network'];

  const termsRaw = exactDataLocal(raw.terms, TERMS_KEYS, 'INVALID_INPUT');
  const termsObj = objectCreate(objectProto) as Record<string, unknown>;
  for (let i = 0; i < TERMS_KEYS.length; i++) {
    const k = TERMS_KEYS[i]!;
    def(termsObj, k, termsRaw[k]);
  }
  const terms = objectFreeze(termsObj) as unknown as SolanaTermsInput;

  let bytes: Uint8Array;
  try { bytes = encodeSolanaTerms(terms); } catch { return failLocal('INVALID_INPUT'); }
  const stored = decodeBase64Local(raw.termsBytesBase64, 1024);
  if (!equalBytesLocal(stored, bytes) || raw.termsHash !== hexLocal(sha256(bytes))) {
    return failLocal('INTEGRITY_FAILURE');
  }

  const escrow = pda(raw.escrow);
  const vault = raw.vault === null ? null : pda(raw.vault);
  const rolesRaw = exactDataLocal(raw.roles, ROLE_FIELDS, 'INVALID_INPUT');
  const assetRaw = exactDataLocal(raw.asset, ASSET_FIELDS, 'INVALID_INPUT');
  const programId = ownProp(network, 'programId') as string;
  const genesisHash = ownProp(network, 'genesisHash') as string;
  const programDataAddr = ownProp(network, 'programDataAddress') as string;
  const seller = ownProp(terms, 'seller') as string;
  const buyer = ownProp(terms, 'buyer') as string;
  const sellerNonce = ownProp(terms, 'sellerNonce') as string;
  const assetKind = ownProp(terms, 'assetKind') as 'native' | 'spl';
  const mint = ownProp(terms, 'mint') as string | null;
  const derived = escrowAddress(programId, seller, sellerNonce);
  const derivedVault = assetKind === 'spl' ? vaultAddress(programId, derived.address) : null;
  if (
    ownProp(terms, 'genesisHash') !== genesisHash ||
    ownProp(terms, 'programId') !== programId ||
    programDataAddress(programId).address !== programDataAddr ||
    derived.address !== ownProp(escrow, 'address') ||
    derived.bump !== ownProp(escrow, 'bump') ||
    (vault === null) !== (derivedVault === null) ||
    (vault !== null && (ownProp(vault, 'address') !== derivedVault!.address ||
      ownProp(vault, 'bump') !== derivedVault!.bump)) ||
    rolesRaw.seller !== seller ||
    rolesRaw.buyer !== buyer ||
    assetRaw.kind !== assetKind ||
    assetRaw.mint !== mint ||
    typeof assetRaw.decimals !== 'number' ||
    !numberIsSafeInteger(assetRaw.decimals) ||
    assetRaw.decimals < 0 ||
    assetRaw.decimals > 18
  ) {
    return failLocal('INTEGRITY_FAILURE');
  }
  const assetId = registryId(assetRaw.id);
  const rolesObj = objectCreate(objectProto) as Record<string, unknown>;
  def(rolesObj, 'seller', seller);
  def(rolesObj, 'buyer', buyer);
  const assetObj = objectCreate(objectProto) as Record<string, unknown>;
  def(assetObj, 'id', assetId);
  def(assetObj, 'kind', assetKind);
  def(assetObj, 'mint', mint);
  def(assetObj, 'decimals', assetRaw.decimals);
  const docOut = objectCreate(objectProto) as Record<string, unknown>;
  def(docOut, 'format', SOLANA_RECOVERY_FORMAT);
  def(docOut, 'network', network);
  def(docOut, 'terms', terms);
  def(docOut, 'termsBytesBase64', raw.termsBytesBase64);
  def(docOut, 'termsHash', raw.termsHash);
  def(docOut, 'escrow', escrow);
  def(docOut, 'vault', vault);
  def(docOut, 'roles', objectFreeze(rolesObj));
  def(docOut, 'asset', objectFreeze(assetObj));
  return objectFreeze(docOut) as unknown as SolanaRecoveryDocument;
}

/** One-network, one-deployment registry view built from the document alone (no endpoints: the user brings an RPC). */
export function recoveryRegistry(document: SolanaRecoveryDocument): SolanaRegistryView {
  const doc = parseRecoveryDocument(document);
  const docNet = ownProp(doc, 'network') as SolanaRecoveryDocument['network'];
  const docAsset = ownProp(doc, 'asset') as SolanaRecoveryDocument['asset'];
  const assetId = ownProp(docAsset, 'id') as string;
  const networkId = ownProp(docNet, 'networkId') as string;
  const deploymentId = ownProp(docNet, 'deploymentId') as string;
  const genesisHash = ownProp(docNet, 'genesisHash') as string;

  const assetObj = objectCreate(objectProto) as Record<string, unknown>;
  def(assetObj, 'id', assetId);
  def(assetObj, 'kind', ownProp(docAsset, 'kind'));
  def(assetObj, 'address', ownProp(docAsset, 'mint'));
  def(assetObj, 'decimals', ownProp(docAsset, 'decimals'));
  def(assetObj, 'transferPolicy', 'exact-transfer');
  const asset = objectFreeze(assetObj) as unknown as AssetV1;

  const runtimeObj = objectCreate(objectProto) as Record<string, unknown>;
  def(runtimeObj, 'kind', 'solana-program');
  def(runtimeObj, 'programDataSha256', ownProp(docNet, 'programDataSha256'));
  def(runtimeObj, 'upgradeAuthority', null);
  const supportedAssetIds = new NativeArray<string>(1);
  def(supportedAssetIds, 0, assetId);
  const deploymentObj = objectCreate(objectProto) as Record<string, unknown>;
  def(deploymentObj, 'id', deploymentId);
  def(deploymentObj, 'address', ownProp(docNet, 'programId'));
  def(deploymentObj, 'protocolVersion', 1);
  def(deploymentObj, 'artifactSha256', ownProp(docNet, 'artifactSha256'));
  def(deploymentObj, 'runtime', objectFreeze(runtimeObj));
  def(deploymentObj, 'supportedAssetIds', objectFreeze(supportedAssetIds));
  const deployment = objectFreeze(deploymentObj) as unknown as DeploymentV1;

  const finalityObj = objectCreate(objectProto) as Record<string, unknown>;
  def(finalityObj, 'kind', 'solana-commitment');
  def(finalityObj, 'commitment', 'finalized');
  const assets = new NativeArray<AssetV1>(1);
  def(assets, 0, asset);
  const deployments = new NativeArray<DeploymentV1>(1);
  def(deployments, 0, deployment);
  const networkObj = objectCreate(objectProto) as Record<string, unknown>;
  def(networkObj, 'id', networkId);
  def(networkObj, 'chain', 'solana');
  def(networkObj, 'chainIdentity', genesisHash);
  def(networkObj, 'genesisHash', genesisHash);
  def(networkObj, 'endpoints', EMPTY_ENDPOINTS);
  def(networkObj, 'finality', objectFreeze(finalityObj));
  def(networkObj, 'assets', objectFreeze(assets));
  def(networkObj, 'deployments', objectFreeze(deployments));
  def(networkObj, 'environment', ownProp(docNet, 'environment'));
  const network = objectFreeze(networkObj) as unknown as NetworkV1;

  const view = objectCreate(objectProto) as Record<string, unknown>;
  def(view, 'network', (id: string) => (id === networkId ? network : null));
  def(view, 'deployment', (nId: string, dId: string) =>
    (nId === networkId && dId === deploymentId ? deployment : null));
  return objectFreeze(view) as unknown as SolanaRegistryView;
}

export function recoveryBinding(document: SolanaRecoveryDocument): TradeBinding {
  const doc = parseRecoveryDocument(document);
  const docNet = ownProp(doc, 'network') as SolanaRecoveryDocument['network'];
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'chain', 'solana');
  def(out, 'networkId', ownProp(docNet, 'networkId'));
  def(out, 'deploymentId', ownProp(docNet, 'deploymentId'));
  def(out, 'tradeId', ownProp(doc, 'termsHash'));
  return objectFreeze(out) as unknown as TradeBinding;
}

/** The bound trade the reader and planner use for this document. */
export function bindRecoveryTrade(document: SolanaRecoveryDocument): CoreResult<BoundSolanaTrade> {
  try {
    const doc = parseRecoveryDocument(document);
    return bindSolanaTrade(recoveryRegistry(doc), recoveryBinding(doc), doc.terms);
  } catch (error) {
    return failure(error);
  }
}

function sameTrade(document: SolanaRecoveryDocument, trade: BoundSolanaTrade): void {
  if (!isBoundSolanaTrade(trade)) return failLocal('INVALID_INPUT');
  const tradeBinding = ownProp(trade, 'binding') as TradeBinding;
  const tradeEscrow = ownProp(trade, 'escrow') as { readonly address: string };
  const tradeDeployment = ownProp(trade, 'deployment') as DeploymentV1;
  const tradeNetwork = ownProp(trade, 'network') as NetworkV1;
  const docNet = ownProp(document, 'network') as SolanaRecoveryDocument['network'];
  const docEscrow = ownProp(document, 'escrow') as { readonly address: string };
  if (
    ownProp(tradeBinding, 'tradeId') !== ownProp(document, 'termsHash') ||
    ownProp(tradeEscrow, 'address') !== ownProp(docEscrow, 'address') ||
    ownProp(tradeDeployment, 'address') !== ownProp(docNet, 'programId') ||
    ownProp(tradeNetwork, 'genesisHash') !== ownProp(docNet, 'genesisHash')
  ) {
    return failLocal('INVALID_INPUT');
  }
}

function makeExitState(
  exitName: RecoveryExit, rolesList: readonly SolanaRole[], reason: RecoveryExitState['reason'],
): RecoveryExitState {
  const roles = new NativeArray<SolanaRole>(rolesList.length);
  for (let i = 0; i < rolesList.length; i++) def(roles, i, rolesList[i]!);
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'exit', exitName);
  def(out, 'roles', objectFreeze(roles));
  def(out, 'open', reason === 'open');
  def(out, 'reason', reason);
  return objectFreeze(out) as unknown as RecoveryExitState;
}

const SELLER_ONLY: readonly SolanaRole[] = objectFreeze(['seller']);
const SELLER_OR_BUYER: readonly SolanaRole[] = objectFreeze(['seller', 'buyer']);

/** Exits a fresh finalized snapshot allows: release (seller, before deadline - margin), refund, payout. */
export function recoveryExits(
  document: SolanaRecoveryDocument, trade: BoundSolanaTrade, snapshot: SolanaEscrowSnapshot, margins: SolanaMargins,
): CoreResult<RecoveryExits> {
  return result(() => {
    const doc = parseRecoveryDocument(document);
    sameTrade(doc, trade);
    const docEscrow = ownProp(doc, 'escrow') as { readonly address: string };
    if (!isTrustedSnapshot(snapshot) || ownProp(snapshot, 'escrowAddress') !== ownProp(docEscrow, 'address')) {
      return failLocal('INVALID_INPUT');
    }
    const obs = ownProp(snapshot, 'observation') as SolanaEscrowSnapshot['observation'];
    const binding = ownProp(obs, 'binding') as TradeBinding;
    const tradeBinding = ownProp(trade, 'binding') as TradeBinding;
    if (
      ownProp(obs, 'finality') !== 'finalized' ||
      ownProp(binding, 'chain') !== ownProp(tradeBinding, 'chain') ||
      ownProp(binding, 'tradeId') !== ownProp(tradeBinding, 'tradeId') ||
      ownProp(binding, 'networkId') !== ownProp(tradeBinding, 'networkId') ||
      ownProp(binding, 'deploymentId') !== ownProp(tradeBinding, 'deploymentId')
    ) {
      return failLocal('INVALID_INPUT');
    }
    const limits = parseMarginsLocal(margins);
    const releaseMargin = decimalU64Local(ownProp(limits, 'releaseMarginSeconds'));
    if (releaseMargin > MAX_RELEASE_MARGIN) return failLocal('INVALID_INPUT');
    const docTerms = ownProp(doc, 'terms') as SolanaTermsInput;
    const deadlineStr = ownProp(docTerms, 'escrowExpirySeconds') as string;
    const live = ownProp(snapshot, 'live') as SolanaEscrowSnapshot['live'];
    const nowStr = ownProp(live, 'timestampSeconds') as string;
    const end = decimalU64Local(deadlineStr);
    const now = decimalU64Local(nowStr);
    const releaseOpen = now + releaseMargin < end;
    const refundOpen = now >= end;
    const escrow = ownProp(snapshot, 'escrow') as SolanaEscrowSnapshot['escrow'];
    const funded = escrow !== null && ownProp(escrow, 'state') === 'funded';
    const terminal = escrow !== null && !funded;
    const custody = ownProp(snapshot, 'custody') as SolanaEscrowSnapshot['custody'];
    const blockedBy = custody !== null && typeof custody === 'object' ? ownProp(custody, 'payoutBlockedBy') : undefined;
    const payoutBlocker = arrayIsArray(blockedBy)
      ? ownProp(blockedBy, '0') as 'vault-frozen' | 'rent-shortfall' | 'rent-unknown' | undefined
      : undefined;
    const paidOut = escrow !== null && ownProp(escrow, 'paidOut') === true;
    const exits = new NativeArray<RecoveryExitState>(3);
    def(exits, 0, makeExitState('release', SELLER_ONLY,
      !funded ? 'not-funded' : releaseOpen ? 'open' : 'deadline-margin'));
    def(exits, 1, makeExitState('refund', SELLER_ONLY,
      !funded ? 'not-funded' : refundOpen ? 'open' : 'before-deadline'));
    def(exits, 2, makeExitState('payout', SELLER_OR_BUYER,
      !terminal ? 'not-terminal' : paidOut ? 'paid-out' : payoutBlocker ?? 'open'));
    const out = objectCreate(objectProto) as Record<string, unknown>;
    def(out, 'state', ownProp(obs, 'state'));
    def(out, 'paidOut', paidOut);
    def(out, 'chainTimeSeconds', nowStr);
    def(out, 'deadlineSeconds', deadlineStr);
    def(out, 'exits', objectFreeze(exits));
    return objectFreeze(out) as unknown as RecoveryExits;
  });
}

function parsePayoutOptionsLocal(input: unknown): PayoutOptions {
  let createAta = true;
  let maxRentTopUpLamports = '0';
  if (input !== undefined) {
    try {
      if (typeof input !== 'object' || input === null || arrayIsArray(input)) return failLocal('INVALID_INPUT');
      if (isTypedArray(input) || isBoxedString(input)) return failLocal('INVALID_INPUT');
      const proto: unknown = objectGetPrototypeOf(input);
      if (proto !== objectProto && proto !== null) return failLocal('INVALID_INPUT');
      if (objectHasOwn(input, '0') || objectHasOwn(input, 'length')) return failLocal('INVALID_INPUT');
      const ataDesc = objectGetOwnPropertyDescriptor(input, 'createAta');
      if (ataDesc !== undefined) {
        if (!isOwnEnumData(ataDesc)) return failLocal('INVALID_INPUT');
        if (ataDesc.value !== undefined) {
          if (typeof ataDesc.value !== 'boolean') return failLocal('INVALID_INPUT');
          createAta = ataDesc.value;
        }
      }
      const maxDesc = objectGetOwnPropertyDescriptor(input, 'maxRentTopUpLamports');
      if (maxDesc !== undefined) {
        if (!isOwnEnumData(maxDesc)) return failLocal('INVALID_INPUT');
        if (maxDesc.value !== undefined) {
          decimalU64Local(maxDesc.value);
          maxRentTopUpLamports = maxDesc.value as string;
        }
      }
      const keys = reflectOwnKeys(input);
      if (keys.length > 2) return failLocal('INVALID_INPUT');
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        if (k !== 'createAta' && k !== 'maxRentTopUpLamports') return failLocal('INVALID_INPUT');
      }
    } catch { return failLocal('INVALID_INPUT'); }
  }
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'createAta', createAta);
  def(out, 'maxRentTopUpLamports', maxRentTopUpLamports);
  return objectFreeze(out) as unknown as PayoutOptions;
}

/** Unsigned message for one exit, planned with the client's C-L2 rules against a trusted finalized snapshot. */
export function buildRecoveryMessage(
  document: SolanaRecoveryDocument, trade: BoundSolanaTrade, snapshot: SolanaEscrowSnapshot, exit: RecoveryExit,
  role: SolanaRole, margins: SolanaMargins, recentBlockhash: string, options?: PayoutOptions,
): CoreResult<{
  readonly plan: SolanaMessagePlan; readonly message: Uint8Array; readonly unsignedTransaction: Uint8Array;
}> {
  return result(() => {
    const doc = parseRecoveryDocument(document);
    sameTrade(doc, trade);
    if (exit !== 'release' && exit !== 'refund' && exit !== 'payout') return failLocal('INVALID_INPUT');
    if (role !== 'seller' && role !== 'buyer') return failLocal('INVALID_INPUT');
    const docEscrow = ownProp(doc, 'escrow') as { readonly address: string };
    if (!isTrustedSnapshot(snapshot) || ownProp(snapshot, 'escrowAddress') !== ownProp(docEscrow, 'address')) {
      return failLocal('INVALID_INPUT');
    }
    const obs = ownProp(snapshot, 'observation') as SolanaEscrowSnapshot['observation'];
    const binding = ownProp(obs, 'binding') as TradeBinding;
    const tradeBinding = ownProp(trade, 'binding') as TradeBinding;
    if (
      ownProp(obs, 'finality') !== 'finalized' ||
      ownProp(binding, 'chain') !== ownProp(tradeBinding, 'chain') ||
      ownProp(binding, 'tradeId') !== ownProp(tradeBinding, 'tradeId') ||
      ownProp(binding, 'networkId') !== ownProp(tradeBinding, 'networkId') ||
      ownProp(binding, 'deploymentId') !== ownProp(tradeBinding, 'deploymentId')
    ) {
      return failLocal('INVALID_INPUT');
    }
    const blockhash = canonicalKeyLocal(recentBlockhash, 'INVALID_INPUT');
    const cleanMargins = exit === 'release' || exit === 'refund' ? parseMarginsLocal(margins) : margins;
    if ((exit === 'release' || exit === 'refund') && role !== 'seller') return failLocal('UNAUTHORIZED');
    const cleanOptions = exit === 'payout' ? parsePayoutOptionsLocal(options) : undefined;
    const plan = value(
      exit === 'release'
        ? planRelease(trade, snapshot, role, cleanMargins)
        : exit === 'refund'
          ? planRefund(trade, snapshot, role, cleanMargins)
          : planPayout(trade, snapshot, role, cleanOptions),
    );
    const message = compilePlan(plan, blockhash);
    const out = objectCreate(objectProto) as Record<string, unknown>;
    def(out, 'plan', plan);
    def(out, 'message', message);
    def(out, 'unsignedTransaction', unsignedTransaction(message));
    return objectFreeze(out) as unknown as {
      readonly plan: SolanaMessagePlan; readonly message: Uint8Array; readonly unsignedTransaction: Uint8Array;
    };
  });
}
