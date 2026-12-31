/**
 * Legacy Solana messages and wire transactions: compile, serialize and strictly parse. Pure: no RPC, no keys.
 *
 * Wire format, from the Solana docs "Transaction Structure" (solana-foundation/solana-com@14537348,
 * apps/docs/content/docs/en/core/transactions/transaction-structure.mdx) and solana-sdk@129a6da7
 * (message/src/legacy.rs, message/src/compiled_keys.rs, message/src/compiled_instruction.rs, short-vec/src/lib.rs):
 *
 *   message     = num_required_signatures u8 ‖ num_readonly_signed u8 ‖ num_readonly_unsigned u8
 *                 ‖ compact-u16 n ‖ n × 32-byte account keys ‖ recent_blockhash (32 bytes)
 *                 ‖ compact-u16 m ‖ m × (program_id_index u8 ‖ compact-u16 k ‖ k × u8 ‖ compact-u16 d ‖ d bytes)
 *   transaction = compact-u16 s ‖ s × 64-byte Ed25519 signatures ‖ message, at most 1232 bytes (PACKET_DATA_SIZE)
 *
 * Account keys are ordered writable signers, readonly signers, writable non-signers, readonly non-signers, with the
 * fee payer first. Flags of a key used twice are OR-ed. Inside each group the keys follow CompiledKeys (a BTreeMap,
 * so ascending key bytes), which makes the bytes equal `solana_message::legacy::Message::new(ixs, Some(payer))`.
 * The parser applies the legacy `Message::sanitize` rules (signing and readonly-unsigned areas do not overlap, at
 * least one writable signer, every index in range, program index never 0) and also refuses duplicate keys,
 * non-canonical compact-u16, a versioned prefix and trailing bytes.
 */
import type { CoreErrorCode } from '../../schemas/index.ts';
import { fail } from './codec.ts';
import type { SolanaAccountMeta, SolanaInstruction } from './instructions.ts';

/** PACKET_DATA_SIZE: the whole serialized transaction, signatures included. */
export const MAX_TRANSACTION_BYTES = 1232;
export const SIGNATURE_BYTES = 64;
const MAX_KEYS = 255;
/** Maximum instructions that can fit in a <= 1232-byte legacy message (69B min overhead, >= 3B per instruction). */
const MAX_DECOMPILED_INSTRUCTIONS = 387;

export interface LegacyMessageHeader {
  readonly numRequiredSignatures: number; readonly numReadonlySigned: number; readonly numReadonlyUnsigned: number;
}
export interface CompiledInstructionV1 {
  readonly programIdIndex: number; readonly accounts: readonly number[]; readonly data: Uint8Array;
}
export interface LegacyMessageV1 {
  readonly header: LegacyMessageHeader; readonly accountKeys: readonly string[]; readonly recentBlockhash: string;
  readonly instructions: readonly CompiledInstructionV1[];
}

const NativeUint8Array = Uint8Array;
const NativeArray = Array;
const NativeBigInt = BigInt;
const NativeNumber = Number;
const nativeStructuredClone = structuredClone;
const uint8Proto = NativeUint8Array.prototype;
const arrayProto = NativeArray.prototype;
const objectProto = Object.prototype;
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
const numberIsSafeInteger = NativeNumber.isSafeInteger;
const stringCharCodeAt = String.prototype.charCodeAt;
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

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Int8Array(128).fill(-1);
for (let i = 0; i < 58; i++) BASE58_MAP[reflectApply(stringCharCodeAt, BASE58, [i]) as number] = i;
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function def(target: object, key: PropertyKey, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === 'number' && numberIsSafeInteger(value) && value >= 0 && !objectIs(value, -0);
}

function isOwnEnumData(desc: PropertyDescriptor | undefined): desc is PropertyDescriptor & { value: unknown } {
  return desc !== undefined && objectHasOwn(desc, 'enumerable') && desc.enumerable === true &&
    objectHasOwn(desc, 'value');
}

const MAX_CLONED_BACKING_BYTES = 65_536;

interface BackingTracker { readonly seen: object[]; count: number; bytes: number }

function createBackingTracker(): BackingTracker {
  const out = objectCreate(null) as Record<string, unknown>;
  out.seen = new NativeArray<object>(0);
  out.count = 0;
  out.bytes = 0;
  return out as unknown as BackingTracker;
}

function trackBacking(tracker: BackingTracker, backing: object, backingLen: number, code: CoreErrorCode): void {
  for (let i = 0; i < tracker.count; i++) {
    if (tracker.seen[i] === backing) return;
  }
  const next = tracker.bytes + backingLen;
  if (next > MAX_CLONED_BACKING_BYTES) return fail(code);
  def(tracker.seen, tracker.count++, backing);
  tracker.bytes = next;
}

function assertNotProxy(value: unknown, code: CoreErrorCode): void {
  try { nativeStructuredClone(value); } catch { return fail(code); }
}

interface RawBytesView {
  readonly view: Uint8Array; readonly length: number; readonly backing: object; readonly backingLen: number;
}

function inspectBytes(
  input: unknown,
  allowSubclass: boolean,
  code: CoreErrorCode,
): RawBytesView {
  if (typeof input !== 'object' || input === null) return fail(code);
  let tag: unknown;
  let proto: unknown;
  try {
    tag = reflectApply(typedArrayTagGet, input, []);
    if (tag !== 'Uint8Array') return fail(code);
    proto = objectGetPrototypeOf(input);
  } catch { return fail(code); }
  if (!allowSubclass && proto !== uint8Proto) return fail(code);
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
    byteOffset < 0 || byteLength < 0 || byteOffset + byteLength > backingLen
  ) {
    return fail(code);
  }
  const view = new NativeUint8Array(backing as never, byteOffset, byteLength);
  const out = objectCreate(null) as Record<string, unknown>;
  out.view = view;
  out.length = byteLength;
  out.backing = backing;
  out.backingLen = backingLen;
  return out as unknown as RawBytesView;
}

function snapshotBytes(
  input: unknown,
  minLen: number,
  maxLen: number,
  code: CoreErrorCode = 'INTEGRITY_FAILURE',
): Uint8Array {
  const raw = inspectBytes(input, false, code);
  if (raw.length < minLen || raw.length > maxLen) return fail(code);
  const copy = new NativeUint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) copy[i] = raw.view[i]!;
  return copy;
}

function sliceCopy(src: Uint8Array, start: number, end: number): Uint8Array {
  const len = end - start;
  const out = new NativeUint8Array(len);
  for (let i = 0; i < len; i++) out[i] = src[start + i]!;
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

function decodeKey32(input: unknown, code: CoreErrorCode = 'INVALID_INPUT'): Uint8Array {
  if (typeof input !== 'string' || input.length < 32 || input.length > 44) return fail(code);
  let value = 0n;
  let leading = 0;
  let inPrefix = true;
  for (let i = 0; i < input.length; i++) {
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (ch >= 128) return fail(code);
    const digit = BASE58_MAP[ch]!;
    if (digit < 0) return fail(code);
    if (inPrefix && digit === 0) leading++;
    else inPrefix = false;
    value = value * 58n + NativeBigInt(digit);
  }
  const body = new NativeUint8Array(32);
  let bodyLen = 0;
  for (let rest = value; rest > 0n; rest >>= 8n) {
    if (bodyLen >= 32) return fail(code);
    body[bodyLen++] = NativeNumber(rest & 0xffn);
  }
  if (leading + bodyLen !== 32) return fail(code);
  const out = new NativeUint8Array(32);
  for (let i = 0; i < bodyLen; i++) out[leading + i] = body[bodyLen - 1 - i]!;
  if (encodeBase58At(out, 0, 32) !== input) return fail(code);
  return out;
}

function readStrictArray(
  input: unknown,
  minLen: number,
  maxLen: number,
  code: CoreErrorCode = 'INVALID_INPUT',
  overLimitCode: CoreErrorCode = code,
): readonly unknown[] {
  if (typeof input !== 'object' || input === null) return fail(code);
  let isArr: boolean;
  let proto: unknown;
  let lenDesc: PropertyDescriptor | undefined;
  try {
    isArr = arrayIsArray(input);
    if (!isArr) return fail(code);
    proto = objectGetPrototypeOf(input);
    if (proto !== arrayProto) return fail(code);
    lenDesc = objectGetOwnPropertyDescriptor(input, 'length');
  } catch { return fail(code); }
  if (!lenDesc || !objectHasOwn(lenDesc, 'value') || !isNonNegSafeInt(lenDesc.value)) return fail(code);
  const len = lenDesc.value;
  if (len < minLen) return fail(code);
  if (len > maxLen) {
    if (overLimitCode === code) return fail(code);
    // Probe bounded prefix without calling Reflect.ownKeys on multi-million-element arrays.
    for (let i = 0; i <= maxLen; i++) {
      let desc: PropertyDescriptor | undefined;
      try { desc = objectGetOwnPropertyDescriptor(input, i); } catch { return fail(code); }
      if (!isOwnEnumData(desc)) return fail(code);
    }
    return fail(overLimitCode);
  }
  let ownKeys: (string | symbol)[];
  try { ownKeys = reflectOwnKeys(input); } catch { return fail(code); }
  if (ownKeys.length !== len + 1) return fail(code);
  const out = new NativeArray<unknown>(len);
  for (let i = 0; i < len; i++) {
    let desc: PropertyDescriptor | undefined;
    try { desc = objectGetOwnPropertyDescriptor(input, i); } catch { return fail(code); }
    if (!isOwnEnumData(desc)) return fail(code);
    def(out, i, desc.value);
  }
  return out;
}

function readStrictPlainObject(
  input: unknown,
  expectedKeys: readonly string[],
  code: CoreErrorCode = 'INVALID_INPUT',
): Record<string, unknown> {
  if (typeof input !== 'object' || input === null) return fail(code);
  let isArr: boolean;
  let proto: unknown;
  try {
    isArr = arrayIsArray(input);
    if (isArr) return fail(code);
    proto = objectGetPrototypeOf(input);
  } catch { return fail(code); }
  if (proto !== objectProto && proto !== null) return fail(code);
  let ownKeys: (string | symbol)[];
  try { ownKeys = reflectOwnKeys(input); } catch { return fail(code); }
  if (ownKeys.length !== expectedKeys.length) return fail(code);
  const out = objectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < expectedKeys.length; i++) {
    const key = expectedKeys[i]!;
    let desc: PropertyDescriptor | undefined;
    try { desc = objectGetOwnPropertyDescriptor(input, key); } catch { return fail(code); }
    if (!isOwnEnumData(desc)) return fail(code);
    out[key] = desc.value;
  }
  return out;
}

const IX_KEYS = objectFreeze(['programId', 'accounts', 'data']);
const META_KEYS = objectFreeze(['pubkey', 'isSigner', 'isWritable']);
const MSG_KEYS = objectFreeze(['header', 'accountKeys', 'recentBlockhash', 'instructions']);
const HDR_KEYS = objectFreeze(['numRequiredSignatures', 'numReadonlySigned', 'numReadonlyUnsigned']);
const CIX_KEYS = objectFreeze(['programIdIndex', 'accounts', 'data']);

function compactU16Length(value: number): number {
  return value < 0x80 ? 1 : value < 0x4000 ? 2 : 3;
}

function writeCompactU16(target: Uint8Array, offset: number, value: number): number {
  if (value < 0x80) {
    target[offset] = value;
    return offset + 1;
  }
  if (value < 0x4000) {
    target[offset] = (value & 0x7f) | 0x80;
    target[offset + 1] = value >> 7;
    return offset + 2;
  }
  target[offset] = (value & 0x7f) | 0x80;
  target[offset + 1] = ((value >> 7) & 0x7f) | 0x80;
  target[offset + 2] = value >> 14;
  return offset + 3;
}

/** compact-u16 (ShortU16): 7 bits per byte, low bits first, continuation bit 0x80, at most 3 bytes. */
export function encodeCompactU16(value: number): Uint8Array {
  if (!isNonNegSafeInt(value) || value > 0xffff) return fail('INVALID_INPUT');
  const out = new NativeUint8Array(compactU16Length(value));
  writeCompactU16(out, 0, value);
  return out;
}

function decodeCompactFromView(
  view: Uint8Array,
  len: number,
  offset: number,
): { readonly value: number; readonly next: number } {
  if (!isNonNegSafeInt(offset) || offset >= len) return fail();
  let value = 0;
  for (let index = 0; index < 3; index++) {
    if (offset + index >= len) return fail();
    const byte = view[offset + index]!;
    if (byte === 0 && index > 0) return fail();
    value |= (byte & 0x7f) << (7 * index);
    if ((byte & 0x80) === 0) {
      if (value > 0xffff) return fail();
      const out = objectCreate(objectProto) as Record<string, unknown>;
      def(out, 'value', value);
      def(out, 'next', offset + index + 1);
      return objectFreeze(out) as unknown as { readonly value: number; readonly next: number };
    }
    if (index === 2) return fail();
  }
  return fail();
}

/** Canonical decode: no zero continuation byte (alias), no fourth byte, no overflow above 0xffff. */
export function decodeCompactU16(bytes: Uint8Array, offset: number): { readonly value: number; readonly next: number } {
  const raw = inspectBytes(bytes, false, 'INTEGRITY_FAILURE');
  return decodeCompactFromView(raw.view, raw.length, offset);
}

interface KeyFlags { signer: boolean; writable: boolean; group: number }
interface SnapMeta { readonly pubkey: string; readonly isSigner: boolean; readonly isWritable: boolean }
interface SnapIx { readonly programId: string; readonly accounts: readonly SnapMeta[]; readonly data: Uint8Array }

function groupOf(signer: boolean, writable: boolean): number {
  return (signer ? 0 : 2) + (writable ? 0 : 1);
}

function compareKeyBytes(left: Uint8Array, right: Uint8Array): number {
  for (let index = 0; index < 32; index++) {
    if (left[index] !== right[index]) return left[index]! - right[index]!;
  }
  return 0;
}

const transactionLength = (signatures: number, messageLength: number) =>
  compactU16Length(signatures) + signatures * SIGNATURE_BYTES + messageLength;

/** Serializes a legacy message. Throws a fixed-code SolanaFailure on any invalid input. */
export function compileLegacyMessage(
  feePayer: string, instructions: readonly SolanaInstruction[], recentBlockhash: string,
): Uint8Array {
  const rawIxs = readStrictArray(instructions, 1, 64, 'INVALID_INPUT');
  const payerBytes = decodeKey32(feePayer, 'INVALID_INPUT');
  const blockhashBytes = decodeKey32(recentBlockhash, 'INVALID_INPUT');

  const flagsByKey = objectCreate(null) as Record<string, KeyFlags>;
  const bytesByKey = objectCreate(null) as Record<string, Uint8Array>;
  const uniqueKeys: string[] = new NativeArray<string>(0);
  let uniqueCount = 0;

  const resolveKey = (k: unknown): Uint8Array => {
    if (typeof k !== 'string') return fail('INVALID_INPUT');
    const cached = bytesByKey[k];
    if (cached !== undefined) return cached;
    return decodeKey32(k, 'INVALID_INPUT');
  };

  const addKey = (key: string, keyBytes: Uint8Array, signer: boolean, writable: boolean) => {
    const existing = flagsByKey[key];
    if (existing === undefined) {
      const entry = objectCreate(null) as KeyFlags;
      entry.signer = signer;
      entry.writable = writable;
      entry.group = groupOf(signer, writable);
      flagsByKey[key] = entry;
      bytesByKey[key] = keyBytes;
      def(uniqueKeys, uniqueCount++, key);
    } else {
      existing.signer = existing.signer || signer;
      existing.writable = existing.writable || writable;
      existing.group = groupOf(existing.signer, existing.writable);
    }
  };

  let minWireBytes = 65 + 3 + 1 + 32 + 32 + compactU16Length(rawIxs.length);
  const backingTracker = createBackingTracker();
  const snappedIxs = new NativeArray<SnapIx>(rawIxs.length);
  for (let i = 0; i < rawIxs.length; i++) {
    const ixObj = readStrictPlainObject(rawIxs[i], IX_KEYS, 'INVALID_INPUT');
    const programId = ixObj.programId;
    const progBytes = resolveKey(programId);
    if (programId === feePayer) return fail('INVALID_INPUT');
    const rawMetas = readStrictArray(ixObj.accounts, 0, MAX_TRANSACTION_BYTES, 'INVALID_INPUT', 'LIMIT_EXCEEDED');
    const rawData = inspectBytes(ixObj.data, false, 'INVALID_INPUT');
    const snappedMetas = new NativeArray<SnapMeta>(rawMetas.length);
    for (let j = 0; j < rawMetas.length; j++) {
      const mObj = readStrictPlainObject(rawMetas[j], META_KEYS, 'INVALID_INPUT');
      const pubkey = mObj.pubkey;
      const pkBytes = resolveKey(pubkey);
      const isSigner = mObj.isSigner;
      const isWritable = mObj.isWritable;
      if (typeof isSigner !== 'boolean' || typeof isWritable !== 'boolean') return fail('INVALID_INPUT');
      addKey(pubkey as string, pkBytes, isSigner, isWritable);
      const sm = objectCreate(null) as Record<string, unknown>;
      sm.pubkey = pubkey;
      sm.isSigner = isSigner;
      sm.isWritable = isWritable;
      def(snappedMetas, j, sm as unknown as SnapMeta);
    }
    addKey(programId as string, progBytes, false, false);
    minWireBytes += 1 + compactU16Length(rawMetas.length) + rawMetas.length +
      compactU16Length(rawData.length) + rawData.length;
    if (rawData.length > MAX_TRANSACTION_BYTES || minWireBytes > MAX_TRANSACTION_BYTES) {
      return fail('LIMIT_EXCEEDED');
    }
    trackBacking(backingTracker, rawData.backing, rawData.backingLen, 'LIMIT_EXCEEDED');
    const dataCopy = new NativeUint8Array(rawData.length);
    for (let b = 0; b < rawData.length; b++) dataCopy[b] = rawData.view[b]!;
    const six = objectCreate(null) as Record<string, unknown>;
    six.programId = programId;
    six.accounts = snappedMetas;
    six.data = dataCopy;
    def(snappedIxs, i, six as unknown as SnapIx);
  }
  // Refuse Proxy containers/objects without calling getters (all own fields are verified data properties).
  assertNotProxy(instructions, 'INVALID_INPUT');

  addKey(feePayer, payerBytes, true, true);
  if (uniqueCount > MAX_KEYS) return fail('LIMIT_EXCEEDED');

  // Sort all non-fee-payer keys by (group, ascending key bytes) via insertion sort.
  const restCount = uniqueCount - 1;
  const rest = new NativeArray<string>(restCount);
  let rIdx = 0;
  for (let i = 0; i < uniqueCount; i++) {
    const k = uniqueKeys[i]!;
    if (k !== feePayer) def(rest, rIdx++, k);
  }
  for (let i = 1; i < restCount; i++) {
    const cur = rest[i]!;
    const curGroup = flagsByKey[cur]!.group;
    const curBytes = bytesByKey[cur]!;
    let j = i - 1;
    while (j >= 0) {
      const prev = rest[j]!;
      const prevGroup = flagsByKey[prev]!.group;
      const cmp = prevGroup - curGroup || compareKeyBytes(bytesByKey[prev]!, curBytes);
      if (cmp <= 0) break;
      def(rest, j + 1, prev);
      j--;
    }
    def(rest, j + 1, cur);
  }

  const ordered = new NativeArray<string>(uniqueCount);
  def(ordered, 0, feePayer);
  for (let i = 0; i < restCount; i++) def(ordered, i + 1, rest[i]!);

  const indexByKey = objectCreate(null) as Record<string, number>;
  let c0 = 0, c1 = 0, c3 = 0;
  for (let i = 0; i < uniqueCount; i++) {
    const k = ordered[i]!;
    indexByKey[k] = i;
    const g = flagsByKey[k]!.group;
    if (g === 0) c0++;
    else if (g === 1) c1++;
    else if (g === 3) c3++;
  }
  const numRequiredSignatures = c0 + c1;
  const numReadonlySigned = c1;
  const numReadonlyUnsigned = c3;

  // Compute total message length before allocating.
  let totalLen = 3 + compactU16Length(uniqueCount) + uniqueCount * 32 + 32 + compactU16Length(snappedIxs.length);
  for (let i = 0; i < snappedIxs.length; i++) {
    const ix = snappedIxs[i]!;
    const accLen = ix.accounts.length;
    const dLen = reflectApply(typedArrayByteLengthGet, ix.data, []) as number;
    totalLen += 1 + compactU16Length(accLen) + accLen + compactU16Length(dLen) + dLen;
  }
  if (transactionLength(numRequiredSignatures, totalLen) > MAX_TRANSACTION_BYTES) {
    return fail('LIMIT_EXCEEDED');
  }

  const out = new NativeUint8Array(totalLen);
  let pos = 0;
  out[pos++] = numRequiredSignatures;
  out[pos++] = numReadonlySigned;
  out[pos++] = numReadonlyUnsigned;
  pos = writeCompactU16(out, pos, uniqueCount);
  for (let i = 0; i < uniqueCount; i++) {
    const kb = bytesByKey[ordered[i]!]!;
    for (let b = 0; b < 32; b++) out[pos++] = kb[b]!;
  }
  for (let b = 0; b < 32; b++) out[pos++] = blockhashBytes[b]!;
  pos = writeCompactU16(out, pos, snappedIxs.length);
  for (let i = 0; i < snappedIxs.length; i++) {
    const ix = snappedIxs[i]!;
    out[pos++] = indexByKey[ix.programId]!;
    pos = writeCompactU16(out, pos, ix.accounts.length);
    for (let j = 0; j < ix.accounts.length; j++) out[pos++] = indexByKey[ix.accounts[j]!.pubkey]!;
    const dLen = reflectApply(typedArrayByteLengthGet, ix.data, []) as number;
    pos = writeCompactU16(out, pos, dLen);
    for (let b = 0; b < dLen; b++) out[pos++] = ix.data[b]!;
  }
  return out;
}

function parseSnapshot(snap: Uint8Array, len: number): LegacyMessageV1 {
  if ((snap[0]! & 0x80) !== 0) return fail();
  const numRequiredSignatures = snap[0]!;
  const numReadonlySigned = snap[1]!;
  const numReadonlyUnsigned = snap[2]!;
  const header = objectCreate(objectProto) as Record<string, unknown>;
  def(header, 'numRequiredSignatures', numRequiredSignatures);
  def(header, 'numReadonlySigned', numReadonlySigned);
  def(header, 'numReadonlyUnsigned', numReadonlyUnsigned);
  const frozenHeader = objectFreeze(header) as unknown as LegacyMessageHeader;

  const keyCount = decodeCompactFromView(snap, len, 3);
  let offset = keyCount.next;
  if (keyCount.value > MAX_KEYS || offset + keyCount.value * 32 > len) return fail();
  const keys = new NativeArray<string>(keyCount.value);
  const seen = objectCreate(null) as Record<string, true>;
  for (let index = 0; index < keyCount.value; index++, offset += 32) {
    const encoded = encodeBase58At(snap, offset, 32);
    if (seen[encoded] === true) return fail();
    seen[encoded] = true;
    def(keys, index, encoded);
  }
  if (offset + 32 > len) return fail();
  const recentBlockhash = encodeBase58At(snap, offset, 32);
  offset += 32;

  const count = decodeCompactFromView(snap, len, offset);
  offset = count.next;
  if (offset + count.value * 3 > len) return fail();
  const instructions = new NativeArray<CompiledInstructionV1>(count.value);
  for (let index = 0; index < count.value; index++) {
    if (offset >= len) return fail();
    const programIdIndex = snap[offset]!;
    const accountCount = decodeCompactFromView(snap, len, offset + 1);
    offset = accountCount.next;
    if (offset + accountCount.value > len) return fail();
    const accounts = new NativeArray<number>(accountCount.value);
    for (let j = 0; j < accountCount.value; j++) {
      const idx = snap[offset + j]!;
      if (idx >= keyCount.value) return fail();
      def(accounts, j, idx);
    }
    offset += accountCount.value;
    const dataLength = decodeCompactFromView(snap, len, offset);
    offset = dataLength.next;
    if (offset + dataLength.value > len) return fail();
    if (programIdIndex === 0 || programIdIndex >= keyCount.value) return fail();
    const ixObj = objectCreate(objectProto) as Record<string, unknown>;
    def(ixObj, 'programIdIndex', programIdIndex);
    def(ixObj, 'accounts', objectFreeze(accounts));
    def(ixObj, 'data', sliceCopy(snap, offset, offset + dataLength.value));
    def(instructions, index, objectFreeze(ixObj) as unknown as CompiledInstructionV1);
    offset += dataLength.value;
  }
  if (offset !== len) return fail();
  if (numRequiredSignatures + numReadonlyUnsigned > keyCount.value || numReadonlySigned >= numRequiredSignatures) {
    return fail();
  }
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'header', frozenHeader);
  def(out, 'accountKeys', objectFreeze(keys));
  def(out, 'recentBlockhash', recentBlockhash);
  def(out, 'instructions', objectFreeze(instructions));
  return objectFreeze(out) as unknown as LegacyMessageV1;
}

/** Strict legacy parse; see the module comment for the refused forms. */
export function parseLegacyMessage(bytes: Uint8Array): LegacyMessageV1 {
  const snap = snapshotBytes(bytes, 3, MAX_TRANSACTION_BYTES, 'INTEGRITY_FAILURE');
  const len = reflectApply(typedArrayByteLengthGet, snap, []) as number;
  return parseSnapshot(snap, len);
}

/** Account metas as the runtime derives them from the header (static writability, no demotion). */
export function decompileInstructions(message: LegacyMessageV1): readonly SolanaInstruction[] {
  const msgObj = readStrictPlainObject(message, MSG_KEYS, 'INVALID_INPUT');
  const hdrObj = readStrictPlainObject(msgObj.header, HDR_KEYS, 'INVALID_INPUT');
  const signers = hdrObj.numRequiredSignatures;
  const readonlySigned = hdrObj.numReadonlySigned;
  const readonlyUnsigned = hdrObj.numReadonlyUnsigned;
  if (
    !isNonNegSafeInt(signers) || signers < 1 || signers > 0x7f ||
    !isNonNegSafeInt(readonlySigned) || readonlySigned >= signers ||
    !isNonNegSafeInt(readonlyUnsigned) || readonlyUnsigned > MAX_KEYS
  ) {
    return fail('INVALID_INPUT');
  }
  decodeKey32(msgObj.recentBlockhash, 'INVALID_INPUT');
  const rawKeys = readStrictArray(msgObj.accountKeys, 1, MAX_KEYS, 'INVALID_INPUT');
  const keyCount = rawKeys.length;
  if (signers + readonlyUnsigned > keyCount) return fail('INVALID_INPUT');
  const keys = new NativeArray<string>(keyCount);
  const seen = objectCreate(null) as Record<string, true>;
  for (let i = 0; i < keyCount; i++) {
    const k = rawKeys[i];
    decodeKey32(k, 'INVALID_INPUT');
    if (seen[k as string] === true) return fail('INVALID_INPUT');
    seen[k as string] = true;
    def(keys, i, k as string);
  }
  const rawIxs = readStrictArray(msgObj.instructions, 0, MAX_DECOMPILED_INSTRUCTIONS, 'INVALID_INPUT');
  let wireBytes = 3 + compactU16Length(keyCount) + keyCount * 32 + 32 + compactU16Length(rawIxs.length);
  if (wireBytes > MAX_TRANSACTION_BYTES) return fail('INVALID_INPUT');
  const backingTracker = createBackingTracker();
  const out = new NativeArray<SolanaInstruction>(rawIxs.length);
  for (let i = 0; i < rawIxs.length; i++) {
    const ixObj = readStrictPlainObject(rawIxs[i], CIX_KEYS, 'INVALID_INPUT');
    const progIdx = ixObj.programIdIndex;
    if (!isNonNegSafeInt(progIdx) || progIdx < 1 || progIdx >= keyCount) {
      return fail('INVALID_INPUT');
    }
    const rawAccs = readStrictArray(ixObj.accounts, 0, MAX_TRANSACTION_BYTES, 'INVALID_INPUT');
    const rawData = inspectBytes(ixObj.data, false, 'INVALID_INPUT');
    wireBytes += 1 + compactU16Length(rawAccs.length) + rawAccs.length +
      compactU16Length(rawData.length) + rawData.length;
    if (wireBytes > MAX_TRANSACTION_BYTES) return fail('INVALID_INPUT');
    trackBacking(backingTracker, rawData.backing, rawData.backingLen, 'INVALID_INPUT');
    const metas = new NativeArray<SolanaAccountMeta>(rawAccs.length);
    for (let j = 0; j < rawAccs.length; j++) {
      const idx = rawAccs[j];
      if (!isNonNegSafeInt(idx) || idx >= keyCount) return fail('INVALID_INPUT');
      const isWritable = idx < signers ? idx < signers - readonlySigned : idx < keyCount - readonlyUnsigned;
      const m = objectCreate(objectProto) as Record<string, unknown>;
      def(m, 'pubkey', keys[idx]!);
      def(m, 'isSigner', idx < signers);
      def(m, 'isWritable', isWritable);
      def(metas, j, objectFreeze(m) as unknown as SolanaAccountMeta);
    }
    const data = new NativeUint8Array(rawData.length);
    for (let b = 0; b < rawData.length; b++) data[b] = rawData.view[b]!;
    const ix = objectCreate(objectProto) as Record<string, unknown>;
    def(ix, 'programId', keys[progIdx]!);
    def(ix, 'accounts', objectFreeze(metas));
    def(ix, 'data', data);
    def(out, i, objectFreeze(ix) as unknown as SolanaInstruction);
  }
  // Refuse Proxy containers/objects without calling getters (all own fields are verified data properties).
  assertNotProxy(message, 'INVALID_INPUT');
  return objectFreeze(out);
}

/** Wire transaction with zeroed signature slots, the input the Wallet Standard `signTransaction` expects. */
export function unsignedTransaction(message: Uint8Array): Uint8Array {
  const msg = snapshotBytes(message, 3, MAX_TRANSACTION_BYTES, 'INTEGRITY_FAILURE');
  const msgLen = reflectApply(typedArrayByteLengthGet, msg, []) as number;
  const signers = parseSnapshot(msg, msgLen).header.numRequiredSignatures;
  const totalLen = transactionLength(signers, msgLen);
  if (totalLen > MAX_TRANSACTION_BYTES) return fail('LIMIT_EXCEEDED');
  const out = new NativeUint8Array(totalLen);
  let pos = writeCompactU16(out, 0, signers);
  pos += signers * SIGNATURE_BYTES;
  for (let i = 0; i < msgLen; i++) out[pos + i] = msg[i]!;
  return out;
}

export function encodeTransaction(signatures: readonly Uint8Array[], message: Uint8Array): Uint8Array {
  const msg = snapshotBytes(message, 3, MAX_TRANSACTION_BYTES, 'INTEGRITY_FAILURE');
  const msgLen = reflectApply(typedArrayByteLengthGet, msg, []) as number;
  const signers = parseSnapshot(msg, msgLen).header.numRequiredSignatures;
  const rawSigs = readStrictArray(signatures, signers, signers, 'INVALID_INPUT');
  const backingTracker = createBackingTracker();
  const copiedSigs = new NativeArray<Uint8Array>(signers);
  for (let i = 0; i < signers; i++) {
    const raw = inspectBytes(rawSigs[i], false, 'INVALID_INPUT');
    if (raw.length !== SIGNATURE_BYTES) return fail('INVALID_INPUT');
    trackBacking(backingTracker, raw.backing, raw.backingLen, 'LIMIT_EXCEEDED');
    const copy = new NativeUint8Array(SIGNATURE_BYTES);
    for (let b = 0; b < SIGNATURE_BYTES; b++) copy[b] = raw.view[b]!;
    def(copiedSigs, i, copy);
  }
  assertNotProxy(signatures, 'INVALID_INPUT');
  const totalLen = transactionLength(signers, msgLen);
  if (totalLen > MAX_TRANSACTION_BYTES) return fail('LIMIT_EXCEEDED');
  const out = new NativeUint8Array(totalLen);
  let pos = writeCompactU16(out, 0, signers);
  for (let i = 0; i < signers; i++) {
    const sig = copiedSigs[i]!;
    for (let b = 0; b < SIGNATURE_BYTES; b++) out[pos++] = sig[b]!;
  }
  for (let i = 0; i < msgLen; i++) out[pos++] = msg[i]!;
  return out;
}

/** Strict wire decode: signature count equals the header's, the message parses, size at most 1232 bytes. */
export function decodeTransaction(wire: Uint8Array): {
  readonly signatures: readonly Uint8Array[]; readonly message: Uint8Array;
} {
  const snap = snapshotBytes(wire, 1, MAX_TRANSACTION_BYTES, 'INTEGRITY_FAILURE');
  const len = reflectApply(typedArrayByteLengthGet, snap, []) as number;
  const count = decodeCompactFromView(snap, len, 0);
  const start = count.next + count.value * SIGNATURE_BYTES;
  if (count.value < 1 || start >= len) return fail();
  const signatures = new NativeArray<Uint8Array>(count.value);
  for (let index = 0; index < count.value; index++) {
    const sigStart = count.next + index * SIGNATURE_BYTES;
    def(signatures, index, sliceCopy(snap, sigStart, sigStart + SIGNATURE_BYTES));
  }
  const message = sliceCopy(snap, start, len);
  const msgLen = len - start;
  if (msgLen < 3 || parseSnapshot(message, msgLen).header.numRequiredSignatures !== count.value) return fail();
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'signatures', objectFreeze(signatures));
  def(out, 'message', message);
  return objectFreeze(out) as unknown as { readonly signatures: readonly Uint8Array[]; readonly message: Uint8Array };
}

/** RFC 4648 standard base64 with padding (the inverse of codec.ts `decodeBase64`). */
export function encodeBase64(bytes: Uint8Array): string {
  const raw = inspectBytes(bytes, true, 'INVALID_INPUT');
  const view = raw.view;
  const len = raw.length;
  let out = '';
  for (let index = 0; index < len; index += 3) {
    const left = len - index;
    const b0 = view[index]!;
    const b1 = left > 1 ? view[index + 1]! : 0;
    const b2 = left > 2 ? view[index + 2]! : 0;
    const chunk = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64[(chunk >> 18) & 63]! + BASE64[(chunk >> 12) & 63]! +
      (left > 1 ? BASE64[(chunk >> 6) & 63]! : '=') + (left > 2 ? BASE64[chunk & 63]! : '=');
  }
  return out;
}
