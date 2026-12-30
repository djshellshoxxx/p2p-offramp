/** G31 explicit local consent reducer. It never calls navigator, starts a sensor, opens a socket or signs. */
import { bool, codeOf, data, failure, hex, integer, radius, randomId, result, stop, success, webCryptoFill, type MeetupResult, type RandomFill } from './shared.ts';

const ObjectCreate = Object.create;
const ObjectFreeze = Object.freeze;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectHasOwn = Object.hasOwn;
const ReflectOwnKeys = Reflect.ownKeys;
const ReflectApply = Reflect.apply;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const MathFloor = Math.floor;
const NativeWeakMap = WeakMap;
const NativeSet = Set;
const NativeAbortController = AbortController;

const uncurry = <T, A extends unknown[], R>(fn: (this: T, ...args: A) => R) =>
  (self: T, ...args: A): R => ReflectApply(fn, self, args);

const weakMapGet = uncurry(WeakMap.prototype.get);
const weakMapSet = uncurry(WeakMap.prototype.set);
const setAdd = uncurry(Set.prototype.add);
const setDelete = uncurry(Set.prototype.delete);
const setClear = uncurry(Set.prototype.clear);
const setForEach = uncurry(Set.prototype.forEach);
const setSizeGet = ObjectGetOwnPropertyDescriptor(Set.prototype, 'size')!.get!;
const abortControllerAbort = uncurry(AbortController.prototype.abort);
const abortControllerSignalGet = ObjectGetOwnPropertyDescriptor(AbortController.prototype, 'signal')!.get!;
const nativeDateNow = Date.now;
const nativePerfNow = typeof performance !== 'undefined' && typeof performance.now === 'function'
  ? performance.now.bind(performance)
  : undefined;
const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);

const REQUEST_FIELDS = ObjectFreeze(['tradeHash', 'recipientKey', 'radiusM', 'collect', 'shareCoarse', 'mapFetch', 'directNetwork']);
const CONTROLLER_REQUIRED = ObjectFreeze(['isUserGesture', 'isForeground', 'isOwnerCurrent']);
const CONTROLLER_OPTIONAL = ObjectFreeze(['wallNowMs', 'monotonicNowMs', 'randomFill', 'setTimer', 'clearTimer']);

export const MAX_CONSENT_MS = 1_800_000;
export const SENSOR_OPTIONS = ObjectFreeze({ enableHighAccuracy: false, maximumAge: 0, timeout: 10_000 });
export type ConsentPermission = 'collect' | 'shareCoarse' | 'mapFetch' | 'directNetwork';
export type ConsentState = 'inactive' | 'explaining' | 'awaiting-browser' | 'collecting' | 'paused' | 'revoked' | 'expired';
export type RevocationReason = 'hide' | 'lock' | 'account-changed' | 'trade-closed' | 'permission-lost' | 'pause';
export interface ConsentRequest {
  readonly tradeHash: string; readonly recipientKey: string; readonly radiusM: 500 | 1000 | 2000;
  readonly collect: boolean; readonly shareCoarse: boolean; readonly mapFetch: boolean; readonly directNetwork: boolean;
}
export interface ConsentExplanation extends ConsentRequest {
  readonly maxSessionMs: typeof MAX_CONSENT_MS; readonly rawRetentionMs: 30_000; readonly markerRetentionMs: 900_000;
  readonly markersPerHour: 4; readonly markersPerDay: 12; readonly recipientRetention: 'outside-local-control';
}
/** Only the issuing controller recognizes this object. A JSON copy grants no local authority. */
export interface LocationConsent {
  readonly v: 1; readonly sessionId: string; readonly tradeHash: string; readonly generation: number;
  readonly collect: boolean; readonly shareCoarse: boolean; readonly mapFetch: boolean; readonly directNetwork: boolean;
  readonly grantedAtMs: number; readonly expiresAtMs: number;
}
export interface ConsentView { readonly state: ConsentState; readonly generation: number; readonly consent: LocationConsent | null; }
export interface ConsentControllerOptions {
  /** Trusted owner capabilities: no gesture or foreground status is inferred from caller JSON. */
  readonly isUserGesture: () => boolean; readonly isForeground: () => boolean; readonly isOwnerCurrent: () => boolean;
  readonly wallNowMs?: () => number; readonly monotonicNowMs?: () => number; readonly randomFill?: RandomFill;
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown; readonly clearTimer?: (handle: unknown) => void;
}
export interface LocationConsentController {
  explain(request: unknown): MeetupResult<ConsentExplanation>;
  grant(explanation: ConsentExplanation): MeetupResult<LocationConsent>;
  permissionResult(consent: LocationConsent, outcome: 'granted' | 'denied' | 'unsupported'): MeetupResult<ConsentView>;
  registerCleanup(consent: LocationConsent, cleanup: () => void): MeetupResult<() => void>;
  revoke(reason: RevocationReason): void;
  inspect(): ConsentView;
  dispose(): void;
}
export interface ConsentScope { readonly generation: number; readonly tradeHash: string; readonly radiusM: 500 | 1000 | 2000; readonly expiresAtMs: number; readonly signal: AbortSignal; }

function isConsentPermission(value: unknown): value is ConsentPermission {
  return value === 'collect' || value === 'shareCoarse' || value === 'mapFetch' || value === 'directNetwork';
}

function isRevocationReason(value: unknown): value is RevocationReason {
  return (
    value === 'hide' ||
    value === 'lock' ||
    value === 'account-changed' ||
    value === 'trade-closed' ||
    value === 'permission-lost' ||
    value === 'pause'
  );
}

const capabilities = new NativeWeakMap<object, { read(permission: ConsentPermission): ConsentScope }>();
/** Internal authority check used by local consumers, not by imported records. */
export function readConsent(input: unknown, permission: ConsentPermission): ConsentScope {
  if (typeof input !== 'object' || input === null || !isConsentPermission(permission)) return stop('CONSENT_REVOKED');
  const capability = weakMapGet(capabilities, input);
  return capability ? capability.read(permission) : stop('CONSENT_REVOKED');
}
function request(input: unknown): ConsentRequest {
  const raw = data(input, REQUEST_FIELDS);
  return ObjectFreeze({ tradeHash: hex(raw.tradeHash, 64), recipientKey: hex(raw.recipientKey, 64), radiusM: radius(raw.radiusM),
    collect: bool(raw.collect), shareCoarse: bool(raw.shareCoarse), mapFetch: bool(raw.mapFetch), directNetwork: bool(raw.directNetwork) });
}
export function createLocationConsentController(options: ConsentControllerOptions): MeetupResult<LocationConsentController> {
  try {
    const raw = data(options, CONTROLLER_REQUIRED, CONTROLLER_OPTIONAL);
    const rawKeys = ReflectOwnKeys(raw);
    for (let i = 0; i < rawKeys.length; i++) {
      const kd = ObjectGetOwnPropertyDescriptor(rawKeys, i);
      if (!kd || !ObjectHasOwn(kd, 'value') || typeof kd.value !== 'string') return failure('INVALID_INPUT');
      if (typeof raw[kd.value] !== 'function') return failure('INVALID_INPUT');
    }
    if ((raw.setTimer === undefined) !== (raw.clearTimer === undefined)) return failure('INVALID_INPUT');
    const wall = (raw.wallNowMs as (() => number) | undefined) ?? nativeDateNow;
    const mono = (raw.monotonicNowMs as (() => number) | undefined) ?? (() => {
      if (!nativePerfNow) return stop('CONSENT_REVOKED');
      return MathFloor(nativePerfNow());
    });
    const fill = (raw.randomFill as RandomFill | undefined) ?? webCryptoFill;
    const set = (raw.setTimer as ConsentControllerOptions['setTimer']) ?? ((callback, delay) => nativeSetTimeout(callback, delay));
    const clear = (raw.clearTimer as ConsentControllerOptions['clearTimer']) ?? (handle => nativeClearTimeout(handle as ReturnType<typeof setTimeout>));
    const userGesture = raw.isUserGesture as () => boolean;
    const foreground = raw.isForeground as () => boolean;
    const owner = raw.isOwnerCurrent as () => boolean;
    let state: ConsentState = 'inactive', generation = 0, active: LocationConsent | null = null, explanation: ConsentExplanation | null = null;
    let lifetime = new NativeAbortController(), deadline = 0, lastWall = -1, lastMono = -1, timer: unknown, disposed = false, revoking = false, granting = false, explaining = false;
    const cleanups = new NativeSet<() => void>();
    function end(next: ConsentState): void {
      if (revoking || disposed) return;
      revoking = true;
      try {
        if (generation === MAX_SAFE_INTEGER) disposed = true; else generation++;
        state = next; active = null; explanation = null;
        const old = lifetime;
        lifetime = new NativeAbortController();
        if (timer !== undefined) {
          const handle = timer;
          timer = undefined;
          try { ReflectApply(clear, undefined, [handle]); } catch { /* Revocation remains synchronous. */ }
        }
        try { abortControllerAbort(old); } catch { /* Revocation remains synchronous. */ }
        const owned = ObjectCreate(null) as Record<number, () => void>;
        let ownedCount = 0;
        setForEach(cleanups, (fn) => { owned[ownedCount++] = fn; });
        setClear(cleanups);
        for (let i = 0; i < ownedCount; i++) {
          try { ReflectApply(owned[i]!, undefined, []); } catch { /* One owner cannot stop other cleanup. */ }
        }
      } finally {
        revoking = false;
      }
    }
    function time(): { wall: number; mono: number } {
      let currentWall: number, currentMono: number;
      try {
        currentWall = integer(ReflectApply(wall, undefined, []));
        currentMono = integer(ReflectApply(mono, undefined, []));
      } catch {
        end('revoked'); return stop('CONSENT_REVOKED');
      }
      if (disposed || revoking) return stop('CONSENT_REVOKED');
      if (currentWall < lastWall || currentMono < lastMono) { end('revoked'); return stop('CLOCK_ROLLBACK'); }
      lastWall = currentWall; lastMono = currentMono;
      return { wall: currentWall, mono: currentMono };
    }
    function current(): { wall: number; mono: number } {
      if (disposed || revoking) return stop('CONSENT_REVOKED');
      let valid = false; try { valid = ReflectApply(owner, undefined, []) === true; } catch { /* Fixed refusal. */ }
      if (!valid || disposed || revoking) { end('revoked'); return stop('CONSENT_REVOKED'); }
      const now = time();
      if (disposed || revoking) return stop('CONSENT_REVOKED');
      if (active && (now.wall >= active.expiresAtMs || now.mono >= deadline)) { end('expired'); return stop('CONSENT_REVOKED'); }
      return now;
    }
    const view = (): ConsentView => ObjectFreeze({ state, generation, consent: active });
    function read(capability: LocationConsent, permission: ConsentPermission): ConsentScope {
      if (!isConsentPermission(permission)) return stop('CONSENT_REVOKED');
      current();
      if (active !== capability || state !== 'collecting' || capability[permission] !== true) return stop('CONSENT_REVOKED');
      let visible = false; try { visible = ReflectApply(foreground, undefined, []) === true; } catch { /* Fixed refusal. */ }
      if (!visible) { end('paused'); return stop('CONSENT_REVOKED'); }
      current();
      if (active !== capability || state !== 'collecting' || !explanation) return stop('CONSENT_REVOKED');
      const signal = ReflectApply(abortControllerSignalGet, lifetime, []) as AbortSignal;
      return ObjectFreeze({ generation, tradeHash: capability.tradeHash, radiusM: explanation.radiusM, expiresAtMs: capability.expiresAtMs, signal });
    }
    const facade: LocationConsentController = {
      explain(input) {
        return result(() => {
          if (explaining || granting) return stop('CONFLICT');
          explaining = true;
          try {
            current(); const requested = request(input);
            if (active || explanation) end('revoked');
            if (disposed || revoking) return stop('CONSENT_REVOKED');
            current();
            if (disposed || revoking || active !== null || explanation !== null) return stop('CONSENT_REVOKED');
            state = 'explaining';
            explanation = ObjectFreeze({
              tradeHash: requested.tradeHash,
              recipientKey: requested.recipientKey,
              radiusM: requested.radiusM,
              collect: requested.collect,
              shareCoarse: requested.shareCoarse,
              mapFetch: requested.mapFetch,
              directNetwork: requested.directNetwork,
              maxSessionMs: MAX_CONSENT_MS,
              rawRetentionMs: 30_000,
              markerRetentionMs: 900_000,
              markersPerHour: 4,
              markersPerDay: 12,
              recipientRetention: 'outside-local-control',
            });
            return explanation;
          } finally {
            explaining = false;
          }
        });
      },
      grant(candidate) {
        return result(() => {
          if (granting || explaining) return stop('CONFLICT'); granting = true;
          try {
            const now = current(), chosen = explanation, issuingGeneration = generation;
            let confirmed = false;
            try {
              confirmed = ReflectApply(userGesture, undefined, []) === true && ReflectApply(foreground, undefined, []) === true;
            } catch { /* Refuse. */ }
            current();
            if (!confirmed || disposed || state !== 'explaining' || candidate !== chosen || chosen !== explanation || !chosen || issuingGeneration !== generation) return stop('CONSENT_REVOKED');
            const expiresAtMs = integer(now.wall + MAX_CONSENT_MS), endMono = integer(now.mono + MAX_CONSENT_MS);
            const sessionId = randomId(fill);
            const latest = current();
            if (disposed || chosen !== explanation || state !== 'explaining' || generation !== issuingGeneration) return stop('CONSENT_REVOKED');
            if (latest.wall >= expiresAtMs || latest.mono >= endMono) {
              end('expired');
              return stop('CONSENT_REVOKED');
            }
            const capability: LocationConsent = ObjectFreeze({ v: 1, sessionId, tradeHash: chosen.tradeHash, generation,
              collect: chosen.collect, shareCoarse: chosen.shareCoarse, mapFetch: chosen.mapFetch, directNetwork: chosen.directNetwork,
              grantedAtMs: now.wall, expiresAtMs });
            let handle: unknown;
            try {
              handle = ReflectApply(set, undefined, [() => { try { current(); } catch { /* Expiry revokes. */ } }, MAX_CONSENT_MS]);
            } catch {
              end('revoked'); return stop('CONSENT_REVOKED');
            }
            if (disposed || state !== 'explaining' || chosen !== explanation || generation !== issuingGeneration) {
              try { ReflectApply(clear, undefined, [handle]); } catch { /* Preserve revocation. */ }
              return stop('CONSENT_REVOKED');
            }
            let postTimerNow: { wall: number; mono: number };
            try {
              postTimerNow = current();
            } catch (err) {
              try { ReflectApply(clear, undefined, [handle]); } catch { /* Preserve failure. */ }
              throw err;
            }
            if (disposed || state !== 'explaining' || chosen !== explanation || generation !== issuingGeneration) {
              try { ReflectApply(clear, undefined, [handle]); } catch { /* Preserve revocation. */ }
              return stop('CONSENT_REVOKED');
            }
            if (postTimerNow.wall >= expiresAtMs || postTimerNow.mono >= endMono) {
              try { ReflectApply(clear, undefined, [handle]); } catch { /* Preserve expiry. */ }
              end('expired');
              return stop('CONSENT_REVOKED');
            }
            active = capability;
            deadline = endMono;
            timer = handle;
            state = capability.collect ? 'awaiting-browser' : 'collecting';
            weakMapSet(capabilities, capability, { read: (permission: ConsentPermission) => read(capability, permission) });
            return capability;
          } finally { granting = false; }
        });
      },
      permissionResult(capability, outcome) {
        return result(() => {
          current();
          if (active !== capability || state !== 'awaiting-browser') return stop('STALE_GENERATION');
          if (outcome !== 'granted' && outcome !== 'denied' && outcome !== 'unsupported') return stop();
          if (outcome === 'granted') {
            let visible = false; try { visible = ReflectApply(foreground, undefined, []) === true; } catch { /* Refuse. */ }
            current(); if (!visible || active !== capability || state !== 'awaiting-browser') return stop('CONSENT_REVOKED');
            state = 'collecting';
          } else end('revoked');
          return view();
        });
      },
      registerCleanup(capability, cleanup) {
        return result(() => {
          current(); if (active !== capability || typeof cleanup !== 'function') return stop('CONSENT_REVOKED');
          const count = ReflectApply(setSizeGet, cleanups, []) as number;
          if (count >= 32) return stop('CAPACITY_EXCEEDED');
          const registeredGeneration = generation;
          setAdd(cleanups, cleanup);
          return () => { if (generation === registeredGeneration) setDelete(cleanups, cleanup); };
        });
      },
      revoke(reason) {
        if (!isRevocationReason(reason)) return;
        if (!disposed) end(reason === 'hide' || reason === 'pause' ? 'paused' : 'revoked');
      },
      inspect() { try { current(); } catch { /* Return the revoked/expired view. */ } return view(); },
      dispose() {
        if (disposed) return;
        if (revoking) {
          disposed = true;
          state = 'revoked';
          return;
        }
        end('revoked');
        disposed = true;
      },
    };
    return success(ObjectFreeze(facade));
  } catch (error) { return failure(codeOf(error)); }
}

