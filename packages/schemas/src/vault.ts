/** G02 wire format. Validation grants no claim that ciphertext is authentic. */
export const MAX_REVISION = 1_048_575;
export const MAX_RECORDS = 10_000;
export const MAX_PAYLOAD_BYTES = 262_144;
export const MAX_SNAPSHOT_BYTES = 8_388_608;
export const MAX_SNAPSHOT_JSON_BYTES = MAX_SNAPSHOT_BYTES - 4;
export const SNAPSHOT_BLOCK_BYTES = 4096;
export const MAX_ENCRYPTIONS_PER_HANDLE = 4096;
/** Local per-origin profile bound. Keeps inventory/startup work bounded; counted inside the add transaction. */
export const MAX_VAULT_PROFILES = 16;

export type RecordKind = 'identity' | 'preference' | 'trade' | 'chat' | 'journal';
export interface WrappedKeyV1 {
  kdf: 'PBKDF2-SHA256'; iterations: 600000; salt: string;
  cipher: 'AES-256-GCM'; nonce: string; ciphertext: string;
}
export interface VaultEnvelopeV1 {
  format: 'p2p-offramp-vault'; version: 1; profileId: string; keyId: string; revision: number;
  wrappedKey: WrappedKeyV1;
  snapshot: { nonce: string; ciphertext: string };
}
export interface PrivateRecordV1 { id: string; kind: RecordKind; schemaVersion: number; payload: string; }
export interface PrivateSnapshotV1 {
  format: 'p2p-offramp-private-records'; version: 1;
  profileId: string; keyId: string; revision: number; records: PrivateRecordV1[];
}
export type ValidationCode = 'INVALID_INPUT' | 'UNSUPPORTED_VERSION' | 'LIMIT_EXCEEDED';

const NativeError = Error;
const NativeUint8Array = Uint8Array;
const NativeWeakMap = WeakMap;
const NativeTextEncoder = typeof TextEncoder === 'function' ? TextEncoder : undefined;
const NativeTextDecoder = typeof TextDecoder === 'function' ? TextDecoder : undefined;

const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const arrayPrototype = Array.prototype;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const numberIsSafeInteger = Number.isSafeInteger;
const numberToString = Number.prototype.toString;
const mathCeil = Math.ceil;
const stringCharCodeAt = String.prototype.charCodeAt;
const jsonParse = JSON.parse;
const weakMapGet = NativeWeakMap.prototype.get;
const weakMapSet = NativeWeakMap.prototype.set;
const uint8ArrayPrototype = NativeUint8Array.prototype;
const typedArrayPrototype = objectGetPrototypeOf(uint8ArrayPrototype) as object;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')!.get!;
const typedArraySet = (typedArrayPrototype as { set: (array: ArrayLike<number>, offset?: number) => void }).set;
const typedArraySubarray = (typedArrayPrototype as { subarray: (begin?: number, end?: number) => Uint8Array }).subarray;

const UTF8_DECODER_OPTIONS: TextDecoderOptions = (() => {
  const opts = objectCreate(null) as { fatal: boolean; ignoreBOM: boolean };
  opts.fatal = true;
  opts.ignoreBOM = true;
  return objectFreeze(opts) as TextDecoderOptions;
})();
const utf8Encoder = NativeTextEncoder ? new NativeTextEncoder() : undefined;
const utf8EncoderEncode = NativeTextEncoder ? NativeTextEncoder.prototype.encode : undefined;
const utf8Decoder = NativeTextDecoder ? new NativeTextDecoder('utf-8', UTF8_DECODER_OPTIONS) : undefined;
const utf8DecoderDecode = NativeTextDecoder ? NativeTextDecoder.prototype.decode : undefined;

const ENVELOPE_KEYS = objectFreeze(['format', 'version', 'profileId', 'keyId', 'revision', 'wrappedKey', 'snapshot'] as const);
const WRAPPED_KEY_KEYS = objectFreeze(['kdf', 'iterations', 'salt', 'cipher', 'nonce', 'ciphertext'] as const);
const SNAPSHOT_BOX_KEYS = objectFreeze(['nonce', 'ciphertext'] as const);
const PRIVATE_SNAPSHOT_KEYS = objectFreeze(['format', 'version', 'profileId', 'keyId', 'revision', 'records'] as const);
const RECORD_KEYS = objectFreeze(['id', 'kind', 'schemaVersion', 'payload'] as const);

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64_CHARS: Record<number, string> = (() => {
  const table = objectCreate(null) as Record<number, string>;
  for (let i = 0; i < 64; i++) table[i] = B64_ALPHABET[i]!;
  return objectFreeze(table);
})();
const B64_DECODE = (() => {
  const table = new NativeUint8Array(128);
  for (let i = 0; i < 128; i++) table[i] = 255;
  for (let i = 0; i < 64; i++) {
    table[reflectApply(stringCharCodeAt, B64_ALPHABET, [i]) as number] = i;
  }
  return table;
})();

const SNAPSHOT_HEADER_FIXED_LEN =
  '{"format":"p2p-offramp-private-records","version":1,"profileId":"","keyId":"","revision":,"records":[]}'.length;
const RECORD_FIXED_LEN = '{"id":"","kind":"","schemaVersion":,"payload":""}'.length;

const validationErrorCodes = new NativeWeakMap<object, ValidationCode>();
export class ValidationError extends NativeError {
  readonly code: ValidationCode;
  constructor(code: ValidationCode = 'INVALID_INPUT') {
    super('Invalid vault data.');
    this.name = 'ValidationError';
    this.code = code;
    reflectApply(weakMapSet, validationErrorCodes, [this, code]);
  }
}
function getOwnValidationCode(thrown: unknown): ValidationCode | undefined {
  if (typeof thrown !== 'object' || thrown === null) return undefined;
  return reflectApply(weakMapGet, validationErrorCodes, [thrown]) as ValidationCode | undefined;
}
function fail(code: ValidationCode = 'INVALID_INPUT'): never { throw new ValidationError(code); }
function reflect<T>(operation: () => T): T {
  try { return operation(); } catch { fail(); }
}

function hasKey(keys: readonly string[], candidate: string): boolean {
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] === candidate) return true;
  }
  return false;
}

function defineDataElement<T>(target: T[], index: number, value: T): void {
  objectDefineProperty(target, index, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function isUint8ArrayLike(input: unknown): input is Uint8Array {
  if (typeof input !== 'object' || input === null) return false;
  let proto: unknown = objectGetPrototypeOf(input);
  let matchedProto = false;
  for (let hop = 0; hop < 4 && proto !== null; hop++) {
    if (proto === uint8ArrayPrototype) {
      matchedProto = true;
      break;
    }
    proto = objectGetPrototypeOf(proto as object);
  }
  if (!matchedProto) return false;
  return reflectApply(typedArrayTagGet, input, []) === 'Uint8Array';
}

function copyUint8Array(input: unknown, maxBytes?: number): Uint8Array {
  let owned: Uint8Array;
  try {
    if (!isUint8ArrayLike(input)) fail();
    const len = reflectApply(typedArrayByteLengthGet, input, []) as number;
    if (maxBytes !== undefined && len > maxBytes) fail('LIMIT_EXCEEDED');
    owned = new NativeUint8Array(len);
    reflectApply(typedArraySet, owned, [input]);
  } catch (err) {
    const code = getOwnValidationCode(err);
    if (code !== undefined) fail(code);
    fail();
  }
  return owned;
}

/** Read only own data properties; never invoke user-provided getters. */
function object(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || reflect(() => arrayIsArray(input))) fail();
  const proto: unknown = reflect(() => objectGetPrototypeOf(input));
  if (proto !== objectPrototype && proto !== null) fail();
  const actual = reflect(() => reflectOwnKeys(input));
  if (actual.length !== keys.length) fail();
  for (let i = 0; i < actual.length; i++) {
    const key = actual[i];
    if (typeof key !== 'string' || !hasKey(keys, key)) fail();
  }
  const out: Record<string, unknown> = objectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const descriptor = reflect(() => objectGetOwnPropertyDescriptor(input, key));
    if (!descriptor || !objectHasOwn(descriptor, 'value')) fail();
    out[key] = descriptor.value;
  }
  return out;
}
function integer(input: unknown, minimum: number, maximum: number): number {
  if (typeof input !== 'number' || !numberIsSafeInteger(input) || objectIs(input, -0) || input < minimum || input > maximum) fail();
  return input;
}
function id(input: unknown): string {
  if (typeof input !== 'string' || input.length !== 32) fail();
  for (let i = 0; i < 32; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66))) fail();
  }
  return input;
}
function version(input: unknown): 1 {
  if (input !== 1) fail('UNSUPPORTED_VERSION');
  return 1;
}
function literal<T extends string>(input: unknown, expected: T): T {
  if (input !== expected) fail();
  return expected;
}
export function encodeBase64url(bytes: Uint8Array): string {
  const owned = copyUint8Array(bytes);
  const len = reflectApply(typedArrayByteLengthGet, owned, []) as number;
  let out = '';
  let i = 0;
  while (i + 3 <= len) {
    let chunk = '';
    const end = i + 3072 <= len ? i + 3072 : len - ((len - i) % 3);
    for (; i < end; i += 3) {
      const b0 = owned[i]!;
      const b1 = owned[i + 1]!;
      const b2 = owned[i + 2]!;
      chunk += B64_CHARS[b0 >>> 2]! +
        B64_CHARS[((b0 & 0x03) << 4) | (b1 >>> 4)]! +
        B64_CHARS[((b1 & 0x0f) << 2) | (b2 >>> 6)]! +
        B64_CHARS[b2 & 0x3f]!;
    }
    out += chunk;
  }
  const rem = len - i;
  if (rem === 1) {
    const b0 = owned[i]!;
    out += B64_CHARS[b0 >>> 2]! + B64_CHARS[(b0 & 0x03) << 4]!;
  } else if (rem === 2) {
    const b0 = owned[i]!;
    const b1 = owned[i + 1]!;
    out += B64_CHARS[b0 >>> 2]! +
      B64_CHARS[((b0 & 0x03) << 4) | (b1 >>> 4)]! +
      B64_CHARS[(b1 & 0x0f) << 2]!;
  }
  return out;
}
export function decodeBase64url(input: unknown, minimum: number, maximum: number): Uint8Array {
  integer(minimum, 0, MAX_SNAPSHOT_BYTES + 16);
  integer(maximum, minimum, MAX_SNAPSHOT_BYTES + 16);
  if (typeof input !== 'string') fail();
  // Bound the encoded representation before decoding or allocation.
  const len = input.length;
  if (len > mathCeil((maximum * 4) / 3)) fail('LIMIT_EXCEEDED');
  const rem = len & 3;
  if (rem === 1) fail();
  const fullQuads = len >>> 2;
  const outLen = (fullQuads * 3) + (rem === 2 ? 1 : rem === 3 ? 2 : 0);
  if (outLen > maximum) fail('LIMIT_EXCEEDED');
  if (outLen < minimum) fail();
  for (let i = 0; i < len; i++) {
    const code = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (code >= 128 || B64_DECODE[code] === 255) fail();
  }
  const out = new NativeUint8Array(outLen);
  let outPos = 0;
  let inPos = 0;
  for (let q = 0; q < fullQuads; q++) {
    const c0 = B64_DECODE[reflectApply(stringCharCodeAt, input, [inPos++]) as number]!;
    const c1 = B64_DECODE[reflectApply(stringCharCodeAt, input, [inPos++]) as number]!;
    const c2 = B64_DECODE[reflectApply(stringCharCodeAt, input, [inPos++]) as number]!;
    const c3 = B64_DECODE[reflectApply(stringCharCodeAt, input, [inPos++]) as number]!;
    out[outPos++] = (c0 << 2) | (c1 >>> 4);
    out[outPos++] = ((c1 & 0x0f) << 4) | (c2 >>> 2);
    out[outPos++] = ((c2 & 0x03) << 6) | c3;
  }
  if (rem === 2) {
    const c0 = B64_DECODE[reflectApply(stringCharCodeAt, input, [inPos++]) as number]!;
    const c1 = B64_DECODE[reflectApply(stringCharCodeAt, input, [inPos]) as number]!;
    if ((c1 & 0x0f) !== 0) fail(); // Reject nonzero unused trailing bits.
    out[outPos] = (c0 << 2) | (c1 >>> 4);
  } else if (rem === 3) {
    const c0 = B64_DECODE[reflectApply(stringCharCodeAt, input, [inPos++]) as number]!;
    const c1 = B64_DECODE[reflectApply(stringCharCodeAt, input, [inPos++]) as number]!;
    const c2 = B64_DECODE[reflectApply(stringCharCodeAt, input, [inPos]) as number]!;
    if ((c2 & 0x03) !== 0) fail(); // Reject nonzero unused trailing bits.
    out[outPos++] = (c0 << 2) | (c1 >>> 4);
    out[outPos] = ((c1 & 0x0f) << 4) | (c2 >>> 2);
  }
  return out;
}
function base64(input: unknown, minimum: number, maximum: number): string {
  decodeBase64url(input, minimum, maximum);
  return input as string;
}
export function parseVaultEnvelope(input: unknown): VaultEnvelopeV1 {
  const value = object(input, ENVELOPE_KEYS);
  const format = literal(value.format, 'p2p-offramp-vault');
  const v = version(value.version);
  const profileId = id(value.profileId), keyId = id(value.keyId);
  const revision = integer(value.revision, 0, MAX_REVISION);
  const key = object(value.wrappedKey, WRAPPED_KEY_KEYS);
  const wrappedKey: WrappedKeyV1 = {
    kdf: literal(key.kdf, 'PBKDF2-SHA256'),
    iterations: integer(key.iterations, 600000, 600000) as 600000,
    salt: base64(key.salt, 32, 32), cipher: literal(key.cipher, 'AES-256-GCM'),
    nonce: base64(key.nonce, 12, 12), ciphertext: base64(key.ciphertext, 48, 48),
  };
  const snapshot = object(value.snapshot, SNAPSHOT_BOX_KEYS);
  const nonce = base64(snapshot.nonce, 12, 12);
  const ciphertext = decodeBase64url(snapshot.ciphertext, 4112, MAX_SNAPSHOT_BYTES + 16);
  const ciphertextLen = reflectApply(typedArrayByteLengthGet, ciphertext, []) as number;
  if ((ciphertextLen - 16) % SNAPSHOT_BLOCK_BYTES !== 0) fail();
  return { format, version: v, profileId, keyId, revision, wrappedKey,
    snapshot: { nonce, ciphertext: snapshot.ciphertext as string } };
}
function recordArray(input: unknown): unknown[] {
  if (!reflect(() => arrayIsArray(input)) || reflect(() => objectGetPrototypeOf(input)) !== arrayPrototype) fail();
  const lengthProperty = reflect(() => objectGetOwnPropertyDescriptor(input, 'length'));
  if (!lengthProperty || !objectHasOwn(lengthProperty, 'value')) fail();
  const length: unknown = lengthProperty.value;
  if (typeof length !== 'number' || !numberIsSafeInteger(length) || objectIs(length, -0) || length < 0) fail();
  if (length > MAX_RECORDS) fail('LIMIT_EXCEEDED');
  const keys = reflect(() => reflectOwnKeys(input as object));
  if (keys.length !== length + 1) fail();
  for (let i = 0; i < keys.length; i++) {
    if (typeof keys[i] !== 'string') fail();
  }
  const records: unknown[] = [];
  for (let index = 0; index < length; index++) {
    const key = reflectApply(numberToString, index, []) as string;
    const descriptor = reflect(() => objectGetOwnPropertyDescriptor(input, key));
    if (!descriptor || !objectHasOwn(descriptor, 'value')) fail();
    defineDataElement(records, index, descriptor.value);
  }
  return records;
}
function serializePrivateSnapshot(snapshot: PrivateSnapshotV1): string {
  const revStr = reflectApply(numberToString, snapshot.revision, []) as string;
  let out = '{"format":"p2p-offramp-private-records","version":1,"profileId":"' +
    snapshot.profileId + '","keyId":"' + snapshot.keyId + '","revision":' + revStr + ',"records":[';
  const recs = snapshot.records;
  for (let i = 0; i < recs.length; i++) {
    const rec = recs[i]!;
    if (i > 0) out += ',';
    const verStr = reflectApply(numberToString, rec.schemaVersion, []) as string;
    out += '{"id":"' + rec.id + '","kind":"' + rec.kind + '","schemaVersion":' + verStr + ',"payload":"' + rec.payload + '"}';
  }
  out += ']}';
  return out;
}
export function parsePrivateSnapshot(input: unknown): PrivateSnapshotV1 {
  const value = object(input, PRIVATE_SNAPSHOT_KEYS);
  const format = literal(value.format, 'p2p-offramp-private-records');
  const v = version(value.version);
  const profileId = id(value.profileId);
  const keyId = id(value.keyId);
  const revision = integer(value.revision, 0, MAX_REVISION);
  const records: PrivateRecordV1[] = [];
  // All permitted values serialize as ASCII without escaping. Bound the aggregate
  // size incrementally, before constructing a potentially enormous JSON string.
  let jsonBytes = SNAPSHOT_HEADER_FIXED_LEN + 64 + (reflectApply(numberToString, revision, []) as string).length;
  let previousId = '';
  const rawRecords = recordArray(value.records);
  for (let i = 0; i < rawRecords.length; i++) {
    const item = object(rawRecords[i], RECORD_KEYS);
    const recordId = id(item.id);
    if (recordId <= previousId) fail();
    const kind = item.kind;
    if (kind !== 'identity' && kind !== 'preference' && kind !== 'trade' && kind !== 'chat' && kind !== 'journal') fail();
    const schemaVersion = integer(item.schemaVersion, 1, 65535);
    if (typeof item.payload !== 'string') fail();
    const verLen = (reflectApply(numberToString, schemaVersion, []) as string).length;
    jsonBytes += RECORD_FIXED_LEN + 32 + kind.length + verLen + item.payload.length + (records.length ? 1 : 0);
    if (jsonBytes > MAX_SNAPSHOT_JSON_BYTES) fail('LIMIT_EXCEEDED');
    const payload = base64(item.payload, 0, MAX_PAYLOAD_BYTES);
    defineDataElement(records, records.length, { id: recordId, kind, schemaVersion, payload });
    previousId = recordId;
  }
  return { format, version: v, profileId, keyId, revision, records };
}
export function encodeSnapshot(input: PrivateSnapshotV1): Uint8Array {
  const snapshot = parsePrivateSnapshot(input);
  if (!utf8Encoder || !utf8EncoderEncode) fail();
  const json = reflectApply(utf8EncoderEncode, utf8Encoder, [serializePrivateSnapshot(snapshot)]) as Uint8Array;
  const jsonLen = reflectApply(typedArrayByteLengthGet, json, []) as number;
  if (jsonLen > MAX_SNAPSHOT_JSON_BYTES) fail('LIMIT_EXCEEDED');
  const size = mathCeil((jsonLen + 4) / SNAPSHOT_BLOCK_BYTES) * SNAPSHOT_BLOCK_BYTES;
  const bytes = new NativeUint8Array(size);
  bytes[0] = (jsonLen >>> 24) & 0xff;
  bytes[1] = (jsonLen >>> 16) & 0xff;
  bytes[2] = (jsonLen >>> 8) & 0xff;
  bytes[3] = jsonLen & 0xff;
  reflectApply(typedArraySet, bytes, [json, 4]);
  return bytes;
}
export function decodeSnapshot(bytes: Uint8Array): PrivateSnapshotV1 {
  let owned: Uint8Array;
  let byteLen: number;
  try {
    if (!isUint8ArrayLike(bytes)) fail();
    byteLen = reflectApply(typedArrayByteLengthGet, bytes, []) as number;
    if (byteLen < SNAPSHOT_BLOCK_BYTES || byteLen > MAX_SNAPSHOT_BYTES || byteLen % SNAPSHOT_BLOCK_BYTES !== 0) fail();
    owned = new NativeUint8Array(byteLen);
    reflectApply(typedArraySet, owned, [bytes]);
  } catch (err) {
    const code = getOwnValidationCode(err);
    if (code !== undefined) fail(code);
    fail();
  }
  const length = (owned[0]! * 0x1000000) + ((owned[1]! << 16) | (owned[2]! << 8) | owned[3]!);
  if (length > MAX_SNAPSHOT_JSON_BYTES || length > byteLen - 4 || length === 0) fail();
  for (let index = length + 4; index < byteLen; index++) if (owned[index] !== 0) fail();
  if (!utf8Decoder || !utf8DecoderDecode) fail();
  let text: string, parsed: unknown;
  try {
    const slice = reflectApply(typedArraySubarray, owned, [4, 4 + length]) as Uint8Array;
    text = reflectApply(utf8DecoderDecode, utf8Decoder, [slice]) as string;
    parsed = reflectApply(jsonParse, null, [text]) as unknown;
  } catch { fail(); }
  const snapshot = parsePrivateSnapshot(parsed);
  // Generated-v1 snapshots use exactly this serialization; reject duplicate JSON
  // keys, alternate ordering/whitespace and other ambiguous producer formats.
  if (serializePrivateSnapshot(snapshot) !== text) fail();
  return snapshot;
}
export function encodePassphrase(input: unknown): Uint8Array {
  if (typeof input !== 'string' || input.length > 1024) fail();
  for (let index = 0; index < input.length; index++) {
    const code = reflectApply(stringCharCodeAt, input, [index]) as number;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = reflectApply(stringCharCodeAt, input, [++index]) as number;
      if (!(next >= 0xdc00 && next <= 0xdfff)) fail();
    } else if (code >= 0xdc00 && code <= 0xdfff) fail();
  }
  if (!utf8Encoder || !utf8EncoderEncode) fail();
  const bytes = reflectApply(utf8EncoderEncode, utf8Encoder, [input]) as Uint8Array;
  const byteLen = reflectApply(typedArrayByteLengthGet, bytes, []) as number;
  if (byteLen < 12 || byteLen > 1024) fail();
  return bytes;
}
