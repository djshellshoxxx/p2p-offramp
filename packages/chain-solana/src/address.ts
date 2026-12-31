/** Solana program IDs, the ed25519 on-curve test and PDA/ATA derivation. Pure: no RPC, no key material. */
import { sha256 } from '@noble/hashes/sha2.js';
import { decodeKey, encodeBase58, fail, fromHex32 } from './codec.ts';

const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const arrayPrototype = Array.prototype;
const NativeArray = Array;
const NativeBigInt = BigInt;
const numberIsSafeInteger = Number.isSafeInteger;
const NativeUint8Array = Uint8Array;
const uint8Proto = NativeUint8Array.prototype;
const uint8Set = uint8Proto.set;
const typedArrayProto = objectGetPrototypeOf(uint8Proto) as object;
const typedArrayBackingGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'buffer')!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get!;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get!;
const sampleBacking = reflectApply(typedArrayBackingGet, new NativeUint8Array(0), []) as object;
const arrayBackingProto = objectGetPrototypeOf(sampleBacking) as object;
const backingByteLengthGet = objectGetOwnPropertyDescriptor(arrayBackingProto, 'byteLength')!.get!;
const backingDetachedGet = objectGetOwnPropertyDescriptor(arrayBackingProto, 'detached')?.get;
const backingResizableGet = objectGetOwnPropertyDescriptor(arrayBackingProto, 'resizable')?.get;

function setIndex<T>(arr: T[], index: number, value: T): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(arr, index, desc);
}
function defineOwnData(target: Record<string, unknown>, name: string, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, name, desc);
}
function validBytesLength(value: unknown): number {
  if (typeof value !== 'object' || value === null) return -1;
  try {
    if (objectGetPrototypeOf(value) !== uint8Proto) return -1;
    if (reflectApply(typedArrayTagGet, value, []) !== 'Uint8Array') return -1;
    const backing = reflectApply(typedArrayBackingGet, value, []) as unknown;
    if (typeof backing !== 'object' || backing === null) return -1;
    reflectApply(backingByteLengthGet, backing, []);
    if (backingDetachedGet && reflectApply(backingDetachedGet, backing, []) === true) return -1;
    if (backingResizableGet && reflectApply(backingResizableGet, backing, []) === true) return -1;
    return reflectApply(typedArrayByteLengthGet, value, []) as number;
  } catch {
    return -1;
  }
}

export const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
/** Address of the original SPL Token program (a public program ID, not a credential). */
export const SPL_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
/** Known only so it can be refused: v1 supports the original SPL Token program alone. */
export const SPL_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const ATA_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
export const LOADER_V3_ID = 'BPFLoaderUpgradeab1e11111111111111111111111';
export const SYSVAR_OWNER_ID = 'Sysvar1111111111111111111111111111111111111';
export const CLOCK_SYSVAR_ID = 'SysvarC1ock11111111111111111111111111111111';
export const RENT_SYSVAR_ID = 'SysvarRent111111111111111111111111111111111';
/** Wrapped-SOL mints of SPL Token and Token-2022; the program refuses both (network.rs). */
export const WRAPPED_SOL_MINTS: readonly string[] = objectFreeze([
  'So11111111111111111111111111111111111111112', '9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP',
]);
const ESCROW_SEED = new TextEncoder().encode('p2p-offramp-escrow-v1');
const VAULT_SEED = new TextEncoder().encode('p2p-offramp-vault-v1');
const PDA_MARKER = new TextEncoder().encode('ProgramDerivedAddress');
const PDA_MARKER_LEN = PDA_MARKER.length;
const MAX_SEEDS = 15;
const MAX_SEED_BYTES = 32;

export interface ProgramAddress { readonly address: string; readonly bump: number }

const P = (1n << 255n) - 19n;
function modPow(base: bigint, exponent: bigint): bigint {
  let result = 1n, factor = base % P;
  for (let rest = exponent; rest > 0n; rest >>= 1n) {
    if (rest & 1n) result = result * factor % P;
    factor = factor * factor % P;
  }
  return result;
}
const D = (P - 121665n) * modPow(121666n, P - 2n) % P;

/**
 * Matches curve25519-dalek `CompressedEdwardsY::decompress().is_some()`: the sign bit is dropped, y is
 * reduced mod p (non-canonical y is accepted), and the point exists iff (y²-1)/(d·y²+1) is a square or 0.
 * v = d·y²+1 is never 0 because d is a non-square, so Euler's criterion on u·v decides it.
 */
export function isOnCurve(bytes32: Uint8Array): boolean {
  if (validBytesLength(bytes32) !== 32) return fail('INVALID_INPUT');
  let y = 0n;
  for (let index = 31; index >= 0; index--) y = (y << 8n) | NativeBigInt(bytes32[index]!);
  y = (y & ((1n << 255n) - 1n)) % P;
  const y2 = y * y % P;
  const u = (y2 - 1n + P) % P, v = (D * y2 + 1n) % P;
  const legendre = modPow(u * v % P, (P - 1n) / 2n);
  return legendre === 0n || legendre === 1n;
}

/** First off-curve sha256(seeds ‖ [bump] ‖ programId ‖ marker), bump counting down from 255. */
export function findProgramAddress(seeds: readonly Uint8Array[], programId: Uint8Array): ProgramAddress {
  if (validBytesLength(programId) !== 32) return fail('INVALID_INPUT');
  const progCopy = new NativeUint8Array(32);
  try { reflectApply(uint8Set, progCopy, [programId, 0]); } catch { return fail('INVALID_INPUT'); }
  let count: number;
  try {
    if (!arrayIsArray(seeds) || objectGetPrototypeOf(seeds) !== arrayPrototype) return fail('INVALID_INPUT');
    const lenDesc = objectGetOwnPropertyDescriptor(seeds, 'length');
    const rawLen = lenDesc && objectHasOwn(lenDesc, 'value') ? lenDesc.value : -1;
    if (typeof rawLen !== 'number' || !numberIsSafeInteger(rawLen) || rawLen < 0 || rawLen > MAX_SEEDS) {
      return fail('INVALID_INPUT');
    }
    if (reflectOwnKeys(seeds).length !== rawLen + 1) return fail('INVALID_INPUT');
    count = rawLen;
  } catch {
    return fail('INVALID_INPUT');
  }
  const seedSnap = objectCreate(null) as Record<number, Uint8Array>;
  const seedLens = objectCreate(null) as Record<number, number>;
  let seedBytes = 0;
  for (let i = 0; i < count; i++) {
    let desc: PropertyDescriptor | undefined;
    try { desc = objectGetOwnPropertyDescriptor(seeds, i); } catch { return fail('INVALID_INPUT'); }
    if (!desc || desc.enumerable !== true || !objectHasOwn(desc, 'value')) return fail('INVALID_INPUT');
    const seed = desc.value;
    const len = validBytesLength(seed);
    if (len < 0 || len > MAX_SEED_BYTES) return fail('INVALID_INPUT');
    try {
      const copy = new NativeUint8Array(len);
      reflectApply(uint8Set, copy, [seed as Uint8Array, 0]);
      seedSnap[i] = copy;
      seedLens[i] = len;
    } catch {
      return fail('INVALID_INPUT');
    }
    seedBytes += len;
  }
  const input = new NativeUint8Array(seedBytes + 1 + 32 + PDA_MARKER_LEN);
  let offset = 0;
  for (let i = 0; i < count; i++) {
    reflectApply(uint8Set, input, [seedSnap[i]!, offset]);
    offset += seedLens[i]!;
  }
  const bumpOffset = offset;
  reflectApply(uint8Set, input, [progCopy, bumpOffset + 1]);
  reflectApply(uint8Set, input, [PDA_MARKER, bumpOffset + 33]);
  for (let bump = 255; bump >= 0; bump--) {
    input[bumpOffset] = bump;
    let candidate: Uint8Array;
    try { candidate = sha256(input); } catch { return fail('INVALID_INPUT'); }
    if (!isOnCurve(candidate)) {
      const out: Record<string, unknown> = {};
      defineOwnData(out, 'address', encodeBase58(candidate));
      defineOwnData(out, 'bump', bump);
      return objectFreeze(out) as unknown as ProgramAddress;
    }
  }
  return fail('INVALID_INPUT');
}

const key = (value: string) => decodeKey(value, 'INVALID_INPUT');
export function escrowAddress(programId: string, seller: string, sellerNonceHex: string): ProgramAddress {
  const seeds: Uint8Array[] = new NativeArray(3);
  setIndex(seeds, 0, ESCROW_SEED);
  setIndex(seeds, 1, key(seller));
  setIndex(seeds, 2, fromHex32(sellerNonceHex));
  return findProgramAddress(seeds, key(programId));
}
export function vaultAddress(programId: string, escrow: string): ProgramAddress {
  const seeds: Uint8Array[] = new NativeArray(2);
  setIndex(seeds, 0, VAULT_SEED);
  setIndex(seeds, 1, key(escrow));
  return findProgramAddress(seeds, key(programId));
}
/** Canonical ATA for the original SPL Token program only. */
export function associatedTokenAddress(owner: string, mint: string): ProgramAddress {
  const seeds: Uint8Array[] = new NativeArray(3);
  setIndex(seeds, 0, key(owner));
  setIndex(seeds, 1, key(SPL_PROGRAM_ID));
  setIndex(seeds, 2, key(mint));
  return findProgramAddress(seeds, key(ATA_PROGRAM_ID));
}
/** Loader-v3 ProgramData account: PDA of [programId] under the upgradeable loader. */
export function programDataAddress(programId: string): ProgramAddress {
  const seeds: Uint8Array[] = new NativeArray(1);
  setIndex(seeds, 0, key(programId));
  return findProgramAddress(seeds, key(LOADER_V3_ID));
}
