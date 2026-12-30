import {
  decodeBase64url, encodeBase64url, encodePassphrase, MAX_REVISION, parsePrivateSnapshot, parseVaultEnvelope,
  canonicalEnvelopeBytes, parseBackupBytes, MAX_BACKUP_BYTES, type BackupVerificationReceipt, ValidationError, type PrivateRecordV1, type PrivateSnapshotV1, type RecordKind, type VaultEnvelopeV1,
} from '../../schemas/index.ts';
import type { Mutation, Result, VaultErrorCode, VaultService, VaultSession, VaultSessionLease } from '../../schemas/index.ts';
import { createEnvelope, openEnvelope, encryptRevision, decryptRevision, disposeMaterial, VaultCryptoError,
  type CryptoProvider, type UnlockedMaterial } from './vault-crypto.ts';
import { claimRecoverySlot } from './recovery-slot.ts';
import { browserStorageManager, requestPersistentStorage, type StorageManagerPort, type StoragePersistence } from './persistence.ts';
import { IndexedDbVaultStore, VaultStorageError, sameEnvelope, type ProfileInventory, type VaultStore, type StoreWriteOptions } from './idb-vault-store.ts';
export { VaultStorageError } from './idb-vault-store.ts';
export type { ProfileInventory, VaultStore } from './idb-vault-store.ts';

class Failure extends Error {
  readonly code: VaultErrorCode;
  constructor(code: VaultErrorCode) { super('Vault operation failed.'); this.code = code; }
}
const messages: Record<VaultErrorCode, string> = {
  UNSUPPORTED_ENVIRONMENT: 'Encrypted vault storage is unavailable in this environment.',
  UNSUPPORTED_VERSION: 'This vault version is unsupported.', INVALID_INPUT: 'Invalid vault input.',
  NOT_FOUND: 'The requested vault was not found.', ALREADY_EXISTS: 'A vault with this profile already exists.',
  AUTHENTICATION_FAILED: 'Vault authentication failed.', LOCKED: 'The vault session is locked.',
  CONFLICT: 'The vault changed. Unlock it again before writing.', LIMIT_EXCEEDED: 'The vault safety limit was reached.',
  REKEY_REQUIRED: 'Fresh-key migration is required before further writes.', QUOTA_EXCEEDED: 'Encrypted storage quota was exceeded.',
  BUSY: 'Another backup or recovery operation is still running.',
  STORAGE_UNAVAILABLE: 'Encrypted storage is unavailable. Unlock and reconcile before retrying.', CANCELLED: 'The vault operation was cancelled.',
};
/** Error objects are untrusted, including their prototype and code accessors. */
function isError(error: unknown, type: typeof Failure | typeof ValidationError | typeof VaultCryptoError | typeof VaultStorageError): boolean {
  try { return error instanceof type; } catch { return false; }
}
function errorCode(error: unknown): VaultErrorCode | undefined {
  try {
    if (!(isError(error, Failure) || isError(error, ValidationError) || isError(error, VaultCryptoError) || isError(error, VaultStorageError))) return undefined;
    const property = Object.getOwnPropertyDescriptor(error, 'code');
    const code: unknown = property && 'value' in property ? property.value : undefined;
    return typeof code === 'string' && Object.hasOwn(messages, code) ? code as VaultErrorCode : undefined;
  } catch { return undefined; }
}
function failed(error: unknown): Result<never> {
  const code = errorCode(error) ?? 'STORAGE_UNAVAILABLE';
  return { ok: false, error: { code, retryable: code === 'STORAGE_UNAVAILABLE' || code === 'QUOTA_EXCEEDED', message: messages[code] } };
}
function requireId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{32}$/.test(value)) throw new ValidationError();
  return value;
}
function copyBackupBytes(input: Uint8Array): Uint8Array<ArrayBuffer> {
  try {
    const getter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype) as object, 'byteLength')!.get!;
    const length: unknown = Reflect.apply(getter, input, []);
    if (!(input instanceof Uint8Array) || typeof length !== 'number') throw new ValidationError();
    if (length > MAX_BACKUP_BYTES) throw new ValidationError('LIMIT_EXCEEDED');
    const copy = new Uint8Array(length); Reflect.apply(Uint8Array.prototype.set, copy, [input]); return copy;
  } catch (error) { const code = errorCode(error); throw new ValidationError(code === 'LIMIT_EXCEEDED' || code === 'UNSUPPORTED_VERSION' ? code : 'INVALID_INPUT'); }
}
function requireToken(value: unknown): string { decodeBase64url(value, 32, 32); return value as string; }
/** Checked before a session tail is swapped: a non-signal would otherwise throw while holding it. */
const signalAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const addSignalListener = EventTarget.prototype.addEventListener;
const removeSignalListener = EventTarget.prototype.removeEventListener;
function aborted(signal: unknown): boolean {
  if (signal === undefined) return false;
  try { return Reflect.apply(signalAborted, signal, []) as boolean; } catch { throw new ValidationError(); }
}
function requireSignal(signal: unknown): void { aborted(signal); }
function kind(value: unknown): RecordKind {
  if (value !== 'identity' && value !== 'preference' && value !== 'trade' && value !== 'chat' && value !== 'journal') throw new ValidationError();
  return value;
}
function fields(value: unknown, keys: readonly string[]): Record<string, unknown> {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ValidationError();
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw new ValidationError();
    const own = Reflect.ownKeys(value);
    if (own.length !== keys.length || own.some(key => typeof key !== 'string' || !keys.includes(key))) throw new ValidationError();
    const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of keys) {
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (!property || !('value' in property)) throw new ValidationError();
      copy[key] = property.value;
    }
    return copy;
  } catch { throw new ValidationError(); }
}
function mutationCopies(input: readonly Mutation[], snapshot: PrivateSnapshotV1): Mutation[] {
  try {
    if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype) throw new ValidationError();
    const length = Object.getOwnPropertyDescriptor(input, 'length')?.value as unknown;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) throw new ValidationError();
    if (length > 256) throw new ValidationError('LIMIT_EXCEEDED');
    if (Reflect.ownKeys(input).length !== length + 1) throw new ValidationError();
    const ids = new Set<string>(); const mutations: Mutation[] = [];
    for (let i = 0; i < length; i++) {
      const descriptor = Object.getOwnPropertyDescriptor(input, String(i));
      if (!descriptor || !('value' in descriptor)) throw new ValidationError();
      const raw: unknown = descriptor.value;
      const operation = typeof raw === 'object' && raw !== null ? Object.getOwnPropertyDescriptor(raw, 'op') : undefined;
      if (!operation || !('value' in operation)) throw new ValidationError();
      let mutation: Mutation;
      if (operation.value === 'delete') mutation = { op: 'delete', id: requireId(fields(raw, ['op', 'id']).id) };
      else if (operation.value === 'put') {
        const record = parsePrivateSnapshot({ ...snapshot, records: [fields(raw, ['op', 'record']).record] }).records[0]!;
        mutation = { op: 'put', record };
      } else throw new ValidationError();
      const id = mutation.op === 'put' ? mutation.record.id : mutation.id;
      if (ids.has(id)) throw new ValidationError();
      ids.add(id); mutations.push(mutation);
    }
    return mutations;
  } catch (error) { const code = errorCode(error); throw new ValidationError(code === 'LIMIT_EXCEEDED' || code === 'UNSUPPORTED_VERSION' ? code : 'INVALID_INPUT'); }
}
interface SessionState {
  token: string; generation: number; revoked: boolean; material: UnlockedMaterial;
  snapshot: PrivateSnapshotV1 | undefined; envelope: VaultEnvelopeV1 | undefined;
  tail: Promise<void>; operations: Set<AbortController>;
  revocations: Set<() => void>;
}
/** Public metadata of a resealed copy. The source profile is retained and stays as it was. */
export interface ResealReceipt {
  readonly sourceProfileId: string; readonly newProfileId: string; readonly newKeyId: string; readonly revision: 0; readonly records: number;
}
/** Pure record transform; IDs and kinds must be preserved. Throws to abort the whole reseal. */
export type ResealTransform = (records: readonly PrivateRecordV1[]) => readonly PrivateRecordV1[];
export interface VaultServiceOptions {
  lifecycle?: boolean;
  now?: () => number;
  /** Injected stores are shared by default; true explicitly transfers connection ownership. */
  ownsStore?: boolean;
  /** StorageManager asked for persistent storage after create/unlock. Defaults to `navigator.storage`; null disables. */
  storage?: StorageManagerPort | null;
}

/** G02 authenticated cache and session authority. It never stores plaintext or imports writable DEKs. */
export class EncryptedVaultService implements VaultService {
  #sessions = new Map<string, SessionState>();
  #epoch = 0;
  #disposed = false;
  #opening: Promise<void> = Promise.resolve();
  #pending = new Set<AbortController>();
  readonly #now: () => number;
  #deadline: number | undefined;
  #lastTime = -Infinity;
  #checkingIdle = false;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #lifecycle: boolean;
  #lifecycleWindow: EventTarget | undefined;
  #lifecycleDocument: EventTarget | undefined;
  #unsubscribe: () => void;
  readonly #store: VaultStore;
  readonly #ownsStore: boolean;
  readonly #provider: CryptoProvider;
  readonly #storage: StorageManagerPort | undefined;
  #persistence: StoragePersistence = Object.freeze({ supported: false, persisted: false });
  #persistenceRequested = false;
  constructor(store: VaultStore | undefined = undefined,
    provider: CryptoProvider = globalThis.crypto, options: VaultServiceOptions = {}) {
    this.#now = options.now ?? (() => performance.now());
    this.#store = store ?? new IndexedDbVaultStore(); this.#ownsStore = store === undefined || options.ownsStore === true; this.#provider = provider;
    this.#storage = options.storage === undefined ? browserStorageManager() : options.storage ?? undefined;
    // Structural hosts keep this storage module usable under both DOM and dedicated-Worker libs.
    // Worker callers disable document lifecycle and own revocation through their message boundary.
    const host = globalThis as unknown as { window?: EventTarget; document?: EventTarget };
    this.#lifecycle = options.lifecycle !== false && host.document !== undefined && host.window !== undefined;
    this.#lifecycleWindow = this.#lifecycle ? host.window : undefined;
    this.#lifecycleDocument = this.#lifecycle ? host.document : undefined;
    this.#unsubscribe = this.#store.subscribeInvalidation(() => { this.lockAll(); });
    if (this.#lifecycle) {
      this.#lifecycleWindow!.addEventListener('pagehide', this.#pagehide);
      this.#lifecycleDocument!.addEventListener('keydown', this.#activity, { capture: true });
      this.#lifecycleDocument!.addEventListener('pointerdown', this.#activity, { capture: true });
    }
  }
  #pagehide = (): void => { this.lockAll(); };
  #activity = (event: Event): void => { if (event.isTrusted) this.#resetIdle(true); };
  #idleCurrent(): boolean {
    if (!this.#lifecycle || this.#checkingIdle || this.#sessions.size === 0) return true;
    let now: number;
    try { now = this.#now(); } catch { now = NaN; }
    if (!Number.isFinite(now) || now < 0 || now < this.#lastTime || this.#deadline !== undefined && now >= this.#deadline) {
      this.#checkingIdle = true;
      try { this.lockAll(); } finally { this.#checkingIdle = false; }
      return false;
    }
    this.#lastTime = now; return true;
  }
  #resetIdle(trustedActivity = false): void {
    if (!this.#lifecycle || !this.#idleCurrent()) return;
    if (this.#sessions.size === 0) {
      if (this.#idleTimer !== undefined) clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined; this.#deadline = undefined; return;
    }
    if (this.#idleTimer !== undefined && !trustedActivity) return;
    if (this.#idleTimer !== undefined) clearTimeout(this.#idleTimer);
    // #idleCurrent checked the monotonic clock before activity can renew authority.
    this.#deadline = this.#lastTime + 5 * 60_000;
    this.#idleTimer = setTimeout(() => { this.#idleTimer = undefined; this.lockAll(); }, 5 * 60_000);
  }
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.lockAll(); this.#unsubscribe();
    if (this.#ownsStore) this.#store.close?.();
    if (this.#lifecycle) {
      this.#lifecycleWindow!.removeEventListener('pagehide', this.#pagehide);
      this.#lifecycleDocument!.removeEventListener('keydown', this.#activity, { capture: true });
      this.#lifecycleDocument!.removeEventListener('pointerdown', this.#activity, { capture: true });
    }
  }
  /** Last known persistent-storage state: unsupported until a request made after create/unlock settles. */
  storagePersistence(): StoragePersistence { return this.#persistence; }
  /**
   * Best effort and never awaited: a prompt that stays open or a failing manager cannot affect a vault operation.
   * In a dedicated Worker where `StorageManager.persist()` does not exist, this safely checks `persisted()` only;
   * the window document runtime issues the actual `navigator.storage.persist()` request.
   */
  #requestPersistence(): void {
    try {
      if (this.#persistenceRequested || this.#persistence.persisted) return;
      this.#persistenceRequested = true;
      void requestPersistentStorage(this.#storage).then(state => { if (!this.#disposed) this.#persistence = state; },
        () => undefined).finally(() => { this.#persistenceRequested = false; });
    } catch { this.#persistenceRequested = false; }
  }
  #ensureLive(): void { if (this.#disposed) throw new Failure('LOCKED'); }
  async #result<T>(operation: () => Promise<T>): Promise<Result<T>> {
    try { this.#ensureLive(); return { ok: true, value: await operation() }; } catch (error) { return failed(error); }
  }
  #random(length: number): Uint8Array {
    try { return this.#provider.getRandomValues(new Uint8Array(length)); } catch { throw new Failure('UNSUPPORTED_ENVIRONMENT'); }
  }
  #randomId(): string { return Array.from(this.#random(16), byte => byte.toString(16).padStart(2, '0')).join(''); }
  #randomToken(): string {
    const bytes = this.#random(32); try {
      const token = encodeBase64url(bytes); if (this.#sessions.has(token)) throw new Failure('ALREADY_EXISTS'); return token;
    } finally { bytes.fill(0); }
  }
  #session(token: string): SessionState {
    if (!this.#idleCurrent()) throw new Failure('LOCKED');
    requireToken(token);
    const state = this.#sessions.get(token);
    if (!state || state.revoked || state.snapshot === undefined || state.envelope === undefined) throw new Failure('LOCKED');
    return state;
  }
  #guard(state: SessionState, generation: number, signal?: AbortSignal): void {
    if (!this.#idleCurrent()) throw new Failure('LOCKED');
    if (state.revoked || state.generation !== generation || this.#sessions.get(state.token) !== state) throw new Failure('LOCKED');
    if (aborted(signal)) throw new Failure('CANCELLED');
  }
  #control(signal?: AbortSignal): { controller: AbortController; remove: () => void } {
    const controller = new AbortController();
    const abort = (): void => { controller.abort(); };
    requireSignal(signal);
    const remove = (): void => { try { if (signal !== undefined) Reflect.apply(removeSignalListener, signal, ['abort', abort]); } catch { /* Cleanup cannot replace the fixed operation result. */ } };
    try {
      if (signal !== undefined) Reflect.apply(addSignalListener, signal, ['abort', abort, { once: true }]);
      if (aborted(signal)) abort();
      return { controller, remove };
    } catch { remove(); throw new ValidationError(); }
  }
  #register(snapshot: PrivateSnapshotV1, envelope: VaultEnvelopeV1, material: UnlockedMaterial, token: string): VaultSession {
    this.#sessions.set(token, { token, generation: 0, revoked: false, material, snapshot, envelope,
      tail: Promise.resolve(), operations: new Set(), revocations: new Set() });
    this.#resetIdle();
    return { sessionId: token, profileId: snapshot.profileId, revision: snapshot.revision };
  }
  async #openJob<T>(signal: AbortSignal | undefined, operation: (guard: () => void, control: AbortController) => Promise<T>): Promise<T> {
    requireSignal(signal); const epoch = this.#epoch; const control = this.#control(signal); this.#pending.add(control.controller);
    const previous = this.#opening; let release!: () => void; this.#opening = new Promise(resolve => { release = resolve; });
    const guard = (): void => {
      if (this.#disposed || this.#epoch !== epoch) throw new Failure('LOCKED');
      if (control.controller.signal.aborted) throw new Failure('CANCELLED');
    };
    try { await previous; guard(); return await operation(guard, control.controller); }
    catch (error) { if (isError(error, VaultStorageError) && errorCode(error) === 'CANCELLED') guard(); throw error; }
    finally { release(); this.#pending.delete(control.controller); control.remove(); }
  }
  create(passphrase: string, signal?: AbortSignal, assertCurrent?: () => void): Promise<Result<VaultSession>> {
    return this.#result(async () => {
      if (assertCurrent !== undefined && typeof assertCurrent !== 'function') throw new ValidationError();
      const password = encodePassphrase(passphrase); password.fill(0);
      return this.#openJob(signal, async (sessionGuard, controller) => {
        const guard = (): void => {
          sessionGuard();
          try { assertCurrent?.(); } catch { throw new Failure('CANCELLED'); }
          sessionGuard();
        };
        guard();
        const snapshot: PrivateSnapshotV1 = { format: 'p2p-offramp-private-records', version: 1,
          profileId: this.#randomId(), keyId: this.#randomId(), revision: 0, records: [] };
        const token = this.#randomToken(); let material: UnlockedMaterial | undefined;
        try {
          const sealed = await createEnvelope(snapshot, passphrase, this.#provider); material = sealed.material; guard();
          await this.#store.add(sealed.envelope, { signal: controller.signal, assertCurrent: guard });
          // A completed write wins a concurrent lock/cancel. Never attach a revoked key handle.
          try { guard(); } catch { return { sessionId: token, profileId: snapshot.profileId, revision: 0 }; }
          const session = this.#register(snapshot, sealed.envelope, material, token); material = undefined;
          this.#requestPersistence(); return session;
        } finally { if (material) disposeMaterial(material); }
      });
    });
  }
  /** Public row keys only; no envelope is read, so this reveals nothing beyond G02's observable profile count. */
  listProfiles(signal?: AbortSignal): Promise<Result<ProfileInventory>> {
    return this.#result(async () => {
      requireSignal(signal);
      if (aborted(signal)) throw new Failure('CANCELLED');
      const inventory = await this.#store.listProfileIds();
      if (aborted(signal)) throw new Failure('CANCELLED');
      return inventory;
    });
  }
  unlock(profileId: string, passphrase: string, signal?: AbortSignal): Promise<Result<VaultSession>> {
    return this.#result(async () => {
      requireId(profileId); const password = encodePassphrase(passphrase); password.fill(0);
      return this.#openJob(signal, async guard => {
        const envelope = await this.#store.get(profileId); guard();
        if (!envelope) throw new Failure('NOT_FOUND');
        const opened = await openEnvelope(envelope, passphrase, this.#provider);
        let attached = false;
        try {
          guard(); const token = this.#randomToken(); guard();
          const session = this.#register(opened.snapshot, parseVaultEnvelope(envelope), opened.material, token); attached = true;
          this.#requestPersistence(); return session;
        } finally { if (!attached) disposeMaterial(opened.material); }
      });
    });
  }
  async read(sessionId: string, id: string): Promise<Result<PrivateRecordV1 | null>> {
    try {
      this.#ensureLive(); requireId(id); const state = this.#session(sessionId), generation = state.generation;
      await Promise.resolve(); this.#guard(state, generation);
      const record = state.snapshot!.records.find(record => record.id === id);
      return { ok: true, value: record ? { ...record } : null };
    } catch (error) { return failed(error); }
  }
  async list(sessionId: string, filter?: RecordKind): Promise<Result<PrivateRecordV1[]>> {
    try {
      this.#ensureLive(); if (filter !== undefined) kind(filter);
      const state = this.#session(sessionId), generation = state.generation;
      await Promise.resolve(); this.#guard(state, generation);
      return { ok: true, value: state.snapshot!.records.filter(record => filter === undefined || record.kind === filter).map(record => ({ ...record })) };
    } catch (error) { return failed(error); }
  }
  /** Binds a dependent service to one live vault session, including synchronous lock notification. */
  captureSession(input: VaultSession, onRevoked: () => void): Result<VaultSessionLease> {
    try {
      this.#ensureLive();
      const session = fields(input, ['sessionId', 'profileId', 'revision']);
      if (typeof onRevoked !== 'function' || !Number.isSafeInteger(session.revision) ||
          (session.revision as number) < 0 || (session.revision as number) > MAX_REVISION) throw new ValidationError();
      const state = this.#session(requireToken(session.sessionId));
      if (requireId(session.profileId) !== state.snapshot!.profileId || (session.revision as number) > state.snapshot!.revision) throw new Failure('LOCKED');
      const generation = state.generation;
      let active = true;
      const revoke = (): void => {
        if (!active) return;
        active = false; state.revocations.delete(revoke); onRevoked();
      };
      state.revocations.add(revoke);
      return { ok: true, value: Object.freeze({
        current: (): Readonly<VaultSession> | null => {
          if (!this.#idleCurrent()) return null;
          if (!active || this.#disposed || state.revoked || state.generation !== generation ||
              this.#sessions.get(state.token) !== state || state.snapshot === undefined) return null;
          return Object.freeze({ sessionId: state.token, profileId: state.snapshot.profileId, revision: state.snapshot.revision });
        },
        dispose: (): void => { active = false; state.revocations.delete(revoke); },
      }) };
    } catch (error) { return failed(error); }
  }
  commit(sessionId: string, expectedRevision: number, mutations: readonly Mutation[], signal?: AbortSignal, assertCurrent?: () => void): Promise<Result<number>> {
    return this.#result(async () => {
      const state = this.#session(sessionId), generation = state.generation;
      requireSignal(signal);
      if (assertCurrent !== undefined && typeof assertCurrent !== 'function') throw new ValidationError();
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision > MAX_REVISION) throw new ValidationError();
      const captured = mutationCopies(mutations, state.snapshot!);
      const control = this.#control(signal);
      const previous = state.tail; let release!: () => void; state.tail = new Promise(resolve => { release = resolve; });
      state.operations.add(control.controller);
      const guard = (): void => {
        this.#guard(state, generation, signal);
        // The callback is a local composition capability, never stored input. Do not expose its exception.
        try { assertCurrent?.(); } catch { throw new Failure('CANCELLED'); }
        this.#guard(state, generation, signal);
      };
      try {
        await previous; guard();
        const snapshot = state.snapshot!, expected = state.envelope!;
        if (snapshot.revision !== expectedRevision) throw new Failure('CONFLICT');
        const latest = await this.#store.get(snapshot.profileId); guard();
        if (!latest || !sameEnvelope(parseVaultEnvelope(latest), expected)) { this.lock(sessionId); throw new Failure('CONFLICT'); }
        if (!captured.length) return expectedRevision;
        if (expectedRevision === MAX_REVISION) throw new Failure('REKEY_REQUIRED');
        const records = new Map(snapshot.records.map(record => [record.id, { ...record }]));
        for (const mutation of captured) {
          if (mutation.op === 'delete') records.delete(mutation.id); else records.set(mutation.record.id, mutation.record);
        }
        const candidate = parsePrivateSnapshot({ ...snapshot, revision: expectedRevision + 1,
          records: [...records.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) });
        const next = await encryptRevision(state.material, candidate, expectedRevision); guard();
        const options: StoreWriteOptions = { signal: control.controller.signal, assertCurrent: guard };
        await this.#store.compareAndSwap(expected, next, options);
        if (!state.revoked && state.generation === generation) { state.snapshot = candidate; state.envelope = next; }
        return next.revision;
      } catch (error) {
        if (isError(error, VaultStorageError) && errorCode(error) === 'CANCELLED') { guard(); throw new Failure('CANCELLED'); }
        if ((isError(error, VaultStorageError) && (errorCode(error) === 'CONFLICT' || errorCode(error) === 'STORAGE_UNAVAILABLE')) ||
          (isError(error, Failure) && errorCode(error) === 'CONFLICT') ||
          errorCode(error) === undefined) this.lock(sessionId);
        throw error;
      } finally { release(); state.operations.delete(control.controller); control.remove(); }
    });
  }
  /**
   * Storage-internal authenticated readback: decrypts the persisted row (not the session cache) with the
   * live key. The row must still be exactly this session's envelope; otherwise CONFLICT. Read-only.
   */
  readPersisted(sessionId: string, signal?: AbortSignal): Promise<Result<PrivateRecordV1[]>> {
    return this.#result(async () => {
      const state = this.#session(sessionId), generation = state.generation;
      requireSignal(signal);
      const previous = state.tail; let release!: () => void; state.tail = new Promise(resolve => { release = resolve; });
      try {
        await previous; this.#guard(state, generation, signal);
        const expected = state.envelope!;
        const latest = await this.#store.get(expected.profileId); this.#guard(state, generation, signal);
        if (!latest || !sameEnvelope(parseVaultEnvelope(latest), expected)) throw new Failure('CONFLICT');
        const snapshot = await decryptRevision(state.material, latest); this.#guard(state, generation, signal);
        return snapshot.records.map(record => ({ ...record }));
      } finally { release(); }
    });
  }
  /** Authenticate the supplied complete file against this exact live committed profile. Never restores or writes. */
  verifyBackup(sessionId: string, bytes: Uint8Array, passphrase: string, signal?: AbortSignal, assertCurrent?: () => void): Promise<Result<BackupVerificationReceipt>> {
    return this.#result(async () => {
      requireSignal(signal);
      if (assertCurrent !== undefined && typeof assertCurrent !== 'function') throw new ValidationError();
      const password = encodePassphrase(passphrase); password.fill(0);
      const state = this.#session(sessionId), generation = state.generation;
      const releaseRecovery = claimRecoverySlot();
      if (!releaseRecovery) throw new Failure('BUSY');
      let backupBytes: Uint8Array<ArrayBuffer>;
      try { backupBytes = copyBackupBytes(bytes); } catch (error) { releaseRecovery(); throw error; }
      let control: { controller: AbortController; remove: () => void };
      try { control = this.#control(signal); } catch (error) { backupBytes.fill(0); releaseRecovery(); throw error; }
      const previous = state.tail; let release!: () => void; state.tail = new Promise(resolve => { release = resolve; });
      state.operations.add(control.controller);
      const guard = (): void => {
        this.#guard(state, generation, control.controller.signal);
        try { assertCurrent?.(); } catch { throw new Failure('CANCELLED'); }
        this.#guard(state, generation, control.controller.signal);
      };
      let snapshot: PrivateSnapshotV1 | undefined;
      try {
        await previous; guard();
        const backup = parseBackupBytes(backupBytes), expected = state.envelope!;
        const canonical = canonicalEnvelopeBytes(backup.envelope);
        const checksum = Array.from(new Uint8Array(await this.#provider.subtle.digest('SHA-256', canonical)), value => value.toString(16).padStart(2, '0')).join(''); guard();
        if (checksum !== backup.checksum) throw new ValidationError();
        if (!sameEnvelope(backup.envelope, expected)) throw new Failure('CONFLICT');
        const current = await this.#store.get(expected.profileId); guard();
        if (!current || !sameEnvelope(parseVaultEnvelope(current), expected)) { this.lock(sessionId); throw new Failure('CONFLICT'); }
        const opened = await openEnvelope(backup.envelope, passphrase, this.#provider);
        try { guard(); snapshot = opened.snapshot; }
        finally { disposeMaterial(opened.material); }
        if (JSON.stringify(snapshot) !== JSON.stringify(state.snapshot)) throw new Failure('AUTHENTICATION_FAILED');
        const backupSha256 = Array.from(new Uint8Array(await this.#provider.subtle.digest('SHA-256', backupBytes)), value => value.toString(16).padStart(2, '0')).join(''); guard();
        const latest = await this.#store.get(expected.profileId); guard();
        if (!latest || !sameEnvelope(parseVaultEnvelope(latest), expected)) { this.lock(sessionId); throw new Failure('CONFLICT'); }
        return Object.freeze({profileId:expected.profileId,revision:expected.revision,scope:'complete-profile-v1' as const,envelopeSha256:checksum,backupSha256});
      } finally { snapshot = undefined; backupBytes.fill(0); release(); state.operations.delete(control.controller); control.remove(); releaseRecovery(); }
    });
  }
  /**
   * Read-only G02 synchronization point: confirms the persisted row is still exactly this session's
   * envelope. Never writes or encrypts. A stale session is locked, as commit would, and reports CONFLICT.
   */
  assertFresh(sessionId: string, signal?: AbortSignal): Promise<Result<number>> {
    return this.#result(async () => {
      const state = this.#session(sessionId), generation = state.generation;
      requireSignal(signal);
      const previous = state.tail; let release!: () => void; state.tail = new Promise(resolve => { release = resolve; });
      try {
        await previous; this.#guard(state, generation, signal);
        const expected = state.envelope!;
        const latest = await this.#store.get(expected.profileId); this.#guard(state, generation, signal);
        if (!latest || !sameEnvelope(parseVaultEnvelope(latest), expected)) { this.lock(sessionId); throw new Failure('CONFLICT'); }
        return expected.revision;
      } finally { release(); }
    });
  }
  /**
   * Storage-internal G03/G09 reseal: copies the live session's authenticated snapshot through a bundled
   * transform into a new fresh-key profile. Not part of the public VaultService or Worker protocol.
   * The source row is rechecked inside the destination add transaction, so a concurrent commit aborts
   * the copy instead of letting it silently omit work.
   */
  resealSnapshot(sessionId: string, expectedKeyId: string, expectedRevision: number, transform: ResealTransform,
    destinationPassphrase: string, signal?: AbortSignal): Promise<Result<ResealReceipt>> {
    return this.#result(async () => {
      const state = this.#session(sessionId), generation = state.generation;
      requireSignal(signal);
      requireId(expectedKeyId);
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision > MAX_REVISION || typeof transform !== 'function') throw new ValidationError();
      const password = encodePassphrase(destinationPassphrase); password.fill(0);
      const control = this.#control(signal);
      const previous = state.tail; let release!: () => void; state.tail = new Promise(resolve => { release = resolve; });
      state.operations.add(control.controller);
      const guard = (): void => { this.#guard(state, generation, control.controller.signal); };
      let candidate: PrivateSnapshotV1 | undefined;
      try {
        await previous; guard();
        const snapshot = state.snapshot!, source = state.envelope!;
        if (source.keyId !== expectedKeyId || snapshot.revision !== expectedRevision) throw new Failure('CONFLICT');
        const latest = await this.#store.get(snapshot.profileId); guard();
        if (!latest || !sameEnvelope(parseVaultEnvelope(latest), source)) throw new Failure('CONFLICT');
        let output: readonly PrivateRecordV1[];
        try { output = transform(snapshot.records.map(record => ({ ...record }))); }
        catch (error) {
          // Only fixed schema outcomes cross this boundary; transform-supplied messages never do.
          let code: unknown;
          try {
            const property = Object.getOwnPropertyDescriptor(error, 'code');
            if (property && 'value' in property) code = property.value;
          } catch { /* Hostile transforms receive the same fixed input failure. */ }
          throw new Failure(code === 'UNSUPPORTED_VERSION' || code === 'LIMIT_EXCEEDED' ? code : 'INVALID_INPUT');
        }
        if (!Array.isArray(output) || output.length !== snapshot.records.length) throw new ValidationError();
        const before = new Map(snapshot.records.map(record => [record.id, record.kind]));
        for (const record of output) if (before.get(record?.id) !== record?.kind) throw new ValidationError();
        const profileId = this.#randomId(), keyId = this.#randomId();
        if (profileId === snapshot.profileId || keyId === source.keyId) throw new Failure('ALREADY_EXISTS');
        // parsePrivateSnapshot re-applies every G02 record, payload and aggregate bound and rejects duplicates.
        candidate = parsePrivateSnapshot({ format: snapshot.format, version: snapshot.version, profileId, keyId, revision: 0,
          records: [...output].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) });
        const sealed = await createEnvelope(candidate, destinationPassphrase, this.#provider);
        try {
          guard();
          const verified = await openEnvelope(sealed.envelope, destinationPassphrase, this.#provider);
          try { guard(); if (JSON.stringify(verified.snapshot) !== JSON.stringify(candidate)) throw new Failure('AUTHENTICATION_FAILED'); }
          finally { disposeMaterial(verified.material); }
        } finally { disposeMaterial(sealed.material); }
        guard();
        const receipt: ResealReceipt = Object.freeze({ sourceProfileId: snapshot.profileId, newProfileId: profileId, newKeyId: keyId,
          revision: 0, records: candidate.records.length });
        candidate = undefined;
        await this.#store.addWithSource(source, sealed.envelope, { signal: control.controller.signal, assertCurrent: guard });
        // A completed add is durable even if the source session is locked or cancelled afterwards.
        return receipt;
      } catch (error) {
        if (isError(error, VaultStorageError) && errorCode(error) === 'CANCELLED') { guard(); throw new Failure('CANCELLED'); }
        throw error;
      } finally { candidate = undefined; release(); state.operations.delete(control.controller); control.remove(); }
    });
  }
  lock(sessionId: string): void {
    const state = this.#sessions.get(sessionId); if (!state) return;
    state.revoked = true; state.generation++; this.#sessions.delete(sessionId);
    for (const operation of state.operations) operation.abort();
    disposeMaterial(state.material); state.snapshot = undefined; state.envelope = undefined; this.#resetIdle();
    for (const revoke of [...state.revocations]) {
      try { revoke(); } catch { /* A dependent observer cannot prevent storage revocation. */ }
    }
    state.revocations.clear();
  }
  lockAll(): void {
    this.#epoch++;
    for (const pending of this.#pending) pending.abort();
    for (const token of [...this.#sessions.keys()]) this.lock(token);
    this.#resetIdle();
  }
  exportEncrypted(profileId: string): Promise<Result<VaultEnvelopeV1>> {
    return this.#result(async () => {
      requireId(profileId); const envelope = await this.#store.get(profileId);
      if (!envelope) throw new Failure('NOT_FOUND');
      const copy = parseVaultEnvelope(envelope); Object.freeze(copy.wrappedKey); Object.freeze(copy.snapshot); return Object.freeze(copy);
    });
  }
}
