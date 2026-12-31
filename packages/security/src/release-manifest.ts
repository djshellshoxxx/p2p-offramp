/** Bounded G15 offline verifier mechanics, not a release/install authority.
 * No trust root, storage write, network, signing operation or application export.
 * Non-empty deployment entries remain unsupported until their exact wire schema is reconciled.
 * Locator verification is separate in release-locator.ts. Rotation/bootstrap/archive
 * extraction, installation and independent enabled-build review remain gates.
 */
import { MAX_REGISTRY_BYTES, type NetworkV1, type DeploymentV1 } from '../../schemas/index.ts';
import { RegistryService } from '../../domain/index.ts';
import { registerReleaseProof } from './release-proof.ts';

const NativeArray = Array;
const NativeBigInt = BigInt;
const NativeUint8Array = Uint8Array;
const NativeWeakMap = WeakMap;
const arrayIsArray = Array.isArray;
const arrayProto = Array.prototype;
const u8Proto = NativeUint8Array.prototype;
const arrayBufferByteLengthGet = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const abortSignalAbortedGet = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const domExceptionNameGet = Object.getOwnPropertyDescriptor(DOMException.prototype, 'name')!.get!;
const dateNow = Date.now;
const jsonParse = JSON.parse;
const mathFloor = Math.floor;
const numberIsFinite = Number.isFinite;
const numberIsSafeInteger = Number.isSafeInteger;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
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
const registryLoad = RegistryService.prototype.load;
const registryNetwork = RegistryService.prototype.network;
const registryDeployment = RegistryService.prototype.deployment;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringFromCharCode = String.fromCharCode;
const stringValueOf = String.prototype.valueOf;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const symbolIterator = Symbol.iterator;
const typedArrayProto = objectGetPrototypeOf(u8Proto) as object;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get!;
const typedArrayBufferGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'buffer')!.get!;
const typedArraySet = objectGetOwnPropertyDescriptor(typedArrayProto, 'set')!.value as (
  src: ArrayLike<number>, offset?: number,
) => void;
const encoder = new TextEncoder();
const encodeUtf8 = TextEncoder.prototype.encode;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const decodeUtf8 = TextDecoder.prototype.decode;

const HEX = '0123456789abcdef';
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64URL_MAP = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < B64URL.length; i++) table[B64URL.charCodeAt(i)] = i;
  return table;
})();

function def(target: object, key: PropertyKey, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = false;
  desc.configurable = false;
  objectDefineProperty(target, key, desc);
}

function ownProp(target: object, key: PropertyKey): unknown {
  const desc = objectGetOwnPropertyDescriptor(target, key);
  return desc !== undefined && objectHasOwn(desc, 'value') ? desc.value : undefined;
}

function isOwnEnumData(desc: PropertyDescriptor | undefined): desc is PropertyDescriptor & { value: unknown } {
  return desc !== undefined && objectHasOwn(desc, 'enumerable') && desc.enumerable === true &&
    objectHasOwn(desc, 'value');
}

function isTypedArray(value: object): boolean {
  try { return reflectApply(typedArrayTagGet, value, []) !== undefined; } catch { return false; }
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

export const RELEASE_LIMITS = (() => {
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'manifestBytes', 1024 * 1024);
  def(out, 'assets', 10_000);
  def(out, 'bundleBytes', 256 * 1024 * 1024);
  def(out, 'trustedKeys', 32);
  return objectFreeze(out) as Readonly<{
    readonly manifestBytes: 1048576; readonly assets: 10000; readonly bundleBytes: 268435456; readonly trustedKeys: 32;
  }>;
})();

export type ReleaseErrorCode =
  'SIGNATURE_INVALID' | 'KEY_UNTRUSTED' | 'MANIFEST_EXPIRED' | 'RELEASE_ROLLBACK' |
  'ASSET_MISMATCH' | 'MANIFEST_UNSUPPORTED' | 'CANCELLED' | 'UNAVAILABLE';
export interface ReleaseAsset { readonly path: string; readonly bytes: number; readonly sha256: string; }
export interface ReleaseManifest {
  readonly format: 'p2p-offramp-release'; readonly version: 1; readonly channel: string; readonly sequence: number;
  readonly releaseId: string; readonly sourceCommit: string; readonly buildRecipeDigest: string;
  readonly lockfileDigest: string; readonly sbomDigest: string; readonly createdAt: number; readonly expiresAt: number;
  readonly minStorageSchema: number; readonly maxStorageSchema: number; readonly assets: readonly ReleaseAsset[];
  readonly deployments: readonly never[]; readonly predecessorDigest: string | null;
}
export interface ReleaseCheckOptions {
  readonly channel: string;
  readonly assets: readonly { readonly path: string; readonly bytes: Uint8Array }[];
  readonly nowSeconds?: () => number;
  readonly signal?: AbortSignal;
  readonly isCurrent?: () => boolean;
  /** An equal sequence is idempotent only against the same retained manifest digest. */
  readonly installedManifestSha256?: string;
}
export type ReleaseResult = Readonly<{ ok: false; error: Readonly<{ code: ReleaseErrorCode }> }> | Readonly<{
  ok: true;
  value: Readonly<{
    manifest: ReleaseManifest; manifestSha256: string; keyId: string; assetsVerified: true;
    deploymentsVerified: false; releaseEnabled: false;
  }>;
}>;
export interface ReleaseBoundRegistry {
  readonly releaseId: string; readonly manifestSha256: string; readonly registryPath: string;
  readonly liveValidated: false; readonly releaseEnabled: false;
  network(id: string): NetworkV1 | null;
  deployment(networkId: string, deploymentId: string): DeploymentV1 | null;
}
export type ReleaseRegistryResult =
  Readonly<{ ok: false; error: Readonly<{ code: ReleaseErrorCode }> }> |
  Readonly<{ ok: true; value: ReleaseBoundRegistry }>;
interface ReleaseProof {
  readonly manifest: ReleaseManifest; readonly manifestSha256: string;
  readonly signal: unknown; readonly current: (() => boolean) | undefined; readonly clock: () => number;
  lastTime: number; failure: ReleaseErrorCode | undefined;
}
type Data = Record<string, unknown>;

const MANIFEST_FIELDS = objectFreeze([
  'format', 'version', 'channel', 'sequence', 'releaseId', 'sourceCommit', 'buildRecipeDigest', 'lockfileDigest',
  'sbomDigest', 'createdAt', 'expiresAt', 'minStorageSchema', 'maxStorageSchema', 'assets', 'deployments',
  'predecessorDigest',
]);
const ASSET_MANIFEST_FIELDS = objectFreeze(['path', 'bytes', 'sha256']);
const ASSET_INPUT_FIELDS = objectFreeze(['path', 'bytes']);
const JWK_FIELDS = objectFreeze(['kty', 'crv', 'x', 'y', 'key_ops', 'ext']);
const ENVELOPE_FIELDS = objectFreeze(['v', 'keyId', 'alg', 'manifestSha256', 'signature']);
const CHECK_REQUIRED_FIELDS = objectFreeze(['channel', 'assets']);
const CHECK_OPTIONAL_FIELDS = objectFreeze(['nowSeconds', 'signal', 'isCurrent', 'installedManifestSha256']);
const EMPTY_FIELDS = objectFreeze([] as readonly string[]);
const EMPTY_DEPLOYMENTS = objectFreeze(new NativeArray<never>(0));

function makeOk<T>(value: T): Readonly<{ ok: true; value: T }> {
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'ok', true);
  def(out, 'value', value);
  return objectFreeze(out) as unknown as Readonly<{ ok: true; value: T }>;
}

function makeErr(code: ReleaseErrorCode): Readonly<{ ok: false; error: Readonly<{ code: ReleaseErrorCode }> }> {
  const err = objectCreate(objectProto) as Record<string, unknown>;
  def(err, 'code', code);
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'ok', false);
  def(out, 'error', objectFreeze(err));
  return objectFreeze(out) as unknown as Readonly<{ ok: false; error: Readonly<{ code: ReleaseErrorCode }> }>;
}

// Only successful local verifier results acquire identity. No raw assets, keys or signatures are retained.
const proofs = new NativeWeakMap<object, ReleaseProof>();
/** Separate lexical scope: the retained bridge callback cannot capture verification buffers. */
function registerLiveResult(value: Extract<ReleaseResult, { ok: true }>['value']): void {
  registerReleaseProof(value, () => {
    try {
      checkProof(reflectApply(weakMapGet, proofs, [value]) as ReleaseProof);
      return makeOk(value);
    } catch (error) {
      return makeErr(refusalCode(error, 'UNAVAILABLE'));
    }
  });
}

const nativeUtcSeconds = (): number => mathFloor(dateNow() / 1000);

// Native brand check without instanceof or property reads on an arbitrary rejection.
function isNativeDataError(error: unknown): boolean {
  try {
    return reflectApply(domExceptionNameGet, error, []) === 'DataError';
  } catch { return false; }
}

// Identity branding avoids instanceof/property probes on arbitrary thrown proxy values.
const refusalCodes = new NativeWeakMap<object, ReleaseErrorCode>();
class Rejected extends Error {
  readonly code: ReleaseErrorCode;
  constructor(code: ReleaseErrorCode) {
    super('Release verification refused.');
    this.code = code;
    reflectApply(weakMapSet, refusalCodes, [this, code]);
  }
}
const rejectedProto = Rejected.prototype;
function fail(code: ReleaseErrorCode = 'MANIFEST_UNSUPPORTED'): never {
  const err = objectCreate(rejectedProto) as Record<string, unknown>;
  def(err, 'name', 'Error');
  def(err, 'message', 'Release verification refused.');
  def(err, 'code', code);
  reflectApply(weakMapSet, refusalCodes, [err, code]);
  throw err;
}
function refusalCode(error: unknown, fallback: ReleaseErrorCode): ReleaseErrorCode {
  if (typeof error !== 'object' || error === null) return fallback;
  const code = reflectApply(weakMapGet, refusalCodes, [error]) as ReleaseErrorCode | undefined;
  return code !== undefined ? code : fallback;
}

function checkLifetime(signal: unknown, current: (() => boolean) | undefined): void {
  try {
    if (signal !== undefined && reflectApply(abortSignalAbortedGet, signal, []) === true ||
        current && current() !== true) {
      return fail('CANCELLED');
    }
    // The trusted current callback may synchronously revoke the native signal.
    if (signal !== undefined && reflectApply(abortSignalAbortedGet, signal, []) === true) return fail('CANCELLED');
  } catch { return fail('CANCELLED'); }
}

function checkProof(proof: ReleaseProof): void {
  if (proof.failure) return fail(proof.failure);
  try {
    checkLifetime(proof.signal, proof.current);
    if (proof.failure) return fail(proof.failure);
    let now: unknown;
    try { now = proof.clock(); } catch {
      if (!proof.failure) checkLifetime(proof.signal, proof.current);
      return fail('UNAVAILABLE');
    }
    if (proof.failure) return fail(proof.failure);
    checkLifetime(proof.signal, proof.current);
    if (proof.failure) return fail(proof.failure);
    if (typeof now !== 'number' || !numberIsSafeInteger(now) || now < 0 || now < proof.lastTime) {
      return fail('UNAVAILABLE');
    }
    proof.lastTime = now;
    if (now >= proof.manifest.expiresAt) return fail('MANIFEST_EXPIRED');
    if (now < proof.manifest.createdAt) return fail();
  } catch (error) {
    let code: ReleaseErrorCode = refusalCode(error, 'UNAVAILABLE');
    if (!proof.failure) { try { checkLifetime(proof.signal, proof.current); } catch { code = 'CANCELLED'; } }
    code = proof.failure ?? code;
    proof.failure = code;
    return fail(code);
  }
}

function object(
  value: unknown, required: readonly string[], optional: readonly string[] = EMPTY_FIELDS,
  code: ReleaseErrorCode = 'MANIFEST_UNSUPPORTED',
): Data {
  if (typeof value !== 'object' || value === null || arrayIsArray(value)) return fail(code);
  if (isTypedArray(value) || isBoxedString(value)) return fail(code);
  const proto: unknown = objectGetPrototypeOf(value);
  if (proto !== objectProto && proto !== null) return fail(code);
  const expected = objectCreate(null) as Record<string, true>;
  for (let i = 0; i < required.length; i++) expected[required[i]!] = true;
  for (let i = 0; i < optional.length; i++) expected[optional[i]!] = true;
  if (
    expected['0'] !== true &&
    (objectHasOwn(value, '0') ||
      ((proto === null || !objectHasOwn(objectProto, '0')) && reflectHas(value, '0')))
  ) {
    return fail(code);
  }
  if (expected['length'] !== true && objectHasOwn(value, 'length')) return fail(code);
  const result: Data = objectCreate(null) as Data;
  for (let i = 0; i < required.length; i++) {
    const key = required[i]!;
    const descriptor = objectGetOwnPropertyDescriptor(value, key);
    if (!isOwnEnumData(descriptor)) return fail(code);
    def(result, key, descriptor.value);
  }
  for (let i = 0; i < optional.length; i++) {
    const key = optional[i]!;
    const descriptor = objectGetOwnPropertyDescriptor(value, key);
    if (!descriptor) continue;
    if (!isOwnEnumData(descriptor)) return fail(code);
    def(result, key, descriptor.value);
  }
  const keys = reflectOwnKeys(value);
  if (keys.length > required.length + optional.length) return fail(code);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (typeof key !== 'string' || expected[key] !== true) return fail(code);
  }
  return result;
}

function array(value: unknown, max: number, code: ReleaseErrorCode = 'MANIFEST_UNSUPPORTED'): unknown[] {
  if (typeof value !== 'object' || value === null || !arrayIsArray(value) ||
      objectGetPrototypeOf(value) !== arrayProto) {
    return fail(code);
  }
  const lenDesc = objectGetOwnPropertyDescriptor(value, 'length');
  if (
    !lenDesc || !objectHasOwn(lenDesc, 'value') || typeof lenDesc.value !== 'number' ||
    !numberIsSafeInteger(lenDesc.value) || lenDesc.value < 0 || lenDesc.value > max
  ) {
    return fail(code);
  }
  const length = lenDesc.value;
  const keys = reflectOwnKeys(value);
  if (keys.length !== length + 1) return fail(code);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (typeof key !== 'string' || (key !== 'length' && !isCanonicalIndexBelow(key, length))) return fail(code);
  }
  const out = new NativeArray<unknown>(length);
  for (let index = 0; index < length; index++) {
    const descriptor = objectGetOwnPropertyDescriptor(value, index);
    if (!isOwnEnumData(descriptor)) return fail(code);
    def(out, index, descriptor.value);
  }
  return out;
}

function integer(value: unknown, min = 0, max = MAX_SAFE): number {
  if (typeof value !== 'number' || !numberIsSafeInteger(value) || value < min || value > max) return fail();
  return value;
}

function wellFormed(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const unit = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (i + 1 >= value.length) return false;
      const next = reflectApply(stringCharCodeAt, value, [++i]) as number;
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function text(value: unknown, max = 128): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > max || !wellFormed(value)) return fail();
  return value;
}

function isHexLower(value: unknown, length: number): value is string {
  if (typeof value !== 'string' || value.length !== length) return false;
  for (let i = 0; i < length; i++) {
    const ch = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (!((ch >= 48 && ch <= 57) || (ch >= 97 && ch <= 102))) return false;
  }
  return true;
}

function hex(value: unknown): string {
  if (!isHexLower(value, 64)) return fail();
  return value;
}

function asciiLower(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const ch = reflectApply(stringCharCodeAt, value, [i]) as number;
    out += stringFromCharCode(ch >= 65 && ch <= 90 ? ch + 32 : ch);
  }
  return out;
}

function path(value: unknown): string {
  const result = text(value, 240);
  if (reflectApply(stringCharCodeAt, result, [0]) === 47) return fail();
  let segStart = 0;
  for (let i = 0; i <= result.length; i++) {
    const ch = i < result.length ? reflectApply(stringCharCodeAt, result, [i]) as number : 47;
    if (ch === 47) {
      const segLen = i - segStart;
      if (segLen === 0) return fail();
      if (segLen === 1 && reflectApply(stringCharCodeAt, result, [segStart]) === 46) return fail();
      if (segLen === 2 && reflectApply(stringCharCodeAt, result, [segStart]) === 46 &&
          reflectApply(stringCharCodeAt, result, [segStart + 1]) === 46) return fail();
      segStart = i + 1;
    } else {
      const ok = (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) ||
        ch === 46 || ch === 95 || ch === 45;
      if (!ok) return fail();
    }
  }
  return result;
}

function bytes(value: unknown, max: number, code: ReleaseErrorCode): Uint8Array<ArrayBuffer> {
  if (typeof value !== 'object' || value === null) return fail(code);
  if (objectGetPrototypeOf(value) !== u8Proto) return fail(code);
  let length: number;
  let backing: unknown;
  try {
    if (reflectApply(typedArrayTagGet, value, []) !== 'Uint8Array') return fail(code);
    length = reflectApply(typedArrayByteLengthGet, value, []) as number;
    backing = reflectApply(typedArrayBufferGet, value, []);
  } catch { return fail(code); }
  if (!isGenuineArrayBuffer(backing) || length > max) return fail(code);
  const copy = new NativeUint8Array(length);
  try {
    reflectApply(typedArraySet, copy, [value]);
  } catch { return fail(code); }
  return copy;
}

function decodeBase64urlLocal(input: unknown, exactBytes: number, code: ReleaseErrorCode): Uint8Array<ArrayBuffer> {
  const rem = exactBytes % 3;
  const expectedLen = ((exactBytes - rem) / 3) * 4 + (rem === 0 ? 0 : rem === 1 ? 2 : 3);
  if (typeof input !== 'string' || input.length !== expectedLen) return fail(code);
  const out = new NativeUint8Array(exactBytes);
  let o = 0;
  const full = expectedLen - (rem === 0 ? 0 : rem === 1 ? 2 : 3);
  for (let i = 0; i < full; i += 4) {
    const c0 = reflectApply(stringCharCodeAt, input, [i]) as number;
    const c1 = reflectApply(stringCharCodeAt, input, [i + 1]) as number;
    const c2 = reflectApply(stringCharCodeAt, input, [i + 2]) as number;
    const c3 = reflectApply(stringCharCodeAt, input, [i + 3]) as number;
    if (c0 >= 128 || c1 >= 128 || c2 >= 128 || c3 >= 128) return fail(code);
    const v0 = B64URL_MAP[c0]!;
    const v1 = B64URL_MAP[c1]!;
    const v2 = B64URL_MAP[c2]!;
    const v3 = B64URL_MAP[c3]!;
    if ((v0 | v1 | v2 | v3) < 0) return fail(code);
    const n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[o++] = (n >> 16) & 0xff;
    out[o++] = (n >> 8) & 0xff;
    out[o++] = n & 0xff;
  }
  if (rem === 1) {
    const c0 = reflectApply(stringCharCodeAt, input, [full]) as number;
    const c1 = reflectApply(stringCharCodeAt, input, [full + 1]) as number;
    if (c0 >= 128 || c1 >= 128) return fail(code);
    const v0 = B64URL_MAP[c0]!;
    const v1 = B64URL_MAP[c1]!;
    if ((v0 | v1) < 0 || (v1 & 0x0f) !== 0) return fail(code);
    out[o++] = (v0 << 2) | (v1 >> 4);
  } else if (rem === 2) {
    const c0 = reflectApply(stringCharCodeAt, input, [full]) as number;
    const c1 = reflectApply(stringCharCodeAt, input, [full + 1]) as number;
    const c2 = reflectApply(stringCharCodeAt, input, [full + 2]) as number;
    if (c0 >= 128 || c1 >= 128 || c2 >= 128) return fail(code);
    const v0 = B64URL_MAP[c0]!;
    const v1 = B64URL_MAP[c1]!;
    const v2 = B64URL_MAP[c2]!;
    if ((v0 | v1 | v2) < 0 || (v2 & 0x03) !== 0) return fail(code);
    const n = (v0 << 12) | (v1 << 6) | v2;
    out[o++] = (n >> 10) & 0xff;
    out[o++] = (n >> 2) & 0xff;
  }
  return out;
}

function serializeJsonString(value: string): string {
  if (!wellFormed(value)) return fail();
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const ch = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (ch === 34) out += '\\"';
    else if (ch === 92) out += '\\\\';
    else if (ch === 8) out += '\\b';
    else if (ch === 12) out += '\\f';
    else if (ch === 10) out += '\\n';
    else if (ch === 13) out += '\\r';
    else if (ch === 9) out += '\\t';
    else if (ch < 0x20) out += '\\u00' + HEX[(ch >> 4) & 0x0f]! + HEX[ch & 0x0f]!;
    else out += stringFromCharCode(ch);
  }
  return out + '"';
}

function sortStrings(keys: Record<number, string>, n: number): Record<number, string> {
  if (n <= 1) return keys;
  let src = keys;
  let dst = objectCreate(null) as Record<number, string>;
  for (let width = 1; width < n; width <<= 1) {
    for (let left = 0; left < n; left += width << 1) {
      const mid = left + width < n ? left + width : n;
      const right = left + (width << 1) < n ? left + (width << 1) : n;
      let i = left;
      let j = mid;
      let k = left;
      while (i < mid && j < right) {
        if (src[i]! <= src[j]!) dst[k++] = src[i++]!;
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

/** Only parsed JSON enters this function. It never calls a caller's toJSON/getters.
 * Canonical byte equality also rejects duplicate keys/escapes/numeric aliases lost by JSON.parse.
 * No normalization: property sorting uses ECMAScript UTF-16 order, as RFC8785 requires.
 */
function makeCounter(): { nodes: number } {
  const c = objectCreate(null) as { nodes: number };
  c.nodes = 0;
  return c;
}

function canonical(value: unknown, depth = 0, counter = makeCounter()): string {
  if (depth > 8 || ++counter.nodes > 70_000) return fail();
  if (typeof value === 'string') return serializeJsonString(value);
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return numberIsFinite(value) ? (value === 0 ? '0' : '' + value) : fail();
  if (arrayIsArray(value)) {
    let out = '[';
    for (let i = 0; i < value.length; i++) {
      if (i > 0) out += ',';
      out += canonical(ownProp(value, i), depth + 1, counter);
    }
    return out + ']';
  }
  if (typeof value !== 'object') return fail();
  const rawKeys = reflectOwnKeys(value);
  const keyCount = rawKeys.length;
  const strKeys = objectCreate(null) as Record<number, string>;
  for (let i = 0; i < keyCount; i++) {
    const k = rawKeys[i]!;
    if (typeof k !== 'string') return fail();
    strKeys[i] = k;
  }
  const sorted = sortStrings(strKeys, keyCount);
  let out = '{';
  for (let i = 0; i < keyCount; i++) {
    if (i > 0) out += ',';
    const key = sorted[i]!;
    out += serializeJsonString(key) + ':' + canonical(ownProp(value, key), depth + 1, counter);
  }
  return out + '}';
}

function manifest(raw: Uint8Array<ArrayBuffer>): ReleaseManifest {
  const source = reflectApply(decodeUtf8, decoder, [raw]) as string;
  // Bound nesting before JSON.parse allocates a deeply nested object graph. Quoted braces are inert.
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let i = 0; i < source.length; i++) {
    const ch = reflectApply(stringCharCodeAt, source, [i]) as number;
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === 92) escaped = true;
      else if (ch === 34) quoted = false;
    } else if (ch === 34) {
      quoted = true;
    } else if (ch === 91 || ch === 123) {
      if (++depth > 8) return fail();
    } else if (ch === 93 || ch === 125) {
      depth--;
    }
  }
  const parsed: unknown = jsonParse(source);
  if (canonical(parsed) !== source) return fail();
  const m = object(parsed, MANIFEST_FIELDS);
  if (m.format !== 'p2p-offramp-release' || m.version !== 1) return fail();
  const channel = text(m.channel, 64);
  const sequence = integer(m.sequence, 1);
  const releaseId = text(m.releaseId);
  const sourceCommit = text(m.sourceCommit, 64);
  if (!isHexLower(sourceCommit, 40) && !isHexLower(sourceCommit, 64)) return fail();
  const createdAt = integer(m.createdAt);
  const expiresAt = integer(m.expiresAt);
  if (expiresAt <= createdAt || expiresAt - createdAt > 30 * 86400) return fail();
  const minStorageSchema = integer(m.minStorageSchema);
  const maxStorageSchema = integer(m.maxStorageSchema, minStorageSchema);
  const rawAssets = array(m.assets, RELEASE_LIMITS.assets);
  const assets = new NativeArray<ReleaseAsset>(rawAssets.length);
  const seen = objectCreate(null) as Record<string, true>;
  let total = 0;
  let previous = '';
  for (let i = 0; i < rawAssets.length; i++) {
    const asset = object(rawAssets[i], ASSET_MANIFEST_FIELDS);
    const name = path(asset.path);
    const length = integer(asset.bytes, 0, RELEASE_LIMITS.bundleBytes);
    const folded = asciiLower(name);
    if (name <= previous || seen[folded] === true || (total += length) > RELEASE_LIMITS.bundleBytes) return fail();
    seen[folded] = true;
    previous = name;
    const entry = objectCreate(objectProto) as Record<string, unknown>;
    def(entry, 'path', name);
    def(entry, 'bytes', length);
    def(entry, 'sha256', hex(asset.sha256));
    def(assets, i, objectFreeze(entry) as unknown as ReleaseAsset);
  }
  if (array(m.deployments, RELEASE_LIMITS.assets).length) return fail();
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'format', 'p2p-offramp-release');
  def(out, 'version', 1);
  def(out, 'channel', channel);
  def(out, 'sequence', sequence);
  def(out, 'releaseId', releaseId);
  def(out, 'sourceCommit', sourceCommit);
  def(out, 'buildRecipeDigest', hex(m.buildRecipeDigest));
  def(out, 'lockfileDigest', hex(m.lockfileDigest));
  def(out, 'sbomDigest', hex(m.sbomDigest));
  def(out, 'createdAt', createdAt);
  def(out, 'expiresAt', expiresAt);
  def(out, 'minStorageSchema', minStorageSchema);
  def(out, 'maxStorageSchema', maxStorageSchema);
  def(out, 'assets', objectFreeze(assets));
  def(out, 'deployments', EMPTY_DEPLOYMENTS);
  def(out, 'predecessorDigest', m.predecessorDigest === null ? null : hex(m.predecessorDigest));
  return objectFreeze(out) as unknown as ReleaseManifest;
}

/** Internal discovery index only. No signature, asset verification or proof registration occurs. */
export function readUntrustedReleaseManifest(
  input: unknown,
): Readonly<{ ok: true; value: ReleaseManifest }> | Readonly<{ ok: false; error: Readonly<{ code: ReleaseErrorCode }> }> {
  try {
    return makeOk(manifest(bytes(input, RELEASE_LIMITS.manifestBytes, 'MANIFEST_UNSUPPORTED')));
  } catch (error) {
    return makeErr(refusalCode(error, 'MANIFEST_UNSUPPORTED'));
  }
}

function makeVerifyUsages(): KeyUsage[] {
  const usages = new NativeArray<KeyUsage>(1);
  def(usages, 0, 'verify');
  const symDesc = objectCreate(null) as PropertyDescriptor;
  symDesc.value = () => {
    let done = false;
    const iter = objectCreate(null) as { next: () => IteratorResult<KeyUsage, undefined> };
    iter.next = () => {
      const r = objectCreate(null) as { done: boolean; value: KeyUsage | undefined };
      if (done) {
        r.done = true;
        r.value = undefined;
        return r as IteratorReturnResult<undefined>;
      }
      done = true;
      r.done = false;
      r.value = 'verify';
      return r as IteratorYieldResult<KeyUsage>;
    };
    return iter;
  };
  symDesc.enumerable = false;
  symDesc.writable = false;
  symDesc.configurable = false;
  objectDefineProperty(usages, symbolIterator, symDesc);
  return objectFreeze(usages) as unknown as KeyUsage[];
}

function publicKeys(input: unknown): readonly JsonWebKey[] {
  try {
    const rawKeys = array(input, RELEASE_LIMITS.trustedKeys, 'KEY_UNTRUSTED');
    const out = new NativeArray<JsonWebKey>(rawKeys.length);
    for (let i = 0; i < rawKeys.length; i++) {
      const key = object(rawKeys[i], JWK_FIELDS, EMPTY_FIELDS, 'KEY_UNTRUSTED');
      const ops = array(key.key_ops, 1, 'KEY_UNTRUSTED');
      if (key.kty !== 'EC' || key.crv !== 'P-256' || key.ext !== true || ops.length !== 1 || ops[0] !== 'verify') {
        return fail('KEY_UNTRUSTED');
      }
      decodeBase64urlLocal(key.x, 32, 'KEY_UNTRUSTED');
      decodeBase64urlLocal(key.y, 32, 'KEY_UNTRUSTED');
      const jwk = objectCreate(null) as Record<string, unknown>;
      def(jwk, 'kty', 'EC');
      def(jwk, 'crv', 'P-256');
      def(jwk, 'x', key.x as string);
      def(jwk, 'y', key.y as string);
      def(jwk, 'key_ops', makeVerifyUsages());
      def(jwk, 'ext', true);
      def(out, i, objectFreeze(jwk) as unknown as JsonWebKey);
    }
    return objectFreeze(out);
  } catch { return fail('KEY_UNTRUSTED'); }
}

interface AssetMap {
  readonly byPath: Record<string, Uint8Array<ArrayBuffer>>;
  readonly count: number;
}

function assetSnapshot(input: unknown): AssetMap {
  try {
    const records = array(input, RELEASE_LIMITS.assets, 'ASSET_MISMATCH');
    const byPath = objectCreate(null) as Record<string, Uint8Array<ArrayBuffer>>;
    const folded = objectCreate(null) as Record<string, true>;
    let remaining = RELEASE_LIMITS.bundleBytes;
    for (let i = 0; i < records.length; i++) {
      const asset = object(records[i], ASSET_INPUT_FIELDS, EMPTY_FIELDS, 'ASSET_MISMATCH');
      const name = path(asset.path);
      const lower = asciiLower(name);
      if (folded[lower] === true) return fail('ASSET_MISMATCH');
      const content = bytes(asset.bytes, remaining, 'ASSET_MISMATCH');
      const len = reflectApply(typedArrayByteLengthGet, content, []) as number;
      remaining -= len;
      byPath[name] = content;
      folded[lower] = true;
    }
    const out = objectCreate(null) as Record<string, unknown>;
    out.byPath = byPath;
    out.count = records.length;
    return out as unknown as AssetMap;
  } catch { return fail('ASSET_MISMATCH'); }
}

// Public P-256 order from RFC6979 A.2.5. This is wire range validation, not ECDSA implementation.
const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
function signature(input: unknown): Uint8Array<ArrayBuffer> {
  try {
    const value = decodeBase64urlLocal(input, 64, 'SIGNATURE_INVALID');
    for (let s = 0; s < 2; s++) {
      const start = s === 0 ? 0 : 32;
      let scalar = 0n;
      for (let i = start; i < start + 32; i++) scalar = (scalar << 8n) | NativeBigInt(value[i]!);
      if (scalar === 0n || scalar >= P256_ORDER) return fail('SIGNATURE_INVALID');
    }
    return value;
  } catch { return fail('SIGNATURE_INVALID'); }
}

const domain = reflectApply(encodeUtf8, encoder, ['p2p-offramp/release/v1\n']) as Uint8Array;
const domainLength = reflectApply(typedArrayByteLengthGet, domain, []) as number;

function bytesToHex(rawBytes: Uint8Array): string {
  const len = reflectApply(typedArrayByteLengthGet, rawBytes, []) as number;
  let out = '';
  for (let i = 0; i < len; i++) {
    const b = rawBytes[i]!;
    out += HEX[(b >> 4) & 0x0f]! + HEX[b & 0x0f]!;
  }
  return out;
}

/** Caller supplies the independently trusted key set, expected channel and retained sequence/digest.
 * This function verifies only the supported offline manifest/asset profile. It never promotes/installs,
 * persists rollback state, treats an adjacent key as trusted, or authenticates the initial JS host.
 */
export async function verifyRelease(
  input: unknown, detached: unknown, trustedKeys: unknown, highestSequence: unknown, options: ReleaseCheckOptions,
): Promise<ReleaseResult> {
  let lifetime = (): void => undefined;
  try {
    const opts = object(options, CHECK_REQUIRED_FIELDS, CHECK_OPTIONAL_FIELDS);
    const expectedChannel = text(opts.channel, 64);
    const highest = integer(highestSequence);
    if (opts.nowSeconds !== undefined && typeof opts.nowSeconds !== 'function' ||
        opts.isCurrent !== undefined && typeof opts.isCurrent !== 'function') {
      return fail();
    }
    const signal = opts.signal;
    const current = opts.isCurrent as (() => boolean) | undefined;
    lifetime = () => checkLifetime(signal, current);
    lifetime();
    const raw = bytes(input, RELEASE_LIMITS.manifestBytes, 'MANIFEST_UNSUPPORTED');
    const env = object(detached, ENVELOPE_FIELDS);
    if (env.v !== 1 || env.alg !== 'ES256-P1363') return fail();
    const keyId = hex(env.keyId);
    const expectedDigest = hex(env.manifestSha256);
    const sig = signature(env.signature);
    const keys = publicKeys(trustedKeys);
    const actualAssets = assetSnapshot(opts.assets);
    const m = manifest(raw);
    const installedDigest = opts.installedManifestSha256 === undefined ? undefined : hex(opts.installedManifestSha256);
    const clock = (opts.nowSeconds as (() => number) | undefined) ?? nativeUtcSeconds;
    let lastTime = -1;
    const guard = (): void => {
      lifetime();
      let now: unknown;
      try { now = clock(); } catch { lifetime(); return fail('UNAVAILABLE'); }
      lifetime();
      if (typeof now !== 'number' || !numberIsSafeInteger(now) || now < 0 || now < lastTime) return fail('UNAVAILABLE');
      lastTime = now;
      if (now >= m.expiresAt) return fail('MANIFEST_EXPIRED');
      if (now < m.createdAt || m.channel !== expectedChannel) return fail();
    };
    guard();
    let subtle: SubtleCrypto | undefined;
    try { subtle = globalThis.crypto?.subtle; } catch { lifetime(); return fail('UNAVAILABLE'); }
    if (!subtle) return fail('UNAVAILABLE');
    const hash = async (value: Uint8Array<ArrayBuffer>): Promise<string> => {
      let digest: ArrayBuffer;
      try { digest = await subtle.digest('SHA-256', value); } catch { lifetime(); return fail('UNAVAILABLE'); }
      guard();
      if (!isGenuineArrayBuffer(digest)) return fail('UNAVAILABLE');
      const dLen = reflectApply(arrayBufferByteLengthGet, digest, []) as number;
      if (dLen !== 32) return fail('UNAVAILABLE');
      return bytesToHex(new NativeUint8Array(digest));
    };
    const digest = await hash(raw);
    if (digest !== expectedDigest) return fail('SIGNATURE_INVALID');
    if (m.sequence < highest || m.sequence === highest && digest !== installedDigest) return fail('RELEASE_ROLLBACK');
    let selected: JsonWebKey | undefined;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const thumbprint = '{"crv":"P-256","kty":"EC","x":"' + (ownProp(k, 'x') as string) +
        '","y":"' + (ownProp(k, 'y') as string) + '"}';
      const thumbBytes = reflectApply(encodeUtf8, encoder, [thumbprint]) as Uint8Array<ArrayBuffer>;
      if (await hash(thumbBytes) === keyId) { selected = k; break; }
    }
    if (!selected) return fail('KEY_UNTRUSTED');
    const importAlg = objectCreate(null) as Record<string, unknown>;
    def(importAlg, 'name', 'ECDSA');
    def(importAlg, 'namedCurve', 'P-256');
    const importUsages = makeVerifyUsages();
    let key: CryptoKey;
    try { key = await subtle.importKey('jwk', selected, importAlg as unknown as EcKeyImportParams, false, importUsages); }
    catch (error) { lifetime(); return fail(isNativeDataError(error) ? 'KEY_UNTRUSTED' : 'UNAVAILABLE'); }
    guard();
    const rawLen = reflectApply(typedArrayByteLengthGet, raw, []) as number;
    const payload = new NativeUint8Array(domainLength + rawLen);
    reflectApply(typedArraySet, payload, [domain, 0]);
    reflectApply(typedArraySet, payload, [raw, domainLength]);
    const verifyAlg = objectCreate(null) as Record<string, unknown>;
    def(verifyAlg, 'name', 'ECDSA');
    def(verifyAlg, 'hash', 'SHA-256');
    let valid: boolean;
    try { valid = await subtle.verify(verifyAlg as unknown as EcdsaParams, key, sig, payload); }
    catch { lifetime(); return fail('UNAVAILABLE'); }
    guard();
    if (valid !== true) return fail('SIGNATURE_INVALID');
    if (actualAssets.count !== m.assets.length) return fail('ASSET_MISMATCH');
    for (let i = 0; i < m.assets.length; i++) {
      const asset = m.assets[i]!;
      const content = actualAssets.byPath[asset.path];
      if (!content) return fail('ASSET_MISMATCH');
      const contentLen = reflectApply(typedArrayByteLengthGet, content, []) as number;
      if (contentLen !== asset.bytes || await hash(content) !== asset.sha256) return fail('ASSET_MISMATCH');
    }
    guard();
    const valueObj = objectCreate(objectProto) as Record<string, unknown>;
    def(valueObj, 'manifest', m);
    def(valueObj, 'manifestSha256', digest);
    def(valueObj, 'keyId', keyId);
    def(valueObj, 'assetsVerified', true);
    def(valueObj, 'deploymentsVerified', false);
    def(valueObj, 'releaseEnabled', false);
    const value = objectFreeze(valueObj) as unknown as Extract<ReleaseResult, { ok: true }>['value'];
    const proofObj = objectCreate(null) as Record<string, unknown>;
    proofObj.manifest = m;
    proofObj.manifestSha256 = digest;
    proofObj.signal = signal;
    proofObj.current = current;
    proofObj.clock = clock;
    proofObj.lastTime = lastTime;
    proofObj.failure = undefined;
    reflectApply(weakMapSet, proofs, [value, proofObj as unknown as ReleaseProof]);
    registerLiveResult(value);
    return makeOk(value);
  } catch (error) {
    let code: ReleaseErrorCode = refusalCode(error, 'MANIFEST_UNSUPPORTED');
    try { lifetime(); } catch { code = 'CANCELLED'; }
    return makeErr(code);
  }
}

/** Wrap in a separate scope: retain parsed public registry data and the small lease, never raw assets. */
function guardedRegistry(service: RegistryService, proof: ReleaseProof, registryPath: string): ReleaseBoundRegistry {
  def(service, 'network', registryNetwork);
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'releaseId', proof.manifest.releaseId);
  def(out, 'manifestSha256', proof.manifestSha256);
  def(out, 'registryPath', registryPath);
  def(out, 'liveValidated', false);
  def(out, 'releaseEnabled', false);
  def(out, 'network', (id: string): NetworkV1 | null => {
    try {
      checkProof(proof);
      const val = reflectApply(registryNetwork, service, [id]);
      checkProof(proof);
      return val;
    } catch { return null; }
  });
  def(out, 'deployment', (networkId: string, deploymentId: string): DeploymentV1 | null => {
    try {
      checkProof(proof);
      const val = reflectApply(registryDeployment, service, [networkId, deploymentId]);
      checkProof(proof);
      return val;
    } catch { return null; }
  });
  return objectFreeze(out) as unknown as ReleaseBoundRegistry;
}

/** G15→G11 offline composition. registryPath is the composition root's expected artifact location,
 * not an automatically selected/scanned JSON file. Only the exact in-memory verifier value is accepted;
 * serialized/cloned projections have no authority. Callers must recheck current lookups before use and
 * invalidate their proof context when trust/channel/update authority changes. No live-chain grant exists.
 */
export async function createReleaseRegistry(
  verified: unknown, registryPath: unknown, input: unknown,
): Promise<ReleaseRegistryResult> {
  let proof: ReleaseProof | undefined;
  try {
    if (typeof verified !== 'object' || verified === null) return fail();
    proof = reflectApply(weakMapGet, proofs, [verified]) as ReleaseProof | undefined;
    if (!proof) return fail();
    checkProof(proof);
    let name: string;
    try { name = path(registryPath); } catch { return fail('ASSET_MISMATCH'); }
    let expected: ReleaseAsset | undefined;
    const assets = proof.manifest.assets;
    for (let i = 0; i < assets.length; i++) {
      const candidate = assets[i]!;
      if (candidate.path === name) { expected = candidate; break; }
    }
    if (!expected) return fail('ASSET_MISMATCH');
    const raw = bytes(input, MAX_REGISTRY_BYTES, 'ASSET_MISMATCH');
    const rawLen = reflectApply(typedArrayByteLengthGet, raw, []) as number;
    if (rawLen !== expected.bytes) return fail('ASSET_MISMATCH');
    const service = new RegistryService();
    const loaded = await reflectApply(registryLoad, service, [raw, expected.sha256]);
    checkProof(proof);
    if (!loaded.ok) {
      return fail(
        loaded.error.code === 'INTEGRITY_FAILURE'
          ? 'ASSET_MISMATCH'
          : loaded.error.code === 'UNAVAILABLE'
            ? 'UNAVAILABLE'
            : 'MANIFEST_UNSUPPORTED',
      );
    }
    if (loaded.value.releaseId !== proof.manifest.releaseId) return fail();
    return makeOk(guardedRegistry(service, proof, name));
  } catch (error) {
    let code: ReleaseErrorCode = refusalCode(error, 'UNAVAILABLE');
    if (proof) { try { checkProof(proof); } catch (guardError) { code = refusalCode(guardError, 'UNAVAILABLE'); } }
    return makeErr(code);
  }
}
