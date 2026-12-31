/**
 * Local, offline review of G16 EVM trade terms against an already loaded G11 registry. Review is not acceptance:
 * nothing here signs, verifies a signature, computes the EIP-712 digest, contacts a chain or enables funding.
 *
 * FROZEN CONTRACT (coordinator-owned). Implementations may change function bodies only; changing exported names,
 * shapes or rejection codes needs the integrator.
 *
 * Input format `p2p-offramp/local-terms-review/v1` is a local file/preview container, not a relay wire protocol:
 * { "format": TERMS_REVIEW_FORMAT, "terms": EvmTradeTermsV1, "privateAgreement": PrivateAgreementV1 }.
 * `terms` uses the established local EVM field convention (packages/wallet EvmTermsInput, scenario fixtures):
 * v=1 and mode=basic-manual-v1 are implied; native assets use assetKind "native" with the zero address.
 */
import { parseStrictJsonBytes, ValidationError, type DeploymentV1, type NetworkV1 } from '../../schemas/index.ts';
import { encodeCapabilities, encodePrivateAgreement, MAX_ESCROW_SECONDS, MIN_ESCROW_SECONDS, TermsError, type CapabilityV1,
  type PrivateAgreementV1 } from './trade-terms.ts';

export const TERMS_REVIEW_FORMAT = 'p2p-offramp/local-terms-review/v1';
/** Private agreement is <= 16 KiB; the container adds public terms and JSON overhead. */
export const MAX_TERMS_REVIEW_BYTES = 64 * 1024;

export interface EvmTradeTermsV1 {
  readonly orderId: string; readonly revision: string; readonly networkId: string; readonly deploymentId: string;
  readonly seller: string; readonly buyer: string; readonly assetKind: 'native' | 'erc20'; readonly asset: string;
  readonly amountBaseUnits: string; readonly privateAgreementHash: string; readonly capabilitiesHash: string;
  readonly sellerNonce: string; readonly acceptBeforeSeconds: string; readonly escrowExpirySeconds: string;
}
export interface TermsReviewDocumentV1 {
  readonly format: typeof TERMS_REVIEW_FORMAT;
  readonly terms: EvmTradeTermsV1;
  readonly privateAgreement: PrivateAgreementV1;
}

/**
 * Fixed rejection codes. The first failing step wins, so results are deterministic. Steps, in order:
 * 1. TOO_LARGE: byte length > MAX_TERMS_REVIEW_BYTES (bytes form only, before decoding).
 * 2. MALFORMED: not strict UTF-8/bounded JSON, the container is not exactly {format, terms, privateAgreement}, or
 *    `format` is not a string.
 * 3. UNSUPPORTED_FORMAT: `format` is a string other than TERMS_REVIEW_FORMAT.
 * 4. INVALID_TERMS: public terms fail exact-key/canonical-encoding checks.
 * 5. Private agreement, classified by encodePrivateAgreement/encodeCapabilities in their own field order
 *    (key set, then `v`, currency, orderId, fiatScale, then fields in encoding order): agreement v != 1 gives
 *    UNSUPPORTED_FORMAT, a G16 size limit (instructions, agreement, capabilities count) gives TOO_LARGE, any other
 *    failure gives INVALID_AGREEMENT. So an unknown agreement key wins over `v`, and a bad currency wins over size.
 * 6. AGREEMENT_MISMATCH: agreement orderId/revision differ from the public terms.
 * 7. AGREEMENT_HASH_MISMATCH, then CAPABILITIES_HASH_MISMATCH: recomputed SHA-256 differs from the public field
 *    (UNAVAILABLE if the SHA-256 provider fails; it is consulted only from this step on).
 * 8. UNKNOWN_NETWORK, NOT_EVM_NETWORK, UNKNOWN_DEPLOYMENT: registry lookup failures.
 * 9. UNSUPPORTED_ASSET: no registry asset of that kind/address on the network, or the deployment does not list it.
 * 10. UNFUNDABLE_WINDOW: no chain time t < acceptBefore satisfies 1800 <= escrowExpiry - t <= 604800 (G16).
 */
export type TermsReviewRejection =
  | 'TOO_LARGE' | 'MALFORMED' | 'UNSUPPORTED_FORMAT' | 'INVALID_TERMS' | 'INVALID_AGREEMENT' | 'AGREEMENT_MISMATCH'
  | 'AGREEMENT_HASH_MISMATCH' | 'CAPABILITIES_HASH_MISMATCH' | 'UNKNOWN_NETWORK' | 'NOT_EVM_NETWORK' | 'UNKNOWN_DEPLOYMENT'
  | 'UNSUPPORTED_ASSET' | 'UNFUNDABLE_WINDOW' | 'UNAVAILABLE';

/** Narrow read-only registry view; RegistryService satisfies it. */
export interface RegistryLookup {
  network(id: string): NetworkV1 | null;
  deployment(networkId: string, deploymentId: string): DeploymentV1 | null;
}
export type Sha256 = (bytes: Uint8Array<ArrayBuffer>) => Promise<ArrayBuffer>;

/** Frozen, display-ready result. Every string is the exact validated input or registry value; nothing is reformatted. */
export interface ReviewedEvmTerms {
  readonly network: { readonly id: string; readonly chainId: string; readonly environment: NetworkV1['environment'] };
  readonly deployment: { readonly id: string; readonly address: string; readonly protocolVersion: number };
  /** Native: address null (terms carry the zero address). ERC-20: the registry token address. */
  readonly asset: { readonly id: string; readonly kind: 'native' | 'erc20'; readonly address: string | null; readonly decimals: number };
  readonly orderId: string; readonly revision: string; readonly sellerNonce: string;
  readonly seller: string; readonly buyer: string; readonly amountBaseUnits: string;
  readonly acceptBeforeSeconds: string; readonly escrowExpirySeconds: string;
  readonly agreement: {
    readonly fiatCurrency: string; readonly fiatMinorUnits: string; readonly fiatScale: number;
    readonly paymentInstructions: string; readonly capabilities: readonly CapabilityV1[];
  };
  readonly privateAgreementSha256: string; readonly capabilitiesSha256: string;
  /** This core build supports no optional capabilities, so every listed capability ID appears here (G16: reject before wallet). */
  readonly unsupportedCapabilities: readonly string[];
}
export type TermsReviewResult =
  | { readonly ok: true; readonly value: ReviewedEvmTerms }
  | { readonly ok: false; readonly code: TermsReviewRejection };

const NativeBigInt = BigInt;
const NativeUint8Array = Uint8Array;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectKeys = Object.keys;
const arrayIsArray = Array.isArray;
const arrayBufferIsView = ArrayBuffer.isView;
const numberIsSafeInteger = Number.isSafeInteger;
const reflectApply = Reflect.apply;
const stringCharCodeAt = String.prototype.charCodeAt;
const typedArrayPrototype = objectGetPrototypeOf(NativeUint8Array.prototype) as object;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const viewByteLength = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')!.get!;
const viewBuffer = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'buffer')!.get!;
const copyBytes = (typedArrayPrototype as { set: (array: ArrayLike<number>, offset?: number) => void }).set;
const typedArrayFill = (typedArrayPrototype as { fill: (value: number, start?: number, end?: number) => unknown }).fill;
const arrayBufferByteLengthGet = objectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const arrayBufferDetachedGet = objectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get;
const validationErrorPrototype = ValidationError.prototype;
const termsErrorPrototype = TermsError.prototype;
const HEX_CHARS = '0123456789abcdef';

const reject = (code: TermsReviewRejection): TermsReviewResult => objectFreeze({ ok: false, code });
const defaultSha256: Sha256 = bytes => globalThis.crypto.subtle.digest('SHA-256', bytes);

const CONTAINER_KEYS = objectFreeze(['format', 'terms', 'privateAgreement'] as const);
const TERMS_KEYS = objectFreeze(['orderId', 'revision', 'networkId', 'deploymentId', 'seller', 'buyer', 'assetKind', 'asset', 'amountBaseUnits',
  'privateAgreementHash', 'capabilitiesHash', 'sellerNonce', 'acceptBeforeSeconds', 'escrowExpirySeconds'] as const);
/** G16 capability-count limit, enforced by encodeCapabilities; the copy below only needs to preserve "more than this". */
const MAX_CAPABILITIES = 8;
// Same canonical rules as packages/wallet tradeTermsStructHash and the G11 registry parser (not importable from core).
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const U64 = (1n << 64n) - 1n, U256 = (1n << 256n) - 1n;
const U64_MAX_LEN = 20, U256_MAX_LEN = 78;

function defineOwnData(target: object, key: PropertyKey, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

function hasKey(list: readonly string[], candidate: string): boolean {
  for (let i = 0; i < list.length; i++) {
    if (list[i] === candidate) return true;
  }
  return false;
}

function isLowerHexChar(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 97 && c <= 102);
}

function isHex32(value: string): boolean {
  if (value.length !== 64) return false;
  for (let i = 0; i < 64; i++) {
    if (!isLowerHexChar(reflectApply(stringCharCodeAt, value, [i]) as number)) return false;
  }
  return true;
}

function isValidationErrorCode(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) return undefined;
  try {
    if (objectGetPrototypeOf(error) !== validationErrorPrototype) return undefined;
    const desc = objectGetOwnPropertyDescriptor(error, 'code');
    return desc && objectHasOwn(desc, 'value') ? desc.value : undefined;
  } catch { return undefined; }
}

function isTermsErrorCode(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) return undefined;
  try {
    if (objectGetPrototypeOf(error) !== termsErrorPrototype) return undefined;
    const desc = objectGetOwnPropertyDescriptor(error, 'code');
    return desc && objectHasOwn(desc, 'value') ? desc.value : undefined;
  } catch { return undefined; }
}

/**
 * Exact own-enumerable key set, each value read exactly once into a null-prototype record, so a getter or proxy
 * cannot show one value to validation and another to the result. Null when not a non-array object; may throw for hostile input.
 */
function exactFields<K extends string>(input: unknown, keys: readonly K[]): Record<K, unknown> | null {
  if (typeof input !== 'object' || input === null || arrayIsArray(input)) return null;
  const actual = objectKeys(input);
  if (actual.length !== keys.length) return null;
  for (let i = 0; i < keys.length; i++) {
    if (!hasKey(actual, keys[i]!)) return null;
  }
  const out = objectCreate(null) as Record<K, unknown>;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    defineOwnData(out, key, (input as Record<K, unknown>)[key]);
  }
  return out;
}
/** Shallow own-enumerable copy (null-prototype); null for non-objects and arrays. May throw for hostile input. */
function copyRecord(input: unknown): Record<string, unknown> | null {
  if (typeof input !== 'object' || input === null || arrayIsArray(input)) return null;
  const out = objectCreate(null) as Record<string, unknown>;
  const actual = objectKeys(input);
  for (let i = 0; i < actual.length; i++) {
    const key = actual[i]!;
    defineOwnData(out, key, (input as Record<string, unknown>)[key]);
  }
  return out;
}
/**
 * Plain-data copy of the private agreement for encodePrivateAgreement, which then performs every field check.
 * Replacements keep the encoder's classification: non-records become null (INVALID_INPUT) and an over-long capability
 * list becomes MAX_CAPABILITIES + 1 nulls (LIMIT_EXCEEDED) without reading its entries.
 */
function copyAgreement(input: unknown): Record<string, unknown> | null {
  const agreement = copyRecord(input);
  if (agreement === null) return null;
  if (!objectHasOwn(agreement, 'capabilities')) return agreement;
  const capabilities = agreement.capabilities;
  if (!arrayIsArray(capabilities)) { defineOwnData(agreement, 'capabilities', null); return agreement; }
  const length: unknown = capabilities.length;
  if (typeof length !== 'number' || !numberIsSafeInteger(length) || objectIs(length, -0) || length < 0) {
    defineOwnData(agreement, 'capabilities', null);
  } else if (length > MAX_CAPABILITIES) {
    const sentinel: null[] = [];
    for (let i = 0; i < MAX_CAPABILITIES + 1; i++) defineOwnData(sentinel, i, null);
    defineOwnData(agreement, 'capabilities', sentinel);
  } else {
    const copiedCaps: (Record<string, unknown> | null)[] = [];
    for (let i = 0; i < length; i++) {
      defineOwnData(copiedCaps, i, objectHasOwn(capabilities, i) ? copyRecord(capabilities[i]) : null);
    }
    defineOwnData(agreement, 'capabilities', copiedCaps);
  }
  return agreement;
}

/** Canonical unsigned decimal (no sign, leading zero, exponent or fraction) in [minimum, max]; length-bounded before BigInt. */
function canonicalUnsigned(value: string, max: bigint, maxLen: number, minimum: bigint): boolean {
  if (value.length === 0 || value.length > maxLen) return false;
  const first = reflectApply(stringCharCodeAt, value, [0]) as number;
  if (value.length === 1) {
    if (first < 48 || first > 57) return false;
  } else {
    if (first < 49 || first > 57) return false;
    for (let i = 1; i < value.length; i++) {
      const c = reflectApply(stringCharCodeAt, value, [i]) as number;
      if (c < 48 || c > 57) return false;
    }
  }
  const parsed = NativeBigInt(value);
  return parsed >= minimum && parsed <= max;
}
function identifier(value: string): boolean {
  if (value.length < 1 || value.length > 64) return false;
  const isAlnum = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
  if (!isAlnum(reflectApply(stringCharCodeAt, value, [0]) as number)) return false;
  let prevDot = false;
  for (let i = 1; i < value.length; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (c === 46) {
      if (prevDot) return false;
      prevDot = true;
    } else if (isAlnum(c) || c === 95 || c === 45) {
      prevDot = false;
    } else {
      return false;
    }
  }
  return true;
}
function account(value: string): boolean {
  if (value.length !== 42 ||
      (reflectApply(stringCharCodeAt, value, [0]) as number) !== 48 ||
      (reflectApply(stringCharCodeAt, value, [1]) as number) !== 120) return false;
  let allZero = true;
  for (let i = 2; i < 42; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (!isLowerHexChar(c)) return false;
    if (c !== 48) allZero = false;
  }
  return !allZero;
}

function canonicalTerms(fields: Record<(typeof TERMS_KEYS)[number], unknown>): EvmTradeTermsV1 | null {
  for (let i = 0; i < TERMS_KEYS.length; i++) {
    if (typeof fields[TERMS_KEYS[i]!] !== 'string') return null;
  }
  const terms = fields as EvmTradeTermsV1;
  const valid = identifier(terms.networkId) && identifier(terms.deploymentId)
    && isHex32(terms.orderId) && isHex32(terms.sellerNonce)
    && isHex32(terms.privateAgreementHash) && isHex32(terms.capabilitiesHash)
    && account(terms.seller) && account(terms.buyer) && terms.seller !== terms.buyer
    && canonicalUnsigned(terms.revision, U64, U64_MAX_LEN, 1n) && canonicalUnsigned(terms.amountBaseUnits, U256, U256_MAX_LEN, 1n)
    && canonicalUnsigned(terms.acceptBeforeSeconds, U64, U64_MAX_LEN, 0n) && canonicalUnsigned(terms.escrowExpirySeconds, U64, U64_MAX_LEN, 0n)
    && (terms.assetKind === 'native' ? terms.asset === ZERO_ADDRESS : terms.assetKind === 'erc20' && account(terms.asset));
  return valid ? terms : null;
}

/**
 * True iff some integer chain time t >= 0 satisfies t < acceptBefore and 1800 <= expiry - t <= 604800 (G16 funding rule),
 * i.e. max(0, expiry - 604800) <= min(acceptBefore - 1, expiry - 1800); this already rejects acceptBefore = 0 and
 * expiry < 1800. Inputs are already canonical u64 strings.
 */
function fundable(acceptBeforeSeconds: string, escrowExpirySeconds: string): boolean {
  const accept = NativeBigInt(acceptBeforeSeconds), expiry = NativeBigInt(escrowExpirySeconds);
  const minimum = NativeBigInt(MIN_ESCROW_SECONDS), maximum = NativeBigInt(MAX_ESCROW_SECONDS);
  const earliest = expiry > maximum ? expiry - maximum : 0n;
  const latest = accept - 1n < expiry - minimum ? accept - 1n : expiry - minimum;
  return earliest <= latest;
}

/** Lowercase hex SHA-256 of a fresh copy, or null if the provider throws, rejects or returns anything but a 32-byte ArrayBuffer. */
async function digestHex(sha256: Sha256, bytes: Uint8Array): Promise<string | null> {
  if (typeof sha256 !== 'function') return null;
  let copy: Uint8Array<ArrayBuffer>;
  try {
    const len = reflectApply(viewByteLength, bytes, []) as number;
    copy = new NativeUint8Array(len);
    reflectApply(copyBytes, copy, [bytes]);
  } catch { return null; }
  const copyBuffer = reflectApply(viewBuffer, copy, []) as ArrayBufferLike;
  try {
    const digest: unknown = await reflectApply(sha256, undefined, [copy]);
    if (digest === copyBuffer) return null;
    const digestLen = reflectApply(arrayBufferByteLengthGet, digest, []) as number;
    if (arrayBufferDetachedGet && reflectApply(arrayBufferDetachedGet, digest, []) === true) return null;
    if (digestLen !== 32) return null;
    const view = new NativeUint8Array(digest as ArrayBuffer, 0, 32);
    let out = '';
    for (let i = 0; i < 32; i++) {
      const byte = view[i]!;
      out += HEX_CHARS[byte >> 4]! + HEX_CHARS[byte & 0x0f]!;
    }
    return out;
  } catch { return null; }
  finally {
    try { reflectApply(typedArrayFill, copy, [0]); } catch { /* custom sha256 detached copy */ }
  }
}

/** Bytes → frozen result. Never throws for any input; size is checked before decoding. */
export async function reviewTermsBytes(registry: RegistryLookup, bytes: Uint8Array, sha256?: Sha256): Promise<TermsReviewResult> {
  let copy: Uint8Array<ArrayBuffer>;
  try {
    if (typeof bytes !== 'object' || bytes === null || !arrayBufferIsView(bytes) ||
        reflectApply(typedArrayTagGet, bytes, []) !== 'Uint8Array') return reject('MALFORMED');
    const backing = reflectApply(viewBuffer, bytes, []) as ArrayBufferLike;
    reflectApply(arrayBufferByteLengthGet, backing, []);
    if (arrayBufferDetachedGet && reflectApply(arrayBufferDetachedGet, backing, []) === true) return reject('MALFORMED');
    const length = reflectApply(viewByteLength, bytes, []) as number;
    if (length > MAX_TERMS_REVIEW_BYTES) return reject('TOO_LARGE');
    // Bound the intrinsic view before allocating; copy only its actual offset/range.
    copy = new NativeUint8Array(length);
    reflectApply(copyBytes, copy, [bytes]);
  } catch { return reject('MALFORMED'); }
  let parsed: unknown;
  try { parsed = parseStrictJsonBytes(copy, MAX_TERMS_REVIEW_BYTES); }
  catch (error) { return reject(isValidationErrorCode(error) === 'LIMIT_EXCEEDED' ? 'TOO_LARGE' : 'MALFORMED'); }
  finally { reflectApply(typedArrayFill, copy, [0]); }
  return await reviewTermsDocument(registry, parsed, sha256);
}

/** Already-parsed document → frozen result. Never throws for any input. */
export async function reviewTermsDocument(registry: RegistryLookup, input: unknown, sha256: Sha256 = defaultSha256): Promise<TermsReviewResult> {
  let container: Record<(typeof CONTAINER_KEYS)[number], unknown> | null;
  try { container = exactFields(input, CONTAINER_KEYS); } catch { return reject('MALFORMED'); }
  if (container === null || typeof container.format !== 'string') return reject('MALFORMED');
  if (container.format !== TERMS_REVIEW_FORMAT) return reject('UNSUPPORTED_FORMAT');

  let terms: EvmTradeTermsV1 | null;
  try { const fields = exactFields(container.terms, TERMS_KEYS); terms = fields && canonicalTerms(fields); } catch { return reject('INVALID_TERMS'); }
  if (terms === null) return reject('INVALID_TERMS');

  let agreement: PrivateAgreementV1;
  try {
    const copied = copyAgreement(container.privateAgreement);
    if (copied === null) return reject('INVALID_AGREEMENT');
    agreement = copied as unknown as PrivateAgreementV1;
  } catch { return reject('INVALID_AGREEMENT'); }
  let agreementBytes: Uint8Array<ArrayBuffer> | undefined;
  let capabilityBytes: Uint8Array<ArrayBuffer> | undefined;
  let privateAgreementSha256: string | null;
  let capabilitiesSha256: string | null;
  try {
    try { agreementBytes = encodePrivateAgreement(agreement); capabilityBytes = encodeCapabilities(agreement.capabilities); }
    catch (error) {
      // The encoders only ever see the plain-data copy, so anything thrown is a TermsError from this repository.
      const code = isTermsErrorCode(error);
      return reject(code === 'UNSUPPORTED_VERSION' ? 'UNSUPPORTED_FORMAT' : code === 'LIMIT_EXCEEDED' ? 'TOO_LARGE' : 'INVALID_AGREEMENT');
    }
    if (agreement.orderId !== terms.orderId || agreement.revision !== terms.revision) return reject('AGREEMENT_MISMATCH');

    privateAgreementSha256 = await digestHex(sha256, agreementBytes);
    try { reflectApply(typedArrayFill, agreementBytes, [0]); } catch { /* ignore */ }
    agreementBytes = undefined;
    if (privateAgreementSha256 === null) return reject('UNAVAILABLE');
    if (privateAgreementSha256 !== terms.privateAgreementHash) return reject('AGREEMENT_HASH_MISMATCH');
    capabilitiesSha256 = await digestHex(sha256, capabilityBytes);
    if (capabilitiesSha256 === null) return reject('UNAVAILABLE');
    if (capabilitiesSha256 !== terms.capabilitiesHash) return reject('CAPABILITIES_HASH_MISMATCH');
  } finally {
    if (agreementBytes) { try { reflectApply(typedArrayFill, agreementBytes, [0]); } catch { /* ignore */ } }
    if (capabilityBytes) { try { reflectApply(typedArrayFill, capabilityBytes, [0]); } catch { /* ignore */ } }
  }

  // Registry entries are read once into primitives; a lookup that throws or answers for another ID fails at its own step.
  let network: NetworkV1 | null, chainId: string, environment: NetworkV1['environment'];
  try {
    network = registry.network(terms.networkId);
    if (network === null || typeof network !== 'object' || network.id !== terms.networkId) return reject('UNKNOWN_NETWORK');
  } catch { return reject('UNKNOWN_NETWORK'); }
  try {
    if (network.chain !== 'evm') return reject('NOT_EVM_NETWORK');
    chainId = network.chainIdentity; environment = network.environment;
  } catch { return reject('NOT_EVM_NETWORK'); }
  let deployment: DeploymentV1 | null, deploymentAddress: string, protocolVersion: number;
  try {
    deployment = registry.deployment(terms.networkId, terms.deploymentId);
    if (deployment === null || typeof deployment !== 'object' || deployment.id !== terms.deploymentId) return reject('UNKNOWN_DEPLOYMENT');
    deploymentAddress = deployment.address; protocolVersion = deployment.protocolVersion;
  } catch { return reject('UNKNOWN_DEPLOYMENT'); }
  let asset: ReviewedEvmTerms['asset'];
  try {
    const kind = terms.assetKind, address = terms.asset;
    const assets = network.assets;
    if (!arrayIsArray(assets)) return reject('UNSUPPORTED_ASSET');
    let entry: NetworkV1['assets'][number] | undefined;
    for (let i = 0; i < assets.length; i++) {
      const candidate = assets[i]!;
      if (kind === 'native' ? candidate.kind === 'native' : candidate.kind === 'erc20' && candidate.address === address) {
        entry = candidate;
        break;
      }
    }
    if (entry === undefined) return reject('UNSUPPORTED_ASSET');
    const id = entry.id, decimals = entry.decimals;
    const supportedIds = deployment.supportedAssetIds;
    if (!arrayIsArray(supportedIds)) return reject('UNSUPPORTED_ASSET');
    let supported = false;
    for (let i = 0; i < supportedIds.length; i++) {
      if (supportedIds[i] === id) { supported = true; break; }
    }
    if (!supported) return reject('UNSUPPORTED_ASSET');
    asset = objectFreeze({ id, kind, address: kind === 'native' ? null : address, decimals });
  } catch { return reject('UNSUPPORTED_ASSET'); }

  if (!fundable(terms.acceptBeforeSeconds, terms.escrowExpirySeconds)) return reject('UNFUNDABLE_WINDOW');

  const capabilitiesList: CapabilityV1[] = [];
  const unsupportedList: string[] = [];
  for (let i = 0; i < agreement.capabilities.length; i++) {
    const cap = agreement.capabilities[i]!;
    defineOwnData(capabilitiesList, i, objectFreeze({ id: cap.id, version: cap.version, policyHash: cap.policyHash }));
    defineOwnData(unsupportedList, i, cap.id);
  }
  const capabilities = objectFreeze(capabilitiesList);
  const value: ReviewedEvmTerms = objectFreeze({
    network: objectFreeze({ id: terms.networkId, chainId, environment }),
    deployment: objectFreeze({ id: terms.deploymentId, address: deploymentAddress, protocolVersion }),
    asset,
    orderId: terms.orderId, revision: terms.revision, sellerNonce: terms.sellerNonce,
    seller: terms.seller, buyer: terms.buyer, amountBaseUnits: terms.amountBaseUnits,
    acceptBeforeSeconds: terms.acceptBeforeSeconds, escrowExpirySeconds: terms.escrowExpirySeconds,
    agreement: objectFreeze({ fiatCurrency: agreement.fiatCurrency, fiatMinorUnits: agreement.fiatMinorUnits, fiatScale: agreement.fiatScale,
      paymentInstructions: agreement.paymentInstructions, capabilities }),
    privateAgreementSha256, capabilitiesSha256,
    unsupportedCapabilities: objectFreeze(unsupportedList),
  });
  return objectFreeze({ ok: true, value });
}
