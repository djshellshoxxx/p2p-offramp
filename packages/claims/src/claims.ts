/** DATA02 claim records are descriptions, never evidence authority. No default tested claim exists. */
export interface PrivacyClaimV1 {
  readonly version: 1;
  readonly id: string;
  readonly capability: string;
  readonly exactCopy: string;
  readonly preconditions: readonly string[];
  readonly exclusions: readonly string[];
  readonly evidencePaths: readonly string[];
  readonly status: 'proposed' | 'tested-scoped' | 'unsupported' | 'withdrawn';
  readonly reviewedAt: string | null;
}
export interface ClaimScope {
  readonly sourceCommit: string;
  readonly evidenceDigest: string;
  readonly runtimeProfile: string;
  readonly coverage: 'matched' | 'unknown';
}
/** Maintained composition must compare the entire canonical claim, immutable evidence digest, source revision and live profile. A serialized object cannot supply this authority. */
export interface MaintainedClaimTrust {
  verify(claim: PrivacyClaimV1, scope: ClaimScope): boolean;
  current(): boolean;
}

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
const nativeString = String;
const nativeCharCodeAt = String.prototype.charCodeAt;
const nativeStringSlice = String.prototype.slice;
const nativeFromCharCode = String.fromCharCode;
const NativeSet = Set;
const setHas = Set.prototype.has;
const setAdd = Set.prototype.add;
const setSize = nativeGetOwnPropertyDescriptor(Set.prototype, 'size')!.get!;
const NativeError = Error;
const NativeUint8Array = Uint8Array;
const typedArrayProto = nativeGetPrototypeOf(Uint8Array.prototype) as object;
const typedArrayByteLength = nativeGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get!;
const typedArrayToStringTag = nativeGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get!;
const typedArraySet = (typedArrayProto as { set: Uint8Array['set'] }).set;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const textDecoderDecode = TextDecoder.prototype.decode;

const invalid = (): never => {
  throw new NativeError('CLAIM_UNSUPPORTED');
};

function defineIndex<T>(arr: T[], index: number, value: T): void {
  const desc = nativeCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  nativeDefineProperty(arr, index, desc);
}

const isDigit = (c: number): boolean => c >= 48 && c <= 57;
const isUpper = (c: number): boolean => c >= 65 && c <= 90;
const isLower = (c: number): boolean => c >= 97 && c <= 122;
const isAlpha = (c: number): boolean => isUpper(c) || isLower(c);
const isAlphaNum = (c: number): boolean => isAlpha(c) || isDigit(c);
const isHexLower = (c: number): boolean => isDigit(c) || (c >= 97 && c <= 102);

function hexNibble(c: number): number {
  if (isDigit(c)) return c - 48;
  if (c >= 97 && c <= 102) return c - 87;
  if (c >= 65 && c <= 70) return c - 55;
  return -1;
}

function isIdentifier(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 64) return false;
  if (!isAlphaNum(nativeApply(nativeCharCodeAt, value, [0]))) return false;
  for (let i = 1; i < value.length; i++) {
    const c = nativeApply(nativeCharCodeAt, value, [i]);
    if (!isAlphaNum(c) && c !== 46 && c !== 95 && c !== 45) return false;
  }
  return true;
}

function isHexString(value: unknown, length: number): value is string {
  if (typeof value !== 'string' || value.length !== length) return false;
  for (let i = 0; i < length; i++) {
    if (!isHexLower(nativeApply(nativeCharCodeAt, value, [i]))) return false;
  }
  return true;
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 10) return false;
  if (nativeApply(nativeCharCodeAt, value, [4]) !== 45 || nativeApply(nativeCharCodeAt, value, [7]) !== 45) return false;
  const d0 = nativeApply(nativeCharCodeAt, value, [0]) - 48;
  const d1 = nativeApply(nativeCharCodeAt, value, [1]) - 48;
  const d2 = nativeApply(nativeCharCodeAt, value, [2]) - 48;
  const d3 = nativeApply(nativeCharCodeAt, value, [3]) - 48;
  const d5 = nativeApply(nativeCharCodeAt, value, [5]) - 48;
  const d6 = nativeApply(nativeCharCodeAt, value, [6]) - 48;
  const d8 = nativeApply(nativeCharCodeAt, value, [8]) - 48;
  const d9 = nativeApply(nativeCharCodeAt, value, [9]) - 48;
  if (
    d0 < 0 || d0 > 9 || d1 < 0 || d1 > 9 || d2 < 0 || d2 > 9 || d3 < 0 || d3 > 9 ||
    d5 < 0 || d5 > 9 || d6 < 0 || d6 > 9 || d8 < 0 || d8 > 9 || d9 < 0 || d9 > 9
  ) return false;
  const year = d0 * 1000 + d1 * 100 + d2 * 10 + d3;
  const month = d5 * 10 + d6;
  const day = d8 * 10 + d9;
  if (month < 1 || month > 12) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 ? (isLeap ? 29 : 28) : (month === 4 || month === 6 || month === 9 || month === 11) ? 30 : 31;
  return day >= 1 && day <= maxDay;
}

function isCopyKey(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 3 || value.length > 160) return false;
  let segment = 0;
  let segmentLength = 0;
  for (let i = 0; i < value.length; i++) {
    const c = nativeApply(nativeCharCodeAt, value, [i]);
    if (c === 46) {
      if (segmentLength === 0) return false;
      segment++;
      segmentLength = 0;
      continue;
    }
    if (segmentLength === 0) {
      if (!isAlpha(c)) return false;
    } else if (segment === 0) {
      if (!isAlphaNum(c)) return false;
    } else {
      if (!isAlphaNum(c) && c !== 95) return false;
    }
    segmentLength++;
  }
  return segment >= 1 && segmentLength > 0;
}

export function safeClaimPath(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 240) return invalid();
  let start = 0;
  for (let i = 0; i <= value.length; i++) {
    if (i < value.length && nativeApply(nativeCharCodeAt, value, [i]) !== 47) continue;
    const segmentLength = i - start;
    if (segmentLength < 1 || segmentLength > 64) return invalid();
    if (!isAlphaNum(nativeApply(nativeCharCodeAt, value, [start]))) return invalid();
    for (let j = start + 1; j < i; j++) {
      const c = nativeApply(nativeCharCodeAt, value, [j]);
      if (!isAlphaNum(c) && c !== 46 && c !== 95 && c !== 45) return invalid();
    }
    start = i + 1;
  }
  return value;
}

function listContains(list: readonly string[], target: string): boolean {
  for (let i = 0; i < list.length; i++) if (list[i] === target) return true;
  return false;
}

function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || nativeIsArray(value)) return invalid();
  const proto: unknown = nativeGetPrototypeOf(value);
  if (proto !== nativeObjectProto && proto !== null) return invalid();
  const own = nativeOwnKeys(value);
  if (own.length !== keys.length) return invalid();
  const ownSet = new NativeSet<string>();
  for (let i = 0; i < own.length; i++) {
    const k = own[i];
    if (typeof k !== 'string' || !listContains(keys, k) || nativeApply(setHas, ownSet, [k])) return invalid();
    nativeApply(setAdd, ownSet, [k]);
  }
  if (nativeApply(setSize, ownSet, []) !== keys.length) return invalid();
  const out: Record<string, unknown> = nativeCreate(null) as Record<string, unknown>;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (!nativeApply(setHas, ownSet, [k])) return invalid();
    const d = nativeGetOwnPropertyDescriptor(value, k);
    if (!d || !nativeHasOwn(d, 'value') || !nativeHasOwn(d, 'enumerable') || d.enumerable !== true) return invalid();
    out[k] = d.value;
  }
  return out;
}

function text(v: unknown, max = 512): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > max) return invalid();
  let bytes = 0;
  for (let i = 0; i < v.length; i++) {
    const c = nativeApply(nativeCharCodeAt, v, [i]);
    if (c <= 0x08 || c === 0x0b || c === 0x0c || (c >= 0x0e && c <= 0x1f)) return invalid();
    if (c < 0x80) {
      bytes += 1;
    } else if (c < 0x800) {
      bytes += 2;
    } else if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= v.length) return invalid();
      const next = nativeApply(nativeCharCodeAt, v, [i + 1]);
      if (next < 0xdc00 || next > 0xdfff) return invalid();
      i++;
      bytes += 4;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return invalid();
    } else {
      bytes += 3;
    }
    if (bytes > max) return invalid();
  }
  return v;
}

function boundedArrayItems(value: unknown, maximum: number): unknown[] {
  if (!nativeIsArray(value) || nativeGetPrototypeOf(value) !== nativeArrayProto) return invalid();
  const descriptor = nativeGetOwnPropertyDescriptor(value, 'length');
  if (!descriptor || !nativeHasOwn(descriptor, 'value')) return invalid();
  const length: unknown = descriptor.value;
  if (typeof length !== 'number' || !nativeIsSafeInteger(length) || length < 0 || length > maximum || nativeObjectIs(length, -0)) return invalid();
  const own = nativeOwnKeys(value);
  if (own.length !== length + 1) return invalid();
  const ownSet = new NativeSet<string>();
  for (let i = 0; i < own.length; i++) {
    const k = own[i];
    if (typeof k !== 'string' || nativeApply(setHas, ownSet, [k])) return invalid();
    nativeApply(setAdd, ownSet, [k]);
  }
  if (!nativeApply(setHas, ownSet, ['length'])) return invalid();
  const items: unknown[] = [];
  for (let i = 0; i < length; i++) {
    const key = nativeString(i);
    if (!nativeApply(setHas, ownSet, [key])) return invalid();
    const d = nativeGetOwnPropertyDescriptor(value, key);
    if (!d || !nativeHasOwn(d, 'value') || !nativeHasOwn(d, 'enumerable') || d.enumerable !== true) return invalid();
    defineIndex(items, i, d.value);
  }
  return items;
}

function list(v: unknown, mode: 'text' | 'path' | 'id' = 'text', maximum = 32): readonly string[] {
  const items = boundedArrayItems(v, maximum);
  const out: string[] = [];
  const seen = new NativeSet<string>();
  for (let i = 0; i < items.length; i++) {
    const raw = items[i];
    let item: string;
    if (mode === 'path') {
      item = safeClaimPath(raw);
    } else if (mode === 'id') {
      if (!isIdentifier(raw)) return invalid();
      item = raw;
    } else {
      item = text(raw);
    }
    if (nativeApply(setHas, seen, [item])) return invalid();
    nativeApply(setAdd, seen, [item]);
    defineIndex(out, i, item);
  }
  return nativeFreeze(out);
}

/** Strict bounded UTF-8 JSON subset parser for claims bytes, immune to prototype/global tampering. */
function parseStrictClaimsJsonBytes(bytes: Uint8Array, maxBytes: number): unknown {
  let length: number;
  try {
    if (typeof bytes !== 'object' || bytes === null) return invalid();
    if (nativeApply(typedArrayToStringTag, bytes, []) !== 'Uint8Array') return invalid();
    length = nativeApply(typedArrayByteLength, bytes, []) as number;
  } catch {
    return invalid();
  }
  if (typeof length !== 'number' || !nativeIsSafeInteger(length) || length < 0 || length > maxBytes) return invalid();
  let source: string;
  try {
    const copy = new NativeUint8Array(length);
    nativeApply(typedArraySet, copy, [bytes]);
    source = nativeApply(textDecoderDecode, utf8Decoder, [copy]) as string;
  } catch {
    return invalid();
  }
  if (source.length > 0 && nativeApply(nativeCharCodeAt, source, [0]) === 0xfeff) return invalid();

  let index = 0;
  let nodes = 0;
  const srcLen = source.length;
  const skipWs = (): void => {
    while (index < srcLen) {
      const c = nativeApply(nativeCharCodeAt, source, [index]);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) index++;
      else break;
    }
  };
  const parseString = (): string => {
    if (index >= srcLen || nativeApply(nativeCharCodeAt, source, [index]) !== 0x22) return invalid();
    index++;
    let result = '';
    let chunkStart = index;
    while (index < srcLen) {
      const c = nativeApply(nativeCharCodeAt, source, [index]);
      if (c < 0x20) return invalid();
      if (c === 0x22) {
        if (index > chunkStart) result += nativeApply(nativeStringSlice, source, [chunkStart, index]);
        index++;
        return result;
      }
      if (c === 0x5c) {
        if (index > chunkStart) result += nativeApply(nativeStringSlice, source, [chunkStart, index]);
        index++;
        if (index >= srcLen) return invalid();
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
          if (index + 4 > srcLen) return invalid();
          const h0 = hexNibble(nativeApply(nativeCharCodeAt, source, [index]));
          const h1 = hexNibble(nativeApply(nativeCharCodeAt, source, [index + 1]));
          const h2 = hexNibble(nativeApply(nativeCharCodeAt, source, [index + 2]));
          const h3 = hexNibble(nativeApply(nativeCharCodeAt, source, [index + 3]));
          if (h0 < 0 || h1 < 0 || h2 < 0 || h3 < 0) return invalid();
          result += nativeFromCharCode((h0 << 12) | (h1 << 8) | (h2 << 4) | h3);
          index += 4;
        } else {
          return invalid();
        }
        chunkStart = index;
        continue;
      }
      index++;
    }
    return invalid();
  };
  const parseLiteral = (word: string, value: unknown): unknown => {
    if (index + word.length > srcLen) return invalid();
    for (let i = 0; i < word.length; i++) {
      if (nativeApply(nativeCharCodeAt, source, [index + i]) !== nativeApply(nativeCharCodeAt, word, [i])) return invalid();
    }
    index += word.length;
    return value;
  };
  const parseValue = (depth: number): unknown => {
    if (depth > 6 || ++nodes > 50_000) return invalid();
    skipWs();
    if (index >= srcLen) return invalid();
    const c = nativeApply(nativeCharCodeAt, source, [index]);
    if (c === 0x22) return parseString();
    if (c === 0x74) return parseLiteral('true', true);
    if (c === 0x66) return parseLiteral('false', false);
    if (c === 0x6e) return parseLiteral('null', null);
    if (c === 0x5b) {
      index++;
      skipWs();
      const items: unknown[] = [];
      if (index < srcLen && nativeApply(nativeCharCodeAt, source, [index]) === 0x5d) {
        index++;
        return items;
      }
      let count = 0;
      for (;;) {
        if (count >= 256) return invalid();
        defineIndex(items, count++, parseValue(depth + 1));
        skipWs();
        if (index >= srcLen) return invalid();
        const sep = nativeApply(nativeCharCodeAt, source, [index++]);
        if (sep === 0x5d) return items;
        if (sep !== 0x2c) return invalid();
      }
    }
    if (c === 0x7b) {
      index++;
      skipWs();
      const obj: Record<string, unknown> = nativeCreate(null) as Record<string, unknown>;
      if (index < srcLen && nativeApply(nativeCharCodeAt, source, [index]) === 0x7d) {
        index++;
        return obj;
      }
      for (let count = 0; ; count++) {
        skipWs();
        if (index >= srcLen || nativeApply(nativeCharCodeAt, source, [index]) !== 0x22 || count >= 32) return invalid();
        const key = parseString();
        if (nativeHasOwn(obj, key) || key === '__proto__' || key === 'constructor' || key === 'prototype') return invalid();
        skipWs();
        if (index >= srcLen || nativeApply(nativeCharCodeAt, source, [index++]) !== 0x3a) return invalid();
        obj[key] = parseValue(depth + 1);
        skipWs();
        if (index >= srcLen) return invalid();
        const sep = nativeApply(nativeCharCodeAt, source, [index++]);
        if (sep === 0x7d) return obj;
        if (sep !== 0x2c) return invalid();
      }
    }
    const start = index;
    while (index < srcLen && isDigit(nativeApply(nativeCharCodeAt, source, [index]))) index++;
    const numLen = index - start;
    if (numLen === 0 || numLen > 16) return invalid();
    if (numLen > 1 && nativeApply(nativeCharCodeAt, source, [start]) === 48) return invalid();
    const parsedNum = nativeNumber(nativeApply(nativeStringSlice, source, [start, index]));
    if (!nativeIsSafeInteger(parsedNum)) return invalid();
    return parsedNum;
  };
  const root = parseValue(0);
  skipWs();
  if (index !== srcLen) return invalid();
  return root;
}

export function parsePrivacyClaim(input: unknown): PrivacyClaimV1 {
  try {
    const r = exact(input, ['version', 'id', 'capability', 'exactCopy', 'preconditions', 'exclusions', 'evidencePaths', 'status', 'reviewedAt']);
    const status = r.status;
    if (
      r.version !== 1 ||
      !isIdentifier(r.id) ||
      !isIdentifier(r.capability) ||
      (status !== 'proposed' && status !== 'tested-scoped' && status !== 'unsupported' && status !== 'withdrawn') ||
      (r.reviewedAt !== null && !isIsoDate(r.reviewedAt))
    ) return invalid();
    return nativeFreeze({
      version: 1,
      id: r.id,
      capability: r.capability,
      exactCopy: text(r.exactCopy),
      preconditions: list(r.preconditions, 'text'),
      exclusions: list(r.exclusions, 'text'),
      evidencePaths: list(r.evidencePaths, 'path'),
      status,
      reviewedAt: r.reviewedAt,
    });
  } catch {
    return invalid();
  }
}

export function parseClaimsBytes(bytes: Uint8Array): readonly PrivacyClaimV1[] {
  try {
    const r = exact(parseStrictClaimsJsonBytes(bytes, 65536), ['version', 'claims']);
    if (r.version !== 1) return invalid();
    const rawClaims = boundedArrayItems(r.claims, 64);
    const claims: PrivacyClaimV1[] = [];
    const seenIds = new NativeSet<string>();
    const seenCaps = new NativeSet<string>();
    for (let i = 0; i < rawClaims.length; i++) {
      const parsed = parsePrivacyClaim(rawClaims[i]);
      if (nativeApply(setHas, seenIds, [parsed.id]) || nativeApply(setHas, seenCaps, [parsed.capability])) return invalid();
      nativeApply(setAdd, seenIds, [parsed.id]);
      nativeApply(setAdd, seenCaps, [parsed.capability]);
      defineIndex(claims, i, parsed);
    }
    return nativeFreeze(claims);
  } catch {
    return invalid();
  }
}

function canDisplayParsedClaim(
  claim: PrivacyClaimV1,
  scope: ClaimScope,
  trust: MaintainedClaimTrust | undefined,
  staleEvidencePaths: readonly string[],
  staleClaims: readonly string[],
): boolean {
  try {
    // The checker permits 128 evidence rows plus one copy source, and at most 64 claims.
    // Detach own-data entries before querying them; caller methods and accessors are not freshness authority.
    const stalePaths = list(staleEvidencePaths, 'path', 129);
    const staleIds = list(staleClaims, 'id', 64);
    const staleIdSet = new NativeSet<string>();
    for (let i = 0; i < staleIds.length; i++) nativeApply(setAdd, staleIdSet, [staleIds[i]!]);
    if (nativeApply(setHas, staleIdSet, [claim.id])) return false;
    const stalePathSet = new NativeSet<string>();
    for (let i = 0; i < stalePaths.length; i++) nativeApply(setAdd, stalePathSet, [stalePaths[i]!]);
    for (let i = 0; i < claim.evidencePaths.length; i++) {
      if (nativeApply(setHas, stalePathSet, [claim.evidencePaths[i]!])) return false;
    }
    const s = exact(scope, ['sourceCommit', 'evidenceDigest', 'runtimeProfile', 'coverage']);
    if (
      claim.status !== 'tested-scoped' ||
      claim.reviewedAt === null ||
      claim.evidencePaths.length === 0 ||
      s.coverage !== 'matched' ||
      !isHexString(s.sourceCommit, 40) ||
      !isHexString(s.evidenceDigest, 64) ||
      !isIdentifier(s.runtimeProfile)
    ) return false;
    if (typeof trust !== 'object' || trust === null || nativeIsArray(trust)) return false;
    const trustProto: unknown = nativeGetPrototypeOf(trust);
    if (trustProto !== nativeObjectProto && trustProto !== null) return false;
    const currentDesc = nativeGetOwnPropertyDescriptor(trust, 'current');
    const verifyDesc = nativeGetOwnPropertyDescriptor(trust, 'verify');
    if (
      !currentDesc || !nativeHasOwn(currentDesc, 'value') || !nativeHasOwn(currentDesc, 'enumerable') || currentDesc.enumerable !== true ||
      !verifyDesc || !nativeHasOwn(verifyDesc, 'value') || !nativeHasOwn(verifyDesc, 'enumerable') || verifyDesc.enumerable !== true ||
      typeof currentDesc.value !== 'function' || typeof verifyDesc.value !== 'function'
    ) return false;
    const currentFn = currentDesc.value as MaintainedClaimTrust['current'];
    const verifyFn = verifyDesc.value as MaintainedClaimTrust['verify'];
    if (nativeApply(currentFn, trust, []) !== true) return false;
    const detached: ClaimScope = nativeFreeze({
      sourceCommit: s.sourceCommit,
      evidenceDigest: s.evidenceDigest,
      runtimeProfile: s.runtimeProfile,
      coverage: s.coverage,
    });
    return nativeApply(verifyFn, trust, [claim, detached]) === true && nativeApply(currentFn, trust, []) === true;
  } catch {
    return false;
  }
}

/** Scope and callback are supplied by maintained composition, never deserialized from documentation. */
/** Both lists come from the current docs checker. Copy-only drift appears in `staleClaims`, even when no evidence path changed. */
export function canDisplayTestedClaim(
  input: unknown,
  scope: ClaimScope,
  trust: MaintainedClaimTrust | undefined,
  staleEvidencePaths: readonly string[],
  staleClaims: readonly string[],
): boolean {
  try {
    const claim = parsePrivacyClaim(input);
    return canDisplayParsedClaim(claim, scope, trust, staleEvidencePaths, staleClaims);
  } catch {
    return false;
  }
}

export function claimFor(
  claims: readonly PrivacyClaimV1[],
  capability: string,
  scope: ClaimScope,
  trust: MaintainedClaimTrust | undefined,
  staleEvidencePaths: readonly string[],
  staleClaims: readonly string[],
): PrivacyClaimV1 | null {
  try {
    if (!isIdentifier(capability)) return null;
    const rawClaims = boundedArrayItems(claims, 64);
    const seenIds = new NativeSet<string>();
    const seenCaps = new NativeSet<string>();
    let matched: PrivacyClaimV1 | undefined;
    for (let i = 0; i < rawClaims.length; i++) {
      const parsed = parsePrivacyClaim(rawClaims[i]);
      if (nativeApply(setHas, seenIds, [parsed.id]) || nativeApply(setHas, seenCaps, [parsed.capability])) return null;
      nativeApply(setAdd, seenIds, [parsed.id]);
      nativeApply(setAdd, seenCaps, [parsed.capability]);
      if (parsed.capability === capability) matched = parsed;
    }
    if (!matched) return null;
    if (matched.status !== 'tested-scoped') return matched;
    if (canDisplayParsedClaim(matched, scope, trust, staleEvidencePaths, staleClaims)) return matched;
    return nativeFreeze({
      version: 1,
      id: matched.id,
      capability: matched.capability,
      exactCopy: matched.exactCopy,
      preconditions: matched.preconditions,
      exclusions: matched.exclusions,
      evidencePaths: matched.evidencePaths,
      status: 'proposed',
      reviewedAt: null,
    });
  } catch {
    return null;
  }
}

/** Generated editorial view of the canonical DATA02 record;
never a second editable claim. */
export function projectClaimsRegister(claim: PrivacyClaimV1, evidenceDigest: string) {
  try {
    const c = parsePrivacyClaim(claim);
    if (!isHexString(evidenceDigest, 64)) return invalid();
    return nativeFreeze({
      claimId: c.id,
      text: c.exactCopy,
      scope: c.preconditions,
      evidenceDigest,
      limitations: c.exclusions,
      reviewer: null,
      approvedRelease: null,
    });
  } catch {
    return invalid();
  }
}

/** Maintained implementation inventory. References identify local evidence, not professional approval. */
export const CLAIM_CATALOG = nativeFreeze([
  nativeFreeze({ id: 'vault-at-rest', capability: 'vault', availability: 'local-implemented', evidencePaths: nativeFreeze(['packages/storage/src/vault-crypto.ts', 'packages/storage/test/vault-crypto.test.mjs']) }),
  nativeFreeze({ id: 'message-content', capability: 'messaging', availability: 'local-test-only', evidencePaths: nativeFreeze(['packages/nostr-crypto/src/nip44.ts', 'packages/nostr-crypto/test/nip44.test.mjs']) }),
  nativeFreeze({ id: 'selected-route', capability: 'routing', availability: 'local-test-only', evidencePaths: nativeFreeze(['packages/transport/src/policy.ts', 'packages/transport/test/policy.test.mjs']) }),
  nativeFreeze({ id: 'stealth-local', capability: 'stealth', availability: 'unsupported', evidencePaths: nativeFreeze([]) }),
  nativeFreeze({ id: 'location-scope', capability: 'location', availability: 'unsupported', evidencePaths: nativeFreeze([]) }),
  nativeFreeze({ id: 'logical-removal', capability: 'deletion', availability: 'unsupported', evidencePaths: nativeFreeze([]) }),
]);

/** Read a real source-catalog message without evaluating imported accessors. This is copy consistency, never review authority. */
export function claimCopyText(catalog: unknown, key: string): string {
  try {
    if (!isCopyKey(key)) return invalid();
    if (typeof catalog !== 'object' || catalog === null || nativeIsArray(catalog)) return invalid();
    const proto: unknown = nativeGetPrototypeOf(catalog);
    if (proto !== nativeObjectProto && proto !== null) return invalid();
    const descriptor = nativeGetOwnPropertyDescriptor(catalog, key);
    if (!descriptor || !nativeHasOwn(descriptor, 'value') || !nativeHasOwn(descriptor, 'enumerable') || descriptor.enumerable !== true) return invalid();
    const entry = exact(descriptor.value, ['key', 'source', 'context', 'severity', 'variables', 'reviewRequired', 'docsAnchor']);
    if (entry.key !== key) return invalid();
    return text(entry.source, 8192);
  } catch {
    return invalid();
  }
}

/** Canonical mappings to existing UI source-catalog keys. Unsupported descriptions stay unsupported. */
export const CLAIM_COPY_BINDINGS = nativeFreeze({
  'privacy.authenticated': 'vault-at-rest',
  'privacy.messaging': 'message-content',
  'privacy.privateRoute': 'selected-route',
  'privacy.unsupported': 'stealth-local',
  'shell.privacyHelp': 'location-scope',
  'tradePage.deleteFromProfile': 'logical-removal',
});
