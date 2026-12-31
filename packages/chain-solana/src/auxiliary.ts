/**
 * The two non-escrow instructions a payout message may carry. Pure data, frozen like instructions.ts.
 *
 * - Associated Token Account `CreateIdempotent` (solana-program/associated-token-account@fbf5379e,
 *   interface/src/instruction.rs): data `[1]`; accounts funding(w,s), ata(w), wallet, mint, System program, token
 *   program. Only the original SPL Token program and the canonical ATA are ever used here.
 * - System `Transfer` (solana-sdk@129a6da7, system-interface/src/instruction.rs): bincode u32 LE variant 2 then
 *   u64 LE lamports; accounts from(w,s), to(w). Used only to top up a native escrow's rent reserve (D5 "Rent").
 *
 * Nothing here can build `AdvanceNonceAccount` (variant 4): durable-nonce transactions are refused.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { ATA_PROGRAM_ID, SPL_PROGRAM_ID, SYSTEM_PROGRAM_ID } from './address.ts';
import { fail, U64_MAX } from './codec.ts';
import type { SolanaAccountMeta, SolanaInstruction } from './instructions.ts';

const SYSTEM_TRANSFER = 2;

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

function def(target: object, key: PropertyKey, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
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
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (ch >= 128) return fail('INVALID_INPUT');
    const digit = BASE58_MAP[ch]!;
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

function deriveSplAta(ownerBytes: Uint8Array, mintBytes: Uint8Array): string {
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

function meta(pubkey: string, isWritable: boolean, isSigner = false): SolanaAccountMeta {
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'pubkey', pubkey);
  def(out, 'isSigner', isSigner);
  def(out, 'isWritable', isWritable);
  return objectFreeze(out) as unknown as SolanaAccountMeta;
}

function makeInstruction(
  programId: string,
  accounts: readonly SolanaAccountMeta[],
  data: Uint8Array,
): SolanaInstruction {
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'programId', programId);
  def(out, 'accounts', objectFreeze(accounts));
  def(out, 'data', data);
  return objectFreeze(out) as unknown as SolanaInstruction;
}

/** CreateIdempotent for the canonical original-SPL-Token ATA of `owner`; `payer` funds its rent if created. */
export function buildCreateAtaIdempotent(payer: string, owner: string, mint: string): SolanaInstruction {
  decodeKey32(payer);
  const ownerBytes = decodeKey32(owner);
  const mintBytes = decodeKey32(mint);
  const ata = deriveSplAta(ownerBytes, mintBytes);
  const metas = new NativeArray<SolanaAccountMeta>(6);
  def(metas, 0, meta(payer, true, true));
  def(metas, 1, meta(ata, true));
  def(metas, 2, meta(owner, false));
  def(metas, 3, meta(mint, false));
  def(metas, 4, meta(SYSTEM_PROGRAM_ID, false));
  def(metas, 5, meta(SPL_PROGRAM_ID, false));
  const data = new NativeUint8Array(1);
  data[0] = 1;
  return makeInstruction(ATA_PROGRAM_ID, metas, data);
}

/** System transfer of `lamports` (1..u64) from a signer to a different account. */
export function buildSystemTransfer(from: string, to: string, lamports: bigint): SolanaInstruction {
  decodeKey32(from);
  decodeKey32(to);
  if (typeof lamports !== 'bigint' || lamports < 1n || lamports > U64_MAX || from === to) {
    return fail('INVALID_INPUT');
  }
  const metas = new NativeArray<SolanaAccountMeta>(2);
  def(metas, 0, meta(from, true, true));
  def(metas, 1, meta(to, true));
  const data = new NativeUint8Array(12);
  data[0] = SYSTEM_TRANSFER & 0xff;
  data[1] = (SYSTEM_TRANSFER >> 8) & 0xff;
  data[2] = (SYSTEM_TRANSFER >> 16) & 0xff;
  data[3] = SYSTEM_TRANSFER >>> 24;
  for (let i = 0, rest = lamports; i < 8; i++, rest >>= 8n) data[4 + i] = NativeNumber(rest & 0xffn);
  return makeInstruction(SYSTEM_PROGRAM_ID, metas, data);
}
