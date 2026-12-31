/** Account byte decoders for the D5 escrow and the loader, sysvar and SPL Token accounts it depends on. */
import { sha256 } from '@noble/hashes/sha2.js';
import type { CoreErrorCode } from '../../schemas/index.ts';
import { SPL_PROGRAM_ID } from './address.ts';
import { fail } from './codec.ts';

/** PROPOSED (pending release-owner confirmation): SHA-256 of ProgramData bytes [45..end), untrimmed. */
export const PROGRAM_DATA_HASH_METHOD = 'loader-v3-programdata-region/v1';
export const MAX_PROGRAM_DATA_REGION_BYTES = 1_048_576;
export const PROGRAM_DATA_HEADER_BYTES = 45;
export const ESCROW_BYTES = 222;
export const PROGRAM_BYTES = 36;
export const CLOCK_BYTES = 40;
export const RENT_BYTES = 17;
export const TOKEN_ACCOUNT_BYTES = 165;
export const MINT_BYTES = 82;
const ESCROW_DISCRIMINATOR = '1a5ac1dabcfb8bd3';
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const HEX = '0123456789abcdef';

export interface EscrowAccountV1 {
  readonly escrowBump: number; readonly vaultBump: number; readonly state: 'funded' | 'released' | 'refunded';
  readonly paidOut: boolean; readonly assetKind: 'native' | 'spl'; readonly seller: string; readonly buyer: string;
  readonly mint: string | null; readonly tokenProgram: string | null; readonly amountBaseUnits: string;
  readonly deadlineSeconds: string; readonly termsHash: string; readonly sellerNonce: string;
}
export interface TokenAccountV1 {
  readonly mint: string; readonly owner: string; readonly amount: bigint; readonly frozen: boolean;
}
export interface MintV1 { readonly decimals: number; readonly freezeAuthority: string | null }
export interface ClockV1 { readonly slot: bigint; readonly unixTimestamp: bigint }
export interface ProgramDataV1 { readonly deploySlot: bigint; readonly sha256: string }

const NativeUint8Array = Uint8Array;
const NativeBigInt = BigInt;
const NativeNumber = Number;
const uint8Proto = NativeUint8Array.prototype;
const objectProto = Object.prototype;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectIs = Object.is;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const reflectApply = Reflect.apply;
const numberIsSafeInteger = NativeNumber.isSafeInteger;
const bigIntToString = NativeBigInt.prototype.toString;
const typedArrayProto = objectGetPrototypeOf(uint8Proto) as object;
const typedArrayBackingGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'buffer')!.get!;
const typedArrayByteOffsetGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteOffset')!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get!;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get!;
const backingProto = objectGetPrototypeOf(
  reflectApply(typedArrayBackingGet, new NativeUint8Array(0), []),
) as object;
const backingByteLengthGet = objectGetOwnPropertyDescriptor(backingProto, 'byteLength')!.get!;
const backingDetachedGet = objectGetOwnPropertyDescriptor(backingProto, 'detached')?.get;
const backingResizableGet = objectGetOwnPropertyDescriptor(backingProto, 'resizable')?.get;

function def(target: object, key: string, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

/** Validates a strict non-shared, non-detached, non-resizable Uint8Array and snapshots its bytes once. */
function snapshotBytes(
  input: unknown,
  minLen: number,
  maxLen: number,
  code: CoreErrorCode = 'INTEGRITY_FAILURE',
): Uint8Array {
  if (typeof input !== 'object' || input === null) return fail(code);
  let tag: unknown;
  let proto: unknown;
  try {
    tag = reflectApply(typedArrayTagGet, input, []);
    if (tag !== 'Uint8Array') return fail(code);
    proto = objectGetPrototypeOf(input);
  } catch { return fail(code); }
  if (proto !== uint8Proto) return fail(code);
  let backing: unknown;
  let byteOffset: number;
  let byteLength: number;
  let backingLen: number;
  try {
    backing = reflectApply(typedArrayBackingGet, input, []);
    if (typeof backing !== 'object' || backing === null || objectGetPrototypeOf(backing) !== backingProto) {
      return fail(code);
    }
    if (backingDetachedGet !== undefined && reflectApply(backingDetachedGet, backing, []) === true) {
      return fail(code);
    }
    if (backingResizableGet !== undefined && reflectApply(backingResizableGet, backing, []) === true) {
      return fail(code);
    }
    byteOffset = reflectApply(typedArrayByteOffsetGet, input, []) as number;
    byteLength = reflectApply(typedArrayByteLengthGet, input, []) as number;
    backingLen = reflectApply(backingByteLengthGet, backing, []) as number;
  } catch { return fail(code); }
  if (
    !numberIsSafeInteger(byteOffset) || !numberIsSafeInteger(byteLength) || !numberIsSafeInteger(backingLen) ||
    byteOffset < 0 || byteLength < minLen || byteLength > maxLen || byteOffset + byteLength > backingLen
  ) {
    return fail(code);
  }
  const view = new NativeUint8Array(backing as never, byteOffset, byteLength);
  const copy = new NativeUint8Array(byteLength);
  for (let i = 0; i < byteLength; i++) copy[i] = view[i]!;
  return copy;
}

function readU32At(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16) | (bytes[offset + 3]! << 24)) >>> 0
  );
}

function readU64At(bytes: Uint8Array, offset: number): bigint {
  let value = 0n;
  for (let i = 7; i >= 0; i--) value = (value << 8n) | NativeBigInt(bytes[offset + i]!);
  return value;
}

function readI64At(bytes: Uint8Array, offset: number): bigint {
  const raw = readU64At(bytes, offset);
  return raw >= 1n << 63n ? raw - (1n << 64n) : raw;
}

function hexRange(bytes: Uint8Array, offset: number, length: number): string {
  let out = '';
  const end = offset + length;
  for (let i = offset; i < end; i++) {
    const b = bytes[i]!;
    out += HEX[(b >> 4) & 0x0f]! + HEX[b & 0x0f]!;
  }
  return out;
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

function isZero32(bytes: Uint8Array, offset: number): boolean {
  for (let i = 0; i < 32; i++) if (bytes[offset + i] !== 0) return false;
  return true;
}

function digestHex(bytes: Uint8Array, code: CoreErrorCode): string {
  let digest: Uint8Array;
  try { digest = sha256(bytes); } catch { return fail(code); }
  return hexRange(digest, 0, 32);
}

/** COption tags are exactly [0,0,0,0] (None) or [1,0,0,0] (Some); the body of None is ignored. */
function optionTag(bytes: Uint8Array, offset: number): boolean {
  const tag = readU32At(bytes, offset);
  if (tag > 1) return fail();
  return tag === 1;
}

/** ProgramData hash: requires tag 3, option byte 0/1 and a 1..1 MiB region; padding is included. */
export function programDataSha256(accountData: Uint8Array): string {
  const maxTotal = PROGRAM_DATA_HEADER_BYTES + MAX_PROGRAM_DATA_REGION_BYTES;
  const snap = snapshotBytes(accountData, PROGRAM_DATA_HEADER_BYTES + 1, maxTotal);
  const len = reflectApply(typedArrayByteLengthGet, snap, []) as number;
  if (readU32At(snap, 0) !== 3 || snap[12]! > 1) return fail();
  const regionLen = len - PROGRAM_DATA_HEADER_BYTES;
  const region = new NativeUint8Array(regionLen);
  for (let i = 0; i < regionLen; i++) region[i] = snap[PROGRAM_DATA_HEADER_BYTES + i]!;
  return digestHex(region, 'INTEGRITY_FAILURE');
}

/** Registry pin from a verifiable build: sha256(elf ‖ zero padding up to the deployed region length). */
export function programDataSha256FromElf(elf: Uint8Array, programDataLength: number): string {
  const maxTotal = PROGRAM_DATA_HEADER_BYTES + MAX_PROGRAM_DATA_REGION_BYTES;
  if (
    typeof programDataLength !== 'number' || !numberIsSafeInteger(programDataLength) ||
    programDataLength <= PROGRAM_DATA_HEADER_BYTES || programDataLength > maxTotal
  ) {
    return fail('INVALID_INPUT');
  }
  const regionLen = programDataLength - PROGRAM_DATA_HEADER_BYTES;
  const snap = snapshotBytes(elf, 1, regionLen, 'INVALID_INPUT');
  const elfLen = reflectApply(typedArrayByteLengthGet, snap, []) as number;
  const region = new NativeUint8Array(regionLen);
  for (let i = 0; i < elfLen; i++) region[i] = snap[i]!;
  return digestHex(region, 'INVALID_INPUT');
}

/** Reader view: additionally requires the authority option to be None ([13..45) is never read). */
export function decodeProgramData(bytes: Uint8Array): ProgramDataV1 {
  const maxTotal = PROGRAM_DATA_HEADER_BYTES + MAX_PROGRAM_DATA_REGION_BYTES;
  const snap = snapshotBytes(bytes, PROGRAM_DATA_HEADER_BYTES + 1, maxTotal);
  const len = reflectApply(typedArrayByteLengthGet, snap, []) as number;
  if (readU32At(snap, 0) !== 3 || snap[12] !== 0) return fail();
  const regionLen = len - PROGRAM_DATA_HEADER_BYTES;
  const region = new NativeUint8Array(regionLen);
  for (let i = 0; i < regionLen; i++) region[i] = snap[PROGRAM_DATA_HEADER_BYTES + i]!;
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'deploySlot', readU64At(snap, 4));
  def(out, 'sha256', digestHex(region, 'INTEGRITY_FAILURE'));
  return objectFreeze(out) as unknown as ProgramDataV1;
}

/** Loader-v3 Program account: tag 2 and the programdata pointer. */
export function decodeProgramAccount(bytes: Uint8Array): string {
  const snap = snapshotBytes(bytes, PROGRAM_BYTES, PROGRAM_BYTES);
  if (readU32At(snap, 0) !== 2) return fail();
  return encodeBase58At(snap, 4, 32);
}

export function decodeClock(bytes: Uint8Array): ClockV1 {
  const snap = snapshotBytes(bytes, CLOCK_BYTES, CLOCK_BYTES);
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'slot', readU64At(snap, 0));
  def(out, 'unixTimestamp', readI64At(snap, 32));
  return objectFreeze(out) as unknown as ClockV1;
}

const THRESHOLD_ONE = '000000000000f03f', THRESHOLD_TWO = '0000000000000040';
/**
 * Rent-exempt minimum of a 222-byte escrow: (128 + 222) * lamportsPerByteYear * threshold. Only the two
 * exact f64 thresholds 1.0 and 2.0 are understood (no floats); any other value is unknown (null).
 */
export function escrowRentMinimum(bytes: Uint8Array): bigint | null {
  return rentExemptMinimum(bytes, ESCROW_BYTES);
}

/** The same rule for any account size: (128 + dataLength) * lamportsPerByteYear * threshold, or null. */
export function rentExemptMinimum(bytes: Uint8Array, dataLength: number): bigint | null {
  const snap = snapshotBytes(bytes, RENT_BYTES, RENT_BYTES);
  if (
    typeof dataLength !== 'number' || !numberIsSafeInteger(dataLength) || dataLength < 0 || objectIs(dataLength, -0)
  ) {
    return fail();
  }
  const lamportsPerByteYear = readU64At(snap, 0);
  const threshold = hexRange(snap, 8, 8);
  const base = (128n + NativeBigInt(dataLength)) * lamportsPerByteYear;
  if (threshold === THRESHOLD_ONE) return base;
  if (threshold === THRESHOLD_TWO) return 2n * base;
  return null;
}

/** SPL Token account; refuses delegate, close authority, native wrapping and uninitialized state. */
export function decodeTokenAccount(bytes: Uint8Array): TokenAccountV1 {
  const snap = snapshotBytes(bytes, TOKEN_ACCOUNT_BYTES, TOKEN_ACCOUNT_BYTES);
  const state = snap[108]!;
  if (state !== 1 && state !== 2) return fail();
  // delegate @72, is_native @109 and close_authority @129 must be None; delegated_amount @121 must be 0.
  if (optionTag(snap, 72) || optionTag(snap, 109) || optionTag(snap, 129)) return fail();
  if (readU64At(snap, 121) !== 0n) return fail();
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'mint', encodeBase58At(snap, 0, 32));
  def(out, 'owner', encodeBase58At(snap, 32, 32));
  def(out, 'amount', readU64At(snap, 64));
  def(out, 'frozen', state === 2);
  return objectFreeze(out) as unknown as TokenAccountV1;
}

export function decodeMint(bytes: Uint8Array): MintV1 {
  const snap = snapshotBytes(bytes, MINT_BYTES, MINT_BYTES);
  optionTag(snap, 0);
  if (snap[45] !== 1) return fail();
  const freezeAuthority = optionTag(snap, 46) ? encodeBase58At(snap, 50, 32) : null;
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'decimals', snap[44]!);
  def(out, 'freezeAuthority', freezeAuthority);
  return objectFreeze(out) as unknown as MintV1;
}

/** Structural EscrowV1 decode. Relational checks (PDA bumps, terms) belong to the reader. */
export function decodeEscrow(bytes: Uint8Array): EscrowAccountV1 {
  const snap = snapshotBytes(bytes, ESCROW_BYTES, ESCROW_BYTES);
  if (hexRange(snap, 0, 8) !== ESCROW_DISCRIMINATOR || snap[8] !== 1) return fail();
  const stateIndex = snap[11]!, paid = snap[12]!, kind = snap[13]!;
  if (stateIndex > 2 || paid > 1 || (paid === 1 && stateIndex === 0) || (kind !== 0 && kind !== 2)) return fail();
  const amount = readU64At(snap, 142);
  if (amount < 1n) return fail();
  const mintZero = isZero32(snap, 78);
  const tpZero = isZero32(snap, 110);
  if (kind === 0 && (!mintZero || !tpZero || snap[10] !== 0)) return fail();
  // Token-2022 and any other token program are refused: v1 binds the original SPL Token program only.
  if (kind === 2 && (encodeBase58At(snap, 110, 32) !== SPL_PROGRAM_ID || mintZero)) return fail();
  const state = stateIndex === 0 ? 'funded' : stateIndex === 1 ? 'released' : 'refunded';
  const deadline = readU64At(snap, 150);
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'escrowBump', snap[9]!);
  def(out, 'vaultBump', snap[10]!);
  def(out, 'state', state);
  def(out, 'paidOut', paid === 1);
  def(out, 'assetKind', kind === 0 ? 'native' : 'spl');
  def(out, 'seller', encodeBase58At(snap, 14, 32));
  def(out, 'buyer', encodeBase58At(snap, 46, 32));
  def(out, 'mint', kind === 0 ? null : encodeBase58At(snap, 78, 32));
  def(out, 'tokenProgram', kind === 0 ? null : SPL_PROGRAM_ID);
  def(out, 'amountBaseUnits', reflectApply(bigIntToString, amount, []));
  def(out, 'deadlineSeconds', reflectApply(bigIntToString, deadline, []));
  def(out, 'termsHash', hexRange(snap, 158, 32));
  def(out, 'sellerNonce', hexRange(snap, 190, 32));
  return objectFreeze(out) as unknown as EscrowAccountV1;
}
