/**
 * In-memory trade-terms review session for the document. Owns every asynchronous import it starts: a newer import or
 * cancel() supersedes older work, and results from superseded or disposed work are discarded. Cancelling only stops
 * this local check; nothing here contacts a wallet, relay or chain, so there is no external action to retract.
 *
 * Session reviews are kept in memory (unsaved ones bounded, oldest evicted) and are lost on reload. A review can also be
 * saved in the open encrypted profile through a SavedReviewStore (the Worker's saved-terms-review commands). Only the
 * original terms bytes are stored; loading re-runs the review against the current registry, so a saved file never
 * bypasses today's checks. Locking calls forgetSaved(): reviews loaded from the profile leave memory and any saved-review
 * result still in flight is discarded.
 */
import { MAX_TERMS_REVIEW_BYTES, reviewTermsBytes, buildTradeDraftDocument, type RegistryLookup, type TermsReviewResult } from '../../../../packages/domain/index.ts';
import { localPolicyCode, runBoundedImport } from '../content-policy/local-policy.ts';
import {
  parseTradeDraftDefaults,
  runtimeFailure,
  type RuntimeResult,
  type RuntimeSavedReviewRef,
  type RuntimeSavedReviews,
} from '../../../../packages/schemas/index.ts';
import {
  MAX_SESSION_REVIEWS,
  IDLE_SAVED,
  IDLE_FAVORITES,
  bounded,
  isRecordId,
  localIdFrom,
  sameReview,
  type FileLike,
  type ImportOutcome,
  type ImportRejection,
  type ImportState,
  type RegistrySourceResult,
  type ReviewPersistencePort,
  type ReviewSource,
  type SavedErrorCode,
  type SavedReviewFavoriteStore,
  type SavedReviewStore,
  type StoredReview,
  type TermsSample,
  type TradeReviewController,
  type TradeReviewOptions,
  type TradeReviewSnapshot,
  type UnreviewableSaved,
} from './review-model.ts';

export { MAX_SESSION_REVIEWS, noApprovedRegistry } from './review-model.ts';
export type {
  TermsSample,
  RegistryLabel,
  RegistryTrustSummary,
  RegistrySourceResult,
  RegistrySource,
  RegistryState,
  ImportRejection,
  ImportState,
  ReviewSource,
  StoredReview,
  UnreviewableSaved,
  SavedErrorCode,
  ReviewPersistencePort,
  PersistenceState,
  SavedState,
  FavoriteState,
  TradeReviewSnapshot,
  SavedReviewStore,
  SavedReviewFavoriteStore,
  ImportOutcome,
  TradeReviewOptions,
  FileLike,
  DraftRegistryIdentity,
  TradeReviewController,
} from './review-model.ts';

export function createTradeReviewController(options: TradeReviewOptions): TradeReviewController {
  const now = options.nowSeconds ?? (() => BigInt(Math.floor(Date.now() / 1000)));
  const random = options.randomBytes ?? (length => globalThis.crypto.getRandomValues(new Uint8Array(length)));
  const review = options.review ?? reviewTermsBytes;
  const listeners = new Set<() => void>();
  let registry: RegistryLookup | null = null;
  let samples: readonly TermsSample[] = [];
  let snapshot: TradeReviewSnapshot = Object.freeze({ registry: Object.freeze({ kind: 'loading' }), job: Object.freeze({ kind: 'idle' }), reviews: Object.freeze([]),
    saved: IDLE_SAVED, unreviewable: Object.freeze([]), persistence: Object.freeze({unlocked:false,kind:'idle'}), favorites: IDLE_FAVORITES });
  let generation = 0;
  let savedGeneration = 0;
  // A failed load can retain older session projections. Only a fully checked and published load can authorize
  // opening a favorite; the public INVALID_SAVED_REVIEW status also describes incomplete infrastructure failures.
  let completedSavedLoad: number | null = null;
  let disposed = false;
  let loading: Promise<void> | undefined;
  let port: ReviewPersistencePort | null = null, unsubscribe: (() => void) | undefined;
  let identity: number | null = null, savedAbort: AbortController | undefined;
  let jobAbort: AbortController | undefined;
  let favoriteGeneration = 0, favoriteAbort: AbortController | undefined;
  const transient = new Set<Uint8Array>();

  const publish = (next: Partial<TradeReviewSnapshot>) => {
    if (disposed) return;
    const saved = next.saved ?? snapshot.saved;
    const kind = saved.kind === 'done' ? (saved.action === 'load' ? 'loaded' : 'saved') : saved.kind;
    snapshot = Object.freeze({ ...snapshot, ...next, persistence: Object.freeze({unlocked:port?.getSnapshot().state === 'unlocked',kind,...(saved.kind === 'failed' ? {code:saved.code}: {})}) });
    for (const listener of [...listeners]) listener();
  };
  const setJob = (job: ImportState) => publish({ job: Object.freeze(job) });
  const wipe = (items: readonly StoredReview[]) => { for (const item of items) item.bytes.fill(0); };
  const retireFavorites = () => { favoriteGeneration++; favoriteAbort?.abort(); favoriteAbort = undefined; };
  const favoriteCurrent = (mine: number, scope: number | null) => !disposed && mine === favoriteGeneration &&
    (!port || port.getSnapshot().state === 'unlocked' && port.selectionScope() === scope);
  const favoriteFailure = (code: SavedErrorCode) => publish({ favorites: Object.freeze({ kind: 'failed', code }) });
  const clearSession = () => { generation++; savedGeneration++; completedSavedLoad = null; jobAbort?.abort(); jobAbort = undefined; savedAbort?.abort(); savedAbort=undefined; retireFavorites(); wipe(snapshot.reviews); for(const bytes of transient) bytes.fill(0); transient.clear(); publish({reviews:Object.freeze([]),job:Object.freeze({kind:'idle'}),saved:IDLE_SAVED,unreviewable:Object.freeze([]),favorites:IDLE_FAVORITES}); };
  const unavailable = (action: 'save'|'load'|'delete', code: SavedErrorCode) => publish({saved:Object.freeze({kind:'failed',action,code})});

  async function run(source: ReviewSource, read: (signal: AbortSignal) => Promise<Uint8Array | ImportRejection>, admitted: () => boolean = () => true): Promise<ImportOutcome> {
    if (disposed) return { kind: 'stale' };
    const mine = ++generation;
    jobAbort?.abort();
    const abort = new AbortController();
    jobAbort = abort;
    const current = () => mine === generation && !disposed && admitted();
    if (!registry) { if (jobAbort === abort) jobAbort = undefined; const job = { kind: 'rejected', code: 'REGISTRY_NOT_READY' } as const; setJob(job); return job; }
    const lookup = registry;
    if (!current()) { if (jobAbort === abort) jobAbort = undefined; return { kind: 'stale' }; }
    setJob({ kind: 'busy', step: 'reading' });
    let bytes: Uint8Array | ImportRejection;
    try { bytes = await read(abort.signal); } catch { bytes = 'FILE_UNREADABLE'; }
    finally { if (jobAbort === abort) jobAbort = undefined; }
    if (!current()) { if(bytes instanceof Uint8Array){ bytes.fill(0); transient.delete(bytes); } return { kind: 'stale' }; }
    if (typeof bytes === 'string') { const job = { kind: 'rejected', code: bytes } as const; setJob(job); return job; }
    // A FileLike can advertise a smaller size than its returned buffer; samples have no size
    // metadata. Bound the actual byte count before making additional plaintext copies.
    if (bytes.byteLength > MAX_TERMS_REVIEW_BYTES) {
      bytes.fill(0); transient.delete(bytes);
      const job = { kind: 'rejected', code: 'TOO_LARGE' } as const;
      setJob(job);
      return job;
    }
    const readBytes = bytes; bytes = bytes.slice();
    if (source === 'local-draft' || source === 'file') { readBytes.fill(0); transient.delete(readBytes); } // Owned builder/bounded-import buffer; clear immediately.
    const original=bytes.slice(); transient.add(bytes); transient.add(original);
    setJob({ kind: 'busy', step: 'checking' });
    let result: TermsReviewResult;
    try { result = await review(lookup, bytes); } catch { result = { ok: false, code: 'UNAVAILABLE' }; }
    bytes.fill(0); transient.delete(bytes); transient.delete(original);
    if (!current()) { original.fill(0); return { kind: 'stale' }; }
    if (!result.ok) { original.fill(0); const job = { kind: 'rejected', code: result.code } as const; setJob(job); return job; }
    const accepted = result.value;
    const existing = snapshot.reviews.find(item => item.source === source && sameReview(item.review, accepted));
    const stored: StoredReview = existing ?? Object.freeze({ localId: localIdFrom(random(16)), review: accepted, source, bytes: original, savedId: null, loaded: false });
    if(existing)original.fill(0);
    const reviews = existing ? snapshot.reviews : bounded([...snapshot.reviews, stored]);
    wipe(snapshot.reviews.filter(item=>!reviews.includes(item)));
    const job = Object.freeze({ kind: 'accepted', localId: stored.localId } as const);
    publish({ reviews: Object.freeze(reviews), job });
    if (current()) return job;
    // A template controller can lose its selection synchronously in an observer of this publication.
    // It has not received this fresh route ID yet, so retire the newly produced private projection here.
    if (source === 'local-draft' && !existing) {
      original.fill(0);
      const retained = snapshot.reviews.filter(item => item !== stored);
      if (retained.length !== snapshot.reviews.length) publish({ reviews: Object.freeze(retained),
        job: snapshot.job.kind === 'accepted' && snapshot.job.localId === stored.localId ? Object.freeze({ kind: 'idle' }) : snapshot.job });
    }
    return { kind: 'stale' };
  }

  return Object.freeze({
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    loadRegistry() {
      loading ??= (async () => {
        let result: RegistrySourceResult;
        try { result = await options.source(); } catch { result = { kind: 'failed' }; }
        if (disposed) return;
        if (result.kind === 'ready') {
          registry = result.registry; samples = result.samples;
          publish({ registry: Object.freeze({ kind: 'ready', label: result.label, samples: Object.freeze(samples.map(({ id, label }) => Object.freeze({ id, label }))),
            trust: result.trust ? Object.freeze({ keyId: result.trust.keyId, sequence: result.trust.sequence, expiresAt: result.trust.expiresAt }) : null }) });
        } else publish({ registry: Object.freeze({ kind: result.kind }) });
      })();
      return loading;
    },
    importFile(file: FileLike) {
      return run('file', async signal => {
        try {
          return await runBoundedImport('terms-review', file, signal, async bytes => {
            const copy = bytes.slice();
            transient.add(copy);
            return copy;
          });
        } catch (error) {
          const code = localPolicyCode(error);
          if (code === 'LOCAL_LIMIT_REACHED') return 'LOCAL_LIMIT_REACHED';
          if (code === 'LIMIT_EXCEEDED') return 'TOO_LARGE';
          return 'FILE_UNREADABLE';
        }
      });
    },
    importSample(id: string) {
      const sample = samples.find(item => item.id === id);
      return run('synthetic-sample', async () => sample ? sample.load(now()) : 'FILE_UNREADABLE');
    },
    resolveDraftDefaults(input: unknown) {
      if (disposed || !registry) return null;
      try {
        const defaults = parseTradeDraftDefaults(input), network = registry.network(defaults.networkId);
        const deployment = registry.deployment(defaults.networkId, defaults.deploymentId);
        const asset = network?.assets.find(item => item.id === defaults.assetId);
        if (!network || network.id !== defaults.networkId || network.chain !== 'evm' || !deployment || deployment.id !== defaults.deploymentId || !asset ||
            (asset.kind !== 'native' && asset.kind !== 'erc20') || asset.transferPolicy !== 'exact-transfer' || !deployment.supportedAssetIds.includes(asset.id)) return null;
        return Object.freeze({ defaults, chainId: network.chainIdentity, deploymentAddress: deployment.address,
          assetAddress: asset.address, assetDecimals: asset.decimals });
      } catch { return null; }
    },
    reviewDraft(input: unknown, isCurrent: () => boolean, signal?: AbortSignal) {
      const admitted = () => { try { return !signal?.aborted && isCurrent() === true; } catch { return false; } };
      return run('local-draft', async () => {
        if (!registry || !admitted()) return 'REGISTRY_NOT_READY';
        const built = await buildTradeDraftDocument(registry, input, { nowSeconds: now, isCurrent: admitted, ...(signal ? { signal } : {}), randomBytes: random });
        return built.ok ? built.bytes : built.code;
      }, admitted);
    },
    cancel() {
      if(snapshot.saved.kind === 'busy'){ const action=snapshot.saved.action; savedGeneration++; savedAbort?.abort(); savedAbort=undefined; unavailable(action,'UNKNOWN_OUTCOME'); }
      if (snapshot.favorites.kind === 'busy') { retireFavorites(); favoriteFailure('UNKNOWN_OUTCOME'); }
      if (snapshot.job.kind !== 'busy') return;
      generation++;
      jobAbort?.abort(); jobAbort = undefined;
      setJob({ kind: 'cancelled' });
    },
    remove(localId: string) {
      const reviews = snapshot.reviews.filter(item => item.localId !== localId);
      if (reviews.length === snapshot.reviews.length) return;
      // A finished job that points at the removed review would otherwise link to a missing page.
      const job = snapshot.job.kind === 'accepted' && snapshot.job.localId === localId ? Object.freeze({ kind: 'idle' } as const) : snapshot.job;
      wipe(snapshot.reviews.filter(item=>!reviews.includes(item)));
      publish({ reviews: Object.freeze(reviews), job });
    },
    find: (localId: string) => snapshot.reviews.find(item => item.localId === localId) ?? null,
    async saveToProfile(localId: string, store: SavedReviewStore) {
      if(!registry){unavailable('save','REGISTRY_NOT_READY');return;}
      if(port && port.getSnapshot().state!=='unlocked'){unavailable('save','LOCKED');return;}
      const item = snapshot.reviews.find(entry => entry.localId === localId);
      if(disposed || snapshot.saved.kind==='busy' || snapshot.favorites.kind === 'busy')return;
      if(!item){unavailable('save','REVIEW_MISSING');return;}
      // Local draft previews are ephemeral; the saved-review payload contract remains file/sample only.
      if (item.source === 'local-draft') { unavailable('save', 'INVALID_INPUT'); return; }
      if(item.savedId!==null){publish({saved:Object.freeze({kind:'done',action:'save',skipped:0})});return;}
      const mine = ++savedGeneration;
      retireFavorites();
      publish({ saved: Object.freeze({ kind: 'busy', action: 'save' }), favorites: IDLE_FAVORITES });
      let result: RuntimeResult<RuntimeSavedReviewRef>;
      const abort=new AbortController(); savedAbort=abort; const copy=item.bytes.slice(); transient.add(copy);
      try { result = await store.saveTermsReview(item.source, copy, abort.signal); } catch { result = runtimeFailure('PROTOCOL_ERROR'); }
      finally { copy.fill(0); transient.delete(copy); if(savedAbort===abort)savedAbort=undefined; }
      if (mine !== savedGeneration || disposed) return;
      if (!result.ok) { publish({ saved: Object.freeze({ kind: 'failed', action: 'save', code: result.error.code }) }); return; }
      const recordId = result.value.recordId;
      if (!isRecordId(recordId)) { unavailable('save', 'PROTOCOL_ERROR'); return; }
      const reviews = Object.freeze(snapshot.reviews.map(entry => entry.localId === localId ? Object.freeze({ ...entry, savedId: recordId }) : entry));
      publish({ reviews, saved: Object.freeze({ kind: 'done', action: 'save', skipped: 0 }) });
    },
    async loadSaved(store: SavedReviewStore | undefined = port ?? undefined) {
      if(!store || port && port.getSnapshot().state!=='unlocked'){unavailable('load','LOCKED');return;}
      if (disposed || snapshot.saved.kind === 'busy' || snapshot.favorites.kind === 'busy') return;
      const mine = ++savedGeneration;
      completedSavedLoad = null;
      if (!registry) { publish({ saved: Object.freeze({ kind: 'failed', action: 'load', code: 'REGISTRY_NOT_READY' }) }); return; }
      const lookup = registry;
      publish({ saved: Object.freeze({ kind: 'busy', action: 'load' }) });
      const abort = new AbortController(); savedAbort = abort;
      const owned = new Set<Uint8Array>();
      const own = (bytes: Uint8Array): void => { owned.add(bytes); transient.add(bytes); };
      try {
      let listed: RuntimeResult<RuntimeSavedReviews>;
      try { listed = await store.listTermsReviews(abort.signal); }
      catch { listed = runtimeFailure('PROTOCOL_ERROR'); }
      if (listed.ok) {
        // Runtime replies transfer fresh buffers to this controller. Own them before validation or awaits so
        // lock/dispose clears even an invalid list or an uncooperative review. A retained review is never borrowed.
        for (const item of listed.value.items) if (item.bytes instanceof Uint8Array && !snapshot.reviews.some(entry => entry.bytes === item.bytes)) own(item.bytes);
      }
      if (mine !== savedGeneration || disposed) return;
      if (!listed.ok) { publish({ saved: Object.freeze({ kind: 'failed', action: 'load', code: listed.error.code }) }); return; }
      // Re-review first; merge afterwards into the snapshot as it is then, so imports or removals made while the
      // checks were running are kept, not overwritten by a copy taken before the awaits.
      const checked: { readonly recordId: string; readonly source: ReviewSource; readonly bytes: Uint8Array; readonly result: TermsReviewResult }[] = [];
      if(listed.value.items.length>MAX_SESSION_REVIEWS || new Set(listed.value.items.map(item=>item.recordId)).size!==listed.value.items.length)throw Error();
      for (const item of listed.value.items) {
        if (!isRecordId(item.recordId) || !(item.bytes instanceof Uint8Array) || item.bytes.length > MAX_TERMS_REVIEW_BYTES || !['file', 'synthetic-sample'].includes(item.source)) throw Error();
        const original=item.bytes.slice(), copy=item.bytes.slice(); own(original); own(copy);
        let result: TermsReviewResult;
        try { result = await review(lookup, copy); } catch { result = { ok: false, code: 'UNAVAILABLE' }; }
        if (mine !== savedGeneration || disposed) return;
        checked.push({ recordId: item.recordId, source: item.source, bytes: original, result });
      }
      let reviews = [...snapshot.reviews];
      const unreviewable: UnreviewableSaved[] = [];
      for (const item of checked) {
        if (!item.result.ok) {
          // Saved bytes that fail today's review are never shown from the profile. A review imported in this session
          // stays (it is the user's own session check), but it no longer counts as saved and is not listed twice.
          reviews = reviews.filter(entry => !(entry.loaded && entry.savedId === item.recordId))
            .map(entry => entry.savedId === item.recordId ? Object.freeze({ ...entry, savedId: null }) : entry);
          unreviewable.push(Object.freeze({ recordId: item.recordId, code: item.result.code }));
          continue;
        }
        // Each record has its own review verdict; one invalid record cannot hide unrelated valid reviews.
        const accepted = item.result.value;
        const index = reviews.findIndex(entry => entry.savedId === item.recordId || (entry.savedId === null && entry.source === item.source && sameReview(entry.review, accepted)));
        // The fresh result replaces any earlier one, so the display always reflects today's registry and checks.
        if (index >= 0) reviews[index] = Object.freeze({ ...reviews[index]!, review: accepted, source:item.source, bytes:item.bytes, savedId: item.recordId });
        else reviews.push(Object.freeze({ localId: localIdFrom(random(16)), review: accepted, source: item.source, bytes: item.bytes, savedId: item.recordId, loaded: true }));
      }
      // Reviews that claim a record the profile no longer holds are not saved any more.
      const present = new Set(listed.value.items.map(item => item.recordId));
      reviews = reviews.filter(entry => !(entry.loaded && entry.savedId !== null && !present.has(entry.savedId)))
        .map(entry => entry.savedId !== null && !present.has(entry.savedId) ? Object.freeze({ ...entry, savedId: null }) : entry);
      const kept = bounded(reviews);
      const currentJob = snapshot.job;
      const job = currentJob.kind === 'accepted' && !kept.some(entry => entry.localId === currentJob.localId) ? Object.freeze({ kind: 'idle' } as const) : currentJob;
      wipe(snapshot.reviews.filter(item=>!kept.some(entry=>entry.bytes===item.bytes)));
      publish({ reviews: kept, job, unreviewable: Object.freeze(unreviewable), saved: unreviewable.length ? Object.freeze({kind:'failed',action:'load',code:'INVALID_SAVED_REVIEW'}) : Object.freeze({ kind: 'done', action: 'load', skipped: listed.value.skipped }) });
      if (mine === savedGeneration && !disposed) completedSavedLoad = mine;
      } catch {if(mine===savedGeneration&&!disposed)unavailable('load','INVALID_SAVED_REVIEW');}
      finally {
        for (const bytes of owned) {
          if (!snapshot.reviews.some(entry => entry.bytes === bytes)) bytes.fill(0);
          transient.delete(bytes);
        }
        if (savedAbort === abort) savedAbort = undefined;
      }
    },
    async deleteSaved(recordId: string, store: SavedReviewStore) {
      if (disposed || snapshot.saved.kind === 'busy' || snapshot.favorites.kind === 'busy') return;
      const mine = ++savedGeneration;
      retireFavorites();
      publish({ saved: Object.freeze({ kind: 'busy', action: 'delete' }), favorites: IDLE_FAVORITES });
      let result: RuntimeResult<RuntimeSavedReviewRef>;
      try { result = await store.deleteTermsReview(recordId); } catch { result = runtimeFailure('PROTOCOL_ERROR'); }
      if (mine !== savedGeneration || disposed) return;
      // NOT_FOUND means it is already gone from the profile: reflect that instead of keeping a stale saved mark.
      if (!result.ok && result.error.code !== 'NOT_FOUND') { publish({ saved: Object.freeze({ kind: 'failed', action: 'delete', code: result.error.code }) }); return; }
      const gone = snapshot.reviews.filter(entry => entry.savedId === recordId && entry.loaded).map(entry => entry.localId);
      const reviews = bounded(snapshot.reviews.filter(entry => !gone.includes(entry.localId))
        .map(entry => entry.savedId === recordId ? Object.freeze({ ...entry, savedId: null }) : entry));
      const job = snapshot.job.kind === 'accepted' && gone.includes(snapshot.job.localId) ? Object.freeze({ kind: 'idle' } as const) : snapshot.job;
      wipe(snapshot.reviews.filter(item => !reviews.some(entry => entry.bytes === item.bytes)));
      publish({ reviews, job, unreviewable: Object.freeze(snapshot.unreviewable.filter(entry => entry.recordId !== recordId)),
        saved: Object.freeze({ kind: 'done', action: 'delete', skipped: 0 }) });
    },
    async loadFavorites(store: SavedReviewFavoriteStore | undefined = port ?? undefined) {
      if (disposed || snapshot.saved.kind === 'busy' || snapshot.favorites.kind === 'busy') return;
      if (!store || port && port.getSnapshot().state !== 'unlocked') { favoriteFailure('LOCKED'); return; }
      const mine = ++favoriteGeneration, scope = port?.selectionScope() ?? null;
      const abort = new AbortController(); favoriteAbort = abort;
      publish({ favorites: Object.freeze({ kind: 'busy', action: 'load' }) });
      try {
        const result = await store.listFavoriteReviews(abort.signal);
        if (!favoriteCurrent(mine, scope)) return;
        if (!result.ok) { favoriteFailure(result.error.code); return; }
        const { revision, recordIds } = result.value;
        if (!Number.isSafeInteger(revision) || revision < 0 || !Array.isArray(recordIds) || recordIds.length > MAX_SESSION_REVIEWS ||
            recordIds.some(id => !isRecordId(id)) || new Set(recordIds).size !== recordIds.length) {
          favoriteFailure('PROTOCOL_ERROR'); return;
        }
        publish({ favorites: Object.freeze({ kind: 'ready', revision, recordIds: Object.freeze([...recordIds]) }) });
      } catch { if (favoriteCurrent(mine, scope)) favoriteFailure('PROTOCOL_ERROR'); }
      finally { if (favoriteAbort === abort) favoriteAbort = undefined; }
    },
    async setReviewFavorite(recordId: string, favorite: boolean, store: SavedReviewFavoriteStore) {
      if (disposed || snapshot.saved.kind === 'busy' || snapshot.favorites.kind === 'busy') return;
      if (port && port.getSnapshot().state !== 'unlocked') { favoriteFailure('LOCKED'); return; }
      const observed = snapshot.favorites;
      if (observed.kind !== 'ready') { favoriteFailure('CONFLICT'); return; }
      if (typeof favorite !== 'boolean' || !isRecordId(recordId) ||
          (favorite ? !snapshot.reviews.some(item => item.savedId === recordId) : !observed.recordIds.includes(recordId))) {
        favoriteFailure('REVIEW_MISSING'); return;
      }
      if (observed.recordIds.includes(recordId) === favorite) return;
      if (favorite && observed.recordIds.length >= MAX_SESSION_REVIEWS) { favoriteFailure('LIMIT_EXCEEDED'); return; }
      const mine = ++favoriteGeneration, scope = port?.selectionScope() ?? null;
      const abort = new AbortController(); favoriteAbort = abort;
      publish({ favorites: Object.freeze({ kind: 'busy', action: 'set' }) });
      try {
        const result = await store.setReviewFavorite(recordId, favorite, observed.revision, abort.signal);
        if (!favoriteCurrent(mine, scope)) return;
        if (!result.ok) { favoriteFailure(result.error.code); return; }
        if (result.value.recordId !== recordId || result.value.favorite !== favorite || result.value.revision !== observed.revision + 1) {
          favoriteFailure('PROTOCOL_ERROR'); return;
        }
        const recordIds = favorite ? [...observed.recordIds, recordId] : observed.recordIds.filter(id => id !== recordId);
        publish({ favorites: Object.freeze({ kind: 'ready', revision: result.value.revision, recordIds: Object.freeze(recordIds) }) });
      } catch { if (favoriteCurrent(mine, scope)) favoriteFailure('PROTOCOL_ERROR'); }
      finally { if (favoriteAbort === abort) favoriteAbort = undefined; }
    },
    async openFavorite(recordId: string, store: SavedReviewFavoriteStore) {
      if (disposed || snapshot.saved.kind === 'busy' || snapshot.favorites.kind !== 'ready' || !snapshot.favorites.recordIds.includes(recordId)) return null;
      const mine = favoriteGeneration, scope = port?.selectionScope() ?? null, before = savedGeneration;
      await this.loadSaved(store);
      if (!favoriteCurrent(mine, scope) || savedGeneration !== before + 1 || completedSavedLoad !== before + 1) return null;
      const item = snapshot.reviews.find(entry => entry.savedId === recordId);
      if (!item) { unavailable('load', snapshot.unreviewable.some(entry => entry.recordId === recordId) ? 'INVALID_SAVED_REVIEW' : 'REVIEW_MISSING'); return null; }
      return item.localId;
    },
    forgetSaved() {
      if(port){clearSession();return;}
      savedGeneration++; completedSavedLoad = null; savedAbort?.abort(); savedAbort=undefined; retireFavorites(); for(const bytes of transient)bytes.fill(0);transient.clear();
      const gone = snapshot.reviews.filter(entry => entry.loaded).map(entry => entry.localId);
      const reviews = bounded(snapshot.reviews.filter(entry => !entry.loaded).map(entry => entry.savedId === null ? entry : Object.freeze({ ...entry, savedId: null })));
      const job = snapshot.job.kind === 'accepted' && gone.includes(snapshot.job.localId) ? Object.freeze({ kind: 'idle' } as const) : snapshot.job;
      wipe(snapshot.reviews.filter(item=>!reviews.some(entry=>entry.bytes===item.bytes)));
      publish({ reviews, job, unreviewable: Object.freeze([]), saved: IDLE_SAVED, favorites: IDLE_FAVORITES });
    },
    setPersistence(next: ReviewPersistencePort | null) {
      if(disposed || port===next)return; unsubscribe?.(); clearSession();port=next;identity=next?.selectionScope()??null;
      const sync=()=>{const changed=port?.selectionScope()??null;if(changed!==identity){identity=changed;clearSession();}else publish({});};
      if(port)unsubscribe=port.subscribe(sync);else unsubscribe=undefined;publish({});
    },
    save(localId:string){ if(!port){unavailable('save','LOCKED');return Promise.resolve();}return this.saveToProfile(localId,port); },
    nowSeconds: () => now().toString(),
    dispose() { listeners.clear(); clearSession(); unsubscribe?.(); port = null; disposed = true; generation++; },
  });
}
