/** G26 allowlisted local diagnostics. No raw errors, vault access, network or upload API. */
import { revalidateRelease } from '../../security/release-context.ts';

const nativeCreate = Object.create;
const nativeDefineProperty = Object.defineProperty;
const nativeFreeze = Object.freeze;
const nativeGetPrototypeOf = Object.getPrototypeOf;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeHasOwn = Object.hasOwn;
const nativeObjectIs = Object.is;
const nativeOwnKeys = Reflect.ownKeys;
const nativeApply = Reflect.apply;
const nativeIsArray = Array.isArray;
const nativeArrayProto = Array.prototype;
const nativeObjectProto = Object.prototype;
const nativeIsSafeInteger = Number.isSafeInteger;
const nativeNumber = Number;
const nativeNumberToString = Number.prototype.toString;
const nativeString = String;
const nativeCharCodeAt = String.prototype.charCodeAt;
const nativeStringSlice = String.prototype.slice;
const nativeFromCharCode = String.fromCharCode;
const nativePadStart = String.prototype.padStart;
const nativeDateNow = Date.now;
const NativeSet = Set;
const setHas = Set.prototype.has;
const setAdd = Set.prototype.add;
const NativeWeakMap = WeakMap;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const NativeUint8Array = Uint8Array;
const typedArrayProto = nativeGetPrototypeOf(Uint8Array.prototype) as object;
const typedArrayByteLength = nativeGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get!;
const typedArrayToStringTag = nativeGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get!;
const typedArraySet = (typedArrayProto as { set: Uint8Array['set'] }).set;
const utf8Encoder = new TextEncoder();
const textEncoderEncode = TextEncoder.prototype.encode;
const NativeTypeError = TypeError;

export const DIAGNOSTIC_LIMITS = nativeFreeze({ events: 500, bytes: 1024 * 1024, ageSeconds: 7 * 86400 });
export const DIAGNOSTIC_MODULES = nativeFreeze(['runtime', 'vault', 'backup', 'trade-review', 'release', 'transport', 'wallet', 'chain', 'relay', 'diagnostics'] as const);
export const DIAGNOSTIC_OPERATIONS = nativeFreeze(['init', 'status', 'unlock', 'create', 'restore', 'listProfiles', 'lock', 'exportEncrypted', 'dispose', 'activity',
  'saveTermsReview', 'listTermsReviews', 'deleteTermsReview', 'listRecoveryReferences', 'verifyRelease', 'reviewTerms', 'readChain', 'connect', 'receiveMessage', 'collectDiagnostics', 'previewExport', 'clearDiagnostics'] as const);
export const DIAGNOSTIC_ERRORS = nativeFreeze(['INVALID_INPUT', 'UNSUPPORTED_ENVIRONMENT', 'UNSUPPORTED_VERSION', 'NOT_FOUND', 'AUTHENTICATION_FAILED', 'LOCKED', 'CONFLICT',
  'LIMIT_EXCEEDED', 'QUOTA_EXCEEDED', 'STORAGE_UNAVAILABLE', 'CANCELLED', 'BUSY', 'PROTOCOL_ERROR', 'TIMEOUT', 'UNSUPPORTED_PROVIDER', 'WRONG_CHAIN', 'UNAUTHORIZED',
  'USER_REJECTED', 'UNAVAILABLE', 'INTEGRITY_FAILURE', 'BROADCAST_UNKNOWN', 'EXPIRED', 'SIGNATURE_INVALID', 'KEY_UNTRUSTED', 'MANIFEST_EXPIRED', 'RELEASE_ROLLBACK',
  'ASSET_MISMATCH', 'MANIFEST_UNSUPPORTED', 'REDACTION_FAILED', 'REPORT_TOO_LARGE'] as const);
export const DIAGNOSTIC_ROUTES = nativeFreeze(['direct', 'verified-private', 'unknown', 'unsupported'] as const);
export const DIAGNOSTIC_CHAINS = nativeFreeze(['none', 'evm', 'solana'] as const);

export interface DiagnosticInput {
  readonly module: typeof DIAGNOSTIC_MODULES[number];
  readonly errorCode: typeof DIAGNOSTIC_ERRORS[number];
  readonly operation: typeof DIAGNOSTIC_OPERATIONS[number];
  readonly routeState: typeof DIAGNOSTIC_ROUTES[number];
  readonly chainNamespace: typeof DIAGNOSTIC_CHAINS[number];
}
export interface DiagnosticEvent extends DiagnosticInput {
  readonly v: 1;
  readonly timeBucket: string;
  readonly releaseId: string;
  readonly storageSchema: number;
}
export type DiagnosticWarning = 'DISCARDED_INVALID' | 'DISCARDED_EXPIRED' | 'CAP_REACHED';
export interface DiagnosticCollection {
  readonly configured: boolean;
  readonly events: readonly DiagnosticEvent[];
  readonly warnings: readonly DiagnosticWarning[];
}
export interface DiagnosticPreview {
  readonly bytes: Uint8Array;
  readonly rows: readonly { readonly event: number; readonly field: string; readonly value: string }[];
  readonly warnings: readonly DiagnosticWarning[];
}
export type DiagnosticErrorCode = 'RELEASE_UNAVAILABLE' | 'STORAGE_UNAVAILABLE' | 'REDACTION_FAILED' | 'REPORT_TOO_LARGE';
export type DiagnosticResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: { readonly code: DiagnosticErrorCode } };
/** Small trusted browser adapter. The fixed storage key is chosen by app composition, never imported event fields. */
export interface DiagnosticStorage { read(): string | null; write(value: string): void; clear(): void; }
export interface Diagnostics {
  record(input: DiagnosticInput): DiagnosticResult<void>;
  collectDiagnostics(): DiagnosticResult<DiagnosticCollection>;
  previewExport(snapshot: DiagnosticCollection, indexes: readonly number[]): DiagnosticResult<DiagnosticPreview>;
  /** Revalidates proof, selection and unchanged preview bytes immediately before the user downloads. */
  confirmExport(preview: DiagnosticPreview): DiagnosticResult<Uint8Array>;
  clearDiagnostics(): DiagnosticResult<void>;
}

const fields = nativeFreeze(['v', 'timeBucket', 'releaseId', 'module', 'errorCode', 'operation', 'routeState', 'chainNamespace', 'storageSchema'] as const);
const inputFields = nativeFreeze(['module', 'errorCode', 'operation', 'routeState', 'chainNamespace'] as const);
const ringFields = nativeFreeze(['v', 'events'] as const);
const optionRequired = nativeFreeze(['storage', 'storageSchema'] as const);
const optionOptional = nativeFreeze(['release', 'nowSeconds'] as const);

const success = <T>(value: T): DiagnosticResult<T> => nativeFreeze({ ok: true, value });
const failure = (code: DiagnosticErrorCode): DiagnosticResult<never> => nativeFreeze({ ok: false, error: nativeFreeze({ code }) });

const refusals = new NativeWeakMap<object, DiagnosticErrorCode>();
function stop(code: DiagnosticErrorCode = 'REDACTION_FAILED'): never {
  const token = nativeCreate(null) as object;
  nativeApply(weakMapSet, refusals, [token, code]);
  throw token;
}
function refusal(error: unknown): DiagnosticErrorCode | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  try {
    return nativeApply(weakMapGet, refusals, [error]) as DiagnosticErrorCode | undefined;
  } catch {
    return undefined;
  }
}

function defineIndex<T>(arr: T[], index: number, value: T): void {
  const desc = nativeCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  nativeDefineProperty(arr, index, desc);
}

function listContains(values: readonly string[], target: string): boolean {
  for (let i = 0; i < values.length; i++) if (values[i] === target) return true;
  return false;
}

function record(input: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || nativeIsArray(input)) return stop();
  const proto: unknown = nativeGetPrototypeOf(input);
  if (proto !== nativeObjectProto && proto !== null) return stop();
  const own = nativeOwnKeys(input);
  if (own.length < required.length || own.length > required.length + optional.length) return stop();
  const ownSet = new NativeSet<string>();
  for (let i = 0; i < own.length; i++) {
    const key = own[i];
    if (typeof key !== 'string' || (!listContains(required, key) && !listContains(optional, key)) || nativeApply(setHas, ownSet, [key])) return stop();
    nativeApply(setAdd, ownSet, [key]);
  }
  const copy: Record<string, unknown> = nativeCreate(null) as Record<string, unknown>;
  let matched = 0;
  for (let i = 0; i < required.length; i++) {
    const key = required[i]!;
    if (!nativeApply(setHas, ownSet, [key])) return stop();
    const d = nativeGetOwnPropertyDescriptor(input, key);
    if (!d || !nativeHasOwn(d, 'value') || !nativeHasOwn(d, 'enumerable') || d.enumerable !== true) return stop();
    copy[key] = d.value;
    matched++;
  }
  for (let i = 0; i < optional.length; i++) {
    const key = optional[i]!;
    if (!nativeApply(setHas, ownSet, [key])) continue;
    const d = nativeGetOwnPropertyDescriptor(input, key);
    if (!d || !nativeHasOwn(d, 'value') || !nativeHasOwn(d, 'enumerable') || d.enumerable !== true) return stop();
    copy[key] = d.value;
    matched++;
  }
  if (matched !== own.length) return stop();
  return copy;
}

function exact(input: unknown, keys: readonly string[]): Record<string, unknown> {
  return record(input, keys);
}

function boundedArrayItems(input: unknown, minLen: number, maxLen: number): unknown[] {
  if (!nativeIsArray(input) || nativeGetPrototypeOf(input) !== nativeArrayProto) return stop();
  const lenDesc = nativeGetOwnPropertyDescriptor(input, 'length');
  if (!lenDesc || !nativeHasOwn(lenDesc, 'value')) return stop();
  const length: unknown = lenDesc.value;
  if (typeof length !== 'number' || !nativeIsSafeInteger(length) || length < minLen || length > maxLen || nativeObjectIs(length, -0)) return stop();
  const own = nativeOwnKeys(input);
  if (own.length !== length + 1) return stop();
  const ownSet = new NativeSet<string>();
  for (let i = 0; i < own.length; i++) {
    const k = own[i];
    if (typeof k !== 'string' || nativeApply(setHas, ownSet, [k])) return stop();
    nativeApply(setAdd, ownSet, [k]);
  }
  if (!nativeApply(setHas, ownSet, ['length'])) return stop();
  const out: unknown[] = [];
  for (let i = 0; i < length; i++) {
    const key = nativeString(i);
    if (!nativeApply(setHas, ownSet, [key])) return stop();
    const d = nativeGetOwnPropertyDescriptor(input, key);
    if (!d || !nativeHasOwn(d, 'value') || !nativeHasOwn(d, 'enumerable') || d.enumerable !== true) return stop();
    defineIndex(out, i, d.value);
  }
  return out;
}

function oneOf<T extends string>(value: unknown, choices: readonly T[]): T {
  return typeof value === 'string' && listContains(choices, value) ? (value as T) : stop();
}

function inputSnapshot(value: unknown): DiagnosticInput {
  const raw = exact(value, inputFields);
  return nativeFreeze({
    module: oneOf(raw.module, DIAGNOSTIC_MODULES),
    errorCode: oneOf(raw.errorCode, DIAGNOSTIC_ERRORS),
    operation: oneOf(raw.operation, DIAGNOSTIC_OPERATIONS),
    routeState: oneOf(raw.routeState, DIAGNOSTIC_ROUTES),
    chainNamespace: oneOf(raw.chainNamespace, DIAGNOSTIC_CHAINS),
  });
}

function isDigit(c: number): boolean { return c >= 48 && c <= 57; }
function hexNibble(c: number): number {
  if (isDigit(c)) return c - 48;
  if (c >= 97 && c <= 102) return c - 87;
  if (c >= 65 && c <= 70) return c - 55;
  return -1;
}

function pad2(n: number): string {
  const s = nativeApply(nativeNumberToString, n, []);
  return s.length < 2 ? `0${s}` : s;
}
function pad4(n: number): string {
  return nativeApply(nativePadStart, nativeApply(nativeNumberToString, n, []), [4, '0']);
}

/** Pure Gregorian UTC hour-bucket parser (`YYYY-MM-DDTHH:00:00.000Z` -> epoch seconds), zero Date/RegExp dependency. */
function parseUtcHourBucket(value: unknown): number | null {
  if (typeof value !== 'string' || value.length !== 24) return null;
  if (
    nativeApply(nativeCharCodeAt, value, [4]) !== 45 ||
    nativeApply(nativeCharCodeAt, value, [7]) !== 45 ||
    nativeApply(nativeCharCodeAt, value, [10]) !== 84 ||
    nativeApply(nativeStringSlice, value, [13, 24]) !== ':00:00.000Z'
  ) return null;
  const d0 = nativeApply(nativeCharCodeAt, value, [0]) - 48;
  const d1 = nativeApply(nativeCharCodeAt, value, [1]) - 48;
  const d2 = nativeApply(nativeCharCodeAt, value, [2]) - 48;
  const d3 = nativeApply(nativeCharCodeAt, value, [3]) - 48;
  const m0 = nativeApply(nativeCharCodeAt, value, [5]) - 48;
  const m1 = nativeApply(nativeCharCodeAt, value, [6]) - 48;
  const day0 = nativeApply(nativeCharCodeAt, value, [8]) - 48;
  const day1 = nativeApply(nativeCharCodeAt, value, [9]) - 48;
  const h0 = nativeApply(nativeCharCodeAt, value, [11]) - 48;
  const h1 = nativeApply(nativeCharCodeAt, value, [12]) - 48;
  if (
    d0 < 0 || d0 > 9 || d1 < 0 || d1 > 9 || d2 < 0 || d2 > 9 || d3 < 0 || d3 > 9 ||
    m0 < 0 || m0 > 9 || m1 < 0 || m1 > 9 || day0 < 0 || day0 > 9 || day1 < 0 || day1 > 9 ||
    h0 < 0 || h0 > 9 || h1 < 0 || h1 > 9
  ) return null;
  const year = d0 * 1000 + d1 * 100 + d2 * 10 + d3;
  const month = m0 * 10 + m1;
  const day = day0 * 10 + day1;
  const hour = h0 * 10 + h1;
  if (year < 1970 || year > 9999 || month < 1 || month > 12 || hour > 23) return null;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 ? (isLeap ? 29 : 28) : (month === 4 || month === 6 || month === 9 || month === 11) ? 30 : 31;
  if (day < 1 || day > maxDay) return null;
  const y = month <= 2 ? year - 1 : year;
  const era = (y - (y % 400)) / 400;
  const yoe = y - era * 400;
  const adjMonth = month + (month > 2 ? -3 : 9);
  const doyNum = 153 * adjMonth + 2;
  const doy = (doyNum - (doyNum % 5)) / 5 + day - 1;
  const doe = yoe * 365 + (yoe - (yoe % 4)) / 4 - (yoe - (yoe % 100)) / 100 + doy;
  const days = era * 146097 + doe - 719468;
  return days * 86400 + hour * 3600;
}

/** Pure Gregorian UTC hour-bucket formatter (`0..253402300799` -> `YYYY-MM-DDTHH:00:00.000Z`), zero Date dependency. */
function formatUtcHourBucket(epochSeconds: number): string {
  const floored = epochSeconds - (epochSeconds % 3600);
  const remDay = floored % 86400;
  const hour = remDay / 3600;
  const days = (floored - remDay) / 86400;
  const z = days + 719468;
  const era = (z - (z % 146097)) / 146097;
  const doe = z - era * 146097;
  const yoeNum = doe - (doe - (doe % 1460)) / 1460 + (doe - (doe % 36524)) / 36524 - (doe - (doe % 146096)) / 146096;
  const yoe = (yoeNum - (yoeNum % 365)) / 365;
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + (yoe - (yoe % 4)) / 4 - (yoe - (yoe % 100)) / 100);
  const mpNum = 5 * doy + 2;
  const mp = (mpNum - (mpNum % 153)) / 153;
  const dayNum = 153 * mp + 2;
  const day = doy - (dayNum - (dayNum % 5)) / 5 + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  const year = month <= 2 ? y + 1 : y;
  return `${pad4(year)}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:00:00.000Z`;
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const c = nativeApply(nativeCharCodeAt, value, [i]);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < value.length) {
      const next = nativeApply(nativeCharCodeAt, value, [i + 1]);
      if (next >= 0xdc00 && next <= 0xdfff) { i++; bytes += 4; }
      else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

function escapeJsonString(value: string): string {
  let out = '"';
  let chunkStart = 0;
  for (let i = 0; i < value.length; i++) {
    const c = nativeApply(nativeCharCodeAt, value, [i]);
    let esc: string | null = null;
    if (c === 0x22) esc = '\\"';
    else if (c === 0x5c) esc = '\\\\';
    else if (c === 0x08) esc = '\\b';
    else if (c === 0x0c) esc = '\\f';
    else if (c === 0x0a) esc = '\\n';
    else if (c === 0x0d) esc = '\\r';
    else if (c === 0x09) esc = '\\t';
    else if (c < 0x20 || (c >= 0xd800 && c <= 0xdfff)) {
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < value.length) {
        const next = nativeApply(nativeCharCodeAt, value, [i + 1]);
        if (next >= 0xdc00 && next <= 0xdfff) { i++; continue; }
      }
      esc = `\\u${nativeApply(nativePadStart, nativeApply(nativeNumberToString, c, [16]), [4, '0'])}`;
    }
    if (esc !== null) {
      if (i > chunkStart) out += nativeApply(nativeStringSlice, value, [chunkStart, i]);
      out += esc;
      chunkStart = i + 1;
    }
  }
  if (value.length > chunkStart) out += nativeApply(nativeStringSlice, value, [chunkStart, value.length]);
  return `${out}"`;
}

/** Deterministic canonical JSON serializers — never invoke JSON.stringify or Object.prototype.toJSON. */
function serializeEventCompact(event: DiagnosticEvent): string {
  const schemaText = nativeApply(nativeNumberToString, event.storageSchema, []);
  return `{"v":1,"timeBucket":${escapeJsonString(event.timeBucket)},"releaseId":${escapeJsonString(event.releaseId)},"module":${escapeJsonString(event.module)},"errorCode":${escapeJsonString(event.errorCode)},"operation":${escapeJsonString(event.operation)},"routeState":${escapeJsonString(event.routeState)},"chainNamespace":${escapeJsonString(event.chainNamespace)},"storageSchema":${schemaText}}`;
}

function serializeRing(events: readonly DiagnosticEvent[]): string {
  if (events.length === 0) return '{"v":1,"events":[]}';
  let body = '{"v":1,"events":[';
  for (let i = 0; i < events.length; i++) {
    if (i > 0) body += ',';
    body += serializeEventCompact(events[i]!);
  }
  return `${body}]}`;
}

function serializePrettyEvents(events: readonly DiagnosticEvent[]): string {
  if (events.length === 0) return '[]';
  let out = '[\n';
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    const schemaText = nativeApply(nativeNumberToString, e.storageSchema, []);
    if (i > 0) out += ',\n';
    out += '  {\n';
    out += '    "v": 1,\n';
    out += `    "timeBucket": ${escapeJsonString(e.timeBucket)},\n`;
    out += `    "releaseId": ${escapeJsonString(e.releaseId)},\n`;
    out += `    "module": ${escapeJsonString(e.module)},\n`;
    out += `    "errorCode": ${escapeJsonString(e.errorCode)},\n`;
    out += `    "operation": ${escapeJsonString(e.operation)},\n`;
    out += `    "routeState": ${escapeJsonString(e.routeState)},\n`;
    out += `    "chainNamespace": ${escapeJsonString(e.chainNamespace)},\n`;
    out += `    "storageSchema": ${schemaText}\n`;
    out += '  }';
  }
  return `${out}\n]`;
}

/** Bounded strict JSON parser for stored diagnostic rings — immune to JSON.parse / Array.prototype tampering. */
function parseRingJson(source: string): unknown {
  const srcLen = source.length;
  if (srcLen === 0 || nativeApply(nativeCharCodeAt, source, [0]) === 0xfeff) return stop();
  let index = 0;
  let nodes = 0;
  const skipWs = (): void => {
    while (index < srcLen) {
      const c = nativeApply(nativeCharCodeAt, source, [index]);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) index++;
      else break;
    }
  };
  const parseString = (): string => {
    if (index >= srcLen || nativeApply(nativeCharCodeAt, source, [index]) !== 0x22) return stop();
    index++;
    let result = '';
    let chunkStart = index;
    while (index < srcLen) {
      const c = nativeApply(nativeCharCodeAt, source, [index]);
      if (c < 0x20) return stop();
      if (c === 0x22) {
        if (index > chunkStart) result += nativeApply(nativeStringSlice, source, [chunkStart, index]);
        index++;
        return result;
      }
      if (c === 0x5c) {
        if (index > chunkStart) result += nativeApply(nativeStringSlice, source, [chunkStart, index]);
        index++;
        if (index >= srcLen) return stop();
        const esc = nativeApply(nativeCharCodeAt, source, [index++]);
        if (esc === 0x22) result += '"';
        else if (esc === 0x5c) result += '\\';
        else if (esc === 0x2f) result += '/';
        else if (esc === 0x62) result += '\b';
        else if (esc === 0x66) result += '\f';
        else if (esc === 0x6e) result += '\n';
        else if (esc === 0x72) result += '\r';
        else if (esc === 0x74) result += '\t';
        else if (esc === 0x75) {
          if (index + 4 > srcLen) return stop();
          const h0 = hexNibble(nativeApply(nativeCharCodeAt, source, [index]));
          const h1 = hexNibble(nativeApply(nativeCharCodeAt, source, [index + 1]));
          const h2 = hexNibble(nativeApply(nativeCharCodeAt, source, [index + 2]));
          const h3 = hexNibble(nativeApply(nativeCharCodeAt, source, [index + 3]));
          if (h0 < 0 || h1 < 0 || h2 < 0 || h3 < 0) return stop();
          result += nativeFromCharCode((h0 << 12) | (h1 << 8) | (h2 << 4) | h3);
          index += 4;
        } else {
          return stop();
        }
        chunkStart = index;
        continue;
      }
      index++;
    }
    return stop();
  };
  const parseLiteral = (word: string, value: unknown): unknown => {
    if (index + word.length > srcLen) return stop();
    for (let i = 0; i < word.length; i++) {
      if (nativeApply(nativeCharCodeAt, source, [index + i]) !== nativeApply(nativeCharCodeAt, word, [i])) return stop();
    }
    index += word.length;
    return value;
  };
  const parseValue = (depth: number): unknown => {
    if (depth > 4 || ++nodes > 50_000) return stop();
    skipWs();
    if (index >= srcLen) return stop();
    const c = nativeApply(nativeCharCodeAt, source, [index]);
    if (c === 0x22) return parseString();
    if (c === 0x74) return parseLiteral('true', true);
    if (c === 0x66) return parseLiteral('false', false);
    if (c === 0x6e) return parseLiteral('null', null);
    if (c === 0x5b) {
      index++;
      skipWs();
      const items: unknown[] = [];
      if (index < srcLen && nativeApply(nativeCharCodeAt, source, [index]) === 0x5d) { index++; return items; }
      let count = 0;
      for (;;) {
        if (count >= DIAGNOSTIC_LIMITS.events) return stop();
        defineIndex(items, count++, parseValue(depth + 1));
        skipWs();
        if (index >= srcLen) return stop();
        const sep = nativeApply(nativeCharCodeAt, source, [index++]);
        if (sep === 0x5d) return items;
        if (sep !== 0x2c) return stop();
      }
    }
    if (c === 0x7b) {
      index++;
      skipWs();
      const obj: Record<string, unknown> = nativeCreate(null) as Record<string, unknown>;
      if (index < srcLen && nativeApply(nativeCharCodeAt, source, [index]) === 0x7d) { index++; return obj; }
      for (let count = 0; ; count++) {
        skipWs();
        if (index >= srcLen || nativeApply(nativeCharCodeAt, source, [index]) !== 0x22 || count >= 32) return stop();
        const key = parseString();
        if (nativeHasOwn(obj, key) || key === '__proto__' || key === 'constructor' || key === 'prototype') return stop();
        skipWs();
        if (index >= srcLen || nativeApply(nativeCharCodeAt, source, [index++]) !== 0x3a) return stop();
        obj[key] = parseValue(depth + 1);
        skipWs();
        if (index >= srcLen) return stop();
        const sep = nativeApply(nativeCharCodeAt, source, [index++]);
        if (sep === 0x7d) return obj;
        if (sep !== 0x2c) return stop();
      }
    }
    const start = index;
    while (index < srcLen && isDigit(nativeApply(nativeCharCodeAt, source, [index]))) index++;
    const numLen = index - start;
    if (numLen === 0 || numLen > 16) return stop();
    if (numLen > 1 && nativeApply(nativeCharCodeAt, source, [start]) === 48) return stop();
    const parsedNum = nativeNumber(nativeApply(nativeStringSlice, source, [start, index]));
    if (!nativeIsSafeInteger(parsedNum)) return stop();
    return parsedNum;
  };
  const root = parseValue(0);
  skipWs();
  if (index !== srcLen) return stop();
  return root;
}

function isUint8Array(value: unknown): value is Uint8Array {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return nativeApply(typedArrayToStringTag, value, []) === 'Uint8Array';
  } catch {
    return false;
  }
}

function cloneBytes(src: Uint8Array): Uint8Array {
  const len = nativeApply(typedArrayByteLength, src, []) as number;
  const copy = new NativeUint8Array(len);
  nativeApply(typedArraySet, copy, [src]);
  return copy;
}

function sameBytes(a: Uint8Array, b: unknown): boolean {
  if (!isUint8Array(b)) return false;
  const lenA = nativeApply(typedArrayByteLength, a, []) as number;
  const lenB = nativeApply(typedArrayByteLength, b, []) as number;
  if (lenA !== lenB) return false;
  for (let i = 0; i < lenA; i++) if (a[i] !== b[i]) return false;
  return true;
}

function encodeUtf8(text: string): Uint8Array {
  return nativeApply(textEncoderEncode, utf8Encoder, [text]) as Uint8Array;
}

function fieldValueString(event: DiagnosticEvent, field: typeof fields[number]): string {
  if (field === 'v') return '1';
  if (field === 'storageSchema') return nativeApply(nativeNumberToString, event.storageSchema, []);
  return event[field];
}

/** Release is an actual live G15 verifier result value, not a manifest or JSON projection. */
export function createDiagnostics(options: { readonly storage: DiagnosticStorage; readonly release?: unknown; readonly storageSchema: number; readonly nowSeconds?: () => number }): Diagnostics {
  let rawOptions: Record<string, unknown>;
  let storage: DiagnosticStorage;
  let providedClock: unknown;
  try {
    rawOptions = record(options, optionRequired, optionOptional);
    storage = rawOptions.storage as DiagnosticStorage;
    if (typeof storage !== 'object' || storage === null) throw new NativeTypeError('Invalid diagnostics options.');
    providedClock = rawOptions.nowSeconds;
    if (providedClock !== undefined && typeof providedClock !== 'function') throw new NativeTypeError('Invalid diagnostics options.');
  } catch {
    throw new NativeTypeError('Invalid diagnostics options.');
  }
  const release = rawOptions.release;
  const schema = rawOptions.storageSchema as number;
  const clock: () => number = providedClock !== undefined
    ? (providedClock as () => number)
    : () => {
      const ms = nativeDateNow();
      if (ms < 0) return -1;
      return (ms - (ms % 1000)) / 1000;
    };

  let epoch = 0;
  let highWater = 0;
  const snapshots = new NativeWeakMap<object, { readonly epoch: number; readonly serialized: string }>();
  const previews = new NativeWeakMap<object, { readonly epoch: number; readonly snapshot: DiagnosticCollection; readonly indexes: readonly number[]; readonly bytes: Uint8Array }>();

  function guarded<T>(work: () => T): DiagnosticResult<T> {
    try {
      return success(work());
    } catch (error) {
      const code = refusal(error);
      if (code === 'RELEASE_UNAVAILABLE') {
        try { clearRing(); } catch { return failure('STORAGE_UNAVAILABLE'); }
      }
      if (code) return failure(code);
      return failure('REDACTION_FAILED');
    }
  }

  /** Invalidate all prior selections even when local removal fails; never claim that failed erase succeeded. */
  function clearRing(): void {
    epoch++;
    try { storage.clear(); } catch { return stop('STORAGE_UNAVAILABLE'); }
  }

  function context(): { readonly releaseId: string; readonly now: number } {
    const verified = revalidateRelease(release);
    if (
      !verified.ok ||
      typeof schema !== 'number' ||
      !nativeIsSafeInteger(schema) ||
      nativeObjectIs(schema, -0) ||
      schema < verified.value.manifest.minStorageSchema ||
      schema > verified.value.manifest.maxStorageSchema
    ) return stop('RELEASE_UNAVAILABLE');
    let now: number;
    try { now = clock(); } catch { return stop(); }
    if (typeof now !== 'number' || !nativeIsSafeInteger(now) || nativeObjectIs(now, -0) || now < 0 || now > 253402300799) return stop();
    if (now > highWater) highWater = now;
    else now = highWater;
    if (now < verified.value.manifest.createdAt || now >= verified.value.manifest.expiresAt) return stop('RELEASE_UNAVAILABLE');
    return { releaseId: verified.value.manifest.releaseId, now };
  }

  function write(events: readonly DiagnosticEvent[]): string {
    const text = serializeRing(events);
    if (utf8ByteLength(text) > DIAGNOSTIC_LIMITS.bytes) return stop('REPORT_TOO_LARGE');
    try { storage.write(text); } catch { return stop('STORAGE_UNAVAILABLE'); }
    return text;
  }

  function read(ctx: { readonly releaseId: string; readonly now: number }): { events: DiagnosticEvent[]; warnings: DiagnosticWarning[]; serialized: string } {
    const readEpoch = epoch;
    let text: string | null;
    try { text = storage.read(); } catch { return stop('STORAGE_UNAVAILABLE'); }
    if (epoch !== readEpoch) return stop();
    let candidates: unknown[] = [];
    let dirty = false;
    const warnings: DiagnosticWarning[] = [];
    const seenWarnings = new NativeSet<DiagnosticWarning>();
    const addWarning = (w: DiagnosticWarning): void => {
      if (!nativeApply(setHas, seenWarnings, [w])) {
        nativeApply(setAdd, seenWarnings, [w]);
        defineIndex(warnings, warnings.length, w);
      }
    };

    if (text !== null) {
      try {
        if (typeof text !== 'string' || text.length > DIAGNOSTIC_LIMITS.bytes || utf8ByteLength(text) > DIAGNOSTIC_LIMITS.bytes) return stop();
        const raw = exact(parseRingJson(text), ringFields);
        if (raw.v !== 1) return stop();
        candidates = boundedArrayItems(raw.events, 0, DIAGNOSTIC_LIMITS.events);
      } catch {
        dirty = true;
        addWarning('DISCARDED_INVALID');
      }
    }

    const events: DiagnosticEvent[] = [];
    let eventCount = 0;
    for (let i = 0; i < candidates.length; i++) {
      try {
        const raw = exact(candidates[i], fields);
        if (raw.v !== 1 || raw.releaseId !== ctx.releaseId || raw.storageSchema !== schema) return stop();
        const time = parseUtcHourBucket(raw.timeBucket);
        if (time === null) return stop();
        if (time > ctx.now || ctx.now - time >= DIAGNOSTIC_LIMITS.ageSeconds) {
          addWarning('DISCARDED_EXPIRED');
          dirty = true;
          continue;
        }
        const ev: DiagnosticEvent = nativeFreeze({
          v: 1,
          timeBucket: raw.timeBucket as string,
          releaseId: ctx.releaseId,
          module: oneOf(raw.module, DIAGNOSTIC_MODULES),
          errorCode: oneOf(raw.errorCode, DIAGNOSTIC_ERRORS),
          operation: oneOf(raw.operation, DIAGNOSTIC_OPERATIONS),
          routeState: oneOf(raw.routeState, DIAGNOSTIC_ROUTES),
          chainNamespace: oneOf(raw.chainNamespace, DIAGNOSTIC_CHAINS),
          storageSchema: schema,
        });
        defineIndex(events, eventCount++, ev);
      } catch {
        dirty = true;
        addWarning('DISCARDED_INVALID');
      }
    }

    const serialized = dirty ? write(events) : serializeRing(events);
    if (eventCount === DIAGNOSTIC_LIMITS.events) addWarning('CAP_REACHED');
    return { events, warnings, serialized };
  }

  function checkedSnapshot(snapshot: DiagnosticCollection): DiagnosticCollection {
    const ctx = context();
    if (typeof snapshot !== 'object' || snapshot === null) return stop();
    const saved = nativeApply(weakMapGet, snapshots, [snapshot]) as { readonly epoch: number; readonly serialized: string } | undefined;
    if (!saved || saved.epoch !== epoch) return stop();
    const current = read(ctx);
    context();
    if (saved.epoch !== epoch || current.serialized !== saved.serialized) return stop();
    return snapshot;
  }

  const service: Diagnostics = nativeFreeze({
    record(value: DiagnosticInput) {
      return guarded(() => {
        context();
        const input = inputSnapshot(value);
        const ctx = context();
        const startEpoch = epoch;
        const ring = read(ctx);
        const timeBucket = formatUtcHourBucket(ctx.now);
        const nextEvent: DiagnosticEvent = nativeFreeze({
          v: 1,
          timeBucket,
          releaseId: ctx.releaseId,
          module: input.module,
          errorCode: input.errorCode,
          operation: input.operation,
          routeState: input.routeState,
          chainNamespace: input.chainNamespace,
          storageSchema: schema,
        });
        const combined: DiagnosticEvent[] = [];
        for (let i = 0; i < ring.events.length; i++) defineIndex(combined, i, ring.events[i]!);
        defineIndex(combined, ring.events.length, nextEvent);
        let start = combined.length > DIAGNOSTIC_LIMITS.events ? combined.length - DIAGNOSTIC_LIMITS.events : 0;
        let trimmed: DiagnosticEvent[] = [];
        for (;;) {
          trimmed = [];
          for (let i = start; i < combined.length; i++) defineIndex(trimmed, i - start, combined[i]!);
          if (trimmed.length === 0 || utf8ByteLength(serializeRing(trimmed)) <= DIAGNOSTIC_LIMITS.bytes) break;
          start++;
        }
        context();
        if (epoch !== startEpoch) return stop();
        const writeEpoch = ++epoch;
        write(trimmed);
        context();
        if (epoch !== writeEpoch) return stop();
      });
    },
    collectDiagnostics() {
      return guarded(() => {
        try {
          const ctx = context();
          const startEpoch = epoch;
          const ring = read(ctx);
          context();
          if (epoch !== startEpoch) return stop();
          const snapshot: DiagnosticCollection = nativeFreeze({
            configured: true,
            events: nativeFreeze(ring.events),
            warnings: nativeFreeze(ring.warnings),
          });
          nativeApply(weakMapSet, snapshots, [snapshot, nativeFreeze({ epoch, serialized: ring.serialized })]);
          return snapshot;
        } catch (error) {
          if (refusal(error) === 'RELEASE_UNAVAILABLE') {
            // An unauthenticated/expired context cannot retain or present earlier release metadata.
            // This ring is disposable, never a recovery/audit record; no vault data is touched.
            clearRing();
            return nativeFreeze({ configured: false, events: nativeFreeze([]), warnings: nativeFreeze([]) });
          }
          throw error;
        }
      });
    },
    previewExport(snapshot: DiagnosticCollection, selection: readonly number[]) {
      return guarded(() => {
        const startEpoch = epoch;
        checkedSnapshot(snapshot);
        if (epoch !== startEpoch) return stop();
        const rawIndexes = boundedArrayItems(selection, 1, DIAGNOSTIC_LIMITS.events);
        context();
        if (epoch !== startEpoch) return stop();
        const indexes: number[] = [];
        const seenIndexes = new NativeSet<number>();
        const events: DiagnosticEvent[] = [];
        for (let i = 0; i < rawIndexes.length; i++) {
          const idx = rawIndexes[i];
          if (
            typeof idx !== 'number' ||
            !nativeIsSafeInteger(idx) ||
            nativeObjectIs(idx, -0) ||
            idx < 0 ||
            idx >= snapshot.events.length ||
            nativeApply(setHas, seenIndexes, [idx])
          ) return stop();
          nativeApply(setAdd, seenIndexes, [idx]);
          defineIndex(indexes, i, idx);
          defineIndex(events, i, snapshot.events[idx]!);
        }
        const pretty = serializePrettyEvents(events);
        if (utf8ByteLength(pretty) > DIAGNOSTIC_LIMITS.bytes) return stop('REPORT_TOO_LARGE');
        const bytes = encodeUtf8(pretty);
        if ((nativeApply(typedArrayByteLength, bytes, []) as number) > DIAGNOSTIC_LIMITS.bytes) return stop('REPORT_TOO_LARGE');
        const rows: { readonly event: number; readonly field: string; readonly value: string }[] = [];
        let rowIdx = 0;
        for (let i = 0; i < events.length; i++) {
          const ev = events[i]!;
          for (let f = 0; f < fields.length; f++) {
            const field = fields[f]!;
            defineIndex(rows, rowIdx++, nativeFreeze({ event: i + 1, field, value: fieldValueString(ev, field) }));
          }
        }
        const preview: DiagnosticPreview = nativeFreeze({
          bytes,
          rows: nativeFreeze(rows),
          warnings: snapshot.warnings,
        });
        nativeApply(weakMapSet, previews, [preview, nativeFreeze({ epoch, snapshot, indexes: nativeFreeze(indexes), bytes: cloneBytes(bytes) })]);
        return preview;
      });
    },
    confirmExport(preview: DiagnosticPreview) {
      return guarded(() => {
        context();
        if (typeof preview !== 'object' || preview === null) return stop();
        const saved = nativeApply(weakMapGet, previews, [preview]) as { readonly epoch: number; readonly snapshot: DiagnosticCollection; readonly indexes: readonly number[]; readonly bytes: Uint8Array } | undefined;
        if (!saved || saved.epoch !== epoch) return stop();
        checkedSnapshot(saved.snapshot);
        if (!sameBytes(saved.bytes, preview.bytes)) return stop();
        return cloneBytes(saved.bytes);
      });
    },
    clearDiagnostics() {
      return guarded(() => { clearRing(); });
    },
  });
  return service;
}
