/**
 * G16 canonical encodings that are SHA-256 based and chain-wallet independent: the salted private agreement,
 * capabilities, and the Solana raw terms message. Encoding is not acceptance: nothing here signs, verifies a
 * signature, contacts a chain or enables funding. EVM EIP-712 (Keccak-256) is intentionally not implemented here.
 *
 * Maintainer encoding choices left open by G16 (recorded in the handoff): 32-byte identifiers
 * (orderId, sellerNonce, policyHash, agreementSalt, hashes) are lowercase hex strings; fiatCurrency is three
 * uppercase ASCII letters; Solana keys are canonical 32-byte base58.
 */
const NativeError = Error;
const NativeBigInt = BigInt;
const NativeNumber = Number;
const NativeUint8Array = Uint8Array;
const NativeInt8Array = Int8Array;
const NativeTextEncoder = typeof TextEncoder === 'function' ? TextEncoder : undefined;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const arrayPrototype = Array.prototype;
const arrayIsArray = Array.isArray;
const arrayBufferIsView = ArrayBuffer.isView;
const numberIsInteger = NativeNumber.isInteger;
const numberIsSafeInteger = NativeNumber.isSafeInteger;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;
const bigIntToString = NativeBigInt.prototype.toString;
const typedArrayPrototype = objectGetPrototypeOf(NativeUint8Array.prototype) as object;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')!.get!;
const typedArrayBufferGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'buffer')!.get!;
const typedArraySet = (typedArrayPrototype as { set: (array: ArrayLike<number>, offset?: number) => void }).set;
const typedArrayAt = (typedArrayPrototype as { at: (index: number) => number | undefined }).at;
const arrayBufferByteLengthGet = objectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const TOO_LARGE = objectFreeze(objectCreate(null));

const PRIVATE_PREFIX = 'p2p-offramp/private-agreement/v1';
const SOLANA_PREFIX = 'p2p-offramp/solana/basic/v1';
export const MAX_PRIVATE_AGREEMENT_BYTES = 16 * 1024;
export const MAX_INSTRUCTIONS_BYTES = 4 * 1024;
export const MIN_ESCROW_SECONDS = 1800;
export const MAX_ESCROW_SECONDS = 604_800;
const U64 = (1n << 64n) - 1n, U128 = (1n << 128n) - 1n;
const HEX_CHARS = '0123456789abcdef';

const CAPABILITY_FIELDS = objectFreeze(['id', 'policyHash', 'version'] as const);
const AGREEMENT_FIELDS = objectFreeze(['agreementSalt', 'capabilities', 'fiatCurrency', 'fiatMinorUnits', 'fiatScale', 'orderId', 'paymentInstructions', 'revision', 'v'] as const);
const SOLANA_TERMS_FIELDS = objectFreeze([
  'acceptBeforeSeconds', 'amountBaseUnits', 'assetKind', 'buyer', 'capabilitiesHash', 'escrowExpirySeconds',
  'genesisHash', 'mint', 'orderId', 'privateAgreementHash', 'programId', 'revision', 'seller', 'sellerNonce', 'tokenProgram',
] as const);

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = (() => {
  const table = new NativeInt8Array(128);
  for (let i = 0; i < 128; i++) table[i] = -1;
  for (let i = 0; i < BASE58.length; i++) table[reflectApply(stringCharCodeAt, BASE58, [i]) as number] = i;
  return table;
})();

function defineOwnData(target: object, key: PropertyKey, value: unknown, enumerable: boolean): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = enumerable;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

function defineDataElement(target: unknown[], index: number, value: unknown): void {
  defineOwnData(target, index, value, true);
}

export class TermsError extends NativeError {
  declare readonly code: 'INVALID_INPUT' | 'LIMIT_EXCEEDED' | 'UNSUPPORTED_VERSION' | 'EXPIRED';
  readonly #brand = true;
  constructor(code: TermsError['code'] = 'INVALID_INPUT') {
    super('Invalid trade terms.');
    defineOwnData(this, 'name', 'TermsError', false);
    defineOwnData(this, 'code', code, true);
  }
  static isTermsError(value: unknown): value is TermsError {
    return typeof value === 'object' && value !== null && #brand in value;
  }
}
const fail = (code?: TermsError['code']): never => { throw new TermsError(code); };

function hasField(fields: readonly string[], candidate: string): boolean {
  for (let i = 0; i < fields.length; i++) {
    if (fields[i] === candidate) return true;
  }
  return false;
}

function parseCanonicalArrayIndex(key: string): number {
  if (key.length === 0 || key.length > 10) return -1;
  const first = reflectApply(stringCharCodeAt, key, [0]) as number;
  if (key.length === 1) return first >= 48 && first <= 57 ? first - 48 : -1;
  if (first < 49 || first > 57) return -1;
  let value = first - 48;
  for (let i = 1; i < key.length; i++) {
    const c = reflectApply(stringCharCodeAt, key, [i]) as number;
    if (c < 48 || c > 57) return -1;
    value = value * 10 + (c - 48);
  }
  return value;
}

/** Snapshot an exact JSON-shaped record using data descriptors only; untrusted accessors are never invoked. */
function exactDataObject(input: unknown, fields: readonly string[]): Readonly<Record<string, unknown>> {
  try {
    if (typeof input !== 'object' || input === null || arrayIsArray(input)) return fail();
    const prototype: unknown = objectGetPrototypeOf(input);
    if (prototype !== objectPrototype && prototype !== null) return fail();
    const ownKeys = reflectOwnKeys(input);
    if (ownKeys.length !== fields.length) return fail();
    for (let i = 0; i < ownKeys.length; i++) {
      const key = ownKeys[i];
      if (typeof key !== 'string' || !hasField(fields, key)) return fail();
    }
    const copy = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i]!;
      const descriptor = objectGetOwnPropertyDescriptor(input, field);
      if (!descriptor || descriptor.enumerable !== true || !objectHasOwn(descriptor, 'value')) return fail();
      defineOwnData(copy, field, descriptor.value, true);
    }
    return objectFreeze(copy);
  } catch { return fail(); }
}

/** Copy dense arrays with no custom properties or accessor elements. */
function exactDataArray(input: unknown, maximum: number): readonly unknown[] {
  try {
    if (!arrayIsArray(input) || objectGetPrototypeOf(input) !== arrayPrototype) return fail();
    const lengthDescriptor = objectGetOwnPropertyDescriptor(input, 'length');
    if (!lengthDescriptor || !objectHasOwn(lengthDescriptor, 'value') || typeof lengthDescriptor.value !== 'number' ||
        !numberIsSafeInteger(lengthDescriptor.value) || lengthDescriptor.value < 0 || objectIs(lengthDescriptor.value, -0)) return fail();
    if (lengthDescriptor.value > maximum) throw TOO_LARGE;
    const length = lengthDescriptor.value;
    const ownKeys = reflectOwnKeys(input);
    if (ownKeys.length !== length + 1) return fail();
    for (let i = 0; i < ownKeys.length; i++) {
      const key = ownKeys[i];
      if (key === 'length') continue;
      if (typeof key !== 'string') return fail();
      const parsedIdx = parseCanonicalArrayIndex(key);
      if (parsedIdx < 0 || parsedIdx >= length) return fail();
    }
    const copy: unknown[] = [];
    for (let index = 0; index < length; index++) {
      const descriptor = objectGetOwnPropertyDescriptor(input, index);
      if (!descriptor || descriptor.enumerable !== true || !objectHasOwn(descriptor, 'value')) return fail();
      defineDataElement(copy, index, descriptor.value);
    }
    return objectFreeze(copy);
  } catch (error) { return error === TOO_LARGE ? fail('LIMIT_EXCEEDED') : fail(); }
}

export interface CapabilityV1 { readonly id: string; readonly version: string; readonly policyHash: string; }
export interface PrivateAgreementV1 {
  readonly v: 1; readonly orderId: string; readonly revision: string; readonly fiatCurrency: string;
  readonly fiatMinorUnits: string; readonly fiatScale: number; readonly paymentInstructions: string;
  readonly capabilities: readonly CapabilityV1[]; readonly agreementSalt: string;
}
export interface SolanaTermsInput {
  readonly genesisHash: string; readonly programId: string; readonly orderId: string; readonly seller: string; readonly buyer: string;
  readonly assetKind: 'native' | 'spl'; readonly mint: string | null; readonly tokenProgram: string | null;
  readonly privateAgreementHash: string; readonly capabilitiesHash: string; readonly sellerNonce: string;
  readonly revision: string; readonly amountBaseUnits: string; readonly acceptBeforeSeconds: string; readonly escrowExpirySeconds: string;
}

function lowerHexNibble(c: number): number {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 97 && c <= 102) return c - 87;
  return -1;
}

function hex32(input: unknown): Uint8Array {
  if (typeof input !== 'string' || input.length !== 64) return fail();
  const out = new NativeUint8Array(32);
  for (let i = 0; i < 32; i++) {
    const hi = lowerHexNibble(reflectApply(stringCharCodeAt, input, [i * 2]) as number);
    const lo = lowerHexNibble(reflectApply(stringCharCodeAt, input, [i * 2 + 1]) as number);
    if (hi < 0 || lo < 0) return fail();
    out[i] = (hi << 4) | lo;
  }
  return out;
}

/** Canonical unsigned decimal string (no sign, no leading zeros, no exponent/float) bounded by `max`. */
function unsigned(input: unknown, max: bigint, minimum = 0n): bigint {
  if (typeof input !== 'string' || input.length < 1 || input.length > 40) return fail();
  const first = reflectApply(stringCharCodeAt, input, [0]) as number;
  if (input.length === 1) {
    if (first < 48 || first > 57) return fail();
  } else {
    if (first < 49 || first > 57) return fail();
    for (let i = 1; i < input.length; i++) {
      const c = reflectApply(stringCharCodeAt, input, [i]) as number;
      if (c < 48 || c > 57) return fail();
    }
  }
  const value = NativeBigInt(input);
  if (value < minimum || value > max) return fail();
  return value;
}

const utf8 = NativeTextEncoder ? new NativeTextEncoder() : undefined;
const utf8Encode = NativeTextEncoder?.prototype?.encode;

function hasLoneSurrogate(input: string): boolean {
  const len = input.length;
  for (let i = 0; i < len; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= len) return true;
      const next = reflectApply(stringCharCodeAt, input, [i + 1]) as number;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function isPrintableAscii(input: string): boolean {
  for (let i = 0; i < input.length; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (c < 0x21 || c > 0x7e) return false;
  }
  return true;
}

function isUpperAscii3(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 3) return false;
  for (let i = 0; i < 3; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (c < 65 || c > 90) return false;
  }
  return true;
}

/** Exact UTF-8 of an already-valid JS string; lone surrogates are rejected rather than replaced. */
function text(input: unknown, minimum: number, maximum: number, ascii = false): Uint8Array {
  if (typeof input !== 'string') return fail();
  // UTF-8 needs at least one byte per UTF-16 code unit, so a longer string can never fit: refuse before encode allocation.
  if (input.length > maximum) return fail('LIMIT_EXCEEDED');
  if (hasLoneSurrogate(input)) return fail();
  if (ascii && !isPrintableAscii(input)) return fail();
  if (!utf8 || typeof utf8Encode !== 'function') return fail();
  const bytes = reflectApply(utf8Encode, utf8, [input]) as Uint8Array;
  const byteLength = reflectApply(typedArrayByteLengthGet, bytes, []) as number;
  if (byteLength < minimum) return fail();
  if (byteLength > maximum) return fail('LIMIT_EXCEEDED');
  return bytes;
}

function beFixed(value: bigint, bytes: number): Uint8Array {
  const out = new NativeUint8Array(bytes);
  for (let index = bytes - 1, rest = value; index >= 0; index--, rest >>= 8n) out[index] = NativeNumber(rest & 0xffn);
  return out;
}

function leU64(value: bigint): Uint8Array {
  const out = new NativeUint8Array(8);
  for (let index = 0, rest = value; index < 8; index++, rest >>= 8n) out[index] = NativeNumber(rest & 0xffn);
  return out;
}

function singleByte(value: number): Uint8Array {
  const out = new NativeUint8Array(1);
  out[0] = value;
  return out;
}

function pushLengthPrefixed(parts: Uint8Array[], idx: number, bytes: Uint8Array): number {
  const len = reflectApply(typedArrayByteLengthGet, bytes, []) as number;
  defineDataElement(parts, idx++, beFixed(NativeBigInt(len), 4));
  defineDataElement(parts, idx++, bytes);
  return idx;
}

function concat(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (let i = 0; i < parts.length; i++) total += reflectApply(typedArrayByteLengthGet, parts[i]!, []) as number;
  const out = new NativeUint8Array(total);
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    reflectApply(typedArraySet, out, [part, offset]);
    offset += reflectApply(typedArrayByteLengthGet, part, []) as number;
  }
  return out;
}

function prefix(label: string): Uint8Array {
  if (!utf8 || typeof utf8Encode !== 'function') return fail();
  const encoded = reflectApply(utf8Encode, utf8, [label]) as Uint8Array;
  const parts: Uint8Array[] = [];
  defineDataElement(parts, 0, encoded);
  defineDataElement(parts, 1, singleByte(0));
  return concat(parts);
}

/** count u8 + entries (id, version as length-prefixed UTF-8; policyHash as length-prefixed UTF-8 hex). Sorted unique IDs. */
function capabilityBytes(input: unknown): Uint8Array[] {
  const entries = exactDataArray(input, 8);
  const parts: Uint8Array[] = [];
  let idx = 0;
  defineDataElement(parts, idx++, singleByte(entries.length));
  let previous: string | undefined;
  for (let i = 0; i < entries.length; i++) {
    const capability = exactDataObject(entries[i], CAPABILITY_FIELDS) as unknown as CapabilityV1;
    const id = text(capability.id, 1, 64, true);
    // Sorted by exact byte order of the ASCII ID; equal IDs are duplicates.
    if (previous !== undefined && !(previous < capability.id)) return fail();
    previous = capability.id;
    hex32(capability.policyHash);
    idx = pushLengthPrefixed(parts, idx, id);
    idx = pushLengthPrefixed(parts, idx, text(capability.version, 1, 32));
    idx = pushLengthPrefixed(parts, idx, text(capability.policyHash, 64, 64, true));
  }
  return parts;
}

/** Exact G16 salted private-agreement bytes. Unknown fields, bad UTF-8 and noncanonical integers fail closed. */
export function encodePrivateAgreement(input: PrivateAgreementV1): Uint8Array<ArrayBuffer> {
  const agreement = exactDataObject(input, AGREEMENT_FIELDS) as unknown as PrivateAgreementV1;
  if (agreement.v !== 1) return fail('UNSUPPORTED_VERSION');
  if (!isUpperAscii3(agreement.fiatCurrency)) return fail();
  hex32(agreement.orderId);
  if (typeof agreement.fiatScale !== 'number' || !numberIsInteger(agreement.fiatScale) ||
      objectIs(agreement.fiatScale, -0) || agreement.fiatScale < 0 || agreement.fiatScale > 6) return fail();
  const capParts = capabilityBytes(agreement.capabilities);
  const parts: Uint8Array[] = [];
  let idx = 0;
  defineDataElement(parts, idx++, prefix(PRIVATE_PREFIX));
  defineDataElement(parts, idx++, singleByte(1));
  idx = pushLengthPrefixed(parts, idx, text(agreement.orderId, 64, 64, true));
  defineDataElement(parts, idx++, beFixed(unsigned(agreement.revision, U64, 1n), 8));
  idx = pushLengthPrefixed(parts, idx, text(agreement.fiatCurrency, 3, 3, true));
  defineDataElement(parts, idx++, beFixed(unsigned(agreement.fiatMinorUnits, U128, 1n), 16));
  defineDataElement(parts, idx++, singleByte(agreement.fiatScale));
  idx = pushLengthPrefixed(parts, idx, text(agreement.paymentInstructions, 0, MAX_INSTRUCTIONS_BYTES));
  for (let i = 0; i < capParts.length; i++) defineDataElement(parts, idx++, capParts[i]!);
  defineDataElement(parts, idx++, hex32(agreement.agreementSalt));
  const bytes = concat(parts);
  if ((reflectApply(typedArrayByteLengthGet, bytes, []) as number) > MAX_PRIVATE_AGREEMENT_BYTES) return fail('LIMIT_EXCEEDED');
  return bytes;
}

/** Same count+entry capability encoding without salt or prefix; a core trade uses count zero. */
export function encodeCapabilities(input: readonly CapabilityV1[]): Uint8Array<ArrayBuffer> { return concat(capabilityBytes(input)); }

function solanaKey(input: unknown): Uint8Array {
  if (typeof input !== 'string' || input.length < 32 || input.length > 44) return fail();
  let value = 0n;
  let leading = 0;
  let countingLeading = true;
  for (let i = 0; i < input.length; i++) {
    const code = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (code >= 128) return fail();
    const digit = BASE58_MAP[code]!;
    if (digit < 0) return fail();
    if (countingLeading) {
      if (code === 49) leading++;
      else countingLeading = false;
    }
    value = value * 58n + NativeBigInt(digit);
  }
  const bodyLen = value === 0n ? 0 : (((reflectApply(bigIntToString, value, [16]) as string).length + 1) >> 1);
  if (leading + bodyLen !== 32) return fail();
  const out = new NativeUint8Array(32);
  if (bodyLen > 0) {
    const body = beFixed(value, bodyLen);
    reflectApply(typedArraySet, out, [body, leading]);
  }
  return out;
}

/** G16 canonical Solana terms bytes; termsHash (trade id) is their SHA-256.
 * Peer acceptance signs off-chain v1 messages binding termsHash, not these raw bytes.
 * See packages/chain-solana/docs/acceptance.md. */
export function encodeSolanaTerms(input: SolanaTermsInput): Uint8Array<ArrayBuffer> {
  const terms = exactDataObject(input, SOLANA_TERMS_FIELDS) as unknown as SolanaTermsInput;
  const seller = solanaKey(terms.seller), buyer = solanaKey(terms.buyer);
  if (terms.seller === terms.buyer) return fail();
  let mint: Uint8Array, tokenProgram: Uint8Array, kind: number;
  if (terms.assetKind === 'native') {
    if (terms.mint !== null || terms.tokenProgram !== null) return fail();
    mint = new NativeUint8Array(32); tokenProgram = new NativeUint8Array(32); kind = 0;
  } else if (terms.assetKind === 'spl') {
    mint = solanaKey(terms.mint); tokenProgram = solanaKey(terms.tokenProgram); kind = 2;
  } else return fail();
  const accept = unsigned(terms.acceptBeforeSeconds, U64), expiry = unsigned(terms.escrowExpirySeconds, U64);
  const parts: Uint8Array[] = [];
  let idx = 0;
  defineDataElement(parts, idx++, prefix(SOLANA_PREFIX));
  defineDataElement(parts, idx++, solanaKey(terms.genesisHash));
  defineDataElement(parts, idx++, solanaKey(terms.programId));
  defineDataElement(parts, idx++, hex32(terms.orderId));
  defineDataElement(parts, idx++, seller);
  defineDataElement(parts, idx++, buyer);
  defineDataElement(parts, idx++, mint);
  defineDataElement(parts, idx++, tokenProgram);
  defineDataElement(parts, idx++, hex32(terms.privateAgreementHash));
  defineDataElement(parts, idx++, hex32(terms.capabilitiesHash));
  defineDataElement(parts, idx++, hex32(terms.sellerNonce));
  defineDataElement(parts, idx++, singleByte(1));
  defineDataElement(parts, idx++, leU64(unsigned(terms.revision, U64, 1n)));
  defineDataElement(parts, idx++, singleByte(kind));
  defineDataElement(parts, idx++, leU64(unsigned(terms.amountBaseUnits, U64, 1n)));
  defineDataElement(parts, idx++, leU64(accept));
  defineDataElement(parts, idx++, leU64(expiry));
  defineDataElement(parts, idx++, singleByte(0));
  return concat(parts);
}

/**
 * G16 funding-window rule evaluated against an observed chain time: chainTime < acceptBefore and
 * 1800 <= expiry - chainTime <= 604800. A funded trade ignores later acceptance expiry; that is the caller's state.
 */
export function checkFundingWindow(acceptBeforeSeconds: string, escrowExpirySeconds: string, chainTimeSeconds: string): void {
  const accept = unsigned(acceptBeforeSeconds, U64), expiry = unsigned(escrowExpirySeconds, U64), now = unsigned(chainTimeSeconds, U64);
  if (now >= accept) fail('EXPIRED');
  if (expiry < now + NativeBigInt(MIN_ESCROW_SECONDS) || expiry - now > NativeBigInt(MAX_ESCROW_SECONDS)) fail();
}

const arrayBufferDetachedGet = objectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get;

export async function sha256Hex(bytes: Uint8Array<ArrayBuffer>, digest = (data: Uint8Array<ArrayBuffer>) => globalThis.crypto.subtle.digest('SHA-256', data)): Promise<string> {
  try {
    if (typeof bytes !== 'object' || bytes === null || !arrayBufferIsView(bytes) ||
        objectGetPrototypeOf(bytes) !== NativeUint8Array.prototype ||
        reflectApply(typedArrayTagGet, bytes, []) !== 'Uint8Array' || typeof digest !== 'function') {
      return fail();
    }
    const backing = reflectApply(typedArrayBufferGet, bytes, []) as ArrayBufferLike;
    reflectApply(arrayBufferByteLengthGet, backing, []);
    if (arrayBufferDetachedGet && reflectApply(arrayBufferDetachedGet, backing, []) === true) return fail();
    // Throws TypeError on detached or out-of-bounds shrunk resizable ArrayBuffer views without copying caller-owned bytes.
    reflectApply(typedArrayAt, bytes, [0]);
  } catch {
    return fail();
  }
  const buffer = await reflectApply(digest, undefined, [bytes]);
  let view: Uint8Array<ArrayBuffer>;
  try {
    const digestLen = reflectApply(arrayBufferByteLengthGet, buffer, []) as number;
    if (arrayBufferDetachedGet && reflectApply(arrayBufferDetachedGet, buffer, []) === true) return fail();
    if (digestLen !== 32) return fail();
    view = new NativeUint8Array(buffer, 0, 32);
  } catch {
    return fail();
  }
  let out = '';
  for (let i = 0; i < 32; i++) {
    const byte = view[i]!;
    out += HEX_CHARS[byte >> 4]! + HEX_CHARS[byte & 0x0f]!;
  }
  return out;
}
