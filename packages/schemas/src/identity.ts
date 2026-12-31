/** G01 private G02 identity payload; no UI or wallet key interface is defined here. */
import { decodeBase64url, encodeBase64url } from './vault.ts';
export const IDENTITY_PROVIDER_ID = 'noble-curves-bip340-2.4.0';
export const MAX_IDENTITY_JSON_BYTES = 4096;
export type IdentityErrorCode = 'LOCKED' | 'CANCELLED' | 'UNSUPPORTED_PROVIDER' | 'INVALID_IDENTITY' | 'STORAGE_UNAVAILABLE' | 'CONFLICT' | 'LIMIT_EXCEEDED';

const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectProto = Object.prototype;
const arrayIsArray = Array.isArray;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const numberIsSafeInteger = Number.isSafeInteger;
const nativeJsonParse = JSON.parse;
const NativeUint8Array = Uint8Array;
const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype) as object;
const u8Fill = objectGetOwnPropertyDescriptor(typedArrayProto, 'fill')!.value as (this: Uint8Array, value: number) => Uint8Array;
const u8ByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get as (this: Uint8Array) => number;
const strCharCodeAt = String.prototype.charCodeAt;
const strFromCharCode = String.fromCharCode;
const NativeTextEncoder = typeof TextEncoder === 'function' ? TextEncoder : undefined;
const utf8Encoder = NativeTextEncoder ? new NativeTextEncoder() : undefined;
const utf8EncoderEncode = NativeTextEncoder ? NativeTextEncoder.prototype.encode : undefined;
const NativeTextDecoder = typeof TextDecoder === 'function' ? TextDecoder : undefined;
const utf8Decoder = NativeTextDecoder ? new NativeTextDecoder('utf-8', { fatal: true, ignoreBOM: true }) : undefined;
const utf8DecoderDecode = NativeTextDecoder ? NativeTextDecoder.prototype.decode : undefined;

const HANDLE_KEYS = objectFreeze(['id', 'generation', 'purpose'] as const);
const RECORD_KEYS = objectFreeze([
  'format', 'version', 'profileId', 'identityRecordId', 'purpose', 'providerId', 'publicKey', 'secretKey', 'state',
] as const);

function defineOwnData(target: object, key: string, value: unknown, enumerable: boolean): void {
  const descriptor = objectCreate(null) as PropertyDescriptor;
  descriptor.value = value;
  descriptor.writable = true;
  descriptor.enumerable = enumerable;
  descriptor.configurable = true;
  objectDefineProperty(target, key, descriptor);
}

export class IdentityError extends Error {
  declare readonly code: IdentityErrorCode;
  constructor(code: IdentityErrorCode = 'INVALID_IDENTITY') {
    super('Messaging identity operation unavailable.');
    defineOwnData(this, 'name', 'IdentityError', false);
    defineOwnData(this, 'code', code, true);
  }
}
export type IdentityResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: { readonly code: IdentityErrorCode; readonly messageKey: string } };
export interface IdentityHandle { readonly id: string; readonly generation: number; readonly purpose: 'messaging'; }
export interface IdentityReference { readonly profileId: string; readonly identityRecordId: string; }
export interface CreatedIdentity extends IdentityReference { readonly state: 'unlocked' | 'locked'; readonly handle: IdentityHandle | null; }
export interface PrivateIdentityRecordV1 {
  readonly format: 'p2p-offramp-messaging-identity'; readonly version: 1;
  readonly profileId: string; readonly identityRecordId: string;
  readonly purpose: 'messaging'; readonly providerId: typeof IDENTITY_PROVIDER_ID;
  readonly publicKey: string; readonly secretKey: string; readonly state: 'active' | 'retired';
}

function fail(): never { throw new IdentityError(); }

function isLowerHex(input: unknown, length: number): input is string {
  if (typeof input !== 'string' || input.length !== length) return false;
  for (let i = 0; i < length; i++) {
    const code = reflectApply(strCharCodeAt, input, [i]);
    if (!((code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x66))) return false;
  }
  return true;
}

function hasKey(keys: readonly string[], candidate: string): boolean {
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] === candidate) return true;
  }
  return false;
}

function exact(input: unknown, keys: readonly string[]): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || arrayIsArray(input)) return fail();
    const proto: unknown = objectGetPrototypeOf(input);
    if (proto !== objectProto && proto !== null) return fail();
    const actual = reflectOwnKeys(input);
    if (actual.length !== keys.length) return fail();
    for (let i = 0; i < actual.length; i++) {
      const key = actual[i];
      if (typeof key !== 'string' || !hasKey(keys, key)) return fail();
    }
    const out: Record<string, unknown> = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const descriptor = objectGetOwnPropertyDescriptor(input, key);
      if (!descriptor || !objectHasOwn(descriptor, 'value')) return fail();
      out[key] = descriptor.value;
    }
    return out;
  } catch { return fail(); }
}

function serializeIdentityRecord(record: PrivateIdentityRecordV1): string {
  return '{"format":"' + record.format
    + '","version":1,"profileId":"' + record.profileId
    + '","identityRecordId":"' + record.identityRecordId
    + '","purpose":"messaging","providerId":"' + record.providerId
    + '","publicKey":"' + record.publicKey
    + '","secretKey":"' + record.secretKey
    + '","state":"' + record.state + '"}';
}

function encodeAsciiJson(text: string): Uint8Array {
  if (utf8Encoder !== undefined && utf8EncoderEncode !== undefined) {
    return reflectApply(utf8EncoderEncode, utf8Encoder, [text]);
  }
  const bytes = new NativeUint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = reflectApply(strCharCodeAt, text, [i]);
    if (code >= 0x80) return fail();
    bytes[i] = code;
  }
  return bytes;
}

function decodeUtf8Text(bytes: Uint8Array): string {
  if (utf8Decoder !== undefined && utf8DecoderDecode !== undefined) {
    return reflectApply(utf8DecoderDecode, utf8Decoder, [bytes]);
  }
  const length = reflectApply(u8ByteLengthGet, bytes, []);
  let out = '';
  for (let i = 0; i < length; i++) {
    const byte = bytes[i]!;
    if (byte >= 0x80) return fail();
    out += strFromCharCode(byte);
  }
  return out;
}

export function identityRecordId(input: unknown): string { if (!isLowerHex(input, 32)) return fail(); return input; }
export function identityPublicKey(input: unknown): string { if (!isLowerHex(input, 64)) return fail(); return input; }
export function parseIdentityHandle(input: unknown): IdentityHandle {
  const raw = exact(input, HANDLE_KEYS);
  if (typeof raw.id !== 'string') return fail();
  let idBytes: Uint8Array | undefined;
  try { idBytes = decodeBase64url(raw.id, 32, 32); } catch { return fail(); }
  finally { if (idBytes !== undefined) reflectApply(u8Fill, idBytes, [0]); }
  if (raw.purpose !== 'messaging' || typeof raw.generation !== 'number' || !numberIsSafeInteger(raw.generation) || raw.generation < 0 || objectIs(raw.generation, -0)) return fail();
  return objectFreeze({ id: raw.id, generation: raw.generation, purpose: 'messaging' });
}
export function parseIdentityRecord(input: unknown): PrivateIdentityRecordV1 {
  const raw = exact(input, RECORD_KEYS);
  if (raw.format !== 'p2p-offramp-messaging-identity' || raw.version !== 1 || raw.purpose !== 'messaging' || raw.providerId !== IDENTITY_PROVIDER_ID || (raw.state !== 'active' && raw.state !== 'retired') || typeof raw.secretKey !== 'string') return fail();
  let secret: Uint8Array | undefined;
  try { secret = decodeBase64url(raw.secretKey, 32, 32); } catch { return fail(); }
  finally { if (secret !== undefined) reflectApply(u8Fill, secret, [0]); }
  return objectFreeze({ format: 'p2p-offramp-messaging-identity', version: 1, profileId: identityRecordId(raw.profileId), identityRecordId: identityRecordId(raw.identityRecordId), purpose: 'messaging', providerId: IDENTITY_PROVIDER_ID, publicKey: identityPublicKey(raw.publicKey), secretKey: raw.secretKey, state: raw.state });
}
export function decodeIdentityPayload(payload: string): PrivateIdentityRecordV1 {
  let bytes: Uint8Array | undefined;
  try {
    if (typeof payload !== 'string') return fail();
    bytes = decodeBase64url(payload, 1, MAX_IDENTITY_JSON_BYTES);
    const text = decodeUtf8Text(bytes);
    const record = parseIdentityRecord(nativeJsonParse(text) as unknown);
    // This private generated-v1 format has one serialization, as does G02's
    // containing snapshot. Duplicate decoded keys must not become last-wins data.
    if (serializeIdentityRecord(record) !== text) return fail();
    return record;
  }
  catch { return fail(); }
  finally { if (bytes !== undefined) reflectApply(u8Fill, bytes, [0]); }
}
export function encodeIdentityPayload(input: PrivateIdentityRecordV1): string {
  const raw = parseIdentityRecord(input);
  const bytes = encodeAsciiJson(serializeIdentityRecord(raw));
  try {
    if (reflectApply(u8ByteLengthGet, bytes, []) > MAX_IDENTITY_JSON_BYTES) throw new IdentityError('LIMIT_EXCEEDED');
    return encodeBase64url(bytes);
  } finally { reflectApply(u8Fill, bytes, [0]); }
}

