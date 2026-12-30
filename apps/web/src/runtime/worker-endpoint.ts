/**
 * Worker-private composition root. The narrow protocol cannot read, mutate or return private records, except the
 * purpose-bound saved terms reviews and their bounded favorites/templates (G07), unverified scalar recovery references (G12), retention counts (DATA01) and counts of one supplied backup file (W17-3),
 * in the selected profile only (a backup file is never selected or stored by its inspection).
 */
import { EncryptedVaultService, EncryptedBackupService, BackupError, RetentionService } from '../../../../packages/storage/index.ts';
import { createTradeDraftStore, type TradeDraftStore } from '../../../../packages/personalization/templates.ts';
import { createSavedReviewFavorites } from '../../../../packages/personalization/favorites.ts';
import {
  decodeBase64url, parseStrictJsonBytes, MAX_SAVED_REVIEW_BYTES, encodeBase64url, encodeSavedReviewPayload, parseSavedReviewPayload, parseRuntimeCommand, MAX_SAVED_REVIEWS, SAVED_REVIEW_SCHEMA_VERSION, parseRuntimeMessage, runtimeFailure, RuntimeBoundaryError, projectRecoveryReferences,
  RUNTIME_IDLE_TIMEOUT_MS, RUNTIME_REQUEST_TIMEOUT_MS,
  parseBackupVerificationReceipt, type BackupVerificationReceipt, parseRuntimeRetentionPreview, type RuntimeRetentionPreview,
  type RuntimeCommand, type RuntimeErrorCode, type RuntimeHandle, type RuntimeMessage, type RuntimeResult,
  type RuntimeStatus, type RuntimeSavedReview, type VaultSession, type VaultSessionLease, type Result, type PrivateRecordV1, type SavedReviewPayload,
} from '../../../../packages/schemas/index.ts';

export interface WorkerPrivateServices {
  readonly vault: Pick<EncryptedVaultService, 'unlock' | 'create' | 'listProfiles' | 'lock' | 'lockAll' | 'captureSession' | 'dispose' | 'list' | 'commit' | 'assertFresh' | 'verifyBackup'>;
  readonly backup: Pick<EncryptedBackupService, 'exportWithStatus' | 'restore' | 'inspect' | 'dispose'>;
}
export interface WorkerEndpointOptions {
  readonly createServices?: () => WorkerPrivateServices;
  readonly now?: () => number;
  readonly random?: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer>;
}
interface ActiveJob { readonly requestId: number; readonly generation: number; readonly controller: AbortController; readonly deadline: number; timedOut: boolean; }
interface Selection { readonly handle: RuntimeHandle; readonly lease: VaultSessionLease; }
const locked = (): RuntimeStatus => Object.freeze({ state: 'locked', handle: null });
/** Compatibility read only: the earlier local preview used this wrapper, without a source label.
 * Keep the encrypted record intact and return its original bytes through the canonical review API.
 */
function legacySavedReview(record: PrivateRecordV1): SavedReviewPayload | null {
  if (record.schemaVersion !== 1) return null;
  let raw: unknown;
  try { raw = parseStrictJsonBytes(decodeBase64url(record.payload, 0, 100000), 100000); } catch { return null; }
  if (typeof raw !== 'object' || raw === null || !('format' in raw) || raw.format !== 'p2p-offramp/saved-review/v1') return null;
  try {
    if (Object.keys(raw).sort().join() !== 'bytes,format' || !('bytes' in raw)) return null;
    return Object.freeze({ source: 'file', terms: decodeBase64url(raw.bytes, 1, MAX_SAVED_REVIEW_BYTES) });
  } catch { return null; }
}
interface SavedEntry { readonly record: PrivateRecordV1; readonly saved: SavedReviewPayload; }
function savedEntries(records: readonly PrivateRecordV1[]): { readonly entries: SavedEntry[]; readonly skipped: number } {
  const entries: SavedEntry[] = []; let skipped = 0;
  for (const record of records) {
    if (record.kind !== 'trade') continue;
    const saved = parseSavedReviewPayload(record.payload, record.schemaVersion) ?? legacySavedReview(record);
    if (saved) entries.push({ record, saved }); else skipped++;
  }
  return { entries, skipped };
}
function sameBytes(a: Uint8Array, b: Uint8Array): boolean { return a.byteLength === b.byteLength && a.every((byte, index) => byte === b[index]); }
function errorCode(input: unknown): RuntimeErrorCode {
  if (input instanceof RuntimeBoundaryError) return input.code;
  if (input instanceof BackupError) {
    const value = input.code;
    if (value === 'CHECKSUM_MISMATCH') return 'INVALID_INPUT';
    if (value === 'INVALID_INPUT' || value === 'UNSUPPORTED_ENVIRONMENT' || value === 'UNSUPPORTED_VERSION' || value === 'NOT_FOUND' ||
        value === 'AUTHENTICATION_FAILED' || value === 'LOCKED' || value === 'CONFLICT' || value === 'LIMIT_EXCEEDED' || value === 'REKEY_REQUIRED' || value === 'QUOTA_EXCEEDED' || value === 'CANCELLED' || value === 'BUSY') return value;
  }
  return 'STORAGE_UNAVAILABLE';
}
function vaultValue<T>(result: Result<T>): T {
  if (result.ok) return result.value;
  const value = result.error.code;
  throw new RuntimeBoundaryError(value === 'UNSUPPORTED_ENVIRONMENT' || value === 'UNSUPPORTED_VERSION' || value === 'INVALID_INPUT' ||
    value === 'NOT_FOUND' || value === 'AUTHENTICATION_FAILED' || value === 'LOCKED' || value === 'CONFLICT' || value === 'LIMIT_EXCEEDED' || value === 'REKEY_REQUIRED' || value === 'QUOTA_EXCEEDED' || value === 'CANCELLED' || value === 'BUSY' ? value : 'STORAGE_UNAVAILABLE');
}

class VaultWorkerEndpoint {
  readonly #send: (message: RuntimeMessage) => void;
  readonly #options: WorkerEndpointOptions;
  #services: WorkerPrivateServices | undefined;
  #closed = false;
  #generation = 0;
  #lastRequest = 0;
  #selection: Selection | undefined;
  #backupVerification: { readonly handle: RuntimeHandle; readonly generation: number; readonly receipt: BackupVerificationReceipt } | undefined;
  #drafts: TradeDraftStore | undefined;
  #active: ActiveJob | undefined;
  #deadline: number | undefined;
  #lastTime = -Infinity;
  #timer: ReturnType<typeof setTimeout> | undefined;
  constructor(send: (message: RuntimeMessage) => void, options: WorkerEndpointOptions) { this.#send = send; this.#options = options; }
  #emit(message: RuntimeMessage): void { this.#send(parseRuntimeMessage(message)); }
  #time(): number {
    try {
      const time = (this.#options.now ?? (() => performance.now()))();
      if (!Number.isFinite(time) || time < this.#lastTime) throw new RuntimeBoundaryError('UNSUPPORTED_ENVIRONMENT');
      this.#lastTime = time; return time;
    } catch { throw new RuntimeBoundaryError('UNSUPPORTED_ENVIRONMENT'); }
  }
  #clear(): void {
    this.#backupVerification = undefined;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined; this.#deadline = undefined;
    this.#drafts?.dispose(); this.#drafts = undefined;
    const previous = this.#selection; this.#selection = undefined;
    previous?.lease.dispose(); this.#active?.controller.abort(); this.#services?.vault.lockAll();
  }
  #revoked(): void {
    if (!this.#selection || this.#closed) return;
    this.#clear(); this.#emit({ version: 1, kind: 'locked', generation: this.#generation });
  }
  #checkDeadline(): void { if (this.#deadline !== undefined && this.#time() >= this.#deadline) this.#revoked(); }
  #armDeadline(): void {
    this.#deadline = this.#time() + RUNTIME_IDLE_TIMEOUT_MS;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      try { this.#checkDeadline(); } catch { this.#protocol('UNSUPPORTED_ENVIRONMENT'); }
    }, RUNTIME_IDLE_TIMEOUT_MS);
  }
  #status(): RuntimeStatus {
    this.#checkDeadline();
    if (this.#selection?.lease.current() === null) this.#revoked();
    return this.#selection ? Object.freeze({ state: 'unlocked', handle: this.#selection.handle }) : locked();
  }
  #guard(job: ActiveJob): void {
    this.#checkDeadline();
    if (this.#closed || job.generation !== this.#generation) throw new RuntimeBoundaryError('LOCKED');
    this.#checkRequestDeadline(job);
    if (job.controller.signal.aborted) throw new RuntimeBoundaryError('CANCELLED');
  }
  #checkRequestDeadline(job: ActiveJob): void {
    if (job.timedOut || this.#time() >= job.deadline) {
      this.#expire(job);
      throw new RuntimeBoundaryError('TIMEOUT');
    }
  }
  #expire(job: ActiveJob): void {
    if (this.#closed || this.#active !== job || job.generation !== this.#generation) return;
    this.#backupVerification = undefined;
    job.timedOut = true; job.controller.abort(); this.#services?.vault.lockAll();
  }
  /** The vault session of the selected profile, which must be the profile the command names. */
  #selected(profileId: string): Readonly<VaultSession> {
    const selection = this.#status().state === 'unlocked' ? this.#selection : undefined;
    const session = selection?.lease.current();
    if (!selection || !session || selection.handle.profileId !== profileId || session.profileId !== profileId) throw new RuntimeBoundaryError('LOCKED');
    return session;
  }
  /** The same native store owns preview and commit, bound to this exact selection/epoch. */
  #templates(profileId: string): TradeDraftStore {
    const session = this.#selected(profileId), selection = this.#selection;
    this.#drafts ??= vaultValue(createTradeDraftStore({ vault: this.#services!.vault, session,
      now: () => this.#time(),
      randomBytes: length => (this.#options.random ?? (value => crypto.getRandomValues(value)))(new Uint8Array(length)),
      isCurrent: () => {
        if (this.#active) this.#guard(this.#active);
        return this.#selection === selection && this.#selected(profileId).sessionId === session.sessionId;
      } }));
    return this.#drafts;
  }
  #protocol(code: RuntimeErrorCode = 'PROTOCOL_ERROR'): void {
    if (this.#closed) return;
    const generation = this.#generation; this.dispose(); this.#emit({ version: 1, kind: 'closed', generation, code });
  }
  dispose(): void {
    if (this.#closed) return;
    this.#closed = true; this.#clear(); this.#services?.vault.dispose(); this.#services?.backup.dispose(); this.#services = undefined;
  }
  async dispatch(input: unknown): Promise<void> {
    if (this.#closed) return;
    let command: RuntimeCommand;
    try { command = parseRuntimeCommand(input); } catch { this.#protocol(); return; }
    try { await this.#dispatch(command); }
    finally { if (command.operation === 'verifyBackup' || command.operation === 'inspectBackup') command.bytes.fill(0); }
  }
  async #dispatch(command: RuntimeCommand): Promise<void> {
    if (command.requestId <= this.#lastRequest) { this.#protocol(); return; }
    this.#lastRequest = command.requestId;
    const control = command.operation === 'lock' || command.operation === 'dispose';
    if (command.generation < this.#generation) { this.#reply(command, runtimeFailure('CONFLICT')); return; }
    if (command.generation !== this.#generation + (control ? 1 : 0)) { this.#protocol(); return; }
    try {
      this.#checkDeadline();
      if (command.operation === 'init') {
        if (this.#services || command.generation !== 0) { this.#protocol(); return; }
        if (!this.#options.createServices && (globalThis.isSecureContext !== true || !globalThis.indexedDB ||
            !globalThis.crypto?.subtle || typeof globalThis.crypto.getRandomValues !== 'function')) throw new RuntimeBoundaryError('UNSUPPORTED_ENVIRONMENT');
        this.#services = (this.#options.createServices ?? (() => ({ vault: new EncryptedVaultService(undefined, crypto, { lifecycle: false }), backup: new EncryptedBackupService() })))();
        this.#reply(command, { ok: true, value: locked() }); return;
      }
      if (!this.#services) { this.#protocol(); return; }
      if (control) {
        this.#generation = command.generation; this.#clear();
        if (command.operation === 'dispose') this.dispose();
        this.#reply(command, { ok: true, value: locked() }); return;
      }
      // A failed or uncertain mutation attempt also requires a fresh complete-file verification.
      if ((command.operation === 'saveTermsReview' || command.operation === 'deleteTermsReview' || command.operation === 'setReviewFavorite' ||
          command.operation === 'commitTradeTemplateChange' || command.operation === 'verifyBackup') &&
          this.#selection?.handle.profileId === command.profileId) this.#backupVerification = undefined;
      if (command.operation === 'status' || command.operation === 'activity') {
        const value = this.#status();
        // The document's private trusted-event handler is the only caller of activity.
        // Queued activity after expiry sees locked status and cannot revive a key.
        if (command.operation === 'activity' && value.state === 'unlocked') this.#armDeadline();
        this.#reply(command, { ok: true, value }); return;
      }
      if (this.#active) { this.#reply(command, runtimeFailure('BUSY')); return; }
      if (command.operation === 'unlock' || command.operation === 'create') this.#clear();
      const job: ActiveJob = { requestId: command.requestId, generation: this.#generation, controller: new AbortController(), deadline: this.#time() + RUNTIME_REQUEST_TIMEOUT_MS, timedOut: false }; this.#active = job;
      const timer = setTimeout(() => this.#expire(job), RUNTIME_REQUEST_TIMEOUT_MS);
      try {
        if (command.operation === 'unlock' || command.operation === 'create') {
          const opened = command.operation === 'unlock'
            ? await this.#services.vault.unlock(command.profileId, command.passphrase, job.controller.signal)
            // A create that commits after cancellation stays encrypted and locked; inventory reveals it later.
            : await this.#services.vault.create(command.passphrase, job.controller.signal, () => this.#guard(job));
          if (opened.ok && (this.#closed || job.generation !== this.#generation || job.controller.signal.aborted)) this.#services?.vault.lock(opened.value.sessionId);
          this.#guard(job);
          const session = vaultValue(opened);
          let lease: VaultSessionLease | undefined;
          try {
            const captured = this.#services.vault.captureSession(session, () => this.#revoked());
            if (!captured.ok) throw new RuntimeBoundaryError('LOCKED');
            lease = captured.value;
            if (lease.current() === null) throw new RuntimeBoundaryError('LOCKED');
            const bytes = new Uint8Array(32);
            let id: string;
            try { (this.#options.random ?? (value => crypto.getRandomValues(value)))(bytes); id = encodeBase64url(bytes); }
            finally { bytes.fill(0); }
            this.#guard(job);
            this.#selection = { handle: Object.freeze({ id, generation: this.#generation, purpose: 'vault', profileId: session.profileId }), lease };
            lease = undefined; this.#armDeadline();
          } catch (error) { lease?.dispose(); this.#services.vault.lock(session.sessionId); throw error; }
          this.#guard(job); this.#reply(command, { ok: true, value: this.#status() });
        } else if (command.operation === 'verifyBackup') {
          const session = this.#selected(command.profileId), handle = this.#selection!.handle;
          const receipt = parseBackupVerificationReceipt(vaultValue(await this.#services.vault.verifyBackup(session.sessionId,
            command.bytes, command.passphrase, job.controller.signal, () => {
              this.#guard(job);
              if (this.#selection?.handle !== handle) throw new RuntimeBoundaryError('LOCKED');
            })));
          this.#guard(job);
          const current = this.#selected(command.profileId);
          if (this.#selection?.handle !== handle || current.revision !== receipt.revision || receipt.profileId !== current.profileId) throw new RuntimeBoundaryError('CONFLICT');
          this.#backupVerification = { handle, generation: this.#generation, receipt };
          this.#reply(command, { ok: true, value: receipt });
        } else if (command.operation === 'checkBackupVerification') {
          const session = this.#selected(command.profileId), handle = this.#selection!.handle;
          vaultValue(await this.#services.vault.assertFresh(session.sessionId, job.controller.signal)); this.#guard(job);
          const current = this.#selected(command.profileId), fact = this.#backupVerification;
          if (fact && (fact.handle !== handle || fact.generation !== this.#generation || fact.receipt.revision !== current.revision || fact.receipt.profileId !== current.profileId)) this.#backupVerification = undefined;
          this.#reply(command, { ok: true, value: Object.freeze({ verification: this.#backupVerification?.receipt ?? null }) });
        } else if (command.operation === 'planRetention') {
          const vault = this.#services.vault, session = this.#selected(command.profileId), selection = this.#selection;
          // A real selected-session service owns the opaque plan. No native authority is installed.
          const retention = new RetentionService(vault, session);
          let value: RuntimeRetentionPreview;
          try {
            const planned = await retention.planRetention(command.nowMs, job.controller.signal);
            this.#guard(job);
            if (!planned.ok) {
              const code = planned.error.code;
              throw new RuntimeBoundaryError(code === 'INVALID_INPUT' || code === 'LOCKED' || code === 'CANCELLED' ||
                code === 'CONFLICT' || code === 'LIMIT_EXCEEDED' || code === 'NOT_FOUND' ? code : 'STORAGE_UNAVAILABLE');
            }
            value = parseRuntimeRetentionPreview(planned.value);
          } finally { retention.dispose(); }
          // Classification uses the captured snapshot. Recheck persisted state after cleanup so a
          // concurrent tab cannot publish stale counts; cleanup leaves no plan capability in the UI.
          const fresh = vaultValue(await vault.assertFresh(session.sessionId, job.controller.signal)); this.#guard(job);
          const current = this.#selected(command.profileId);
          if (this.#selection !== selection || current.sessionId !== session.sessionId || current.revision !== value.revision ||
              fresh !== value.revision || fresh !== session.revision) throw new RuntimeBoundaryError('CONFLICT');
          this.#reply(command, { ok: true, value });
        } else if (command.operation === 'listProfiles') {
          const value = vaultValue(await this.#services.vault.listProfiles(job.controller.signal)); this.#guard(job);
          this.#reply(command, { ok: true, value: Object.freeze({ profileIds: Object.freeze([...value.profileIds]), truncated: value.truncated }) });
        } else if (command.operation === 'restore') {
          const receipt = await this.#services.backup.restore(command.bytes, command.sourcePassphrase, command.destinationPassphrase, job.controller.signal, () => this.#guard(job));
          // A committed restore is durable even if this job is now stale; only the reply is suppressed.
          this.#guard(job);
          this.#reply(command, { ok: true, value: Object.freeze({ newProfileId: receipt.newProfileId, records: receipt.records }) });
        } else if (command.operation === 'inspectBackup') {
          // Independent of the selection: an open session, its verification fact and its idle deadline stay untouched.
          const value = await this.#services.backup.inspect(command.bytes, command.passphrase, job.controller.signal, () => this.#guard(job));
          this.#guard(job);
          this.#reply(command, { ok: true, value });
        } else if (command.operation === 'exportEncrypted') {
          const value = await this.#services.backup.exportWithStatus(command.profileId, job.controller.signal); this.#guard(job);
          this.#reply(command, { ok: true, value });
        } else if (command.operation === 'loadTradeTemplates' || command.operation === 'previewTradeTemplateChange' || command.operation === 'commitTradeTemplateChange' || command.operation === 'cancelTradeTemplateChange') {
          const templates = this.#templates(command.profileId);
          if (command.operation === 'cancelTradeTemplateChange') {
            templates.cancel(); this.#guard(job); this.#selected(command.profileId);
            this.#reply(command, { ok: true, value: Object.freeze({ cancelled: true }) });
          } else {
            const value = command.operation === 'loadTradeTemplates' ? vaultValue(await templates.load(job.controller.signal)) :
              command.operation === 'previewTradeTemplateChange' ? vaultValue(await templates.plan(command.expectedRevision, command.change, job.controller.signal)) :
              vaultValue(await templates.commit(command.previewId, command.expectedRevision, command.consent, job.controller.signal));
            // A native durable receipt is not rollback. Suppress retired acknowledgements and require an explicit reload.
            this.#guard(job); this.#selected(command.profileId);
            if ('sessionCurrent' in value && !value.sessionCurrent) throw new RuntimeBoundaryError('LOCKED');
            this.#reply(command, { ok: true, value });
          }
        } else if (command.operation === 'listFavoriteReviews' || command.operation === 'setReviewFavorite') {
          const session = this.#selected(command.profileId), selection = this.#selection;
          const favorites = vaultValue(createSavedReviewFavorites({ vault: this.#services.vault, session, isCurrent: () => {
            this.#guard(job);
            return this.#selection === selection && this.#selected(command.profileId).sessionId === session.sessionId;
          } }));
          try {
            if (command.operation === 'listFavoriteReviews') {
              const value = vaultValue(await favorites.list(job.controller.signal));
              this.#guard(job); this.#selected(command.profileId);
              this.#reply(command, { ok: true, value });
            } else {
              const receipt = vaultValue(await favorites.set(command.recordId, command.favorite, command.expectedRevision, job.controller.signal));
              // Native durable receipts survive retirement. The document acknowledgement remains selection-bound;
              // a committed write after cancellation is reconciled by an explicit reload, never an automatic retry.
              this.#guard(job); this.#selected(command.profileId);
              if (!receipt.sessionCurrent) throw new RuntimeBoundaryError('LOCKED');
              this.#reply(command, { ok: true, value: Object.freeze({ recordId: receipt.recordId, favorite: receipt.favorite, revision: receipt.revision }) });
            }
          } finally { favorites.dispose(); }
        } else if (command.operation === 'listRecoveryReferences') {
          const vault = this.#services.vault, session = this.#selected(command.profileId);
          vaultValue(await vault.assertFresh(session.sessionId, job.controller.signal)); this.#guard(job);
          if (command.expectedRevision !== null && command.expectedRevision !== session.revision) throw new RuntimeBoundaryError('CONFLICT');
          const records = vaultValue(await vault.list(session.sessionId, 'journal')); this.#guard(job);
          let value;
          try { value = projectRecoveryReferences(records, command.offset, session.revision, session.profileId); } catch { throw new RuntimeBoundaryError('INVALID_INPUT'); }
          vaultValue(await vault.assertFresh(session.sessionId, job.controller.signal)); this.#guard(job);
          const current = this.#selected(command.profileId);
          if (current.sessionId !== session.sessionId || current.revision !== session.revision) throw new RuntimeBoundaryError('CONFLICT');
          this.#reply(command, { ok: true, value });
        } else if (command.operation === 'saveTermsReview' || command.operation === 'listTermsReviews' || command.operation === 'deleteTermsReview') {
          const vault = this.#services.vault;
          const session = this.#selected(command.profileId);
          vaultValue(await vault.assertFresh(session.sessionId, job.controller.signal)); this.#guard(job);
          const records = vaultValue(await vault.list(session.sessionId)); this.#guard(job);
          const { entries, skipped } = savedEntries(records);
          if (command.operation === 'listTermsReviews') {
            vaultValue(await vault.assertFresh(session.sessionId, job.controller.signal)); this.#guard(job); this.#selected(command.profileId);
            const items: RuntimeSavedReview[] = entries.slice(0, MAX_SAVED_REVIEWS).map(entry => Object.freeze({ recordId: entry.record.id, source: entry.saved.source, bytes: entry.saved.terms }));
            this.#reply(command, { ok: true, value: Object.freeze({ items: Object.freeze(items), skipped: skipped + Math.max(0, entries.length - MAX_SAVED_REVIEWS) }) });
          } else {
            let mutation: { op: 'put'; record: PrivateRecordV1 } | { op: 'delete'; id: string };
            let recordId: string;
            if (command.operation === 'saveTermsReview') {
              // Idempotent: the same bytes from the same source are one saved review, so a retry after an
              // uncertain reply cannot create duplicates.
              const existing = entries.find(entry => entry.saved.source === command.source && sameBytes(entry.saved.terms, command.bytes));
              if (existing) {
                vaultValue(await vault.assertFresh(session.sessionId, job.controller.signal)); this.#guard(job); this.#selected(command.profileId);
                this.#reply(command, { ok: true, value: Object.freeze({ recordId: existing.record.id }) }); return;
              }
              if (entries.length >= MAX_SAVED_REVIEWS) throw new RuntimeBoundaryError('LIMIT_EXCEEDED');
              const random = new Uint8Array(16);
              (this.#options.random ?? (value => crypto.getRandomValues(value)))(random);
              recordId = Array.from(random, byte => byte.toString(16).padStart(2, '0')).join('');
              // A put replaces any record with the same id, so an id already used by any kind is refused.
              if (records.some(record => record.id === recordId)) throw new RuntimeBoundaryError('CONFLICT');
              mutation = { op: 'put', record: { id: recordId, kind: 'trade', schemaVersion: SAVED_REVIEW_SCHEMA_VERSION, payload: encodeSavedReviewPayload(command.source, command.bytes) } };
            } else {
              const target = entries.find(entry => entry.record.id === command.recordId);
              if (!target) throw new RuntimeBoundaryError('NOT_FOUND');
              recordId = target.record.id; mutation = { op: 'delete', id: recordId };
            }
            this.#guard(job);
            const current = this.#selected(command.profileId);
            if (current.sessionId !== session.sessionId || current.revision !== session.revision) throw new RuntimeBoundaryError('CONFLICT');
            vaultValue(await vault.commit(current.sessionId, current.revision, [mutation], job.controller.signal, () => this.#guard(job)));
            // A commit that lands after lock/timeout stays durable; only the reply is suppressed (retry is idempotent).
            this.#guard(job);
            this.#reply(command, { ok: true, value: Object.freeze({ recordId }) });
          }
        } else throw new RuntimeBoundaryError('PROTOCOL_ERROR');
      } catch (error) {
        if (!this.#closed && job.generation === this.#generation) this.#checkRequestDeadline(job);
        throw error;
      } finally { clearTimeout(timer); if (this.#active === job) this.#active = undefined; }
    } catch (error) {
      if (error instanceof RuntimeBoundaryError && error.code === 'UNSUPPORTED_ENVIRONMENT') { this.#protocol(error.code); return; }
      if (!this.#closed && command.generation === this.#generation) this.#reply(command, runtimeFailure(errorCode(error)));
    }
  }
  #reply(command: RuntimeCommand, result: unknown): void {
    if (this.#active?.requestId === command.requestId && (result as RuntimeResult<unknown>).ok) this.#guard(this.#active);
    this.#emit({ version: 1, requestId: command.requestId, generation: command.generation, operation: command.operation, kind: 'response', result } as RuntimeMessage);
  }
}

export function createVaultWorkerEndpoint(send: (message: RuntimeMessage) => void, options: WorkerEndpointOptions = {}): Pick<VaultWorkerEndpoint, 'dispatch' | 'dispose'> {
  return new VaultWorkerEndpoint(send, options);
}
