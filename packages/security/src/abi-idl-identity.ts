/**
 * Canonical ABI & Anchor IDL cryptographic identity verification (offline, pure TypeScript).
 *
 * Implements RFC 8785-style deterministic JSON canonicalization (JCS) + SHA-256 digest binding
 * for immutable BasicEscrow v1 artifacts on EVM (`contracts/evm/abi/BasicEscrow.json`) and
 * Solana (`contracts/solana/idl/basic_escrow.json`).
 *
 * Non-authority boundary: verifying an ABI/IDL artifact proves structural and digest identity
 * against caller-supplied pins only. It performs no network I/O, installs nothing, grants no
 * signing/release authority (`releaseEnabled: false`), and never invents trust roots (D2).
 */
import type { DeploymentV1 } from '../../schemas/index.ts';

export const ABI_IDL_LIMITS = Object.freeze({
  artifactBytes: 512 * 1024,
  maxDepth: 16,
  maxNodes: 60_000,
  maxAbiItems: 256,
  maxAbiParams: 32,
  maxIdlInstructions: 32,
  maxIdlAccounts: 32,
  maxIdlEvents: 32,
  maxIdlErrors: 128,
  maxIdlTypes: 64,
});

export type Sha256DigestFn = (bytes: Uint8Array<ArrayBuffer>) => Promise<ArrayBuffer>;

export type AbiIdlErrorCode =
  | 'INVALID_INPUT'
  | 'LIMIT_EXCEEDED'
  | 'MALFORMED_JSON'
  | 'DUPLICATE_KEY'
  | 'DIGEST_MISMATCH'
  | 'MISSING_REQUIRED_SIGNATURE'
  | 'UNEXPECTED_SIGNATURE'
  | 'FORBIDDEN_CAPABILITY'
  | 'PROGRAM_ADDRESS_MISMATCH'
  | 'INVALID_ABI_ENTRY'
  | 'INVALID_IDL_ENTRY'
  | 'UNAVAILABLE';

export type AbiIdlResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; error: Readonly<{ code: AbiIdlErrorCode }> }>;

export interface EvmFunctionSpec {
  readonly name: string;
  readonly signature: string;
  readonly outputs: string;
  readonly stateMutability: 'pure' | 'view' | 'nonpayable' | 'payable';
  readonly selector: string;
}

const TRADE_TERMS_TUPLE =
  '(bytes32,uint64,string,string,address,address,uint8,address,uint256,bytes32,bytes32,bytes32,uint64,uint64)';

/** Exact immutable BasicEscrow v1 EVM function inventory (contracts/evm/abi/BasicEscrow.json). */
export const REQUIRED_EVM_ESCROW_FUNCTIONS: readonly EvmFunctionSpec[] = Object.freeze([
  Object.freeze({ name: 'MAX_ALLOWLIST', signature: 'MAX_ALLOWLIST()', outputs: '(uint256)', stateMutability: 'view', selector: '0x0fcf09d7' }),
  Object.freeze({ name: 'MAX_DURATION', signature: 'MAX_DURATION()', outputs: '(uint256)', stateMutability: 'view', selector: '0xb1724b46' }),
  Object.freeze({ name: 'MIN_DURATION', signature: 'MIN_DURATION()', outputs: '(uint256)', stateMutability: 'view', selector: '0xb6a6d177' }),
  Object.freeze({ name: 'MIN_PAYOUT_GAS', signature: 'MIN_PAYOUT_GAS()', outputs: '(uint256)', stateMutability: 'view', selector: '0xa712734b' }),
  Object.freeze({ name: 'NATIVE_PUSH_GAS', signature: 'NATIVE_PUSH_GAS()', outputs: '(uint256)', stateMutability: 'view', selector: '0x23058f76' }),
  Object.freeze({ name: 'TRADE_TERMS_TYPEHASH', signature: 'TRADE_TERMS_TYPEHASH()', outputs: '(bytes32)', stateMutability: 'view', selector: '0x53190654' }),
  Object.freeze({ name: 'VERSION', signature: 'VERSION()', outputs: '(string)', stateMutability: 'view', selector: '0xffa1ad74' }),
  Object.freeze({ name: 'allowlistedTokens', signature: 'allowlistedTokens()', outputs: '(address[])', stateMutability: 'view', selector: '0xbaaa9365' }),
  Object.freeze({ name: 'domainSeparator', signature: 'domainSeparator()', outputs: '(bytes32)', stateMutability: 'view', selector: '0xf698da25' }),
  Object.freeze({ name: 'fundNative', signature: `fundNative(${TRADE_TERMS_TUPLE})`, outputs: '(bytes32)', stateMutability: 'payable', selector: '0x55715c64' }),
  Object.freeze({ name: 'fundToken', signature: `fundToken(${TRADE_TERMS_TUPLE})`, outputs: '(bytes32)', stateMutability: 'nonpayable', selector: '0x270a6ff6' }),
  Object.freeze({ name: 'getTrade', signature: 'getTrade(bytes32)', outputs: '((address,uint64,uint8,address,address,uint256))', stateMutability: 'view', selector: '0xa3b13799' }),
  Object.freeze({ name: 'isAllowlisted', signature: 'isAllowlisted(address)', outputs: '(bool)', stateMutability: 'view', selector: '0x05a3b809' }),
  Object.freeze({ name: 'pendingWithdrawals', signature: 'pendingWithdrawals(address,address)', outputs: '(uint256)', stateMutability: 'view', selector: '0xe831be58' }),
  Object.freeze({ name: 'refund', signature: 'refund(bytes32)', outputs: '()', stateMutability: 'nonpayable', selector: '0x7249fbb6' }),
  Object.freeze({ name: 'release', signature: 'release(bytes32)', outputs: '()', stateMutability: 'nonpayable', selector: '0x67d42a8b' }),
  Object.freeze({ name: 'sellerNonceUsed', signature: 'sellerNonceUsed(address,bytes32)', outputs: '(bool)', stateMutability: 'view', selector: '0x587b64f3' }),
  Object.freeze({ name: 'tradeIdOf', signature: `tradeIdOf(${TRADE_TERMS_TUPLE})`, outputs: '(bytes32)', stateMutability: 'view', selector: '0x16ed8691' }),
  Object.freeze({ name: 'withdraw', signature: 'withdraw(address,address)', outputs: '()', stateMutability: 'nonpayable', selector: '0xf940e385' }),
]);

/** Exact immutable BasicEscrow v1 EVM event inventory. */
export const REQUIRED_EVM_ESCROW_EVENTS: readonly string[] = Object.freeze([
  'Funded(bytes32,address,address,address,uint256,uint64)',
  'PayoutDeferred(bytes32,address,address,uint256)',
  'Refunded(bytes32,address,address,address,uint256)',
  'Released(bytes32,address,address,uint256)',
  'Withdrawn(address,address,address,uint256)',
]);

/** Exact immutable BasicEscrow v1 Solana instruction set (contracts/solana/idl/basic_escrow.json). */
export const REQUIRED_SOLANA_ESCROW_INSTRUCTIONS = Object.freeze([
  'fund_native',
  'fund_spl',
  'payout_native',
  'payout_spl',
  'refund',
  'release',
] as const);

export type RequiredSolanaInstructionName = (typeof REQUIRED_SOLANA_ESCROW_INSTRUCTIONS)[number];

const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
const ORIGINAL_SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const FORBIDDEN_TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const FORBIDDEN_WRAPPED_SOL_MINTS: readonly string[] = Object.freeze([
  'So11111111111111111111111111111111111111112',
  '9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP',
]);

/** Privileged/upgrade/arbitrator capability tokens forbidden in immutable v1 escrow contracts/programs. */
const FORBIDDEN_CAPABILITY_RE =
  /(?:^|_)(?:upgrad[a-z]*|admin[a-z]*|owner[a-z]*|arbitrat[a-z]*|juror[a-z]*|tribunal[a-z]*|oracle[a-z]*|paus[a-z]*|unpaus[a-z]*|sweep[a-z]*|rescue[a-z]*|drain[a-z]*|mint[a-z]*|burn[a-z]*|proxy[a-z]*|impl[a-z]*|initializ[a-z]*|reinitializ[a-z]*|selfdestruct|kill|delegatecall|multicall|execut[a-z]*|govern[a-z]*|guardian[a-z]*|operator[a-z]*|authorit[a-z]*|migrat[a-z]*|close_escrow|force_release|force_refund|overrid[a-z]*|set_fee|fee_recipient|blacklist[a-z]*|freez[a-z]*|thaw[a-z]*)(?:$|_)/i;

const FORBIDDEN_CAMEL_RE =
  /^(?:upgrade|setOwner|transferOwnership|renounceOwnership|setAdmin|changeAdmin|pause|unpause|sweep|rescue|drain|arbitrat|resolveDispute|setArbitrator|setJuror|setOracle|setFee|setAllowlist|addAllowlist|removeAllowlist|initialize|reinitialize|selfdestruct|kill|delegatecall|multicall|execute|forceRelease|forceRefund|overrideRecipient|setAuthority|migrate|freeze|thaw|blacklist)/i;

const FORBIDDEN_SOLANA_ACCOUNT_NAMES = new Set([
  'admin', 'authority', 'upgrade_authority', 'owner', 'arbitrator', 'juror',
  'tribunal', 'oracle', 'operator', 'governance', 'pauser', 'multisig', 'guardian', 'fee_recipient',
]);

export interface ArtifactDigests {
  readonly rawSha256: string;
  readonly canonicalSha256: string;
  readonly byteLength: number;
}

export interface VerifyEvmAbiOptions {
  readonly expectedRawSha256?: string;
  readonly expectedCanonicalSha256?: string;
  readonly deployment?: DeploymentV1;
  readonly deploymentDigestKind?: 'raw' | 'canonical';
  readonly sha256?: Sha256DigestFn;
}

export interface VerifySolanaIdlOptions {
  readonly expectedProgramAddress?: string;
  readonly expectedRawSha256?: string;
  readonly expectedCanonicalSha256?: string;
  readonly deployment?: DeploymentV1;
  readonly deploymentDigestKind?: 'raw' | 'canonical';
  readonly sha256?: Sha256DigestFn;
}

export interface VerifiedEvmAbiIdentity {
  readonly chain: 'evm';
  readonly protocolVersion: 1;
  readonly rawSha256: string;
  readonly canonicalSha256: string;
  readonly byteLength: number;
  readonly functionSignatures: readonly string[];
  readonly functionSelectors: Readonly<Record<string, string>>;
  readonly eventSignatures: readonly string[];
  readonly hasFallbackOrReceive: false;
  readonly immutableEscrowVerified: true;
  readonly digestBinding: 'raw' | 'canonical' | 'both';
  readonly releaseEnabled: false;
}

export interface VerifiedSolanaIdlIdentity {
  readonly chain: 'solana';
  readonly protocolVersion: 1;
  readonly programAddress: string;
  readonly programName: string;
  readonly idlVersion: string;
  readonly rawSha256: string;
  readonly canonicalSha256: string;
  readonly byteLength: number;
  readonly instructions: readonly string[];
  readonly instructionDiscriminators: Readonly<Record<string, string>>;
  readonly accounts: readonly string[];
  readonly immutableEscrowVerified: true;
  readonly digestBinding: 'raw' | 'canonical' | 'both';
  readonly releaseEnabled: false;
}

const errorCodes = new WeakMap<object, AbiIdlErrorCode>();
class IdentityError extends Error {
  readonly code: AbiIdlErrorCode;
  constructor(code: AbiIdlErrorCode) {
    super('ABI/IDL identity verification refused.');
    this.code = code;
    errorCodes.set(this, code);
  }
}

const fail = (code: AbiIdlErrorCode = 'INVALID_INPUT'): never => { throw new IdentityError(code); };
const errorCodeOf = (error: unknown, fallback: AbiIdlErrorCode = 'INVALID_INPUT'): AbiIdlErrorCode =>
  typeof error === 'object' && error !== null ? errorCodes.get(error) ?? fallback : fallback;

const utf8Encoder = new TextEncoder();
const typedProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const intrinsicByteLength = Object.getOwnPropertyDescriptor(typedProto, 'byteLength')!.get!;
const intrinsicBuffer = Object.getOwnPropertyDescriptor(typedProto, 'buffer')!.get!;
const HEX64 = /^[0-9a-f]{64}$/;
const EVM_ADDR = /^0x[0-9a-f]{40}$/;
const EVM_ZERO = `0x${'0'.repeat(40)}`;
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function wellFormedUtf16(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function snapshotBytes(input: unknown, maxBytes: number): Uint8Array<ArrayBuffer> {
  if (typeof input !== 'object' || input === null || Object.getPrototypeOf(input) !== Uint8Array.prototype) {
    return fail('INVALID_INPUT');
  }
  let length: number;
  let backing: unknown;
  try {
    length = Reflect.apply(intrinsicByteLength, input, []) as number;
    backing = Reflect.apply(intrinsicBuffer, input, []);
  } catch {
    return fail('INVALID_INPUT');
  }
  if (!(backing instanceof ArrayBuffer)) return fail('INVALID_INPUT');
  if (length < 1) return fail('INVALID_INPUT');
  if (length > maxBytes) return fail('LIMIT_EXCEEDED');
  const copy = new Uint8Array(length);
  try {
    Reflect.apply(Uint8Array.prototype.set, copy, [input]);
  } catch {
    return fail('INVALID_INPUT');
  }
  return copy;
}

function ownObject(
  input: unknown,
  allowed?: readonly string[],
  required: readonly string[] = [],
  code: AbiIdlErrorCode = 'INVALID_INPUT',
): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail(code);
  let proto: unknown;
  try { proto = Object.getPrototypeOf(input); } catch { return fail(code); }
  if (proto !== Object.prototype && proto !== null) return fail(code);
  let ownKeys: (string | symbol)[];
  try { ownKeys = Reflect.ownKeys(input); } catch { return fail(code); }
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of ownKeys) {
    if (typeof key !== 'string') return fail(code);
    if (allowed !== undefined && !allowed.includes(key)) return fail(code);
    let descriptor: PropertyDescriptor | undefined;
    try { descriptor = Object.getOwnPropertyDescriptor(input, key); } catch { return fail(code); }
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return fail(code);
    out[key] = descriptor.value;
  }
  for (const req of required) {
    if (!Object.hasOwn(out, req)) return fail(code);
  }
  return out;
}

function ownArray(input: unknown, maxLength: number, code: AbiIdlErrorCode = 'INVALID_INPUT'): unknown[] {
  if (!Array.isArray(input)) return fail(code);
  let proto: unknown;
  try { proto = Object.getPrototypeOf(input); } catch { return fail(code); }
  if (proto !== Array.prototype) return fail(code);
  let lenDesc: PropertyDescriptor | undefined;
  let ownKeys: (string | symbol)[];
  try {
    lenDesc = Object.getOwnPropertyDescriptor(input, 'length');
    ownKeys = Reflect.ownKeys(input);
  } catch {
    return fail(code);
  }
  const length = lenDesc && 'value' in lenDesc ? lenDesc.value : undefined;
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return fail(code);
  if (length > maxLength) return fail('LIMIT_EXCEEDED');
  if (ownKeys.length !== length + 1) return fail(code);
  const items: unknown[] = [];
  for (let i = 0; i < length; i++) {
    let desc: PropertyDescriptor | undefined;
    try { desc = Object.getOwnPropertyDescriptor(input, String(i)); } catch { return fail(code); }
    if (!desc || !desc.enumerable || !('value' in desc)) return fail(code);
    items.push(desc.value);
  }
  return items;
}

function hex64(input: unknown, code: AbiIdlErrorCode = 'INVALID_INPUT'): string {
  if (typeof input !== 'string' || !HEX64.test(input)) return fail(code);
  return input;
}

function solanaPubkey(input: unknown, code: AbiIdlErrorCode = 'INVALID_INPUT'): string {
  if (typeof input !== 'string' || input.length < 32 || input.length > 44) return fail(code);
  let value = 0n;
  for (const ch of input) {
    const digit = BASE58.indexOf(ch);
    if (digit < 0) return fail(code);
    value = value * 58n + BigInt(digit);
  }
  const leading = input.length - input.replace(/^1+/, '').length;
  const body = value === 0n ? 0 : (value.toString(16).length + 1) >> 1;
  if (leading + body !== 32) return fail(code);
  return input;
}

/**
 * Bounded RFC 8259 JSON parser that rejects duplicate object keys, prototype-polluting keys,
 * excessive depth/node counts, and trailing data.
 */
class StrictArtifactJsonParser {
  #index = 0;
  #nodes = 0;
  readonly #source: string;
  constructor(source: string) { this.#source = source; }

  #ws(): void {
    while (this.#index < this.#source.length) {
      const ch = this.#source.charCodeAt(this.#index);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) this.#index++;
      else break;
    }
  }

  #string(): string {
    const start = this.#index++;
    while (this.#index < this.#source.length) {
      const ch = this.#source[this.#index++]!;
      if (ch === '\\') {
        if (this.#index >= this.#source.length) return fail('MALFORMED_JSON');
        this.#index++;
      } else if (ch === '"') {
        let parsed: string;
        try { parsed = JSON.parse(this.#source.slice(start, this.#index)) as string; }
        catch { return fail('MALFORMED_JSON'); }
        if (!wellFormedUtf16(parsed)) return fail('MALFORMED_JSON');
        return parsed;
      } else if (ch.charCodeAt(0) < 0x20) {
        return fail('MALFORMED_JSON');
      }
    }
    return fail('MALFORMED_JSON');
  }

  #literal(word: string, value: unknown): unknown {
    if (this.#source.startsWith(word, this.#index)) {
      this.#index += word.length;
      return value;
    }
    return fail('MALFORMED_JSON');
  }

  #number(): number {
    const start = this.#index;
    if (this.#source[this.#index] === '-') this.#index++;
    if (this.#source[this.#index] === '0') {
      this.#index++;
    } else if (/[1-9]/.test(this.#source[this.#index] ?? '')) {
      while (/[0-9]/.test(this.#source[this.#index] ?? '')) this.#index++;
    } else {
      return fail('MALFORMED_JSON');
    }
    if (this.#source[this.#index] === '.') {
      this.#index++;
      if (!/[0-9]/.test(this.#source[this.#index] ?? '')) return fail('MALFORMED_JSON');
      while (/[0-9]/.test(this.#source[this.#index] ?? '')) this.#index++;
    }
    if (this.#source[this.#index] === 'e' || this.#source[this.#index] === 'E') {
      this.#index++;
      if (this.#source[this.#index] === '+' || this.#source[this.#index] === '-') this.#index++;
      if (!/[0-9]/.test(this.#source[this.#index] ?? '')) return fail('MALFORMED_JSON');
      while (/[0-9]/.test(this.#source[this.#index] ?? '')) this.#index++;
    }
    const raw = this.#source.slice(start, this.#index);
    const num = Number(raw);
    if (!Number.isFinite(num)) return fail('MALFORMED_JSON');
    return Object.is(num, -0) ? 0 : num;
  }

  #value(depth: number): unknown {
    if (depth > ABI_IDL_LIMITS.maxDepth) return fail('LIMIT_EXCEEDED');
    if (++this.#nodes > ABI_IDL_LIMITS.maxNodes) return fail('LIMIT_EXCEEDED');
    this.#ws();
    const ch = this.#source[this.#index];
    if (ch === undefined) return fail('MALFORMED_JSON');
    if (ch === '"') return this.#string();
    if (ch === 't') return this.#literal('true', true);
    if (ch === 'f') return this.#literal('false', false);
    if (ch === 'n') return this.#literal('null', null);
    if (ch === '[') {
      this.#index++;
      this.#ws();
      const list: unknown[] = [];
      if (this.#source[this.#index] === ']') { this.#index++; return list; }
      for (;;) {
        list.push(this.#value(depth + 1));
        this.#ws();
        const sep = this.#source[this.#index++];
        if (sep === ']') return list;
        if (sep !== ',') return fail('MALFORMED_JSON');
      }
    }
    if (ch === '{') {
      this.#index++;
      this.#ws();
      const obj: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      if (this.#source[this.#index] === '}') { this.#index++; return obj; }
      for (;;) {
        this.#ws();
        if (this.#source[this.#index] !== '"') return fail('MALFORMED_JSON');
        const key = this.#string();
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') return fail('MALFORMED_JSON');
        if (Object.hasOwn(obj, key)) return fail('DUPLICATE_KEY');
        this.#ws();
        if (this.#source[this.#index++] !== ':') return fail('MALFORMED_JSON');
        obj[key] = this.#value(depth + 1);
        this.#ws();
        const sep = this.#source[this.#index++];
        if (sep === '}') return obj;
        if (sep !== ',') return fail('MALFORMED_JSON');
      }
    }
    return this.#number();
  }

  parse(): unknown {
    const result = this.#value(0);
    this.#ws();
    if (this.#index !== this.#source.length) return fail('MALFORMED_JSON');
    return result;
  }
}

/**
 * Strict UTF-8 + bounded duplicate-key-rejecting JSON parser for offline ABI/IDL artifacts.
 */
export function parseStrictArtifactJson(bytes: Uint8Array): unknown {
  const copy = snapshotBytes(bytes, ABI_IDL_LIMITS.artifactBytes);
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(copy);
  } catch {
    return fail('MALFORMED_JSON');
  }
  if (decoded.charCodeAt(0) === 0xfeff) return fail('MALFORMED_JSON');
  return new StrictArtifactJsonParser(decoded).parse();
}

/**
 * RFC 8785 (JCS) deterministic JSON canonicalization.
 * - Object keys sorted by ECMAScript UTF-16 code units (no locale dependence).
 * - Own enumerable data properties only; getters/proxies/symbols/custom prototypes fail closed.
 * - Numbers serialized with ES2023 Number::toString (-0 normalized to 0); NaN/Infinity rejected.
 * - Lone UTF-16 surrogates rejected.
 */
export function canonicalizeJson(value: unknown): string {
  const counter = { nodes: 0 };
  const encode = (node: unknown, depth: number): string => {
    if (depth > ABI_IDL_LIMITS.maxDepth) return fail('LIMIT_EXCEEDED');
    if (++counter.nodes > ABI_IDL_LIMITS.maxNodes) return fail('LIMIT_EXCEEDED');
    if (node === null) return 'null';
    if (typeof node === 'boolean') return node ? 'true' : 'false';
    if (typeof node === 'number') {
      if (!Number.isFinite(node)) return fail('INVALID_INPUT');
      return Object.is(node, -0) ? '0' : JSON.stringify(node);
    }
    if (typeof node === 'string') {
      if (!wellFormedUtf16(node)) return fail('INVALID_INPUT');
      return JSON.stringify(node);
    }
    if (Array.isArray(node)) {
      const items = ownArray(node, ABI_IDL_LIMITS.maxNodes, 'INVALID_INPUT');
      return '[' + items.map(item => encode(item, depth + 1)).join(',') + ']';
    }
    if (typeof node === 'object') {
      const record = ownObject(node, undefined, [], 'INVALID_INPUT');
      const keys = Object.keys(record).sort(compareCodeUnits);
      return '{' + keys.map(key => {
        if (!wellFormedUtf16(key)) return fail('INVALID_INPUT');
        return JSON.stringify(key) + ':' + encode(record[key], depth + 1);
      }).join(',') + '}';
    }
    return fail('INVALID_INPUT');
  };
  return encode(value, 0);
}

async function digestSha256Hex(bytes: Uint8Array<ArrayBuffer>, sha256?: Sha256DigestFn): Promise<string> {
  const fn: Sha256DigestFn | undefined = sha256 ?? (
    typeof globalThis.crypto?.subtle?.digest === 'function'
      ? data => globalThis.crypto.subtle.digest('SHA-256', data)
      : undefined
  );
  if (typeof fn !== 'function') return fail('UNAVAILABLE');
  let buffer: unknown;
  try {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    buffer = await fn(copy);
  } catch {
    return fail('UNAVAILABLE');
  }
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength !== 32) return fail('UNAVAILABLE');
  return Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function digestSha256Bytes(bytes: Uint8Array<ArrayBuffer>, sha256?: Sha256DigestFn): Promise<Uint8Array> {
  const fn: Sha256DigestFn | undefined = sha256 ?? (
    typeof globalThis.crypto?.subtle?.digest === 'function'
      ? data => globalThis.crypto.subtle.digest('SHA-256', data)
      : undefined
  );
  if (typeof fn !== 'function') return fail('UNAVAILABLE');
  let buffer: unknown;
  try {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    buffer = await fn(copy);
  } catch {
    return fail('UNAVAILABLE');
  }
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength !== 32) return fail('UNAVAILABLE');
  return new Uint8Array(buffer);
}

/** Portable offline helper: computes both raw bytes SHA-256 and RFC 8785 canonical JSON SHA-256. */
export async function computeArtifactDigests(
  rawBytes: Uint8Array,
  sha256?: Sha256DigestFn,
): Promise<AbiIdlResult<ArtifactDigests>> {
  try {
    if (sha256 !== undefined && typeof sha256 !== 'function') return fail('INVALID_INPUT');
    const copy = snapshotBytes(rawBytes, ABI_IDL_LIMITS.artifactBytes);
    const parsed = parseStrictArtifactJson(copy);
    const canonicalUtf8 = utf8Encoder.encode(canonicalizeJson(parsed));
    const [rawSha256, canonicalSha256] = await Promise.all([
      digestSha256Hex(copy, sha256),
      digestSha256Hex(canonicalUtf8, sha256),
    ]);
    return Object.freeze({
      ok: true,
      value: Object.freeze({ rawSha256, canonicalSha256, byteLength: copy.byteLength }),
    });
  } catch (error) {
    return Object.freeze({ ok: false, error: Object.freeze({ code: errorCodeOf(error) }) });
  }
}

/** Portable offline helper: SHA-256 hex digest of an arbitrary JSON value after RFC 8785 canonicalization. */
export async function canonicalJsonSha256(
  value: unknown,
  sha256?: Sha256DigestFn,
): Promise<AbiIdlResult<string>> {
  try {
    if (sha256 !== undefined && typeof sha256 !== 'function') return fail('INVALID_INPUT');
    const canonicalUtf8 = utf8Encoder.encode(canonicalizeJson(value));
    const digest = await digestSha256Hex(canonicalUtf8, sha256);
    return Object.freeze({ ok: true, value: digest });
  } catch (error) {
    return Object.freeze({ ok: false, error: Object.freeze({ code: errorCodeOf(error) }) });
  }
}

function isValidSolidityBaseType(base: string): boolean {
  if (base === 'address' || base === 'bool' || base === 'string' || base === 'bytes' || base === 'tuple') return true;
  const fixedBytes = /^bytes([1-9]|[12][0-9]|3[0-2])$/.exec(base);
  if (fixedBytes) return true;
  const intMatch = /^u?int([0-9]+)$/.exec(base);
  if (intMatch) {
    const bits = Number(intMatch[1]);
    return Number.isInteger(bits) && bits >= 8 && bits <= 256 && bits % 8 === 0;
  }
  return false;
}

function canonicalAbiParamType(input: unknown, depth: number, allowIndexed: boolean): string {
  if (depth > 8) return fail('INVALID_ABI_ENTRY');
  const allowed = allowIndexed
    ? ['name', 'type', 'internalType', 'components', 'indexed']
    : ['name', 'type', 'internalType', 'components'];
  const param = ownObject(input, allowed, ['type'], 'INVALID_ABI_ENTRY');
  if (Object.hasOwn(param, 'name') && typeof param.name !== 'string') return fail('INVALID_ABI_ENTRY');
  if (Object.hasOwn(param, 'internalType') && typeof param.internalType !== 'string') return fail('INVALID_ABI_ENTRY');
  if (allowIndexed && typeof param.indexed !== 'boolean') return fail('INVALID_ABI_ENTRY');
  if (typeof param.type !== 'string' || param.type.length < 1 || param.type.length > 64) return fail('INVALID_ABI_ENTRY');

  const match = /^([a-z0-9]+)((?:\[(?:[1-9][0-9]*)?\])*)$/.exec(param.type);
  if (!match) return fail('INVALID_ABI_ENTRY');
  const base = match[1]!;
  const suffix = match[2]!;
  if (!isValidSolidityBaseType(base)) return fail('INVALID_ABI_ENTRY');

  if (base === 'tuple') {
    if (!Object.hasOwn(param, 'components')) return fail('INVALID_ABI_ENTRY');
    const components = ownArray(param.components, ABI_IDL_LIMITS.maxAbiParams, 'INVALID_ABI_ENTRY');
    if (components.length === 0) return fail('INVALID_ABI_ENTRY');
    const expanded = components.map(item => canonicalAbiParamType(item, depth + 1, false)).join(',');
    return `(${expanded})${suffix}`;
  }
  if (Object.hasOwn(param, 'components')) return fail('INVALID_ABI_ENTRY');
  return param.type;
}

function checkForbiddenName(name: string): void {
  if (FORBIDDEN_CAPABILITY_RE.test(name) || FORBIDDEN_CAMEL_RE.test(name)) {
    fail('FORBIDDEN_CAPABILITY');
  }
}

function validateEvmDeployment(deployment: unknown): { readonly artifactSha256: string } {
  const dep = ownObject(
    deployment,
    ['id', 'address', 'protocolVersion', 'artifactSha256', 'runtime', 'supportedAssetIds'],
    ['id', 'address', 'protocolVersion', 'artifactSha256', 'runtime', 'supportedAssetIds'],
    'INVALID_INPUT',
  );
  if (dep.protocolVersion !== 1) return fail('INVALID_INPUT');
  if (typeof dep.address !== 'string' || !EVM_ADDR.test(dep.address) || dep.address === EVM_ZERO) return fail('INVALID_INPUT');
  const runtime = ownObject(dep.runtime, ['kind', 'keccak256', 'upgradeable'], ['kind', 'keccak256', 'upgradeable'], 'INVALID_INPUT');
  if (runtime.kind !== 'evm-code' || runtime.upgradeable !== false) return fail('INVALID_INPUT');
  hex64(runtime.keccak256, 'INVALID_INPUT');
  return { artifactSha256: hex64(dep.artifactSha256, 'INVALID_INPUT') };
}

function validateSolanaDeployment(deployment: unknown): { readonly address: string; readonly artifactSha256: string } {
  const dep = ownObject(
    deployment,
    ['id', 'address', 'protocolVersion', 'artifactSha256', 'runtime', 'supportedAssetIds'],
    ['id', 'address', 'protocolVersion', 'artifactSha256', 'runtime', 'supportedAssetIds'],
    'INVALID_INPUT',
  );
  if (dep.protocolVersion !== 1) return fail('INVALID_INPUT');
  const address = solanaPubkey(dep.address, 'INVALID_INPUT');
  const runtime = ownObject(dep.runtime, ['kind', 'programDataSha256', 'upgradeAuthority'], ['kind', 'programDataSha256', 'upgradeAuthority'], 'INVALID_INPUT');
  if (runtime.kind !== 'solana-program' || runtime.upgradeAuthority !== null) return fail('INVALID_INPUT');
  hex64(runtime.programDataSha256, 'INVALID_INPUT');
  return { address, artifactSha256: hex64(dep.artifactSha256, 'INVALID_INPUT') };
}

const REQUIRED_EVM_FN_BY_SIG = new Map<string, EvmFunctionSpec>(
  REQUIRED_EVM_ESCROW_FUNCTIONS.map(spec => [spec.signature, spec]),
);
const REQUIRED_EVM_EVENT_SET = new Set<string>(REQUIRED_EVM_ESCROW_EVENTS);

/**
 * Offline cryptographic & structural verification of an EVM BasicEscrow v1 ABI artifact.
 * Verifies exact SHA-256 digest binding, rejects duplicate JSON keys, malformed entries,
 * fallback/receive handlers, privileged/upgrade/arbitrator functions, extra/mutated
 * function signatures, and missing required immutable escrow signatures.
 */
export async function verifyEvmAbiIdentity(
  rawAbiBytes: Uint8Array,
  options: VerifyEvmAbiOptions,
): Promise<AbiIdlResult<VerifiedEvmAbiIdentity>> {
  try {
    const copy = snapshotBytes(rawAbiBytes, ABI_IDL_LIMITS.artifactBytes);
    const opts = ownObject(
      options,
      ['expectedRawSha256', 'expectedCanonicalSha256', 'deployment', 'deploymentDigestKind', 'sha256'],
      [],
      'INVALID_INPUT',
    );
    const sha256 = opts.sha256 === undefined ? undefined : (typeof opts.sha256 === 'function' ? opts.sha256 as Sha256DigestFn : fail('INVALID_INPUT'));
    const digestKind = opts.deploymentDigestKind === undefined
      ? 'raw'
      : (opts.deploymentDigestKind === 'raw' || opts.deploymentDigestKind === 'canonical' ? opts.deploymentDigestKind : fail('INVALID_INPUT'));

    let expectedRaw = opts.expectedRawSha256 === undefined ? undefined : hex64(opts.expectedRawSha256);
    let expectedCanonical = opts.expectedCanonicalSha256 === undefined ? undefined : hex64(opts.expectedCanonicalSha256);

    if (opts.deployment !== undefined) {
      const dep = validateEvmDeployment(opts.deployment);
      if (digestKind === 'raw') {
        if (expectedRaw !== undefined && expectedRaw !== dep.artifactSha256) return fail('DIGEST_MISMATCH');
        expectedRaw = dep.artifactSha256;
      } else {
        if (expectedCanonical !== undefined && expectedCanonical !== dep.artifactSha256) return fail('DIGEST_MISMATCH');
        expectedCanonical = dep.artifactSha256;
      }
    }
    if (expectedRaw === undefined && expectedCanonical === undefined) return fail('INVALID_INPUT');

    const parsed = parseStrictArtifactJson(copy);
    const canonicalUtf8 = utf8Encoder.encode(canonicalizeJson(parsed));
    const [rawSha256, canonicalSha256] = await Promise.all([
      digestSha256Hex(copy, sha256),
      digestSha256Hex(canonicalUtf8, sha256),
    ]);
    if (expectedRaw !== undefined && rawSha256 !== expectedRaw) return fail('DIGEST_MISMATCH');
    if (expectedCanonical !== undefined && canonicalSha256 !== expectedCanonical) return fail('DIGEST_MISMATCH');

    const entries = ownArray(parsed, ABI_IDL_LIMITS.maxAbiItems, 'INVALID_ABI_ENTRY');
    if (entries.length === 0) return fail('INVALID_ABI_ENTRY');

    const seenFunctions = new Set<string>();
    const seenEvents = new Set<string>();
    const seenErrors = new Set<string>();
    const selectorRecord: Record<string, string> = Object.create(null) as Record<string, string>;
    let constructors = 0;

    for (const rawEntry of entries) {
      const entry = ownObject(rawEntry, ['type', 'name', 'inputs', 'outputs', 'stateMutability', 'anonymous'], ['type'], 'INVALID_ABI_ENTRY');
      const kind = entry.type;
      if (kind === 'fallback' || kind === 'receive') return fail('FORBIDDEN_CAPABILITY');
      if (kind === 'constructor') {
        if (++constructors > 1) return fail('INVALID_ABI_ENTRY');
        if (entry.stateMutability !== 'nonpayable') return fail('FORBIDDEN_CAPABILITY');
        const ctorInputs = ownArray(entry.inputs, ABI_IDL_LIMITS.maxAbiParams, 'INVALID_ABI_ENTRY')
          .map(item => canonicalAbiParamType(item, 0, false));
        if (ctorInputs.length !== 1 || ctorInputs[0] !== 'address[]') return fail('UNEXPECTED_SIGNATURE');
      } else if (kind === 'function') {
        if (typeof entry.name !== 'string' || !/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/.test(entry.name)) {
          return fail('INVALID_ABI_ENTRY');
        }
        checkForbiddenName(entry.name);
        if (entry.stateMutability !== 'pure' && entry.stateMutability !== 'view' &&
            entry.stateMutability !== 'nonpayable' && entry.stateMutability !== 'payable') {
          return fail('INVALID_ABI_ENTRY');
        }
        const inputs = ownArray(entry.inputs, ABI_IDL_LIMITS.maxAbiParams, 'INVALID_ABI_ENTRY')
          .map(item => canonicalAbiParamType(item, 0, false));
        const outputs = ownArray(entry.outputs, ABI_IDL_LIMITS.maxAbiParams, 'INVALID_ABI_ENTRY')
          .map(item => canonicalAbiParamType(item, 0, false));
        const sig = `${entry.name}(${inputs.join(',')})`;
        const outSig = `(${outputs.join(',')})`;
        if (seenFunctions.has(sig)) return fail('INVALID_ABI_ENTRY');
        const expected = REQUIRED_EVM_FN_BY_SIG.get(sig);
        if (!expected || expected.outputs !== outSig || expected.stateMutability !== entry.stateMutability) {
          return fail('UNEXPECTED_SIGNATURE');
        }
        seenFunctions.add(sig);
        selectorRecord[sig] = expected.selector;
      } else if (kind === 'event') {
        if (typeof entry.name !== 'string' || !/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/.test(entry.name)) {
          return fail('INVALID_ABI_ENTRY');
        }
        if (Object.hasOwn(entry, 'anonymous') && entry.anonymous !== false) return fail('INVALID_ABI_ENTRY');
        const inputs = ownArray(entry.inputs, ABI_IDL_LIMITS.maxAbiParams, 'INVALID_ABI_ENTRY')
          .map(item => canonicalAbiParamType(item, 0, true));
        const sig = `${entry.name}(${inputs.join(',')})`;
        if (seenEvents.has(sig)) return fail('INVALID_ABI_ENTRY');
        if (!REQUIRED_EVM_EVENT_SET.has(sig)) return fail('UNEXPECTED_SIGNATURE');
        seenEvents.add(sig);
      } else if (kind === 'error') {
        if (typeof entry.name !== 'string' || !/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/.test(entry.name)) {
          return fail('INVALID_ABI_ENTRY');
        }
        const inputs = ownArray(entry.inputs, ABI_IDL_LIMITS.maxAbiParams, 'INVALID_ABI_ENTRY')
          .map(item => canonicalAbiParamType(item, 0, false));
        const sig = `${entry.name}(${inputs.join(',')})`;
        if (seenErrors.has(sig)) return fail('INVALID_ABI_ENTRY');
        seenErrors.add(sig);
      } else {
        return fail('INVALID_ABI_ENTRY');
      }
    }

    if (seenFunctions.size !== REQUIRED_EVM_ESCROW_FUNCTIONS.length || seenEvents.size !== REQUIRED_EVM_ESCROW_EVENTS.length) {
      return fail('MISSING_REQUIRED_SIGNATURE');
    }

    const sortedFunctions = [...seenFunctions].sort(compareCodeUnits);
    const sortedEvents = [...seenEvents].sort(compareCodeUnits);
    const orderedSelectors: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const sig of sortedFunctions) orderedSelectors[sig] = selectorRecord[sig]!;

    return Object.freeze({
      ok: true,
      value: Object.freeze({
        chain: 'evm' as const,
        protocolVersion: 1 as const,
        rawSha256,
        canonicalSha256,
        byteLength: copy.byteLength,
        functionSignatures: Object.freeze(sortedFunctions),
        functionSelectors: Object.freeze(orderedSelectors),
        eventSignatures: Object.freeze(sortedEvents),
        hasFallbackOrReceive: false as const,
        immutableEscrowVerified: true as const,
        digestBinding: expectedRaw !== undefined && expectedCanonical !== undefined ? 'both' : expectedRaw !== undefined ? 'raw' : 'canonical',
        releaseEnabled: false as const,
      }),
    });
  } catch (error) {
    return Object.freeze({ ok: false, error: Object.freeze({ code: errorCodeOf(error) }) });
  }
}

interface ParsedIdlAccount {
  readonly name: string;
  readonly writable: boolean;
  readonly signer: boolean;
  readonly address?: string;
}

function parseDiscriminator(input: unknown): Uint8Array {
  const bytes = ownArray(input, 8, 'INVALID_IDL_ENTRY');
  if (bytes.length !== 8) return fail('INVALID_IDL_ENTRY');
  const out = new Uint8Array(8);
  for (let i = 0; i < 8; i++) {
    const b = bytes[i];
    if (typeof b !== 'number' || !Number.isInteger(b) || b < 0 || b > 255) return fail('INVALID_IDL_ENTRY');
    out[i] = b;
  }
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function parseIdlInstructionAccount(input: unknown): ParsedIdlAccount {
  const acc = ownObject(
    input,
    ['name', 'docs', 'writable', 'signer', 'optional', 'address', 'pda', 'relations'],
    ['name'],
    'INVALID_IDL_ENTRY',
  );
  if (typeof acc.name !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(acc.name)) return fail('INVALID_IDL_ENTRY');
  if (FORBIDDEN_SOLANA_ACCOUNT_NAMES.has(acc.name)) return fail('FORBIDDEN_CAPABILITY');
  if (Object.hasOwn(acc, 'writable') && typeof acc.writable !== 'boolean') return fail('INVALID_IDL_ENTRY');
  if (Object.hasOwn(acc, 'signer') && typeof acc.signer !== 'boolean') return fail('INVALID_IDL_ENTRY');
  if (Object.hasOwn(acc, 'optional') && typeof acc.optional !== 'boolean') return fail('INVALID_IDL_ENTRY');
  let address: string | undefined;
  if (Object.hasOwn(acc, 'address')) {
    address = solanaPubkey(acc.address, 'INVALID_IDL_ENTRY');
    if (address === FORBIDDEN_TOKEN_2022_PROGRAM_ID || FORBIDDEN_WRAPPED_SOL_MINTS.includes(address)) {
      return fail('FORBIDDEN_CAPABILITY');
    }
  }
  const base = { name: acc.name, writable: acc.writable === true, signer: acc.signer === true };
  return address === undefined ? base : { ...base, address };
}

function checkSolanaInstructionAccounts(name: RequiredSolanaInstructionName, accounts: readonly ParsedIdlAccount[]): void {
  const byName = new Map<string, ParsedIdlAccount>();
  for (const acc of accounts) {
    if (byName.has(acc.name)) return fail('INVALID_IDL_ENTRY');
    byName.set(acc.name, acc);
  }
  const requireAcc = (accName: string, rules: { signer?: boolean; writable?: boolean; address?: string }) => {
    const found = byName.get(accName);
    if (!found) return fail('INVALID_IDL_ENTRY');
    if (rules.signer !== undefined && found.signer !== rules.signer) return fail('INVALID_IDL_ENTRY');
    if (rules.writable !== undefined && found.writable !== rules.writable) return fail('INVALID_IDL_ENTRY');
    if (rules.address !== undefined && found.address !== rules.address) return fail('INVALID_IDL_ENTRY');
  };
  const signers = accounts.filter(acc => acc.signer).map(acc => acc.name);

  if (name === 'fund_native') {
    requireAcc('seller', { signer: true, writable: true });
    requireAcc('escrow', { writable: true });
    requireAcc('buyer', { writable: true });
    requireAcc('system_program', { address: SYSTEM_PROGRAM_ID });
    if (signers.length !== 1 || signers[0] !== 'seller') return fail('FORBIDDEN_CAPABILITY');
  } else if (name === 'fund_spl') {
    requireAcc('seller', { signer: true, writable: true });
    requireAcc('escrow', { writable: true });
    requireAcc('mint', {});
    requireAcc('seller_token', { writable: true });
    requireAcc('vault', { writable: true });
    requireAcc('token_program', { address: ORIGINAL_SPL_TOKEN_PROGRAM_ID });
    requireAcc('system_program', { address: SYSTEM_PROGRAM_ID });
    if (signers.length !== 1 || signers[0] !== 'seller') return fail('FORBIDDEN_CAPABILITY');
  } else if (name === 'release') {
    requireAcc('seller', { signer: true });
    requireAcc('escrow', { writable: true });
    if (signers.length !== 1 || signers[0] !== 'seller') return fail('FORBIDDEN_CAPABILITY');
  } else if (name === 'refund') {
    requireAcc('escrow', { writable: true });
    if (signers.length !== 0) return fail('FORBIDDEN_CAPABILITY');
  } else if (name === 'payout_native') {
    requireAcc('escrow', { writable: true });
    requireAcc('recipient', { writable: true });
    if (signers.length !== 0) return fail('FORBIDDEN_CAPABILITY');
  } else if (name === 'payout_spl') {
    requireAcc('escrow', { writable: true });
    requireAcc('vault', { writable: true });
    requireAcc('mint', {});
    requireAcc('destination', { writable: true });
    requireAcc('token_program', { address: ORIGINAL_SPL_TOKEN_PROGRAM_ID });
    if (signers.length !== 0) return fail('FORBIDDEN_CAPABILITY');
  }
}

const REQUIRED_SOLANA_IX_SET = new Set<string>(REQUIRED_SOLANA_ESCROW_INSTRUCTIONS);

/**
 * Offline cryptographic & structural verification of a Solana Anchor IDL artifact.
 * Verifies exact program address binding, SHA-256 digest binding, exact immutable
 * instruction inventory (`fund_native`, `fund_spl`, `release`, `refund`, `payout_native`,
 * `payout_spl`), authentic 8-byte Anchor SHA-256 discriminators, and refuses admin/upgrade/
 * arbitrator instructions or Token-2022/wrapped-SOL program bindings.
 */
export async function verifySolanaIdlIdentity(
  rawIdlBytes: Uint8Array,
  options: VerifySolanaIdlOptions,
): Promise<AbiIdlResult<VerifiedSolanaIdlIdentity>> {
  try {
    const copy = snapshotBytes(rawIdlBytes, ABI_IDL_LIMITS.artifactBytes);
    const opts = ownObject(
      options,
      ['expectedProgramAddress', 'expectedRawSha256', 'expectedCanonicalSha256', 'deployment', 'deploymentDigestKind', 'sha256'],
      [],
      'INVALID_INPUT',
    );
    const sha256 = opts.sha256 === undefined ? undefined : (typeof opts.sha256 === 'function' ? opts.sha256 as Sha256DigestFn : fail('INVALID_INPUT'));
    const digestKind = opts.deploymentDigestKind === undefined
      ? 'raw'
      : (opts.deploymentDigestKind === 'raw' || opts.deploymentDigestKind === 'canonical' ? opts.deploymentDigestKind : fail('INVALID_INPUT'));

    let expectedProgram = opts.expectedProgramAddress === undefined ? undefined : solanaPubkey(opts.expectedProgramAddress);
    let expectedRaw = opts.expectedRawSha256 === undefined ? undefined : hex64(opts.expectedRawSha256);
    let expectedCanonical = opts.expectedCanonicalSha256 === undefined ? undefined : hex64(opts.expectedCanonicalSha256);

    if (opts.deployment !== undefined) {
      const dep = validateSolanaDeployment(opts.deployment);
      if (expectedProgram !== undefined && expectedProgram !== dep.address) return fail('PROGRAM_ADDRESS_MISMATCH');
      expectedProgram = dep.address;
      if (digestKind === 'raw') {
        if (expectedRaw !== undefined && expectedRaw !== dep.artifactSha256) return fail('DIGEST_MISMATCH');
        expectedRaw = dep.artifactSha256;
      } else {
        if (expectedCanonical !== undefined && expectedCanonical !== dep.artifactSha256) return fail('DIGEST_MISMATCH');
        expectedCanonical = dep.artifactSha256;
      }
    }
    if (expectedProgram === undefined) return fail('INVALID_INPUT');
    if (expectedRaw === undefined && expectedCanonical === undefined) return fail('INVALID_INPUT');

    const parsed = parseStrictArtifactJson(copy);
    const canonicalUtf8 = utf8Encoder.encode(canonicalizeJson(parsed));
    const [rawSha256, canonicalSha256] = await Promise.all([
      digestSha256Hex(copy, sha256),
      digestSha256Hex(canonicalUtf8, sha256),
    ]);
    if (expectedRaw !== undefined && rawSha256 !== expectedRaw) return fail('DIGEST_MISMATCH');
    if (expectedCanonical !== undefined && canonicalSha256 !== expectedCanonical) return fail('DIGEST_MISMATCH');

    const idl = ownObject(
      parsed,
      ['address', 'metadata', 'docs', 'instructions', 'accounts', 'events', 'errors', 'types', 'constants'],
      ['address', 'metadata', 'instructions'],
      'INVALID_IDL_ENTRY',
    );
    const programAddress = solanaPubkey(idl.address, 'INVALID_IDL_ENTRY');
    if (programAddress !== expectedProgram) return fail('PROGRAM_ADDRESS_MISMATCH');

    const metadata = ownObject(
      idl.metadata,
      ['name', 'version', 'spec', 'description', 'repository', 'dependencies', 'contact', 'deployments'],
      ['name', 'version', 'spec'],
      'INVALID_IDL_ENTRY',
    );
    if (typeof metadata.name !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(metadata.name) ||
        typeof metadata.version !== 'string' || metadata.version.length < 1 || metadata.version.length > 64 ||
        typeof metadata.spec !== 'string' || metadata.spec.length < 1 || metadata.spec.length > 32) {
      return fail('INVALID_IDL_ENTRY');
    }

    const instructions = ownArray(idl.instructions, ABI_IDL_LIMITS.maxIdlInstructions, 'INVALID_IDL_ENTRY');
    const seenInstructions = new Set<string>();
    const discriminatorMap: Record<string, string> = Object.create(null) as Record<string, string>;

    for (const rawIx of instructions) {
      const ix = ownObject(rawIx, ['name', 'docs', 'discriminator', 'accounts', 'args', 'returns'], ['name', 'discriminator', 'accounts', 'args'], 'INVALID_IDL_ENTRY');
      if (typeof ix.name !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(ix.name)) return fail('INVALID_IDL_ENTRY');
      checkForbiddenName(ix.name);
      if (seenInstructions.has(ix.name)) return fail('INVALID_IDL_ENTRY');
      if (!REQUIRED_SOLANA_IX_SET.has(ix.name)) return fail('UNEXPECTED_SIGNATURE');

      const disc = parseDiscriminator(ix.discriminator);
      const expectedDisc = (await digestSha256Bytes(utf8Encoder.encode(`global:${ix.name}`), sha256)).subarray(0, 8);
      if (!bytesEqual(disc, expectedDisc)) return fail('INVALID_IDL_ENTRY');

      const ixAccounts = ownArray(ix.accounts, ABI_IDL_LIMITS.maxIdlAccounts, 'INVALID_IDL_ENTRY').map(parseIdlInstructionAccount);
      checkSolanaInstructionAccounts(ix.name as RequiredSolanaInstructionName, ixAccounts);

      const ixArgs = ownArray(ix.args, ABI_IDL_LIMITS.maxAbiParams, 'INVALID_IDL_ENTRY');
      for (const rawArg of ixArgs) {
        const arg = ownObject(rawArg, ['name', 'docs', 'type'], ['name', 'type'], 'INVALID_IDL_ENTRY');
        if (typeof arg.name !== 'string' || arg.name.length < 1 || arg.name.length > 64) return fail('INVALID_IDL_ENTRY');
      }

      seenInstructions.add(ix.name);
      discriminatorMap[ix.name] = Array.from(disc, byte => byte.toString(16).padStart(2, '0')).join('');
    }

    if (seenInstructions.size !== REQUIRED_SOLANA_ESCROW_INSTRUCTIONS.length) {
      return fail('MISSING_REQUIRED_SIGNATURE');
    }

    const accountNames: string[] = [];
    if (Object.hasOwn(idl, 'accounts')) {
      const idlAccounts = ownArray(idl.accounts, ABI_IDL_LIMITS.maxIdlAccounts, 'INVALID_IDL_ENTRY');
      const seenAccounts = new Set<string>();
      for (const rawAcc of idlAccounts) {
        const acc = ownObject(rawAcc, ['name', 'discriminator'], ['name', 'discriminator'], 'INVALID_IDL_ENTRY');
        if (typeof acc.name !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(acc.name)) return fail('INVALID_IDL_ENTRY');
        if (seenAccounts.has(acc.name)) return fail('INVALID_IDL_ENTRY');
        const disc = parseDiscriminator(acc.discriminator);
        const expectedDisc = (await digestSha256Bytes(utf8Encoder.encode(`account:${acc.name}`), sha256)).subarray(0, 8);
        if (!bytesEqual(disc, expectedDisc)) return fail('INVALID_IDL_ENTRY');
        seenAccounts.add(acc.name);
        accountNames.push(acc.name);
      }
    }
    if (!accountNames.includes('EscrowV1')) return fail('MISSING_REQUIRED_SIGNATURE');

    if (Object.hasOwn(idl, 'events')) {
      const events = ownArray(idl.events, ABI_IDL_LIMITS.maxIdlEvents, 'INVALID_IDL_ENTRY');
      const seenEvents = new Set<string>();
      for (const rawEv of events) {
        const ev = ownObject(rawEv, ['name', 'discriminator'], ['name', 'discriminator'], 'INVALID_IDL_ENTRY');
        if (typeof ev.name !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(ev.name)) return fail('INVALID_IDL_ENTRY');
        if (seenEvents.has(ev.name)) return fail('INVALID_IDL_ENTRY');
        const disc = parseDiscriminator(ev.discriminator);
        const expectedDisc = (await digestSha256Bytes(utf8Encoder.encode(`event:${ev.name}`), sha256)).subarray(0, 8);
        if (!bytesEqual(disc, expectedDisc)) return fail('INVALID_IDL_ENTRY');
        seenEvents.add(ev.name);
      }
    }

    if (Object.hasOwn(idl, 'errors')) {
      const errors = ownArray(idl.errors, ABI_IDL_LIMITS.maxIdlErrors, 'INVALID_IDL_ENTRY');
      for (const rawErr of errors) {
        const err = ownObject(rawErr, ['code', 'name', 'msg'], ['code', 'name'], 'INVALID_IDL_ENTRY');
        if (typeof err.code !== 'number' || !Number.isInteger(err.code) || err.code < 0 ||
            typeof err.name !== 'string' || err.name.length < 1 || err.name.length > 64) {
          return fail('INVALID_IDL_ENTRY');
        }
      }
    }

    const sortedInstructions = [...seenInstructions].sort(compareCodeUnits);
    const orderedDiscriminators: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const name of sortedInstructions) orderedDiscriminators[name] = discriminatorMap[name]!;
    accountNames.sort(compareCodeUnits);

    return Object.freeze({
      ok: true,
      value: Object.freeze({
        chain: 'solana' as const,
        protocolVersion: 1 as const,
        programAddress,
        programName: metadata.name,
        idlVersion: metadata.version,
        rawSha256,
        canonicalSha256,
        byteLength: copy.byteLength,
        instructions: Object.freeze(sortedInstructions),
        instructionDiscriminators: Object.freeze(orderedDiscriminators),
        accounts: Object.freeze(accountNames),
        immutableEscrowVerified: true as const,
        digestBinding: expectedRaw !== undefined && expectedCanonical !== undefined ? 'both' : expectedRaw !== undefined ? 'raw' : 'canonical',
        releaseEnabled: false as const,
      }),
    });
  } catch (error) {
    return Object.freeze({ ok: false, error: Object.freeze({ code: errorCodeOf(error) }) });
  }
}

/**
 * Chain-dispatching offline artifact identity verifier bound to a G11 DeploymentV1 record.
 */
export async function verifyDeploymentArtifactIdentity(
  rawArtifactBytes: Uint8Array,
  deployment: DeploymentV1,
  options: {
    readonly expectedCanonicalSha256?: string;
    readonly deploymentDigestKind?: 'raw' | 'canonical';
    readonly sha256?: Sha256DigestFn;
  } = {},
): Promise<AbiIdlResult<VerifiedEvmAbiIdentity | VerifiedSolanaIdlIdentity>> {
  try {
    const dep = ownObject(
      deployment,
      ['id', 'address', 'protocolVersion', 'artifactSha256', 'runtime', 'supportedAssetIds'],
      ['id', 'address', 'protocolVersion', 'artifactSha256', 'runtime', 'supportedAssetIds'],
      'INVALID_INPUT',
    );
    const runtime = ownObject(dep.runtime, undefined, ['kind'], 'INVALID_INPUT');
    const opts = ownObject(options, ['expectedCanonicalSha256', 'deploymentDigestKind', 'sha256'], [], 'INVALID_INPUT');
    const shared: {
      deployment: DeploymentV1;
      expectedCanonicalSha256?: string;
      deploymentDigestKind?: 'raw' | 'canonical';
      sha256?: Sha256DigestFn;
    } = { deployment };
    if (opts.expectedCanonicalSha256 !== undefined) shared.expectedCanonicalSha256 = opts.expectedCanonicalSha256 as string;
    if (opts.deploymentDigestKind !== undefined) shared.deploymentDigestKind = opts.deploymentDigestKind as 'raw' | 'canonical';
    if (opts.sha256 !== undefined) shared.sha256 = opts.sha256 as Sha256DigestFn;
    if (runtime.kind === 'evm-code') return verifyEvmAbiIdentity(rawArtifactBytes, shared);
    if (runtime.kind === 'solana-program') return verifySolanaIdlIdentity(rawArtifactBytes, shared);
    return fail('INVALID_INPUT');
  } catch (error) {
    return Object.freeze({ ok: false, error: Object.freeze({ code: errorCodeOf(error) }) });
  }
}
