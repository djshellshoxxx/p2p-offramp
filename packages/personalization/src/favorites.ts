/** One owned G02 preference, backed by native session leases and freshness CAS. */
import { MAX_REVISION, MAX_SAVED_REVIEWS, MAX_SAVED_REVIEW_BYTES, SAVED_REVIEW_FORMAT,
  type PrivateRecordV1, type Result, type VaultErrorCode, type VaultService, type VaultSession, type VaultSessionAuthority, type VaultSessionLease } from '../../schemas/index.ts';

export const REVIEW_FAVORITES_RECORD_ID = 'd7a6b5c4e3f291807060504030201082';
const FORMAT = 'p2p-offramp/saved-review-favorites/v1';
const LEGACY_SAVED_REVIEW_FORMAT = 'p2p-offramp/saved-review/v1';
const MAX_BYTES = 2048;

export type FavoriteVault = Pick<VaultService, 'list' | 'commit'> & VaultSessionAuthority;
export interface SavedReviewFavoriteList { readonly revision: number; readonly recordIds: readonly string[]; }
export interface SavedReviewFavoriteReceipt { readonly recordId: string; readonly favorite: boolean; readonly revision: number; readonly persisted: true; readonly sessionCurrent: boolean; }
export interface SavedReviewFavoriteOptions { readonly vault: FavoriteVault; readonly session: VaultSession; readonly isCurrent?: () => boolean; }
export interface SavedReviewFavorites {
  list(signal?: AbortSignal): Promise<Result<SavedReviewFavoriteList>>;
  set(recordId: string, favorite: boolean, expectedRevision: number, signal?: AbortSignal): Promise<Result<SavedReviewFavoriteReceipt>>;
  cancel(): void;
  dispose(): void;
}

const nativeApply = Reflect.apply;
const nativeCreate = Object.create;
const nativeDefineProperty = Object.defineProperty;
const nativeFreeze = Object.freeze;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeGetPrototypeOf = Object.getPrototypeOf;
const nativeHasOwn = Object.hasOwn;
const nativeObjectIs = Object.is;
const nativeIsArray = Array.isArray;
const nativeIsSafeInteger = Number.isSafeInteger;
const NativeUint8Array = Uint8Array;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringFromCharCode = String.fromCharCode;
const NativeSet = Set;
const setHas = Set.prototype.has;
const setAdd = Set.prototype.add;
const NativeWeakMap = WeakMap;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const NativeAbortController = AbortController;
const abortControllerAbort = AbortController.prototype.abort;
const abortControllerSignalGet = nativeGetOwnPropertyDescriptor(AbortController.prototype, 'signal')!.get!;
const aborted = nativeGetOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const listen = EventTarget.prototype.addEventListener;
const unlisten = EventTarget.prototype.removeEventListener;
const utf8Encoder = new TextEncoder();
const textEncoderEncode = TextEncoder.prototype.encode;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const textDecoderDecode = TextDecoder.prototype.decode;
const typedArrayProto = nativeGetPrototypeOf(Uint8Array.prototype) as object;
const typedArrayBufferGet = nativeGetOwnPropertyDescriptor(typedArrayProto, 'buffer')!.get!;
const typedArrayByteLengthGet = nativeGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get!;
const typedArrayFill = (typedArrayProto as { fill: (value: number) => Uint8Array }).fill;
const arrayBufferDetachedGet = nativeGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get;

const B64_ALPHABET = nativeFreeze([
  'A','B','C','D','E','F','G','H','I','J','K','L','M','N','O','P',
  'Q','R','S','T','U','V','W','X','Y','Z','a','b','c','d','e','f',
  'g','h','i','j','k','l','m','n','o','p','q','r','s','t','u','v',
  'w','x','y','z','0','1','2','3','4','5','6','7','8','9','-','_',
]);
const FAVORITES_PREFIX = '{"format":"' + FORMAT + '","recordIds":[';
const FAVORITES_SUFFIX = ']}';

const failureCodes = new NativeWeakMap<object, VaultErrorCode>();

function defineProp(target: object, key: PropertyKey, value: unknown): void {
  const desc = nativeCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  nativeDefineProperty(target, key, desc);
}

function ownData(input: unknown, key: PropertyKey): { readonly found: boolean; readonly value: unknown } {
  if (typeof input !== 'object' || input === null) return { found: false, value: undefined };
  const desc = nativeGetOwnPropertyDescriptor(input, key);
  if (desc === undefined || !nativeHasOwn(desc, 'value')) return { found: false, value: undefined };
  return { found: true, value: desc.value };
}

function readRequiredOption(options: object, key: PropertyKey): unknown {
  const desc = nativeGetOwnPropertyDescriptor(options, key);
  if (desc === undefined || !nativeHasOwn(desc, 'value')) stop('INVALID_INPUT');
  return desc.value;
}

function readOptionalOption(options: object, key: PropertyKey): unknown {
  const desc = nativeGetOwnPropertyDescriptor(options, key);
  if (desc === undefined) return undefined;
  if (!nativeHasOwn(desc, 'value')) stop('INVALID_INPUT');
  return desc.value;
}

function isVaultErrorCode(candidate: unknown): candidate is VaultErrorCode {
  switch (candidate) {
    case 'UNSUPPORTED_ENVIRONMENT':
    case 'UNSUPPORTED_VERSION':
    case 'INVALID_INPUT':
    case 'NOT_FOUND':
    case 'ALREADY_EXISTS':
    case 'AUTHENTICATION_FAILED':
    case 'LOCKED':
    case 'CONFLICT':
    case 'LIMIT_EXCEEDED':
    case 'REKEY_REQUIRED':
    case 'QUOTA_EXCEEDED':
    case 'STORAGE_UNAVAILABLE':
    case 'CANCELLED':
    case 'BUSY':
      return true;
    default:
      return false;
  }
}

function ownErrorCode(input: unknown, fallback: VaultErrorCode): VaultErrorCode {
  try {
    const prop = ownData(input, 'code');
    if (prop.found && isVaultErrorCode(prop.value)) return prop.value;
  } catch { /* Foreign reflection cannot invoke an accessor or replace the fixed result. */ }
  return fallback;
}

function failureCode(input: unknown, fallback: VaultErrorCode): VaultErrorCode {
  if (typeof input === 'object' && input !== null) {
    try {
      const branded = nativeApply(weakMapGet, failureCodes, [input]) as VaultErrorCode | undefined;
      if (branded !== undefined) return branded;
    } catch { /* Foreign exception tokens have no diagnostic authority. */ }
  }
  return fallback;
}

function stop(code: VaultErrorCode): never {
  const token = nativeCreate(null) as object;
  nativeApply(weakMapSet, failureCodes, [token, code]);
  throw token;
}

function wipeBytes(bytes: Uint8Array | undefined): void {
  if (bytes === undefined) return;
  try {
    if (arrayBufferDetachedGet !== undefined) {
      const buf = nativeApply(typedArrayBufferGet, bytes, []);
      try {
        if (nativeApply(arrayBufferDetachedGet, buf, []) === true) return;
      } catch { /* SharedArrayBuffer cannot be detached. */ }
    }
    nativeApply(typedArrayFill, bytes, [0]);
  } catch { /* Best-effort zeroization. */ }
}

const error = (code: VaultErrorCode): Result<never> => nativeFreeze({
  ok: false,
  error: nativeFreeze({ code, retryable: false, message: 'Saved review favorites are unavailable.' }),
});

function value<T>(result: Result<T>): T {
  let okField: { readonly found: boolean; readonly value: unknown };
  try { okField = ownData(result, 'ok'); } catch { return stop('STORAGE_UNAVAILABLE'); }
  if (!okField.found || typeof okField.value !== 'boolean') return stop('STORAGE_UNAVAILABLE');
  if (okField.value) {
    let valField: { readonly found: boolean; readonly value: unknown };
    try { valField = ownData(result, 'value'); } catch { return stop('STORAGE_UNAVAILABLE'); }
    if (!valField.found) return stop('STORAGE_UNAVAILABLE');
    return valField.value as T;
  }
  let nativeError: unknown;
  try {
    const errField = ownData(result, 'error');
    nativeError = errField.found ? errField.value : undefined;
  } catch { /* A native error wrapper has no accessor or diagnostic authority. */ }
  return stop(ownErrorCode(nativeError, 'STORAGE_UNAVAILABLE'));
}

function isHex32(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 32) return false;
  for (let i = 0; i < 32; i++) {
    const code = nativeApply(stringCharCodeAt, input, [i]);
    if (!((code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x66))) return false;
  }
  return true;
}

function isValidRevision(input: unknown): input is number {
  return typeof input === 'number' && nativeIsSafeInteger(input) && !nativeObjectIs(input, -0) && input >= 0 && input <= MAX_REVISION;
}

const id = (input: unknown): string => isHex32(input) ? input : stop('INVALID_INPUT');
const revision = (input: unknown): number => isValidRevision(input) ? input : stop('INVALID_INPUT');

function b64Val(code: number): number {
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 71;
  if (code >= 48 && code <= 57) return code + 4;
  if (code === 45) return 62;
  if (code === 95) return 63;
  return -1;
}

function encodeBase64urlStrict(bytes: Uint8Array): string {
  const len = nativeApply(typedArrayByteLengthGet, bytes, []) as number;
  let out = '';
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += B64_ALPHABET[(n >>> 18) & 63]! + B64_ALPHABET[(n >>> 12) & 63]! + B64_ALPHABET[(n >>> 6) & 63]! + B64_ALPHABET[n & 63]!;
  }
  const rem = len - i;
  if (rem === 1) {
    const n = bytes[i]!;
    out += B64_ALPHABET[(n >>> 2) & 63]! + B64_ALPHABET[(n << 4) & 63]!;
  } else if (rem === 2) {
    const n = (bytes[i]! << 8) | bytes[i + 1]!;
    out += B64_ALPHABET[(n >>> 10) & 63]! + B64_ALPHABET[(n >>> 4) & 63]! + B64_ALPHABET[(n << 2) & 63]!;
  }
  return out;
}

function decodeBase64urlStrict(input: unknown, minBytes: number, maxBytes: number): Uint8Array {
  if (typeof input !== 'string') return stop('UNSUPPORTED_VERSION');
  const len = input.length;
  const maxEncoded = ((maxBytes * 4) + 2) / 3 | 0;
  if (len > maxEncoded || (len & 3) === 1) return stop('UNSUPPORTED_VERSION');
  const fullQuads = len >>> 2;
  const rem = len & 3;
  const outLen = fullQuads * 3 + (rem === 0 ? 0 : rem - 1);
  if (outLen < minBytes || outLen > maxBytes) return stop('UNSUPPORTED_VERSION');
  const out = new NativeUint8Array(outLen);
  let pos = 0;
  let outPos = 0;
  for (let q = 0; q < fullQuads; q++) {
    const a = b64Val(nativeApply(stringCharCodeAt, input, [pos++]));
    const b = b64Val(nativeApply(stringCharCodeAt, input, [pos++]));
    const c = b64Val(nativeApply(stringCharCodeAt, input, [pos++]));
    const d = b64Val(nativeApply(stringCharCodeAt, input, [pos++]));
    if ((a | b | c | d) < 0) { wipeBytes(out); return stop('UNSUPPORTED_VERSION'); }
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    out[outPos++] = (n >>> 16) & 0xff;
    out[outPos++] = (n >>> 8) & 0xff;
    out[outPos++] = n & 0xff;
  }
  if (rem === 2) {
    const a = b64Val(nativeApply(stringCharCodeAt, input, [pos++]));
    const b = b64Val(nativeApply(stringCharCodeAt, input, [pos++]));
    if ((a | b) < 0 || (b & 0x0f) !== 0) { wipeBytes(out); return stop('UNSUPPORTED_VERSION'); }
    out[outPos++] = ((a << 2) | (b >>> 4)) & 0xff;
  } else if (rem === 3) {
    const a = b64Val(nativeApply(stringCharCodeAt, input, [pos++]));
    const b = b64Val(nativeApply(stringCharCodeAt, input, [pos++]));
    const c = b64Val(nativeApply(stringCharCodeAt, input, [pos++]));
    if ((a | b | c) < 0 || (c & 0x03) !== 0) { wipeBytes(out); return stop('UNSUPPORTED_VERSION'); }
    const n = (a << 12) | (b << 6) | c;
    out[outPos++] = (n >>> 10) & 0xff;
    out[outPos++] = (n >>> 2) & 0xff;
  }
  return out;
}

function encode(recordIds: readonly string[]): string {
  let json = FAVORITES_PREFIX;
  for (let i = 0; i < recordIds.length; i++) {
    if (i > 0) json += ',';
    json += '"' + id(recordIds[i]) + '"';
  }
  json += FAVORITES_SUFFIX;
  const bytes = nativeApply(textEncoderEncode, utf8Encoder, [json]) as Uint8Array;
  try { return encodeBase64urlStrict(bytes); } finally { wipeBytes(bytes); }
}

interface RowSnapshot {
  readonly id: string;
  readonly kind: unknown;
  readonly schemaVersion: unknown;
  readonly payload: unknown;
}

function findUniqueRow(rows: readonly PrivateRecordV1[], targetId: string, duplicateError: VaultErrorCode): RowSnapshot | undefined {
  if (!nativeIsArray(rows)) return stop('STORAGE_UNAVAILABLE');
  let found: RowSnapshot | undefined;
  for (let i = 0; i < rows.length; i++) {
    const elem = ownData(rows, '' + i);
    if (!elem.found) return stop('STORAGE_UNAVAILABLE');
    const row = elem.value;
    const idField = ownData(row, 'id');
    if (idField.found && idField.value === targetId) {
      if (found !== undefined) return stop(duplicateError);
      const kindField = ownData(row, 'kind');
      const verField = ownData(row, 'schemaVersion');
      const payField = ownData(row, 'payload');
      found = {
        id: targetId,
        kind: kindField.found ? kindField.value : undefined,
        schemaVersion: verField.found ? verField.value : undefined,
        payload: payField.found ? payField.value : undefined,
      };
    }
  }
  return found;
}

function favorites(rows: readonly PrivateRecordV1[]): readonly string[] {
  const row = findUniqueRow(rows, REVIEW_FAVORITES_RECORD_ID, 'UNSUPPORTED_VERSION');
  if (row === undefined) return nativeFreeze([]);
  if (row.kind !== 'preference' || row.schemaVersion !== 1 || typeof row.payload !== 'string') return stop('UNSUPPORTED_VERSION');
  const payload = row.payload;
  let bytes: Uint8Array | undefined;
  try {
    bytes = decodeBase64urlStrict(payload, 1, MAX_BYTES);
    const text = nativeApply(textDecoderDecode, utf8Decoder, [bytes]) as string;
    const prefixLen = FAVORITES_PREFIX.length;
    const suffixLen = FAVORITES_SUFFIX.length;
    if (text.length < prefixLen + suffixLen) return stop('UNSUPPORTED_VERSION');
    for (let i = 0; i < prefixLen; i++) {
      if (nativeApply(stringCharCodeAt, text, [i]) !== nativeApply(stringCharCodeAt, FAVORITES_PREFIX, [i])) {
        return stop('UNSUPPORTED_VERSION');
      }
    }
    const bodyEnd = text.length - suffixLen;
    for (let i = 0; i < suffixLen; i++) {
      if (nativeApply(stringCharCodeAt, text, [bodyEnd + i]) !== nativeApply(stringCharCodeAt, FAVORITES_SUFFIX, [i])) {
        return stop('UNSUPPORTED_VERSION');
      }
    }
    const ids: string[] = [];
    const seen = new NativeSet<string>();
    let count = 0;
    let cursor = prefixLen;
    if (cursor < bodyEnd) {
      for (;;) {
        if (count >= MAX_SAVED_REVIEWS || cursor + 34 > bodyEnd) return stop('UNSUPPORTED_VERSION');
        if (nativeApply(stringCharCodeAt, text, [cursor]) !== 0x22 || nativeApply(stringCharCodeAt, text, [cursor + 33]) !== 0x22) {
          return stop('UNSUPPORTED_VERSION');
        }
        let item = '';
        for (let k = 1; k <= 32; k++) {
          const code = nativeApply(stringCharCodeAt, text, [cursor + k]);
          if (!((code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x66))) return stop('UNSUPPORTED_VERSION');
          item += stringFromCharCode(code);
        }
        if (nativeApply(setHas, seen, [item])) return stop('UNSUPPORTED_VERSION');
        nativeApply(setAdd, seen, [item]);
        defineProp(ids, count++, item);
        cursor += 34;
        if (cursor === bodyEnd) break;
        if (nativeApply(stringCharCodeAt, text, [cursor]) !== 0x2c) return stop('UNSUPPORTED_VERSION');
        cursor++;
      }
    }
    if (encode(ids) !== payload) return stop('UNSUPPORTED_VERSION');
    return nativeFreeze(ids);
  } catch { return stop('UNSUPPORTED_VERSION'); }
  finally { wipeBytes(bytes); }
}

function isJsonWs(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function parseHex4(source: string, offset: number): number {
  let out = 0;
  for (let i = 0; i < 4; i++) {
    const c = nativeApply(stringCharCodeAt, source, [offset + i]);
    let digit = -1;
    if (c >= 48 && c <= 57) digit = c - 48;
    else if (c >= 65 && c <= 70) digit = c - 55;
    else if (c >= 97 && c <= 102) digit = c - 87;
    if (digit < 0) return -1;
    out = (out << 4) | digit;
  }
  return out;
}

function parseFlatStringJsonObject(source: string, maxKeys: number): { readonly obj: Record<string, string>; readonly keyCount: number } | null {
  const len = source.length;
  let pos = 0;
  const skipWs = (): void => { while (pos < len && isJsonWs(nativeApply(stringCharCodeAt, source, [pos]))) pos++; };
  const readStr = (allowEscape: boolean): string | null => {
    if (pos >= len || nativeApply(stringCharCodeAt, source, [pos++]) !== 0x22) return null;
    let out = '';
    while (pos < len) {
      const c = nativeApply(stringCharCodeAt, source, [pos++]);
      if (c === 0x22) return out;
      if (c < 0x20) return null;
      if (c === 0x5c) {
        if (!allowEscape || pos >= len) return null;
        const esc = nativeApply(stringCharCodeAt, source, [pos++]);
        if (esc === 0x22) out += '"';
        else if (esc === 0x5c) out += '\\';
        else if (esc === 0x2f) out += '/';
        else if (esc === 0x62) out += '\b';
        else if (esc === 0x66) out += '\f';
        else if (esc === 0x6e) out += '\n';
        else if (esc === 0x72) out += '\r';
        else if (esc === 0x74) out += '\t';
        else if (esc === 0x75) {
          if (pos + 4 > len) return null;
          const u = parseHex4(source, pos);
          if (u < 0) return null;
          pos += 4;
          out += stringFromCharCode(u);
        } else return null;
      } else {
        out += stringFromCharCode(c);
      }
    }
    return null;
  };
  skipWs();
  if (pos >= len || nativeApply(stringCharCodeAt, source, [pos++]) !== 0x7b) return null;
  const obj = nativeCreate(null) as Record<string, string>;
  let keyCount = 0;
  skipWs();
  if (pos < len && nativeApply(stringCharCodeAt, source, [pos]) === 0x7d) {
    pos++;
    skipWs();
    return pos === len ? { obj, keyCount } : null;
  }
  for (;;) {
    skipWs();
    const key = readStr(true);
    if (key === null || nativeHasOwn(obj, key) || ++keyCount > maxKeys) return null;
    skipWs();
    if (pos >= len || nativeApply(stringCharCodeAt, source, [pos++]) !== 0x3a) return null;
    skipWs();
    const val = readStr(true);
    if (val === null) return null;
    defineProp(obj, key, val);
    skipWs();
    if (pos >= len) return null;
    const sep = nativeApply(stringCharCodeAt, source, [pos++]);
    if (sep === 0x7d) break;
    if (sep !== 0x2c) return null;
  }
  skipWs();
  return pos === len ? { obj, keyCount } : null;
}

/** Equal to the Worker's strict saved-review compatibility reader; never upgrades the stored row. */
function savedTarget(row: RowSnapshot | undefined): boolean {
  if (row === undefined || row.kind !== 'trade' || row.schemaVersion !== 1 || typeof row.payload !== 'string') return false;
  const payload = row.payload;
  let bytes: Uint8Array | undefined;
  let terms: Uint8Array | undefined;
  try {
    // Try current canonical saved-terms-review/v1 envelope first.
    bytes = decodeBase64urlStrict(payload, 1, 4 * MAX_SAVED_REVIEW_BYTES);
    const text = nativeApply(textDecoderDecode, utf8Decoder, [bytes]) as string;
    const parsed = parseFlatStringJsonObject(text, 3);
    if (parsed === null) return false;
    const obj = parsed.obj;
    const format = obj.format;
    if (format === SAVED_REVIEW_FORMAT) {
      if (parsed.keyCount !== 3) return false;
      const source = obj.source;
      const encodedTerms = obj.terms;
      if ((source !== 'file' && source !== 'synthetic-sample') || typeof encodedTerms !== 'string') return false;
      terms = decodeBase64urlStrict(encodedTerms, 1, MAX_SAVED_REVIEW_BYTES);
      const canonicalJson = '{"format":"' + SAVED_REVIEW_FORMAT + '","source":"' + source + '","terms":"' + encodeBase64urlStrict(terms) + '"}';
      const canonicalBytes = nativeApply(textEncoderEncode, utf8Encoder, [canonicalJson]) as Uint8Array;
      let canonicalPayload: string;
      try { canonicalPayload = encodeBase64urlStrict(canonicalBytes); } finally { wipeBytes(canonicalBytes); }
      return canonicalPayload === payload;
    }
    if (format === LEGACY_SAVED_REVIEW_FORMAT) {
      if (parsed.keyCount !== 2) return false;
      const byteLen = nativeApply(typedArrayByteLengthGet, bytes, []) as number;
      if (byteLen > 100000) return false;
      const encodedBytes = obj.bytes;
      if (typeof encodedBytes !== 'string') return false;
      terms = decodeBase64urlStrict(encodedBytes, 1, MAX_SAVED_REVIEW_BYTES);
      return true;
    }
    return false;
  } catch { return false; }
  finally { wipeBytes(bytes); wipeBytes(terms); }
}

interface SessionSnapshot { readonly sessionId: string; readonly revision: number; }
interface Job { readonly controller: AbortController; readonly signal: AbortSignal; revision: number | undefined; durable: boolean; }

function abortJob(job: Job | undefined): void {
  if (job === undefined) return;
  try { nativeApply(abortControllerAbort, job.controller, []); } catch { /* Local abort never throws. */ }
}

class Favorites implements SavedReviewFavorites {
  readonly #vault: FavoriteVault;
  readonly #isCurrent: () => boolean;
  #lease: VaultSessionLease | undefined;
  #closed = false;
  #active: Job | undefined;
  constructor(options: SavedReviewFavoriteOptions) {
    if (typeof options !== 'object' || options === null) stop('INVALID_INPUT');
    const vault = readRequiredOption(options, 'vault') as FavoriteVault;
    const initialSession = readRequiredOption(options, 'session') as VaultSession;
    const rawIsCurrent = readOptionalOption(options, 'isCurrent');
    const isCurrent = rawIsCurrent === undefined ? (() => true) : rawIsCurrent;
    if (
      typeof isCurrent !== 'function' ||
      typeof vault !== 'object' ||
      vault === null ||
      typeof vault.captureSession !== 'function' ||
      typeof vault.list !== 'function' ||
      typeof vault.commit !== 'function'
    ) stop('INVALID_INPUT');
    this.#vault = vault;
    this.#isCurrent = isCurrent as () => boolean;
    const lease = value(this.#vault.captureSession(initialSession, () => this.dispose()));
    if (typeof lease !== 'object' || lease === null || typeof lease.current !== 'function' || typeof lease.dispose !== 'function') {
      this.#closed = true;
      stop('LOCKED');
    }
    this.#lease = lease;
    try { this.#current(); } catch (e) { this.dispose(); throw e; }
  }
  dispose(): void {
    this.#closed = true;
    abortJob(this.#active);
    const lease = this.#lease;
    this.#lease = undefined;
    try { lease?.dispose(); } catch { /* Local revocation is already permanent. */ }
  }
  cancel(): void { abortJob(this.#active); }
  #current(): SessionSnapshot {
    if (this.#closed || !this.#lease) return stop('LOCKED');
    const lease = this.#lease;
    let session: Readonly<VaultSession> | null = null;
    let live = false;
    try {
      session = lease.current();
      if (!this.#closed && typeof session === 'object' && session !== null) live = nativeApply(this.#isCurrent, undefined, []) === true;
    } catch { /* A callback has no diagnostic authority. */ }
    if (this.#closed || this.#lease !== lease || typeof session !== 'object' || session === null || !live) {
      this.dispose();
      return stop('LOCKED');
    }
    let sidField: { readonly found: boolean; readonly value: unknown };
    let revField: { readonly found: boolean; readonly value: unknown };
    try {
      sidField = ownData(session, 'sessionId');
      revField = ownData(session, 'revision');
    } catch {
      this.dispose();
      return stop('LOCKED');
    }
    if (!sidField.found || typeof sidField.value !== 'string' || sidField.value.length === 0 || !revField.found || !isValidRevision(revField.value)) {
      this.dispose();
      return stop('LOCKED');
    }
    return { sessionId: sidField.value, revision: revField.value };
  }
  #guard(job: Job): SessionSnapshot {
    if (this.#closed || this.#active !== job) return stop('LOCKED');
    if (nativeApply(aborted, job.signal, []) !== false) return stop('CANCELLED');
    const session = this.#current();
    if (this.#closed || this.#active !== job) return stop('LOCKED');
    if (nativeApply(aborted, job.signal, []) !== false) return stop('CANCELLED');
    if (job.revision !== undefined && session.revision !== job.revision) return stop('CONFLICT');
    return session;
  }
  async #run<T>(work: (job: Job) => Promise<T>, signal?: AbortSignal): Promise<Result<T>> {
    if (this.#active) return error('CONFLICT');
    if (this.#closed) return error('LOCKED');
    const controller = new NativeAbortController();
    const jobSignal = nativeApply(abortControllerSignalGet, controller, []) as AbortSignal;
    const job: Job = { controller, signal: jobSignal, revision: undefined, durable: false };
    this.#active = job;
    let listening = false;
    const cancel = (): void => { abortJob(job); };
    try {
      if (signal !== undefined) {
        let isAborted: boolean;
        try { isAborted = nativeApply(aborted, signal, []) !== false; } catch { return error('INVALID_INPUT'); }
        if (isAborted) return error('CANCELLED');
        const opts = nativeCreate(null) as AddEventListenerOptions;
        defineProp(opts, 'once', true);
        nativeApply(listen, signal, ['abort', cancel, opts]);
        listening = true;
      }
      this.#guard(job);
      const output = await work(job);
      if (!job.durable) this.#guard(job);
      return nativeFreeze({ ok: true as const, value: output });
    } catch (e) { return error(failureCode(e, 'STORAGE_UNAVAILABLE')); }
    finally {
      if (signal && listening) {
        try { nativeApply(unlisten, signal, ['abort', cancel]); } catch { /* Drain still releases admission. */ }
      }
      if (this.#active === job) this.#active = undefined;
    }
  }
  async #commit(
    sessionId: string,
    expectedRevision: number,
    writes: Parameters<FavoriteVault['commit']>[2],
    job: Job,
  ): Promise<number> {
    let guardFailure: VaultErrorCode | undefined;
    let result: Result<number>;
    try {
      result = await this.#vault.commit(sessionId, expectedRevision, writes, job.signal, () => {
        try { this.#guard(job); } catch (thrown) { guardFailure = failureCode(thrown, 'STORAGE_UNAVAILABLE'); throw thrown; }
      });
    } catch (thrown) {
      if (guardFailure) return stop(guardFailure);
      throw thrown;
    }
    let okField: { readonly found: boolean; readonly value: unknown };
    try { okField = ownData(result, 'ok'); } catch { return stop(guardFailure ?? 'STORAGE_UNAVAILABLE'); }
    if ((!okField.found || okField.value !== true) && guardFailure) return stop(guardFailure);
    return value(result);
  }
  async #read(job: Job, expectedRevision?: number): Promise<{ readonly revision: number; readonly rows: readonly PrivateRecordV1[]; readonly recordIds: readonly string[] }> {
    const session = this.#guard(job);
    const rev = session.revision;
    if (expectedRevision !== undefined && expectedRevision !== rev) return stop('CONFLICT');
    job.revision = rev;
    if (await this.#commit(session.sessionId, rev, [], job) !== rev) return stop('CONFLICT');
    this.#guard(job);
    const rows = value(await this.#vault.list(session.sessionId));
    this.#guard(job);
    const recordIds = favorites(rows);
    this.#guard(job);
    return { revision: rev, rows, recordIds };
  }
  list(signal?: AbortSignal): Promise<Result<SavedReviewFavoriteList>> {
    return this.#run(async job => {
      const stored = await this.#read(job);
      const session = this.#guard(job);
      if (await this.#commit(session.sessionId, stored.revision, [], job) !== stored.revision) return stop('CONFLICT');
      this.#guard(job);
      return nativeFreeze({ revision: stored.revision, recordIds: stored.recordIds });
    }, signal);
  }
  set(recordId: string, favorite: boolean, expectedRevision: number, signal?: AbortSignal): Promise<Result<SavedReviewFavoriteReceipt>> {
    return this.#run(async job => {
      id(recordId);
      revision(expectedRevision);
      if (typeof favorite !== 'boolean') return stop('INVALID_INPUT');
      const stored = await this.#read(job, expectedRevision);
      if (favorite) {
        const target = findUniqueRow(stored.rows, recordId, 'CONFLICT');
        if (!savedTarget(target)) return stop('NOT_FOUND');
      }
      const next: string[] = [];
      let count = 0;
      let present = false;
      for (let i = 0; i < stored.recordIds.length; i++) {
        const existing = stored.recordIds[i]!;
        if (existing === recordId) {
          present = true;
          if (favorite) defineProp(next, count++, existing);
        } else {
          defineProp(next, count++, existing);
        }
      }
      if (favorite && !present) defineProp(next, count++, recordId);
      if (count > MAX_SAVED_REVIEWS) return stop('LIMIT_EXCEEDED');
      if (expectedRevision >= MAX_REVISION) return stop('REKEY_REQUIRED');
      const session = this.#guard(job);
      const payload = encode(next);
      const committed = await this.#commit(session.sessionId, expectedRevision, [{ op: 'put', record: {
        id: REVIEW_FAVORITES_RECORD_ID, kind: 'preference', schemaVersion: 1, payload,
      } }], job);
      if (committed !== expectedRevision + 1) return stop('STORAGE_UNAVAILABLE');
      job.durable = true;
      job.revision = committed;
      let sessionCurrent = false;
      try { this.#guard(job); sessionCurrent = true; } catch { /* A durable scalar receipt survives lock/cancellation. */ }
      return nativeFreeze({ recordId, favorite, revision: committed, persisted: true, sessionCurrent });
    }, signal);
  }
}

export function createSavedReviewFavorites(options: SavedReviewFavoriteOptions): Result<SavedReviewFavorites> {
  try { return nativeFreeze({ ok: true, value: new Favorites(options) }); }
  catch (e) { return error(failureCode(e, 'INVALID_INPUT')); }
}

