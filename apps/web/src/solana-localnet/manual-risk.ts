/** G17 local disclosure. A preference cannot establish payment, peer acceptance, or signing authority. */
import { decodeBase64url, encodeBase64url, parseStrictJsonBytes, type PrivateRecordV1 } from '../../../../packages/schemas/index.ts';
import type { SolanaRiskAcknowledgement } from './protocol.ts';
import { fail } from './validation.ts';

const FORMAT = 'p2p-offramp/solana-local-manual-risk/v1:manual-v1';

const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const NativePromise = Promise;
const NativeTypeError = TypeError;
const NativeUint8Array = Uint8Array;
const NativeWeakSet = WeakSet;
const weakSetAdd = WeakSet.prototype.add;
const weakSetHas = WeakSet.prototype.has;
const trustedPromises = new NativeWeakSet<Promise<unknown>>();
const promiseProto = Promise.prototype;
const promiseThen = Promise.prototype.then;
const symbolSpecies = Symbol.species;
const origSpeciesGet = Object.getOwnPropertyDescriptor(Promise, symbolSpecies)?.get ?? null;
const isSafeInteger = Number.isSafeInteger;
const arrayIsArray = Array.isArray;
const jsonStringify = JSON.stringify;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIsExtensible = Object.isExtensible;
const objectPrototype = Object.prototype;
const reflectDeleteProperty = Reflect.deleteProperty;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;

const utf8 = new TextEncoder();
const utf8Encode = TextEncoder.prototype.encode;
const typedArrayFill = Uint8Array.prototype.fill;
const arrayBufferByteLengthGet = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get as (this: ArrayBuffer) => number;

const NativeCrypto = typeof crypto === 'object' && crypto !== null ? crypto : null;
const cryptoSubtleGet = (() => {
  const proto = typeof Crypto === 'function' ? Crypto.prototype : NativeCrypto ? objectGetPrototypeOf(NativeCrypto) : null;
  const d = proto ? objectGetOwnPropertyDescriptor(proto, 'subtle') : undefined;
  return d && typeof d.get === 'function' ? (d.get as (this: Crypto) => SubtleCrypto) : null;
})();
const subtleDigest = (() => {
  const proto = typeof SubtleCrypto === 'function' ? SubtleCrypto.prototype : null;
  const d = proto ? objectGetOwnPropertyDescriptor(proto, 'digest') : undefined;
  return d && objectHasOwn(d, 'value') && typeof d.value === 'function'
    ? (d.value as SubtleCrypto['digest'])
    : null;
})();

const HEX_DIGITS = '0123456789abcdef';
const HEX_TABLE: readonly string[] = (() => {
  const table: string[] = [];
  for (let i = 0; i < 256; i++) {
    const hi = HEX_DIGITS[i >>> 4]!;
    const lo = HEX_DIGITS[i & 0x0f]!;
    objectDefineProperty(table, i, { value: hi + lo, writable: false, enumerable: true, configurable: false });
  }
  return objectFreeze(table);
})();

const ACK_KEYS = objectFreeze([
  'termsHash',
  'role',
  'disclosureVersion',
  'sellerWithholdingAcknowledged',
  'railReversibilityAcknowledged',
  'deadlineRiskAcknowledged',
] as const);

const STORED_ACK_KEYS = objectFreeze([
  'version',
  'termsHash',
  'role',
  'disclosureVersion',
  'sellerWithholdingAcknowledged',
  'railReversibilityAcknowledged',
  'deadlineRiskAcknowledged',
  'acceptedAtLocalMs',
] as const);

const MAX_PROTO_DEPTH = 32;

function makeDesc(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = objectCreate(null) as {
    value: unknown;
    writable: boolean;
    enumerable: boolean;
    configurable: boolean;
  };
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc as PropertyDescriptor;
}

function isSpeciesIntact(): boolean {
  try {
    const desc = objectGetOwnPropertyDescriptor(NativePromise, symbolSpecies);
    return !!desc && !objectHasOwn(desc, 'value') && desc.get === origSpeciesGet;
  } catch {
    return false;
  }
}

function isPromiseProtoCtorIntact(): boolean {
  try {
    const desc = objectGetOwnPropertyDescriptor(promiseProto, 'constructor');
    return !!desc && objectHasOwn(desc, 'value') && desc.value === NativePromise;
  } catch {
    return false;
  }
}

function pinPromise<T>(executor: (resolve: (value: T) => void, reject: (reason?: unknown) => void) => void): Promise<T> {
  const p = new NativePromise<T>((resolve, reject) => {
    executor(resolve, reject);
  });
  fnCall(weakSetAdd, trustedPromises, p);
  return p;
}

function hasNonObjectProtoThen(value: object): boolean {
  let cursor: object | null = value;
  for (let depth = 0; depth < MAX_PROTO_DEPTH; depth++) {
    let next: object | null;
    try {
      next = objectGetPrototypeOf(cursor);
    } catch {
      return true;
    }
    if (next === null || next === objectPrototype) return false;
    try {
      if (objectGetOwnPropertyDescriptor(next, 'then') !== undefined) return true;
    } catch {
      return true;
    }
    cursor = next;
  }
  return true;
}

function observeOutcome(value: unknown, onOk: (resolved: unknown) => void, onErr: (reason: unknown) => void): void {
  let settled = false;
  const safeOk = (resolved: unknown) => {
    if (settled) return;
    settled = true;
    try { onOk(resolved); } catch { /* ignore */ }
  };
  const safeErr = (reason: unknown) => {
    if (settled) return;
    settled = true;
    try { onErr(reason); } catch { /* ignore */ }
  };
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    safeOk(value);
    return;
  }
  let isTrusted = false;
  let proto: object | null = null;
  try {
    isTrusted = fnCall(weakSetHas, trustedPromises, value as Promise<unknown>);
    proto = objectGetPrototypeOf(value);
  } catch {
    safeErr(new NativeTypeError('Invalid promise outcome.'));
    return;
  }
  if (isTrusted || proto === promiseProto) {
    let ownCtorDesc: PropertyDescriptor | undefined;
    try {
      ownCtorDesc = objectGetOwnPropertyDescriptor(value, 'constructor');
    } catch {
      safeErr(new NativeTypeError('Invalid promise outcome.'));
      return;
    }
    if (proto === promiseProto && ownCtorDesc === undefined && isPromiseProtoCtorIntact() && isSpeciesIntact()) {
      try {
        fnCall(promiseThen, value as Promise<unknown>, safeOk, safeErr);
        return;
      } catch {
        safeErr(new NativeTypeError('Invalid promise outcome.'));
        return;
      }
    }
    if (ownCtorDesc !== undefined && objectHasOwn(ownCtorDesc, 'value') && ownCtorDesc.value === NativePromise && isSpeciesIntact()) {
      try {
        fnCall(promiseThen, value as Promise<unknown>, safeOk, safeErr);
        return;
      } catch {
        safeErr(new NativeTypeError('Invalid promise outcome.'));
        return;
      }
    }
    if (ownCtorDesc === undefined) {
      let extensible = false;
      try { extensible = objectIsExtensible(value); } catch { extensible = false; }
      if (extensible) {
        try {
          objectDefineProperty(value, 'constructor', makeDesc(undefined, true, false, true));
          try {
            fnCall(promiseThen, value as Promise<unknown>, safeOk, safeErr);
            return;
          } finally {
            reflectDeleteProperty(value, 'constructor');
          }
        } catch {
          safeErr(new NativeTypeError('Invalid promise outcome.'));
          return;
        }
      }
    }
    safeErr(new NativeTypeError('Invalid promise outcome.'));
    return;
  }
  let ownThenDesc: PropertyDescriptor | undefined;
  try {
    ownThenDesc = objectGetOwnPropertyDescriptor(value, 'then');
  } catch {
    safeErr(new NativeTypeError('Invalid promise outcome.'));
    return;
  }
  if (ownThenDesc !== undefined || hasNonObjectProtoThen(value)) {
    safeErr(new NativeTypeError('Custom thenables are not accepted.'));
    return;
  }
  safeOk(value);
}

function isLowerHex(input: unknown, exactLength: number): input is string {
  if (typeof input !== 'string' || input.length !== exactLength) return false;
  for (let i = 0; i < exactLength; i++) {
    const c = fnCall(stringCharCodeAt, input, i);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

function indexOfKey(keys: readonly string[], target: string): number {
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] === target) return i;
  }
  return -1;
}

function strictFieldsOrNull(input: unknown, required: readonly string[]): Record<string, unknown> | null {
  try {
    if (typeof input !== 'object' || input === null || arrayIsArray(input)) return null;
    const proto = objectGetPrototypeOf(input);
    if (proto !== null && proto !== objectPrototype) return null;
    const ownKeys = reflectOwnKeys(input);
    if (ownKeys.length !== required.length) return null;
    const copy = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < ownKeys.length; i++) {
      const k = ownKeys[i];
      if (typeof k !== 'string' || indexOfKey(required, k) < 0) return null;
      const desc = objectGetOwnPropertyDescriptor(input, k);
      if (!desc || !objectHasOwn(desc, 'value')) return null;
      copy[k] = desc.value;
    }
    for (let i = 0; i < required.length; i++) {
      if (!objectHasOwn(copy, required[i]!)) return null;
    }
    return copy;
  } catch {
    return null;
  }
}

function ownData(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null) return undefined;
  try {
    const desc = objectGetOwnPropertyDescriptor(obj, key);
    return desc && objectHasOwn(desc, 'value') ? desc.value : undefined;
  } catch {
    return undefined;
  }
}

function validateAckFields(raw: Record<string, unknown>): SolanaRiskAcknowledgement | null {
  const termsHash = raw.termsHash;
  const role = raw.role;
  if (
    !isLowerHex(termsHash, 64) ||
    (role !== 'seller' && role !== 'buyer') ||
    raw.disclosureVersion !== 'manual-v1' ||
    raw.sellerWithholdingAcknowledged !== true ||
    raw.railReversibilityAcknowledged !== true ||
    raw.deadlineRiskAcknowledged !== true
  ) return null;
  const out = objectCreate(null) as {
    termsHash: string;
    role: 'seller' | 'buyer';
    disclosureVersion: 'manual-v1';
    sellerWithholdingAcknowledged: true;
    railReversibilityAcknowledged: true;
    deadlineRiskAcknowledged: true;
  };
  out.termsHash = termsHash;
  out.role = role;
  out.disclosureVersion = 'manual-v1';
  out.sellerWithholdingAcknowledged = true;
  out.railReversibilityAcknowledged = true;
  out.deadlineRiskAcknowledged = true;
  return out;
}

export const riskKey = (termsHash: string, role: SolanaRiskAcknowledgement['role']): string => {
  if (typeof termsHash !== 'string' || (role !== 'seller' && role !== 'buyer')) return fail();
  return role + ':' + termsHash;
};

/** A restored profile preserves its source history but must acknowledge its own role separately. */
export function riskRecordId(profileId: string, key: string): Promise<string> {
  return pinPromise<string>((resolve, reject) => {
    let inputBytes: Uint8Array<ArrayBuffer> | undefined;
    try {
      if (typeof profileId !== 'string' || typeof key !== 'string') fail();
      if (!NativeCrypto || !cryptoSubtleGet || !subtleDigest) fail('UNAVAILABLE');
      const subtle = fnCall(cryptoSubtleGet, NativeCrypto);
      inputBytes = fnCall(utf8Encode, utf8, FORMAT + ':' + profileId + ':' + key);
      const digestPromise = fnCall(subtleDigest, subtle, 'SHA-256', inputBytes);
      observeOutcome(
        digestPromise,
        digest => {
          try {
            if (inputBytes) fnCall(typedArrayFill, inputBytes, 0);
            if (typeof digest !== 'object' || digest === null) fail('INTEGRITY_FAILURE');
            const len = fnCall(arrayBufferByteLengthGet, digest as ArrayBuffer);
            if (len < 16) fail('INTEGRITY_FAILURE');
            const view = new NativeUint8Array(digest as ArrayBuffer, 0, 16);
            let hex = '';
            for (let i = 0; i < 16; i++) {
              hex += HEX_TABLE[view[i]!]!;
            }
            resolve(hex);
          } catch (err) {
            reject(err);
          }
        },
        err => {
          if (inputBytes) {
            try { fnCall(typedArrayFill, inputBytes, 0); } catch { /* ignore */ }
          }
          reject(err);
        },
      );
    } catch (err) {
      if (inputBytes) {
        try { fnCall(typedArrayFill, inputBytes, 0); } catch { /* ignore */ }
      }
      reject(err);
    }
  });
}

export function validRiskRecord(record: PrivateRecordV1 | null, key: string): boolean {
  if (typeof key !== 'string' || typeof record !== 'object' || record === null) return false;
  try {
    const proto = objectGetPrototypeOf(record);
    if (arrayIsArray(record) || (proto !== null && proto !== objectPrototype)) return false;
  } catch {
    return false;
  }
  const kind = ownData(record, 'kind');
  const schemaVersion = ownData(record, 'schemaVersion');
  const payload = ownData(record, 'payload');
  if (kind !== 'preference' || schemaVersion !== 1 || typeof payload !== 'string') return false;

  let bytes: Uint8Array | undefined;
  try {
    bytes = decodeBase64url(payload, 1, 1024);
    const parsed = parseStrictJsonBytes(bytes, 1024);
    const raw = strictFieldsOrNull(parsed, STORED_ACK_KEYS);
    if (!raw) return false;
    const ack = validateAckFields(raw);
    if (!ack) return false;
    const version = raw.version;
    const acceptedAtLocalMs = raw.acceptedAtLocalMs;
    return (
      version === 1 &&
      typeof acceptedAtLocalMs === 'number' &&
      isSafeInteger(acceptedAtLocalMs) &&
      acceptedAtLocalMs >= 0 &&
      ack.role + ':' + ack.termsHash === key
    );
  } catch {
    return false;
  } finally {
    if (bytes) {
      try { fnCall(typedArrayFill, bytes, 0); } catch { /* ignore */ }
    }
  }
}

export function riskRecord(id: string, acknowledgement: SolanaRiskAcknowledgement, acceptedAtLocalMs: number): PrivateRecordV1 {
  if (!isLowerHex(id, 32) || typeof acceptedAtLocalMs !== 'number' || !isSafeInteger(acceptedAtLocalMs) || acceptedAtLocalMs < 0) {
    return fail();
  }
  const raw = strictFieldsOrNull(acknowledgement, ACK_KEYS);
  const ack = raw ? validateAckFields(raw) : null;
  if (!ack) return fail();

  const jsonObj = objectCreate(null) as Record<string, unknown>;
  jsonObj.version = 1;
  jsonObj.termsHash = ack.termsHash;
  jsonObj.role = ack.role;
  jsonObj.disclosureVersion = ack.disclosureVersion;
  jsonObj.sellerWithholdingAcknowledged = ack.sellerWithholdingAcknowledged;
  jsonObj.railReversibilityAcknowledged = ack.railReversibilityAcknowledged;
  jsonObj.deadlineRiskAcknowledged = ack.deadlineRiskAcknowledged;
  jsonObj.acceptedAtLocalMs = acceptedAtLocalMs;

  const bytes = fnCall(utf8Encode, utf8, jsonStringify(jsonObj));
  try {
    const payload = encodeBase64url(bytes);
    const out = {} as { id: string; kind: 'preference'; schemaVersion: 1; payload: string };
    objectDefineProperty(out, 'id', makeDesc(id, true, true, true));
    objectDefineProperty(out, 'kind', makeDesc('preference', true, true, true));
    objectDefineProperty(out, 'schemaVersion', makeDesc(1, true, true, true));
    objectDefineProperty(out, 'payload', makeDesc(payload, true, true, true));
    return out;
  } finally {
    try { fnCall(typedArrayFill, bytes, 0); } catch { /* ignore */ }
  }
}
