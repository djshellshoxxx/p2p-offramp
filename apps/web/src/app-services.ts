/** Offline document composition boundary. UI receives state and commands, never a vault handle or record. */
import { runtimeFailure, type RuntimeErrorCode, type RuntimeResult, type RuntimeExport, type RuntimeInventory, type RuntimeRestore,
  type BackupInspection, type BackupVerificationReceipt, type RuntimeBackupVerification, type RuntimeRetentionPreview,
  type RuntimeTradeTemplates, type RuntimeTradeTemplatePreview, type RuntimeTradeTemplateReceipt, type RuntimeTradeTemplateCancelled, type RuntimeTradeTemplateConsent, type TradeDraftChangeV1,
  type RuntimeSavedReviewRef, type RuntimeSavedReviews, type SavedReviewSource, type RuntimeRecoveryReferences, type RuntimeSavedReviewFavorites, type RuntimeSavedReviewFavorite } from '../../../packages/schemas/index.ts';
import { AppRuntime, type AppRuntimeOptions, type RuntimeBackupSelection } from './runtime/app-runtime.ts';
import { createWindowStoragePersistence, type StorageManagerPort, type StoragePersistenceSnapshot, type StoragePersistenceState } from './runtime/storage-persistence.ts';
import type { DiagnosticInput, Diagnostics } from '../../../packages/diagnostics/index.ts';

export type AppResult<T> = RuntimeResult<T>;
export type AppBackupSelection = RuntimeBackupSelection;
export interface PublicStatus { readonly state: 'locked' | 'unlocked'; }
export type { StorageManagerPort, StoragePersistenceSnapshot, StoragePersistenceState };
/** The new opaque profile ID is public metadata the user needs to unlock later; nothing private is returned. */
export interface CreatedProfile { readonly state: 'unlocked'; readonly profileId: string; }
export interface AppServices {
  readonly current: PublicStatus;
  readonly profileId: string | null;
  getSnapshot(): PublicStatus;
  /**
   * Opaque counter that changes whenever the open-profile selection changes (lock, unlock, switch), including a switch
   * whose intermediate locked state no observer saw. It reveals nothing else; profile-scoped UI state resets on change.
   */
  selectionScope(): number;
  subscribe(listener: () => void): () => void;
  /** Last known browser storage-persistence status from the window runtime. */
  storagePersistence?(): StoragePersistenceSnapshot;
  /** Subscribes to storage-persistence status updates independently of vault lock/unlock notifications. */
  subscribeStoragePersistence?(listener: () => void): () => void;
  unlock(profileId: string, passphrase: string, signal?: AbortSignal): Promise<AppResult<PublicStatus>>;
  create(passphrase: string, signal?: AbortSignal): Promise<AppResult<CreatedProfile>>;
  listProfiles(signal?: AbortSignal): Promise<AppResult<RuntimeInventory>>;
  restore(bytes: Uint8Array, sourcePassphrase: string, destinationPassphrase: string, signal?: AbortSignal): Promise<AppResult<RuntimeRestore>>;
  status(): Promise<AppResult<PublicStatus>>;
  lock(): Promise<AppResult<PublicStatus>>;
  exportEncrypted(profileId: string, signal?: AbortSignal): Promise<AppResult<RuntimeExport>>;
  /** Read-only authentication of the complete selected-profile file; no supplied receipt establishes authority. */
  verifyBackup(bytes: Uint8Array, passphrase: string, signal?: AbortSignal): Promise<AppResult<BackupVerificationReceipt>>;
  /** W17-3 counts of one supplied backup file, locked or unlocked. It restores, stores, opens and verifies nothing here. */
  inspectBackup(bytes: Uint8Array, passphrase: string, signal?: AbortSignal): Promise<AppResult<BackupInspection>>;
  /** Fresh Worker/storage recheck of the current selected-profile verification, without caller-supplied facts. */
  checkBackupVerification(signal?: AbortSignal): Promise<AppResult<RuntimeBackupVerification>>;
  /** DATA01 explicit offline counts; no record IDs, native review or deletion authority. */
  planRetention(nowMs: number, signal?: AbortSignal): Promise<AppResult<RuntimeRetentionPreview>>;
  /** Opaque selection lease for trusted composition, including one acknowledged
   * own lock. It never accepts a receipt or supplies update/navigation authority. */
  captureBackupSelection(): AppBackupSelection | null;
  /** Saved terms reviews of the open profile only (raw terms bytes; the caller re-reviews them). */
  saveTermsReview(source: SavedReviewSource, bytes: Uint8Array, signal?: AbortSignal): Promise<AppResult<RuntimeSavedReviewRef>>;
  listTermsReviews(signal?: AbortSignal): Promise<AppResult<RuntimeSavedReviews>>;
  deleteTermsReview(recordId: string, signal?: AbortSignal): Promise<AppResult<RuntimeSavedReviewRef>>;
  /** Bounded IDs and revision only; opening a favorite still requires current-registry review. */
  listFavoriteReviews(signal?: AbortSignal): Promise<AppResult<RuntimeSavedReviewFavorites>>;
  setReviewFavorite(recordId: string, favorite: boolean, expectedRevision: number, signal?: AbortSignal): Promise<AppResult<RuntimeSavedReviewFavorite>>;
  loadTradeTemplates(signal?: AbortSignal): Promise<AppResult<RuntimeTradeTemplates>>;
  previewTradeTemplateChange(expectedRevision: number, change: TradeDraftChangeV1, signal?: AbortSignal): Promise<AppResult<RuntimeTradeTemplatePreview>>;
  commitTradeTemplateChange(previewId: string, expectedRevision: number, consent: RuntimeTradeTemplateConsent, signal?: AbortSignal): Promise<AppResult<RuntimeTradeTemplateReceipt>>;
  cancelTradeTemplateChange(signal?: AbortSignal): Promise<AppResult<RuntimeTradeTemplateCancelled>>;
  /** Read-only unverified scalar journal references; no calldata, native truth or resend capability. */
  listRecoveryReferences(offset?: number, expectedRevision?: number | null, signal?: AbortSignal): Promise<AppResult<RuntimeRecoveryReferences>>;
  dispose(): Promise<void>;
}
export type { RuntimeErrorCode, RuntimeInventory, RuntimeRestore, RuntimeSavedReviewRef, RuntimeSavedReviews, SavedReviewSource, RuntimeSavedReviewFavorites, RuntimeSavedReviewFavorite, RuntimeRetentionPreview };
export { MAX_BACKUP_BYTES, MAX_VAULT_PROFILES } from '../../../packages/schemas/index.ts';
const LOCKED: PublicStatus = Object.freeze({ state: 'locked' });
const UNLOCKED: PublicStatus = Object.freeze({ state: 'unlocked' });

/**
 * Runtime failure codes that the closed diagnostics error list (a specified schema) does not name. They are skipped,
 * never recorded. The mapped type keeps the two lists in step: a new runtime code that diagnostics does not know fails
 * the typecheck here until it is named below or added to the diagnostics list, which is an owner decision.
 */
type UnrecordedCode = Exclude<RuntimeErrorCode, DiagnosticInput['errorCode']>;
const UNRECORDED: Readonly<Record<UnrecordedCode, true>> = Object.freeze({ REKEY_REQUIRED: true });

export type AppServicesOptions = AppRuntimeOptions & {
  readonly diagnostics?: Pick<Diagnostics, 'record'> | null;
  /** Window StorageManager asked for persistence after create/unlock. Defaults to `navigator.storage`; null disables. */
  readonly storage?: StorageManagerPort | null;
};

/** Options are trusted composition/test dependencies; no imported configuration can enable a wallet or network. */
export async function startAppServices(options: AppServicesOptions = {}): Promise<AppResult<AppServices>> {
  const { diagnostics, storage: storageOption, ...runtimeOptions } = options;
  /** Diagnostics receive fixed labels and the typed failure code only, never the result, its input or error text.
   * The library drops anything outside its closed lists. Operations without a listed name are not reported.
   * A runtime code that the diagnostics list does not name is skipped here and never recorded (see UNRECORDED). */
  const report = <R extends RuntimeResult<unknown>>(module: DiagnosticInput['module'], operation: DiagnosticInput['operation'], result: R): R => {
    try {
      if (!result.ok) {
        const code: RuntimeErrorCode = result.error.code;
        if (!Object.hasOwn(UNRECORDED, code)) diagnostics?.record({ module, operation, errorCode: code as Exclude<RuntimeErrorCode, UnrecordedCode>, routeState: 'unknown', chainNamespace: 'none' });
      }
    } catch { /* A diagnostics failure never changes the caller's result. */ }
    return result;
  };
  const opened = await AppRuntime.start({ version: 1, ReleaseEnabled: 0, connectOrigins: [] }, {
    ...runtimeOptions,
    createWorker: options.createWorker ?? (() => new Worker(new URL('./workers/vault.worker.ts', import.meta.url), { type: 'module' })),
  });
  if (!opened.ok) return report('runtime', 'init', opened);
  const runtime = opened.value;
  const persistence = createWindowStoragePersistence(storageOption);
  const snapshot = (): PublicStatus => runtime.current.state === 'unlocked' ? UNLOCKED : LOCKED;
  let scopeHandle: object | null = null, scope = 0;
  const selectionScope = (): number => {
    const current = runtime.current;
    const handle = current.state === 'unlocked' ? current.handle : null;
    if (handle !== scopeHandle) { scopeHandle = handle; scope++; }
    return scope;
  };
  const stateCommand = async (module: DiagnosticInput['module'], operation: DiagnosticInput['operation'],
    run: () => Promise<RuntimeResult<unknown>>): Promise<AppResult<PublicStatus>> => {
    try { const result = await run(); return result.ok ? Object.freeze({ ok: true, value: snapshot() }) : report(module, operation, result); }
    catch { return report(module, operation, runtimeFailure('PROTOCOL_ERROR')); }
  };
  const services: AppServices = Object.freeze({
    get profileId() { const status = runtime.current; return status.state === 'unlocked' ? status.handle.profileId : null; },
    get current() { return snapshot(); }, getSnapshot: snapshot, selectionScope,
    subscribe: (listener: () => void) => runtime.subscribe(listener),
    storagePersistence: () => persistence.snapshot(),
    subscribeStoragePersistence: (listener: () => void) => persistence.subscribe(listener),
    unlock: async (profileId: string, passphrase: string, signal?: AbortSignal) => {
      const result = await stateCommand('vault', 'unlock', () => runtime.unlock(profileId, passphrase, signal));
      if (result.ok) persistence.request();
      return result;
    },
    create: async (passphrase: string, signal?: AbortSignal): Promise<AppResult<CreatedProfile>> => {
      try {
        const result = await runtime.create(passphrase, signal);
        if (result.ok) {
          persistence.request();
          return Object.freeze({ ok: true, value: Object.freeze({ state: 'unlocked' as const, profileId: result.value.profileId }) });
        }
        return report('vault', 'create', result);
      } catch { return report('vault', 'create', runtimeFailure('PROTOCOL_ERROR')); }
    },
    listProfiles: async (signal?: AbortSignal): Promise<AppResult<RuntimeInventory>> => {
      try { return report('vault', 'listProfiles', await runtime.listProfiles(signal)); } catch { return report('vault', 'listProfiles', runtimeFailure('PROTOCOL_ERROR')); }
    },
    restore: async (bytes: Uint8Array, sourcePassphrase: string, destinationPassphrase: string, signal?: AbortSignal): Promise<AppResult<RuntimeRestore>> => {
      try { return report('backup', 'restore', await runtime.restore(bytes, sourcePassphrase, destinationPassphrase, signal)); } catch { return report('backup', 'restore', runtimeFailure('PROTOCOL_ERROR')); }
    },
    status: async () => {
      const result = await stateCommand('runtime', 'status', () => runtime.status());
      if (result.ok) persistence.check();
      return result;
    },
    lock: () => stateCommand('vault', 'lock', () => runtime.lock()),
    exportEncrypted: async (profileId: string, signal?: AbortSignal): Promise<AppResult<RuntimeExport>> => {
      try { return report('backup', 'exportEncrypted', await runtime.exportEncrypted(profileId, signal)); } catch { return report('backup', 'exportEncrypted', runtimeFailure('PROTOCOL_ERROR')); }
    },
    verifyBackup: async (bytes: Uint8Array, passphrase: string, signal?: AbortSignal): Promise<AppResult<BackupVerificationReceipt>> => {
      try { return await runtime.verifyBackup(bytes, passphrase, signal); } catch { return runtimeFailure('PROTOCOL_ERROR'); }
    },
    inspectBackup: async (bytes: Uint8Array, passphrase: string, signal?: AbortSignal): Promise<AppResult<BackupInspection>> => {
      try { return await runtime.inspectBackup(bytes, passphrase, signal); } catch { return runtimeFailure('PROTOCOL_ERROR'); }
    },
    checkBackupVerification: async (signal?: AbortSignal): Promise<AppResult<RuntimeBackupVerification>> => {
      try { return await runtime.checkBackupVerification(signal); } catch { return runtimeFailure('PROTOCOL_ERROR'); }
    },
    planRetention: async (nowMs: number, signal?: AbortSignal): Promise<AppResult<RuntimeRetentionPreview>> => {
      try { return await runtime.planRetention(nowMs, signal); } catch { return runtimeFailure('PROTOCOL_ERROR'); }
    },
    captureBackupSelection: () => runtime.captureBackupSelection(),
    saveTermsReview: async (source: SavedReviewSource, bytes: Uint8Array, signal?: AbortSignal): Promise<AppResult<RuntimeSavedReviewRef>> => {
      try { return report('trade-review', 'saveTermsReview', await runtime.saveTermsReview(source, bytes, signal)); } catch { return report('trade-review', 'saveTermsReview', runtimeFailure('PROTOCOL_ERROR')); }
    },
    listTermsReviews: async (signal?: AbortSignal): Promise<AppResult<RuntimeSavedReviews>> => {
      try { return report('trade-review', 'listTermsReviews', await runtime.listTermsReviews(signal)); } catch { return report('trade-review', 'listTermsReviews', runtimeFailure('PROTOCOL_ERROR')); }
    },
    deleteTermsReview: async (recordId: string, signal?: AbortSignal): Promise<AppResult<RuntimeSavedReviewRef>> => {
      try { return report('trade-review', 'deleteTermsReview', await runtime.deleteTermsReview(recordId, signal)); } catch { return report('trade-review', 'deleteTermsReview', runtimeFailure('PROTOCOL_ERROR')); }
    },
    listFavoriteReviews: async (signal?: AbortSignal): Promise<AppResult<RuntimeSavedReviewFavorites>> => {
      try { return await runtime.listFavoriteReviews(signal); } catch { return runtimeFailure('PROTOCOL_ERROR'); }
    },
    setReviewFavorite: async (recordId: string, favorite: boolean, expectedRevision: number, signal?: AbortSignal): Promise<AppResult<RuntimeSavedReviewFavorite>> => {
      try { return await runtime.setReviewFavorite(recordId, favorite, expectedRevision, signal); } catch { return runtimeFailure('PROTOCOL_ERROR'); }
    },
    loadTradeTemplates: async (signal?: AbortSignal): Promise<AppResult<RuntimeTradeTemplates>> => {
      try { return await runtime.loadTradeTemplates(signal); } catch { return runtimeFailure('PROTOCOL_ERROR'); }
    },
    previewTradeTemplateChange: async (expectedRevision: number, change: TradeDraftChangeV1, signal?: AbortSignal): Promise<AppResult<RuntimeTradeTemplatePreview>> => {
      try { return await runtime.previewTradeTemplateChange(expectedRevision, change, signal); } catch { return runtimeFailure('PROTOCOL_ERROR'); }
    },
    commitTradeTemplateChange: async (previewId: string, expectedRevision: number, consent: RuntimeTradeTemplateConsent, signal?: AbortSignal): Promise<AppResult<RuntimeTradeTemplateReceipt>> => {
      try { return await runtime.commitTradeTemplateChange(previewId, expectedRevision, consent, signal); } catch { return runtimeFailure('PROTOCOL_ERROR'); }
    },
    cancelTradeTemplateChange: async (signal?: AbortSignal): Promise<AppResult<RuntimeTradeTemplateCancelled>> => {
      try { return await runtime.cancelTradeTemplateChange(signal); } catch { return runtimeFailure('PROTOCOL_ERROR'); }
    },
    listRecoveryReferences: async (offset = 0, expectedRevision: number | null = null, signal?: AbortSignal): Promise<AppResult<RuntimeRecoveryReferences>> => {
      try { return report('vault', 'listRecoveryReferences', await runtime.listRecoveryReferences(offset, expectedRevision, signal)); } catch { return report('vault', 'listRecoveryReferences', runtimeFailure('PROTOCOL_ERROR')); }
    },
    dispose: () => { persistence.dispose(); return runtime.dispose(); },
  });
  return Object.freeze({ ok: true, value: services });
}
