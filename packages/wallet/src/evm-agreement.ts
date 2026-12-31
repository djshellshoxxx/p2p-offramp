/** Private/test-only G16 commitment + EOA acceptance verification; no wallet/provider prompt or transport.
 * Supplied domain consistency is not registry/deployment/finality approval, funding or fiat-payment evidence.
 * Reuses existing encoders, hashes and EOA verifier; this adds no crypto algorithm/provider qualification.
 */
import { encodePrivateAgreement, encodeCapabilities, sha256Hex, createCoreError, createOperationId, normalizeError,
  type PrivateAgreementV1, type CapabilityV1, type CoreResult, type CoreErrorCode } from '../../domain/index.ts';
import { snapshotEvmDomain, snapshotEvmTerms, evmTermsHash, verifyEoaAcceptance } from './evm-terms.ts';

const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const arrayPrototype = Array.prototype;
const NativeArray = Array;
const NativeNumber = Number;
const NativeUint8Array = Uint8Array;
const NativeWeakMap = WeakMap;
const numberIsSafeInteger = NativeNumber.isSafeInteger;
const weakMapGet = NativeWeakMap.prototype.get;
const weakMapSet = NativeWeakMap.prototype.set;
const arrayBufferIsView = ArrayBuffer.isView;
const arrayBufferByteLengthGet = objectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const arrayBufferDetachedGet = objectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get;
const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype) as Record<string | symbol, unknown>;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get! as (this: unknown) => string | undefined;
const typedArrayBufferGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'buffer')!.get! as (this: Uint8Array) => ArrayBufferLike;
const typedArrayByteOffsetGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteOffset')!.get! as (this: Uint8Array) => number;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get! as (this: Uint8Array) => number;
const typedArrayAt = typedArrayProto.at as (this: Uint8Array, index: number) => number | undefined;
const typedArraySet = typedArrayProto.set as (this: Uint8Array, array: ArrayLike<number>, offset?: number) => void;
const typedArrayFill = typedArrayProto.fill as (this: Uint8Array, value: number, start?: number, end?: number) => Uint8Array;
const stringCharCodeAt = String.prototype.charCodeAt;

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

export interface EvmAgreementContext {
  /** Worker-owned captured generation/lease guard, never an imported approval flag. */
  readonly isCurrent: () => boolean;
  readonly signal?: AbortSignal;
  /** Trusted test instrumentation for the existing SHA-256 helper; default is native WebCrypto. */
  readonly sha256?: (bytes: Uint8Array<ArrayBuffer>) => Promise<ArrayBuffer>;
}
export interface VerifiedEvmAgreement {
  readonly testOnly: true; readonly economicPreparationAllowed: false; readonly termsHash: string;
  readonly accounts: Readonly<{ readonly seller: string; readonly buyer: string }>;
}

const BUNDLE_FIELDS: readonly string[] = objectFreeze(['privateAgreement', 'domain', 'terms', 'acceptances']);
const ACCEPTANCE_FIELDS: readonly string[] = objectFreeze(['termsHash', 'role', 'walletAccount', 'signature']);
const PRIVATE_FIELDS: readonly string[] = objectFreeze(['v', 'orderId', 'revision', 'fiatCurrency', 'fiatMinorUnits', 'fiatScale', 'paymentInstructions', 'capabilities', 'agreementSalt']);
const CONTEXT_KEYS: Record<string, true> = objectCreate(null) as Record<string, true>;
CONTEXT_KEYS.isCurrent = true;
CONTEXT_KEYS.signal = true;
CONTEXT_KEYS.sha256 = true;

type Acceptance = { readonly termsHash: string; readonly role: 'seller' | 'buyer'; readonly walletAccount: string; readonly signature: Uint8Array<ArrayBuffer> };

function dataDescriptor(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc;
}

const agreementErrors = new NativeWeakMap<object, CoreErrorCode>();
class AgreementSchemaError extends Error {
  declare readonly code: CoreErrorCode;
  constructor(code: CoreErrorCode = 'INVALID_INPUT') {
    super('Invalid agreement bundle.');
    objectDefineProperty(this, 'name', dataDescriptor('AgreementSchemaError', true, false, true));
    objectDefineProperty(this, 'code', dataDescriptor(code, false, true, false));
    reflectApply(weakMapSet, agreementErrors, [this, code]);
  }
}
function lookupAgreementError(error: unknown): CoreErrorCode | undefined {
  return typeof error === 'object' && error !== null ? reflectApply(weakMapGet, agreementErrors, [error]) : undefined;
}

function keyInList(key: string, keys: readonly string[]): boolean {
  for (let i = 0; i < keys.length; i++) if (keys[i] === key) return true;
  return false;
}

function exactData(input: unknown, keys: readonly string[]): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || arrayIsArray(input)) throw new AgreementSchemaError('INVALID_INPUT');
    const proto: unknown = objectGetPrototypeOf(input);
    if (proto !== objectPrototype && proto !== null) throw new AgreementSchemaError('INVALID_INPUT');
    const own = reflectOwnKeys(input);
    if (own.length !== keys.length) throw new AgreementSchemaError('INVALID_INPUT');
    for (let i = 0; i < own.length; i++) {
      const k = own[i];
      if (typeof k !== 'string' || !keyInList(k, keys)) throw new AgreementSchemaError('INVALID_INPUT');
    }
    const out = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const desc = objectGetOwnPropertyDescriptor(input, k);
      if (!desc || !objectHasOwn(desc, 'value') || desc.enumerable !== true) throw new AgreementSchemaError('INVALID_INPUT');
      out[k] = desc.value;
    }
    return out;
  } catch (error) {
    if (lookupAgreementError(error) !== undefined) throw error;
    throw new AgreementSchemaError('INVALID_INPUT');
  }
}

function isLowerHexChars(value: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

function isLowerHex64(input: unknown): input is string {
  return typeof input === 'string' && input.length === 64 && isLowerHexChars(input, 0, 64);
}

function isEvmAddress(input: unknown): input is string {
  return typeof input === 'string' && input.length === 42 &&
    reflectApply(stringCharCodeAt, input, [0]) === 48 &&
    reflectApply(stringCharCodeAt, input, [1]) === 120 &&
    isLowerHexChars(input, 2, 42);
}

function copyStrictSignature65(input: unknown): Uint8Array<ArrayBuffer> {
  if (!arrayBufferIsView(input)) throw new AgreementSchemaError('INVALID_INPUT');
  try {
    if (reflectApply(typedArrayTagGet, input, []) !== 'Uint8Array') throw new AgreementSchemaError('INVALID_INPUT');
    const typed = input as Uint8Array;
    const buffer = reflectApply(typedArrayBufferGet, typed, []);
    // ArrayBuffer.prototype.byteLength throws on SharedArrayBuffer.
    reflectApply(arrayBufferByteLengthGet, buffer, []);
    if (arrayBufferDetachedGet && reflectApply(arrayBufferDetachedGet, buffer, []) === true) throw new AgreementSchemaError('INVALID_INPUT');
    reflectApply(typedArrayAt, typed, [0]);
    const byteOffset = reflectApply(typedArrayByteOffsetGet, typed, []);
    const byteLength = reflectApply(typedArrayByteLengthGet, typed, []);
    if (byteLength !== 65) throw new AgreementSchemaError('INVALID_INPUT');
    const view = new NativeUint8Array(buffer as ArrayBuffer, byteOffset, 65);
    const copy = new NativeUint8Array(65);
    reflectApply(typedArraySet, copy, [view, 0]);
    return copy;
  } catch {
    throw new AgreementSchemaError('INVALID_INPUT');
  }
}

function snapshotAcceptances(input: unknown, pushOwned: (bytes: Uint8Array<ArrayBuffer>) => void): readonly Acceptance[] {
  try {
    if (typeof input !== 'object' || input === null || !arrayIsArray(input) || objectGetPrototypeOf(input) !== arrayPrototype) {
      throw new AgreementSchemaError('INVALID_INPUT');
    }
    const lenDesc = objectGetOwnPropertyDescriptor(input, 'length');
    const length: unknown = lenDesc && objectHasOwn(lenDesc, 'value') ? lenDesc.value : undefined;
    if (typeof length !== 'number' || !numberIsSafeInteger(length) || length < 0) throw new AgreementSchemaError('INVALID_INPUT');
    if (length > 2) throw new AgreementSchemaError('LIMIT_EXCEEDED');
    if (length !== 2 || reflectOwnKeys(input).length !== 3) throw new AgreementSchemaError('INVALID_INPUT');
    const result = new NativeArray<Acceptance>(2);
    let firstRole: 'seller' | 'buyer' | undefined;
    for (let index = 0; index < 2; index++) {
      const key = index === 0 ? '0' : '1';
      const descriptor = objectGetOwnPropertyDescriptor(input, key);
      if (!descriptor || !objectHasOwn(descriptor, 'value') || descriptor.enumerable !== true) {
        throw new AgreementSchemaError('INVALID_INPUT');
      }
      const raw = exactData(descriptor.value, ACCEPTANCE_FIELDS);
      if (
        !isLowerHex64(raw.termsHash) ||
        (raw.role !== 'seller' && raw.role !== 'buyer') ||
        !isEvmAddress(raw.walletAccount)
      ) throw new AgreementSchemaError('INVALID_INPUT');
      const signature = copyStrictSignature65(raw.signature);
      pushOwned(signature);
      if (firstRole !== undefined && firstRole === raw.role) throw new AgreementSchemaError('INVALID_INPUT');
      firstRole = raw.role;
      const item = objectFreeze({ termsHash: raw.termsHash, role: raw.role, walletAccount: raw.walletAccount, signature });
      objectDefineProperty(result, index, dataDescriptor(item, true, true, true));
    }
    return objectFreeze(result);
  } catch (error) {
    if (lookupAgreementError(error) !== undefined) throw error;
    throw new AgreementSchemaError('INVALID_INPUT');
  }
}

function parseContext(context: unknown): {
  readonly isCurrent: () => boolean;
  readonly signal: AbortSignal | undefined;
  readonly digest: ((bytes: Uint8Array<ArrayBuffer>) => Promise<ArrayBuffer>) | undefined;
} | null {
  try {
    if (typeof context !== 'object' || context === null || arrayIsArray(context)) return null;
    const proto: unknown = objectGetPrototypeOf(context);
    if (proto !== objectPrototype && proto !== null) return null;
    const own = reflectOwnKeys(context);
    for (let i = 0; i < own.length; i++) {
      const k = own[i];
      if (typeof k !== 'string' || !objectHasOwn(CONTEXT_KEYS, k)) return null;
    }
    const curDesc = objectGetOwnPropertyDescriptor(context, 'isCurrent');
    if (!curDesc || !objectHasOwn(curDesc, 'value') || curDesc.enumerable !== true || typeof curDesc.value !== 'function') return null;
    let signal: AbortSignal | undefined;
    const sigDesc = objectGetOwnPropertyDescriptor(context, 'signal');
    if (sigDesc !== undefined) {
      if (!objectHasOwn(sigDesc, 'value') || sigDesc.enumerable !== true) return null;
      if (sigDesc.value !== undefined) {
        if (!abortSignalAbortedGet || !eventTargetAddEventListener || !eventTargetRemoveEventListener || typeof sigDesc.value !== 'object' || sigDesc.value === null) return null;
        // Validate genuine AbortSignal via intrinsic getter before proceeding.
        reflectApply(abortSignalAbortedGet, sigDesc.value as AbortSignal, []);
        signal = sigDesc.value as AbortSignal;
      }
    }
    let digest: ((bytes: Uint8Array<ArrayBuffer>) => Promise<ArrayBuffer>) | undefined;
    const digDesc = objectGetOwnPropertyDescriptor(context, 'sha256');
    if (digDesc !== undefined) {
      if (!objectHasOwn(digDesc, 'value') || digDesc.enumerable !== true) return null;
      if (digDesc.value !== undefined) {
        if (typeof digDesc.value !== 'function') return null;
        digest = digDesc.value as (bytes: Uint8Array<ArrayBuffer>) => Promise<ArrayBuffer>;
      }
    }
    return { isCurrent: curDesc.value as () => boolean, signal, digest };
  } catch {
    return null;
  }
}

/** Snapshot and encode everything before awaits; outputs contain no private agreement or signatures.
 * Owned byte arrays clear on abort and every exit. Caller strings/inputs and native crypto internals are
 * outside that ownership: this is not a physical-memory-erasure guarantee. Hashing may finish after abort.
 */
export async function verifyEvmAgreementBundle(input: unknown, context: EvmAgreementContext): Promise<CoreResult<Readonly<VerifiedEvmAgreement>>> {
  const operationId = createOperationId();
  const owned = new NativeArray<Uint8Array<ArrayBuffer>>();
  let ownedCount = 0;
  const pushOwned = (bytes: Uint8Array<ArrayBuffer>): void => {
    objectDefineProperty(owned, ownedCount++, dataDescriptor(bytes, true, true, true));
  };
  const failure = (code: CoreErrorCode): CoreResult<never> => ({ ok: false, error: createCoreError(code, { operationId, readOnly: true }) });
  const safeZero = (bytes: Uint8Array<ArrayBuffer>): void => {
    try { reflectApply(typedArrayFill, bytes, [0]); } catch { /* detached buffer */ }
  };
  const wipe = (): void => {
    for (let i = 0; i < ownedCount; i++) safeZero(owned[i]!);
  };
  let signal: AbortSignal | undefined;
  let isCurrent: (() => boolean) | undefined;
  let attachedAbort = false;
  const isSignalAborted = (): boolean => {
    if (!signal) return false;
    try { return reflectApply(abortSignalAbortedGet!, signal, []) === true; } catch { return true; }
  };
  const current = (): boolean => {
    try { return !isSignalAborted() && isCurrent?.() === true && !isSignalAborted(); } catch { return false; }
  };
  try {
    const parsedContext = parseContext(context);
    if (!parsedContext) return failure('INVALID_INPUT');
    signal = parsedContext.signal;
    isCurrent = parsedContext.isCurrent;
    const digest = parsedContext.digest;
    if (!current()) return failure('CANCELLED');
    if (signal) {
      const onceOpts = objectCreate(null) as AddEventListenerOptions;
      onceOpts.once = true;
      reflectApply(eventTargetAddEventListener!, signal, ['abort', wipe, onceOpts]);
      attachedAbort = true;
    }
    const raw = exactData(input, BUNDLE_FIELDS);
    const domain = snapshotEvmDomain(raw.domain as Parameters<typeof snapshotEvmDomain>[0]);
    const terms = snapshotEvmTerms(raw.terms as Parameters<typeof snapshotEvmTerms>[0]);
    const agreement = exactData(raw.privateAgreement, PRIVATE_FIELDS);
    // Existing encoders validate the exact nested data, native integer widths and byte/count caps.
    const privateBytes = encodePrivateAgreement(agreement as unknown as PrivateAgreementV1); pushOwned(privateBytes);
    const capabilityBytes = encodeCapabilities(agreement.capabilities as readonly CapabilityV1[]); pushOwned(capabilityBytes);
    const acceptances = snapshotAcceptances(raw.acceptances, pushOwned);
    if (!current()) return failure('CANCELLED');
    const termsHash = evmTermsHash(domain, terms);
    if (agreement.orderId !== terms.orderId || agreement.revision !== terms.revision) return failure('INTEGRITY_FAILURE');
    for (let i = 0; i < acceptances.length; i++) {
      const acceptance = acceptances[i]!;
      if (acceptance.termsHash !== termsHash) return failure('INTEGRITY_FAILURE');
      const expectedAccount = acceptance.role === 'seller' ? terms.seller : terms.buyer;
      if (acceptance.walletAccount !== expectedAccount || verifyEoaAcceptance(domain, terms, acceptance.role, acceptance.signature) !== true) {
        return failure('UNAUTHORIZED');
      }
    }
    if (!current()) return failure('CANCELLED');
    const privateHash = await sha256Hex(privateBytes, digest);
    safeZero(privateBytes);
    if (!current()) return failure('CANCELLED');
    if (privateHash !== terms.privateAgreementHash) return failure('INTEGRITY_FAILURE');
    const capabilitiesHash = await sha256Hex(capabilityBytes, digest);
    if (!current()) return failure('CANCELLED');
    if (capabilitiesHash !== terms.capabilitiesHash) return failure('INTEGRITY_FAILURE');
    return {
      ok: true,
      value: objectFreeze({
        testOnly: true,
        economicPreparationAllowed: false,
        termsHash,
        accounts: objectFreeze({ seller: terms.seller, buyer: terms.buyer }),
      }),
    };
  } catch (error) {
    if (!current()) return failure('CANCELLED');
    const known = lookupAgreementError(error);
    if (known !== undefined) return failure(known);
    return { ok: false, error: normalizeError(error, { operationId, phase: 'read' }) };
  } finally {
    if (attachedAbort && signal) {
      try { reflectApply(eventTargetRemoveEventListener!, signal, ['abort', wipe]); } catch { /* ignore */ }
    }
    wipe();
  }
}
