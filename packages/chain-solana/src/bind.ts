/** Binds a G08 trade binding and G16 Solana terms to one registry deployment. Pure: no RPC. */
import { sha256 } from '@noble/hashes/sha2.js';
import type { SolanaTermsInput } from '../../domain/index.ts';
import type {
  AssetV1, CoreError, CoreErrorCode, CoreResult, DeploymentV1, NetworkV1, RecoveryAction, TradeBinding,
} from '../../schemas/index.ts';
import {
  LOADER_V3_ID, SYSTEM_PROGRAM_ID, SPL_PROGRAM_ID, WRAPPED_SOL_MINTS, type ProgramAddress,
} from './address.ts';
import { SolanaFailure, U64_MAX } from './codec.ts';

export interface SolanaRegistryView {
  network(id: string): NetworkV1 | null;
  deployment(networkId: string, deploymentId: string): DeploymentV1 | null;
}
export interface BoundSolanaTrade {
  readonly binding: TradeBinding; readonly terms: SolanaTermsInput; readonly termsHash: string;
  readonly network: NetworkV1; readonly deployment: DeploymentV1; readonly asset: AssetV1;
  readonly programDataAddress: string; readonly escrow: ProgramAddress; readonly vault: ProgramAddress | null;
}
export interface SolanaDeploymentRef {
  readonly network: NetworkV1; readonly deployment: DeploymentV1; readonly programDataAddress: string;
}

const NativeUint8Array = Uint8Array;
const NativeArray = Array;
const NativeBigInt = BigInt;
const NativeNumber = Number;
const NativeWeakSet = WeakSet;
const NativeWeakMap = WeakMap;
const nativeStructuredClone = structuredClone;
const uint8Proto = NativeUint8Array.prototype;
const arrayProto = NativeArray.prototype;
const objectProto = Object.prototype;
const solanaFailureProto = SolanaFailure.prototype;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = NativeArray.isArray;
const numberIsFinite = NativeNumber.isFinite;
const numberIsSafeInteger = NativeNumber.isSafeInteger;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringValueOf = String.prototype.valueOf;
const weakSetHas = NativeWeakSet.prototype.has;
const weakSetAdd = NativeWeakSet.prototype.add;
const weakMapGet = NativeWeakMap.prototype.get;
const weakMapSet = NativeWeakMap.prototype.set;
const typedArrayProto = objectGetPrototypeOf(uint8Proto) as object;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get!;
const nativeCrypto = globalThis.crypto;
const cryptoGetRandomValues = nativeCrypto ? nativeCrypto.getRandomValues : undefined;
let diagnosticSequence = 0n;

const TERMS_KEYS = objectFreeze(['acceptBeforeSeconds', 'amountBaseUnits', 'assetKind', 'buyer', 'capabilitiesHash',
  'escrowExpirySeconds', 'genesisHash', 'mint', 'orderId', 'privateAgreementHash', 'programId', 'revision', 'seller',
  'sellerNonce', 'tokenProgram']);
const BINDING_KEYS = objectFreeze(['chain', 'networkId', 'deploymentId', 'tradeId']);
const MAX_SAFE_LAMPORTS = NativeBigInt(NativeNumber.MAX_SAFE_INTEGER);
const WSOL_SPL = WRAPPED_SOL_MINTS[0]!;
const WSOL_2022 = WRAPPED_SOL_MINTS[1]!;

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Int8Array(128).fill(-1);
for (let i = 0; i < 58; i++) BASE58_MAP[reflectApply(stringCharCodeAt, BASE58, [i]) as number] = i;
const HEX = '0123456789abcdef';

const P = (1n << 255n) - 19n;
function modPow(base: bigint, exponent: bigint): bigint {
  let acc = 1n, factor = base % P;
  for (let rest = exponent; rest > 0n; rest >>= 1n) {
    if (rest & 1n) acc = acc * factor % P;
    factor = factor * factor % P;
  }
  return acc;
}
const D = (P - 121665n) * modPow(121666n, P - 2n) % P;
const utf8 = new TextEncoder();
const ESCROW_SEED = utf8.encode('p2p-offramp-escrow-v1');
const VAULT_SEED = utf8.encode('p2p-offramp-vault-v1');
const PDA_MARKER = utf8.encode('ProgramDerivedAddress');
const SOLANA_TERMS_PREFIX = utf8.encode('p2p-offramp/solana/basic/v1');

/** Only objects produced here carry the brand; builders refuse structurally identical copies. */
const BOUND = new NativeWeakSet<object>();
const OWNED_FAILURES = new NativeWeakMap<object, CoreErrorCode>();
export const isBoundSolanaTrade = (value: unknown): value is BoundSolanaTrade =>
  typeof value === 'object' && value !== null && (reflectApply(weakSetHas, BOUND, [value]) as boolean);

function def(target: object, key: PropertyKey, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

function ownProp(obj: object, key: string): unknown {
  return objectHasOwn(obj, key) ? (obj as Record<string, unknown>)[key] : undefined;
}

function failLocal(code: CoreErrorCode = 'INTEGRITY_FAILURE'): never {
  const err = objectCreate(solanaFailureProto) as Record<string, unknown>;
  def(err, 'name', 'SolanaFailure');
  def(err, 'message', 'Solana read failed.');
  const codeDesc = objectCreate(null) as PropertyDescriptor;
  codeDesc.value = code;
  codeDesc.enumerable = true;
  codeDesc.writable = false;
  codeDesc.configurable = false;
  objectDefineProperty(err, 'code', codeDesc);
  reflectApply(weakMapSet, OWNED_FAILURES, [err, code]);
  throw err;
}

function ownFailureCode(error: unknown, fallback: CoreErrorCode): CoreErrorCode {
  if (typeof error === 'object' && error !== null) {
    const code = reflectApply(weakMapGet, OWNED_FAILURES, [error]) as CoreErrorCode | undefined;
    if (code !== undefined) return code;
  }
  return fallback;
}

function createOperationIdLocal(): string {
  const bytes = new NativeUint8Array(16);
  try {
    if (cryptoGetRandomValues === undefined) throw 0;
    reflectApply(cryptoGetRandomValues, nativeCrypto, [bytes]);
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

function isOwnEnumData(desc: PropertyDescriptor | undefined): desc is PropertyDescriptor & { value: unknown } {
  return desc !== undefined && objectHasOwn(desc, 'enumerable') && desc.enumerable === true &&
    objectHasOwn(desc, 'value');
}

function assertNotProxy(value: unknown, code: CoreErrorCode): void {
  try { nativeStructuredClone(value); } catch { return failLocal(code); }
}

function isTypedArray(value: object): boolean {
  try { return reflectApply(typedArrayTagGet, value, []) !== undefined; } catch { return false; }
}

function isBoxedString(value: object): boolean {
  try { reflectApply(stringValueOf, value, []); return true; } catch { return false; }
}

function deepFreezeInner(value: unknown, seen: WeakSet<object>): void {
  if (typeof value !== 'object' || value === null) return;
  if (isTypedArray(value)) return;
  if (reflectApply(weakSetHas, seen, [value]) as boolean) return;
  reflectApply(weakSetAdd, seen, [value]);
  const keys = reflectOwnKeys(value);
  for (let i = 0; i < keys.length; i++) {
    const desc = objectGetOwnPropertyDescriptor(value, keys[i]!);
    if (desc !== undefined && objectHasOwn(desc, 'value')) deepFreezeInner(desc.value, seen);
  }
  objectFreeze(value);
}

export function deepFreeze<T>(value: T): T {
  deepFreezeInner(value, new NativeWeakSet<object>());
  return value;
}

function encodeBase58At(bytes: Uint8Array, offset: number, length: number): string {
  let value = 0n;
  const end = offset + length;
  for (let i = offset; i < end; i++) value = (value << 8n) | NativeBigInt(bytes[i]!);
  let out = '';
  while (value > 0n) {
    out = BASE58[NativeNumber(value % 58n)]! + out;
    value /= 58n;
  }
  let prefix = '';
  for (let i = offset; i < end && bytes[i] === 0; i++) prefix += '1';
  return prefix + out;
}

function decodeKey32(input: unknown, code: CoreErrorCode): Uint8Array {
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
  if (encodeBase58At(out, 0, 32) !== input) return failLocal(code);
  return out;
}

const LOADER_V3_BYTES = decodeKey32(LOADER_V3_ID, 'UNSUPPORTED_PROVIDER');

function hexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function isLowerHex64(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 64) return false;
  for (let i = 0; i < 64; i++) {
    if (hexNibble(reflectApply(stringCharCodeAt, input, [i]) as number) < 0) return false;
  }
  return true;
}

function writeHex32(target: Uint8Array, offset: number, input: unknown, code: CoreErrorCode): void {
  if (typeof input !== 'string' || input.length !== 64) return failLocal(code);
  for (let i = 0; i < 32; i++) {
    const hi = hexNibble(reflectApply(stringCharCodeAt, input, [i * 2]) as number);
    const lo = hexNibble(reflectApply(stringCharCodeAt, input, [i * 2 + 1]) as number);
    if (hi < 0 || lo < 0) return failLocal(code);
    target[offset + i] = (hi << 4) | lo;
  }
}

function hex32FromBytes(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < 32; i++) {
    const b = bytes[i]!;
    out += HEX[(b >> 4) & 0x0f]! + HEX[b & 0x0f]!;
  }
  return out;
}

function parseDecimalU64(input: unknown, min: bigint, code: CoreErrorCode): bigint {
  if (typeof input !== 'string' || input.length < 1 || input.length > 20) return failLocal(code);
  if (input.length > 1 && (reflectApply(stringCharCodeAt, input, [0]) as number) === 48) return failLocal(code);
  let value = 0n;
  for (let i = 0; i < input.length; i++) {
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (ch < 48 || ch > 57) return failLocal(code);
    value = value * 10n + NativeBigInt(ch - 48);
  }
  if (value < min || value > U64_MAX) return failLocal(code);
  return value;
}

function writeU64LE(target: Uint8Array, offset: number, value: bigint): void {
  for (let i = 0, rest = value; i < 8; i++, rest >>= 8n) target[offset + i] = NativeNumber(rest & 0xffn);
}

function isOnCurve32(bytes32: Uint8Array): boolean {
  let y = 0n;
  for (let index = 31; index >= 0; index--) y = (y << 8n) | NativeBigInt(bytes32[index]!);
  y = (y & ((1n << 255n) - 1n)) % P;
  const y2 = y * y % P;
  const u = (y2 - 1n + P) % P, v = (D * y2 + 1n) % P;
  const legendre = modPow(u * v % P, (P - 1n) / 2n);
  return legendre === 0n || legendre === 1n;
}

function derivePda(
  seeds: readonly Uint8Array[],
  seedLens: readonly number[],
  seedCount: number,
  programBytes: Uint8Array,
  code: CoreErrorCode,
): ProgramAddress {
  let seedTotal = 0;
  for (let i = 0; i < seedCount; i++) seedTotal += seedLens[i]!;
  const buf = new NativeUint8Array(seedTotal + 1 + 32 + 21);
  let pos = 0;
  for (let i = 0; i < seedCount; i++) {
    const s = seeds[i]!;
    const sl = seedLens[i]!;
    for (let j = 0; j < sl; j++) buf[pos++] = s[j]!;
  }
  const bumpOffset = pos++;
  for (let i = 0; i < 32; i++) buf[pos++] = programBytes[i]!;
  for (let i = 0; i < 21; i++) buf[pos++] = PDA_MARKER[i]!;
  for (let bump = 255; bump >= 0; bump--) {
    buf[bumpOffset] = bump;
    let candidate: Uint8Array;
    try { candidate = sha256(buf); } catch { return failLocal(code); }
    if (!isOnCurve32(candidate)) {
      const out = objectCreate(objectProto) as Record<string, unknown>;
      def(out, 'address', encodeBase58At(candidate, 0, 32));
      def(out, 'bump', bump);
      return objectFreeze(out) as unknown as ProgramAddress;
    }
  }
  return failLocal(code);
}

/** Exact G16 canonical Solana terms encoding (383 bytes; matches domain encodeSolanaTerms). */
function encodeSolanaTermsLocal(terms: SolanaTermsInput): Uint8Array {
  const sellerBytes = decodeKey32(terms.seller, 'INVALID_INPUT');
  const buyerBytes = decodeKey32(terms.buyer, 'INVALID_INPUT');
  if (terms.seller === terms.buyer) return failLocal('INVALID_INPUT');
  let mintBytes: Uint8Array;
  let tokenProgramBytes: Uint8Array;
  let kind: number;
  if (terms.assetKind === 'native') {
    if (terms.mint !== null || terms.tokenProgram !== null) return failLocal('INVALID_INPUT');
    mintBytes = new NativeUint8Array(32);
    tokenProgramBytes = new NativeUint8Array(32);
    kind = 0;
  } else if (terms.assetKind === 'spl') {
    mintBytes = decodeKey32(terms.mint, 'INVALID_INPUT');
    tokenProgramBytes = decodeKey32(terms.tokenProgram, 'INVALID_INPUT');
    kind = 2;
  } else {
    return failLocal('INVALID_INPUT');
  }
  const genesisBytes = decodeKey32(terms.genesisHash, 'INVALID_INPUT');
  const programBytes = decodeKey32(terms.programId, 'INVALID_INPUT');
  const revision = parseDecimalU64(terms.revision, 1n, 'INVALID_INPUT');
  const amount = parseDecimalU64(terms.amountBaseUnits, 1n, 'INVALID_INPUT');
  const accept = parseDecimalU64(terms.acceptBeforeSeconds, 0n, 'INVALID_INPUT');
  const expiry = parseDecimalU64(terms.escrowExpirySeconds, 0n, 'INVALID_INPUT');

  const out = new NativeUint8Array(383);
  let pos = 0;
  for (let i = 0; i < 27; i++) out[pos++] = SOLANA_TERMS_PREFIX[i]!;
  out[pos++] = 0;
  const write32 = (src: Uint8Array) => { for (let i = 0; i < 32; i++) out[pos++] = src[i]!; };
  write32(genesisBytes);
  write32(programBytes);
  writeHex32(out, pos, terms.orderId, 'INVALID_INPUT'); pos += 32;
  write32(sellerBytes);
  write32(buyerBytes);
  write32(mintBytes);
  write32(tokenProgramBytes);
  writeHex32(out, pos, terms.privateAgreementHash, 'INVALID_INPUT'); pos += 32;
  writeHex32(out, pos, terms.capabilitiesHash, 'INVALID_INPUT'); pos += 32;
  writeHex32(out, pos, terms.sellerNonce, 'INVALID_INPUT'); pos += 32;
  out[pos++] = 1;
  writeU64LE(out, pos, revision); pos += 8;
  out[pos++] = kind;
  writeU64LE(out, pos, amount); pos += 8;
  writeU64LE(out, pos, accept); pos += 8;
  writeU64LE(out, pos, expiry); pos += 8;
  out[pos++] = 0;
  return out;
}

function isBindingIdText(input: unknown, allowColon: boolean): input is string {
  if (typeof input !== 'string' || input.length < 1 || input.length > 256) return false;
  for (let i = 0; i < input.length; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    const ok = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) ||
      c === 46 || c === 95 || c === 126 || c === 45 || (allowColon && c === 58);
    if (!ok) return false;
  }
  return true;
}

function containsColon(input: string): boolean {
  for (let i = 0; i < input.length; i++) {
    if ((reflectApply(stringCharCodeAt, input, [i]) as number) === 58) return true;
  }
  return false;
}

/**
 * Exactly the 15 G16 fields as own enumerable data properties, copied into a frozen null-prototype object.
 * Accessors are never invoked. structuredClone runs only after every value is known to be a bounded primitive
 * data property, so it reads nothing new; it refuses Proxy objects without calling any trap.
 */
function snapshotTerms(input: unknown): SolanaTermsInput {
  if (typeof input !== 'object' || input === null) return failLocal('INVALID_INPUT');
  if (isTypedArray(input) || isBoxedString(input)) return failLocal('INVALID_INPUT');
  let isArr: boolean;
  let prototype: unknown;
  try {
    isArr = arrayIsArray(input);
    if (isArr) return failLocal('INVALID_INPUT');
    prototype = objectGetPrototypeOf(input);
  } catch { return failLocal('INVALID_INPUT'); }
  if (prototype !== objectProto && prototype !== null) return failLocal('INVALID_INPUT');
  let keys: (string | symbol)[];
  try { keys = reflectOwnKeys(input); } catch { return failLocal('INVALID_INPUT'); }
  if (keys.length !== TERMS_KEYS.length) return failLocal('INVALID_INPUT');
  const copy = objectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < TERMS_KEYS.length; i++) {
    const key = TERMS_KEYS[i]!;
    let field: PropertyDescriptor | undefined;
    try { field = objectGetOwnPropertyDescriptor(input, key); } catch { return failLocal('INVALID_INPUT'); }
    if (!isOwnEnumData(field)) return failLocal('INVALID_INPUT');
    const val = field.value;
    if (val !== null && (typeof val !== 'string' || val.length > 64)) return failLocal('INVALID_INPUT');
    def(copy, key, val);
  }
  assertNotProxy(input, 'INVALID_INPUT');
  return objectFreeze(copy) as unknown as SolanaTermsInput;
}

/** G08 binding for Solana: lowercase 64-hex trade id and a network id without ':'. */
export function parseSolanaBinding(input: unknown): TradeBinding {
  if (typeof input !== 'object' || input === null) return failLocal('INVALID_INPUT');
  if (isTypedArray(input) || isBoxedString(input)) return failLocal('INVALID_INPUT');
  let isArr: boolean;
  let prototype: unknown;
  try {
    isArr = arrayIsArray(input);
    if (isArr) return failLocal('INVALID_INPUT');
    prototype = objectGetPrototypeOf(input);
  } catch { return failLocal('INVALID_INPUT'); }
  if (prototype !== objectProto && prototype !== null) return failLocal('INVALID_INPUT');
  let keys: (string | symbol)[];
  try { keys = reflectOwnKeys(input); } catch { return failLocal('INVALID_INPUT'); }
  if (keys.length !== BINDING_KEYS.length) return failLocal('INVALID_INPUT');
  const raw = objectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < BINDING_KEYS.length; i++) {
    const key = BINDING_KEYS[i]!;
    let desc: PropertyDescriptor | undefined;
    try { desc = objectGetOwnPropertyDescriptor(input, key); } catch { return failLocal('INVALID_INPUT'); }
    if (!isOwnEnumData(desc) || typeof desc.value !== 'string') return failLocal('INVALID_INPUT');
    raw[key] = desc.value;
  }
  const chain = raw.chain as string;
  const networkId = raw.networkId as string;
  const deploymentId = raw.deploymentId as string;
  const tradeId = raw.tradeId as string;
  if (
    chain !== 'solana' || !isBindingIdText(networkId, false) ||
    !isBindingIdText(deploymentId, true) || !isLowerHex64(tradeId)
  ) {
    return failLocal('INVALID_INPUT');
  }
  assertNotProxy(input, 'INVALID_INPUT');
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'chain', chain);
  def(out, 'networkId', networkId);
  def(out, 'deploymentId', deploymentId);
  def(out, 'tradeId', tradeId);
  return objectFreeze(out) as unknown as TradeBinding;
}

interface SnapshotState { nodes: number }

/** Deeply snapshots a bounded pure-JSON registry record (rejecting accessors, symbols, cycles, Proxies). */
function snapshotJsonValue(value: unknown, depth: number, state: SnapshotState, code: CoreErrorCode): unknown {
  if (++state.nodes > 2048) return failLocal(code);
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (value.length > 4096) return failLocal(code);
    return value;
  }
  if (typeof value === 'number') {
    if (!numberIsFinite(value) || objectIs(value, -0)) return failLocal(code);
    return value;
  }
  if (typeof value !== 'object' || depth > 8) return failLocal(code);
  if (isTypedArray(value) || isBoxedString(value)) return failLocal(code);
  let isArr: boolean;
  let proto: unknown;
  try {
    isArr = arrayIsArray(value);
    proto = objectGetPrototypeOf(value);
  } catch { return failLocal(code); }
  if (isArr) {
    if (proto !== arrayProto) return failLocal(code);
    let lenDesc: PropertyDescriptor | undefined;
    try { lenDesc = objectGetOwnPropertyDescriptor(value, 'length'); } catch { return failLocal(code); }
    if (
      !lenDesc || !objectHasOwn(lenDesc, 'value') || typeof lenDesc.value !== 'number' ||
      !numberIsSafeInteger(lenDesc.value) || lenDesc.value < 0 || lenDesc.value > 128
    ) {
      return failLocal(code);
    }
    const len = lenDesc.value;
    let ownKeys: (string | symbol)[];
    try { ownKeys = reflectOwnKeys(value); } catch { return failLocal(code); }
    if (ownKeys.length !== len + 1) return failLocal(code);
    const out = new NativeArray<unknown>(len);
    for (let i = 0; i < len; i++) {
      let desc: PropertyDescriptor | undefined;
      try { desc = objectGetOwnPropertyDescriptor(value, i); } catch { return failLocal(code); }
      if (!isOwnEnumData(desc)) return failLocal(code);
      def(out, i, snapshotJsonValue(desc.value, depth + 1, state, code));
    }
    return objectFreeze(out);
  }
  if (proto !== objectProto && proto !== null) return failLocal(code);
  let ownKeys: (string | symbol)[];
  try { ownKeys = reflectOwnKeys(value); } catch { return failLocal(code); }
  if (ownKeys.length > 64) return failLocal(code);
  const out = objectCreate(objectProto) as Record<string, unknown>;
  for (let i = 0; i < ownKeys.length; i++) {
    const k = ownKeys[i]!;
    if (typeof k !== 'string' || k.length > 256) return failLocal(code);
    let desc: PropertyDescriptor | undefined;
    try { desc = objectGetOwnPropertyDescriptor(value, k); } catch { return failLocal(code); }
    if (!isOwnEnumData(desc)) return failLocal(code);
    def(out, k, snapshotJsonValue(desc.value, depth + 1, state, code));
  }
  return objectFreeze(out);
}

function snapshotRegistryObject<T>(input: unknown, code: CoreErrorCode): T {
  if (typeof input !== 'object' || input === null) return failLocal(code);
  const state = objectCreate(null) as SnapshotState;
  state.nodes = 0;
  const copy = snapshotJsonValue(input, 0, state, code);
  if (typeof copy !== 'object' || copy === null || arrayIsArray(copy)) return failLocal(code);
  assertNotProxy(input, code);
  return copy as T;
}

function finalizedCommitment(network: object): boolean {
  const finality = ownProp(network, 'finality');
  if (typeof finality !== 'object' || finality === null || arrayIsArray(finality)) return false;
  const keys = reflectOwnKeys(finality);
  return keys.length === 2 && ownProp(finality, 'kind') === 'solana-commitment' &&
    ownProp(finality, 'commitment') === 'finalized';
}

/** Registry policy only (UNSUPPORTED_PROVIDER): finalized Solana network with an immutable v1 program. */
export function resolveDeployment(
  registry: SolanaRegistryView, networkId: string, deploymentId: string,
): SolanaDeploymentRef {
  if (typeof networkId !== 'string' || typeof deploymentId !== 'string' || containsColon(networkId)) {
    return failLocal('INVALID_INPUT');
  }
  try {
    const rawNetwork = registry.network(networkId);
    const rawDeployment = registry.deployment(networkId, deploymentId);
    if (!rawNetwork || !rawDeployment) return failLocal('UNSUPPORTED_PROVIDER');
    const network = snapshotRegistryObject<NetworkV1>(rawNetwork, 'UNSUPPORTED_PROVIDER');
    const deployment = snapshotRegistryObject<DeploymentV1>(rawDeployment, 'UNSUPPORTED_PROVIDER');
    if (ownProp(network, 'chain') !== 'solana' || !finalizedCommitment(network)) {
      return failLocal('UNSUPPORTED_PROVIDER');
    }
    const runtime = ownProp(deployment, 'runtime');
    if (typeof runtime !== 'object' || runtime === null || arrayIsArray(runtime)) {
      return failLocal('UNSUPPORTED_PROVIDER');
    }
    if (
      ownProp(deployment, 'protocolVersion') !== 1 || ownProp(runtime, 'kind') !== 'solana-program' ||
      ownProp(runtime, 'upgradeAuthority') !== null || !isLowerHex64(ownProp(runtime, 'programDataSha256'))
    ) {
      return failLocal('UNSUPPORTED_PROVIDER');
    }
    decodeKey32(ownProp(network, 'genesisHash'), 'UNSUPPORTED_PROVIDER');
    const programBytes = decodeKey32(ownProp(deployment, 'address'), 'UNSUPPORTED_PROVIDER');
    const seeds = new NativeArray<Uint8Array>(1);
    const lens = new NativeArray<number>(1);
    def(seeds, 0, programBytes);
    def(lens, 0, 32);
    const programData = derivePda(seeds, lens, 1, LOADER_V3_BYTES, 'UNSUPPORTED_PROVIDER');
    const out = objectCreate(objectProto) as Record<string, unknown>;
    def(out, 'network', network);
    def(out, 'deployment', deployment);
    def(out, 'programDataAddress', programData.address);
    return objectFreeze(out) as unknown as SolanaDeploymentRef;
  } catch (error) { return failLocal(ownFailureCode(error, 'UNSUPPORTED_PROVIDER')); }
}

/** Native uses the native asset; SPL needs Tokenkeg, a non-wrapped mint and an exact `spl` asset entry. */
function selectAsset(network: NetworkV1, deployment: DeploymentV1, terms: SolanaTermsInput): AssetV1 {
  const assets = ownProp(network, 'assets');
  const supported = ownProp(deployment, 'supportedAssetIds');
  if (!arrayIsArray(assets) || !arrayIsArray(supported)) return failLocal('UNSUPPORTED_PROVIDER');
  let asset: AssetV1 | undefined;
  if (terms.assetKind === 'native') {
    for (let i = 0; i < assets.length; i++) {
      const entry: unknown = assets[i];
      if (typeof entry !== 'object' || entry === null || arrayIsArray(entry)) continue;
      if (ownProp(entry, 'kind') === 'native') { asset = entry as AssetV1; break; }
    }
  } else {
    if (
      terms.tokenProgram !== SPL_PROGRAM_ID || terms.mint === null ||
      terms.mint === WSOL_SPL || terms.mint === WSOL_2022
    ) {
      return failLocal('UNSUPPORTED_PROVIDER');
    }
    for (let i = 0; i < assets.length; i++) {
      const entry: unknown = assets[i];
      if (typeof entry !== 'object' || entry === null || arrayIsArray(entry)) continue;
      if (ownProp(entry, 'kind') === 'spl' && ownProp(entry, 'address') === terms.mint) {
        asset = entry as AssetV1;
        break;
      }
    }
  }
  const assetId = asset ? ownProp(asset, 'id') : undefined;
  if (!asset || typeof assetId !== 'string') return failLocal('UNSUPPORTED_PROVIDER');
  let isSupported = false;
  for (let i = 0; i < supported.length; i++) {
    if (supported[i] === assetId) { isSupported = true; break; }
  }
  if (!isSupported) return failLocal('UNSUPPORTED_PROVIDER');
  return asset;
}

/** Throwing core shared with the reader; codes follow the spec's pre-RPC order. */
export function bindTrade(
  registry: SolanaRegistryView, input: TradeBinding, rawTerms: SolanaTermsInput,
): BoundSolanaTrade {
  const binding = parseSolanaBinding(input);
  const terms = snapshotTerms(rawTerms);
  let termsHash: string;
  try {
    termsHash = hex32FromBytes(sha256(encodeSolanaTermsLocal(terms)));
  } catch { return failLocal('INVALID_INPUT'); }
  if (termsHash !== binding.tradeId) return failLocal('INVALID_INPUT');
  const ref = resolveDeployment(registry, binding.networkId, binding.deploymentId);
  const { network, deployment, programDataAddress: programData } = ref;
  const genesisHash = ownProp(network, 'genesisHash');
  const programAddress = ownProp(deployment, 'address');
  if (terms.genesisHash !== genesisHash || terms.programId !== programAddress) return failLocal('WRONG_CHAIN');
  const asset = selectAsset(network, deployment, terms);
  const programBytes = decodeKey32(programAddress, 'INVALID_INPUT');
  const sellerBytes = decodeKey32(terms.seller, 'INVALID_INPUT');
  const nonceBytes = new NativeUint8Array(32);
  writeHex32(nonceBytes, 0, terms.sellerNonce, 'INVALID_INPUT');
  const escrowSeeds = new NativeArray<Uint8Array>(3);
  const escrowLens = new NativeArray<number>(3);
  def(escrowSeeds, 0, ESCROW_SEED);
  def(escrowSeeds, 1, sellerBytes);
  def(escrowSeeds, 2, nonceBytes);
  def(escrowLens, 0, 21);
  def(escrowLens, 1, 32);
  def(escrowLens, 2, 32);
  const escrow = derivePda(escrowSeeds, escrowLens, 3, programBytes, 'INVALID_INPUT');
  let vault: ProgramAddress | null = null;
  if (terms.assetKind === 'spl') {
    const escrowBytes = decodeKey32(escrow.address, 'INVALID_INPUT');
    const vaultSeeds = new NativeArray<Uint8Array>(2);
    const vaultLens = new NativeArray<number>(2);
    def(vaultSeeds, 0, VAULT_SEED);
    def(vaultSeeds, 1, escrowBytes);
    def(vaultLens, 0, 20);
    def(vaultLens, 1, 32);
    vault = derivePda(vaultSeeds, vaultLens, 2, programBytes, 'INVALID_INPUT');
  }
  if (terms.buyer === SYSTEM_PROGRAM_ID || terms.buyer === escrow.address ||
      (vault !== null && terms.buyer === vault.address)) {
    return failLocal('INVALID_INPUT');
  }
  if (terms.assetKind === 'native' && parseDecimalU64(terms.amountBaseUnits, 1n, 'INVALID_INPUT') > MAX_SAFE_LAMPORTS) {
    return failLocal('LIMIT_EXCEEDED');
  }
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'binding', binding);
  def(out, 'terms', terms);
  def(out, 'termsHash', termsHash);
  def(out, 'network', network);
  def(out, 'deployment', deployment);
  def(out, 'asset', asset);
  def(out, 'programDataAddress', programData);
  def(out, 'escrow', escrow);
  def(out, 'vault', vault);
  const bound = objectFreeze(out) as unknown as BoundSolanaTrade;
  reflectApply(weakSetAdd, BOUND, [bound]);
  return bound;
}

export function bindSolanaTrade(
  registry: SolanaRegistryView, binding: TradeBinding, terms: SolanaTermsInput,
): CoreResult<BoundSolanaTrade> {
  try {
    const out = objectCreate(objectProto) as Record<string, unknown>;
    def(out, 'ok', true);
    def(out, 'value', bindTrade(registry, binding, terms));
    return out as unknown as CoreResult<BoundSolanaTrade>;
  } catch (error) {
    const code = ownFailureCode(error, 'INVALID_INPUT');
    const out = objectCreate(objectProto) as Record<string, unknown>;
    def(out, 'ok', false);
    def(out, 'error', createReadOnlyError(code));
    return out as unknown as CoreResult<BoundSolanaTrade>;
  }
}
