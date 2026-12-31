/** G01 local messaging identity lifecycle. This service exposes no signing, decryption or spending interface. */
import { decodeBase64url, encodeBase64url, parseTradeBinding, type TradeBinding, type PrivateRecordV1 } from '../../schemas/index.ts';
import type { VaultService, VaultSession, VaultSessionAuthority, VaultSessionLease, Result } from '../../schemas/index.ts';
import { decodeIdentityPayload, encodeIdentityPayload, identityPublicKey, identityRecordId, IDENTITY_PROVIDER_ID, IdentityError, parseIdentityHandle, type CreatedIdentity, type IdentityErrorCode, type IdentityHandle, type IdentityReference, type IdentityResult, type PrivateIdentityRecordV1 } from '../../schemas/index.ts';
import { createLocalNobleIdentityProvider, type MessagingIdentityProvider } from './noble-provider.ts';
import { createLocalNobleNostrProvider } from '../../nostr-crypto/index.ts';
import { createDurableTradeChat, MAX_HISTORY_MESSAGES } from '../../messaging/index.ts';

type IdentityVault = VaultService & VaultSessionAuthority;
/** Worker-private dependency metadata only. No message, wrap, signature or secret leaves this operation. */
export interface IdentityHistoryContext { readonly binding:TradeBinding; readonly participants:readonly [string,string]; }
export interface IdentityHistoryDependencies {
  readonly profileId:string; readonly revision:number; readonly conversationId:string; readonly binding:TradeBinding; readonly selfPublicKey:string;
  readonly records:readonly Readonly<{recordId:string;receivedSequence:number;receivedAt:number}>[];
}

interface Job { epoch: number; lease: VaultSessionLease; controller: AbortController; signal: AbortSignal; buffers: Set<Uint8Array>; kept: boolean; committed: boolean; revision: number | undefined; reference: IdentityReference | undefined; handle: HandleState | undefined; }
interface HandleState { handle: IdentityHandle; session: Readonly<VaultSession>; lease: VaultSessionLease; profileId: string; recordId: string; publicKey: string; active: boolean; }
export interface IdentityServiceOptions { readonly provider?: MessagingIdentityProvider; readonly lifecycle?: boolean; readonly now?: () => number; }

const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const arrayPrototype = Array.prototype;
const NativeArray = Array;
const NativeMap = Map;
const NativeSet = Set;
const NativePromise = Promise;
const NativeUint8Array = Uint8Array;
const uint8ArrayPrototype = NativeUint8Array.prototype;
const uint8ArrayFill = uint8ArrayPrototype.fill;
const arrayBufferPrototype = ArrayBuffer.prototype;
const arrayBufferByteLength = objectGetOwnPropertyDescriptor(arrayBufferPrototype, 'byteLength')!.get as (this: ArrayBuffer) => number;
const typedArrayPrototype = objectGetPrototypeOf(uint8ArrayPrototype) as object;
const typedArrayByteLength = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')!.get as (this: Uint8Array) => number;
const typedArrayBuffer = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'buffer')!.get as (this: Uint8Array) => ArrayBufferLike;
const typedArrayTag = objectGetOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get as (this: unknown) => string | undefined;
const numberIsFinite = Number.isFinite;
const numberIsSafeInteger = Number.isSafeInteger;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const IDLE_MS = 5 * 60_000;
const MAX_IDLE_CLOCK_MS = MAX_SAFE_INTEGER - IDLE_MS;
const MAX_PROTOTYPE_DEPTH = 32;

const mapGet = NativeMap.prototype.get;
const mapSet = NativeMap.prototype.set;
const mapDelete = NativeMap.prototype.delete;
const mapValues = NativeMap.prototype.values;
const mapSizeGet = objectGetOwnPropertyDescriptor(NativeMap.prototype, 'size')!.get as (this: Map<unknown, unknown>) => number;
const mapIteratorNext = (objectGetPrototypeOf(new NativeMap().values()) as { next: (this: Iterator<unknown>) => IteratorResult<unknown> }).next;

const setAdd = NativeSet.prototype.add;
const setDelete = NativeSet.prototype.delete;
const setClear = NativeSet.prototype.clear;
const setValues = NativeSet.prototype.values;
const setIteratorNext = (objectGetPrototypeOf(new NativeSet().values()) as { next: (this: Iterator<unknown>) => IteratorResult<unknown> }).next;

const identityErrorPrototype = IdentityError.prototype;

const NativeAbortController = typeof AbortController === 'function' ? AbortController : undefined;
let abortControllerAbort: ((this: AbortController) => void) | undefined;
let abortControllerSignalGet: ((this: AbortController) => AbortSignal) | undefined;
if (NativeAbortController) {
  let proto: unknown = NativeAbortController.prototype;
  while (typeof proto === 'object' && proto !== null) {
    if (!abortControllerAbort) {
      const desc = objectGetOwnPropertyDescriptor(proto, 'abort');
      if (desc && typeof desc.value === 'function') abortControllerAbort = desc.value as (this: AbortController) => void;
    }
    if (!abortControllerSignalGet) {
      const desc = objectGetOwnPropertyDescriptor(proto, 'signal');
      if (desc && typeof desc.get === 'function') abortControllerSignalGet = desc.get as (this: AbortController) => AbortSignal;
    }
    proto = objectGetPrototypeOf(proto);
  }
}

let signalAborted: ((this: AbortSignal) => boolean) | undefined;
let addSignalListener: EventTarget['addEventListener'] | undefined;
let removeSignalListener: EventTarget['removeEventListener'] | undefined;
if (typeof AbortSignal === 'function') {
  let proto: unknown = AbortSignal.prototype;
  while (typeof proto === 'object' && proto !== null) {
    if (!signalAborted) {
      const desc = objectGetOwnPropertyDescriptor(proto, 'aborted');
      if (desc && typeof desc.get === 'function') signalAborted = desc.get as (this: AbortSignal) => boolean;
    }
    if (!addSignalListener) {
      const desc = objectGetOwnPropertyDescriptor(proto, 'addEventListener');
      if (desc && typeof desc.value === 'function') addSignalListener = desc.value as EventTarget['addEventListener'];
    }
    if (!removeSignalListener) {
      const desc = objectGetOwnPropertyDescriptor(proto, 'removeEventListener');
      if (desc && typeof desc.value === 'function') removeSignalListener = desc.value as EventTarget['removeEventListener'];
    }
    proto = objectGetPrototypeOf(proto);
  }
}

const ONCE_OPTIONS: AddEventListenerOptions = objectCreate(null) as AddEventListenerOptions;
ONCE_OPTIONS.once = true;
objectFreeze(ONCE_OPTIONS);

const CAPTURE_OPTIONS: AddEventListenerOptions = objectCreate(null) as AddEventListenerOptions;
CAPTURE_OPTIONS.capture = true;
objectFreeze(CAPTURE_OPTIONS);

const HEX: readonly string[] = objectFreeze([
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'a', 'b', 'c', 'd', 'e', 'f',
]);

const ERROR_MESSAGE_KEYS: Record<IdentityErrorCode, string> = objectCreate(null) as Record<IdentityErrorCode, string>;
ERROR_MESSAGE_KEYS.LOCKED = 'identity.error.locked';
ERROR_MESSAGE_KEYS.CANCELLED = 'identity.error.cancelled';
ERROR_MESSAGE_KEYS.UNSUPPORTED_PROVIDER = 'identity.error.unsupported_provider';
ERROR_MESSAGE_KEYS.INVALID_IDENTITY = 'identity.error.invalid_identity';
ERROR_MESSAGE_KEYS.STORAGE_UNAVAILABLE = 'identity.error.storage_unavailable';
ERROR_MESSAGE_KEYS.CONFLICT = 'identity.error.conflict';
ERROR_MESSAGE_KEYS.LIMIT_EXCEEDED = 'identity.error.limit_exceeded';
objectFreeze(ERROR_MESSAGE_KEYS);

/** Define an own indexed array element without invoking Array.prototype / Object.prototype setters. */
function setIndex<T>(arr: T[], index: number, value: T): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(arr, index, desc);
}

function isIdentityError(error: unknown): boolean {
  try {
    if (typeof error !== 'object' || error === null) return false;
    let proto: unknown = objectGetPrototypeOf(error);
    for (let depth = 0; depth < MAX_PROTOTYPE_DEPTH && proto !== null; depth++) {
      if (proto === identityErrorPrototype) return true;
      proto = objectGetPrototypeOf(proto);
    }
    return false;
  } catch {
    return false;
  }
}

function errorCode(error: unknown, fallback: IdentityErrorCode): IdentityErrorCode {
  try {
    if (!isIdentityError(error)) return fallback;
    const property = objectGetOwnPropertyDescriptor(error, 'code');
    const code: unknown = property && objectHasOwn(property, 'value') ? property.value : undefined;
    return typeof code === 'string' && objectHasOwn(ERROR_MESSAGE_KEYS, code) ? code as IdentityErrorCode : fallback;
  } catch { return fallback; }
}

function aborted(signal: unknown): boolean {
  if (signal === undefined) return false;
  if (!signalAborted) throw new IdentityError('INVALID_IDENTITY');
  try { return reflectApply(signalAborted, signal as AbortSignal, []) === true; } catch { throw new IdentityError('INVALID_IDENTITY'); }
}

function safeAbort(controller: AbortController): void {
  try {
    if (abortControllerAbort) reflectApply(abortControllerAbort, controller, []);
    else controller.abort();
  } catch { /* external listener or hostile runtime cannot prevent cleanup */ }
}

function controllerSignal(controller: AbortController): AbortSignal {
  if (abortControllerSignalGet) return reflectApply(abortControllerSignalGet, controller, []);
  return controller.signal;
}

function safeZero(bytes: unknown): void {
  try {
    if (typeof bytes === 'object' && bytes !== null && reflectApply(typedArrayTag, bytes, []) === 'Uint8Array') {
      reflectApply(uint8ArrayFill, bytes as Uint8Array, [0]);
    }
  } catch { /* A malformed or detached buffer cannot prevent the remaining cleanup. */ }
}

function isUint8ArrayLike(value: unknown): value is Uint8Array {
  try {
    return typeof value === 'object' && value !== null && reflectApply(typedArrayTag, value, []) === 'Uint8Array';
  } catch {
    return false;
  }
}

function copyStrictBytes32(input: unknown): Uint8Array | null {
  try {
    if (typeof input !== 'object' || input === null) return null;
    if (objectGetPrototypeOf(input) !== uint8ArrayPrototype) return null;
    if (reflectApply(typedArrayTag, input, []) !== 'Uint8Array') return null;
    if (reflectApply(typedArrayByteLength, input, []) !== 32) return null;
    const buffer: unknown = reflectApply(typedArrayBuffer, input, []);
    if (typeof buffer !== 'object' || buffer === null || objectGetPrototypeOf(buffer) !== arrayBufferPrototype) return null;
    // Per ES spec, ArrayBuffer.prototype.byteLength checks IsSharedArrayBuffer(O) and throws TypeError on SharedArrayBuffer regardless of [[Prototype]].
    const backingByteLength = reflectApply(arrayBufferByteLength, buffer as ArrayBuffer, []);
    if (typeof backingByteLength !== 'number' || backingByteLength < 32) return null;
    const copy = new NativeUint8Array(32);
    for (let i = 0; i < 32; i++) copy[i] = (input as Uint8Array)[i]!;
    return copy;
  } catch {
    return null;
  }
}

function snapshotSetValues<T>(set: Set<T>): T[] {
  const out: T[] = new NativeArray();
  let count = 0;
  const iter = reflectApply(setValues, set, []);
  while (true) {
    const step = reflectApply(setIteratorNext, iter, []);
    if (step.done) break;
    setIndex(out, count++, step.value as T);
  }
  return out;
}

function snapshotMapValues<T>(map: Map<unknown, T>): T[] {
  const out: T[] = new NativeArray();
  let count = 0;
  const iter = reflectApply(mapValues, map, []);
  while (true) {
    const step = reflectApply(mapIteratorNext, iter, []);
    if (step.done) break;
    setIndex(out, count++, step.value as T);
  }
  return out;
}

function readOwnOption(options: object, key: string): unknown {
  let desc: PropertyDescriptor | undefined;
  try { desc = objectGetOwnPropertyDescriptor(options, key); } catch { throw new IdentityError('INVALID_IDENTITY'); }
  if (desc === undefined) return undefined;
  if (!objectHasOwn(desc, 'value')) throw new IdentityError('INVALID_IDENTITY');
  return desc.value;
}

function readOwnData(input: object, key: string): unknown {
  const desc = objectGetOwnPropertyDescriptor(input, key);
  if (!desc || !objectHasOwn(desc, 'value')) throw new IdentityError();
  return desc.value;
}

function validRevision(value: unknown): number {
  if (typeof value !== 'number' || !numberIsSafeInteger(value) || value < 0) {
    throw new IdentityError('STORAGE_UNAVAILABLE');
  }
  return value;
}

function failure(code: IdentityErrorCode): IdentityResult<never> {
  return objectFreeze({ ok: false as const, error: objectFreeze({ code, messageKey: ERROR_MESSAGE_KEYS[code] }) });
}

function fromVault<T>(result: Result<T>): T {
  if (typeof result !== 'object' || result === null) throw new IdentityError('STORAGE_UNAVAILABLE');
  const okDesc = objectGetOwnPropertyDescriptor(result, 'ok');
  const ok: unknown = okDesc && objectHasOwn(okDesc, 'value') ? okDesc.value : undefined;
  if (ok === true) {
    const valDesc = objectGetOwnPropertyDescriptor(result, 'value');
    if (!valDesc || !objectHasOwn(valDesc, 'value')) throw new IdentityError('STORAGE_UNAVAILABLE');
    return valDesc.value as T;
  }
  if (ok !== false) throw new IdentityError('STORAGE_UNAVAILABLE');
  const errDesc = objectGetOwnPropertyDescriptor(result, 'error');
  const err: unknown = errDesc && objectHasOwn(errDesc, 'value') ? errDesc.value : undefined;
  let code: unknown;
  if (typeof err === 'object' && err !== null) {
    const codeDesc = objectGetOwnPropertyDescriptor(err, 'code');
    code = codeDesc && objectHasOwn(codeDesc, 'value') ? codeDesc.value : undefined;
  }
  throw new IdentityError(
    code === 'LOCKED' || code === 'CANCELLED' || code === 'CONFLICT' || code === 'LIMIT_EXCEEDED' ? code
      : code === 'INVALID_INPUT' || code === 'NOT_FOUND' ? 'INVALID_IDENTITY'
      : 'STORAGE_UNAVAILABLE',
  );
}

function validateVaultIdentityRecord(record: unknown): { readonly id: string; readonly payload: string } {
  try {
    if (typeof record !== 'object' || record === null || arrayIsArray(record)) throw new IdentityError();
    const proto: unknown = objectGetPrototypeOf(record);
    if (proto !== objectPrototype && proto !== null) throw new IdentityError();
    const id = readOwnData(record, 'id');
    const kind = readOwnData(record, 'kind');
    const schemaVersion = readOwnData(record, 'schemaVersion');
    const payload = readOwnData(record, 'payload');
    if (typeof id !== 'string' || kind !== 'identity' || schemaVersion !== 1 || typeof payload !== 'string') {
      throw new IdentityError();
    }
    return objectFreeze({ id, payload });
  } catch (error) {
    if (isIdentityError(error)) throw error;
    throw new IdentityError();
  }
}

function snapshotHistoryContext(context: unknown): { readonly binding: TradeBinding; readonly participants: readonly [string, string] } {
  try {
    if (typeof context !== 'object' || context === null || arrayIsArray(context)) throw new IdentityError();
    const proto: unknown = objectGetPrototypeOf(context);
    if (proto !== objectPrototype && proto !== null) throw new IdentityError();
    const keys = reflectOwnKeys(context);
    if (keys.length !== 2) throw new IdentityError();
    const dBinding = objectGetOwnPropertyDescriptor(context, 'binding');
    const dParts = objectGetOwnPropertyDescriptor(context, 'participants');
    if (!dBinding || !objectHasOwn(dBinding, 'value') || dBinding.enumerable !== true) throw new IdentityError();
    if (!dParts || !objectHasOwn(dParts, 'value') || dParts.enumerable !== true) throw new IdentityError();
    const binding = parseTradeBinding(dBinding.value);
    const rawParts = dParts.value;
    if (!arrayIsArray(rawParts) || objectGetPrototypeOf(rawParts) !== arrayPrototype) throw new IdentityError();
    const partKeys = reflectOwnKeys(rawParts);
    if (rawParts.length !== 2 || partKeys.length !== 3) throw new IdentityError();
    const d0 = objectGetOwnPropertyDescriptor(rawParts, '0');
    const d1 = objectGetOwnPropertyDescriptor(rawParts, '1');
    if (!d0 || !objectHasOwn(d0, 'value') || typeof d0.value !== 'string') throw new IdentityError();
    if (!d1 || !objectHasOwn(d1, 'value') || typeof d1.value !== 'string') throw new IdentityError();
    return objectFreeze({
      binding,
      participants: objectFreeze([d0.value, d1.value] as const),
    });
  } catch (error) {
    if (isIdentityError(error)) throw error;
    throw new IdentityError();
  }
}

export class MessagingIdentityService {
  readonly #vault: IdentityVault;
  readonly #provider: MessagingIdentityProvider | undefined;
  #handles = new NativeMap<IdentityHandle, HandleState>();
  #jobs = new NativeSet<Job>();
  #tails = new NativeMap<string, Promise<void>>();
  #epoch = 0; #generation = 0; #disposed = false;
  #lifecycle: boolean;
  #detachLifecycle: (() => void) | undefined;
  readonly #now: () => number;
  #deadline: number | undefined;
  #lastTime = -Infinity;
  #checkingIdle = false;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  constructor(vault: IdentityVault, options?: IdentityServiceOptions) {
    let provider: MessagingIdentityProvider | undefined;
    let lifecycleOption: unknown;
    let nowOption: unknown;
    if (options !== undefined) {
      if (typeof options !== 'object' || options === null || arrayIsArray(options)) {
        throw new IdentityError('INVALID_IDENTITY');
      }
      provider = readOwnOption(options, 'provider') as MessagingIdentityProvider | undefined;
      lifecycleOption = readOwnOption(options, 'lifecycle');
      nowOption = readOwnOption(options, 'now');
    }
    if (nowOption !== undefined && typeof nowOption !== 'function') {
      throw new IdentityError('INVALID_IDENTITY');
    }
    this.#vault = vault; this.#provider = provider; this.#now = (nowOption as (() => number) | undefined) ?? (() => performance.now());
    const win = lifecycleOption !== false && typeof window === 'object' && window !== null ? window : undefined;
    const doc = lifecycleOption !== false && typeof document === 'object' && document !== null ? document : undefined;
    this.#lifecycle = win !== undefined && doc !== undefined;
    if (this.#lifecycle && win && doc) {
      const cleanups: (() => void)[] = new NativeArray();
      let cleanupsLen = 0;
      const bind = (target: EventTarget, type: string, listener: EventListener, opts?: AddEventListenerOptions): void => {
        const add = target.addEventListener;
        const remove = target.removeEventListener;
        if (typeof add !== 'function' || typeof remove !== 'function') throw new IdentityError('UNSUPPORTED_PROVIDER');
        if (opts !== undefined) reflectApply(add, target, [type, listener, opts]);
        else reflectApply(add, target, [type, listener]);
        setIndex(cleanups, cleanupsLen++, () => {
          try {
            if (opts !== undefined) reflectApply(remove, target, [type, listener, opts]);
            else reflectApply(remove, target, [type, listener]);
          } catch { /* listener removal failure cannot block disposal */ }
        });
      };
      try {
        bind(win, 'pagehide', this.#pagehide);
        bind(doc, 'keydown', this.#activity, CAPTURE_OPTIONS);
        bind(doc, 'pointerdown', this.#activity, CAPTURE_OPTIONS);
      } catch (error) {
        for (let i = cleanupsLen - 1; i >= 0; i--) cleanups[i]!();
        throw error;
      }
      this.#detachLifecycle = () => {
        for (let i = cleanupsLen - 1; i >= 0; i--) cleanups[i]!();
      };
    }
  }
  #handleCount(): number {
    return reflectApply(mapSizeGet, this.#handles, []);
  }
  #pagehide = (): void => this.lockAll();
  #activity = (event: Event): void => {
    try {
      if (typeof event === 'object' && event !== null && event.isTrusted === true) this.#resetIdle(true);
    } catch { /* ignore hostile event */ }
  };
  #idleCurrent(): boolean {
    if (!this.#lifecycle || this.#checkingIdle || this.#handleCount() === 0) return true;
    let now: number;
    try { now = this.#now(); } catch { now = Number.NaN; }
    if (typeof now !== 'number' || !numberIsFinite(now) || now < 0 || now > MAX_IDLE_CLOCK_MS || now < this.#lastTime || (this.#deadline !== undefined && now >= this.#deadline)) {
      this.#checkingIdle = true;
      try { this.lockAll(); } finally { this.#checkingIdle = false; }
      return false;
    }
    this.#lastTime = now; return true;
  }
  #resetIdle(trustedActivity = false): void {
    if (!this.#lifecycle || !this.#idleCurrent()) return;
    if (this.#handleCount() === 0) {
      const timer = this.#idleTimer;
      this.#idleTimer = undefined;
      this.#deadline = undefined;
      if (timer !== undefined) {
        try { clearTimeout(timer); } catch { /* ignore */ }
      }
      return;
    }
    if (this.#idleTimer !== undefined && !trustedActivity) return;
    const previousTimer = this.#idleTimer;
    this.#idleTimer = undefined;
    if (previousTimer !== undefined) {
      try { clearTimeout(previousTimer); } catch { /* ignore */ }
    }
    // #idleCurrent checked the monotonic clock before activity can renew authority.
    const nextDeadline = this.#lastTime + IDLE_MS;
    let nextTimer: ReturnType<typeof setTimeout>;
    try {
      nextTimer = setTimeout(() => { this.#idleTimer = undefined; this.lockAll(); }, IDLE_MS);
    } catch {
      this.#deadline = undefined;
      this.lockAll();
      return;
    }
    this.#deadline = nextDeadline;
    this.#idleTimer = nextTimer;
  }
  #wipe(job: Job): void {
    const buffers = snapshotSetValues(job.buffers);
    for (let i = 0; i < buffers.length; i++) safeZero(buffers[i]);
  }
  #disposeLease(lease: VaultSessionLease): void {
    try { lease.dispose(); } catch { /* Local revocation and operation results do not depend on observer cleanup. */ }
  }
  #revoke(state: HandleState): void {
    if (!state.active) return;
    state.active = false;
    reflectApply(mapDelete, this.#handles, [state.handle]);
    this.#disposeLease(state.lease);
    this.#resetIdle();
  }
  #guard(job: Job): Readonly<VaultSession> {
    if (!this.#idleCurrent()) throw new IdentityError('LOCKED');
    const session = job.lease.current();
    if (this.#disposed || job.epoch !== this.#epoch || typeof session !== 'object' || session === null) throw new IdentityError('LOCKED');
    if (aborted(job.signal)) throw new IdentityError('CANCELLED');
    if (job.revision !== undefined && session.revision !== job.revision) throw new IdentityError('CONFLICT');
    return session;
  }
  #protocol(): MessagingIdentityProvider {
    if (typeof this.#provider !== 'object' || this.#provider === null || this.#provider.id !== IDENTITY_PROVIDER_ID) {
      throw new IdentityError('UNSUPPORTED_PROVIDER');
    }
    if (typeof this.#provider.generate !== 'function' || typeof this.#provider.publicKey !== 'function') {
      throw new IdentityError('UNSUPPORTED_PROVIDER');
    }
    return this.#provider;
  }
  #randomBytes(length: number): Uint8Array<ArrayBuffer> {
    let buf: Uint8Array<ArrayBuffer> | undefined;
    try {
      buf = new NativeUint8Array(length);
      const out = crypto.getRandomValues(buf);
      if (out !== buf) throw new IdentityError('UNSUPPORTED_PROVIDER');
      return buf;
    } catch {
      safeZero(buf);
      throw new IdentityError('UNSUPPORTED_PROVIDER');
    }
  }
  #random(bytes: number): string {
    const buf = this.#randomBytes(bytes);
    try { return encodeBase64url(buf); }
    catch { throw new IdentityError('UNSUPPORTED_PROVIDER'); }
    finally { safeZero(buf); }
  }
  #recordId(): string {
    const buf = this.#randomBytes(16);
    try {
      let out = '';
      for (let i = 0; i < 16; i++) {
        const b = buf[i]!;
        out += HEX[b >>> 4]! + HEX[b & 0x0f]!;
      }
      return out;
    } finally {
      safeZero(buf);
    }
  }
  async #run<T>(session: VaultSession, signal: AbortSignal | undefined, work: (job: Job) => Promise<T>, committedFallback?: (job: Job) => T): Promise<IdentityResult<T>> {
    if (this.#disposed) return failure('LOCKED');
    let job: Job | undefined; let remove = (): void => undefined; let release = (): void => undefined; let tail: Promise<void> | undefined; let profileId: string | undefined;
    try {
      aborted(signal);
      if (!NativeAbortController || !addSignalListener || !removeSignalListener) throw new IdentityError('UNSUPPORTED_PROVIDER');
      const controller = new NativeAbortController();
      const internalSignal = controllerSignal(controller);
      const lease = fromVault(this.#vault.captureSession(session, () => {
        if (job) this.#wipe(job);
        if (job?.handle) this.#revoke(job.handle);
        safeAbort(controller);
      }));
      if (typeof lease !== 'object' || lease === null || typeof lease.current !== 'function' || typeof lease.dispose !== 'function') {
        throw new IdentityError('STORAGE_UNAVAILABLE');
      }
      const nextJob = objectCreate(null) as Job;
      nextJob.epoch = this.#epoch;
      nextJob.lease = lease;
      nextJob.controller = controller;
      nextJob.signal = internalSignal;
      nextJob.buffers = new NativeSet();
      nextJob.kept = false;
      nextJob.committed = false;
      nextJob.revision = undefined;
      nextJob.reference = undefined;
      nextJob.handle = undefined;
      job = nextJob;
      const abort = (): void => { if (job) this.#wipe(job); safeAbort(controller); };
      remove = () => { try { if (signal !== undefined) reflectApply(removeSignalListener, signal, ['abort', abort]); } catch { /* Cleanup cannot expose caller exceptions. */ } };
      if (signal !== undefined) reflectApply(addSignalListener, signal, ['abort', abort, ONCE_OPTIONS]);
      if (aborted(signal)) abort();
      const currentProfileId = this.#guard(job).profileId;
      if (typeof currentProfileId !== 'string' || currentProfileId.length === 0) throw new IdentityError('STORAGE_UNAVAILABLE');
      profileId = currentProfileId;
      reflectApply(setAdd, this.#jobs, [job]);
      const previous = reflectApply(mapGet, this.#tails, [profileId]) as Promise<void> | undefined;
      tail = new NativePromise(resolve => { release = resolve; });
      reflectApply(mapSet, this.#tails, [profileId, tail]);
      if (previous !== undefined) await previous;
      this.#guard(job);
      const value = await work(job); this.#guard(job);
      return objectFreeze({ ok: true as const, value });
    } catch (input) {
      if (job?.committed && committedFallback) return objectFreeze({ ok: true as const, value: committedFallback(job) });
      if (job?.handle) this.#revoke(job.handle);
      if (job) { try { this.#guard(job); } catch (guardError) { return failure(errorCode(guardError, 'LOCKED')); } }
      const code = errorCode(input, 'STORAGE_UNAVAILABLE');
      return failure(code);
    } finally {
      if (job) {
        this.#wipe(job);
        reflectApply(setClear, job.buffers, []);
        reflectApply(setDelete, this.#jobs, [job]);
        if (!job.kept) this.#disposeLease(job.lease);
      }
      try { remove(); } finally {
        release();
        if (profileId && reflectApply(mapGet, this.#tails, [profileId]) === tail) {
          reflectApply(mapDelete, this.#tails, [profileId]);
        }
      }
    }
  }
  async #synchronize(job: Job): Promise<Readonly<VaultSession>> {
    const session = this.#guard(job);
    fromVault(await this.#vault.commit(session.sessionId, session.revision, [], job.signal));
    const current = this.#guard(job);
    const rev = validRevision(current.revision);
    if (rev !== session.revision) throw new IdentityError('CONFLICT');
    // Bind all subsequent reads, derivation awaits and output publication to this
    // authenticated snapshot. A newer live session revision is not authority for it.
    job.revision = rev; return current;
  }
  async #load(job: Job, recordId: string): Promise<PrivateIdentityRecordV1> {
    const session = await this.#synchronize(job);
    const record = fromVault(await this.#vault.read(session.sessionId, recordId));
    const current = this.#guard(job); if (current.revision !== session.revision) throw new IdentityError('CONFLICT');
    const validated = validateVaultIdentityRecord(record);
    if (validated.id !== recordId) throw new IdentityError();
    const identity = decodeIdentityPayload(validated.payload);
    if (identity.profileId !== session.profileId || identity.identityRecordId !== recordId) throw new IdentityError();
    return identity;
  }
  #select(job: Job, recordId: string, publicKey: string): IdentityHandle {
    const session = this.#guard(job);
    if (this.#generation >= MAX_SAFE_INTEGER - 1) throw new IdentityError('LIMIT_EXCEEDED');
    const handle = objectFreeze({ id: this.#random(32), generation: ++this.#generation, purpose: 'messaging' as const });
    const existing = snapshotMapValues(this.#handles);
    for (let i = 0; i < existing.length; i++) {
      if (existing[i]!.profileId === session.profileId) this.#revoke(existing[i]!);
    }
    const state = objectCreate(null) as HandleState;
    state.handle = handle;
    state.session = session;
    state.lease = job.lease;
    state.profileId = session.profileId;
    state.recordId = recordId;
    state.publicKey = publicKey;
    state.active = true;
    reflectApply(mapSet, this.#handles, [handle, state]);
    job.handle = state; job.kept = true; this.#resetIdle(); return handle;
  }
  #state(handle: IdentityHandle): HandleState {
    if (!this.#idleCurrent()) throw new IdentityError('LOCKED');
    parseIdentityHandle(handle);
    const state = reflectApply(mapGet, this.#handles, [handle]) as HandleState | undefined;
    const current = state?.active ? state.lease.current() : null;
    if (this.#disposed || !state?.active || typeof current !== 'object' || current === null) throw new IdentityError('LOCKED');
    return state;
  }
  async create(session: VaultSession, signal?: AbortSignal): Promise<IdentityResult<CreatedIdentity>> {
    return this.#run<CreatedIdentity>(session, signal, async job => {
      const provider = this.#protocol(); const current = await this.#synchronize(job);
      const records = fromVault(await this.#vault.list(current.sessionId, 'identity'));
      if (this.#guard(job).revision !== current.revision) throw new IdentityError('CONFLICT');
      if (!arrayIsArray(records)) throw new IdentityError();
      for (let i = 0; i < records.length; i++) {
        const elemDesc = objectGetOwnPropertyDescriptor(records, i);
        if (!elemDesc || !objectHasOwn(elemDesc, 'value')) throw new IdentityError();
        const validated = validateVaultIdentityRecord(elemDesc.value);
        const parsed = decodeIdentityPayload(validated.payload);
        if (parsed.profileId !== current.profileId || parsed.identityRecordId !== validated.id) throw new IdentityError();
        if (parsed.state === 'active') throw new IdentityError('CONFLICT');
      }
      const pair = await provider.generate();
      let rawSecret: unknown;
      let rawPublic: unknown;
      try {
        if (typeof pair !== 'object' || pair === null) throw new IdentityError();
        rawSecret = pair.secretKey;
        if (isUint8ArrayLike(rawSecret)) reflectApply(setAdd, job.buffers, [rawSecret]);
        rawPublic = pair.publicKey;
      } catch (error) {
        safeZero(rawSecret);
        if (isIdentityError(error)) throw error;
        throw new IdentityError();
      }
      this.#guard(job);
      if (typeof rawPublic !== 'string') throw new IdentityError();
      const secretCopy = copyStrictBytes32(rawSecret);
      if (!secretCopy) throw new IdentityError();
      reflectApply(setAdd, job.buffers, [secretCopy]);
      const deriveCopy = copyStrictBytes32(secretCopy);
      if (!deriveCopy) throw new IdentityError();
      reflectApply(setAdd, job.buffers, [deriveCopy]);
      let publicKey: string;
      try {
        publicKey = identityPublicKey(await provider.publicKey(deriveCopy));
      } finally {
        safeZero(deriveCopy);
        reflectApply(setDelete, job.buffers, [deriveCopy]);
      }
      this.#guard(job);
      if (publicKey !== rawPublic) throw new IdentityError();
      const recordId = this.#recordId();
      const collision = fromVault(await this.#vault.read(current.sessionId, recordId)); this.#guard(job);
      if (collision !== null || this.#guard(job).revision !== current.revision) throw new IdentityError('CONFLICT');
      const payload = encodeIdentityPayload({ format: 'p2p-offramp-messaging-identity', version: 1, profileId: current.profileId, identityRecordId: recordId, purpose: 'messaging', providerId: IDENTITY_PROVIDER_ID, publicKey, secretKey: encodeBase64url(secretCopy), state: 'active' });
      if (this.#guard(job).revision !== current.revision) throw new IdentityError('CONFLICT');
      const rawRevision = fromVault(await this.#vault.commit(current.sessionId, current.revision, [{ op: 'put', record: { id: recordId, kind: 'identity', schemaVersion: 1, payload } }], job.signal));
      job.committed = true; job.reference = objectFreeze({ profileId: current.profileId, identityRecordId: recordId });
      job.revision = validRevision(rawRevision);
      this.#guard(job);
      return objectFreeze({ profileId: current.profileId, identityRecordId: recordId, state: 'unlocked' as const, handle: this.#select(job, recordId, publicKey) });
    }, job => {
      if (job.handle) this.#revoke(job.handle);
      const ref = job.reference!;
      return objectFreeze({ profileId: ref.profileId, identityRecordId: ref.identityRecordId, state: 'locked' as const, handle: null });
    });
  }
  async unlock(session: VaultSession, identityRecord: string, signal?: AbortSignal): Promise<IdentityResult<IdentityHandle>> {
    return this.#run(session, signal, async job => {
      const provider = this.#protocol(); const recordId = identityRecordId(identityRecord); const record = await this.#load(job, recordId);
      if (record.state !== 'active') throw new IdentityError();
      const secret = decodeBase64url(record.secretKey, 32, 32); reflectApply(setAdd, job.buffers, [secret]);
      const publicKey = identityPublicKey(await provider.publicKey(secret)); this.#guard(job);
      if (publicKey !== record.publicKey) throw new IdentityError();
      return this.#select(job, recordId, publicKey);
    });
  }
  /** Explicit G03 consumer migration after byte-preserving restore. Rebinds only profile metadata;
   * the key, record ID and retirement state stay unchanged. No handle is issued or unlocked.
   * sourceProfileId is the caller's expected original binding, never an imported migration program.
   */
  async adoptRestored(session: VaultSession, identityRecord: string, sourceProfileId: string, signal?: AbortSignal): Promise<IdentityResult<IdentityReference>> {
    return this.#run<IdentityReference>(session, signal, async job => {
      const provider = this.#protocol();
      const recordId = identityRecordId(identityRecord), source = identityRecordId(sourceProfileId);
      const current = await this.#synchronize(job);
      if (source === current.profileId) throw new IdentityError();
      const record = fromVault(await this.#vault.read(current.sessionId, recordId)); this.#guard(job);
      const validated = validateVaultIdentityRecord(record);
      if (validated.id !== recordId) throw new IdentityError();
      const identity = decodeIdentityPayload(validated.payload);
      if (identity.profileId !== source || identity.identityRecordId !== recordId) throw new IdentityError();
      const records = fromVault(await this.#vault.list(current.sessionId, 'identity')); this.#guard(job);
      if (!arrayIsArray(records)) throw new IdentityError();
      for (let i = 0; i < records.length; i++) {
        const elemDesc = objectGetOwnPropertyDescriptor(records, i);
        if (!elemDesc || !objectHasOwn(elemDesc, 'value')) throw new IdentityError();
        const other = validateVaultIdentityRecord(elemDesc.value);
        const parsed = decodeIdentityPayload(other.payload);
        if (parsed.identityRecordId !== other.id) throw new IdentityError();
        if (other.id !== recordId && identity.state === 'active' && parsed.state === 'active') throw new IdentityError('CONFLICT');
      }
      const secret = decodeBase64url(identity.secretKey, 32, 32); reflectApply(setAdd, job.buffers, [secret]);
      const publicKey = identityPublicKey(await provider.publicKey(secret)); this.#guard(job);
      if (publicKey !== identity.publicKey) throw new IdentityError();
      const replacement: PrivateRecordV1 = { id: recordId, kind: 'identity', schemaVersion: 1, payload: encodeIdentityPayload({ ...identity, profileId: current.profileId }) };
      job.reference = objectFreeze({ profileId: current.profileId, identityRecordId: recordId });
      const rawRevision = fromVault(await this.#vault.commit(current.sessionId, current.revision, [{ op: 'put', record: replacement }], job.signal));
      job.committed = true; job.revision = validRevision(rawRevision);
      this.#guard(job);
      return job.reference;
    }, job => job.reference!);
  }
  /** Purpose-specific DATA01 native history authentication. This is not a generic key/decryption callback. */
  authenticateHistoryDependencies(session:VaultSession,identityRecord:string,context:IdentityHistoryContext,signal?:AbortSignal):Promise<IdentityResult<IdentityHistoryDependencies>> {
    return this.#run(session,signal,async job=>{
      const recordId=identityRecordId(identityRecord);
      const snapshot=snapshotHistoryContext(context);
      const identity=await this.#load(job,recordId);
      if(identity.state!=='active')throw new IdentityError();
      const secret=decodeBase64url(identity.secretKey,32,32);reflectApply(setAdd,job.buffers,[secret]);
      const provider=createLocalNobleNostrProvider();
      const publicKey=identityPublicKey(await provider.publicKey(secret));this.#guard(job);
      if(publicKey!==identity.publicKey)throw new IdentityError();
      const opened=createDurableTradeChat({vault:this.#vault,session:this.#guard(job),provider,binding:snapshot.binding,participants:snapshot.participants,selfPublicKey:publicKey,maxMessages:MAX_HISTORY_MESSAGES});
      if(!opened.ok)throw new IdentityError(opened.error.code==='LOCKED'||opened.error.code==='CANCELLED'||opened.error.code==='CONFLICT'||opened.error.code==='LIMIT_EXCEEDED'?opened.error.code:'INVALID_IDENTITY');
      try{
        const history=await opened.value.list(secret,job.signal);this.#guard(job);
        if(!history.ok)throw new IdentityError(history.error.code==='LOCKED'||history.error.code==='CANCELLED'||history.error.code==='CONFLICT'||history.error.code==='LIMIT_EXCEEDED'?history.error.code:'INVALID_IDENTITY');
        const current=this.#guard(job);
        const messages=history.value.messages;
        if(!arrayIsArray(messages))throw new IdentityError();
        const records=new NativeArray<{readonly recordId:string;readonly receivedSequence:number;readonly receivedAt:number}>(messages.length);
        for(let i=0;i<messages.length;i++){
          const message=messages[i]!;
          setIndex(records,i,objectFreeze({recordId:message.recordId,receivedSequence:message.receivedSequence,receivedAt:message.receivedAt}));
        }
        return objectFreeze({profileId:current.profileId,revision:current.revision,conversationId:opened.value.conversationId,binding:snapshot.binding,selfPublicKey:publicKey,records:objectFreeze(records)});
      }finally{
        safeZero(secret);
        reflectApply(setDelete,job.buffers,[secret]);
        try{opened.value.close();}catch{/* cleanup cannot mask result */}
      }
    });
  }
  async publicIdentity(handle: IdentityHandle): Promise<IdentityResult<string>> {
    let state: HandleState;
    try { state = this.#state(handle); } catch (error) { return failure(errorCode(error, 'INVALID_IDENTITY')); }
    return this.#run(state.session, undefined, async job => {
      const identity = await this.#load(job, state.recordId); this.#state(handle); this.#guard(job);
      if (identity.state !== 'active' || identity.publicKey !== state.publicKey) throw new IdentityError();
      return state.publicKey;
    });
  }
  async retire(handle: IdentityHandle): Promise<IdentityResult<void>> {
    let state: HandleState;
    try { state = this.#state(handle); } catch (error) { return failure(errorCode(error, 'INVALID_IDENTITY')); }
    const revokeRetired = (): void => {
      const entries = snapshotMapValues(this.#handles);
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        if (entry.profileId === state.profileId && entry.recordId === state.recordId) this.#revoke(entry);
      }
    };
    return this.#run(state.session, undefined, async job => {
      const record = await this.#load(job, state.recordId); this.#state(handle);
      if (record.state !== 'active' || record.publicKey !== state.publicKey) throw new IdentityError();
      const current = this.#guard(job);
      const replacement: PrivateRecordV1 = { id: state.recordId, kind: 'identity', schemaVersion: 1, payload: encodeIdentityPayload({ ...record, state: 'retired' }) };
      const rawRevision = fromVault(await this.#vault.commit(current.sessionId, current.revision, [{ op: 'put', record: replacement }], job.signal));
      job.committed = true;
      revokeRetired();
      job.revision = validRevision(rawRevision);
    }, () => { revokeRetired(); return undefined; });
  }
  lockAll(): void {
    this.#epoch++;
    const jobs = snapshotSetValues(this.#jobs);
    // Phase 1: wipe all in-flight secret buffers before any external callback or abort listener runs.
    for (let i = 0; i < jobs.length; i++) this.#wipe(jobs[i]!);
    // Phase 2: revoke all handles and dispose all job leases before dispatching abort events.
    const handles = snapshotMapValues(this.#handles);
    for (let i = 0; i < handles.length; i++) this.#revoke(handles[i]!);
    for (let i = 0; i < jobs.length; i++) this.#disposeLease(jobs[i]!.lease);
    // Phase 3: dispatch abort only after all secrets are wiped and handles revoked.
    for (let i = 0; i < jobs.length; i++) safeAbort(jobs[i]!.controller);
    // Phase 4: clear idle timer / deadline.
    try { this.#resetIdle(); } catch { /* ignore clock/timer errors on lock */ }
  }
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.lockAll();
    const timer = this.#idleTimer;
    this.#idleTimer = undefined;
    this.#deadline = undefined;
    if (timer !== undefined) {
      try { clearTimeout(timer); } catch { /* ignore */ }
    }
    const detach = this.#detachLifecycle;
    this.#detachLifecycle = undefined;
    if (detach) detach();
  }
}

/** Narrow public composition capability intended only for an explicitly constructed private Worker. */
export function createIdentityHistoryRetention(vault:IdentityVault){
  const service=new MessagingIdentityService(vault,{provider:createLocalNobleIdentityProvider(),lifecycle:false});
  return objectFreeze({
    authenticate:(session:VaultSession,identityRecordId:string,context:IdentityHistoryContext,signal?:AbortSignal)=>service.authenticateHistoryDependencies(session,identityRecordId,context,signal),
    dispose:()=>service.dispose(),
  });
}
export type IdentityHistoryRetention=ReturnType<typeof createIdentityHistoryRetention>;
