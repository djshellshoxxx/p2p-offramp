/** One purpose-bound encrypted template row. No trade identity, wallet or network capability. */
import { TRADE_DRAFT_RECORD_ID, TRADE_DRAFT_LIBRARY_FORMAT, TRADE_DRAFT_SCHEMA_VERSION, MAX_REVISION, MAX_TRADE_TEMPLATES, MAX_TRADE_DRAFT_LIBRARY_BYTES,
  parseTradeDraftChange, parseTradeDraftLibrary, decodeTradeDraftLibraryPayload,
  ValidationError, intentData, type TradeDraftLibraryV1, type TradeDraftChangeV1,
  type VaultService, type VaultSessionAuthority, type VaultSession, type VaultSessionLease,
  type PrivateRecordV1, type Result, type VaultErrorCode } from '../../schemas/index.ts';

export type TradeDraftVault = Pick<VaultService, 'list' | 'commit'> & VaultSessionAuthority;
export interface TradeDraftStoreOptions {
  readonly vault: TradeDraftVault; readonly session: VaultSession;
  readonly isCurrent?: () => boolean; readonly randomBytes?: (length: number) => Uint8Array;
  /** Constructor-owned monotonic clock; never an imported preview timestamp. */
  readonly now?: () => number;
}
export interface TradeDraftLibraryState { readonly revision: number; readonly library: TradeDraftLibraryV1; }
export interface TradeDraftChangePreview {
  readonly previewId: string; readonly revision: number; readonly change: TradeDraftChangeV1;
  readonly affectedTemplateCount: number; readonly clearsRepeatDefault: boolean;
  readonly logicalOnly: true; readonly backupAndRemoteCopiesUnaffected: true;
}
export interface TradeDraftChangeConsent { readonly reviewed: true; readonly logicalOnly: true; readonly backupAndRemoteLimitsAcknowledged: true; }
export interface TradeDraftChangeReceipt { readonly revision: number; readonly changed: boolean; readonly persisted: true; readonly sessionCurrent: boolean; }
export interface TradeDraftStore {
  load(signal?: AbortSignal): Promise<Result<TradeDraftLibraryState>>;
  plan(expectedRevision: number, change: TradeDraftChangeV1, signal?: AbortSignal): Promise<Result<TradeDraftChangePreview>>;
  commit(previewId: string, expectedRevision: number, consent: TradeDraftChangeConsent, signal?: AbortSignal): Promise<Result<TradeDraftChangeReceipt>>;
  cancel(): void; dispose(): void;
}

const nativeApply = Reflect.apply;
const nativeOwnKeys = Reflect.ownKeys;
const nativeCreate = Object.create;
const nativeDefineProperty = Object.defineProperty;
const nativeFreeze = Object.freeze;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeGetPrototypeOf = Object.getPrototypeOf;
const nativeHasOwn = Object.hasOwn;
const nativeObjectIs = Object.is;
const nativeIsArray = Array.isArray;
const nativeIsFinite = Number.isFinite;
const nativeIsSafeInteger = Number.isSafeInteger;
const nativeNumberToString = Number.prototype.toString;
const stringCharCodeAt = String.prototype.charCodeAt;
const NativeBigInt = BigInt;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const U128_MAX = (1n << 128n) - 1n;
const U256_MAX = (1n << 256n) - 1n;
const NativeUint8Array = Uint8Array;
const NativeWeakMap = WeakMap;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const validationErrorProto = ValidationError.prototype;
const NativeAbortController = AbortController;
const abortControllerAbort = AbortController.prototype.abort;
const abortControllerSignalGet = nativeGetOwnPropertyDescriptor(AbortController.prototype, 'signal')!.get!;
const aborted = nativeGetOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const listen = EventTarget.prototype.addEventListener;
const unlisten = EventTarget.prototype.removeEventListener;
const utf8Encoder = new TextEncoder();
const textEncoderEncode = TextEncoder.prototype.encode;
const typedArrayProto = nativeGetPrototypeOf(Uint8Array.prototype) as object;
const typedArrayToStringTagGet = nativeGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get!;
const typedArrayByteLengthGet = nativeGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get!;
const typedArrayBufferGet = nativeGetOwnPropertyDescriptor(typedArrayProto, 'buffer')!.get!;
const typedArraySet = (typedArrayProto as { set: (src: ArrayLike<number>, offset?: number) => void }).set;
const typedArrayFill = (typedArrayProto as { fill: (value: number) => Uint8Array }).fill;
const arrayBufferDetachedGet = nativeGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get;
const defaultCrypto = globalThis.crypto;
const defaultGetRandomValues = typeof defaultCrypto?.getRandomValues === 'function' ? defaultCrypto.getRandomValues : undefined;
const defaultPerformance = globalThis.performance;
const defaultPerfNow = typeof defaultPerformance?.now === 'function' ? defaultPerformance.now : undefined;

const PREVIEW_LIFETIME_MS = 300_000;
const HEX_CHARS = nativeFreeze(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'a', 'b', 'c', 'd', 'e', 'f']);
const B64_ALPHABET = nativeFreeze([
  'A','B','C','D','E','F','G','H','I','J','K','L','M','N','O','P',
  'Q','R','S','T','U','V','W','X','Y','Z','a','b','c','d','e','f',
  'g','h','i','j','k','l','m','n','o','p','q','r','s','t','u','v',
  'w','x','y','z','0','1','2','3','4','5','6','7','8','9','-','_',
]);
const CONSENT_KEYS = nativeFreeze(['reviewed', 'logicalOnly', 'backupAndRemoteLimitsAcknowledged']);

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

function isValidationCode(candidate: unknown): candidate is 'INVALID_INPUT' | 'UNSUPPORTED_VERSION' | 'LIMIT_EXCEEDED' {
  return candidate === 'INVALID_INPUT' || candidate === 'UNSUPPORTED_VERSION' || candidate === 'LIMIT_EXCEEDED';
}

function ownErrorCode(input: unknown, fallback: VaultErrorCode): VaultErrorCode {
  try {
    const prop = ownData(input, 'code');
    if (prop.found && isVaultErrorCode(prop.value)) return prop.value;
  } catch { /* Foreign reflection cannot invoke an accessor or replace the fixed result. */ }
  return fallback;
}

function stop(code: VaultErrorCode): never {
  const token = nativeCreate(null) as object;
  nativeApply(weakMapSet, failureCodes, [token, code]);
  throw token;
}

function codeOf(thrown: unknown): VaultErrorCode {
  if (typeof thrown === 'object' && thrown !== null) {
    try {
      const branded = nativeApply(weakMapGet, failureCodes, [thrown]) as VaultErrorCode | undefined;
      if (branded !== undefined) return branded;
      if (nativeGetPrototypeOf(thrown) === validationErrorProto) {
        const prop = ownData(thrown, 'code');
        if (prop.found && isValidationCode(prop.value)) return prop.value;
      }
    } catch { /* Foreign exceptions have no diagnostic authority. */ }
  }
  return 'STORAGE_UNAVAILABLE';
}

function isRealUint8Array(value: unknown): value is Uint8Array {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return nativeApply(typedArrayToStringTagGet, value, []) === 'Uint8Array';
  } catch {
    return false;
  }
}

function isDetached(arr: Uint8Array): boolean {
  const buf = nativeApply(typedArrayBufferGet, arr, []);
  if (arrayBufferDetachedGet !== undefined) {
    try {
      return nativeApply(arrayBufferDetachedGet, buf, []) === true;
    } catch {
      return false;
    }
  }
  return false;
}

function wipeBytes(bytes: Uint8Array): void {
  try {
    if (!isDetached(bytes)) nativeApply(typedArrayFill, bytes, [0]);
  } catch { /* Best-effort zeroization. */ }
}

function bytesToHex16(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < 16; i++) {
    const b = bytes[i]!;
    out += HEX_CHARS[(b >>> 4) & 0x0f]! + HEX_CHARS[b & 0x0f]!;
  }
  return out;
}

function isAlphaNum(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isStrictId(input: unknown): input is string {
  if (typeof input !== 'string' || input.length < 1 || input.length > 64) return false;
  const first = nativeApply(stringCharCodeAt, input, [0]);
  if (!isAlphaNum(first)) return false;
  let prev = first;
  for (let i = 1; i < input.length; i++) {
    const c = nativeApply(stringCharCodeAt, input, [i]);
    if (!isAlphaNum(c) && c !== 46 && c !== 95 && c !== 45) return false;
    if (prev === 46 && c === 46) return false;
    prev = c;
  }
  return true;
}

function isStrictUint(input: unknown, maxLen: number, maxVal: bigint, minVal: bigint = 1n): input is string {
  if (typeof input !== 'string' || input.length < 1 || input.length > maxLen) return false;
  const first = nativeApply(stringCharCodeAt, input, [0]);
  if (input.length === 1) {
    if (first < 48 || first > 57) return false;
  } else {
    if (first < 49 || first > 57) return false;
    for (let i = 1; i < input.length; i++) {
      const c = nativeApply(stringCharCodeAt, input, [i]);
      if (c < 48 || c > 57) return false;
    }
  }
  const n = NativeBigInt(input);
  return n >= minVal && n <= maxVal;
}

function isStrictFiatCurrency(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 3) return false;
  for (let i = 0; i < 3; i++) {
    const c = nativeApply(stringCharCodeAt, input, [i]);
    if (c < 65 || c > 90) return false;
  }
  return true;
}

function isStrictSlot(input: unknown): input is number {
  return typeof input === 'number' && nativeIsSafeInteger(input) && !nativeObjectIs(input, -0) && input >= 0 && input < MAX_TRADE_TEMPLATES;
}

function isStrictFiatScale(input: unknown): input is number {
  return typeof input === 'number' && nativeIsSafeInteger(input) && !nativeObjectIs(input, -0) && input >= 0 && input <= 6;
}

function assertStrictDefaults(input: unknown): void {
  if (typeof input !== 'object' || input === null || nativeOwnKeys(input).length !== 7) stop('INVALID_INPUT');
  const networkId = ownData(input, 'networkId');
  const deploymentId = ownData(input, 'deploymentId');
  const assetId = ownData(input, 'assetId');
  const amountBaseUnits = ownData(input, 'amountBaseUnits');
  const fiatCurrency = ownData(input, 'fiatCurrency');
  const fiatMinorUnits = ownData(input, 'fiatMinorUnits');
  const fiatScale = ownData(input, 'fiatScale');
  if (
    !networkId.found || !isStrictId(networkId.value) ||
    !deploymentId.found || !isStrictId(deploymentId.value) ||
    !assetId.found || !isStrictId(assetId.value) ||
    !amountBaseUnits.found || !isStrictUint(amountBaseUnits.value, 78, U256_MAX) ||
    !fiatCurrency.found || !isStrictFiatCurrency(fiatCurrency.value) ||
    !fiatMinorUnits.found || !isStrictUint(fiatMinorUnits.value, 39, U128_MAX) ||
    !fiatScale.found || !isStrictFiatScale(fiatScale.value)
  ) stop('INVALID_INPUT');
}

function assertStrictLibrary(library: TradeDraftLibraryV1): void {
  if (library.format !== TRADE_DRAFT_LIBRARY_FORMAT || library.version !== 1 || !nativeIsArray(library.templates)) stop('INVALID_INPUT');
  const len = library.templates.length;
  if (len > MAX_TRADE_TEMPLATES) stop('LIMIT_EXCEEDED');
  let prevSlot = -1;
  let repeatSeen = false;
  const repeat = library.repeatDefaultSlot;
  if (repeat !== null && !isStrictSlot(repeat)) stop('INVALID_INPUT');
  for (let i = 0; i < len; i++) {
    const elem = ownData(library.templates, '' + i);
    if (!elem.found || typeof elem.value !== 'object' || elem.value === null) stop('INVALID_INPUT');
    const slotField = ownData(elem.value, 'slot');
    const defaultsField = ownData(elem.value, 'defaults');
    if (!slotField.found || !isStrictSlot(slotField.value) || slotField.value <= prevSlot || !defaultsField.found) stop('INVALID_INPUT');
    prevSlot = slotField.value;
    if (repeat !== null && slotField.value === repeat) repeatSeen = true;
    assertStrictDefaults(defaultsField.value);
  }
  if (repeat !== null && !repeatSeen) stop('INVALID_INPUT');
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

function encodeLibraryCanonical(library: TradeDraftLibraryV1): string {
  assertStrictLibrary(library);
  let json = '{"format":"' + TRADE_DRAFT_LIBRARY_FORMAT + '","version":1,"templates":[';
  for (let i = 0; i < library.templates.length; i++) {
    if (i > 0) json += ',';
    const entry = library.templates[i]!;
    const d = entry.defaults;
    json += '{"slot":' + (nativeApply(nativeNumberToString, entry.slot, []) as string) +
      ',"defaults":{"networkId":"' + d.networkId +
      '","deploymentId":"' + d.deploymentId +
      '","assetId":"' + d.assetId +
      '","amountBaseUnits":"' + d.amountBaseUnits +
      '","fiatCurrency":"' + d.fiatCurrency +
      '","fiatMinorUnits":"' + d.fiatMinorUnits +
      '","fiatScale":' + (nativeApply(nativeNumberToString, d.fiatScale, []) as string) + '}}';
  }
  json += '],"repeatDefaultSlot":' + (library.repeatDefaultSlot === null ? 'null' : (nativeApply(nativeNumberToString, library.repeatDefaultSlot, []) as string)) + '}';
  const bytes = nativeApply(textEncoderEncode, utf8Encoder, [json]) as Uint8Array;
  try {
    if ((nativeApply(typedArrayByteLengthGet, bytes, []) as number) > MAX_TRADE_DRAFT_LIBRARY_BYTES) return stop('LIMIT_EXCEEDED');
    return encodeBase64urlStrict(bytes);
  } finally {
    wipeBytes(bytes);
  }
}

const error = (code: VaultErrorCode): Result<never> => nativeFreeze({
  ok: false,
  error: nativeFreeze({ code, retryable: false, message: 'Local trade templates are unavailable.' }),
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

function isValidRevision(input: unknown): input is number {
  return typeof input === 'number' && nativeIsSafeInteger(input) && !nativeObjectIs(input, -0) && input >= 0 && input <= MAX_REVISION;
}

const revision = (input: unknown): number => isValidRevision(input) ? input : stop('INVALID_INPUT');

const empty = (): TradeDraftLibraryV1 => parseTradeDraftLibrary({ format: TRADE_DRAFT_LIBRARY_FORMAT, version: 1, templates: [], repeatDefaultSlot: null });

interface OriginalRow { readonly schemaVersion: number; readonly payload: string; }

function sameOriginal(left: OriginalRow | null, right: OriginalRow | null): boolean {
  if (left === null || right === null) return left === right;
  return left.schemaVersion === right.schemaVersion && left.payload === right.payload;
}

interface SessionSnapshot { readonly sessionId: string; readonly revision: number; }
interface Job { readonly controller: AbortController; readonly signal: AbortSignal; revision: number | undefined; durable: boolean; }
interface Pending { readonly preview: TradeDraftChangePreview; readonly original: OriginalRow | null; readonly library: TradeDraftLibraryV1; readonly expiresAt: number; }

function abortJob(job: Job | undefined): void {
  if (job === undefined) return;
  try { nativeApply(abortControllerAbort, job.controller, []); } catch { /* Local abort never throws. */ }
}

class DraftStore implements TradeDraftStore {
  readonly #vault: TradeDraftVault;
  readonly #isCurrent: () => boolean;
  readonly #random: (length: number) => Uint8Array;
  readonly #now: () => number;
  #lastTime = -Infinity;
  #lease: VaultSessionLease | undefined;
  #active: Job | undefined;
  #preview: Pending | undefined;
  #closed = false;
  #lastPreview = '';
  constructor(options: TradeDraftStoreOptions) {
    if (typeof options !== 'object' || options === null) stop('INVALID_INPUT');
    const vault = readRequiredOption(options, 'vault') as TradeDraftVault;
    const initialSession = readRequiredOption(options, 'session') as VaultSession;
    const rawIsCurrent = readOptionalOption(options, 'isCurrent');
    const rawRandom = readOptionalOption(options, 'randomBytes');
    const rawNow = readOptionalOption(options, 'now');
    const isCurrent = rawIsCurrent === undefined ? (() => true) : rawIsCurrent;
    const randomBytes = rawRandom === undefined
      ? ((length: number) => {
        if (defaultGetRandomValues === undefined) return stop('UNSUPPORTED_ENVIRONMENT');
        return nativeApply(defaultGetRandomValues, defaultCrypto, [new NativeUint8Array(length)]) as Uint8Array;
      })
      : rawRandom;
    const nowFn = rawNow === undefined
      ? (() => {
        if (defaultPerfNow === undefined) return stop('UNSUPPORTED_ENVIRONMENT');
        return nativeApply(defaultPerfNow, defaultPerformance, []) as number;
      })
      : rawNow;
    if (
      typeof vault !== 'object' ||
      vault === null ||
      typeof vault.captureSession !== 'function' ||
      typeof vault.commit !== 'function' ||
      typeof vault.list !== 'function' ||
      typeof isCurrent !== 'function' ||
      typeof randomBytes !== 'function' ||
      typeof nowFn !== 'function'
    ) stop('INVALID_INPUT');
    this.#vault = vault;
    this.#isCurrent = isCurrent as () => boolean;
    this.#random = randomBytes as (length: number) => Uint8Array;
    this.#now = nowFn as () => number;
    const lease = value(this.#vault.captureSession(initialSession, () => this.dispose()));
    if (typeof lease !== 'object' || lease === null || typeof lease.current !== 'function' || typeof lease.dispose !== 'function') {
      this.#closed = true;
      stop('LOCKED');
    }
    this.#lease = lease;
    try { this.#current(); } catch (thrown) { this.dispose(); throw thrown; }
  }
  cancel(): void {
    this.#preview = undefined;
    abortJob(this.#active);
  }
  dispose(): void {
    this.#closed = true;
    this.cancel();
    const lease = this.#lease;
    this.#lease = undefined;
    try { lease?.dispose(); } catch { /* Scope retirement is permanent even if cleanup throws. */ }
  }
  #current(): SessionSnapshot {
    const lease = this.#lease;
    if (this.#closed || !lease) return stop('LOCKED');
    let session: Readonly<VaultSession> | null = null;
    let current = false;
    try {
      session = lease.current();
      if (typeof session === 'object' && session !== null && !this.#closed) current = nativeApply(this.#isCurrent, undefined, []) === true;
    } catch { /* Fixed local refusal below. */ }
    if (typeof session !== 'object' || session === null || !current || this.#closed || this.#lease !== lease) {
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
    if (this.#active !== job || this.#closed) return stop('LOCKED');
    if (nativeApply(aborted, job.signal, []) !== false) return stop('CANCELLED');
    const session = this.#current();
    if (this.#active !== job || this.#closed) return stop('LOCKED');
    if (nativeApply(aborted, job.signal, []) !== false) return stop('CANCELLED');
    if (job.revision !== undefined && session.revision !== job.revision) return stop('CONFLICT');
    return session;
  }
  async #run<T>(work: (job: Job) => Promise<T>, signal?: AbortSignal): Promise<Result<T>> {
    if (this.#active) return error('BUSY');
    if (this.#closed) return error('LOCKED');
    const controller = new NativeAbortController();
    const jobSignal = nativeApply(abortControllerSignalGet, controller, []) as AbortSignal;
    const job: Job = { controller, signal: jobSignal, revision: undefined, durable: false };
    this.#active = job;
    let listening = false;
    const cancel = (): void => { abortJob(job); this.#preview = undefined; };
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
      const result = await work(job);
      if (!job.durable) this.#guard(job);
      return nativeFreeze({ ok: true as const, value: result });
    } catch (thrown) { return error(codeOf(thrown)); }
    finally {
      if (signal && listening) {
        try { nativeApply(unlisten, signal, ['abort', cancel]); } catch { /* Always drain physical admission. */ }
      }
      if (this.#active === job) this.#active = undefined;
    }
  }
  async #commit(
    sessionId: string,
    expectedRevision: number,
    writes: Parameters<TradeDraftVault['commit']>[2],
    job: Job,
    check: () => void,
  ): Promise<number> {
    let guardFailure: VaultErrorCode | undefined;
    let result: Result<number>;
    try {
      result = await this.#vault.commit(sessionId, expectedRevision, writes, job.signal, () => {
        try { check(); } catch (thrown) { guardFailure = codeOf(thrown); throw thrown; }
      });
    } catch (thrown) {
      if (guardFailure) return stop(guardFailure);
      throw thrown;
    }
    // Native G02 normalizes a refused caller guard to CANCELLED; retain this trusted local refusal.
    // A returned durable success still wins if a foreign store ignored its guard.
    let okField: { readonly found: boolean; readonly value: unknown };
    try { okField = ownData(result, 'ok'); } catch { return stop(guardFailure ?? 'STORAGE_UNAVAILABLE'); }
    if ((!okField.found || okField.value !== true) && guardFailure) return stop(guardFailure);
    return value(result);
  }
  async #fresh(job: Job): Promise<void> {
    const session = this.#guard(job);
    const rev = job.revision ?? session.revision;
    job.revision = rev;
    if (await this.#commit(session.sessionId, rev, [], job, () => { this.#guard(job); }) !== rev) return stop('CONFLICT');
    this.#guard(job);
  }
  #time(job: Job): number {
    let time: number;
    try { time = nativeApply(this.#now, undefined, []); } catch { return stop('UNSUPPORTED_ENVIRONMENT'); }
    this.#guard(job);
    if (typeof time !== 'number' || !nativeIsFinite(time) || time < 0 || time < this.#lastTime || time > MAX_SAFE_INTEGER - PREVIEW_LIFETIME_MS) {
      return stop('UNSUPPORTED_ENVIRONMENT');
    }
    this.#lastTime = time;
    return time;
  }
  #checkPreview(job: Job, pending: Pending): void {
    if (this.#time(job) >= pending.expiresAt) return stop('CONFLICT');
    this.#guard(job);
  }
  async #read(job: Job, expectedRevision?: number, checkPreview?: () => void): Promise<{ revision: number; original: OriginalRow | null; library: TradeDraftLibraryV1 }> {
    const session = this.#guard(job);
    const rev = session.revision;
    job.revision = rev;
    if (expectedRevision !== undefined && rev !== revision(expectedRevision)) return stop('CONFLICT');
    await this.#fresh(job);
    checkPreview?.();
    const rows = value(await this.#vault.list(session.sessionId));
    this.#guard(job);
    checkPreview?.();
    if (!nativeIsArray(rows)) return stop('STORAGE_UNAVAILABLE');
    let matched: { readonly kind: unknown; readonly schemaVersion: unknown; readonly payload: unknown } | undefined;
    for (let i = 0; i < rows.length; i++) {
      const elem = ownData(rows, '' + i);
      if (!elem.found) return stop('STORAGE_UNAVAILABLE');
      const record = elem.value;
      const idField = ownData(record, 'id');
      if (idField.found && idField.value === TRADE_DRAFT_RECORD_ID) {
        if (matched !== undefined) return stop('CONFLICT');
        if (typeof record !== 'object' || record === null || nativeOwnKeys(record).length !== 4) return stop('CONFLICT');
        const kindField = ownData(record, 'kind');
        const verField = ownData(record, 'schemaVersion');
        const payField = ownData(record, 'payload');
        if (!kindField.found || !verField.found || !payField.found) return stop('CONFLICT');
        matched = { kind: kindField.value, schemaVersion: verField.value, payload: payField.value };
      }
    }
    let library = empty();
    let original: OriginalRow | null = null;
    if (matched !== undefined) {
      if (matched.kind !== 'preference' || typeof matched.schemaVersion !== 'number' || typeof matched.payload !== 'string') return stop('CONFLICT');
      library = decodeTradeDraftLibraryPayload(matched.payload, matched.schemaVersion);
      assertStrictLibrary(library);
      original = nativeFreeze({ schemaVersion: matched.schemaVersion, payload: matched.payload });
    }
    await this.#fresh(job);
    checkPreview?.();
    return { revision: rev, original, library };
  }
  load(signal?: AbortSignal): Promise<Result<TradeDraftLibraryState>> {
    return this.#run(async job => {
      const stored = await this.#read(job);
      return nativeFreeze({ revision: stored.revision, library: stored.library });
    }, signal);
  }
  plan(expectedRevision: number, input: TradeDraftChangeV1, signal?: AbortSignal): Promise<Result<TradeDraftChangePreview>> {
    return this.#run(async job => {
      this.#preview = undefined;
      const change = parseTradeDraftChange(input);
      if (change.kind === 'set-repeat-default') {
        if (change.slot !== null && !isStrictSlot(change.slot)) return stop('INVALID_INPUT');
      } else {
        if (!isStrictSlot(change.slot)) return stop('INVALID_INPUT');
        if (change.kind === 'put-template') assertStrictDefaults(change.defaults);
      }
      const stored = await this.#read(job, expectedRevision);
      const srcTemplates = stored.library.templates;
      const templates: Array<TradeDraftLibraryV1['templates'][number]> = [];
      let count = 0;
      let position = -1;
      for (let i = 0; i < srcTemplates.length; i++) {
        const entry = srcTemplates[i]!;
        if (entry.slot === change.slot) position = i;
        defineProp(templates, count++, entry);
      }
      let repeatDefaultSlot = stored.library.repeatDefaultSlot;
      if (change.kind === 'put-template') {
        const entry = nativeFreeze({ slot: change.slot, defaults: change.defaults });
        if (position >= 0) {
          defineProp(templates, position, entry);
        } else {
          defineProp(templates, count++, entry);
        }
        // Insertion sort by ascending slot without invoking Array.prototype.sort.
        for (let i = 1; i < count; i++) {
          const cur = templates[i]!;
          let j = i - 1;
          while (j >= 0 && templates[j]!.slot > cur.slot) {
            defineProp(templates, j + 1, templates[j]!);
            j--;
          }
          defineProp(templates, j + 1, cur);
        }
      } else if (change.kind === 'remove-template') {
        if (position < 0) return stop('NOT_FOUND');
        const reduced: Array<TradeDraftLibraryV1['templates'][number]> = [];
        let nextIdx = 0;
        for (let i = 0; i < count; i++) {
          if (i !== position) defineProp(reduced, nextIdx++, templates[i]!);
        }
        templates.length = 0;
        for (let i = 0; i < nextIdx; i++) defineProp(templates, i, reduced[i]!);
        if (repeatDefaultSlot === change.slot) repeatDefaultSlot = null;
      } else {
        if (change.slot !== null && position < 0) return stop('NOT_FOUND');
        repeatDefaultSlot = change.slot;
      }
      const library = parseTradeDraftLibrary({ format: TRADE_DRAFT_LIBRARY_FORMAT, version: 1, templates, repeatDefaultSlot });
      assertStrictLibrary(library);
      const bytes = nativeApply(this.#random, undefined, [16]);
      this.#guard(job);
      if (!isRealUint8Array(bytes) || isDetached(bytes) || (nativeApply(typedArrayByteLengthGet, bytes, []) as number) !== 16) {
        return stop('STORAGE_UNAVAILABLE');
      }
      const copy = new NativeUint8Array(16);
      let previewId: string;
      try {
        if (isDetached(bytes) || (nativeApply(typedArrayByteLengthGet, bytes, []) as number) !== 16) {
          return stop('STORAGE_UNAVAILABLE');
        }
        nativeApply(typedArraySet, copy, [bytes]);
        previewId = bytesToHex16(copy);
      } finally {
        wipeBytes(copy);
      }
      if (previewId === this.#lastPreview) return stop('CONFLICT');
      this.#lastPreview = previewId;
      const preview: TradeDraftChangePreview = nativeFreeze({
        previewId,
        revision: stored.revision,
        change,
        affectedTemplateCount: change.kind === 'set-repeat-default' ? 0 : 1,
        clearsRepeatDefault: stored.library.repeatDefaultSlot !== null && library.repeatDefaultSlot === null,
        logicalOnly: true,
        backupAndRemoteCopiesUnaffected: true,
      });
      const issuedAt = this.#time(job);
      this.#guard(job);
      this.#preview = { preview, original: stored.original, library, expiresAt: issuedAt + PREVIEW_LIFETIME_MS };
      return preview;
    }, signal);
  }
  commit(previewId: string, expectedRevision: number, input: TradeDraftChangeConsent, signal?: AbortSignal): Promise<Result<TradeDraftChangeReceipt>> {
    return this.#run(async job => {
      const pending = this.#preview;
      if (typeof previewId !== 'string' || !pending || pending.preview.previewId !== previewId) return stop('NOT_FOUND');
      this.#preview = undefined;
      this.#checkPreview(job, pending);
      let consent: Record<string, unknown>;
      try { consent = intentData(input, CONSENT_KEYS); } catch { return stop('INVALID_INPUT'); }
      if (consent.reviewed !== true || consent.logicalOnly !== true || consent.backupAndRemoteLimitsAcknowledged !== true) return stop('INVALID_INPUT');
      if (pending.preview.revision !== revision(expectedRevision)) return stop('CONFLICT');
      const stored = await this.#read(job, expectedRevision, () => { this.#checkPreview(job, pending); });
      if (!sameOriginal(stored.original, pending.original)) return stop('CONFLICT');
      const encodedPending = encodeLibraryCanonical(pending.library);
      const changed = encodeLibraryCanonical(stored.library) !== encodedPending;
      let committed = stored.revision;
      if (changed) {
        if (stored.revision >= MAX_REVISION) return stop('REKEY_REQUIRED');
        const session = this.#guard(job);
        const record: PrivateRecordV1 = { id: TRADE_DRAFT_RECORD_ID, kind: 'preference', schemaVersion: TRADE_DRAFT_SCHEMA_VERSION, payload: encodedPending };
        committed = await this.#commit(session.sessionId, stored.revision, [{ op: 'put', record }], job, () => { this.#checkPreview(job, pending); });
        if (committed !== stored.revision + 1) return stop('STORAGE_UNAVAILABLE');
      }
      job.durable = true;
      job.revision = committed;
      let sessionCurrent = false;
      try { this.#guard(job); sessionCurrent = true; } catch { /* Durable native state survives local retirement. */ }
      return nativeFreeze({ revision: committed, changed, persisted: true, sessionCurrent });
    }, signal);
  }
}

export function createTradeDraftStore(options: TradeDraftStoreOptions): Result<TradeDraftStore> {
  try { return nativeFreeze({ ok: true, value: new DraftStore(options) }); }
  catch (thrown) { return error(codeOf(thrown)); }
}

