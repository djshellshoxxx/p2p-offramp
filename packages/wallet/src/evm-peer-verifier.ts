/**
 * D1 Option B composed statement verifier. For one signer it checks, in order:
 * 1. the trusted context (role, both messaging keys, clock) against the strict binding and the locally reviewed terms;
 * 2. the EIP-712 domain, derived only from the locally loaded registry entry (never from a message or caller domain);
 * 3. the account class, from native `eth_getCode` at one recorded block:
 *    - empty code: EOA. Both signatures are strict 65-byte low-s v=27/28 recoveries to the account. Anything else
 *      (for example an ERC-6492 wrapper of an undeployed contract wallet) is refused UNSUPPORTED (counterfactual).
 *    - an EIP-7702 delegation designator (0xef0100 || 20-byte address): refused UNSUPPORTED (delegated). An account
 *      that has both a key and delegated code needs its own policy decision before it can be supported.
 *    - other code starting 0xef (reserved by EIP-3541): refused UNSUPPORTED.
 *    - other code: contract wallet. ERC-1271 `isValidSignature` must return the magic value for BOTH digests, via
 *      eth_call at the same recorded block. No EOA fallback, no low-s rule (deduplication never uses signature bytes).
 * 4. that the block is still canonical, the account code unchanged, the chain and genesis unchanged, the escrow
 *    deployment code equal to the registry's runtime hash, and the block timestamp before the deadline.
 * The recorded block is the provider's 'latest', which must be within maxAnchorAgeSeconds of the local clock (and not
 * ahead of it); every code read and eth_call is pinned to it by EIP-1898 `{blockHash, requireCanonical: true}`, and a
 * provider that does not support that fails closed.
 *
 * Results are point-in-time and unfinalized. Every economic recheck calls verify again at a fresh block; a contract
 * wallet's policy is mutable and a proxy's code hash cannot freeze it. Read-only: no signing, sending or wallet prompt.
 * Requests go through an injected EIP-1193 read port; tests use fakes or a loopback Anvil node.
 */
import type { NetworkV1, DeploymentV1 } from '../../schemas/index.ts';
import { evmTermsHash, keccak256, snapshotEvmTerms, verifyEoaSignature, type EvmTermsInput } from './evm-terms.ts';
import { peerAcceptanceHash, resolvePeerDomain, snapshotPeerAcceptance, type PeerAcceptanceV1, type PeerRegistryView } from './evm-peer-acceptance.ts';
import type { Eip1193Request } from './evm-submit.ts';

const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const NativeArray = Array;
const NativeBigInt = BigInt;
const NativeNumber = Number;
const NativePromise = Promise;
const NativeTypeError = TypeError;
const NativeSet = Set;
const NativeWeakSet = WeakSet;
const NativeWeakMap = WeakMap;
const NativeUint8Array = Uint8Array;
const NativeAbortController = typeof AbortController === 'function' ? AbortController : undefined;
const arrayBufferIsView = ArrayBuffer.isView;
const arrayBufferByteLengthGet = objectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const arrayBufferDetachedGet = objectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get;
const numberIsSafeInteger = NativeNumber.isSafeInteger;
const numberIsFinite = NativeNumber.isFinite;
const bigIntToString = NativeBigInt.prototype.toString;
const numberToString = NativeNumber.prototype.toString;
const stringCharCodeAt = String.prototype.charCodeAt;
const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype) as Record<string | symbol, unknown>;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get! as (this: unknown) => string | undefined;
const typedArrayBufferGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'buffer')!.get! as (this: Uint8Array) => ArrayBufferLike;
const typedArrayByteOffsetGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteOffset')!.get! as (this: Uint8Array) => number;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get! as (this: Uint8Array) => number;
const typedArrayAt = typedArrayProto.at as (this: Uint8Array, index: number) => number | undefined;
const typedArraySet = typedArrayProto.set as (this: Uint8Array, array: ArrayLike<number>, offset?: number) => void;
const typedArrayFill = typedArrayProto.fill as (this: Uint8Array, value: number, start?: number, end?: number) => Uint8Array;
const weakSetAdd = NativeWeakSet.prototype.add;
const weakSetHas = NativeWeakSet.prototype.has;
const weakMapGet = NativeWeakMap.prototype.get;
const weakMapSet = NativeWeakMap.prototype.set;
const setAdd = NativeSet.prototype.add;
const setDelete = NativeSet.prototype.delete;
const setSizeGet = objectGetOwnPropertyDescriptor(NativeSet.prototype, 'size')!.get!;
const setValues = NativeSet.prototype.values;
const setIteratorNext = (objectGetPrototypeOf(new NativeSet().values()) as { next: (this: Iterator<unknown>) => IteratorResult<unknown> }).next;
const nativePerformance = globalThis.performance;
const performanceNow = nativePerformance?.now;

let abortSignalAbortedGet: ((this: AbortSignal) => boolean) | undefined;
let eventTargetAddEventListener: EventTarget['addEventListener'] | undefined;
let eventTargetRemoveEventListener: EventTarget['removeEventListener'] | undefined;
if (typeof AbortSignal === 'function') {
  let proto: unknown = AbortSignal.prototype;
  while (typeof proto === 'object' && proto !== null) {
    if (!abortSignalAbortedGet) {
      const d = objectGetOwnPropertyDescriptor(proto, 'aborted');
      if (d && typeof d.get === 'function') abortSignalAbortedGet = d.get as (this: AbortSignal) => boolean;
    }
    if (!eventTargetAddEventListener) {
      const d = objectGetOwnPropertyDescriptor(proto, 'addEventListener');
      if (d && typeof d.value === 'function') eventTargetAddEventListener = d.value as EventTarget['addEventListener'];
    }
    if (!eventTargetRemoveEventListener) {
      const d = objectGetOwnPropertyDescriptor(proto, 'removeEventListener');
      if (d && typeof d.value === 'function') eventTargetRemoveEventListener = d.value as EventTarget['removeEventListener'];
    }
    proto = objectGetPrototypeOf(proto);
  }
}
const abortControllerAbort = NativeAbortController?.prototype?.abort;
const abortControllerSignalGet = NativeAbortController
  ? objectGetOwnPropertyDescriptor(NativeAbortController.prototype, 'signal')?.get as ((this: AbortController) => AbortSignal) | undefined
  : undefined;

export const PEER_VERIFIER_LIMITS = objectFreeze({
  /** Decoded bytes per contract-wallet signature (the exchange carrier budget). EOA signatures are exactly 65. */
  contractSignatureBytes: 2048,
  /** EIP-170 runtime size bound for any code read. */
  runtimeBytes: 24_576,
  /** Gas for each isValidSignature eth_call. */
  gas: 100_000,
  /** Concurrent verifications per verifier. The exchange also runs at most one per session and dedupes rumors. */
  pending: 16,
  timeoutMs: 10_000,
  /** The recorded 'latest' block must be at most this old against the trusted local clock... */
  maxAnchorAgeSeconds: 900,
  /** ...and at most this far ahead of it. */
  maxAnchorFutureSeconds: 300,
});
export const EIP7702_DESIGNATOR_PREFIX = '0xef0100';
const ERC1271_MAGIC = '0x1626ba7e00000000000000000000000000000000000000000000000000000000';
const ERC6492_SUFFIX = '6492649264926492649264926492649264926492649264926492649264926492';
const ERC1271_GAS_HEX = '0x' + reflectApply(numberToString, PEER_VERIFIER_LIMITS.gas, [16]);
const ERC1271_OFFSET_HEX = '0000000000000000000000000000000000000000000000000000000000000040';
const HEX = '0123456789abcdef';
const U64 = (1n << 64n) - 1n;

const VERIFY_INPUT_KEYS: readonly string[] = objectFreeze([
  'terms', 'role', 'signerMessagingKey', 'counterpartyMessagingKey',
  'nowSeconds', 'envelopeExpiresAtSeconds', 'binding', 'termsSignature', 'bindingSignature',
]);
const OPTION_KEYS: Record<string, true> = objectCreate(null) as Record<string, true>;
OPTION_KEYS.registry = true;
OPTION_KEYS.request = true;
OPTION_KEYS.timeoutMs = true;
OPTION_KEYS.monotonicNow = true;
OPTION_KEYS.maxAnchorAgeSeconds = true;

export type PeerVerifyCode = 'INVALID_INPUT' | 'UNAUTHORIZED' | 'EXPIRED' | 'WRONG_CHAIN' | 'UNSUPPORTED' | 'UNAVAILABLE' | 'TIMEOUT'
  | 'CANCELLED' | 'INTEGRITY_FAILURE' | 'LIMIT_EXCEEDED' | 'CONFLICT';
export type PeerUnsupportedReason = 'eip7702-delegated' | 'counterfactual-or-undeployed' | 'reserved-code-prefix'
  /** UNAVAILABLE: the provider's 'latest' block is too old or ahead of the local clock. */
  | 'stale-block' | 'future-block';
export interface PeerVerifyInput {
  /** Locally reviewed terms (EvmTermsInput shape). */
  readonly terms: EvmTermsInput;
  /** From the authenticated session, never from the message. */
  readonly role: 'seller' | 'buyer'; readonly signerMessagingKey: string; readonly counterpartyMessagingKey: string;
  /** Trusted local clock, canonical decimal seconds. */
  readonly nowSeconds: string;
  /** Authenticated envelope deadline on arrival, or null for a recheck of a stored statement. */
  readonly envelopeExpiresAtSeconds: string | null;
  readonly binding: PeerAcceptanceV1; readonly termsSignature: Uint8Array; readonly bindingSignature: Uint8Array;
}
export interface PeerAcceptanceEvidence {
  readonly scheme: 'eoa' | 'erc1271';
  readonly binding: Readonly<PeerAcceptanceV1>;
  readonly termsHash: string; readonly bindingHash: string;
  readonly networkId: string; readonly deploymentId: string; readonly chainId: string; readonly verifyingContract: string;
  readonly effectiveNotAfterSeconds: string;
  readonly anchor: Readonly<{ height: string; hash: string; timestamp: string }>;
  /** keccak256 of the contract wallet's runtime code at the anchor; null for an EOA. */
  readonly walletCodeKeccak256: string | null;
  readonly finality: 'unfinalized';
  readonly economicPreparationAllowed: false;
}
export type PeerVerifyResult = { readonly ok: true; readonly value: Readonly<PeerAcceptanceEvidence> } |
  { readonly ok: false; readonly code: PeerVerifyCode; readonly reason?: PeerUnsupportedReason };
export interface PeerVerifierOptions {
  readonly registry: PeerRegistryView;
  readonly request: Eip1193Request;
  readonly timeoutMs?: number;
  readonly monotonicNow?: () => number;
  /** Bound on the recorded block's age against the local clock (default PEER_VERIFIER_LIMITS.maxAnchorAgeSeconds). */
  readonly maxAnchorAgeSeconds?: number;
}
export interface PeerAcceptanceVerifier {
  verify(input: PeerVerifyInput, signal?: AbortSignal): Promise<PeerVerifyResult>;
  dispose(): void;
}

/** Evidence objects minted by a verifier in this module. Replay admission accepts only these (identity, not shape). */
const minted = new NativeWeakSet<object>();
export function isPeerAcceptanceEvidence(value: unknown): value is PeerAcceptanceEvidence {
  return typeof value === 'object' && value !== null && reflectApply(weakSetHas, minted, [value]) === true;
}

function dataDescriptor(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && numberIsSafeInteger(value) && value >= 0 && !objectIs(value, -0);
}

function keyInList(key: string, keys: readonly string[]): boolean {
  for (let i = 0; i < keys.length; i++) if (keys[i] === key) return true;
  return false;
}

function exactData(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || arrayIsArray(input)) return stop('INVALID_INPUT');
  const proto: unknown = objectGetPrototypeOf(input);
  if (proto !== objectPrototype && proto !== null) return stop('INVALID_INPUT');
  const own = reflectOwnKeys(input);
  if (own.length !== keys.length) return stop('INVALID_INPUT');
  for (let i = 0; i < own.length; i++) {
    const k = own[i];
    if (typeof k !== 'string' || !keyInList(k, keys)) return stop('INVALID_INPUT');
  }
  const out = objectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    const desc = objectGetOwnPropertyDescriptor(input, k);
    if (!desc || !objectHasOwn(desc, 'value') || desc.enumerable !== true) return stop('INVALID_INPUT');
    out[k] = desc.value;
  }
  return out;
}

function hexNibble(c: number): number {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 97 && c <= 102) return c - 87;
  return -1;
}

function hasPrefix(value: string, prefix: string): boolean {
  if (value.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (reflectApply(stringCharCodeAt, value, [i]) !== reflectApply(stringCharCodeAt, prefix, [i])) return false;
  }
  return true;
}

function hasSuffix(value: string, suffix: string): boolean {
  if (value.length < suffix.length) return false;
  const offset = value.length - suffix.length;
  for (let i = 0; i < suffix.length; i++) {
    if (reflectApply(stringCharCodeAt, value, [offset + i]) !== reflectApply(stringCharCodeAt, suffix, [i])) return false;
  }
  return true;
}

function bytesToHex(bytes: Uint8Array): string {
  const len = reflectApply(typedArrayByteLengthGet, bytes, []);
  let out = '';
  for (let i = 0; i < len; i++) {
    const b = bytes[i]!;
    out += HEX[b >>> 4]! + HEX[b & 15]!;
  }
  return out;
}

function decodeHexPrefixedBytes(value: string): Uint8Array<ArrayBuffer> {
  const byteLen = (value.length - 2) >>> 1;
  const out = new NativeUint8Array(byteLen);
  for (let i = 0; i < byteLen; i++) {
    const hi = hexNibble(reflectApply(stringCharCodeAt, value, [2 + i * 2]));
    const lo = hexNibble(reflectApply(stringCharCodeAt, value, [3 + i * 2]));
    out[i] = (hi << 4) | lo;
  }
  return out;
}

const refusalInfo = new NativeWeakMap<object, { readonly code: PeerVerifyCode; readonly reason: PeerUnsupportedReason | undefined }>();
class Refusal extends Error {
  declare readonly code: PeerVerifyCode;
  declare readonly reason: PeerUnsupportedReason | undefined;
  constructor(code: PeerVerifyCode, reason?: PeerUnsupportedReason) {
    super('Peer acceptance unavailable.');
    objectDefineProperty(this, 'name', dataDescriptor('Refusal', true, false, true));
    objectDefineProperty(this, 'code', dataDescriptor(code, false, true, false));
    objectDefineProperty(this, 'reason', dataDescriptor(reason, false, true, false));
    reflectApply(weakMapSet, refusalInfo, [this, { code, reason }]);
  }
}
const stop = (code: PeerVerifyCode, reason?: PeerUnsupportedReason): never => { throw new Refusal(code, reason); };
function lookupRefusal(error: unknown): { readonly code: PeerVerifyCode; readonly reason: PeerUnsupportedReason | undefined } | undefined {
  return typeof error === 'object' && error !== null ? reflectApply(weakMapGet, refusalInfo, [error]) : undefined;
}

function seconds(value: unknown, allowZero: boolean): bigint {
  if (typeof value !== 'string' || value.length === 0 || value.length > 20) return stop('INVALID_INPUT');
  const first = reflectApply(stringCharCodeAt, value, [0]);
  if (value.length === 1) {
    if (first === 48) {
      if (!allowZero) return stop('INVALID_INPUT');
    } else if (first < 49 || first > 57) {
      return stop('INVALID_INPUT');
    }
  } else {
    if (first < 49 || first > 57) return stop('INVALID_INPUT');
    for (let i = 1; i < value.length; i++) {
      const c = reflectApply(stringCharCodeAt, value, [i]);
      if (c < 48 || c > 57) return stop('INVALID_INPUT');
    }
  }
  const num = NativeBigInt(value);
  if (num > U64 || (!allowZero && num === 0n)) return stop('INVALID_INPUT');
  return num;
}

function signatureCopy(value: unknown): Uint8Array<ArrayBuffer> {
  if (!arrayBufferIsView(value)) return stop('INVALID_INPUT');
  let buffer: ArrayBufferLike;
  let byteOffset: number;
  let size: number;
  try {
    if (reflectApply(typedArrayTagGet, value, []) !== 'Uint8Array') return stop('INVALID_INPUT');
    const typed = value as Uint8Array;
    buffer = reflectApply(typedArrayBufferGet, typed, []);
    // Reject SharedArrayBuffer.
    reflectApply(arrayBufferByteLengthGet, buffer, []);
    if (arrayBufferDetachedGet && reflectApply(arrayBufferDetachedGet, buffer, []) === true) return stop('INVALID_INPUT');
    // Reject detached (even 0-byte) and OOB shrunk resizable ArrayBuffers.
    reflectApply(typedArrayAt, typed, [0]);
    byteOffset = reflectApply(typedArrayByteOffsetGet, typed, []);
    size = reflectApply(typedArrayByteLengthGet, typed, []);
  } catch {
    return stop('INVALID_INPUT');
  }
  if (size < 1 || size > PEER_VERIFIER_LIMITS.contractSignatureBytes) return stop('LIMIT_EXCEEDED');
  const srcView = new NativeUint8Array(buffer as ArrayBuffer, byteOffset, size);
  const copy = new NativeUint8Array(size);
  reflectApply(typedArraySet, copy, [srcView, 0]);
  return copy;
}

function own(value: unknown, key: string): unknown {
  try {
    if (typeof value !== 'object' || value === null || arrayIsArray(value)) return stop('INTEGRITY_FAILURE');
    const descriptor = objectGetOwnPropertyDescriptor(value, key);
    if (!descriptor || !objectHasOwn(descriptor, 'value') || descriptor.enumerable !== true) return stop('INTEGRITY_FAILURE');
    return descriptor.value;
  } catch { return stop('INTEGRITY_FAILURE'); }
}

function quantity(value: unknown): bigint {
  if (typeof value !== 'string' || value.length < 3 || value.length > 66) return stop('INTEGRITY_FAILURE');
  if (reflectApply(stringCharCodeAt, value, [0]) !== 48 || reflectApply(stringCharCodeAt, value, [1]) !== 120) return stop('INTEGRITY_FAILURE');
  const first = reflectApply(stringCharCodeAt, value, [2]);
  if (value.length === 3) {
    if (hexNibble(first) < 0) return stop('INTEGRITY_FAILURE');
  } else {
    if (first === 48 || hexNibble(first) < 0) return stop('INTEGRITY_FAILURE');
    for (let i = 3; i < value.length; i++) {
      if (hexNibble(reflectApply(stringCharCodeAt, value, [i])) < 0) return stop('INTEGRITY_FAILURE');
    }
  }
  return NativeBigInt(value);
}

function blockHash(value: unknown): string {
  if (typeof value !== 'string' || value.length !== 66) return stop('INTEGRITY_FAILURE');
  if (reflectApply(stringCharCodeAt, value, [0]) !== 48 || reflectApply(stringCharCodeAt, value, [1]) !== 120) return stop('INTEGRITY_FAILURE');
  for (let i = 2; i < 66; i++) {
    if (hexNibble(reflectApply(stringCharCodeAt, value, [i])) < 0) return stop('INTEGRITY_FAILURE');
  }
  return value;
}

function header(raw: unknown): Readonly<{ height: string; hash: string; timestamp: string }> {
  return objectFreeze({
    height: reflectApply(bigIntToString, quantity(own(raw, 'number')), [10]),
    hash: blockHash(own(raw, 'hash')),
    timestamp: reflectApply(bigIntToString, quantity(own(raw, 'timestamp')), [10]),
  });
}

function code(value: unknown): string {
  if (typeof value !== 'string' || value.length < 2 || (value.length & 1) !== 0 || value.length > 2 + 2 * PEER_VERIFIER_LIMITS.runtimeBytes) {
    return stop('INTEGRITY_FAILURE');
  }
  if (reflectApply(stringCharCodeAt, value, [0]) !== 48 || reflectApply(stringCharCodeAt, value, [1]) !== 120) return stop('INTEGRITY_FAILURE');
  for (let i = 2; i < value.length; i++) {
    if (hexNibble(reflectApply(stringCharCodeAt, value, [i])) < 0) return stop('INTEGRITY_FAILURE');
  }
  return value;
}

function codeHash(value: string): string {
  return bytesToHex(keccak256(decodeHexPrefixedBytes(value)));
}

function padHexLeft64(hexStr: string): string {
  let zeros = '';
  for (let i = hexStr.length; i < 64; i++) zeros += '0';
  return zeros + hexStr;
}

/** ABI calldata for isValidSignature(bytes32,bytes). */
function isValidSignatureCall(digest: string, signature: Uint8Array): string {
  const sigLen = reflectApply(typedArrayByteLengthGet, signature, []);
  const lenHex = padHexLeft64(reflectApply(numberToString, sigLen, [16]));
  const bodyHex = bytesToHex(signature);
  const rem = bodyHex.length % 64;
  let trail = '';
  if (rem !== 0) {
    for (let i = rem; i < 64; i++) trail += '0';
  }
  return '0x1626ba7e' + digest + ERC1271_OFFSET_HEX + lenHex + bodyHex + trail;
}

function readOptionField(options: object, key: string): { readonly present: boolean; readonly value: unknown } {
  const desc = objectGetOwnPropertyDescriptor(options, key);
  if (desc === undefined) return { present: false, value: undefined };
  if (!objectHasOwn(desc, 'value') || desc.enumerable !== true) throw new NativeTypeError('Invalid peer verifier configuration.');
  return { present: true, value: desc.value };
}

export function createPeerAcceptanceVerifier(options: PeerVerifierOptions): PeerAcceptanceVerifier {
  if (typeof options !== 'object' || options === null || arrayIsArray(options)) {
    throw new NativeTypeError('Invalid peer verifier configuration.');
  }
  const optProto: unknown = objectGetPrototypeOf(options);
  if (optProto !== objectPrototype && optProto !== null) {
    throw new NativeTypeError('Invalid peer verifier configuration.');
  }
  const ownOptKeys = reflectOwnKeys(options);
  for (let i = 0; i < ownOptKeys.length; i++) {
    const k = ownOptKeys[i];
    if (typeof k !== 'string' || !objectHasOwn(OPTION_KEYS, k)) {
      throw new NativeTypeError('Invalid peer verifier configuration.');
    }
  }
  const registryField = readOptionField(options, 'registry');
  const requestField = readOptionField(options, 'request');
  const clockField = readOptionField(options, 'monotonicNow');
  const timeoutField = readOptionField(options, 'timeoutMs');
  const maxAgeField = readOptionField(options, 'maxAnchorAgeSeconds');

  const registry = registryField.value as PeerRegistryView;
  const request = requestField.value as Eip1193Request;
  const clock = (!clockField.present || clockField.value === undefined)
    ? (() => (nativePerformance && typeof performanceNow === 'function' ? reflectApply(performanceNow, nativePerformance, []) : NativeNumber.NaN))
    : clockField.value as () => number;
  const rawTimeout: unknown = (!timeoutField.present || timeoutField.value === undefined)
    ? PEER_VERIFIER_LIMITS.timeoutMs
    : timeoutField.value;
  const rawMaxAge: unknown = (!maxAgeField.present || maxAgeField.value === undefined)
    ? PEER_VERIFIER_LIMITS.maxAnchorAgeSeconds
    : maxAgeField.value;

  if (
    typeof request !== 'function' ||
    typeof registry !== 'object' || registry === null ||
    typeof registry.network !== 'function' || typeof registry.deployment !== 'function' ||
    typeof clock !== 'function' ||
    !isNonNegativeSafeInteger(rawTimeout) || rawTimeout < 1 || rawTimeout > 30_000 ||
    !isNonNegativeSafeInteger(rawMaxAge) || rawMaxAge < 1 || rawMaxAge > 86_400
  ) throw new NativeTypeError('Invalid peer verifier configuration.');
  const timeout: number = rawTimeout;
  const maxAge: number = rawMaxAge;

  const jobs = new NativeSet<AbortController>();
  let disposed = false;

  async function verify(input: PeerVerifyInput, signal?: AbortSignal): Promise<PeerVerifyResult> {
    const refused = (refusal: PeerVerifyCode, reason?: PeerUnsupportedReason): PeerVerifyResult =>
      objectFreeze(reason === undefined ? { ok: false as const, code: refusal } : { ok: false as const, code: refusal, reason });
    let aborted = false;
    if (signal !== undefined) {
      if (!abortSignalAbortedGet || !eventTargetAddEventListener || !eventTargetRemoveEventListener || typeof signal !== 'object' || signal === null) {
        return refused('INVALID_INPUT');
      }
      try {
        aborted = reflectApply(abortSignalAbortedGet, signal, []) === true;
      } catch {
        return refused('INVALID_INPUT');
      }
    }
    if (disposed || aborted) return refused('CANCELLED');
    if (reflectApply(setSizeGet, jobs, []) >= PEER_VERIFIER_LIMITS.pending) return refused('LIMIT_EXCEEDED');
    if (!NativeAbortController || !abortControllerAbort || !abortControllerSignalGet || !abortSignalAbortedGet || !eventTargetAddEventListener || !eventTargetRemoveEventListener) {
      return refused('UNAVAILABLE');
    }

    // Snapshot every caller value before the first await; later caller mutation cannot change what is verified.
    const owned = new NativeArray<Uint8Array<ArrayBuffer>>();
    let ownedCount = 0;
    const pushOwned = (bytes: Uint8Array<ArrayBuffer>): void => {
      objectDefineProperty(owned, ownedCount++, dataDescriptor(bytes, true, true, true));
    };
    const wipeOwned = (): void => {
      for (let i = 0; i < ownedCount; i++) {
        try { reflectApply(typedArrayFill, owned[i]!, [0]); } catch { /* detached buffer */ }
      }
    };

    let terms: Readonly<EvmTermsInput>, binding: Readonly<PeerAcceptanceV1>, role: 'seller' | 'buyer';
    let now: bigint, deadline: bigint, termsSignature: Uint8Array<ArrayBuffer>, bindingSignature: Uint8Array<ArrayBuffer>;
    let network: NetworkV1, deployment: DeploymentV1, domain: { chainId: string; verifyingContract: string }, termsHash: string, bindingHash: string;
    try {
      const raw = exactData(input, VERIFY_INPUT_KEYS);
      terms = snapshotEvmTerms(raw.terms as EvmTermsInput);
      binding = snapshotPeerAcceptance(raw.binding);
      if (raw.role !== 'seller' && raw.role !== 'buyer') return refused('INVALID_INPUT');
      role = raw.role;
      now = seconds(raw.nowSeconds, true);
      const envelope = raw.envelopeExpiresAtSeconds === null ? null : seconds(raw.envelopeExpiresAtSeconds, false);
      termsSignature = signatureCopy(raw.termsSignature); pushOwned(termsSignature);
      bindingSignature = signatureCopy(raw.bindingSignature); pushOwned(bindingSignature);
      const trusted = resolvePeerDomain(registry, terms);
      if (trusted === null) { wipeOwned(); return refused('WRONG_CHAIN'); }
      domain = { chainId: trusted.chainId, verifyingContract: trusted.verifyingContract };
      network = registry.network(terms.networkId)!;
      deployment = registry.deployment(terms.networkId, terms.deploymentId)!;
      termsHash = evmTermsHash(domain, terms);
      bindingHash = peerAcceptanceHash(domain, binding);
      const expectedAccount = role === 'seller' ? terms.seller : terms.buyer;
      if (
        binding.termsHash !== termsHash ||
        binding.role !== role ||
        binding.account !== expectedAccount ||
        binding.ownMessagingKey !== raw.signerMessagingKey ||
        binding.counterpartyMessagingKey !== raw.counterpartyMessagingKey
      ) {
        wipeOwned();
        return refused('UNAUTHORIZED');
      }
      deadline = NativeBigInt(binding.notAfterSeconds);
      const acceptBefore = seconds(terms.acceptBeforeSeconds, true);
      if (acceptBefore < deadline) deadline = acceptBefore;
      if (envelope !== null && envelope < deadline) deadline = envelope;
      if (now >= deadline) { wipeOwned(); return refused('EXPIRED'); }
    } catch (error) {
      wipeOwned();
      const info = lookupRefusal(error);
      return refused(info ? info.code : 'INVALID_INPUT', info ? info.reason : undefined);
    }
    if (disposed || reflectApply(setSizeGet, jobs, []) >= PEER_VERIFIER_LIMITS.pending) {
      wipeOwned();
      return refused(disposed ? 'CANCELLED' : 'LIMIT_EXCEEDED');
    }

    const controller = new NativeAbortController();
    const ctrlSignal = reflectApply(abortControllerSignalGet, controller, []);
    reflectApply(setAdd, jobs, [controller]);
    let reason: PeerVerifyCode = 'CANCELLED';
    let released = false;
    let attachedSignal = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abortCtrl = (): void => {
      try { reflectApply(abortControllerAbort, controller, []); } catch { /* ignore */ }
    };
    const release = (): void => {
      wipeOwned();
      if (released) return;
      released = true;
      reflectApply(setDelete, jobs, [controller]);
      if (timer !== undefined) {
        const handle = timer;
        timer = undefined;
        try { globalThis.clearTimeout(handle); } catch { /* ignore */ }
      }
      if (attachedSignal && signal !== undefined) {
        attachedSignal = false;
        try { reflectApply(eventTargetRemoveEventListener, signal, ['abort', abortCtrl]); } catch { /* ignore */ }
      }
    };
    const onceOpts = objectCreate(null) as AddEventListenerOptions;
    onceOpts.once = true;
    try {
      if (signal !== undefined) {
        reflectApply(eventTargetAddEventListener, signal, ['abort', abortCtrl, onceOpts]);
        attachedSignal = true;
        if (reflectApply(abortSignalAbortedGet, signal, []) === true) abortCtrl();
      }
    } catch {
      release();
      return refused('INVALID_INPUT');
    }
    if (disposed || reflectApply(abortSignalAbortedGet, ctrlSignal, []) === true) {
      release();
      return refused(reason);
    }
    // Keep globalThis.setTimeout / clearTimeout dynamic so test timer mocks work.
    try {
      timer = globalThis.setTimeout(() => { reason = 'TIMEOUT'; abortCtrl(); }, timeout);
    } catch {
      release();
      return refused('UNAVAILABLE');
    }
    if (disposed || reflectApply(abortSignalAbortedGet, ctrlSignal, []) === true) {
      release();
      return refused(reason);
    }
    let started = 0;
    const guard = (): void => {
      if (disposed || reflectApply(abortSignalAbortedGet, ctrlSignal, []) === true) return stop(reason);
      const elapsed = clock();
      if (typeof elapsed !== 'number' || !numberIsFinite(elapsed) || elapsed < started) return stop('UNAVAILABLE');
      if (elapsed - started >= timeout) return stop('TIMEOUT');
    };
    const call = async (method: string, params: readonly unknown[] = []): Promise<unknown> => {
      guard();
      let result: unknown;
      try { result = await request({ method, params }); } catch { guard(); return stop('UNAVAILABLE'); }
      guard();
      return result;
    };
    const work = async (): Promise<PeerVerifyResult> => {
      try {
        started = clock();
        if (typeof started !== 'number' || !numberIsFinite(started) || started < 0) return refused('UNAVAILABLE');
        if (reflectApply(bigIntToString, quantity(await call('eth_chainId')), [10]) !== domain.chainId) return refused('WRONG_CHAIN');
        const genesis = header(await call('eth_getBlockByNumber', ['0x0', false]));
        if (genesis.height !== '0' || genesis.hash !== network.genesisHash) return refused('WRONG_CHAIN');
        const anchor = header(await call('eth_getBlockByNumber', ['latest', false]));
        const tag = '0x' + reflectApply(bigIntToString, NativeBigInt(anchor.height), [16]);
        // A stale or future 'latest' (stuck provider, wrong chain view, bad clock) is not a current observation.
        if (NativeBigInt(anchor.timestamp) + NativeBigInt(maxAge) < now) return refused('UNAVAILABLE', 'stale-block');
        if (NativeBigInt(anchor.timestamp) > now + NativeBigInt(PEER_VERIFIER_LIMITS.maxAnchorFutureSeconds)) return refused('UNAVAILABLE', 'future-block');
        // Every state read is pinned to the recorded block by hash (EIP-1898) and must be canonical; a provider that
        // does not support this fails closed (UNAVAILABLE).
        const pin = objectFreeze({ blockHash: anchor.hash, requireCanonical: true });
        // The registry's escrow deployment must be the code at verifyingContract: the domain is the escrow it names.
        const runtime = deployment.runtime;
        if (runtime.kind !== 'evm-code' || codeHash(code(await call('eth_getCode', [deployment.address, pin]))) !== runtime.keccak256) return refused('INTEGRITY_FAILURE');
        // Chain time: the contract compares acceptBeforeSeconds against block.timestamp.
        if (NativeBigInt(anchor.timestamp) >= deadline) return refused('EXPIRED');
        const walletCode = code(await call('eth_getCode', [binding.account, pin]));
        let scheme: 'eoa' | 'erc1271';
        if (walletCode === '0x') {
          scheme = 'eoa';
          const termsSigLen = reflectApply(typedArrayByteLengthGet, termsSignature, []);
          const bindingSigLen = reflectApply(typedArrayByteLengthGet, bindingSignature, []);
          if (
            termsSigLen !== 65 ||
            bindingSigLen !== 65 ||
            hasSuffix(bytesToHex(termsSignature), ERC6492_SUFFIX) ||
            hasSuffix(bytesToHex(bindingSignature), ERC6492_SUFFIX)
          ) return refused('UNSUPPORTED', 'counterfactual-or-undeployed');
          let valid: boolean;
          try {
            valid = verifyEoaSignature(termsHash, termsSignature, binding.account) === true &&
              verifyEoaSignature(bindingHash, bindingSignature, binding.account) === true;
          } catch {
            return refused('INVALID_INPUT');
          }
          if (!valid) return refused('UNAUTHORIZED');
        } else if (hasPrefix(walletCode, EIP7702_DESIGNATOR_PREFIX) && walletCode.length === 2 + 46) {
          return refused('UNSUPPORTED', 'eip7702-delegated');
        } else if (hasPrefix(walletCode, '0xef')) {
          return refused('UNSUPPORTED', 'reserved-code-prefix');
        } else {
          scheme = 'erc1271';
          const termsCall = await call('eth_call', [{ to: binding.account, data: isValidSignatureCall(termsHash, termsSignature), gas: ERC1271_GAS_HEX }, pin]);
          if (termsCall !== ERC1271_MAGIC) return refused('UNAUTHORIZED');
          const bindingCall = await call('eth_call', [{ to: binding.account, data: isValidSignatureCall(bindingHash, bindingSignature), gas: ERC1271_GAS_HEX }, pin]);
          if (bindingCall !== ERC1271_MAGIC) return refused('UNAUTHORIZED');
          if (code(await call('eth_getCode', [binding.account, pin])) !== walletCode) return refused('INTEGRITY_FAILURE');
        }
        // The recorded block must still be canonical, on the same chain and genesis, with an unchanged registry view.
        const repeated = header(await call('eth_getBlockByNumber', [tag, false]));
        if (repeated.height !== anchor.height || repeated.hash !== anchor.hash || repeated.timestamp !== anchor.timestamp) return refused('INTEGRITY_FAILURE');
        if (reflectApply(bigIntToString, quantity(await call('eth_chainId')), [10]) !== domain.chainId) return refused('WRONG_CHAIN');
        const finalGenesis = header(await call('eth_getBlockByNumber', ['0x0', false]));
        if (finalGenesis.hash !== genesis.hash) return refused('WRONG_CHAIN');
        if (registry.network(terms.networkId) !== network || registry.deployment(terms.networkId, terms.deploymentId) !== deployment) return refused('CONFLICT');
        guard();
        const evidence: PeerAcceptanceEvidence = objectFreeze({
          scheme, binding, termsHash, bindingHash, networkId: terms.networkId, deploymentId: terms.deploymentId,
          chainId: domain.chainId, verifyingContract: domain.verifyingContract, effectiveNotAfterSeconds: reflectApply(bigIntToString, deadline, [10]),
          anchor, walletCodeKeccak256: scheme === 'erc1271' ? codeHash(walletCode) : null, finality: 'unfinalized' as const,
          economicPreparationAllowed: false as const,
        });
        reflectApply(weakSetAdd, minted, [evidence]);
        return objectFreeze({ ok: true as const, value: evidence });
      } catch (error) {
        const info = lookupRefusal(error);
        return refused(info ? info.code : 'UNAVAILABLE', info ? info.reason : undefined);
      } finally {
        release();
      }
    };

    return await new NativePromise<PeerVerifyResult>(resolve => {
      let settled = false;
      const finish = (result: PeerVerifyResult): void => {
        if (settled) return;
        settled = true;
        try { reflectApply(eventTargetRemoveEventListener, ctrlSignal, ['abort', onCancel]); } catch { /* ignore */ }
        resolve(result);
      };
      const onCancel = (): void => {
        release();
        finish(refused(reason));
      };
      try {
        reflectApply(eventTargetAddEventListener, ctrlSignal, ['abort', onCancel, onceOpts]);
      } catch {
        release();
        finish(refused('UNAVAILABLE'));
        return;
      }
      if (disposed || reflectApply(abortSignalAbortedGet, ctrlSignal, []) === true) {
        release();
        finish(refused(reason));
        return;
      }
      void (async () => {
        try {
          const result = await work();
          finish(result);
        } catch {
          release();
          finish(refused('UNAVAILABLE'));
        }
      })();
    });
  }

  return objectFreeze({
    verify,
    dispose(): void {
      disposed = true;
      const iter = reflectApply(setValues, jobs, []);
      for (;;) {
        const step = reflectApply(setIteratorNext, iter, []);
        if (step.done) break;
        const controller = step.value as AbortController;
        try {
          if (abortControllerAbort) reflectApply(abortControllerAbort, controller, []);
        } catch {
          /* continue cancelling remaining jobs */
        }
        reflectApply(setDelete, jobs, [controller]);
      }
    },
  });
}
