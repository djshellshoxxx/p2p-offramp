import { MAX_VAULT_PROFILES, parseVaultEnvelope, ValidationError, type VaultEnvelopeV1 } from '../../schemas/index.ts';
import type { VaultErrorCode } from '../../schemas/index.ts';

const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const arrayPrototype = Array.prototype;
const NativeArray = Array;
const NativeError = Error;
const NativePromise = Promise;
const NativeSet = Set;
const NativeWeakMap = WeakMap;
const numberIsSafeInteger = Number.isSafeInteger;
const numberToString = Number.prototype.toString;
const stringCharCodeAt = String.prototype.charCodeAt;
const setAdd = NativeSet.prototype.add;
const setDelete = NativeSet.prototype.delete;
const setClear = NativeSet.prototype.clear;
const setValues = NativeSet.prototype.values;
const setIteratorNext = (objectGetPrototypeOf(new NativeSet().values()) as { next: (this: Iterator<unknown>) => IteratorResult<unknown> }).next;
const weakMapGet = NativeWeakMap.prototype.get;
const weakMapSet = NativeWeakMap.prototype.set;

const NativeDOMException = typeof DOMException === 'function' ? DOMException : undefined;
let domExceptionNameGet: ((this: DOMException) => string) | undefined;
if (NativeDOMException) {
  let proto: unknown = NativeDOMException.prototype;
  while (typeof proto === 'object' && proto !== null) {
    const desc = objectGetOwnPropertyDescriptor(proto, 'name');
    if (desc && typeof desc.get === 'function') {
      domExceptionNameGet = desc.get as (this: DOMException) => string;
      break;
    }
    proto = objectGetPrototypeOf(proto);
  }
}

let abortSignalAbortedGet: ((this: AbortSignal) => boolean) | undefined;
let eventTargetAddEventListener: EventTarget['addEventListener'] | undefined;
let eventTargetRemoveEventListener: EventTarget['removeEventListener'] | undefined;
if (typeof AbortSignal === 'function') {
  let proto: unknown = AbortSignal.prototype;
  while (typeof proto === 'object' && proto !== null) {
    if (!abortSignalAbortedGet) {
      const desc = objectGetOwnPropertyDescriptor(proto, 'aborted');
      if (desc && typeof desc.get === 'function') abortSignalAbortedGet = desc.get as (this: AbortSignal) => boolean;
    }
    if (!eventTargetAddEventListener) {
      const desc = objectGetOwnPropertyDescriptor(proto, 'addEventListener');
      if (desc && typeof desc.value === 'function') eventTargetAddEventListener = desc.value as EventTarget['addEventListener'];
    }
    if (!eventTargetRemoveEventListener) {
      const desc = objectGetOwnPropertyDescriptor(proto, 'removeEventListener');
      if (desc && typeof desc.value === 'function') eventTargetRemoveEventListener = desc.value as EventTarget['removeEventListener'];
    }
    proto = objectGetPrototypeOf(proto);
  }
}

function dataDescriptor(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc;
}

const storageErrors = new NativeWeakMap<object, VaultErrorCode>();
function lookupStorageError(error: unknown): VaultErrorCode | undefined {
  return typeof error === 'object' && error !== null ? reflectApply(weakMapGet, storageErrors, [error]) : undefined;
}

export class VaultStorageError extends Error {
  declare readonly code: VaultErrorCode;
  constructor(code: VaultErrorCode) {
    super('Vault storage operation failed.');
    objectDefineProperty(this, 'name', dataDescriptor('VaultStorageError', true, false, true));
    // Keep code configurable/writable to preserve host-boundary test compatibility while resisting Object.prototype.code setters.
    objectDefineProperty(this, 'code', dataDescriptor(code, true, true, true));
    reflectApply(weakMapSet, storageErrors, [this, code]);
  }
}

export interface StoreWriteOptions { signal?: AbortSignal; assertCurrent?: () => void; }
/**
 * IndexedDB's 'default' durability lets a user agent fire `complete` before the write is flushed to disk, so
 * an OS crash or power loss could roll back a commit already reported (and acted on, e.g. the G12
 * broadcast-unknown marker written before any wallet send). Engines without the option ignore it.
 */
const DURABLE: IDBTransactionOptions = objectFreeze({ durability: 'strict' });
/** Opaque public row keys only. `truncated` means rows beyond the bound exist and were not listed. */
export interface ProfileInventory { readonly profileIds: readonly string[]; readonly truncated: boolean; }
export interface VaultStore {
  get(profileId: string): Promise<VaultEnvelopeV1 | undefined>;
  listProfileIds(): Promise<ProfileInventory>;
  add(envelope: VaultEnvelopeV1, options?: StoreWriteOptions): Promise<void>;
  compareAndSwap(expected: VaultEnvelopeV1, next: VaultEnvelopeV1, options?: StoreWriteOptions): Promise<void>;
  /** Adds a new profile only if `source` is still byte-identical, in the same transaction (G03 reseal). */
  addWithSource(source: VaultEnvelopeV1, next: VaultEnvelopeV1, options?: StoreWriteOptions): Promise<void>;
  subscribeInvalidation(listener: () => void): () => void;
  /** Terminal connection teardown. Shared injected stores remain caller-owned. */
  close?(): void;
}

const ENVELOPE_FIELDS: readonly string[] = objectFreeze(['format', 'version', 'profileId', 'keyId', 'revision', 'wrappedKey', 'snapshot']);
const WRAPPED_KEY_FIELDS: readonly string[] = objectFreeze(['kdf', 'iterations', 'salt', 'cipher', 'nonce', 'ciphertext']);
const SNAPSHOT_FIELDS: readonly string[] = objectFreeze(['nonce', 'ciphertext']);
const WRITE_OPTION_KEYS: Record<string, true> = objectCreate(null) as Record<string, true>;
WRITE_OPTION_KEYS.signal = true;
WRITE_OPTION_KEYS.assertCurrent = true;

function keyInList(key: string, keys: readonly string[]): boolean {
  for (let i = 0; i < keys.length; i++) if (keys[i] === key) return true;
  return false;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && numberIsSafeInteger(value) && value >= 0 && !objectIs(value, -0);
}

function isProfileId(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 32) return false;
  for (let i = 0; i < 32; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

function readExactPlainRecord(input: unknown, keys: readonly string[]): Record<string, unknown> | null {
  try {
    if (typeof input !== 'object' || input === null || arrayIsArray(input)) return null;
    const proto: unknown = objectGetPrototypeOf(input);
    if (proto !== objectPrototype && proto !== null) return null;
    const own = reflectOwnKeys(input);
    if (own.length !== keys.length) return null;
    for (let i = 0; i < own.length; i++) {
      const k = own[i];
      if (typeof k !== 'string' || !keyInList(k, keys)) return null;
    }
    const out = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const desc = objectGetOwnPropertyDescriptor(input, k);
      if (!desc || !objectHasOwn(desc, 'value') || desc.enumerable !== true) return null;
      out[k] = desc.value;
    }
    return out;
  } catch {
    return null;
  }
}

function sameWrappedKey(a: unknown, b: unknown): boolean {
  const ka = readExactPlainRecord(a, WRAPPED_KEY_FIELDS);
  const kb = readExactPlainRecord(b, WRAPPED_KEY_FIELDS);
  if (!ka || !kb) return false;
  return (
    typeof ka.kdf === 'string' && ka.kdf === kb.kdf &&
    isNonNegativeSafeInteger(ka.iterations) && objectIs(ka.iterations, kb.iterations) &&
    typeof ka.salt === 'string' && ka.salt === kb.salt &&
    typeof ka.cipher === 'string' && ka.cipher === kb.cipher &&
    typeof ka.nonce === 'string' && ka.nonce === kb.nonce &&
    typeof ka.ciphertext === 'string' && ka.ciphertext === kb.ciphertext
  );
}

export function sameEnvelope(a: VaultEnvelopeV1, b: VaultEnvelopeV1): boolean {
  const ea = readExactPlainRecord(a, ENVELOPE_FIELDS);
  const eb = readExactPlainRecord(b, ENVELOPE_FIELDS);
  if (!ea || !eb) return false;
  const sa = readExactPlainRecord(ea.snapshot, SNAPSHOT_FIELDS);
  const sb = readExactPlainRecord(eb.snapshot, SNAPSHOT_FIELDS);
  if (!sa || !sb) return false;
  return (
    typeof ea.format === 'string' && ea.format === eb.format &&
    isNonNegativeSafeInteger(ea.version) && objectIs(ea.version, eb.version) &&
    typeof ea.profileId === 'string' && ea.profileId === eb.profileId &&
    typeof ea.keyId === 'string' && ea.keyId === eb.keyId &&
    isNonNegativeSafeInteger(ea.revision) && objectIs(ea.revision, eb.revision) &&
    sameWrappedKey(ea.wrappedKey, eb.wrappedKey) &&
    typeof sa.nonce === 'string' && sa.nonce === sb.nonce &&
    typeof sa.ciphertext === 'string' && sa.ciphertext === sb.ciphertext
  );
}

function storageError(error: unknown): VaultStorageError {
  let name: unknown;
  try {
    if (domExceptionNameGet && typeof error === 'object' && error !== null) {
      name = reflectApply(domExceptionNameGet, error as DOMException, []);
    } else if (NativeDOMException && error instanceof NativeDOMException) {
      name = (error as DOMException).name;
    }
  } catch { /* fixed fallback */ }
  return new VaultStorageError(
    name === 'QuotaExceededError' ? 'QUOTA_EXCEEDED' :
    name === 'ConstraintError' ? 'ALREADY_EXISTS' :
    name === 'VersionError' ? 'UNSUPPORTED_VERSION' : 'STORAGE_UNAVAILABLE',
  );
}

function readStorageError(source: { readonly error: unknown }): VaultStorageError {
  let raw: unknown;
  try { raw = source.error; } catch (error) { return storageError(error); }
  return storageError(raw);
}

interface ParsedWriteOptions {
  readonly signal: AbortSignal | undefined;
  readonly assertCurrent: (() => void) | undefined;
}

function parseWriteOptions(options: unknown): ParsedWriteOptions {
  if (options === undefined) return { signal: undefined, assertCurrent: undefined };
  try {
    if (typeof options !== 'object' || options === null || arrayIsArray(options)) throw new ValidationError();
    const proto: unknown = objectGetPrototypeOf(options);
    if (proto !== objectPrototype && proto !== null) throw new ValidationError();
    const own = reflectOwnKeys(options);
    for (let i = 0; i < own.length; i++) {
      const k = own[i];
      if (typeof k !== 'string' || !objectHasOwn(WRITE_OPTION_KEYS, k)) throw new ValidationError();
    }
    let signal: AbortSignal | undefined;
    const sigDesc = objectGetOwnPropertyDescriptor(options, 'signal');
    if (sigDesc !== undefined) {
      if (!objectHasOwn(sigDesc, 'value') || sigDesc.enumerable !== true) throw new ValidationError();
      if (sigDesc.value !== undefined) {
        if (
          !abortSignalAbortedGet || !eventTargetAddEventListener || !eventTargetRemoveEventListener ||
          typeof sigDesc.value !== 'object' || sigDesc.value === null
        ) throw new ValidationError();
        // Genuine AbortSignal brand check ignoring shadowed getters.
        reflectApply(abortSignalAbortedGet, sigDesc.value as AbortSignal, []);
        signal = sigDesc.value as AbortSignal;
      }
    }
    let assertCurrent: (() => void) | undefined;
    const curDesc = objectGetOwnPropertyDescriptor(options, 'assertCurrent');
    if (curDesc !== undefined) {
      if (!objectHasOwn(curDesc, 'value') || curDesc.enumerable !== true) throw new ValidationError();
      if (curDesc.value !== undefined) {
        if (typeof curDesc.value !== 'function') throw new ValidationError();
        assertCurrent = curDesc.value as () => void;
      }
    }
    return { signal, assertCurrent };
  } catch {
    throw new ValidationError();
  }
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  if (!signal) return false;
  try { return reflectApply(abortSignalAbortedGet!, signal, []) === true; }
  catch { return true; }
}

function checkCurrent(options: ParsedWriteOptions): void {
  if (isSignalAborted(options.signal)) throw new VaultStorageError('CANCELLED');
  if (options.assertCurrent) {
    try { options.assertCurrent(); } catch { throw new VaultStorageError('CANCELLED'); }
    if (isSignalAborted(options.signal)) throw new VaultStorageError('CANCELLED');
  }
}

function snapshotSet<T>(set: Set<T>): readonly T[] {
  const items = new NativeArray<T>();
  let count = 0;
  const iter = reflectApply(setValues, set, []);
  for (;;) {
    const step = reflectApply(setIteratorNext, iter, []);
    if (step.done) break;
    objectDefineProperty(items, count++, dataDescriptor(step.value, true, true, true));
  }
  return items;
}

function rejectNative<T>(error: VaultStorageError): Promise<T> {
  return new NativePromise<T>((_resolve, reject) => { reject(error); });
}

/** One encrypted row per opaque profile ID; no plaintext indexes or destructive reset path. */
export class IndexedDbVaultStore implements VaultStore {
  #connection: Promise<IDBDatabase> | undefined;
  #database: IDBDatabase | undefined;
  #closed = false;
  #cancelOpen: (() => void) | undefined;
  #transactions = new NativeSet<IDBTransaction>();
  #listeners = new NativeSet<() => void>();
  readonly #factory: IDBFactory | undefined;

  constructor(factory?: IDBFactory) {
    if (arguments.length === 0) {
      try { this.#factory = globalThis.indexedDB; } catch { this.#factory = undefined; }
    } else {
      this.#factory = factory;
    }
  }

  subscribeInvalidation(listener: () => void): () => void {
    if (typeof listener !== 'function') throw new ValidationError();
    if (this.#closed) {
      try { listener(); } catch { /* Invalidation is terminal even if a subscriber fails. */ }
      return () => undefined;
    }
    reflectApply(setAdd, this.#listeners, [listener]);
    return () => { reflectApply(setDelete, this.#listeners, [listener]); };
  }

  #notifyInvalidated(): void {
    const snapshot = snapshotSet(this.#listeners);
    for (let i = 0; i < snapshot.length; i++) {
      try { snapshot[i]!(); } catch { /* Every original subscriber must receive invalidation. */ }
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const db = this.#database;
    this.#database = undefined;
    this.#connection = undefined;
    const cancel = this.#cancelOpen;
    this.#cancelOpen = undefined;
    try { cancel?.(); } catch { /* best effort */ }
    const activeTxs = snapshotSet(this.#transactions);
    reflectApply(setClear, this.#transactions, []);
    for (let i = 0; i < activeTxs.length; i++) {
      try { activeTxs[i]!.abort(); } catch { /* committed transactions stay committed */ }
    }
    try { db?.close(); } catch { /* best effort */ }
    this.#notifyInvalidated();
    reflectApply(setClear, this.#listeners, []);
  }

  #ensureOpen(): void {
    if (this.#closed) throw new VaultStorageError('STORAGE_UNAVAILABLE');
  }

  #db(): Promise<IDBDatabase> {
    if (this.#closed) return rejectNative(new VaultStorageError('STORAGE_UNAVAILABLE'));
    let secure = false;
    try { secure = globalThis.isSecureContext === true; } catch { secure = false; }
    let hasOpen = false;
    try { hasOpen = typeof this.#factory === 'object' && this.#factory !== null && typeof this.#factory.open === 'function'; } catch { hasOpen = false; }
    if (!secure || !hasOpen) return rejectNative(new VaultStorageError('UNSUPPORTED_ENVIRONMENT'));
    if (this.#connection) return this.#connection;

    let cancel: () => void = () => undefined;
    const opening = new NativePromise<IDBDatabase>((resolve, reject) => {
      let settled = false;
      let resolved = false;
      const resolveOnce = (db: IDBDatabase): void => {
        if (settled) return;
        settled = true;
        resolved = true;
        resolve(db);
      };
      const fail = (error: VaultStorageError): void => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      cancel = () => { fail(new VaultStorageError('STORAGE_UNAVAILABLE')); };
      let request: IDBOpenDBRequest;
      try {
        request = this.#factory!.open('p2p-offramp-vault', 1);
      } catch (error) {
        fail(storageError(error));
        return;
      }
      request.onupgradeneeded = () => {
        try {
          if (!request.result.objectStoreNames.contains('vaults')) {
            request.result.createObjectStore('vaults', { keyPath: 'profileId' });
          }
        } catch (error) {
          try { request.transaction?.abort(); } catch { /* best effort */ }
          fail(storageError(error));
        }
      };
      request.onerror = () => { fail(readStorageError(request)); };
      request.onblocked = () => { fail(new VaultStorageError('STORAGE_UNAVAILABLE')); };
      request.onsuccess = () => {
        if (resolved) return;
        let db: IDBDatabase;
        try { db = request.result; } catch (error) { fail(storageError(error)); return; }
        if (typeof db !== 'object' || db === null) {
          fail(new VaultStorageError('STORAGE_UNAVAILABLE'));
          return;
        }
        if (settled || this.#closed || this.#connection !== opening) {
          try { db.close(); } catch { /* best effort */ }
          fail(new VaultStorageError('STORAGE_UNAVAILABLE'));
          return;
        }
        const invalidate = (): void => {
          if (this.#database !== db) return;
          this.#database = undefined;
          if (this.#connection === opening) this.#connection = undefined;
          this.#notifyInvalidated();
        };
        try {
          db.onversionchange = () => { try { db.close(); } catch { /* best effort */ } invalidate(); };
          db.onclose = invalidate;
          const tx = db.transaction('vaults', 'readonly');
          if (tx.objectStore('vaults').keyPath !== 'profileId') {
            try { tx.abort(); } catch { /* best effort */ }
            throw new NativeError();
          }
          this.#database = db;
          resolveOnce(db);
        } catch (error) {
          try { db.close(); } catch { /* best effort */ }
          fail(storageError(error));
        }
      };
    });
    this.#connection = opening;
    this.#cancelOpen = cancel;
    // Clear only this failed attempt without relying on Promise.prototype.then.
    void (async () => {
      try {
        await opening;
        if (this.#connection === opening) this.#cancelOpen = undefined;
      } catch {
        if (this.#connection === opening) {
          this.#connection = undefined;
          this.#cancelOpen = undefined;
        }
      }
    })();
    return opening;
  }

  async get(profileId: string): Promise<VaultEnvelopeV1 | undefined> {
    if (!isProfileId(profileId)) throw new ValidationError();
    let db: IDBDatabase;
    try { db = await this.#db(); }
    catch (error) {
      if (lookupStorageError(error) !== undefined) throw error;
      throw storageError(error);
    }
    this.#ensureOpen();
    let raw: unknown;
    await new NativePromise<void>((resolve, reject) => {
      let tx: IDBTransaction;
      try {
        tx = db.transaction('vaults', 'readonly');
        reflectApply(setAdd, this.#transactions, [tx]);
      } catch (error) {
        reject(storageError(error));
        return;
      }
      let settled = false;
      let failure: VaultStorageError | undefined;
      const finishOk = (): void => {
        if (settled) return;
        settled = true;
        reflectApply(setDelete, this.#transactions, [tx]);
        resolve();
      };
      const finishErr = (err: VaultStorageError): void => {
        if (settled) return;
        settled = true;
        reflectApply(setDelete, this.#transactions, [tx]);
        reject(err);
      };
      tx.onerror = () => { failure ??= readStorageError(tx); };
      tx.onabort = () => { finishErr(failure ?? readStorageError(tx)); };
      tx.oncomplete = () => {
        if (failure) finishErr(failure);
        else finishOk();
      };
      try {
        const request = tx.objectStore('vaults').get(profileId);
        request.onsuccess = () => {
          try { raw = request.result; }
          catch (error) {
            failure ??= storageError(error);
            try { tx.abort(); } catch { /* terminal event decides */ }
          }
        };
        request.onerror = () => { failure ??= readStorageError(request); };
      } catch (error) {
        failure ??= storageError(error);
        try { tx.abort(); } catch { finishErr(failure); }
      }
    });
    return raw === undefined ? undefined : parseVaultEnvelope(raw);
  }

  async listProfileIds(): Promise<ProfileInventory> {
    let db: IDBDatabase;
    try { db = await this.#db(); }
    catch (error) {
      if (lookupStorageError(error) !== undefined) throw error;
      throw storageError(error);
    }
    this.#ensureOpen();
    let raw: unknown;
    await new NativePromise<void>((resolve, reject) => {
      let tx: IDBTransaction;
      try {
        tx = db.transaction('vaults', 'readonly');
        reflectApply(setAdd, this.#transactions, [tx]);
      } catch (error) {
        reject(storageError(error));
        return;
      }
      let settled = false;
      let failure: VaultStorageError | undefined;
      const finishOk = (): void => {
        if (settled) return;
        settled = true;
        reflectApply(setDelete, this.#transactions, [tx]);
        resolve();
      };
      const finishErr = (err: VaultStorageError): void => {
        if (settled) return;
        settled = true;
        reflectApply(setDelete, this.#transactions, [tx]);
        reject(err);
      };
      tx.onerror = () => { failure ??= readStorageError(tx); };
      tx.onabort = () => { finishErr(failure ?? readStorageError(tx)); };
      tx.oncomplete = () => {
        if (failure) finishErr(failure);
        else finishOk();
      };
      try {
        // One extra key detects rows beyond the bound without reading every key or any envelope.
        const request = tx.objectStore('vaults').getAllKeys(null, MAX_VAULT_PROFILES + 1);
        request.onsuccess = () => {
          try { raw = request.result; }
          catch (error) {
            failure ??= storageError(error);
            try { tx.abort(); } catch { /* terminal event decides */ }
          }
        };
        request.onerror = () => { failure ??= readStorageError(request); };
      } catch (error) {
        failure ??= storageError(error);
        try { tx.abort(); } catch { finishErr(failure); }
      }
    });
    // A malformed, non-plain, sparse, or foreign key array is corrupt state: fail closed without deleting or exposing it.
    let len: number;
    try {
      if (!arrayIsArray(raw) || objectGetPrototypeOf(raw) !== arrayPrototype) {
        throw new VaultStorageError('STORAGE_UNAVAILABLE');
      }
      const lenDesc = objectGetOwnPropertyDescriptor(raw, 'length');
      const rawLen: unknown = lenDesc && objectHasOwn(lenDesc, 'value') ? lenDesc.value : undefined;
      if (!isNonNegativeSafeInteger(rawLen) || rawLen > MAX_VAULT_PROFILES + 1) {
        throw new VaultStorageError('STORAGE_UNAVAILABLE');
      }
      if (reflectOwnKeys(raw).length !== rawLen + 1) {
        throw new VaultStorageError('STORAGE_UNAVAILABLE');
      }
      len = rawLen;
    } catch (error) {
      if (lookupStorageError(error) !== undefined) throw error;
      throw new VaultStorageError('STORAGE_UNAVAILABLE');
    }
    const outLen = len > MAX_VAULT_PROFILES ? MAX_VAULT_PROFILES : len;
    const out = new NativeArray<string>(outLen);
    for (let i = 0; i < len; i++) {
      let itemDesc: PropertyDescriptor | undefined;
      try { itemDesc = objectGetOwnPropertyDescriptor(raw, reflectApply(numberToString, i, [10])); }
      catch { throw new VaultStorageError('STORAGE_UNAVAILABLE'); }
      if (!itemDesc || !objectHasOwn(itemDesc, 'value') || itemDesc.enumerable !== true || !isProfileId(itemDesc.value)) {
        throw new VaultStorageError('STORAGE_UNAVAILABLE');
      }
      if (i < outLen) {
        objectDefineProperty(out, i, dataDescriptor(itemDesc.value, true, true, true));
      }
    }
    return objectFreeze({ profileIds: objectFreeze(out), truncated: len > MAX_VAULT_PROFILES });
  }

  async add(input: VaultEnvelopeV1, options?: StoreWriteOptions): Promise<void> {
    const envelope = parseVaultEnvelope(input);
    await this.#write(undefined, envelope, options, 'add');
  }

  async addWithSource(input: VaultEnvelopeV1, replacement: VaultEnvelopeV1, options?: StoreWriteOptions): Promise<void> {
    const source = parseVaultEnvelope(input), next = parseVaultEnvelope(replacement);
    // The destination is a distinct profile; it must never replace or alias the retained source.
    if (next.profileId === source.profileId || next.keyId === source.keyId) throw new ValidationError();
    await this.#write(source, next, options, 'add');
  }

  async compareAndSwap(input: VaultEnvelopeV1, replacement: VaultEnvelopeV1, options?: StoreWriteOptions): Promise<void> {
    const expected = parseVaultEnvelope(input), next = parseVaultEnvelope(replacement);
    if (
      next.profileId !== expected.profileId ||
      next.keyId !== expected.keyId ||
      next.revision !== expected.revision + 1 ||
      !sameWrappedKey(next.wrappedKey, expected.wrappedKey)
    ) throw new ValidationError();
    await this.#write(expected, next, options, 'put');
  }

  /**
   * `expected`, when given, must be the exact current row of its profile at transaction time. Then either
   * `put` replaces that row (CAS) or `add` inserts a new row under the profile bound.
   */
  async #write(expected: VaultEnvelopeV1 | undefined, next: VaultEnvelopeV1, rawOptions: StoreWriteOptions | undefined, mode: 'add' | 'put'): Promise<void> {
    const options = parseWriteOptions(rawOptions);
    checkCurrent(options);
    let db: IDBDatabase;
    try { db = await this.#db(); }
    catch (error) {
      if (lookupStorageError(error) !== undefined) throw error;
      throw storageError(error);
    }
    checkCurrent(options);
    this.#ensureOpen();
    await new NativePromise<void>((resolve, reject) => {
      let tx: IDBTransaction;
      try {
        tx = db.transaction('vaults', 'readwrite', DURABLE);
        reflectApply(setAdd, this.#transactions, [tx]);
      } catch (error) {
        reject(storageError(error));
        return;
      }
      let settled = false;
      let submitted = false;
      let listenerAttached = false;
      let failure: VaultStorageError | undefined;
      const cleanup = (): void => {
        reflectApply(setDelete, this.#transactions, [tx]);
        if (listenerAttached && options.signal) {
          listenerAttached = false;
          try { reflectApply(eventTargetRemoveEventListener!, options.signal, ['abort', abort]); } catch { /* ignore */ }
        }
      };
      const finishOk = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const finishErr = (err: VaultStorageError): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const abort = (): void => {
        failure ??= new VaultStorageError('CANCELLED');
        try { tx.abort(); } catch { /* terminal completion decides */ }
      };
      // Attach terminal transaction handlers before any call that may abort `tx`.
      tx.onerror = () => { failure ??= readStorageError(tx); };
      tx.onabort = () => { finishErr(failure ?? readStorageError(tx)); };
      tx.oncomplete = () => {
        if (!submitted) finishErr(failure ?? new VaultStorageError('STORAGE_UNAVAILABLE'));
        else finishOk();
      };
      if (options.signal) {
        const onceOpts = objectCreate(null) as AddEventListenerOptions;
        onceOpts.once = true;
        try {
          reflectApply(eventTargetAddEventListener!, options.signal, ['abort', abort, onceOpts]);
          listenerAttached = true;
        } catch {
          failure ??= new VaultStorageError('CANCELLED');
          try { tx.abort(); } catch { finishErr(failure); }
          return;
        }
      }
      const put = (): void => {
        if (this.#closed) {
          failure ??= new VaultStorageError('STORAGE_UNAVAILABLE');
          try { tx.abort(); } catch { /* terminal completion decides */ }
          return;
        }
        try { checkCurrent(options); } catch { abort(); return; }
        try {
          const request = mode === 'add' ? tx.objectStore('vaults').add(next) : tx.objectStore('vaults').put(next);
          submitted = true;
          request.onerror = () => { failure ??= readStorageError(request); };
        } catch (error) {
          failure ??= storageError(error);
          abort();
        }
      };
      // Count and add share one readwrite transaction. IndexedDB serializes overlapping readwrite
      // transactions across tabs, so concurrent creates cannot both pass the bound.
      const countThenPut = (): void => {
        if (mode === 'put') { put(); return; }
        if (this.#closed) {
          failure ??= new VaultStorageError('STORAGE_UNAVAILABLE');
          try { tx.abort(); } catch { /* terminal completion decides */ }
          return;
        }
        let counted: IDBRequest<number>;
        try { counted = tx.objectStore('vaults').count(); }
        catch (error) { failure ??= storageError(error); abort(); return; }
        counted.onerror = () => { failure ??= readStorageError(counted); };
        counted.onsuccess = () => {
          let rowCount: unknown;
          try { rowCount = counted.result; } catch { rowCount = undefined; }
          if (!isNonNegativeSafeInteger(rowCount) || rowCount >= MAX_VAULT_PROFILES) {
            failure ??= new VaultStorageError('LIMIT_EXCEEDED');
            try { tx.abort(); } catch { /* terminal event decides */ }
            return;
          }
          put();
        };
      };
      if (expected === undefined) {
        countThenPut();
        if (isSignalAborted(options.signal)) abort();
        return;
      }
      let request: IDBRequest;
      try { request = tx.objectStore('vaults').get(expected.profileId); }
      catch (error) { failure ??= storageError(error); abort(); return; }
      request.onerror = () => { failure ??= readStorageError(request); };
      request.onsuccess = () => {
        if (this.#closed) {
          failure ??= new VaultStorageError('STORAGE_UNAVAILABLE');
          try { tx.abort(); } catch { /* terminal event decides */ }
          return;
        }
        try {
          const actual = request.result === undefined ? undefined : parseVaultEnvelope(request.result);
          if (actual === undefined || !sameEnvelope(actual, expected)) {
            failure ??= new VaultStorageError('CONFLICT');
            try { tx.abort(); } catch { /* terminal event decides */ }
            return;
          }
          countThenPut();
        } catch {
          failure ??= new VaultStorageError('CONFLICT');
          try { tx.abort(); } catch { /* terminal event decides */ }
        }
      };
      if (isSignalAborted(options.signal)) abort();
    });
  }
}
