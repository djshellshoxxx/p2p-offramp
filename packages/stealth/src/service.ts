/** OFFLINE reference service. Fresh viewing-only capabilities, never wallet seeds or spending secrets. */
import { derivePublic, deriveSharedDigest, publicFromDigest, compressedPoint, parseRecipientUri, publicOf } from './math.ts';
import { sameContext, MAX_ENTROPY_ATTEMPTS, MAX_VIEW_HANDLES, SCALAR_ORDER, type LocalProfileId, type OfflineContext } from './profiles.ts';
import { codeOf, signalAborted, stop, type DiagnosticOnly, type StealthError, type StealthResult } from './shared.ts';
import { MAX_METADATA_BYTES, type Announcement, type DecodedAnnouncement } from './announcer.ts';
import { beginStore, type EncryptedComparisonStore, type StoreLease } from './store.ts';
import { compareOfflinePages, type ComparisonRequest, type ComparisonReport, type OfflinePageSource } from './pages.ts';

export interface ViewingHandle {
  readonly kind: 'offline-stealth-viewing-handle'; readonly purpose: 'view-only'; readonly profileId: LocalProfileId;
  readonly context: OfflineContext; readonly viewingPublicKeyHex: string; close(): void;
}
export interface MatchReport extends DiagnosticOnly { readonly profileId: LocalProfileId; readonly context: OfflineContext; readonly match: boolean; }
export interface OfflineStealthOptions { readonly profileId: LocalProfileId; readonly context: OfflineContext; readonly isCurrent: () => boolean; }
export interface OfflineStealth {
  readonly kind: 'offline-stealth-comparison'; readonly profileId: LocalProfileId; readonly context: OfflineContext;
  createViewingKey(): StealthResult<ViewingHandle>;
  recipientMetaAddress(handle: ViewingHandle, spendingPublicKeyHex: string): StealthResult<Readonly<{ uri: string } & DiagnosticOnly>>;
  generateAnnouncement(recipientUri: string, opaqueSuffixHex?: string): StealthResult<Announcement>;
  matchAnnouncement(handle: ViewingHandle, spendingPublicKeyHex: string, claim: Announcement): StealthResult<MatchReport>;
  comparePages(handle: ViewingHandle, spendingPublicKeyHex: string, request: ComparisonRequest, source: OfflinePageSource, store: EncryptedComparisonStore, signal?: AbortSignal): Promise<StealthResult<ComparisonReport>>;
  close(): void;
}
interface View { readonly secret: Uint8Array<ArrayBuffer>; readonly publicKey: string; closed: boolean; }
interface Job { readonly controller: AbortController; readonly buffers: Set<Uint8Array>; cancelled: boolean; timedOut: boolean; clockReversed: boolean;
  lastWall?: number; lastMono?: number; startWall?: number; startMono?: number; }

const NativeBigInt = BigInt;
const NativeAbortController = AbortController;
const NativeSet = Set;
const NativeWeakMap = WeakMap;
const NativeUint8Array = Uint8Array;
const NativeArrayBuffer = ArrayBuffer;
const NativeDataView = DataView;
const NativePromise = Promise;
const nativeSetTimeout = setTimeout;
const nativeClearTimeout = clearTimeout;
const numberIsFinite = Number.isFinite;
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;

const nativeAddListener = EventTarget.prototype.addEventListener;
const nativeRemoveListener = EventTarget.prototype.removeEventListener;
const abortControllerAbort = NativeAbortController.prototype.abort;
const abortControllerSignalGet = objectGetOwnPropertyDescriptor(NativeAbortController.prototype, 'signal')!.get!;
const abortSignalAbortedGet = objectGetOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;

const setHas = NativeSet.prototype.has;
const setAdd = NativeSet.prototype.add;
const setDelete = NativeSet.prototype.delete;
const setClear = NativeSet.prototype.clear;
const setForEach = NativeSet.prototype.forEach;
const setSizeGet = objectGetOwnPropertyDescriptor(NativeSet.prototype, 'size')!.get!;
const weakMapGet = NativeWeakMap.prototype.get;
const weakMapSet = NativeWeakMap.prototype.set;

const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype);
const typedArrayFill = typedArrayProto.fill as (value: number, start?: number, end?: number) => Uint8Array;
const typedArrayBufferGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'buffer')!.get!;
const typedArrayByteOffsetGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteOffset')!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get!;
const arrayBufferDetachedGet = objectGetOwnPropertyDescriptor(NativeArrayBuffer.prototype, 'detached')?.get;
const dataViewGetUint8 = NativeDataView.prototype.getUint8;

const HEX_DIGITS = '0123456789abcdef';

const ONCE_LISTENER_OPTIONS: AddEventListenerOptions = (() => {
  const opts = objectCreate(null) as { once: boolean };
  opts.once = true;
  return objectFreeze(opts) as AddEventListenerOptions;
})();

const OPTIONS_KEYS = objectFreeze(['profileId', 'context', 'isCurrent'] as const);
const CONTEXT_KEYS = objectFreeze(['kind', 'id'] as const);
const CLAIM_KEYS = objectFreeze(['profileId', 'context', 'schemeId', 'stealthAddress', 'ephemeralPublicKeyHex', 'metadataHex', 'diagnosticOnly', 'economicAuthority'] as const);

function wipeBytes(bytes: Uint8Array | undefined): void {
  if (!bytes) return;
  try {
    reflectApply(typedArrayFill, bytes, [0]);
  } catch { /* Best-effort wipe. */ }
}

function safeCodeOf(error: unknown): StealthError {
  try { return codeOf(error); } catch { return 'INVALID_INPUT'; }
}

function isValidScalarBytes(bytes: Uint8Array<ArrayBuffer>): boolean {
  const buffer = reflectApply(typedArrayBufferGet, bytes, []) as ArrayBuffer;
  const offset = reflectApply(typedArrayByteOffsetGet, bytes, []) as number;
  const view = new NativeDataView(buffer, offset, 32);
  let hex = '0x';
  for (let i = 0; i < 32; i++) {
    const byte = reflectApply(dataViewGetUint8, view, [i]) as number;
    const hi = byte >>> 4;
    const lo = byte & 0xf;
    hex += (reflectApply(stringSlice, HEX_DIGITS, [hi, hi + 1]) as string) +
      (reflectApply(stringSlice, HEX_DIGITS, [lo, lo + 1]) as string);
  }
  const scalar = NativeBigInt(hex);
  return scalar > 0n && scalar < SCALAR_ORDER;
}

function signalOf(controller: AbortController): AbortSignal {
  return reflectApply(abortControllerSignalGet, controller, []) as AbortSignal;
}

function isAborted(signal: AbortSignal): boolean {
  return reflectApply(abortSignalAbortedGet, signal, []) === true;
}

function strictFailure<T = never>(code: StealthError): StealthResult<T> {
  return objectFreeze({ ok: false as const, error: objectFreeze({ code }) });
}

function strictSuccess<T>(value: T): StealthResult<T> {
  return objectFreeze({ ok: true as const, value });
}

function strictReflect<T>(operation: () => T): T {
  try { return operation(); } catch { return stop(); }
}

function strictData(input: unknown, required: readonly string[]): Record<string, unknown> {
  if (typeof input !== 'object' || input === null) return stop();
  const proto = strictReflect(() => objectGetPrototypeOf(input));
  if (proto !== objectPrototype && proto !== null) return stop();
  const keys = strictReflect(() => reflectOwnKeys(input));
  if (keys.length !== required.length) return stop();
  const out = objectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < required.length; i++) {
    const key = required[i]!;
    const d = strictReflect(() => objectGetOwnPropertyDescriptor(input, key));
    if (!d || !objectHasOwn(d, 'enumerable') || d.enumerable !== true || !objectHasOwn(d, 'value')) return stop();
    out[key] = d.value;
  }
  return out;
}

function isLowerHexRange(input: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const code = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) return false;
  }
  return true;
}

function strictBareHex(input: unknown, minimumBytes: number, maximumBytes = minimumBytes): string {
  if (typeof input !== 'string') return stop();
  const len = input.length;
  if (len < minimumBytes * 2 || len > maximumBytes * 2 || len % 2 !== 0 || !isLowerHexRange(input, 0, len)) return stop();
  return input;
}

function strictAddress(input: unknown): string {
  if (typeof input !== 'string' || input.length !== 42 || reflectApply(stringSlice, input, [0, 2]) !== '0x' || !isLowerHexRange(input, 2, 42)) return stop();
  return input;
}

function strictProfileOf(input: unknown): LocalProfileId {
  if (input === 'local-erc5564-reference-xy64-v1' || input === 'local-scopelift-ecdh33-comparison-v1') return input;
  return stop('UNSUPPORTED_PROFILE');
}

function strictContextOf(input: unknown): OfflineContext {
  const raw = strictData(input, CONTEXT_KEYS);
  if (raw.kind !== 'offline-fixture' || typeof raw.id !== 'string') return stop('CONTEXT_MISMATCH');
  const id = raw.id;
  if (id.length < 1 || id.length > 64) return stop('CONTEXT_MISMATCH');
  const first = reflectApply(stringCharCodeAt, id, [0]) as number;
  if (!((first >= 97 && first <= 122) || (first >= 48 && first <= 57))) return stop('CONTEXT_MISMATCH');
  for (let i = 1; i < id.length; i++) {
    const code = reflectApply(stringCharCodeAt, id, [i]) as number;
    if (!((code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 46 || code === 95 || code === 45)) {
      return stop('CONTEXT_MISMATCH');
    }
  }
  return objectFreeze({ kind: 'offline-fixture' as const, id });
}

function strictFirstByteHex(bytes: Uint8Array): string {
  const buffer = reflectApply(typedArrayBufferGet, bytes, []) as ArrayBuffer;
  const offset = reflectApply(typedArrayByteOffsetGet, bytes, []) as number;
  const view = new NativeDataView(buffer, offset, 1);
  const byte = reflectApply(dataViewGetUint8, view, [0]) as number;
  const hi = byte >>> 4;
  const lo = byte & 0xf;
  return (reflectApply(stringSlice, HEX_DIGITS, [hi, hi + 1]) as string) +
    (reflectApply(stringSlice, HEX_DIGITS, [lo, lo + 1]) as string);
}

function claimOf(input: unknown, profileId: LocalProfileId, context: OfflineContext): Announcement {
  const raw = strictData(input, CLAIM_KEYS);
  if (strictProfileOf(raw.profileId) !== profileId) return stop('PROFILE_MISMATCH');
  if (!sameContext(strictContextOf(raw.context), context)) return stop('CONTEXT_MISMATCH');
  if (raw.schemeId !== 1) return stop('UNSUPPORTED_SCHEME');
  if (raw.diagnosticOnly !== true || raw.economicAuthority !== false) return stop();
  const ephemeralPublicKeyHex = strictBareHex(raw.ephemeralPublicKeyHex, 33);
  compressedPoint(ephemeralPublicKeyHex);
  const metadataHex = strictBareHex(raw.metadataHex, 1, MAX_METADATA_BYTES);
  return objectFreeze({
    profileId,
    context,
    schemeId: 1 as const,
    stealthAddress: strictAddress(raw.stealthAddress),
    ephemeralPublicKeyHex,
    metadataHex,
    diagnosticOnly: true as const,
    economicAuthority: false as const,
  });
}

export function createOfflineStealth(input: OfflineStealthOptions): StealthResult<OfflineStealth> {
  try {
    const raw = strictData(input, OPTIONS_KEYS), profileId = strictProfileOf(raw.profileId), context = strictContextOf(raw.context);
    if (typeof raw.isCurrent !== 'function') return strictFailure('INVALID_INPUT');
    const current = raw.isCurrent as () => boolean;
    let closed = false, active: Job | undefined;
    const views = new NativeWeakMap<object, View>(), ownedViews = new NativeSet<View>(), boundStores = new NativeSet<AbortSignal>();
    const wipeJob = (job: Job): void => {
      reflectApply(setForEach, job.buffers, [(bytes: Uint8Array) => { wipeBytes(bytes); }]);
    };
    const abortJob = (job: Job): void => {
      try { reflectApply(abortControllerAbort, job.controller, []); } catch { /* Already retired. */ }
    };
    const revoke = (view: View): void => {
      if (view.closed) return;
      view.closed = true;
      wipeBytes(view.secret);
      reflectApply(setDelete, ownedViews, [view]);
    };
    const close = (): void => {
      if (closed) return; closed = true;
      reflectApply(setForEach, ownedViews, [(view: View) => { revoke(view); }]);
      if (active) { wipeJob(active); abortJob(active); }
      reflectApply(setForEach, boundStores, [(sig: AbortSignal) => {
        try { reflectApply(nativeRemoveListener, sig, ['abort', close]); } catch { /* Each lifetime is retired independently. */ }
      }]);
      reflectApply(setClear, boundStores, []);
    };
    function admit(): Job {
      if (active) return stop('CONFLICT'); if (closed) return stop('LOCKED');
      const job: Job = { controller: new NativeAbortController(), buffers: new NativeSet(), cancelled: false, timedOut: false, clockReversed: false };
      active = job;
      return job;
    }
    function guard(job: Job, view?: View): void {
      if (closed || active !== job || view?.closed) return stop('LOCKED');
      if (job.timedOut) return stop('TIMEOUT'); if (job.cancelled) return stop('CANCELLED');
      let wall = NaN, mono = NaN; try { wall = Date.now(); mono = performance.now(); } catch { /* Refuse unavailable local clocks. */ }
      if (closed || active !== job || view?.closed) return stop('LOCKED');
      if (typeof wall !== 'number' || typeof mono !== 'number' || !numberIsFinite(wall) || !numberIsFinite(mono) || wall < 0 || mono < 0 || (job.lastWall !== undefined && wall < job.lastWall) || (job.lastMono !== undefined && mono < job.lastMono)) {
        job.clockReversed = true; close(); return stop('CLOCK_REVERSED');
      }
      job.lastWall = wall; job.lastMono = mono; job.startWall ??= wall; job.startMono ??= mono;
      if (wall - job.startWall > 30_000 || mono - job.startMono > 30_000) { job.timedOut = true; wipeJob(job); abortJob(job); return stop('TIMEOUT'); }
      let live = false; try { live = reflectApply(current, undefined, []) === true; } catch { /* Never expose callback exceptions. */ }
      // This check MUST follow the final owner callback: it may synchronously close this service.
      if (closed || active !== job || view?.closed || !live) { close(); return stop('LOCKED'); }
      if (job.timedOut) return stop('TIMEOUT');
      if (job.cancelled || isAborted(signalOf(job.controller))) return stop('CANCELLED');
    }
    const release = (job: Job): void => { wipeJob(job); reflectApply(setClear, job.buffers, []); if (active === job) active = undefined; };
    function sync<T>(work: (job: Job) => T, onAbort?: () => void): StealthResult<T> {
      let job: Job | undefined;
      try { job = admit(); guard(job); const value = work(job); guard(job); return strictSuccess(value); }
      catch (error) { onAbort?.(); return strictFailure(safeCodeOf(error)); } finally { if (job) release(job); }
    }
    function viewOf(handle: unknown, job: Job): View {
      guard(job); if (typeof handle !== 'object' || handle === null) return stop('INVALID_HANDLE');
      const view = reflectApply(weakMapGet, views, [handle]) as View | undefined;
      if (!view) return stop('INVALID_HANDLE'); guard(job, view); return view;
    }
    function spendOf(input: unknown, view: View, job: Job): string {
      const spend = strictBareHex(input, 33); compressedPoint(spend); guard(job, view);
      if (spend === view.publicKey) return stop('KEY_PURPOSE_CONFLICT'); return spend;
    }
    function entropy(job: Job): Uint8Array<ArrayBuffer> {
      guard(job); let native: Crypto, fill: Crypto['getRandomValues'];
      try { native = globalThis.crypto; fill = native.getRandomValues; } catch { return stop('RNG_UNAVAILABLE'); }
      guard(job); if (typeof fill !== 'function') return stop('RNG_UNAVAILABLE');
      for (let attempt = 0; attempt < MAX_ENTROPY_ATTEMPTS; attempt++) {
        guard(job); const bytes = new NativeUint8Array(32); reflectApply(setAdd, job.buffers, [bytes]);
        try {
          const output = reflectApply(fill, native, [bytes]);
          if (output !== bytes) return stop('RNG_UNAVAILABLE');
          const buf = reflectApply(typedArrayBufferGet, bytes, []);
          if ((arrayBufferDetachedGet && reflectApply(arrayBufferDetachedGet, buf, []) === true) || reflectApply(typedArrayByteLengthGet, bytes, []) !== 32) {
            return stop('RNG_UNAVAILABLE');
          }
        } catch (error) { if (safeCodeOf(error) === 'RNG_UNAVAILABLE') throw error; return stop('RNG_UNAVAILABLE'); }
        guard(job); if (isValidScalarBytes(bytes)) return bytes;
        wipeBytes(bytes); reflectApply(setDelete, job.buffers, [bytes]);
      }
      return stop('ENTROPY_EXHAUSTED');
    }
    function match(job: Job, view: View, spend: string, claim: Announcement | DecodedAnnouncement): boolean {
      guard(job, view);
      const derived = deriveSharedDigest(profileId, view.secret, claim.ephemeralPublicKeyHex, bytes => { reflectApply(setAdd, job.buffers, [bytes]); });
      try {
        guard(job, view);
        if (reflectApply(stringSlice, claim.metadataHex, [0, 2]) !== strictFirstByteHex(derived.digest)) return false;
        const expected = publicFromDigest(spend, derived.digest); guard(job, view); return claim.stealthAddress === expected.address;
      }
      finally {
        wipeBytes(derived.preimage); wipeBytes(derived.digest);
        reflectApply(setDelete, job.buffers, [derived.preimage]);
        reflectApply(setDelete, job.buffers, [derived.digest]);
      }
    }
    const facade: OfflineStealth = {
      kind: 'offline-stealth-comparison', profileId, context, close,
      createViewingKey() {
        let view: View | undefined;
        return sync(job => {
          guard(job); if ((reflectApply(setSizeGet, ownedViews, []) as number) >= MAX_VIEW_HANDLES) return stop('CAPACITY_EXCEEDED');
          const secret = entropy(job), publicKey = publicOf(secret); guard(job);
          if ((reflectApply(setSizeGet, ownedViews, []) as number) >= MAX_VIEW_HANDLES) return stop('CAPACITY_EXCEEDED');
          view = { secret, publicKey, closed: false }; reflectApply(setAdd, ownedViews, [view]);
          const created = view;
          const handle: ViewingHandle = objectFreeze({
            kind: 'offline-stealth-viewing-handle' as const, purpose: 'view-only' as const, profileId, context,
            viewingPublicKeyHex: publicKey,
            close() { revoke(created); if (active) { wipeJob(active); abortJob(active); } },
          });
          reflectApply(weakMapSet, views, [handle, view]); guard(job, view);
          // Transfer only to the private live handle after all callbacks. Public output contains no scalar.
          reflectApply(setDelete, job.buffers, [secret]); return handle;
        }, () => { if (view) revoke(view); });
      },
      recipientMetaAddress(handle, spendingPublicKeyHex) {
        return sync(job => {
          const view = viewOf(handle, job), spend = spendOf(spendingPublicKeyHex, view, job); guard(job, view);
          return objectFreeze({ uri: 'st:eth:0x' + spend + view.publicKey, diagnosticOnly: true as const, economicAuthority: false as const });
        });
      },
      generateAnnouncement(recipientUri, opaqueSuffixHex = '') {
        return sync(job => {
          const recipient = parseRecipientUri(recipientUri), suffix = strictBareHex(opaqueSuffixHex, 0, 255); guard(job);
          const ephemeral = entropy(job), ephemeralPublicKeyHex = publicOf(ephemeral); guard(job);
          const derived = derivePublic(profileId, ephemeral, recipient.viewingPublicKeyHex, recipient.spendingPublicKeyHex, bytes => { reflectApply(setAdd, job.buffers, [bytes]); });
          guard(job);
          return objectFreeze({
            profileId,
            context,
            schemeId: 1 as const,
            stealthAddress: derived.address,
            ephemeralPublicKeyHex,
            metadataHex: derived.viewTagHex + suffix,
            diagnosticOnly: true as const,
            economicAuthority: false as const,
          });
        });
      },
      matchAnnouncement(handle, spendingPublicKeyHex, inputClaim) {
        return sync(job => {
          const view = viewOf(handle, job), spend = spendOf(spendingPublicKeyHex, view, job), claim = claimOf(inputClaim, profileId, context); guard(job, view);
          return objectFreeze({ profileId, context, match: match(job, view, spend, claim), diagnosticOnly: true as const, economicAuthority: false as const });
        });
      },
      async comparePages(handle, spendingPublicKeyHex, request, source, encryptedStore, signal) {
        let job: Job | undefined, lease: StoreLease | undefined, timer: ReturnType<typeof setTimeout> | undefined;
        let cancel: (() => void) | undefined, logicalAbort: (() => void) | undefined;
        let drainStarted = false;
        const cleanup = (): void => {
          if (timer !== undefined) { nativeClearTimeout(timer); timer = undefined; }
          if (signal && cancel) { try { reflectApply(nativeRemoveListener, signal, ['abort', cancel]); } catch { /* Cleanup cannot throw out of finally. */ } }
          if (job && logicalAbort) { try { reflectApply(nativeRemoveListener, signalOf(job.controller), ['abort', logicalAbort]); } catch { /* Cleanup cannot throw out of finally. */ } }
          try { lease?.release(); } finally { if (job) release(job); }
        };
        try {
          job = admit(); guard(job); const physical = job, view = viewOf(handle, physical), spend = spendOf(spendingPublicKeyHex, view, physical);
          if (signalAborted(signal)) return strictFailure('CANCELLED');
          cancel = () => { physical.cancelled = true; wipeJob(physical); abortJob(physical); };
          if (signal) {
            reflectApply(nativeAddListener, signal, ['abort', cancel, ONCE_LISTENER_OPTIONS]);
            if (isAborted(signal)) cancel();
          }
          guard(physical, view);
          // beginStore reserves its slot before session/owner callbacks; close synchronously wipes this service's view keys.
          lease = beginStore(encryptedStore, { profileId, context, viewingPublicKeyHex: view.publicKey, spendingPublicKeyHex: spend }, close);
          // A completed job releases physical admission, not its vault lifetime.
          // Retain one bounded, deduplicated edge until this service closes.
          const storeSignal = lease.signal;
          if (!reflectApply(setHas, boundStores, [storeSignal])) {
            if ((reflectApply(setSizeGet, boundStores, []) as number) >= MAX_VIEW_HANDLES) return strictFailure('CAPACITY_EXCEEDED');
            reflectApply(nativeAddListener, storeSignal, ['abort', close, ONCE_LISTENER_OPTIONS]);
            if (closed) {
              try { reflectApply(nativeRemoveListener, storeSignal, ['abort', close]); } catch { /* Already retired. */ }
            } else {
              reflectApply(setAdd, boundStores, [storeSignal]);
            }
          }
          if (signalAborted(storeSignal)) close();
          const guardAll = (): void => { guard(physical, view); lease!.guard(); guard(physical, view); };
          guardAll();
          timer = nativeSetTimeout(() => { physical.timedOut = true; wipeJob(physical); abortJob(physical); }, 30_000);
          let settled = false;
          let resolveOutcome!: (outcomeResult: StealthResult<ComparisonReport>) => void;
          const outcome = new NativePromise<StealthResult<ComparisonReport>>(resolve => {
            resolveOutcome = resolve;
          });
          const finishOutcome = (outcomeResult: StealthResult<ComparisonReport>): void => {
            if (settled) return;
            settled = true;
            resolveOutcome(outcomeResult);
          };
          const physicalSignal = signalOf(physical.controller);
          logicalAbort = () => {
            if (timer !== undefined) { nativeClearTimeout(timer); timer = undefined; }
            finishOutcome(strictFailure(physical.clockReversed ? 'CLOCK_REVERSED' : physical.timedOut ? 'TIMEOUT' : closed || view.closed ? 'LOCKED' : 'CANCELLED'));
          };
          reflectApply(nativeAddListener, physicalSignal, ['abort', logicalAbort, ONCE_LISTENER_OPTIONS]);
          if (isAborted(physicalSignal)) logicalAbort();
          // Cancellation releases the logical caller promptly; neither the service slot nor vault-store slot
          // is released until the actual ignored source/storage promise drains.
          drainStarted = true;
          void (async () => {
            let drainResult: StealthResult<ComparisonReport> = strictFailure('INVALID_INPUT');
            try {
              const value = await compareOfflinePages({
                input: request, profileId, context, source, store: lease, signal: physicalSignal,
                guard: guardAll, matches: claim => match(physical, view, spend, claim),
              });
              guardAll();
              drainResult = strictSuccess(value);
            } catch (error) {
              drainResult = strictFailure(safeCodeOf(error));
            } finally {
              try { cleanup(); } catch { /* Cleanup cannot prevent outcome settlement. */ }
              finishOutcome(drainResult);
            }
          })();
          return await outcome;
        } catch (error) { return strictFailure(safeCodeOf(error)); }
        finally { if (!drainStarted) { try { cleanup(); } catch { /* Fixed refusal only. */ } } }
      },
    };
    return strictSuccess(objectFreeze(facade));
  } catch (error) { return strictFailure(safeCodeOf(error)); }
}
