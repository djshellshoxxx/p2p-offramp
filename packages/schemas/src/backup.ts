/** G03 portable encrypted backup. A checksum detects transport corruption, never authenticity or freshness. */
import { parseVaultEnvelope, ValidationError, type VaultEnvelopeV1 } from './vault.ts';
export const MAX_BACKUP_BYTES = 12 * 1024 * 1024;
export interface BackupV1 { format: 'p2p-offramp-backup'; version: 1; envelope: VaultEnvelopeV1; checksum: string; }
export interface RestoreReceipt { sourceProfileId: string; newProfileId: string; newKeyId: string; revision: 0; records: number; }

const NativeUint8Array = Uint8Array;
const NativeNumber = Number;
const NativeTextEncoder = typeof TextEncoder === 'function' ? TextEncoder : undefined;
const NativeTextDecoder = typeof TextDecoder === 'function' ? TextDecoder : undefined;

const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const arrayBufferIsView = ArrayBuffer.isView;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const numberIsSafeInteger = Number.isSafeInteger;
const numberToString = Number.prototype.toString;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;
const jsonParse = JSON.parse;
const uint8ArrayPrototype = NativeUint8Array.prototype;
const typedArrayPrototype = objectGetPrototypeOf(uint8ArrayPrototype) as object;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')!.get!;
const typedArraySet = (typedArrayPrototype as { set: (array: ArrayLike<number>, offset?: number) => void }).set;
const validationErrorPrototype = ValidationError.prototype;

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

const BACKUP_KEYS = objectFreeze(['format', 'version', 'envelope', 'checksum'] as const);

function hasKey(keys: readonly string[], candidate: string): boolean {
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] === candidate) return true;
  }
  return false;
}

function isLowerHex64(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 64) return false;
  for (let i = 0; i < 64; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66))) return false;
  }
  return true;
}

function hasPrototypeInChain(input: unknown, targetProto: object): boolean {
  if (typeof input !== 'object' || input === null) return false;
  let proto: unknown = objectGetPrototypeOf(input);
  for (let hop = 0; hop < 4 && proto !== null; hop++) {
    if (proto === targetProto) return true;
    proto = objectGetPrototypeOf(proto as object);
  }
  return false;
}

function serializeVaultEnvelope(envelope: VaultEnvelopeV1): string {
  const revStr = reflectApply(numberToString, envelope.revision, []) as string;
  const iterStr = reflectApply(numberToString, envelope.wrappedKey.iterations, []) as string;
  return '{"format":"' + envelope.format + '","version":1,"profileId":"' + envelope.profileId +
    '","keyId":"' + envelope.keyId + '","revision":' + revStr +
    ',"wrappedKey":{"kdf":"' + envelope.wrappedKey.kdf + '","iterations":' + iterStr +
    ',"salt":"' + envelope.wrappedKey.salt + '","cipher":"' + envelope.wrappedKey.cipher +
    '","nonce":"' + envelope.wrappedKey.nonce + '","ciphertext":"' + envelope.wrappedKey.ciphertext +
    '"},"snapshot":{"nonce":"' + envelope.snapshot.nonce + '","ciphertext":"' + envelope.snapshot.ciphertext + '"}}';
}

function serializeBackup(backup: BackupV1): string {
  return '{"format":"p2p-offramp-backup","version":1,"envelope":' +
    serializeVaultEnvelope(backup.envelope) + ',"checksum":"' + backup.checksum + '"}';
}

/** Only G03's object/string/integer JSON domain is permitted; duplicate decoded keys never survive parsing. */
class BackupJsonParser {
  private index = 0;
  private objects = 0;
  private readonly source: string;
  constructor(source: string) { this.source = source; }
  private fail(): never { throw new ValidationError(); }
  private whitespace(): void {
    while (this.index < this.source.length) {
      const c = reflectApply(stringCharCodeAt, this.source, [this.index]) as number;
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) this.index++;
      else break;
    }
  }
  private string(): string {
    const start = this.index++;
    for (;;) {
      if (this.index >= this.source.length) return this.fail();
      const c = reflectApply(stringCharCodeAt, this.source, [this.index++]) as number;
      if (c === 0x5c) {
        if (this.index >= this.source.length) return this.fail();
        this.index++;
      } else if (c === 0x22) {
        try {
          const slice = reflectApply(stringSlice, this.source, [start, this.index]) as string;
          return reflectApply(jsonParse, null, [slice]) as string;
        } catch { return this.fail(); }
      }
    }
  }
  private value(depth: number): unknown {
    if (depth > 8) return this.fail();
    this.whitespace();
    if (this.index >= this.source.length) return this.fail();
    const first = reflectApply(stringCharCodeAt, this.source, [this.index]) as number;
    if (first === 0x22) return this.string();
    if (first === 0x7b) {
      // Exact v1 wire data has four objects; reject amplification before allocating extra nodes.
      if (++this.objects > 4) return this.fail();
      this.index++; this.whitespace();
      const value: Record<string, unknown> = objectCreate(null) as Record<string, unknown>;
      let count = 0;
      if (this.index < this.source.length && (reflectApply(stringCharCodeAt, this.source, [this.index]) as number) === 0x7d) {
        this.index++; return value;
      }
      for (;;) {
        this.whitespace();
        if (this.index >= this.source.length || (reflectApply(stringCharCodeAt, this.source, [this.index]) as number) !== 0x22) return this.fail();
        const key = this.string();
        if (++count > 64 || objectHasOwn(value, key) || key === '__proto__' || key === 'constructor' || key === 'prototype') return this.fail();
        this.whitespace();
        if (this.index >= this.source.length || (reflectApply(stringCharCodeAt, this.source, [this.index++]) as number) !== 0x3a) return this.fail();
        value[key] = this.value(depth + 1); this.whitespace();
        if (this.index >= this.source.length) return this.fail();
        const separator = reflectApply(stringCharCodeAt, this.source, [this.index++]) as number;
        if (separator === 0x7d) return value;
        if (separator !== 0x2c) return this.fail();
      }
    }
    const start = this.index;
    while (this.index < this.source.length) {
      const c = reflectApply(stringCharCodeAt, this.source, [this.index]) as number;
      if (c >= 0x30 && c <= 0x39) this.index++;
      else break;
    }
    const digitLen = this.index - start;
    if (digitLen === 0 || digitLen > 16) return this.fail();
    if (digitLen > 1 && (reflectApply(stringCharCodeAt, this.source, [start]) as number) === 0x30) return this.fail();
    const encoded = reflectApply(stringSlice, this.source, [start, this.index]) as string;
    const parsed = NativeNumber(encoded);
    if (!numberIsSafeInteger(parsed) || objectIs(parsed, -0)) return this.fail();
    return parsed;
  }
  parse(): unknown {
    const value = this.value(0); this.whitespace();
    if (this.index !== this.source.length) return this.fail();
    return value;
  }
}
function exact(input: unknown, keys: readonly string[]): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || arrayIsArray(input)) throw new ValidationError();
    const proto: unknown = objectGetPrototypeOf(input);
    if (proto !== objectPrototype && proto !== null) throw new ValidationError();
    const actual = reflectOwnKeys(input);
    if (actual.length !== keys.length) throw new ValidationError();
    for (let i = 0; i < actual.length; i++) {
      const key = actual[i];
      if (typeof key !== 'string' || !hasKey(keys, key)) throw new ValidationError();
    }
    const output: Record<string, unknown> = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const descriptor = objectGetOwnPropertyDescriptor(input, key);
      if (!descriptor || !objectHasOwn(descriptor, 'value')) throw new ValidationError();
      output[key] = descriptor.value;
    }
    return output;
  } catch { throw new ValidationError(); }
}
export function parseBackup(input: unknown): BackupV1 {
  const value = exact(input, BACKUP_KEYS);
  if (value.format !== 'p2p-offramp-backup') throw new ValidationError();
  if (value.version !== 1) throw new ValidationError('UNSUPPORTED_VERSION');
  if (!isLowerHex64(value.checksum)) throw new ValidationError();
  return { format: 'p2p-offramp-backup', version: 1, envelope: parseVaultEnvelope(value.envelope), checksum: value.checksum };
}
export function canonicalEnvelopeBytes(input: unknown): Uint8Array<ArrayBuffer> {
  const envelope = parseVaultEnvelope(input);
  if (!utf8Encoder || !utf8EncoderEncode) throw new ValidationError();
  return reflectApply(utf8EncoderEncode, utf8Encoder, [serializeVaultEnvelope(envelope)]) as Uint8Array<ArrayBuffer>;
}
export function parseBackupBytes(input: Uint8Array): BackupV1 {
  let owned: Uint8Array<ArrayBuffer>;
  try {
    if (!hasPrototypeInChain(input, uint8ArrayPrototype) || !arrayBufferIsView(input) ||
        reflectApply(typedArrayTagGet, input, []) !== 'Uint8Array') {
      throw new ValidationError();
    }
    const length = reflectApply(typedArrayByteLengthGet, input, []) as number;
    if (length > MAX_BACKUP_BYTES) throw new ValidationError('LIMIT_EXCEEDED');
    owned = new NativeUint8Array(length);
    reflectApply(typedArraySet, owned, [input]);
  } catch (error) {
    let code: ValidationError['code'] = 'INVALID_INPUT';
    try {
      if (hasPrototypeInChain(error, validationErrorPrototype)) {
        const descriptor = objectGetOwnPropertyDescriptor(error, 'code');
        if (descriptor && objectHasOwn(descriptor, 'value') &&
            (descriptor.value === 'INVALID_INPUT' || descriptor.value === 'UNSUPPORTED_VERSION' || descriptor.value === 'LIMIT_EXCEEDED')) {
          code = descriptor.value;
        }
      }
    } catch { /* Foreign errors cannot replace a fixed schema refusal. */ }
    throw new ValidationError(code);
  }
  if (!utf8Decoder || !utf8DecoderDecode) throw new ValidationError();
  let parsed: unknown;
  try {
    const text = reflectApply(utf8DecoderDecode, utf8Decoder, [owned]) as string;
    parsed = new BackupJsonParser(text).parse();
  } catch { throw new ValidationError(); }
  return parseBackup(parsed);
}
export function encodeBackup(input: BackupV1): Uint8Array<ArrayBuffer> {
  const backup = parseBackup(input);
  if (!utf8Encoder || !utf8EncoderEncode) throw new ValidationError();
  const bytes = reflectApply(utf8EncoderEncode, utf8Encoder, [serializeBackup(backup)]) as Uint8Array<ArrayBuffer>;
  const byteLen = reflectApply(typedArrayByteLengthGet, bytes, []) as number;
  if (byteLen > MAX_BACKUP_BYTES) throw new ValidationError('LIMIT_EXCEEDED');
  return bytes;
}
