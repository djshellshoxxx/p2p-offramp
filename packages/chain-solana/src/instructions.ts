/**
 * Unsigned D5 instruction builders. Pure data: no message, blockhash, fee payer, signature or send. No
 * System Program instruction is ever produced, so a durable-nonce advance cannot be smuggled in here.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { createCoreError, createOperationId } from '../../domain/index.ts';
import type { CoreErrorCode, CoreResult } from '../../schemas/index.ts';
import { ATA_PROGRAM_ID, SYSTEM_PROGRAM_ID, SPL_PROGRAM_ID } from './address.ts';
import { isBoundSolanaTrade, type BoundSolanaTrade } from './bind.ts';
import { failureCode, fail, U64_MAX } from './codec.ts';

export interface SolanaAccountMeta { readonly pubkey: string; readonly isSigner: boolean; readonly isWritable: boolean }
/** `data` is a fresh copy per call (typed arrays cannot be frozen); everything else is frozen. */
export interface SolanaInstruction {
  readonly programId: string; readonly accounts: readonly SolanaAccountMeta[]; readonly data: Uint8Array;
}

const NativeUint8Array = Uint8Array;
const NativeArray = Array;
const NativeBigInt = BigInt;
const NativeNumber = Number;
const objectProto = Object.prototype;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const reflectApply = Reflect.apply;
const stringCharCodeAt = String.prototype.charCodeAt;

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Int8Array(128).fill(-1);
for (let i = 0; i < 58; i++) BASE58_MAP[reflectApply(stringCharCodeAt, BASE58, [i]) as number] = i;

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
const PDA_MARKER = new TextEncoder().encode('ProgramDerivedAddress');

function bytes8(
  b0: number, b1: number, b2: number, b3: number, b4: number, b5: number, b6: number, b7: number,
): Uint8Array {
  const out = new NativeUint8Array(8);
  out[0] = b0; out[1] = b1; out[2] = b2; out[3] = b3;
  out[4] = b4; out[5] = b5; out[6] = b6; out[7] = b7;
  return out;
}

const DISC_FUND_NATIVE = bytes8(0xec, 0xf0, 0x6f, 0xea, 0x0b, 0xe6, 0x65, 0x2b);
const DISC_FUND_SPL = bytes8(0x7e, 0xaf, 0x57, 0x9e, 0xc8, 0x3b, 0x6a, 0x50);
const DISC_RELEASE = bytes8(0xfd, 0xf9, 0x0f, 0xce, 0x1c, 0x7f, 0xc1, 0xf1);
const DISC_REFUND = bytes8(0x02, 0x60, 0xb7, 0xfb, 0x3f, 0xd0, 0x2e, 0x2e);
const DISC_PAYOUT_NATIVE = bytes8(0x24, 0x1e, 0xd8, 0xee, 0x67, 0x32, 0x62, 0x63);
const DISC_PAYOUT_SPL = bytes8(0x89, 0x0a, 0x23, 0xc6, 0x6d, 0xc0, 0x9e, 0x25);

function def(target: object, key: PropertyKey, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

function copyBytes(src: Uint8Array, len: number): Uint8Array {
  const out = new NativeUint8Array(len);
  for (let i = 0; i < len; i++) out[i] = src[i]!;
  return out;
}

function encodeBase58Local(bytes: Uint8Array, offset: number, length: number): string {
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

function decodeKey32(input: unknown): Uint8Array {
  if (typeof input !== 'string' || input.length < 32 || input.length > 44) return fail('INVALID_INPUT');
  let value = 0n;
  let leading = 0;
  let inPrefix = true;
  for (let i = 0; i < input.length; i++) {
    const code = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (code >= 128) return fail('INVALID_INPUT');
    const digit = BASE58_MAP[code]!;
    if (digit < 0) return fail('INVALID_INPUT');
    if (inPrefix && digit === 0) leading++;
    else inPrefix = false;
    value = value * 58n + NativeBigInt(digit);
  }
  const body = new NativeUint8Array(32);
  let bodyLen = 0;
  for (let rest = value; rest > 0n; rest >>= 8n) {
    if (bodyLen >= 32) return fail('INVALID_INPUT');
    body[bodyLen++] = NativeNumber(rest & 0xffn);
  }
  if (leading + bodyLen !== 32) return fail('INVALID_INPUT');
  const out = new NativeUint8Array(32);
  for (let i = 0; i < bodyLen; i++) out[leading + i] = body[bodyLen - 1 - i]!;
  if (encodeBase58Local(out, 0, 32) !== input) return fail('INVALID_INPUT');
  return out;
}

const SPL_PROGRAM_BYTES = decodeKey32(SPL_PROGRAM_ID);
const ATA_PROGRAM_BYTES = decodeKey32(ATA_PROGRAM_ID);

function isOnCurve32(bytes32: Uint8Array): boolean {
  let y = 0n;
  for (let index = 31; index >= 0; index--) y = (y << 8n) | NativeBigInt(bytes32[index]!);
  y = (y & ((1n << 255n) - 1n)) % P;
  const y2 = y * y % P;
  const u = (y2 - 1n + P) % P, v = (D * y2 + 1n) % P;
  const legendre = modPow(u * v % P, (P - 1n) / 2n);
  return legendre === 0n || legendre === 1n;
}

/** Local prototype-immune canonical original-SPL ATA derivation (matches address.ts). */
function deriveSplAta(owner: string, mint: string): string {
  const ownerBytes = decodeKey32(owner);
  const mintBytes = decodeKey32(mint);
  const buf = new NativeUint8Array(150);
  for (let i = 0; i < 32; i++) {
    buf[i] = ownerBytes[i]!;
    buf[32 + i] = SPL_PROGRAM_BYTES[i]!;
    buf[64 + i] = mintBytes[i]!;
    buf[97 + i] = ATA_PROGRAM_BYTES[i]!;
  }
  for (let i = 0; i < 21; i++) buf[129 + i] = PDA_MARKER[i]!;
  for (let bump = 255; bump >= 0; bump--) {
    buf[96] = bump;
    let candidate: Uint8Array;
    try { candidate = sha256(buf); } catch { return fail('INVALID_INPUT'); }
    if (!isOnCurve32(candidate)) return encodeBase58Local(candidate, 0, 32);
  }
  return fail('INVALID_INPUT');
}

function hexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function writeHex32(target: Uint8Array, offset: number, input: unknown): void {
  if (typeof input !== 'string' || input.length !== 64) return fail('INVALID_INPUT');
  for (let i = 0; i < 32; i++) {
    const hi = hexNibble(reflectApply(stringCharCodeAt, input, [i * 2]) as number);
    const lo = hexNibble(reflectApply(stringCharCodeAt, input, [i * 2 + 1]) as number);
    if (hi < 0 || lo < 0) return fail('INVALID_INPUT');
    target[offset + i] = (hi << 4) | lo;
  }
}

function writeDecimalU64LE(target: Uint8Array, offset: number, input: unknown): void {
  if (typeof input !== 'string' || input.length < 1 || input.length > 20) return fail('INVALID_INPUT');
  if (input.length > 1 && (reflectApply(stringCharCodeAt, input, [0]) as number) === 48) return fail('INVALID_INPUT');
  let value = 0n;
  for (let i = 0; i < input.length; i++) {
    const code = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (code < 48 || code > 57) return fail('INVALID_INPUT');
    value = value * 10n + NativeBigInt(code - 48);
  }
  if (value > U64_MAX) return fail('INVALID_INPUT');
  for (let i = 0; i < 8; i++, value >>= 8n) target[offset + i] = NativeNumber(value & 0xffn);
}

function meta(pubkey: string, isWritable: boolean, isSigner = false): SolanaAccountMeta {
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'pubkey', pubkey);
  def(out, 'isSigner', isSigner);
  def(out, 'isWritable', isWritable);
  return objectFreeze(out) as unknown as SolanaAccountMeta;
}

function freezeMetas(items: readonly SolanaAccountMeta[], count: number): readonly SolanaAccountMeta[] {
  const arr = new NativeArray<SolanaAccountMeta>(count);
  for (let i = 0; i < count; i++) def(arr, i, items[i]!);
  return objectFreeze(arr);
}

function result(build: () => SolanaInstruction): CoreResult<SolanaInstruction> {
  try {
    const out = objectCreate(objectProto) as Record<string, unknown>;
    def(out, 'ok', true);
    def(out, 'value', build());
    return out as unknown as CoreResult<SolanaInstruction>;
  } catch (error) {
    const code: CoreErrorCode = failureCode(error, 'INVALID_INPUT');
    const ctx = objectCreate(objectProto) as Record<string, unknown>;
    def(ctx, 'operationId', createOperationId());
    def(ctx, 'readOnly', true);
    const out = objectCreate(objectProto) as Record<string, unknown>;
    def(out, 'ok', false);
    def(out, 'error', createCoreError(code, ctx as { readonly operationId: string; readonly readOnly: boolean }));
    return out as unknown as CoreResult<SolanaInstruction>;
  }
}

function instruction(
  trade: BoundSolanaTrade,
  accounts: readonly SolanaAccountMeta[],
  accountCount: number,
  data: Uint8Array,
  dataLen: number,
): SolanaInstruction {
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'programId', trade.deployment.address);
  def(out, 'accounts', freezeMetas(accounts, accountCount));
  def(out, 'data', copyBytes(data, dataLen));
  return objectFreeze(out) as unknown as SolanaInstruction;
}

/** Only branded trades from bindSolanaTrade, of the expected asset kind. */
function branded(trade: unknown, kind?: 'native' | 'spl'): BoundSolanaTrade {
  if (!isBoundSolanaTrade(trade)) return fail('INVALID_INPUT');
  if (kind !== undefined && trade.terms.assetKind !== kind) return fail('INVALID_INPUT');
  return trade;
}

/** 8-byte discriminator + FundArgs (192 bytes): order_id, buyer, 3 hashes, 4 u64 LE. */
function fundData(disc: Uint8Array, trade: BoundSolanaTrade): Uint8Array {
  const terms = trade.terms;
  const out = new NativeUint8Array(200);
  for (let i = 0; i < 8; i++) out[i] = disc[i]!;
  writeHex32(out, 8, terms.orderId);
  const buyerBytes = decodeKey32(terms.buyer);
  for (let i = 0; i < 32; i++) out[40 + i] = buyerBytes[i]!;
  writeHex32(out, 72, terms.privateAgreementHash);
  writeHex32(out, 104, terms.capabilitiesHash);
  writeHex32(out, 136, terms.sellerNonce);
  writeDecimalU64LE(out, 168, terms.revision);
  writeDecimalU64LE(out, 176, terms.amountBaseUnits);
  writeDecimalU64LE(out, 184, terms.acceptBeforeSeconds);
  writeDecimalU64LE(out, 192, terms.escrowExpirySeconds);
  return out;
}

export function buildFundNative(trade: BoundSolanaTrade): CoreResult<SolanaInstruction> {
  return result(() => {
    const bound = branded(trade, 'native');
    const metas = new NativeArray<SolanaAccountMeta>(4);
    def(metas, 0, meta(bound.terms.seller, true, true));
    def(metas, 1, meta(bound.escrow.address, true));
    def(metas, 2, meta(bound.terms.buyer, true));
    def(metas, 3, meta(SYSTEM_PROGRAM_ID, false));
    return instruction(bound, metas, 4, fundData(DISC_FUND_NATIVE, bound), 200);
  });
}

export function buildFundSpl(trade: BoundSolanaTrade, sellerTokenAccount: string): CoreResult<SolanaInstruction> {
  return result(() => {
    const bound = branded(trade, 'spl');
    const mint = bound.terms.mint;
    const vault = bound.vault?.address;
    if (mint === null || vault === undefined) return fail('INVALID_INPUT');
    decodeKey32(sellerTokenAccount);
    const source = sellerTokenAccount;
    if (source === bound.escrow.address || source === vault || source === mint) return fail('INVALID_INPUT');
    const metas = new NativeArray<SolanaAccountMeta>(7);
    def(metas, 0, meta(bound.terms.seller, true, true));
    def(metas, 1, meta(bound.escrow.address, true));
    def(metas, 2, meta(mint, false));
    def(metas, 3, meta(source, true));
    def(metas, 4, meta(vault, true));
    def(metas, 5, meta(SPL_PROGRAM_ID, false));
    def(metas, 6, meta(SYSTEM_PROGRAM_ID, false));
    return instruction(bound, metas, 7, fundData(DISC_FUND_SPL, bound), 200);
  });
}

/** Seller signs read-only; the program requires it to equal the stored seller. */
export function buildRelease(trade: BoundSolanaTrade): CoreResult<SolanaInstruction> {
  return result(() => {
    const bound = branded(trade);
    const metas = new NativeArray<SolanaAccountMeta>(2);
    def(metas, 0, meta(bound.terms.seller, false, true));
    def(metas, 1, meta(bound.escrow.address, true));
    return instruction(bound, metas, 2, DISC_RELEASE, 8);
  });
}

/** Permissionless after the deadline: only the escrow account. */
export function buildRefund(trade: BoundSolanaTrade): CoreResult<SolanaInstruction> {
  return result(() => {
    const bound = branded(trade);
    const metas = new NativeArray<SolanaAccountMeta>(1);
    def(metas, 0, meta(bound.escrow.address, true));
    return instruction(bound, metas, 1, DISC_REFUND, 8);
  });
}

/** Recipient follows the terminal state: buyer after release, seller after refund. */
export function buildPayout(trade: BoundSolanaTrade, outcome: 'released' | 'refunded'): CoreResult<SolanaInstruction> {
  return result(() => {
    const bound = branded(trade);
    if (outcome !== 'released' && outcome !== 'refunded') return fail('INVALID_INPUT');
    const recipient = outcome === 'released' ? bound.terms.buyer : bound.terms.seller;
    if (bound.terms.assetKind === 'native') {
      const metas = new NativeArray<SolanaAccountMeta>(2);
      def(metas, 0, meta(bound.escrow.address, true));
      def(metas, 1, meta(recipient, true));
      return instruction(bound, metas, 2, DISC_PAYOUT_NATIVE, 8);
    }
    const mint = bound.terms.mint;
    const vault = bound.vault?.address;
    if (mint === null || vault === undefined) return fail('INVALID_INPUT');
    const metas = new NativeArray<SolanaAccountMeta>(5);
    def(metas, 0, meta(bound.escrow.address, true));
    def(metas, 1, meta(vault, true));
    def(metas, 2, meta(mint, false));
    def(metas, 3, meta(deriveSplAta(recipient, mint), true));
    def(metas, 4, meta(SPL_PROGRAM_ID, false));
    return instruction(bound, metas, 5, DISC_PAYOUT_SPL, 8);
  });
}
