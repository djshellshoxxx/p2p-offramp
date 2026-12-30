/**
 * Pure types, bounds, and state helpers for the document's in-memory trade-terms review session.
 * Contains no asynchronous state, wallet, relay, or storage authority.
 */
import type { RegistryLookup, ReviewedEvmTerms, TermsReviewRejection, TermsReviewResult } from '../../../../packages/domain/index.ts';
import type { AppServices } from '../app-services.ts';
import {
  encodeBase64url,
  type RuntimeErrorCode,
  type RuntimeResult,
  type RuntimeSavedReviewFavorite,
  type RuntimeSavedReviewFavorites,
  type RuntimeSavedReviewRef,
  type RuntimeSavedReviews,
  type TradeDraftDefaultsV1,
} from '../../../../packages/schemas/index.ts';

export const MAX_SESSION_REVIEWS = 8;

export interface TermsSample {
  readonly id: string;
  readonly label: string;
  /** Produces document bytes; receives the device clock in unix seconds so samples can be relative to now. */
  load(nowSeconds: bigint): Promise<Uint8Array>;
}
/** Which trusted composition supplied the registry: synthetic local demo data, or the owner-signed Sepolia registry. */
export type RegistryLabel = 'synthetic-demo' | 'sepolia-testnet' | 'sepolia-local-proof';
/** Public facts about a verified testnet registry, for display (manifest sequence, expiry in unix seconds). */
export interface RegistryTrustSummary { readonly keyId: string; readonly sequence: number; readonly expiresAt: number; }
export type RegistrySourceResult =
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'ready'; readonly label: RegistryLabel; readonly registry: RegistryLookup; readonly samples: readonly TermsSample[]; readonly trust?: RegistryTrustSummary };
/** Trusted composition input. Only the demo and testnet builds supply a ready source; the default build has no approved registry. */
export type RegistrySource = () => Promise<RegistrySourceResult>;
export const noApprovedRegistry: RegistrySource = async () => ({ kind: 'unavailable' });

export type RegistryState =
  | { readonly kind: 'loading' } | { readonly kind: 'unavailable' } | { readonly kind: 'failed' }
  | { readonly kind: 'ready'; readonly label: RegistryLabel; readonly samples: readonly Pick<TermsSample, 'id' | 'label'>[]; readonly trust: RegistryTrustSummary | null };
export type ImportRejection = TermsReviewRejection | 'FILE_UNREADABLE' | 'REGISTRY_NOT_READY' | 'LOCAL_LIMIT_REACHED';
export type ImportState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'busy'; readonly step: 'reading' | 'checking' }
  | { readonly kind: 'rejected'; readonly code: ImportRejection }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'accepted'; readonly localId: string };
export type ReviewSource = 'file' | 'synthetic-sample' | 'local-draft';
export interface StoredReview {
  readonly localId: string; readonly review: ReviewedEvmTerms; readonly source: ReviewSource;
  /** The exact reviewed bytes, kept so the review can be saved without re-reading the file. */
  readonly bytes: Uint8Array;
  /** Record id in the open profile, or null when only in this session. */
  readonly savedId: string | null;
  /** True when this review came from the profile (removed again on lock). */
  readonly loaded: boolean;
}
/** Saved bytes that no longer pass review against the current registry (for example an expired deadline). */
export interface UnreviewableSaved { readonly recordId: string; readonly code: ImportRejection; }
export type SavedErrorCode = RuntimeErrorCode | 'REGISTRY_NOT_READY' | 'INVALID_SAVED_REVIEW' | 'REVIEW_MISSING' | 'UNKNOWN_OUTCOME';
export type ReviewPersistencePort = Pick<AppServices, 'getSnapshot' | 'subscribe' | 'selectionScope' | 'saveTermsReview' | 'listTermsReviews' | 'deleteTermsReview' | 'listFavoriteReviews' | 'setReviewFavorite'>;
export interface PersistenceState { readonly unlocked: boolean; readonly kind: 'idle' | 'busy' | 'saved' | 'loaded' | 'failed'; readonly code?: string; }
export type SavedState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'busy'; readonly action: 'save' | 'load' | 'delete' }
  | { readonly kind: 'done'; readonly action: 'save' | 'load' | 'delete'; readonly skipped: number }
  | { readonly kind: 'failed'; readonly action: 'save' | 'load' | 'delete'; readonly code: SavedErrorCode };
export type FavoriteState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'busy'; readonly action: 'load' | 'set' }
  | ({ readonly kind: 'ready' } & RuntimeSavedReviewFavorites)
  | { readonly kind: 'failed'; readonly code: SavedErrorCode };
export interface TradeReviewSnapshot {
  readonly registry: RegistryState;
  readonly job: ImportState;
  readonly reviews: readonly StoredReview[];
  readonly saved: SavedState;
  readonly unreviewable: readonly UnreviewableSaved[];
  readonly persistence: PersistenceState;
  readonly favorites: FavoriteState;
}
/** The open profile's saved-review commands (AppServices). Results are bound to that profile by the runtime. */
export interface SavedReviewStore {
  saveTermsReview(source: Exclude<ReviewSource, 'local-draft'>, bytes: Uint8Array, signal?: AbortSignal): Promise<RuntimeResult<RuntimeSavedReviewRef>>;
  listTermsReviews(signal?: AbortSignal): Promise<RuntimeResult<RuntimeSavedReviews>>;
  deleteTermsReview(recordId: string, signal?: AbortSignal): Promise<RuntimeResult<RuntimeSavedReviewRef>>;
}
export interface SavedReviewFavoriteStore extends SavedReviewStore {
  listFavoriteReviews(signal?: AbortSignal): Promise<RuntimeResult<RuntimeSavedReviewFavorites>>;
  setReviewFavorite(recordId: string, favorite: boolean, expectedRevision: number, signal?: AbortSignal): Promise<RuntimeResult<RuntimeSavedReviewFavorite>>;
}
/** `stale` means a newer import, cancel() or dispose() superseded this call; its result was discarded. */
export type ImportOutcome = ImportState | { readonly kind: 'stale' };

export interface TradeReviewOptions {
  readonly source: RegistrySource;
  readonly nowSeconds?: () => bigint;
  readonly randomBytes?: (length: number) => Uint8Array;
  readonly review?: (registry: RegistryLookup, bytes: Uint8Array) => Promise<TermsReviewResult>;
}
export interface FileLike { readonly size: number; arrayBuffer(): Promise<ArrayBuffer>; }

export interface DraftRegistryIdentity {
  readonly defaults: TradeDraftDefaultsV1; readonly chainId: string; readonly deploymentAddress: string;
  readonly assetAddress: string | null; readonly assetDecimals: number;
}
export interface TradeReviewController {
  getSnapshot(): TradeReviewSnapshot;
  subscribe(listener: () => void): () => void;
  /** Idempotent; later calls return the first load. */
  loadRegistry(): Promise<void>;
  importFile(file: FileLike): Promise<ImportOutcome>;
  importSample(id: string): Promise<ImportOutcome>;
  /** Re-resolves all registry identities now. This grants no signing, agreement or transaction authority. */
  resolveDraftDefaults(input: unknown): DraftRegistryIdentity | null;
  /** Fresh random identity and private agreement, then the same explicit local terms review. */
  reviewDraft(input: unknown, isCurrent: () => boolean, signal?: AbortSignal): Promise<ImportOutcome>;
  cancel(): void;
  /** Removes from this session only; a saved copy stays in the profile. */
  remove(localId: string): void;
  find(localId: string): StoredReview | null;
  saveToProfile(localId: string, store: SavedReviewStore): Promise<void>;
  loadSaved(store?: SavedReviewStore): Promise<void>;
  setPersistence(port: ReviewPersistencePort | null): void;
  save(localId: string): Promise<void>;
  deleteSaved(recordId: string, store: SavedReviewStore): Promise<void>;
  loadFavorites(store?: SavedReviewFavoriteStore): Promise<void>;
  setReviewFavorite(recordId: string, favorite: boolean, store: SavedReviewFavoriteStore): Promise<void>;
  /** Reloads the profile's saved bytes through the current registry before returning a session route ID. */
  openFavorite(recordId: string, store: SavedReviewFavoriteStore): Promise<string | null>;
  /** Call when the profile locks or changes: drops loaded reviews and discards in-flight saved-review results. */
  forgetSaved(): void;
  nowSeconds(): string;
  dispose(): void;
}

const RECORD_ID = /^[0-9a-f]{32}$/;
export function isRecordId(value: unknown): value is string {
  return typeof value === 'string' && RECORD_ID.test(value);
}

/** 16 random bytes → 22 base64url characters, matching the `#/trade/<localId>` route. Never derived from terms. */
export function localIdFrom(bytes: Uint8Array): string {
  if (bytes.byteLength !== 16) throw new Error('LOCAL_ID');
  return encodeBase64url(bytes);
}

export function sameReview(a: ReviewedEvmTerms, b: ReviewedEvmTerms): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Saved reviews are never evicted from memory; unsaved ones keep the newest MAX_SESSION_REVIEWS. */
export function bounded(reviews: readonly StoredReview[]): readonly StoredReview[] {
  const unsaved = reviews.filter(item => item.savedId === null);
  const keep = new Set(unsaved.slice(-MAX_SESSION_REVIEWS));
  return Object.freeze(reviews.filter(item => item.savedId !== null || keep.has(item)));
}

export const IDLE_SAVED: SavedState = Object.freeze({ kind: 'idle' });
export const IDLE_FAVORITES: FavoriteState = Object.freeze({ kind: 'idle' });
