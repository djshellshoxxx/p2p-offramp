/** G06 metadata gate only. No I/O, imports, provider execution or automatic approval.
 * The explicitly supplied implementation graph cannot discover all crypto imports.
 */
const NativeArray = Array;
const NativePromise = Promise;
const NativeUint8Array = Uint8Array;
const NativeURL = URL;
const NativeWeakMap = WeakMap;
const arrayIsArray = Array.isArray;
const arrayProto = Array.prototype;
const promiseProto = NativePromise.prototype;
const u8Proto = NativeUint8Array.prototype;
const arrayBufferByteLengthGet = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const jsonParse = JSON.parse;
const numberIsFinite = Number.isFinite;
const numberIsSafeInteger = Number.isSafeInteger;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectProto = Object.prototype;
const reflectApply = Reflect.apply;
const reflectHas = Reflect.has;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;
const stringTrim = String.prototype.trim;
const stringValueOf = String.prototype.valueOf;
const typedArrayProto = objectGetPrototypeOf(u8Proto) as object;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get!;
const typedArrayBufferGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'buffer')!.get!;
const typedArraySet = objectGetOwnPropertyDescriptor(typedArrayProto, 'set')!.value as (
  src: ArrayLike<number>, offset?: number,
) => void;
const urlProtocolGet = objectGetOwnPropertyDescriptor(URL.prototype, 'protocol')!.get!;
const urlUsernameGet = objectGetOwnPropertyDescriptor(URL.prototype, 'username')!.get!;
const urlPasswordGet = objectGetOwnPropertyDescriptor(URL.prototype, 'password')!.get!;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const decodeUtf8 = TextDecoder.prototype.decode;

const HEX = '0123456789abcdef';

function def(target: object, key: PropertyKey, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = false;
  desc.configurable = false;
  objectDefineProperty(target, key, desc);
}

function isOwnEnumData(desc: PropertyDescriptor | undefined): desc is PropertyDescriptor & { value: unknown } {
  return desc !== undefined && objectHasOwn(desc, 'enumerable') && desc.enumerable === true &&
    objectHasOwn(desc, 'value');
}

function isTypedArray(value: object): boolean {
  try { return reflectApply(typedArrayTagGet, value, []) !== undefined; } catch { return false; }
}

function isUint8ArrayValue(value: unknown): value is Uint8Array<ArrayBuffer> {
  if (typeof value !== 'object' || value === null) return false;
  if (objectGetPrototypeOf(value) !== u8Proto) return false;
  try { return reflectApply(typedArrayTagGet, value, []) === 'Uint8Array'; } catch { return false; }
}

function isBoxedString(value: object): boolean {
  try { reflectApply(stringValueOf, value, []); return true; } catch { return false; }
}

function isGenuineArrayBuffer(value: unknown): value is ArrayBuffer {
  if (typeof value !== 'object' || value === null) return false;
  try { reflectApply(arrayBufferByteLengthGet, value, []); return true; } catch { return false; }
}

function isCanonicalIndexBelow(key: string, len: number): boolean {
  if (key.length < 1 || key.length > 16) return false;
  const first = reflectApply(stringCharCodeAt, key, [0]) as number;
  if (first < 48 || first > 57) return false;
  if (key.length > 1 && first === 48) return false;
  let value = first - 48;
  for (let i = 1; i < key.length; i++) {
    const ch = reflectApply(stringCharCodeAt, key, [i]) as number;
    if (ch < 48 || ch > 57) return false;
    value = value * 10 + (ch - 48);
    if (value >= len) return false;
  }
  return value >= 0 && value < len;
}

function isAlphaNum(ch: number): boolean {
  return (ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122);
}

function isLowerAlphaNum(ch: number): boolean {
  return (ch >= 48 && ch <= 57) || (ch >= 97 && ch <= 122);
}

function isHexLower64(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 64) return false;
  for (let i = 0; i < 64; i++) {
    const ch = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (!((ch >= 48 && ch <= 57) || (ch >= 97 && ch <= 102))) return false;
  }
  return true;
}

function startsWithLiteral(value: string, prefix: string): boolean {
  if (value.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (reflectApply(stringCharCodeAt, value, [i]) !== reflectApply(stringCharCodeAt, prefix, [i])) return false;
  }
  return true;
}

function lastIndexOfNodeModules(value: string): number {
  const needle = '/node_modules/';
  const nLen = needle.length;
  if (value.length < nLen) return -1;
  for (let i = value.length - nLen; i >= 0; i--) {
    let matched = true;
    for (let j = 0; j < nLen; j++) {
      if (reflectApply(stringCharCodeAt, value, [i + j]) !== reflectApply(stringCharCodeAt, needle, [j])) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

function mergeSort<T>(
  items: Record<number, T>,
  n: number,
  compare: (a: T, b: T) => number,
): Record<number, T> {
  if (n <= 1) return items;
  let src = items;
  let dst = objectCreate(null) as Record<number, T>;
  for (let width = 1; width < n; width <<= 1) {
    for (let left = 0; left < n; left += width << 1) {
      const mid = left + width < n ? left + width : n;
      const right = left + (width << 1) < n ? left + (width << 1) : n;
      let i = left;
      let j = mid;
      let k = left;
      while (i < mid && j < right) {
        if (compare(src[i]!, src[j]!) <= 0) dst[k++] = src[i++]!;
        else dst[k++] = src[j++]!;
      }
      while (i < mid) dst[k++] = src[i++]!;
      while (j < right) dst[k++] = src[j++]!;
    }
    const tmp = src;
    src = dst;
    dst = tmp;
  }
  return src;
}

export type CryptoFindingCode = 'UNPINNED_VERSION' | 'INTEGRITY_MISMATCH' | 'MISSING_LICENSE' | 'MISSING_REVIEW' | 'MISSING_VECTOR' | 'FIXTURE_HASH_MISMATCH' | 'UNDECLARED_CRYPTO' | 'UNSUPPORTED_RUNTIME';
export type CapabilityState = 'candidate' | 'test-enabled' | 'release-enabled';
export interface CryptoFinding { readonly code: CryptoFindingCode; readonly path: string; readonly disposition: 'candidate' | 'pending' | 'blocking'; }
export interface CryptoInventoryReport { readonly findings: readonly CryptoFinding[]; /** This metadata gate only, never whole-product approval. */ readonly releaseEligible: boolean; }
export interface CryptoCapability { readonly capability: string; readonly state: CapabilityState; readonly implementations: readonly { readonly inventoryId: string; readonly packageName?: string }[]; }
export interface PublicEvidenceFile { readonly path: string; readonly bytes: Uint8Array; }

export const INVENTORY_LIMITS = (() => {
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'dependencies', 64);
  def(out, 'capabilities', 64);
  def(out, 'implementations', 256);
  def(out, 'lockPackages', 512);
  def(out, 'files', 256);
  def(out, 'fileBytes', 1024 * 1024);
  def(out, 'totalFileBytes', 16 * 1024 * 1024);
  def(out, 'profileBytes', 32768);
  return objectFreeze(out) as Readonly<{
    readonly dependencies: 64; readonly capabilities: 64; readonly implementations: 256;
    readonly lockPackages: 512; readonly files: 256; readonly fileBytes: 1048576;
    readonly totalFileBytes: 16777216; readonly profileBytes: 32768;
  }>;
})();

type Data = Record<string, unknown>;
const invalidCodes = new NativeWeakMap<object, CryptoFindingCode>();
class Invalid extends Error {
  constructor(code: CryptoFindingCode = 'UNSUPPORTED_RUNTIME') {
    super('Invalid cryptographic inventory metadata.');
    reflectApply(weakMapSet, invalidCodes, [this, code]);
  }
}
const invalidProto = Invalid.prototype;
/** Foreign reflection/provider rejections may themselves be hostile objects. */
const invalidCode = (error: unknown): CryptoFindingCode | undefined =>
  typeof error === 'object' && error !== null
    ? reflectApply(weakMapGet, invalidCodes, [error]) as CryptoFindingCode | undefined
    : undefined;
function reject(code: CryptoFindingCode = 'UNSUPPORTED_RUNTIME'): never {
  const err = objectCreate(invalidProto) as Record<string, unknown>;
  def(err, 'name', 'Error');
  def(err, 'message', 'Invalid cryptographic inventory metadata.');
  reflectApply(weakMapSet, invalidCodes, [err, code]);
  throw err;
}

const EMPTY_FIELDS = objectFreeze([] as readonly string[]);
const FILE_ENTRY_FIELDS = objectFreeze(['path', 'bytes']);
const INVENTORY_ALLOWED_FIELDS = objectFreeze([
  'id', 'capability', 'primitive', 'sourceUrl', 'version', 'integrity', 'license', 'runtime', 'review', 'vectors',
]);
const INVENTORY_REQUIRED_FIELDS = objectFreeze(['id', 'capability', 'primitive', 'sourceUrl', 'runtime']);
const INVENTORY_PROVENANCE_CHECKS = objectFreeze([
  objectFreeze(['version', 'UNPINNED_VERSION'] as const),
  objectFreeze(['integrity', 'INTEGRITY_MISMATCH'] as const),
  objectFreeze(['license', 'MISSING_LICENSE'] as const),
  objectFreeze(['review', 'MISSING_REVIEW'] as const),
  objectFreeze(['vectors', 'MISSING_VECTOR'] as const),
]);
const REVIEW_FIELDS = objectFreeze(['status', 'reviewer', 'evidencePath']);
const VECTOR_FIELDS = objectFreeze(['path', 'sha256', 'provenanceUrl']);
const CAPABILITY_FIELDS = objectFreeze(['capability', 'state', 'implementations']);
const IMPLEMENTATION_ALLOWED_FIELDS = objectFreeze(['inventoryId', 'packageName']);
const IMPLEMENTATION_REQUIRED_FIELDS = objectFreeze(['inventoryId']);
const LOCK_ALLOWED_FIELDS = objectFreeze(['name', 'version', 'lockfileVersion', 'requires', 'packages']);
const LOCK_REQUIRED_FIELDS = objectFreeze(['lockfileVersion', 'packages']);
const ALLOWED_PACKAGE_FIELDS = objectFreeze([
  'name', 'version', 'resolved', 'integrity', 'license', 'dependencies', 'optionalDependencies', 'peerDependencies',
  'peerDependenciesMeta', 'devDependencies', 'engines', 'funding', 'dev', 'optional', 'devOptional', 'peer', 'cpu',
  'os', 'libc', 'bin', 'hasInstallScript', 'deprecated', 'inBundle', 'link',
]);
const DEPENDENCY_EDGE_FIELDS = objectFreeze(['dependencies', 'optionalDependencies', 'peerDependencies']);
const PROFILE_FIELDS = objectFreeze(['profile', 'observed', 'unassessed']);
const OBSERVED_FIELDS = objectFreeze(['engine', 'version', 'platform', 'qualification', 'checks']);
const OBSERVED_TEXT_FIELDS = objectFreeze(['engine', 'version', 'platform', 'qualification']);

function object(value: unknown, allowed?: readonly string[], required: readonly string[] = allowed ?? EMPTY_FIELDS): Data {
  if (typeof value !== 'object' || value === null || arrayIsArray(value) || isTypedArray(value) || isBoxedString(value)) {
    return reject();
  }
  const proto: unknown = objectGetPrototypeOf(value);
  if (proto !== objectProto && proto !== null) return reject();
  let allowedMap: Record<string, true> | undefined;
  if (allowed !== undefined) {
    allowedMap = objectCreate(null) as Record<string, true>;
    for (let i = 0; i < allowed.length; i++) allowedMap[allowed[i]!] = true;
  }
  for (let i = 0; i < required.length; i++) {
    const desc = objectGetOwnPropertyDescriptor(value, required[i]!);
    if (!isOwnEnumData(desc)) return reject();
  }
  const keys = reflectOwnKeys(value);
  const out = objectCreate(null) as Data;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (typeof key !== 'string') return reject();
    if (allowedMap !== undefined && allowedMap[key] !== true) return reject();
    const desc = objectGetOwnPropertyDescriptor(value, key);
    if (!isOwnEnumData(desc)) return reject();
    out[key] = desc.value;
  }
  return out;
}

function list(value: unknown, max: number): unknown[] {
  if (typeof value !== 'object' || value === null || !arrayIsArray(value) ||
      objectGetPrototypeOf(value) !== arrayProto) {
    return reject();
  }
  const lenDesc = objectGetOwnPropertyDescriptor(value, 'length');
  if (!lenDesc || !objectHasOwn(lenDesc, 'value') || typeof lenDesc.value !== 'number' ||
      !numberIsSafeInteger(lenDesc.value) || lenDesc.value < 0 || lenDesc.value > max) {
    return reject();
  }
  const size = lenDesc.value;
  const keys = reflectOwnKeys(value);
  if (keys.length !== size + 1) return reject();
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (typeof key !== 'string' || (key !== 'length' && !isCanonicalIndexBelow(key, size))) return reject();
  }
  const out = new NativeArray<unknown>(size);
  for (let i = 0; i < size; i++) {
    const desc = objectGetOwnPropertyDescriptor(value, i);
    if (!isOwnEnumData(desc)) return reject();
    def(out, i, desc.value);
  }
  return out;
}

function text(value: unknown, max = 256, allowEmpty = false): string {
  if (typeof value !== 'string' || value.length > max) return reject();
  if (!allowEmpty && (reflectApply(stringTrim, value, []) as string).length === 0) return reject();
  for (let i = 0; i < value.length; i++) {
    const ch = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (ch <= 0x1f || ch === 0x7f) return reject();
  }
  return value;
}

function id(value: unknown): string {
  const result = text(value, 128);
  if (result.length < 1 || !isAlphaNum(reflectApply(stringCharCodeAt, result, [0]) as number)) return reject();
  for (let i = 1; i < result.length; i++) {
    const ch = reflectApply(stringCharCodeAt, result, [i]) as number;
    if (!isAlphaNum(ch) && ch !== 46 && ch !== 95 && ch !== 45) return reject();
  }
  return result;
}

function path(value: unknown): string {
  const result = text(value, 256);
  if (result.length < 1 || reflectApply(stringCharCodeAt, result, [0]) === 47) return reject();
  let segStart = 0;
  for (let i = 0; i <= result.length; i++) {
    const ch = i < result.length ? reflectApply(stringCharCodeAt, result, [i]) as number : 47;
    if (ch === 47) {
      const segLen = i - segStart;
      if (segLen === 0) return reject();
      if (segLen === 1 && reflectApply(stringCharCodeAt, result, [segStart]) === 46) return reject();
      if (segLen === 2 && reflectApply(stringCharCodeAt, result, [segStart]) === 46 &&
          reflectApply(stringCharCodeAt, result, [segStart + 1]) === 46) return reject();
      segStart = i + 1;
    } else if (!isAlphaNum(ch) && ch !== 46 && ch !== 95 && ch !== 45) {
      return reject();
    }
  }
  return result;
}

function url(value: unknown): string {
  const result = text(value, 2048);
  try {
    const parsed = new NativeURL(result);
    const protocol = reflectApply(urlProtocolGet, parsed, []) as string;
    const username = reflectApply(urlUsernameGet, parsed, []) as string;
    const password = reflectApply(urlPasswordGet, parsed, []) as string;
    if (protocol !== 'https:' || username.length > 0 || password.length > 0) return reject();
  } catch { return reject(); }
  return result;
}

function isPkgPart(value: string, start: number, end: number): boolean {
  if (end <= start) return false;
  if (!isLowerAlphaNum(reflectApply(stringCharCodeAt, value, [start]) as number)) return false;
  for (let i = start + 1; i < end; i++) {
    const ch = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (!isLowerAlphaNum(ch) && ch !== 46 && ch !== 95 && ch !== 45) return false;
  }
  return true;
}

function packageName(value: unknown): string {
  const result = text(value, 160);
  const len = result.length;
  if (len < 1) return reject('UNDECLARED_CRYPTO');
  if (reflectApply(stringCharCodeAt, result, [0]) === 64) {
    let slash = -1;
    for (let i = 1; i < len; i++) {
      if (reflectApply(stringCharCodeAt, result, [i]) === 47) { slash = i; break; }
    }
    if (slash < 2 || !isPkgPart(result, 1, slash) || !isPkgPart(result, slash + 1, len)) {
      return reject('UNDECLARED_CRYPTO');
    }
    return result;
  }
  if (!isPkgPart(result, 0, len)) return reject('UNDECLARED_CRYPTO');
  return result;
}

function isLockPkgSegChar(ch: number): boolean {
  return isLowerAlphaNum(ch) || ch === 46 || ch === 95 || ch === 45;
}

function isLockPackagePath(name: string): boolean {
  const prefix = 'node_modules/';
  let i = 0;
  const len = name.length;
  if (len === 0) return true;
  for (;;) {
    if (i + prefix.length > len) return false;
    for (let k = 0; k < prefix.length; k++) {
      if (reflectApply(stringCharCodeAt, name, [i + k]) !== reflectApply(stringCharCodeAt, prefix, [k])) return false;
    }
    i += prefix.length;
    if (i >= len) return false;
    if (reflectApply(stringCharCodeAt, name, [i]) === 64) {
      i++;
      const scopeStart = i;
      while (i < len && isLockPkgSegChar(reflectApply(stringCharCodeAt, name, [i]) as number)) i++;
      if (i === scopeStart || i >= len || reflectApply(stringCharCodeAt, name, [i]) !== 47) return false;
      i++;
    }
    const pkgStart = i;
    while (i < len && isLockPkgSegChar(reflectApply(stringCharCodeAt, name, [i]) as number)) i++;
    if (i === pkgStart) return false;
    if (i === len) return true;
    if (reflectApply(stringCharCodeAt, name, [i]) !== 47) return false;
    i++;
  }
}

function exactVersion(value: string): boolean {
  // SemVer 2.0.0 rules 9/10: numeric prerelease identifiers have no leading
  // zeroes; build identifiers may have them. Hyphens are valid in either.
  const len = value.length;
  let i = 0;
  for (let part = 0; part < 3; part++) {
    if (part > 0) {
      if (i >= len || reflectApply(stringCharCodeAt, value, [i]) !== 46) return false;
      i++;
    }
    if (i >= len) return false;
    const first = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (first < 48 || first > 57) return false;
    i++;
    if (first === 48) {
      if (i < len) {
        const next = reflectApply(stringCharCodeAt, value, [i]) as number;
        if (next >= 48 && next <= 57) return false;
      }
    } else {
      while (i < len) {
        const ch = reflectApply(stringCharCodeAt, value, [i]) as number;
        if (ch < 48 || ch > 57) break;
        i++;
      }
    }
  }
  if (i < len && reflectApply(stringCharCodeAt, value, [i]) === 45) {
    i++;
    for (;;) {
      const start = i;
      let allDigits = true;
      while (i < len) {
        const ch = reflectApply(stringCharCodeAt, value, [i]) as number;
        if (ch === 46 || ch === 43) break;
        if (!isAlphaNum(ch) && ch !== 45) return false;
        if (ch < 48 || ch > 57) allDigits = false;
        i++;
      }
      const partLen = i - start;
      if (partLen === 0) return false;
      if (allDigits && partLen > 1 && reflectApply(stringCharCodeAt, value, [start]) === 48) return false;
      if (i < len && reflectApply(stringCharCodeAt, value, [i]) === 46) { i++; continue; }
      break;
    }
  }
  if (i < len && reflectApply(stringCharCodeAt, value, [i]) === 43) {
    i++;
    for (;;) {
      const start = i;
      while (i < len) {
        const ch = reflectApply(stringCharCodeAt, value, [i]) as number;
        if (ch === 46) break;
        if (!isAlphaNum(ch) && ch !== 45) return false;
        i++;
      }
      if (i === start) return false;
      if (i < len && reflectApply(stringCharCodeAt, value, [i]) === 46) { i++; continue; }
      break;
    }
  }
  return i === len;
}

function sri(value: string): boolean {
  if (value.length !== 95 || !startsWithLiteral(value, 'sha512-')) return false;
  if (reflectApply(stringCharCodeAt, value, [93]) !== 61 || reflectApply(stringCharCodeAt, value, [94]) !== 61) {
    return false;
  }
  for (let i = 7; i < 93; i++) {
    const ch = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (!isAlphaNum(ch) && ch !== 43 && ch !== 47) return false;
  }
  const last = reflectApply(stringCharCodeAt, value, [92]) as number;
  return last === 65 || last === 81 || last === 103 || last === 119; // A, Q, g, w
}

function isProfileVersion(version: string): boolean {
  const len = version.length;
  if (len < 4) return false;
  // Match /^[A-Za-z0-9][A-Za-z0-9.-]*-v[1-9][0-9]*$/
  let dashV = -1;
  for (let i = len - 1; i >= 2; i--) {
    if (reflectApply(stringCharCodeAt, version, [i - 1]) === 45 &&
        reflectApply(stringCharCodeAt, version, [i]) === 118) {
      dashV = i - 1;
      break;
    }
  }
  if (dashV < 1 || dashV + 2 >= len) return false;
  if (!isAlphaNum(reflectApply(stringCharCodeAt, version, [0]) as number)) return false;
  for (let i = 1; i < dashV; i++) {
    const ch = reflectApply(stringCharCodeAt, version, [i]) as number;
    if (!isAlphaNum(ch) && ch !== 46 && ch !== 45) return false;
  }
  const firstDigit = reflectApply(stringCharCodeAt, version, [dashV + 2]) as number;
  if (firstDigit < 49 || firstDigit > 57) return false;
  for (let i = dashV + 3; i < len; i++) {
    const ch = reflectApply(stringCharCodeAt, version, [i]) as number;
    if (ch < 48 || ch > 57) return false;
  }
  return true;
}

function isObservedBrowserVersion(version: string): boolean {
  // Match /^[0-9]+\.[0-9]+(?:\.[0-9]+){0,2}$/
  const len = version.length;
  let i = 0;
  let parts = 0;
  for (;;) {
    const start = i;
    while (i < len) {
      const ch = reflectApply(stringCharCodeAt, version, [i]) as number;
      if (ch < 48 || ch > 57) break;
      i++;
    }
    if (i === start) return false;
    parts++;
    if (i === len) break;
    if (reflectApply(stringCharCodeAt, version, [i]) !== 46 || parts >= 4) return false;
    i++;
  }
  return parts >= 2 && parts <= 4;
}

function bytesToHex(rawBytes: Uint8Array): string {
  const len = reflectApply(typedArrayByteLengthGet, rawBytes, []) as number;
  let out = '';
  for (let i = 0; i < len; i++) {
    const b = rawBytes[i]!;
    out += HEX[(b >> 4) & 0x0f]! + HEX[b & 0x0f]!;
  }
  return out;
}

function pinPromiseCtor<T>(p: Promise<T>): Promise<T> {
  const d = objectCreate(null) as PropertyDescriptor;
  d.value = NativePromise;
  d.writable = false;
  d.enumerable = false;
  d.configurable = false;
  try { objectDefineProperty(p, 'constructor', d); } catch { /* ignore */ }
  return p;
}

function isSafeNativePromise(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || objectGetPrototypeOf(value) !== promiseProto) return false;
  if (objectGetOwnPropertyDescriptor(value, 'then') !== undefined) return false;
  const ownCtor = objectGetOwnPropertyDescriptor(value, 'constructor');
  if (ownCtor !== undefined) {
    return objectHasOwn(ownCtor, 'value') && ownCtor.value === NativePromise;
  }
  const protoCtor = objectGetOwnPropertyDescriptor(promiseProto, 'constructor');
  return protoCtor !== undefined && objectHasOwn(protoCtor, 'value') && protoCtor.value === NativePromise;
}

function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return pinPromiseCtor((async (): Promise<string> => {
    try {
      const protoCtor = objectGetOwnPropertyDescriptor(promiseProto, 'constructor');
      if (protoCtor === undefined || !objectHasOwn(protoCtor, 'value') || protoCtor.value !== NativePromise) {
        return reject('UNSUPPORTED_RUNTIME');
      }
      const subtle = globalThis.crypto?.subtle;
      if (!subtle || typeof subtle.digest !== 'function') return reject('UNSUPPORTED_RUNTIME');
      const len = reflectApply(typedArrayByteLengthGet, bytes, []) as number;
      const copy = new NativeUint8Array(len);
      reflectApply(typedArraySet, copy, [bytes]);
      const digestPromise: unknown = subtle.digest('SHA-256', copy);
      if (!isSafeNativePromise(digestPromise)) return reject('UNSUPPORTED_RUNTIME');
      const digest: unknown = await digestPromise;
      if (!isGenuineArrayBuffer(digest)) return reject('UNSUPPORTED_RUNTIME');
      const dLen = reflectApply(arrayBufferByteLengthGet, digest, []) as number;
      if (dLen !== 32) return reject('UNSUPPORTED_RUNTIME');
      return bytesToHex(new NativeUint8Array(digest));
    } catch { return reject('UNSUPPORTED_RUNTIME'); }
  })());
}

/** Snapshot every own-data input, including bytes, before the first asynchronous digest. */
function snapshotAll(
  inventory: unknown,
  lockfile: unknown,
  enabledCapabilities: unknown,
  fixtureFiles: unknown,
): { inventory: unknown; lockfile: unknown; enabledCapabilities: unknown; fixtureFiles: unknown } {
  let nodes = 0;
  let characters = 0;
  let byteCount = 0;
  const copy = (value: unknown, depth: number): unknown => {
    if (++nodes > 20000 || depth > 16) return reject();
    if (typeof value === 'string') {
      characters += value.length;
      if (value.length > 65536 || characters > 2 * 1024 * 1024) return reject();
      return value;
    }
    if (value === null || typeof value === 'boolean' || (typeof value === 'number' && numberIsFinite(value))) {
      return value;
    }
    if (typeof value !== 'object') return reject();
    const proto: unknown = objectGetPrototypeOf(value);
    if (proto === u8Proto) {
      if (reflectApply(typedArrayTagGet, value, []) !== 'Uint8Array') return reject();
      const length = reflectApply(typedArrayByteLengthGet, value, []) as number;
      const buffer: unknown = reflectApply(typedArrayBufferGet, value, []);
      if (!isGenuineArrayBuffer(buffer) || length > INVENTORY_LIMITS.fileBytes ||
          (byteCount += length) > INVENTORY_LIMITS.totalFileBytes) {
        return reject();
      }
      const bytes = new NativeUint8Array(length);
      reflectApply(typedArraySet, bytes, [value]);
      return bytes;
    }
    if (arrayIsArray(value)) {
      if (proto !== arrayProto) return reject();
      const lenDesc = objectGetOwnPropertyDescriptor(value, 'length');
      if (!lenDesc || !objectHasOwn(lenDesc, 'value') || typeof lenDesc.value !== 'number' ||
          !numberIsSafeInteger(lenDesc.value) || lenDesc.value < 0 || lenDesc.value > 1024) {
        return reject();
      }
      const length = lenDesc.value;
      const keys = reflectOwnKeys(value);
      if (keys.length !== length + 1) return reject();
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]!;
        if (typeof key !== 'string' || (key !== 'length' && !isCanonicalIndexBelow(key, length))) return reject();
      }
      const out = new NativeArray<unknown>(length);
      for (let index = 0; index < length; index++) {
        const descriptor = objectGetOwnPropertyDescriptor(value, index);
        if (!isOwnEnumData(descriptor)) return reject();
        def(out, index, copy(descriptor.value, depth + 1));
      }
      return out;
    }
    if (isTypedArray(value) || isBoxedString(value)) return reject();
    if (proto !== objectProto && proto !== null) return reject();
    const hasProbe = (idx: string): boolean =>
      objectHasOwn(value, idx) ||
      ((proto === null || !objectHasOwn(objectProto, idx)) && reflectHas(value, idx));
    if (
      (hasProbe('1024') && hasProbe('1025')) ||
      (hasProbe('65535') && hasProbe('65536')) ||
      (hasProbe('1048575') && hasProbe('1048576'))
    ) {
      return reject();
    }
    const keys = reflectOwnKeys(value);
    if (keys.length > 1024) return reject();
    const result: Data = objectCreate(null) as Data;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      if (typeof key !== 'string') return reject();
      const descriptor = objectGetOwnPropertyDescriptor(value, key);
      if (!isOwnEnumData(descriptor)) return reject();
      result[key] = copy(descriptor.value, depth + 1);
    }
    return result;
  };
  const out = objectCreate(null) as {
    inventory: unknown; lockfile: unknown; enabledCapabilities: unknown; fixtureFiles: unknown;
  };
  out.inventory = copy(inventory, 0);
  out.lockfile = copy(lockfile, 0);
  out.enabledCapabilities = copy(enabledCapabilities, 0);
  out.fixtureFiles = copy(fixtureFiles, 0);
  return out;
}

interface Dependency {
  id: string; capability: string; version: string; integrity: string; license: string; runtime: string;
  review: Data; vectors: readonly Data[]; index: number;
}
interface ImplementationEntry { inventoryId: string; packageName?: string; }
interface Capability {
  capability: string; state: CapabilityState; implementations: readonly ImplementationEntry[]; index: number;
}

function isJsonWhitespace(ch: number): boolean {
  return ch === 32 || ch === 9 || ch === 10 || ch === 13;
}

/** The browser profile is the only JSON byte input; JSON.parse alone loses duplicate keys. */
function profileJson(source: string): unknown {
  const parsed: unknown = jsonParse(source);
  const stackKeys = objectCreate(null) as Record<number, Record<string, true> | null>;
  const stackCounts = objectCreate(null) as Record<number, number>;
  let depth = 0;
  let objects = 0;
  const len = source.length;
  for (let index = 0; index < len; index++) {
    const ch = reflectApply(stringCharCodeAt, source, [index]) as number;
    if (ch === 123 || ch === 91) {
      if (depth >= 8 || ++objects > 256) return reject();
      stackKeys[depth] = ch === 123 ? (objectCreate(null) as Record<string, true>) : null;
      stackCounts[depth] = 0;
      depth++;
    } else if (ch === 125 || ch === 93) {
      if (depth <= 0) return reject();
      depth--;
    } else if (ch === 34) {
      const start = index++;
      while (index < len && reflectApply(stringCharCodeAt, source, [index]) !== 34) {
        if (reflectApply(stringCharCodeAt, source, [index]) === 92) index++;
        if (++index >= len) return reject();
      }
      if (index >= len) return reject();
      let next = index + 1;
      while (next < len && isJsonWhitespace(reflectApply(stringCharCodeAt, source, [next]) as number)) next++;
      if (next < len && reflectApply(stringCharCodeAt, source, [next]) === 58) {
        if (depth <= 0) return reject();
        const keys = stackKeys[depth - 1];
        const rawKey = reflectApply(stringSlice, source, [start, index + 1]) as string;
        const key = jsonParse(rawKey) as string;
        if (keys === null || keys === undefined || keys[key] === true || stackCounts[depth - 1]! >= 64) return reject();
        keys[key] = true;
        stackCounts[depth - 1] = stackCounts[depth - 1]! + 1;
      }
    }
  }
  return parsed;
}

function browserProfile(bytes: Uint8Array<ArrayBuffer>, version: string): boolean {
  try {
    const bLen = reflectApply(typedArrayByteLengthGet, bytes, []) as number;
    if (bLen > INVENTORY_LIMITS.profileBytes || !isProfileVersion(version)) return false;
    const decoded = reflectApply(decodeUtf8, decoder, [bytes]) as string;
    const raw = object(profileJson(decoded), PROFILE_FIELDS);
    if (text(raw.profile, 128) !== version) return false;
    const observed = list(raw.observed, 32);
    if (observed.length === 0) return false;
    for (let i = 0; i < observed.length; i++) {
      const row = object(observed[i], OBSERVED_FIELDS);
      for (let j = 0; j < OBSERVED_TEXT_FIELDS.length; j++) text(row[OBSERVED_TEXT_FIELDS[j]!]);
      if (!isObservedBrowserVersion(row.version as string)) return false;
      const checks = list(row.checks, 64);
      if (checks.length === 0) return false;
      for (let j = 0; j < checks.length; j++) text(checks[j]);
    }
    const unassessed = list(raw.unassessed, 64);
    for (let i = 0; i < unassessed.length; i++) text(unassessed[i]);
    return true;
  } catch { return false; }
}

function cmpFinding(a: CryptoFinding, b: CryptoFinding): number {
  if (a.path < b.path) return -1;
  if (a.path > b.path) return 1;
  if (a.code < b.code) return -1;
  if (a.code > b.code) return 1;
  if (a.disposition < b.disposition) return -1;
  if (a.disposition > b.disposition) return 1;
  return 0;
}

export function verifyCryptoInventory(
  inventory: unknown,
  lockfile: unknown,
  enabledCapabilities: unknown,
  fixtureFiles: unknown,
): Promise<CryptoInventoryReport> {
  return pinPromiseCtor(verifyCryptoInventoryInner(inventory, lockfile, enabledCapabilities, fixtureFiles));
}

async function verifyCryptoInventoryInner(
  inventory: unknown,
  lockfile: unknown,
  enabledCapabilities: unknown,
  fixtureFiles: unknown,
): Promise<CryptoInventoryReport> {
  const findingsDict = objectCreate(null) as Record<number, CryptoFinding>;
  const findingSeen = objectCreate(null) as Record<string, true>;
  let findingCount = 0;
  let hasBlocking = false;
  let hasRelease = false;

  const finding = (code: CryptoFindingCode, at: string, state?: CapabilityState): void => {
    const disposition: 'candidate' | 'pending' | 'blocking' =
      state === 'candidate' ? 'candidate' : (code === 'MISSING_REVIEW' && state === 'test-enabled') ? 'pending' : 'blocking';
    const key = code + '\0' + at + '\0' + disposition;
    if (findingSeen[key] === true) return;
    findingSeen[key] = true;
    if (disposition === 'blocking') hasBlocking = true;
    const entry = objectCreate(objectProto) as Record<string, unknown>;
    def(entry, 'code', code);
    def(entry, 'path', at);
    def(entry, 'disposition', disposition);
    findingsDict[findingCount++] = objectFreeze(entry) as unknown as CryptoFinding;
  };

  try {
    const snap = snapshotAll(inventory, lockfile, enabledCapabilities, fixtureFiles);
    inventory = snap.inventory;
    lockfile = snap.lockfile;
    enabledCapabilities = snap.enabledCapabilities;
    fixtureFiles = snap.fixtureFiles;

    const files = objectCreate(null) as Record<string, Uint8Array<ArrayBuffer>>;
    const rawFiles = list(fixtureFiles, INVENTORY_LIMITS.files);
    for (let i = 0; i < rawFiles.length; i++) {
      const raw = object(rawFiles[i], FILE_ENTRY_FIELDS);
      const name = path(raw.path);
      if (files[name] !== undefined || !isUint8ArrayValue(raw.bytes)) return reject();
      files[name] = raw.bytes;
    }

    const enabledListForState = (): unknown[] => list(enabledCapabilities, INVENTORY_LIMITS.capabilities);
    const stateFor = (entry: unknown): CapabilityState | undefined => {
      if (typeof entry !== 'object' || entry === null || objectGetPrototypeOf(entry) !== null) return undefined;
      const capability = (entry as Data).capability;
      const capList = enabledListForState();
      for (let i = 0; i < capList.length; i++) {
        const value = capList[i];
        if (typeof value !== 'object' || value === null || objectGetPrototypeOf(value) !== null) continue;
        const raw = value as Data;
        if (raw.capability === capability &&
            (raw.state === 'candidate' || raw.state === 'test-enabled' || raw.state === 'release-enabled')) {
          return raw.state;
        }
      }
      return 'candidate';
    };

    const dependencies = objectCreate(null) as Record<string, Dependency>;
    const seenInventoryIds = objectCreate(null) as Record<string, true>;
    const invList = list(inventory, INVENTORY_LIMITS.dependencies);
    for (let index = 0; index < invList.length; index++) {
      const entry = invList[index];
      const at = 'inventory/' + index;
      // Reserve claimed IDs before validating the rest of an entry: an invalid
      // candidate placed first cannot hide a duplicate release entry either.
      const claimedId = typeof entry === 'object' && entry !== null && objectGetPrototypeOf(entry) === null
        ? (entry as Data).id
        : undefined;
      if (typeof claimedId === 'string') {
        if (seenInventoryIds[claimedId] === true) { finding('UNSUPPORTED_RUNTIME', at); continue; }
        seenInventoryIds[claimedId] = true;
      }
      try {
        const raw = object(entry, INVENTORY_ALLOWED_FIELDS, INVENTORY_REQUIRED_FIELDS);
        for (let k = 0; k < INVENTORY_PROVENANCE_CHECKS.length; k++) {
          const pair = INVENTORY_PROVENANCE_CHECKS[k]!;
          if (!objectHasOwn(raw, pair[0])) return reject(pair[1]);
        }
        const name = id(raw.id);
        text(raw.primitive);
        url(raw.sourceUrl);
        const review = object(raw.review, REVIEW_FIELDS);
        const revStatus = text(review.status);
        if (revStatus !== 'pending' && revStatus !== 'accepted' && revStatus !== 'rejected') {
          return reject('MISSING_REVIEW');
        }
        text(review.reviewer, 256, true);
        text(review.evidencePath, 256, true);
        if (review.evidencePath) {
          try { path(review.evidencePath); } catch { return reject('MISSING_REVIEW'); }
        }
        if (revStatus === 'accepted') {
          const evPath = review.evidencePath as string;
          const evFile = evPath ? files[evPath] : undefined;
          const evLen = evFile !== undefined ? (reflectApply(typedArrayByteLengthGet, evFile, []) as number) : 0;
          if (!review.reviewer || !evPath || evLen === 0) return reject('MISSING_REVIEW');
        }
        const rawVectors = list(raw.vectors, 16);
        const vectors = new NativeArray<Data>(rawVectors.length);
        for (let v = 0; v < rawVectors.length; v++) {
          const vec = object(rawVectors[v], VECTOR_FIELDS);
          path(vec.path);
          url(vec.provenanceUrl);
          if (!isHexLower64(vec.sha256)) return reject('FIXTURE_HASH_MISMATCH');
          def(vectors, v, vec);
        }
        const version = text(raw.version, 128);
        const integrity = text(raw.integrity, 256);
        const license = text(raw.license, 256, true);
        const runtime = text(raw.runtime);
        if (runtime !== 'npm' && runtime !== 'browser-built-in' && runtime !== 'vendored') {
          return reject('UNSUPPORTED_RUNTIME');
        }
        if ((reflectApply(stringTrim, license, []) as string).length === 0) return reject('MISSING_LICENSE');
        if (runtime === 'npm' && !exactVersion(version)) return reject('UNPINNED_VERSION');
        if (runtime === 'npm' && !sri(integrity)) return reject('INTEGRITY_MISMATCH');
        if (runtime === 'browser-built-in') {
          if (!startsWithLiteral(integrity, 'browser-profile:')) return reject('INTEGRITY_MISMATCH');
          path(reflectApply(stringSlice, integrity, ['browser-profile:'.length]) as string);
        }
        const dep = objectCreate(null) as Dependency;
        dep.id = name;
        dep.capability = id(raw.capability);
        dep.version = version;
        dep.integrity = integrity;
        dep.license = license;
        dep.runtime = runtime;
        dep.review = review;
        dep.vectors = vectors;
        dep.index = index;
        dependencies[name] = dep;
      } catch (error) {
        finding(invalidCode(error) ?? 'UNSUPPORTED_RUNTIME', at, stateFor(entry));
      }
    }

    const capabilities = objectCreate(null) as Record<number, Capability>;
    let capabilityCount = 0;
    const capabilityNames = objectCreate(null) as Record<string, true>;
    let implementationCount = 0;
    const rawCaps = list(enabledCapabilities, INVENTORY_LIMITS.capabilities);
    for (let index = 0; index < rawCaps.length; index++) {
      const raw = object(rawCaps[index], CAPABILITY_FIELDS);
      const name = id(raw.capability);
      const stateText = text(raw.state);
      if (capabilityNames[name] === true ||
          (stateText !== 'candidate' && stateText !== 'test-enabled' && stateText !== 'release-enabled')) {
        return reject();
      }
      capabilityNames[name] = true;
      const state = stateText as CapabilityState;
      if (state === 'release-enabled') hasRelease = true;
      const seen = objectCreate(null) as Record<string, true>;
      const rawImpls = list(raw.implementations, INVENTORY_LIMITS.dependencies);
      const implementations = new NativeArray<ImplementationEntry>(rawImpls.length);
      for (let j = 0; j < rawImpls.length; j++) {
        const item = object(rawImpls[j], IMPLEMENTATION_ALLOWED_FIELDS, IMPLEMENTATION_REQUIRED_FIELDS);
        const inventoryId = id(item.inventoryId);
        if (seen[inventoryId] === true || ++implementationCount > INVENTORY_LIMITS.implementations) return reject();
        seen[inventoryId] = true;
        const implObj = objectCreate(null) as ImplementationEntry;
        implObj.inventoryId = inventoryId;
        if (objectHasOwn(item, 'packageName')) implObj.packageName = packageName(item.packageName);
        def(implementations, j, implObj);
      }
      if (implementations.length === 0) finding('UNDECLARED_CRYPTO', 'capabilities/' + index, state);
      const capObj = objectCreate(null) as Capability;
      capObj.capability = name;
      capObj.state = state;
      capObj.implementations = implementations;
      capObj.index = index;
      capabilities[capabilityCount++] = capObj;
    }

    const lock = object(lockfile, LOCK_ALLOWED_FIELDS, LOCK_REQUIRED_FIELDS);
    if (lock.lockfileVersion !== 3) return reject('UNPINNED_VERSION');
    const packages = object(lock.packages);
    const packageKeys = reflectOwnKeys(packages) as string[];
    if (packageKeys.length > INVENTORY_LIMITS.lockPackages) return reject();
    for (let i = 0; i < packageKeys.length; i++) {
      const name = packageKeys[i]!;
      const entry = packages[name];
      if (name && !isLockPackagePath(name)) return reject();
      const raw = object(entry, ALLOWED_PACKAGE_FIELDS, EMPTY_FIELDS);
      // npm records peer-only installation as metadata, not an exemption from graph or integrity checks.
      if (objectHasOwn(raw, 'peer') && typeof raw.peer !== 'boolean') return reject();
      // npm's optional Linux build bindings select one C library. This narrows
      // installation only. Every entry still goes through the same graph checks.
      if (objectHasOwn(raw, 'libc')) {
        const os = list(raw.os, 1);
        const libc = list(raw.libc, 1);
        if (!name || raw.dev !== true || raw.optional !== true || os.length !== 1 || libc.length !== 1 ||
            os[0] !== 'linux' || (libc[0] !== 'glibc' && libc[0] !== 'musl')) {
          return reject();
        }
      }
    }

    const root = object(packages['']);
    const rootDependencies = root.dependencies === undefined ? (objectCreate(null) as Data) : object(root.dependencies);

    for (let cIdx = 0; cIdx < capabilityCount; cIdx++) {
      const capability = capabilities[cIdx]!;
      const state = capability.state;
      const declared = objectCreate(null) as Record<string, Dependency>;
      const declaredNames = objectCreate(null) as Record<number, string>;
      let declaredCount = 0;

      for (let iIdx = 0; iIdx < capability.implementations.length; iIdx++) {
        const implementation = capability.implementations[iIdx]!;
        const dependency = dependencies[implementation.inventoryId];
        const at = 'capabilities/' + capability.index;
        if (!dependency || dependency.capability !== capability.capability) {
          finding('UNDECLARED_CRYPTO', at, state);
          continue;
        }
        const location = 'inventory/' + dependency.index;
        if ((reflectApply(stringTrim, dependency.license, []) as string).length === 0) {
          finding('MISSING_LICENSE', location, state);
        }
        const review = dependency.review;
        if (review.status !== 'accepted' || typeof review.reviewer !== 'string' ||
            (reflectApply(stringTrim, review.reviewer, []) as string).length === 0 ||
            typeof review.evidencePath !== 'string') {
          finding('MISSING_REVIEW', location, state);
        } else {
          try {
            text(review.reviewer);
            const evidence = files[path(review.evidencePath)];
            const evLen = evidence !== undefined ? (reflectApply(typedArrayByteLengthGet, evidence, []) as number) : 0;
            if (evLen === 0) finding('MISSING_REVIEW', location, state);
          } catch {
            finding('MISSING_REVIEW', location, state);
          }
        }
        if (dependency.vectors.length === 0) finding('MISSING_VECTOR', location, state);
        for (let vIdx = 0; vIdx < dependency.vectors.length; vIdx++) {
          const vector = dependency.vectors[vIdx]!;
          const vectorAt = location + '/vectors/' + vIdx;
          try {
            const name = path(vector.path);
            url(vector.provenanceUrl);
            if (!isHexLower64(vector.sha256)) return reject('FIXTURE_HASH_MISMATCH');
            const bytes = files[name];
            const bLen = bytes !== undefined ? (reflectApply(typedArrayByteLengthGet, bytes, []) as number) : 0;
            if (bLen === 0 || bytes === undefined) finding('MISSING_VECTOR', vectorAt, state);
            else if (await sha256(bytes) !== vector.sha256) finding('FIXTURE_HASH_MISMATCH', vectorAt, state);
          } catch (error) {
            finding(invalidCode(error) ?? 'FIXTURE_HASH_MISMATCH', vectorAt, state);
          }
        }
        if (dependency.runtime === 'npm') {
          if (!implementation.packageName) { finding('UNDECLARED_CRYPTO', location, state); continue; }
          if (declared[implementation.packageName] !== undefined) {
            finding('UNDECLARED_CRYPTO', location, state);
          } else {
            declaredNames[declaredCount++] = implementation.packageName;
          }
          declared[implementation.packageName] = dependency;
          if (!exactVersion(dependency.version)) finding('UNPINNED_VERSION', location, state);
          if (!sri(dependency.integrity)) finding('INTEGRITY_MISMATCH', location, state);
        } else if (dependency.runtime === 'browser-built-in') {
          try {
            if (implementation.packageName || !startsWithLiteral(dependency.integrity, 'browser-profile:')) {
              return reject();
            }
            const profPath = path(reflectApply(stringSlice, dependency.integrity, ['browser-profile:'.length]) as string);
            const profile = files[profPath];
            if (!profile || !browserProfile(profile, dependency.version)) return reject();
          } catch {
            finding('UNSUPPORTED_RUNTIME', location, state);
          }
        } else if (dependency.runtime === 'vendored') {
          // No vendored manifest exists in this project. Never approve it by npm rules.
          finding('UNSUPPORTED_RUNTIME', location, state);
        } else {
          finding('UNSUPPORTED_RUNTIME', location, state);
        }
      }

      const visited = objectCreate(null) as Record<string, true>;
      let visitedCount = 0;
      const visitedNames = objectCreate(null) as Record<string, true>;
      const visit = (name: string, from: string): void => {
        let parent = from;
        let resolved = '';
        for (;;) {
          const candidatePath = (parent ? parent + '/' : '') + 'node_modules/' + name;
          if (objectHasOwn(packages, candidatePath)) { resolved = candidatePath; break; }
          if (!parent) break;
          const boundary = lastIndexOfNodeModules(parent);
          parent = boundary < 0 ? '' : (reflectApply(stringSlice, parent, [0, boundary]) as string);
        }
        if (!resolved) { finding('UNDECLARED_CRYPTO', 'capabilities/' + capability.index + '/graph', state); return; }
        if (visited[resolved] === true) return;
        visited[resolved] = true;
        visitedCount++;
        visitedNames[name] = true;
        if (visitedCount > INVENTORY_LIMITS.lockPackages) return reject();
        const dependency = declared[name];
        const entry = packages[resolved];
        if (!dependency || entry === undefined) {
          finding('UNDECLARED_CRYPTO', 'capabilities/' + capability.index + '/graph', state);
          return;
        }
        const raw = object(entry);
        const location = 'inventory/' + dependency.index;
        if (raw.version !== dependency.version || !exactVersion(text(raw.version, 128))) {
          finding('UNPINNED_VERSION', location, state);
        }
        if (raw.integrity !== dependency.integrity || !sri(dependency.integrity) || raw.link === true) {
          finding('INTEGRITY_MISMATCH', location, state);
        }
        if (raw.license !== dependency.license || (reflectApply(stringTrim, dependency.license, []) as string).length === 0) {
          finding('MISSING_LICENSE', location, state);
        }
        for (let fIdx = 0; fIdx < DEPENDENCY_EDGE_FIELDS.length; fIdx++) {
          const field = DEPENDENCY_EDGE_FIELDS[fIdx]!;
          if (raw[field] === undefined) continue;
          const edges = object(raw[field]);
          const edgeKeys = reflectOwnKeys(edges) as string[];
          for (let eIdx = 0; eIdx < edgeKeys.length; eIdx++) {
            const child = edgeKeys[eIdx]!;
            const version = edges[child];
            packageName(child);
            if (typeof version !== 'string' || !exactVersion(version)) finding('UNPINNED_VERSION', location, state);
            const childDeclaration = declared[child];
            if (!childDeclaration) finding('UNDECLARED_CRYPTO', 'capabilities/' + capability.index + '/graph', state);
            else if (version !== childDeclaration.version) {
              finding('UNPINNED_VERSION', 'inventory/' + childDeclaration.index, state);
            }
            visit(child, resolved);
          }
        }
      };

      for (let dIdx = 0; dIdx < declaredCount; dIdx++) {
        const name = declaredNames[dIdx]!;
        const dependency = declared[name]!;
        if (objectHasOwn(rootDependencies, name)) {
          if (rootDependencies[name] !== dependency.version) {
            finding('UNPINNED_VERSION', 'inventory/' + dependency.index, state);
          }
          visit(name, '');
        }
      }
      for (let dIdx = 0; dIdx < declaredCount; dIdx++) {
        const name = declaredNames[dIdx]!;
        if (visitedNames[name] !== true) finding('UNDECLARED_CRYPTO', 'capabilities/' + capability.index + '/graph', state);
      }
    }
  } catch (error) {
    finding(invalidCode(error) ?? 'UNSUPPORTED_RUNTIME', 'input');
  }

  const sortedFindings = mergeSort(findingsDict, findingCount, cmpFinding);
  const findingsOut = new NativeArray<CryptoFinding>(findingCount);
  for (let i = 0; i < findingCount; i++) def(findingsOut, i, sortedFindings[i]!);

  const report = objectCreate(objectProto) as Record<string, unknown>;
  def(report, 'findings', objectFreeze(findingsOut));
  def(report, 'releaseEligible', hasRelease && !hasBlocking);
  return objectFreeze(report) as unknown as CryptoInventoryReport;
}
