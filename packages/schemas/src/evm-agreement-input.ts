/** Private structural-only snapshot of the in-memory G16 EVM agreement bundle shape. It verifies nothing:
 * no commitments, digests, signatures, account authority, expiry or trust. Synchronous and stateless.
 * Input graph is bounded by fixed arity: 4 outer fields, 9 private fields, <=8 capabilities x3 fields,
 * 2 domain, 14 terms and exactly 2 acceptances x4 fields; every string is length-capped before inspection.
 * Residual limits: caller-supplied strings are immutable and outside erasure; JS proxy meta-traps and engine
 * allocation are not isolated. Detached/shared/resizable signature storage is rejected, not raced.
 */
import { CoreSchemaError } from './core.ts';

export interface EvmAgreementCapability { readonly id: string; readonly version: string; readonly policyHash: string; }
export interface EvmAgreementPrivate {
  readonly v: 1; readonly orderId: string; readonly revision: string; readonly fiatCurrency: string;
  readonly fiatMinorUnits: string; readonly fiatScale: number; readonly paymentInstructions: string;
  readonly capabilities: readonly Readonly<EvmAgreementCapability>[]; readonly agreementSalt: string;
}
export interface EvmAgreementDomain { readonly chainId: string; readonly verifyingContract: string; }
export interface EvmAgreementTerms {
  readonly orderId: string; readonly revision: string; readonly networkId: string; readonly deploymentId: string;
  readonly seller: string; readonly buyer: string; readonly assetKind: 'native' | 'erc20'; readonly asset: string;
  readonly amountBaseUnits: string; readonly privateAgreementHash: string; readonly capabilitiesHash: string;
  readonly sellerNonce: string; readonly acceptBeforeSeconds: string; readonly escrowExpirySeconds: string;
}
export interface EvmAgreementAcceptance {
  readonly termsHash: string; readonly role: 'seller' | 'buyer'; readonly walletAccount: string;
  readonly signature: Uint8Array<ArrayBuffer>;
}
export interface EvmAgreementInputSnapshot {
  readonly privateAgreement: Readonly<EvmAgreementPrivate>;
  readonly domain: Readonly<EvmAgreementDomain>;
  readonly terms: Readonly<EvmAgreementTerms>;
  readonly acceptances: readonly Readonly<EvmAgreementAcceptance>[];
}

type Code = CoreSchemaError['code'];

const ownKeys = Reflect.ownKeys;
const reflectApply = Reflect.apply;
const getDesc = Object.getOwnPropertyDescriptor;
const getProto = Object.getPrototypeOf;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectProto = Object.prototype;
const arrayProto = Array.prototype;
const abProto = ArrayBuffer.prototype;
const isArr = Array.isArray;
const numberIsSafeInteger = Number.isSafeInteger;
const numberIsInteger = Number.isInteger;
const NativeString = String;
const strCharCodeAt = String.prototype.charCodeAt;
const NativeWeakMap = WeakMap;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;

const typedProto = getProto(Uint8Array.prototype) as object;
const tagGet = getDesc(typedProto, Symbol.toStringTag)!.get! as (this: unknown) => unknown;
const lenGet = getDesc(typedProto, 'length')!.get! as (this: unknown) => number;
const offGet = getDesc(typedProto, 'byteOffset')!.get! as (this: unknown) => number;
const bufGet = getDesc(typedProto, 'buffer')!.get! as (this: unknown) => ArrayBufferLike;
const u8Fill = getDesc(typedProto, 'fill')!.value as (this: Uint8Array, value: number) => Uint8Array;
const abByteLength = getDesc(abProto, 'byteLength')!.get! as (this: unknown) => number;
const abResizable = getDesc(abProto, 'resizable')?.get as ((this: unknown) => boolean) | undefined;
const abDetached = getDesc(abProto, 'detached')?.get as ((this: unknown) => boolean) | undefined;
/** Cached intrinsic constructor + %TypedArray%.prototype.set: neither consults constructor/Symbol.species nor caller methods. */
const NativeU8 = Uint8Array;
const u8Set = Uint8Array.prototype.set;

const U64_MAX = '18446744073709551615';
const U128_MAX = '340282366920938463463374607431768211455';
const U256_MAX = '115792089237316195423570985008687907853269984665640564039457584007913129639935';
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';

const OUTER_KEYS = objectFreeze(['privateAgreement', 'domain', 'terms', 'acceptances'] as const);
const PRIVATE_KEYS = objectFreeze(['v', 'orderId', 'revision', 'fiatCurrency', 'fiatMinorUnits', 'fiatScale', 'paymentInstructions', 'capabilities', 'agreementSalt'] as const);
const CAPABILITY_KEYS = objectFreeze(['id', 'version', 'policyHash'] as const);
const DOMAIN_KEYS = objectFreeze(['chainId', 'verifyingContract'] as const);
const TERMS_KEYS = objectFreeze(['acceptBeforeSeconds', 'amountBaseUnits', 'asset', 'assetKind', 'buyer', 'capabilitiesHash', 'deploymentId',
  'escrowExpirySeconds', 'networkId', 'orderId', 'privateAgreementHash', 'revision', 'seller', 'sellerNonce'] as const);
const ACCEPTANCE_KEYS = objectFreeze(['termsHash', 'role', 'walletAccount', 'signature'] as const);

const ownErrors = new NativeWeakMap<object, Code>();

function fail(code: Code = 'INVALID_INPUT'): never {
  const err = new CoreSchemaError(code);
  reflectApply(weakMapSet, ownErrors, [err, code]);
  throw err;
}

function ownErrorCode(error: unknown): Code | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  return reflectApply(weakMapGet, ownErrors, [error]);
}

function guard<T>(read: () => T): T {
  try { return read(); } catch (error) { if (ownErrorCode(error) !== undefined) throw error; return fail(); }
}
/** Untrusted meta-operation boundary: whatever a hostile trap throws (including a forged CoreSchemaError) is
 * discarded uninspected and replaced by a fresh fixed INVALID_INPUT. */
function meta<T>(read: () => T): T {
  try { return read(); } catch { return fail(); }
}

function defineDataElement<T>(array: T[], index: number, value: T): void {
  const descriptor = objectCreate(null) as PropertyDescriptor;
  descriptor.value = value;
  descriptor.writable = true;
  descriptor.enumerable = true;
  descriptor.configurable = true;
  objectDefineProperty(array, NativeString(index), descriptor);
}

function hasKey(keys: readonly string[], candidate: string): boolean {
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] === candidate) return true;
  }
  return false;
}

function dataRecord(input: unknown, keys: readonly string[]): Record<string, unknown> {
  return guard(() => {
    if (typeof input !== 'object' || input === null || meta(() => isArr(input))) return fail();
    const proto = meta(() => getProto(input));
    if (proto !== objectProto && proto !== null) return fail();
    const actual = meta(() => ownKeys(input));
    if (actual.length !== keys.length) return fail();
    for (let i = 0; i < actual.length; i++) {
      const k = actual[i];
      if (typeof k !== 'string' || !hasKey(keys, k)) return fail();
    }
    const out = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const d = meta(() => getDesc(input, key));
      if (!d || !d.enumerable || !objectHasOwn(d, 'value')) return fail();
      out[key] = d.value;
    }
    return out;
  });
}

function dataArray(input: unknown, max: number): unknown[] {
  return guard(() => {
    if (typeof input !== 'object' || input === null || !meta(() => isArr(input)) || meta(() => getProto(input)) !== arrayProto) return fail();
    const ld = meta(() => getDesc(input, 'length'));
    if (!ld || !objectHasOwn(ld, 'value') || typeof ld.value !== 'number' || !numberIsSafeInteger(ld.value) || ld.value < 0 || objectIs(ld.value, -0)) return fail();
    if (ld.value > max) return fail('LIMIT_EXCEEDED');
    const n = ld.value, keys = meta(() => ownKeys(input));
    if (keys.length !== n + 1) return fail();
    const out: unknown[] = [];
    for (let i = 0; i < n; i++) {
      const d = meta(() => getDesc(input, NativeString(i)));
      if (!d || !d.enumerable || !objectHasOwn(d, 'value')) return fail();
      defineDataElement(out, i, d.value);
    }
    return out;
  });
}

function isLowerHexChar(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x66);
}

function hex64(v: unknown): string {
  if (typeof v !== 'string' || v.length !== 64) return fail();
  for (let i = 0; i < 64; i++) {
    if (!isLowerHexChar(reflectApply(strCharCodeAt, v, [i]))) return fail();
  }
  return v;
}

function addr(v: unknown, zero: boolean): string {
  if (typeof v !== 'string' || v.length !== 42) return fail();
  if (reflectApply(strCharCodeAt, v, [0]) !== 0x30 || reflectApply(strCharCodeAt, v, [1]) !== 0x78) return fail();
  for (let i = 2; i < 42; i++) {
    if (!isLowerHexChar(reflectApply(strCharCodeAt, v, [i]))) return fail();
  }
  if (!zero && v === ZERO_ADDR) return fail();
  return v;
}

function isIdentifier(v: unknown): v is string {
  if (typeof v !== 'string' || v.length < 1 || v.length > 64) return false;
  const c0 = reflectApply(strCharCodeAt, v, [0]);
  const validStart = (c0 >= 0x30 && c0 <= 0x39) || (c0 >= 0x41 && c0 <= 0x5a) || (c0 >= 0x61 && c0 <= 0x7a);
  if (!validStart) return false;
  let prev = c0;
  for (let i = 1; i < v.length; i++) {
    const c = reflectApply(strCharCodeAt, v, [i]);
    const valid =
      (c >= 0x30 && c <= 0x39) ||
      (c >= 0x41 && c <= 0x5a) ||
      (c >= 0x61 && c <= 0x7a) ||
      c === 0x2e || c === 0x5f || c === 0x2d;
    if (!valid || (c === 0x2e && prev === 0x2e)) return false;
    prev = c;
  }
  return true;
}

/** digitCap is checked on string length before bounded lexicographic range comparison (zero BigInt/RegExp). */
function uint(v: unknown, digitCap: number, maxText: string, allowZero: boolean): string {
  if (typeof v !== 'string' || v.length < 1 || v.length > digitCap) return fail();
  const first = reflectApply(strCharCodeAt, v, [0]);
  if (v.length === 1) {
    if (first < 0x30 || first > 0x39) return fail();
    if (!allowZero && first === 0x30) return fail();
    return v;
  }
  if (first < 0x31 || first > 0x39) return fail();
  for (let i = 1; i < v.length; i++) {
    const c = reflectApply(strCharCodeAt, v, [i]);
    if (c < 0x30 || c > 0x39) return fail();
  }
  if (v.length === digitCap && v > maxText) return fail();
  return v;
}

/** Conservative code-unit cap precedes validation and exact UTF-8 byte-length accounting (zero TextEncoder/RegExp). */
function text(v: unknown, min: number, max: number, ascii: boolean): string {
  if (typeof v !== 'string') return fail();
  if (v.length > max) return fail('LIMIT_EXCEEDED');
  let utf8Bytes = 0;
  for (let i = 0; i < v.length; i++) {
    const c = reflectApply(strCharCodeAt, v, [i]);
    if (ascii) {
      if (c < 0x21 || c > 0x7e) return fail();
      utf8Bytes += 1;
      continue;
    }
    if (c <= 0x7f) {
      utf8Bytes += 1;
    } else if (c <= 0x7ff) {
      utf8Bytes += 2;
    } else if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= v.length) return fail();
      const low = reflectApply(strCharCodeAt, v, [i + 1]);
      if (low < 0xdc00 || low > 0xdfff) return fail();
      i++;
      utf8Bytes += 4;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return fail();
    } else {
      utf8Bytes += 3;
    }
  }
  if (utf8Bytes < min) return fail();
  if (utf8Bytes > max) return fail('LIMIT_EXCEEDED');
  return v;
}

function isCurrencyCode(v: unknown): v is string {
  if (typeof v !== 'string' || v.length !== 3) return false;
  for (let i = 0; i < 3; i++) {
    const c = reflectApply(strCharCodeAt, v, [i]);
    if (c < 0x41 || c > 0x5a) return false;
  }
  return true;
}

function privateAgreement(input: unknown): Readonly<EvmAgreementPrivate> {
  const r = dataRecord(input, PRIVATE_KEYS);
  if (r.v !== 1) return fail('UNSUPPORTED_VERSION');
  if (!isCurrencyCode(r.fiatCurrency)) return fail();
  if (typeof r.fiatScale !== 'number' || !numberIsInteger(r.fiatScale) || r.fiatScale < 0 || r.fiatScale > 6 || objectIs(r.fiatScale, -0)) return fail();
  const orderId = hex64(r.orderId);
  const revision = uint(r.revision, 20, U64_MAX, false);
  const fiatMinorUnits = uint(r.fiatMinorUnits, 39, U128_MAX, false);
  const paymentInstructions = text(r.paymentInstructions, 0, 4096, false);
  const entries = dataArray(r.capabilities, 8);
  const caps: Readonly<EvmAgreementCapability>[] = [];
  let previous: string | undefined;
  for (let i = 0; i < entries.length; i++) {
    const c = dataRecord(entries[i], CAPABILITY_KEYS);
    const id = text(c.id, 1, 64, true);
    if (previous !== undefined && !(previous < id)) return fail();
    previous = id;
    defineDataElement(caps, i, objectFreeze({ id, version: text(c.version, 1, 32, false), policyHash: hex64(c.policyHash) }));
  }
  const agreementSalt = hex64(r.agreementSalt);
  return objectFreeze({ v: 1 as const, orderId, revision, fiatCurrency: r.fiatCurrency, fiatMinorUnits, fiatScale: r.fiatScale,
    paymentInstructions, capabilities: objectFreeze(caps), agreementSalt });
}
function domainOf(input: unknown): Readonly<EvmAgreementDomain> {
  const r = dataRecord(input, DOMAIN_KEYS);
  return objectFreeze({ chainId: uint(r.chainId, 78, U256_MAX, false), verifyingContract: addr(r.verifyingContract, false) });
}
function termsOf(input: unknown): Readonly<EvmAgreementTerms> {
  const r = dataRecord(input, TERMS_KEYS);
  if (!isIdentifier(r.networkId) || !isIdentifier(r.deploymentId)) return fail();
  const seller = addr(r.seller, false), buyer = addr(r.buyer, false);
  if (seller === buyer) return fail();
  let assetKind: 'native' | 'erc20', asset: string;
  if (r.assetKind === 'native') { assetKind = 'native'; asset = addr(r.asset, true); if (asset !== ZERO_ADDR) return fail(); }
  else if (r.assetKind === 'erc20') { assetKind = 'erc20'; asset = addr(r.asset, false); }
  else return fail();
  return objectFreeze({ orderId: hex64(r.orderId), revision: uint(r.revision, 20, U64_MAX, false), networkId: r.networkId,
    deploymentId: r.deploymentId, seller, buyer, assetKind, asset, amountBaseUnits: uint(r.amountBaseUnits, 78, U256_MAX, false),
    privateAgreementHash: hex64(r.privateAgreementHash), capabilitiesHash: hex64(r.capabilitiesHash), sellerNonce: hex64(r.sellerNonce),
    acceptBeforeSeconds: uint(r.acceptBeforeSeconds, 20, U64_MAX, true), escrowExpirySeconds: uint(r.escrowExpirySeconds, 20, U64_MAX, true) });
}

interface Checked { readonly termsHash: string; readonly role: 'seller' | 'buyer'; readonly walletAccount: string; readonly source: Uint8Array; readonly offset: number }
/** Validate signature brand/length/storage without copying; returns offset. Intrinsic getters only. */
function checkSignature(value: unknown): number {
  return guard(() => {
    if (typeof value !== 'object' || value === null) return fail();
    if (reflectApply(tagGet, value, []) !== 'Uint8Array') return fail();
    if (reflectApply(lenGet, value, []) !== 65) return fail();
    const buffer = reflectApply(bufGet, value, []);
    // Intrinsic brand: the ArrayBuffer byteLength getter throws for SharedArrayBuffer/non-ArrayBuffer (guard -> INVALID_INPUT).
    const total = reflectApply(abByteLength, buffer, []);
    if (typeof total !== 'number' || getProto(buffer) !== abProto) return fail();
    if ((abDetached !== undefined && reflectApply(abDetached, buffer, []) === true) ||
        (abResizable !== undefined && reflectApply(abResizable, buffer, []) === true)) return fail();
    const offset = reflectApply(offGet, value, []);
    if (!numberIsSafeInteger(offset) || offset < 0 || objectIs(offset, -0) || offset + 65 > total) return fail();
    return offset;
  });
}
function acceptancesOf(input: unknown, owned: Uint8Array<ArrayBuffer>[]): readonly Readonly<EvmAgreementAcceptance>[] {
  const entries = dataArray(input, 2);
  if (entries.length !== 2) return fail();
  const checked: Checked[] = [];
  for (let i = 0; i < entries.length; i++) {
    const r = dataRecord(entries[i], ACCEPTANCE_KEYS);
    const termsHash = hex64(r.termsHash);
    if (r.role !== 'seller' && r.role !== 'buyer') return fail();
    const walletAccount = addr(r.walletAccount, true);
    const offset = checkSignature(r.signature);
    for (let j = 0; j < i; j++) {
      if (checked[j]!.role === r.role) return fail();
    }
    defineDataElement(checked, i, { termsHash, role: r.role, walletAccount, source: r.signature as Uint8Array, offset });
  }
  // All data validated. Allocate a fixed owned 65-byte Uint8Array, register it BEFORE copying so any failure zeros it,
  // then copy exactly [offset, offset+65) through the cached intrinsic view constructor and %TypedArray%.prototype.set.
  // Unlike ArrayBuffer.prototype.slice this path never reads buffer.constructor / Symbol.species. A buffer detached by a
  // hostile meta-trap between validation and copy makes the intrinsic constructor/set throw -> fixed INVALID_INPUT.
  const out: Readonly<EvmAgreementAcceptance>[] = [];
  for (let i = 0; i < checked.length; i++) {
    const c = checked[i]!;
    const signature = new NativeU8(65);
    defineDataElement(owned, i, signature);
    try {
      const buffer = reflectApply(bufGet, c.source, []) as ArrayBuffer;
      if ((abDetached !== undefined && reflectApply(abDetached, buffer, []) === true) ||
          reflectApply(abByteLength, buffer, []) < c.offset + 65) return fail();
      reflectApply(u8Set, signature, [new NativeU8(buffer, c.offset, 65)]);
    } catch (error) {
      const code = ownErrorCode(error);
      return code !== undefined ? fail(code) : fail();
    }
    defineDataElement(out, i, objectFreeze({ termsHash: c.termsHash, role: c.role, walletAccount: c.walletAccount, signature }));
  }
  return objectFreeze(out);
}

/** Structural snapshot only. Caller owns and must wipe the returned signature bytes. */
export function parseEvmAgreementInput(input: unknown): Readonly<EvmAgreementInputSnapshot> {
  const owned: Uint8Array<ArrayBuffer>[] = [];
  try {
    const raw = dataRecord(input, OUTER_KEYS);
    const agreement = privateAgreement(raw.privateAgreement);
    const domain = domainOf(raw.domain);
    const terms = termsOf(raw.terms);
    const acceptances = acceptancesOf(raw.acceptances, owned);
    return objectFreeze({ privateAgreement: agreement, domain, terms, acceptances });
  } catch (error) {
    for (let i = 0; i < owned.length; i++) reflectApply(u8Fill, owned[i]!, [0]);
    if (ownErrorCode(error) !== undefined) throw error;
    return fail();
  }
}

