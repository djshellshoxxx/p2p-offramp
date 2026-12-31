import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { AppServices, RuntimeErrorCode } from '../app-services.ts';
type RetentionPlanResult = Awaited<ReturnType<AppServices['planRetention']>>;
import { message, messageGroup } from './locale/runtime.ts';
import { errorMessage } from './routes.ts';

const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const NativeAbortController = typeof AbortController === 'function' ? AbortController : null;
const NativeDate = Date;
const nativeDateNow = Date.now;
const NativePromise = Promise;
const NativeTypeError = TypeError;
const numberIsSafeInteger = Number.isSafeInteger;
const promiseProto = Promise.prototype;
const promiseThen = Promise.prototype.then;
const symbolSpecies = Symbol.species;
const symbolToStringTag = Symbol.toStringTag;
const origSpeciesGet = Object.getOwnPropertyDescriptor(Promise, symbolSpecies)?.get ?? null;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIsExtensible = Object.isExtensible;
const objectPrototype = Object.prototype;
const reflectDeleteProperty = Reflect.deleteProperty;
const MAX_PROTO_DEPTH = 32;

function captureGetterOnChain(start: object | null, prop: string): ((this: object) => unknown) | null {
  let cursor = start;
  for (let depth = 0; depth < MAX_PROTO_DEPTH && cursor !== null && cursor !== objectPrototype; depth++) {
    const desc = objectGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      return objectHasOwn(desc, 'get') && typeof desc.get === 'function'
        ? (desc.get as (this: object) => unknown)
        : null;
    }
    cursor = objectGetPrototypeOf(cursor);
  }
  return null;
}

function captureMethodOnChain(start: object | null, prop: string): ((this: object, ...args: unknown[]) => unknown) | null {
  let cursor = start;
  for (let depth = 0; depth < MAX_PROTO_DEPTH && cursor !== null && cursor !== objectPrototype; depth++) {
    const desc = objectGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      return objectHasOwn(desc, 'value') && typeof desc.value === 'function'
        ? (desc.value as (this: object, ...args: unknown[]) => unknown)
        : null;
    }
    cursor = objectGetPrototypeOf(cursor);
  }
  return null;
}

function readChainProp(target: object, prop: string): unknown {
  let cursor: object | null = target;
  for (let depth = 0; depth < MAX_PROTO_DEPTH && cursor !== null && cursor !== objectPrototype; depth++) {
    const desc = objectGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      if (objectHasOwn(desc, 'value')) return desc.value;
      if (objectHasOwn(desc, 'get') && typeof desc.get === 'function') {
        return fnCall(desc.get as (this: object) => unknown, target);
      }
      return undefined;
    }
    cursor = objectGetPrototypeOf(cursor);
  }
  return undefined;
}

function readOwnData(target: unknown, key: string): unknown {
  if (!target || typeof target !== 'object') return undefined;
  try {
    const desc = objectGetOwnPropertyDescriptor(target, key);
    return desc && objectHasOwn(desc, 'value') ? desc.value : undefined;
  } catch {
    return undefined;
  }
}

const abortControllerAbort = NativeAbortController ? captureMethodOnChain(NativeAbortController.prototype, 'abort') : null;
const abortControllerSignalGet = NativeAbortController ? captureGetterOnChain(NativeAbortController.prototype, 'signal') : null;
const abortSignalProto: object | null = (() => {
  if (typeof AbortSignal === 'function') return AbortSignal.prototype;
  if (!NativeAbortController) return null;
  try {
    const probe = new NativeAbortController();
    const sig = abortControllerSignalGet ? fnCall(abortControllerSignalGet, probe) : readChainProp(probe, 'signal');
    return sig && typeof sig === 'object' ? objectGetPrototypeOf(sig) : null;
  } catch {
    return null;
  }
})();
const abortSignalAbortedGet = captureGetterOnChain(abortSignalProto, 'aborted');

function readControllerSignal(controller: AbortController): AbortSignal {
  const sig = abortControllerSignalGet ? fnCall(abortControllerSignalGet, controller) : readChainProp(controller, 'signal');
  if (!sig || typeof sig !== 'object') throw new NativeTypeError('AbortController signal is unavailable.');
  return sig as AbortSignal;
}

function abortControllerSafe(controller: AbortController): void {
  try {
    if (abortControllerAbort) {
      fnCall(abortControllerAbort, controller);
      return;
    }
    const fn = readChainProp(controller, 'abort');
    if (typeof fn === 'function') fnCall(fn as (this: object) => unknown, controller);
  } catch { /* ignore */ }
}

function isSignalAborted(signal: AbortSignal): boolean {
  try {
    if (abortSignalAbortedGet) return fnCall(abortSignalAbortedGet, signal) === true;
    return readChainProp(signal, 'aborted') === true;
  } catch {
    return true;
  }
}

function makeDesc(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = objectCreate(null) as { value: unknown; writable: boolean; enumerable: boolean; configurable: boolean };
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc as PropertyDescriptor;
}

function isSpeciesIntact(): boolean {
  try {
    const desc = objectGetOwnPropertyDescriptor(NativePromise, symbolSpecies);
    return !!desc && !objectHasOwn(desc, 'value') && objectHasOwn(desc, 'get') && desc.get === origSpeciesGet;
  } catch {
    return false;
  }
}

function isPromiseProtoCtorIntact(): boolean {
  try {
    const desc = objectGetOwnPropertyDescriptor(promiseProto, 'constructor');
    return !!desc && objectHasOwn(desc, 'value') && desc.value === NativePromise;
  } catch {
    return false;
  }
}

function isCrossRealmPromiseProto(proto: object): boolean {
  try {
    const parent = objectGetPrototypeOf(proto);
    if (parent === null || parent === objectPrototype || parent === promiseProto || objectGetPrototypeOf(parent) !== null) return false;
    const tagDesc = objectGetOwnPropertyDescriptor(proto, symbolToStringTag);
    return !!tagDesc && objectHasOwn(tagDesc, 'value') && tagDesc.value === 'Promise';
  } catch {
    return false;
  }
}

function observePlanOutcome(
  value: unknown,
  onOk: (result: RetentionPlanResult) => void,
  onErr: () => void,
): void {
  let settled = false;
  const safeOk = (resolved: unknown) => {
    if (settled) return;
    settled = true;
    try { onOk(resolved as RetentionPlanResult); } catch { /* ignore */ }
  };
  const safeErr = () => {
    if (settled) return;
    settled = true;
    try { onErr(); } catch { /* ignore */ }
  };
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    safeErr();
    return;
  }
  let proto: object | null = null;
  try { proto = objectGetPrototypeOf(value); } catch { safeErr(); return; }
  if (proto === promiseProto) {
    let ownCtorDesc: PropertyDescriptor | undefined;
    try { ownCtorDesc = objectGetOwnPropertyDescriptor(value, 'constructor'); } catch { safeErr(); return; }
    if (ownCtorDesc === undefined && isPromiseProtoCtorIntact() && isSpeciesIntact()) {
      try { fnCall(promiseThen, value as Promise<unknown>, safeOk, safeErr); return; } catch { safeErr(); return; }
    }
    if (ownCtorDesc !== undefined && objectHasOwn(ownCtorDesc, 'value') && ownCtorDesc.value === NativePromise && isSpeciesIntact()) {
      try { fnCall(promiseThen, value as Promise<unknown>, safeOk, safeErr); return; } catch { safeErr(); return; }
    }
    if (ownCtorDesc === undefined) {
      let extensible = false;
      try { extensible = objectIsExtensible(value); } catch { extensible = false; }
      if (extensible) {
        try {
          objectDefineProperty(value, 'constructor', makeDesc(undefined, true, false, true));
          try { fnCall(promiseThen, value as Promise<unknown>, safeOk, safeErr); return; }
          finally { reflectDeleteProperty(value, 'constructor'); }
        } catch { safeErr(); return; }
      }
    }
    safeErr();
    return;
  }
  if (proto !== null && isCrossRealmPromiseProto(proto)) {
    let ownCtorDesc: PropertyDescriptor | undefined;
    let extensible = false;
    try {
      ownCtorDesc = objectGetOwnPropertyDescriptor(value, 'constructor');
      extensible = objectIsExtensible(value);
    } catch { safeErr(); return; }
    if (ownCtorDesc === undefined && extensible) {
      try {
        objectDefineProperty(value, 'constructor', makeDesc(undefined, true, false, true));
        try { fnCall(promiseThen, value as Promise<unknown>, safeOk, safeErr); return; }
        finally { reflectDeleteProperty(value, 'constructor'); }
      } catch { safeErr(); return; }
    }
    safeErr();
    return;
  }
  safeErr();
}

function isNonNegSafeInt(v: unknown): v is number {
  return typeof v === 'number' && numberIsSafeInteger(v) && v >= 0;
}

function parseValidatedPreview(raw: unknown): ValidatedCounts | null {
  if (!raw || typeof raw !== 'object') return null;
  const archive = readOwnData(raw, 'archiveReviewCount');
  const reviewed = readOwnData(raw, 'reviewedDeleteCount');
  const protectedCount = readOwnData(raw, 'protectedCount');
  const revision = readOwnData(raw, 'revision');
  if (!isNonNegSafeInt(archive) || !isNonNegSafeInt(reviewed) || !isNonNegSafeInt(protectedCount) || !isNonNegSafeInt(revision)) {
    return null;
  }
  const copy = objectCreate(null) as ValidatedCounts;
  copy.archive = archive;
  copy.reviewed = reviewed;
  copy.protected = protectedCount;
  copy.revision = revision;
  return objectFreeze(copy);
}

interface ValidatedCounts {
  archive: number;
  reviewed: number;
  protected: number;
  revision: number;
}

const m = messageGroup('shell');
const noSubscribe = () => () => {}, noScope = () => 0;
const locked = objectFreeze({ state: 'locked' as const }), lockedSnapshot = () => locked;
interface Selection { readonly owner: AppServices; readonly scope: number; readonly profileId: string; }
interface Request { readonly selection: Selection; readonly controller: AbortController; readonly signal: AbortSignal; }
type View = { readonly selection: Selection } & (
  { readonly kind: 'pending' | 'cancelled' } |
  { readonly kind: 'preview'; readonly counts: Readonly<ValidatedCounts> } |
  { readonly kind: 'error'; readonly code: RuntimeErrorCode }
);

/** Explicit offline counts only. A preview never supplies record IDs or deletion authority. */
export function RetentionPreviewPanel({ services }: { readonly services: AppServices | null }) {
  const status = useSyncExternalStore(services?.subscribe ?? noSubscribe, services?.getSnapshot ?? lockedSnapshot, lockedSnapshot);
  const scope = useSyncExternalStore(services?.subscribe ?? noSubscribe, services?.selectionScope ?? noScope, noScope);
  const profileId = services?.profileId ?? null;
  const request = useRef<Request | null>(null), mounted = useRef(true), owner = useRef(services);
  const [view, setView] = useState<View | null>(null);
  owner.current = services;

  const currentState = (service: AppServices) => {
    const cur = readChainProp(service, 'current');
    if (cur && typeof cur === 'object') return readChainProp(cur, 'state');
    const snap = typeof service.getSnapshot === 'function' ? service.getSnapshot() : null;
    return snap && typeof snap === 'object' ? readChainProp(snap, 'state') : undefined;
  };

  function retire() {
    const previous = request.current; request.current = null;
    if (previous) abortControllerSafe(previous.controller);
  }
  useLayoutEffect(() => {
    mounted.current = true; retire(); setView(null);
    // Subscribe to selection invalidation as well as rendering it. A lock and
    // same-profile reopen can occur between renders; neither may retain counts.
    const stop = services?.subscribe(() => {
      if (owner.current !== services) return;
      if (currentState(services) !== 'unlocked' || services.selectionScope() !== scope || services.profileId !== profileId) {
        retire(); setView(null);
      }
    });
    return () => { mounted.current = false; stop?.(); retire(); };
  }, [services, scope, profileId, status.state]);

  const selected = (selection: Selection) => owner.current === selection.owner && selection.owner === services &&
    currentState(selection.owner) === 'unlocked' && selection.owner.selectionScope() === selection.scope &&
    selection.owner.profileId === selection.profileId;
  const visible = view && selected(view.selection) ? view : null;
  const busy = visible?.kind === 'pending';

  function preview() {
    // Own the first request before the disabled state renders. A retained handler
    // also cannot start an inspection for a newly selected profile.
    if (!mounted.current || request.current || !services || owner.current !== services ||
        currentState(services) !== 'unlocked' || services.selectionScope() !== scope ||
        profileId === null || services.profileId !== profileId) return;
    const selection: Selection = { owner: services, scope, profileId };
    let job: Request | null = null;
    const clearJob = () => { if (job !== null && request.current === job) request.current = null; };
    const isCurrentJob = () => job !== null && mounted.current && request.current === job && !isSignalAborted(job.signal) && selected(selection);
    try {
      if (!NativeAbortController) throw new NativeTypeError('AbortController is unavailable.');
      const controller = new NativeAbortController();
      const signal = readControllerSignal(controller);
      job = { selection, controller, signal };
      request.current = job;
      setView({ selection, kind: 'pending' });
      const outcome = services.planRetention(fnCall(nativeDateNow, NativeDate), signal);
      observePlanOutcome(
        outcome,
        result => {
          try {
            if (!isCurrentJob()) return;
            const ok = readOwnData(result, 'ok');
            if (ok === true) {
              const validated = parseValidatedPreview(readOwnData(result, 'value'));
              setView(validated ? { selection, kind: 'preview', counts: validated } : { selection, kind: 'error', code: 'PROTOCOL_ERROR' });
              return;
            }
            const errObj = readOwnData(result, 'error');
            const errCode = readOwnData(errObj, 'code');
            if (errCode === 'CANCELLED') {
              setView({ selection, kind: 'cancelled' });
            } else {
              setView({ selection, kind: 'error', code: typeof errCode === 'string' ? (errCode as RuntimeErrorCode) : 'PROTOCOL_ERROR' });
            }
          } finally {
            clearJob();
          }
        },
        () => {
          try {
            if (isCurrentJob()) setView({ selection, kind: 'error', code: 'PROTOCOL_ERROR' });
          } finally {
            clearJob();
          }
        },
      );
    } catch {
      try {
        if (job === null ? (mounted.current && selected(selection)) : isCurrentJob()) {
          setView({ selection, kind: 'error', code: 'PROTOCOL_ERROR' });
        }
      } finally {
        clearJob();
      }
    }
  }
  function cancel() {
    const job = request.current;
    retire();
    if (mounted.current) setView(job && selected(job.selection) ? { selection: job.selection, kind: 'cancelled' } : null);
  }

  let retentionSummaryText: string | null = null;
  if (visible?.kind === 'preview') {
    const vars = objectCreate(null) as { archive: number; reviewed: number; protected: number; revision: number };
    vars.archive = visible.counts.archive;
    vars.reviewed = visible.counts.reviewed;
    vars.protected = visible.counts.protected;
    vars.revision = visible.counts.revision;
    retentionSummaryText = message('shell', 'retentionCounts', vars);
  }

  return <section className="panel" aria-labelledby="retention-title" aria-busy={busy}>
    <h2 id="retention-title">{m.retentionTitle}</h2><p>{m.retentionHelp}</p>
    <p className="warning">{m.retentionUnavailable}</p><p className="helper">{m.retentionProtected}</p>
    <p className="helper">{m.retentionLimits}</p><p className="helper">{m.retentionRestoreWarning}</p>
    {!services ? <p role="status">{m.unavailable}</p> : status.state !== 'unlocked' || profileId === null ? <p role="status">{m.retentionLocked}</p> : null}
    <div className="actions">
      <button type="button" disabled={status.state !== 'unlocked' || !services || profileId === null || busy} onClick={() => { preview(); }}>{m.retentionPlan}</button>
      {busy ? <button type="button" onClick={cancel}>{m.retentionCancel}</button> : null}
    </div>
    {busy ? <p role="status">{m.retentionBusy}</p> : null}
    {visible?.kind === 'cancelled' ? <p className="notice" role="status">{m.retentionCancelled}</p> : null}
    {visible?.kind === 'error' ? <p className="notice error" role="alert">{errorMessage(visible.code)}</p> : null}
    {visible?.kind === 'preview' && retentionSummaryText !== null ? <div className="notice" role="status">
      <p>{retentionSummaryText}</p>
      <p className="helper">{m.retentionSnapshot}</p>
    </div> : null}
  </section>;
}
