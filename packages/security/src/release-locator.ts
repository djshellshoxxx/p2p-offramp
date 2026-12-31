/** G15 offline locator verification. No fetch, extraction, installation or release authority.
 * Supported CID profile: canonical lowercase base32 CIDv1, raw/dag-pb codec and
 * a 32-byte sha2-256 multihash. Other bases/codecs/hashes remain unsupported.
 */
import type { ReleaseErrorCode, ReleaseResult } from './release-manifest.ts';
import { revalidateRelease } from './release-proof.ts';

const NativeError = Error;
const NativeBigInt = BigInt;
const NativeNumber = Number;
const NativeUint8Array = Uint8Array;
const NativeInt8Array = Int8Array;
const NativeTextEncoder = TextEncoder;
const NativeTextDecoder = TextDecoder;
const NativeWeakMap = WeakMap;
const jsonParse = JSON.parse;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const arrayPrototype = Array.prototype;
const arrayIterator = arrayPrototype[Symbol.iterator];
const arrayIsArray = Array.isArray;
const arrayBufferIsView = ArrayBuffer.isView;
const numberIsSafeInteger = NativeNumber.isSafeInteger;
const numberToString = NativeNumber.prototype.toString;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringFromCharCode = String.fromCharCode;
const weakMapGet = NativeWeakMap.prototype.get;
const weakMapSet = NativeWeakMap.prototype.set;
const textEncoderEncode = NativeTextEncoder.prototype.encode;
const textDecoderDecode = NativeTextDecoder.prototype.decode;
const typedArrayPrototype = objectGetPrototypeOf(NativeUint8Array.prototype) as object;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')!.get!;
const typedArrayBufferGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'buffer')!.get!;
const typedArraySet = (typedArrayPrototype as { set: (array: ArrayLike<number>, offset?: number) => void }).set;
const arrayBufferByteLengthGet = objectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const arrayBufferDetachedGet = objectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get;
const abortSignalAbortedGet = objectGetOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;

const HEX_CHARS = '0123456789abcdef';
const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const BASE32_MAP = (() => {
  const table = new NativeInt8Array(128);
  for (let i = 0; i < 128; i++) table[i] = -1;
  for (let i = 0; i < BASE32_ALPHABET.length; i++) table[reflectApply(stringCharCodeAt, BASE32_ALPHABET, [i]) as number] = i;
  return table;
})();
const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const BASE64URL_MAP = (() => {
  const table = new NativeInt8Array(128);
  for (let i = 0; i < 128; i++) table[i] = -1;
  for (let i = 0; i < BASE64URL_ALPHABET.length; i++) table[reflectApply(stringCharCodeAt, BASE64URL_ALPHABET, [i]) as number] = i;
  return table;
})();

const strictUtf8Decoder = (() => {
  const opts = objectCreate(null) as { fatal: boolean; ignoreBOM: boolean };
  opts.fatal = true;
  opts.ignoreBOM = true;
  return new NativeTextDecoder('utf-8', opts);
})();

export const RELEASE_LOCATOR_LIMITS = objectFreeze({ locatorBytes: 4096, cidCharacters: 128, trustedKeys: 32, archiveBytes: 256 * 1024 * 1024 });
export interface ReleaseLocator {
  readonly v: 1; readonly channel: string; readonly sequence: number; readonly manifestSha256: string;
  readonly cid: string; readonly archiveSha256: string | null; readonly createdAt: number; readonly expiresAt: number;
}
export interface ReleaseLocatorOptions {
  readonly archiveBytes?: Uint8Array;
  readonly signal?: AbortSignal;
  readonly isCurrent?: () => boolean;
}
export type ReleaseLocatorResult = Readonly<{ ok: false; error: Readonly<{ code: ReleaseErrorCode }> }> |
  Readonly<{ ok: true; value: Readonly<{ locator: ReleaseLocator; keyId: string; archiveVerified: boolean; releaseEnabled: false; installationAllowed: false }> }>;
type Data = Record<string, unknown>;
const codes = new NativeWeakMap<object, ReleaseErrorCode>();
class Refused extends NativeError {
  constructor(code: ReleaseErrorCode) {
    super('Release locator refused.');
    reflectApply(weakMapSet, codes, [this, code]);
  }
}
const fail = (code: ReleaseErrorCode = 'MANIFEST_UNSUPPORTED'): never => { throw new Refused(code); };
const classified = (error: unknown): ReleaseErrorCode => typeof error === 'object' && error !== null ? ((reflectApply(weakMapGet, codes, [error]) as ReleaseErrorCode | undefined) ?? 'MANIFEST_UNSUPPORTED') : 'MANIFEST_UNSUPPORTED';
const encoder = new NativeTextEncoder();
const domain = reflectApply(textEncoderEncode, encoder, ['p2p-offramp/release-locator/v1\n']) as Uint8Array<ArrayBuffer>;
const LOCATOR_FIELDS = objectFreeze(['v', 'channel', 'sequence', 'manifestSha256', 'cid', 'archiveSha256', 'createdAt', 'expiresAt'] as const);
const JWK_FIELDS = objectFreeze(['kty', 'crv', 'x', 'y', 'key_ops', 'ext'] as const);
const OPTION_OPTIONAL_FIELDS = objectFreeze(['archiveBytes', 'signal', 'isCurrent'] as const);
const ENVELOPE_FIELDS = objectFreeze(['keyId', 'alg', 'signature'] as const);
const EMPTY_FIELDS = objectFreeze([] as const);
const ECDSA_IMPORT_ALG = (() => {
  const alg = objectCreate(null) as EcKeyImportParams;
  alg.name = 'ECDSA';
  alg.namedCurve = 'P-256';
  return objectFreeze(alg);
})();
const ECDSA_VERIFY_ALG = (() => {
  const alg = objectCreate(null) as EcdsaParams;
  alg.name = 'ECDSA';
  alg.hash = 'SHA-256';
  return objectFreeze(alg);
})();
const VERIFY_USAGES = (() => {
  const list: KeyUsage[] = [];
  defineDataElement(list, 0, 'verify');
  defineOwnData(list, Symbol.iterator, arrayIterator, false);
  return objectFreeze(list);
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

function hasField(fields: readonly string[], candidate: string): boolean {
  for (let i = 0; i < fields.length; i++) {
    if (fields[i] === candidate) return true;
  }
  return false;
}

function decodeStrictBase64url(input: unknown, exactBytes: number, code: ReleaseErrorCode): Uint8Array<ArrayBuffer> {
  if (typeof input !== 'string') return fail(code);
  const expectedChars = ((exactBytes * 8) + 5) / 6 | 0; // exact unpadded length: 32 -> 43, 64 -> 86
  if (input.length !== expectedChars) return fail(code);
  const out = new NativeUint8Array(exactBytes);
  let outIdx = 0;
  let bits = 0;
  let pending = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (ch >= 128) return fail(code);
    const digit = BASE64URL_MAP[ch]!;
    if (digit < 0) return fail(code);
    pending = (pending << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[outIdx++] = (pending >>> bits) & 0xff;
      pending &= (1 << bits) - 1;
    }
  }
  if (outIdx !== exactBytes || pending !== 0) return fail(code);
  return out;
}

function object(value: unknown, required: readonly string[], optional: readonly string[] = EMPTY_FIELDS, code: ReleaseErrorCode = 'MANIFEST_UNSUPPORTED'): Data {
  if (typeof value !== 'object' || value === null || arrayIsArray(value)) return fail(code);
  const proto: unknown = objectGetPrototypeOf(value);
  if (proto !== objectPrototype && proto !== null) return fail(code);
  const keys = reflectOwnKeys(value);
  if (keys.length > required.length + optional.length) return fail(code);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (typeof key !== 'string' || (!hasField(required, key) && !hasField(optional, key))) return fail(code);
  }
  const result: Data = objectCreate(null) as Data;
  for (let i = 0; i < required.length; i++) {
    const key = required[i]!;
    const descriptor = objectGetOwnPropertyDescriptor(value, key);
    if (!descriptor || descriptor.enumerable !== true || !objectHasOwn(descriptor, 'value')) return fail(code);
    defineOwnData(result, key, descriptor.value, true);
  }
  for (let i = 0; i < optional.length; i++) {
    const key = optional[i]!;
    const descriptor = objectGetOwnPropertyDescriptor(value, key);
    if (!descriptor) continue;
    if (descriptor.enumerable !== true || !objectHasOwn(descriptor, 'value')) return fail(code);
    defineOwnData(result, key, descriptor.value, true);
  }
  return result;
}

function bytes(value: unknown, maximum: number, code: ReleaseErrorCode = 'MANIFEST_UNSUPPORTED'): Uint8Array<ArrayBuffer> {
  try {
    if (typeof value !== 'object' || value === null || !arrayBufferIsView(value) ||
        objectGetPrototypeOf(value) !== NativeUint8Array.prototype ||
        reflectApply(typedArrayTagGet, value, []) !== 'Uint8Array') return fail(code);
    const backing = reflectApply(typedArrayBufferGet, value, []) as ArrayBufferLike;
    reflectApply(arrayBufferByteLengthGet, backing, []);
    if (arrayBufferDetachedGet && reflectApply(arrayBufferDetachedGet, backing, []) === true) return fail(code);
    const length = reflectApply(typedArrayByteLengthGet, value, []) as number;
    if (length > maximum) return fail(code);
    const copy = new NativeUint8Array(length);
    reflectApply(typedArraySet, copy, [value]);
    return copy;
  } catch {
    return fail(code);
  }
}

function hex(value: unknown): string {
  if (typeof value !== 'string' || value.length !== 64) return fail();
  for (let i = 0; i < 64; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return fail();
  }
  return value;
}

function integer(value: unknown, min = 0): number {
  if (typeof value !== 'number' || !numberIsSafeInteger(value) || objectIs(value, -0) || value < min) return fail();
  return value;
}

function wellFormed(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const unit = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (i + 1 >= value.length) return false;
      const next = reflectApply(stringCharCodeAt, value, [++i]) as number;
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return true;
}

function escapeJsonString(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (c === 34) out += '\\"';
    else if (c === 92) out += '\\\\';
    else if (c === 8) out += '\\b';
    else if (c === 12) out += '\\f';
    else if (c === 10) out += '\\n';
    else if (c === 13) out += '\\r';
    else if (c === 9) out += '\\t';
    else if (c < 0x20) out += '\\u00' + HEX_CHARS[c >> 4]! + HEX_CHARS[c & 0x0f]!;
    else out += stringFromCharCode(c);
  }
  return out + '"';
}

function canonical(value: ReleaseLocator): string {
  const archive = value.archiveSha256 === null ? 'null' : `"${value.archiveSha256}"`;
  const created = reflectApply(numberToString, value.createdAt, [10]) as string;
  const expires = reflectApply(numberToString, value.expiresAt, [10]) as string;
  const seq = reflectApply(numberToString, value.sequence, [10]) as string;
  return `{"archiveSha256":${archive},"channel":${escapeJsonString(value.channel)},"cid":"${value.cid}","createdAt":${created},"expiresAt":${expires},"manifestSha256":"${value.manifestSha256}","sequence":${seq},"v":1}`;
}

/** Parse the intentionally narrow CIDv1 profile, including canonical trailing bits.
 * Single-byte version/codec/multihash fields also refuse non-minimal varints.
 */
function cid(value: unknown): string {
  if (typeof value !== 'string' || value.length < 2 || value.length > RELEASE_LOCATOR_LIMITS.cidCharacters) return fail();
  if ((reflectApply(stringCharCodeAt, value, [0]) as number) !== 98) return fail(); // 'b'
  const decoded = new NativeUint8Array(40);
  let decodedLen = 0;
  let bits = 0, pending = 0;
  for (let i = 1; i < value.length; i++) {
    const code = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (code >= 128) return fail();
    const digit = BASE32_MAP[code]!;
    if (digit < 0) return fail();
    pending = (pending << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      if (decodedLen >= 36) return fail();
      decoded[decodedLen++] = (pending >>> bits) & 255;
      pending &= (1 << bits) - 1;
    }
  }
  if (bits >= 5 || pending !== 0 || decodedLen !== 36 || decoded[0] !== 1 ||
      (decoded[1] !== 0x55 && decoded[1] !== 0x70) || decoded[2] !== 0x12 || decoded[3] !== 32) return fail();
  return value;
}

function locator(input: Uint8Array<ArrayBuffer>): ReleaseLocator {
  const source = reflectApply(textDecoderDecode, strictUtf8Decoder, [input]) as string;
  const raw = object(jsonParse(source), LOCATOR_FIELDS);
  if (raw.v !== 1 || typeof raw.channel !== 'string' || raw.channel.length < 1 || raw.channel.length > 64 || !wellFormed(raw.channel)) return fail();
  const value: ReleaseLocator = objectFreeze({ v: 1, channel: raw.channel, sequence: integer(raw.sequence, 1), manifestSha256: hex(raw.manifestSha256),
    cid: cid(raw.cid), archiveSha256: raw.archiveSha256 === null ? null : hex(raw.archiveSha256), createdAt: integer(raw.createdAt), expiresAt: integer(raw.expiresAt) });
  if (value.expiresAt <= value.createdAt || value.expiresAt - value.createdAt > 30 * 86400 || canonical(value) !== source) return fail();
  return value;
}

/** Internal untrusted routing index. This value confers no signature, proof or installation authority. */
export function readUntrustedReleaseLocator(input: unknown): Readonly<{ok:true;value:ReleaseLocator}>|Readonly<{ok:false;error:Readonly<{code:ReleaseErrorCode}>}> {
  try { return objectFreeze({ok:true,value:locator(bytes(input,RELEASE_LOCATOR_LIMITS.locatorBytes))}); }
  catch(error) { return objectFreeze({ok:false,error:objectFreeze({code:classified(error)})}); }
}

function keys(input: unknown): JsonWebKey[] {
  try {
    if (!arrayIsArray(input) || objectGetPrototypeOf(input) !== arrayPrototype) return fail('KEY_UNTRUSTED');
    const lenDesc = objectGetOwnPropertyDescriptor(input, 'length');
    if (!lenDesc || !objectHasOwn(lenDesc, 'value')) return fail('KEY_UNTRUSTED');
    const count = lenDesc.value;
    if (typeof count !== 'number' || !numberIsSafeInteger(count) || objectIs(count, -0) || count < 0 ||
        count > RELEASE_LOCATOR_LIMITS.trustedKeys || reflectOwnKeys(input).length !== count + 1) return fail('KEY_UNTRUSTED');
    const out: JsonWebKey[] = [];
    for (let index = 0; index < count; index++) {
      const descriptor = objectGetOwnPropertyDescriptor(input, index);
      if (!descriptor || descriptor.enumerable !== true || !objectHasOwn(descriptor, 'value')) return fail('KEY_UNTRUSTED');
      const key = object(descriptor.value, JWK_FIELDS, EMPTY_FIELDS, 'KEY_UNTRUSTED');
      if (key.kty !== 'EC' || key.crv !== 'P-256' || key.ext !== true || !arrayIsArray(key.key_ops) ||
          objectGetPrototypeOf(key.key_ops) !== arrayPrototype || reflectOwnKeys(key.key_ops).length !== 2) return fail('KEY_UNTRUSTED');
      const opsLenDesc = objectGetOwnPropertyDescriptor(key.key_ops, 'length');
      const op0Desc = objectGetOwnPropertyDescriptor(key.key_ops, 0);
      if (!opsLenDesc || !objectHasOwn(opsLenDesc, 'value') || opsLenDesc.value !== 1 ||
          !op0Desc || op0Desc.enumerable !== true || !objectHasOwn(op0Desc, 'value') || op0Desc.value !== 'verify') return fail('KEY_UNTRUSTED');
      decodeStrictBase64url(key.x, 32, 'KEY_UNTRUSTED');
      decodeStrictBase64url(key.y, 32, 'KEY_UNTRUSTED');
      const jwk = objectCreate(null) as JsonWebKey;
      jwk.kty = 'EC'; jwk.crv = 'P-256'; jwk.x = key.x as string; jwk.y = key.y as string;
      const ops: string[] = [];
      defineDataElement(ops, 0, 'verify');
      defineOwnData(ops, Symbol.iterator, arrayIterator, false);
      jwk.key_ops = ops; jwk.ext = true;
      defineDataElement(out, index, jwk);
    }
    return out;
  } catch { return fail('KEY_UNTRUSTED'); }
}

const ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
function signature(value: unknown): Uint8Array<ArrayBuffer> {
  try {
    const result = decodeStrictBase64url(value, 64, 'SIGNATURE_INVALID');
    for (let part = 0; part < 2; part++) {
      const offset = part * 32;
      let scalar = 0n;
      for (let i = offset; i < offset + 32; i++) scalar = scalar * 256n + NativeBigInt(result[i]!);
      if (scalar === 0n || scalar >= ORDER) return fail('SIGNATURE_INVALID');
    }
    return result;
  } catch { return fail('SIGNATURE_INVALID'); }
}

/** `verifiedManifest` is verifyRelease(...).value, not a serialized success claim.
 * The locator must use the same authenticated signer and exact manifest bindings.
 * Archives are optional input; a declared hash without bytes stays unverified.
 */
export async function verifyReleaseLocator(input: unknown, detached: unknown, verifiedManifest: unknown, trustedKeys: unknown, options: ReleaseLocatorOptions = {}): Promise<ReleaseLocatorResult> {
  let guard = (): void => undefined;
  try {
    const opts = object(options, EMPTY_FIELDS, OPTION_OPTIONAL_FIELDS);
    if (opts.isCurrent !== undefined && typeof opts.isCurrent !== 'function') return fail();
    const current = opts.isCurrent as (() => boolean) | undefined, signal = opts.signal;
    let verified: Extract<ReleaseResult, { ok: true }>['value'];
    guard = () => {
      const fresh = revalidateRelease(verifiedManifest); if (!fresh.ok) return fail(fresh.error.code); verified = fresh.value;
      try {
        if ((signal !== undefined && reflectApply(abortSignalAbortedGet, signal, []) === true) ||
            (current && reflectApply(current, undefined, []) !== true) ||
            (signal !== undefined && reflectApply(abortSignalAbortedGet, signal, []) === true)) return fail('CANCELLED');
      } catch { return fail('CANCELLED'); }
      const again = revalidateRelease(verifiedManifest); if (!again.ok) return fail(again.error.code);
    };
    guard();
    const raw = bytes(input, RELEASE_LOCATOR_LIMITS.locatorBytes), payload = locator(raw), envelope = object(detached, ENVELOPE_FIELDS);
    if (envelope.alg !== 'ES256-P1363') return fail();
    const keyId = hex(envelope.keyId), sig = signature(envelope.signature), trusted = keys(trustedKeys);
    const archive = opts.archiveBytes === undefined ? undefined : bytes(opts.archiveBytes, RELEASE_LOCATOR_LIMITS.archiveBytes, 'ASSET_MISMATCH');
    const manifest = verified!.manifest;
    if (payload.manifestSha256 !== verified!.manifestSha256 || payload.channel !== manifest.channel || payload.sequence !== manifest.sequence ||
        payload.createdAt !== manifest.createdAt || payload.expiresAt !== manifest.expiresAt) return fail('ASSET_MISMATCH');
    if (keyId !== verified!.keyId) return fail('KEY_UNTRUSTED');
    if (archive !== undefined && payload.archiveSha256 === null) return fail('ASSET_MISMATCH');
    guard();
    const subtle = globalThis.crypto?.subtle; if (!subtle) return fail('UNAVAILABLE');
    const hash = async (value: Uint8Array<ArrayBuffer>): Promise<string> => {
      let digest: ArrayBuffer; try { digest = await subtle.digest('SHA-256', value); } catch { guard(); return fail('UNAVAILABLE'); }
      guard();
      let digestView: Uint8Array<ArrayBuffer>;
      try {
        const digestLen = reflectApply(arrayBufferByteLengthGet, digest, []) as number;
        if (arrayBufferDetachedGet && reflectApply(arrayBufferDetachedGet, digest, []) === true) return fail('UNAVAILABLE');
        if (digestLen !== 32) return fail('UNAVAILABLE');
        digestView = new NativeUint8Array(digest, 0, 32);
      } catch { return fail('UNAVAILABLE'); }
      let hexOut = '';
      for (let i = 0; i < 32; i++) {
        const byte = digestView[i]!;
        hexOut += HEX_CHARS[byte >> 4]! + HEX_CHARS[byte & 0x0f]!;
      }
      return hexOut;
    };
    let selected: JsonWebKey | undefined;
    for (let i = 0; i < trusted.length; i++) {
      const key = trusted[i]!;
      // Canonical RFC 7638 JWK thumbprint serialized directly without JSON.stringify/Object.prototype.toJSON.
      const thumbprint = `{"crv":"P-256","kty":"EC","x":"${key.x!}","y":"${key.y!}"}`;
      const encodedThumb = reflectApply(textEncoderEncode, encoder, [thumbprint]) as Uint8Array<ArrayBuffer>;
      if (await hash(encodedThumb) === keyId) { selected = key; break; }
    }
    if (!selected) return fail('KEY_UNTRUSTED');
    let imported: CryptoKey;
    try { imported = await subtle.importKey('jwk', selected, ECDSA_IMPORT_ALG, false, VERIFY_USAGES); } catch { guard(); return fail('UNAVAILABLE'); }
    guard();
    const domainLen = reflectApply(typedArrayByteLengthGet, domain, []) as number;
    const rawLen = reflectApply(typedArrayByteLengthGet, raw, []) as number;
    const signed = new NativeUint8Array(domainLen + rawLen);
    reflectApply(typedArraySet, signed, [domain, 0]);
    reflectApply(typedArraySet, signed, [raw, domainLen]);
    let valid: unknown; try { valid = await subtle.verify(ECDSA_VERIFY_ALG, imported, sig, signed); } catch { guard(); return fail('UNAVAILABLE'); }
    guard(); if (valid !== true) return fail('SIGNATURE_INVALID');
    if (archive !== undefined && await hash(archive) !== payload.archiveSha256) return fail('ASSET_MISMATCH');
    guard();
    return objectFreeze({ ok: true, value: objectFreeze({ locator: payload, keyId, archiveVerified: archive !== undefined, releaseEnabled: false, installationAllowed: false }) });
  } catch (error) {
    let code = classified(error); try { guard(); } catch (stopped) { code = classified(stopped); }
    return objectFreeze({ ok: false, error: objectFreeze({ code }) });
  }
}
