import { useLayoutEffect, useRef, useState, type ReactElement } from 'react';
import type { AssetUpdateController, UpdateError, UpdateReview } from '../../../../packages/security/update-view.ts';
import { message, messageGroup } from './locale/runtime.ts';

const u = messageGroup('updates');
type Notice = { readonly kind: 'none' | 'untrusted' | 'stale' | 'unreachable' | 'cancelled' | 'accepted' | 'failed' | 'acceptFailed'; readonly code?: UpdateError } | null;
type Candidate = { readonly owner: AssetUpdateController; readonly epoch: number; readonly token: object; readonly review: UpdateReview };

function reason(code: UpdateError): string {
  switch (code) {
    case 'UNCONFIGURED': return u.unconfigured;
    case 'BACKUP_REQUIRED': return u.backupRequired;
    case 'BUSY': return u.busy;
    case 'POLICY_BLOCKED': case 'ROUTE_UNAVAILABLE': return u.routeBlocked;
    case 'SCHEMA_INCOMPATIBLE': return u.schemaBlocked;
    case 'STORAGE_UNAVAILABLE': case 'CONFLICT': return u.storageBlocked;
    case 'ORIGIN_UNSUPPORTED': case 'INVALID_ENDPOINT': return u.originBlocked;
    case 'MANIFEST_EXPIRED': case 'RELEASE_ROLLBACK': return u.stale;
    case 'CANCELLED': return u.cancelled;
    case 'TIMEOUT': case 'UNAVAILABLE': return u.unreachable;
    case 'LIMIT_EXCEEDED': return u.limitExceeded;
    default: return u.untrusted;
  }
}

/** Display-only projection. Destinations and asset paths are text, never navigation links. */
export function SignedUpdateReview({ review }: { readonly review: UpdateReview }) {
  const parsed = suParseReview(review);
  if (!parsed) return null;

  const field = (label: string, value: string | number) => <><dt>{label}</dt><dd><code className="exact"><bdi dir="ltr">{value}</bdi></code></dd></>;
  const assetNodes: ReactElement[] = [];
  for (let i = 0; i < parsed.assets.length; i++) {
    const asset = parsed.assets[i]!;
    suDefineProperty(
      assetNodes,
      i,
      suMakePlainDesc(
        <li key={`${i}-${asset.path}`}><dl className="terms">
          {field(u.assetPath, asset.path)}{field(u.assetBytes, asset.bytes)}{field(u.assetDigest, asset.sha256)}
        </dl></li>,
      ),
    );
  }
  const countVars = suObjectCreate(null) as { count: number };
  countVars.count = parsed.assets.length;
  return <div className="update-review">
    <h3>{u.reviewTitle}</h3>
    <h4>{u.currentTitle}</h4><dl className="terms">
      {field(u.sequence, parsed.curSeq)}{field(u.manifestDigest, parsed.curDigest)}{field(u.keyFingerprint, parsed.curKey)}
    </dl>
    <h4>{u.candidateTitle}</h4><dl className="terms">
      {field(u.releaseId, parsed.candRelease)}{field(u.sequence, parsed.candSeq)}
      {field(u.manifestDigest, parsed.candDigest)}{field(u.keyFingerprint, parsed.candKey)}
      {field(u.sourceCommit, parsed.candCommit)}{field(u.predecessor, parsed.candPred ?? u.noPredecessor)}
      {field(u.minSchema, parsed.minSchema)}{field(u.maxSchema, parsed.maxSchema)}{field(u.destination, parsed.destination)}
    </dl>
    <p>{u.changesAbsent}</p>
    {parsed.freshOrigin ? <p className="warning">{u.freshOrigin}</p> : null}
    <details><summary>{message('updates', 'assetsSummary', countVars)}</summary>
      <ul>{assetNodes}</ul>
    </details>
    <p className="warning">{u.recoveryRequired}</p><p>{u.disabled}</p>
  </div>;
}

/** Optional, exclusive UI consumer of an already-constructed controller. The owner
 * retains disposal and all trust, backup, wallet, transport and gesture authority.
 * A profile lock is not a UI cancellation signal: acceptance intentionally locks
 * its own selection, which the controller's exact runtime lease must authenticate. */
export function SignedUpdatePanel({ controller = null }: { readonly controller?: AssetUpdateController | null }) {
  const mounted = useRef(false), epoch = useRef(0), request = useRef<AbortController | null>(null);
  const owner = useRef(controller), candidate = useRef<Candidate | null>(null);
  owner.current = controller;
  const [review, setReview] = useState<Candidate | null>(null);
  const [busy, setBusy] = useState<'check' | 'accept' | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [consent, setConsent] = useState(false);

  const retire = () => {
    epoch.current++;
    const activeAbort = request.current;
    request.current = null;
    candidate.current = null;
    if (activeAbort) suAbortSafe(activeAbort);
    try { controller?.cancel(); } catch { /* Retirement never adopts a controller error as display copy. */ }
    setReview(null); setBusy(null); setConsent(false);
  };
  useLayoutEffect(() => {
    mounted.current = true; setReview(null); setBusy(null); setConsent(false); setNotice(null);
    const hide = () => {
      if (suDocumentVisibility() === 'hidden') { retire(); setNotice(suMakeNotice('cancelled')); }
    };
    const leave = () => { retire(); setNotice(suMakeNotice('cancelled')); };
    // The inert default has no request or candidate to retire. Do not claim a
    // Settings visibility listener until an actual controller is injected.
    const doc = suReadAmbientDocument();
    const win = suReadAmbientWindow();
    if (controller) {
      if (doc) suAddListener(doc, 'visibilitychange', hide);
      if (win) suAddListener(win, 'pagehide', leave);
    }
    return () => {
      mounted.current = false; epoch.current++;
      const activeAbort = request.current;
      request.current = null;
      candidate.current = null;
      if (activeAbort) suAbortSafe(activeAbort);
      try { controller?.cancel(); } catch { /* The injected owner retains disposal responsibility. */ }
      if (doc) suRemoveListener(doc, 'visibilitychange', hide);
      if (win) suRemoveListener(win, 'pagehide', leave);
    };
  }, [controller]);

  function run(kind: 'check' | 'accept') {
    if (!controller || !mounted.current || request.current || suDocumentVisibility() === 'hidden') return;
    const selected = candidate.current;
    if (kind === 'accept' && (!consent || !selected || selected.owner !== controller || selected.epoch !== epoch.current)) return;
    const captured = epoch.current;
    let abort: AbortController | null = null;
    let signal: AbortSignal | null = null;
    const clearRequest = () => {
      if (abort !== null && request.current === abort) {
        request.current = null;
        if (mounted.current && owner.current === controller && captured === epoch.current) setBusy(null);
      }
    };
    const current = () => abort !== null && signal !== null && mounted.current && owner.current === controller &&
      captured === epoch.current && request.current === abort && !suIsSignalAborted(signal) && suDocumentVisibility() !== 'hidden';
    const failCurrent = () => {
      if (abort === null) {
        if (mounted.current && owner.current === controller && captured === epoch.current && suDocumentVisibility() !== 'hidden') {
          setNotice(suMakeNotice(kind === 'accept' ? 'acceptFailed' : 'failed'));
        }
      } else if (current()) {
        setNotice(suMakeNotice(kind === 'accept' ? 'acceptFailed' : 'failed'));
      }
    };
    try {
      if (!suAbortController) throw new suTypeError('AbortController is unavailable.');
      const nextAbort = new suAbortController();
      const nextSignal = suReadControllerSignal(nextAbort);
      abort = nextAbort;
      signal = nextSignal;
      request.current = abort; candidate.current = null; setReview(null); setConsent(false); setNotice(null); setBusy(kind);
      if (kind === 'check') {
        const outcome = controller.checkForUpdate(signal);
        suObserveOutcome(
          outcome,
          result => {
            try {
              if (!current()) return;
              const rKind = suReadOwnData(result, 'kind');
              if (rKind === 'candidate') {
                const candToken = suReadOwnData(result, 'candidate');
                const candReview = suReadOwnData(result, 'review');
                if (candToken !== null && (typeof candToken === 'object' || typeof candToken === 'function') &&
                    suParseReview(candReview) !== null) {
                  const next: Candidate = { owner: controller, epoch: captured, token: candToken as object, review: candReview as UpdateReview };
                  candidate.current = next; setReview(next);
                  return;
                }
                setNotice(suMakeNotice('failed'));
                return;
              }
              if (rKind === 'none') {
                setNotice(suMakeNotice('none'));
                return;
              }
              const validatedKind = suValidateCheckNoticeKind(rKind);
              if (validatedKind !== null) {
                const rawReason = suReadOwnData(result, 'reason');
                setNotice(suMakeNotice(validatedKind, typeof rawReason === 'string' ? (rawReason as UpdateError) : undefined));
                return;
              }
              setNotice(suMakeNotice('failed'));
            } finally {
              clearRequest();
            }
          },
          () => {
            try { failCurrent(); }
            finally { clearRequest(); }
          },
        );
      } else {
        // This call occurs in the original click task, before awaiting anything.
        // Only the trusted controller's owner can attest a real user gesture.
        const outcome = controller.acceptUpdate(selected!.token, signal);
        suObserveOutcome(
          outcome,
          result => {
            try {
              if (!current()) return;
              const ok = suReadOwnData(result, 'ok');
              if (ok === true) {
                setNotice(suMakeNotice('accepted'));
                return;
              }
              const errObj = suReadOwnData(result, 'error');
              const errCode = suReadOwnData(errObj, 'code');
              setNotice(suMakeNotice('acceptFailed', typeof errCode === 'string' ? (errCode as UpdateError) : undefined));
            } finally {
              clearRequest();
            }
          },
          () => {
            try { failCurrent(); }
            finally { clearRequest(); }
          },
        );
      }
    } catch {
      try { failCurrent(); }
      finally { clearRequest(); }
    }
  }

  const visible = review?.owner === controller && review.epoch === epoch.current && candidate.current === review ? review.review : null;
  const noticeKind = notice !== null ? suReadOwnData(notice, 'kind') as NonNullable<Notice>['kind'] : null;
  const noticeCode = notice !== null ? suReadOwnData(notice, 'code') : undefined;
  const error = noticeKind !== null && suIsErrorNoticeKind(noticeKind);
  return <section className="plain-section" aria-labelledby="signed-update-title" aria-busy={busy !== null}>
    <h2 id="signed-update-title">{u.title}</h2><p>{u.intro}</p>
    {!controller ? <p role="status">{u.unconfigured}</p> : <p>{u.configuredScope}</p>}
    <div className="actions">
      <button type="button" disabled={!controller || busy !== null} onClick={() => { run('check'); }}>{u.check}</button>
      {busy || visible ? <button type="button" onClick={() => { retire(); setNotice(suMakeNotice('cancelled')); }}>{u.cancel}</button> : null}
      <a href="#/recovery">{u.backupAction}</a>
    </div>
    {busy ? <p role="status">{busy === 'check' ? u.checking : u.accepting}</p> : null}
    {noticeKind !== null ? <div className={error ? 'notice error' : 'notice'} role={error ? 'alert' : 'status'}>
      <p>{suNoticeCopy(noticeKind)}</p>{typeof noticeCode === 'string' ? <p>{reason(noticeCode as UpdateError)}</p> : null}
    </div> : null}
    {visible ? <>
      <SignedUpdateReview review={visible} />
      <label><input type="checkbox" checked={consent} onChange={event => setConsent(suReadCheckedChange(event))} />{u.consent}</label>
      <div className="actions"><button type="button" className="primary" disabled={!consent || busy !== null}
        onClick={event => { if (suIsTrustedClick(event)) run('accept'); }}>{u.accept}</button></div>
    </> : null}
  </section>;
}

// Keep all module-level intrinsic captures AFTER SignedUpdatePanel because
// apps/web/test/signed-update-ui.test.mjs slices this file starting at `type Notice =`.
const suCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const suArrayIsArray = Array.isArray;
const suIsSafeInteger = Number.isSafeInteger;
const suObjectCreate = Object.create;
const suDefineProperty = Object.defineProperty;
const suObjectFreeze = Object.freeze;
const suGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const suGetPrototypeOf = Object.getPrototypeOf;
const suHasOwn = Object.hasOwn;
const suIsExtensible = Object.isExtensible;
const suObjectPrototype = Object.prototype;
const suReflectDeleteProperty = Reflect.deleteProperty;
const suPromise = Promise;
const suPromiseProto = Promise.prototype;
const suPromiseThen = Promise.prototype.then;
const suTypeError = TypeError;
const suSymbolSpecies = Symbol.species;
const suSymbolToStringTag = Symbol.toStringTag;
const suOrigSpeciesGet = suGetOwnPropertyDescriptor(Promise, suSymbolSpecies)?.get ?? null;
const suMaxProtoDepth = 32;

const suHasBrowserWindow = typeof Window === 'function';
const suNativeDocument = typeof document === 'object' && document !== null ? (document as object) : null;
const suNativeWindow = typeof window === 'object' && window !== null ? (window as object) : null;
const suDocumentProto = typeof Document === 'function' ? Document.prototype : null;
const suNativeDocProto = suNativeDocument ? suGetPrototypeOf(suNativeDocument) : suDocumentProto;
const suEventTargetProto = typeof EventTarget === 'function' ? EventTarget.prototype : null;
const suNativeEventCtor = typeof Event === 'function' ? Event : null;
const suEventProto = suNativeEventCtor ? suNativeEventCtor.prototype : null;
const suInputProto = typeof HTMLInputElement === 'function' ? HTMLInputElement.prototype : null;
const suAbortController = typeof AbortController === 'function' ? AbortController : null;

interface ParsedUpdateAsset {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

interface ParsedUpdateReview {
  readonly curSeq: number;
  readonly curDigest: string;
  readonly curKey: string;
  readonly candRelease: string;
  readonly candSeq: number;
  readonly candDigest: string;
  readonly candKey: string;
  readonly candCommit: string;
  readonly candPred: string | null;
  readonly minSchema: number;
  readonly maxSchema: number;
  readonly destination: string;
  readonly freshOrigin: boolean;
  readonly assets: readonly ParsedUpdateAsset[];
}

function suCaptureGetter(start: object | null, prop: string): ((this: object) => unknown) | null {
  let cursor = start;
  for (let depth = 0; depth < suMaxProtoDepth && cursor !== null && cursor !== suObjectPrototype; depth++) {
    const parent = suGetPrototypeOf(cursor);
    if (depth > 0 && parent === null) break;
    const desc = suGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      return suHasOwn(desc, 'get') && typeof desc.get === 'function' ? (desc.get as (this: object) => unknown) : null;
    }
    cursor = parent;
  }
  return null;
}

function suCaptureMethod(start: object | null, prop: string): ((this: object, ...args: unknown[]) => unknown) | null {
  let cursor = start;
  for (let depth = 0; depth < suMaxProtoDepth && cursor !== null && cursor !== suObjectPrototype; depth++) {
    const parent = suGetPrototypeOf(cursor);
    if (depth > 0 && parent === null) break;
    const desc = suGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      return suHasOwn(desc, 'value') && typeof desc.value === 'function'
        ? (desc.value as (this: object, ...args: unknown[]) => unknown)
        : null;
    }
    cursor = parent;
  }
  return null;
}

function suIsOnProtoChain(target: object, proto: object | null): boolean {
  if (proto === null) return false;
  let cursor: object | null = target;
  for (let depth = 0; depth < suMaxProtoDepth && cursor !== null; depth++) {
    cursor = suGetPrototypeOf(cursor);
    if (cursor === proto) return true;
  }
  return false;
}

function suReadOwnData(target: unknown, key: PropertyKey): unknown {
  if (!target || typeof target !== 'object') return undefined;
  try {
    const desc = suGetOwnPropertyDescriptor(target, key);
    return desc && suHasOwn(desc, 'value') ? desc.value : undefined;
  } catch {
    return undefined;
  }
}

function suReadChainProp(target: object, prop: string): unknown {
  let cursor: object | null = target;
  for (let depth = 0; depth < suMaxProtoDepth && cursor !== null && cursor !== suObjectPrototype; depth++) {
    const parent = suGetPrototypeOf(cursor);
    if (depth > 0 && parent === null) break;
    const desc = suGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      if (suHasOwn(desc, 'value')) return desc.value;
      if (suHasOwn(desc, 'get') && typeof desc.get === 'function') {
        return suCall(desc.get as (this: object) => unknown, target);
      }
      return undefined;
    }
    cursor = parent;
  }
  return undefined;
}

function suMakeDesc(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = suObjectCreate(null) as { value: unknown; writable: boolean; enumerable: boolean; configurable: boolean };
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc as PropertyDescriptor;
}

function suMakePlainDesc(value: unknown): PropertyDescriptor {
  return suMakeDesc(value, true, true, true);
}

function suNormalizeNonNegSafeInt(v: unknown): number | null {
  if (typeof v !== 'number' || !suIsSafeInteger(v) || v < 0) return null;
  return v === 0 ? 0 : v;
}

function suMakeNotice(kind: NonNullable<Notice>['kind'], code?: UpdateError): NonNullable<Notice> {
  const out = suObjectCreate(null) as { kind: NonNullable<Notice>['kind']; code?: UpdateError };
  out.kind = kind;
  if (code !== undefined) out.code = code;
  return suObjectFreeze(out);
}

function suParseReview(review: unknown): ParsedUpdateReview | null {
  const current = suReadOwnData(review, 'current');
  const candidate = suReadOwnData(review, 'candidate');
  const minSchema = suNormalizeNonNegSafeInt(suReadOwnData(review, 'minStorageSchema'));
  const maxSchema = suNormalizeNonNegSafeInt(suReadOwnData(review, 'maxStorageSchema'));
  const destination = suReadOwnData(review, 'destination');
  const freshOrigin = suReadOwnData(review, 'freshOriginAcceptedState');
  const rawAssets = suReadOwnData(review, 'assets');

  const curSeq = suNormalizeNonNegSafeInt(suReadOwnData(current, 'sequence'));
  const curDigest = suReadOwnData(current, 'manifestSha256');
  const curKey = suReadOwnData(current, 'keyId');

  const candRelease = suReadOwnData(candidate, 'releaseId');
  const candSeq = suNormalizeNonNegSafeInt(suReadOwnData(candidate, 'sequence'));
  const candDigest = suReadOwnData(candidate, 'manifestSha256');
  const candKey = suReadOwnData(candidate, 'keyId');
  const candCommit = suReadOwnData(candidate, 'sourceCommit');
  const candPred = suReadOwnData(candidate, 'predecessorDigest');

  if (
    curSeq === null || typeof curDigest !== 'string' || typeof curKey !== 'string' ||
    typeof candRelease !== 'string' || candSeq === null || typeof candDigest !== 'string' ||
    typeof candKey !== 'string' || typeof candCommit !== 'string' ||
    (candPred !== null && candPred !== undefined && typeof candPred !== 'string') ||
    minSchema === null || maxSchema === null || typeof destination !== 'string' ||
    !suArrayIsArray(rawAssets)
  ) {
    return null;
  }

  const assets: ParsedUpdateAsset[] = [];
  let assetCount = 0;
  for (let i = 0; i < rawAssets.length; i++) {
    const asset = suReadOwnData(rawAssets, i);
    const assetPath = suReadOwnData(asset, 'path');
    const assetBytes = suNormalizeNonNegSafeInt(suReadOwnData(asset, 'bytes'));
    const assetDigest = suReadOwnData(asset, 'sha256');
    if (typeof assetPath !== 'string' || assetBytes === null || typeof assetDigest !== 'string') continue;
    const item = suObjectCreate(null) as { path: string; bytes: number; sha256: string };
    item.path = assetPath;
    item.bytes = assetBytes;
    item.sha256 = assetDigest;
    suDefineProperty(assets, assetCount++, suMakePlainDesc(suObjectFreeze(item)));
  }

  const parsed = suObjectCreate(null) as {
    curSeq: number; curDigest: string; curKey: string;
    candRelease: string; candSeq: number; candDigest: string; candKey: string;
    candCommit: string; candPred: string | null; minSchema: number; maxSchema: number;
    destination: string; freshOrigin: boolean; assets: readonly ParsedUpdateAsset[];
  };
  parsed.curSeq = curSeq;
  parsed.curDigest = curDigest;
  parsed.curKey = curKey;
  parsed.candRelease = candRelease;
  parsed.candSeq = candSeq;
  parsed.candDigest = candDigest;
  parsed.candKey = candKey;
  parsed.candCommit = candCommit;
  parsed.candPred = typeof candPred === 'string' ? candPred : null;
  parsed.minSchema = minSchema;
  parsed.maxSchema = maxSchema;
  parsed.destination = destination;
  parsed.freshOrigin = freshOrigin === true;
  parsed.assets = suObjectFreeze(assets);
  return suObjectFreeze(parsed);
}

const suDocVisibilityGet = suCaptureGetter(suNativeDocProto, 'visibilityState') ?? suCaptureGetter(suDocumentProto, 'visibilityState');
const suEventTargetAdd = suCaptureMethod(suEventTargetProto, 'addEventListener');
const suEventTargetRemove = suCaptureMethod(suEventTargetProto, 'removeEventListener');
const suEventCurrentTargetGet = suCaptureGetter(suEventProto, 'currentTarget');
const suInputCheckedGet = suCaptureGetter(suInputProto, 'checked');
// Capture WHATWG DOM [LegacyUnforgeable] own non-configurable Event.isTrusted getter (or prototype getter when present).
const suEventIsTrustedGet: ((this: object) => unknown) | null = (() => {
  const fromProto = suCaptureGetter(suEventProto, 'isTrusted');
  if (fromProto) return fromProto;
  if (!suNativeEventCtor) return null;
  try {
    const probe = new suNativeEventCtor('probe');
    const desc = suGetOwnPropertyDescriptor(probe, 'isTrusted');
    if (desc && desc.configurable === false && suHasOwn(desc, 'get') && typeof desc.get === 'function') {
      return desc.get as (this: object) => unknown;
    }
  } catch { /* ignore */ }
  return null;
})();
const suAbortControllerAbort = suAbortController ? suCaptureMethod(suAbortController.prototype, 'abort') : null;
const suAbortControllerSignalGet = suAbortController ? suCaptureGetter(suAbortController.prototype, 'signal') : null;
const suAbortSignalProto: object | null = (() => {
  if (typeof AbortSignal === 'function') return AbortSignal.prototype;
  if (!suAbortController) return null;
  try {
    const probe = new suAbortController();
    const sig = suAbortControllerSignalGet ? suCall(suAbortControllerSignalGet, probe) : suReadChainProp(probe, 'signal');
    return sig && typeof sig === 'object' ? suGetPrototypeOf(sig) : null;
  } catch {
    return null;
  }
})();
const suAbortSignalAbortedGet = suCaptureGetter(suAbortSignalProto, 'aborted');

function suReadAmbientDocument(): object | null {
  if (suNativeDocument !== null) return suNativeDocument;
  try {
    const d = suReadChainProp(globalThis, 'document');
    return typeof d === 'object' && d !== null ? (d as object) : null;
  } catch {
    return null;
  }
}

function suReadAmbientWindow(): object | null {
  if (suNativeWindow !== null) return suNativeWindow;
  try {
    const w = suReadChainProp(globalThis, 'window');
    return typeof w === 'object' && w !== null ? (w as object) : null;
  } catch {
    return null;
  }
}

function suDocumentVisibility(): unknown {
  const doc = suReadAmbientDocument();
  if (!doc) return undefined;
  try {
    if (suDocVisibilityGet && (suHasBrowserWindow || suIsOnProtoChain(doc, suDocumentProto) || suIsOnProtoChain(doc, suNativeDocProto))) {
      const nativeVal = suCall(suDocVisibilityGet, doc);
      if (nativeVal !== 'visible') return nativeVal;
      const ownVal = suReadOwnData(doc, 'visibilityState');
      if (typeof ownVal === 'string' && ownVal !== 'visible') return ownVal;
      return nativeVal;
    }
    if (suHasBrowserWindow) return 'hidden';
    return suReadChainProp(doc, 'visibilityState');
  } catch {
    return 'hidden';
  }
}

function suAddListener(target: object, type: string, listener: () => void): void {
  try {
    if (suEventTargetAdd && (suHasBrowserWindow || suIsOnProtoChain(target, suEventTargetProto))) {
      suCall(suEventTargetAdd, target, type, listener);
      return;
    }
    if (suHasBrowserWindow) return;
    const fn = suReadChainProp(target, 'addEventListener');
    if (typeof fn === 'function') suCall(fn as (this: object, t: string, cb: () => void) => void, target, type, listener);
  } catch { /* ignore */ }
}

function suRemoveListener(target: object, type: string, listener: () => void): void {
  try {
    if (suEventTargetRemove && (suHasBrowserWindow || suIsOnProtoChain(target, suEventTargetProto))) {
      suCall(suEventTargetRemove, target, type, listener);
      return;
    }
    if (suHasBrowserWindow) return;
    const fn = suReadChainProp(target, 'removeEventListener');
    if (typeof fn === 'function') suCall(fn as (this: object, t: string, cb: () => void) => void, target, type, listener);
  } catch { /* ignore */ }
}

function suReadTrustedFromDomEvent(domEv: object): boolean {
  if (!suIsOnProtoChain(domEv, suEventProto)) return false;
  if (suEventIsTrustedGet) {
    try { return suCall(suEventIsTrustedGet, domEv) === true; }
    catch { return false; }
  }
  const ownDesc = suGetOwnPropertyDescriptor(domEv, 'isTrusted');
  if (ownDesc && ownDesc.configurable === false && suHasOwn(ownDesc, 'get') && typeof ownDesc.get === 'function') {
    try { return suCall(ownDesc.get as (this: object) => unknown, domEv) === true; }
    catch { return false; }
  }
  return false;
}

function suIsTrustedClick(event: unknown): boolean {
  if (!event || typeof event !== 'object') return false;
  try {
    if (suIsOnProtoChain(event, suEventProto)) {
      return suReadTrustedFromDomEvent(event);
    }
    const nativeEv = suReadOwnData(event, 'nativeEvent');
    if (nativeEv && typeof nativeEv === 'object' && suIsOnProtoChain(nativeEv, suEventProto)) {
      return suReadTrustedFromDomEvent(nativeEv);
    }
    if (suHasBrowserWindow) return false;
    return suReadOwnData(event, 'isTrusted') === true;
  } catch {
    return false;
  }
}

function suReadCheckedChange(event: unknown): boolean {
  if (!event || typeof event !== 'object') return false;
  try {
    const target = suEventCurrentTargetGet && suIsOnProtoChain(event, suEventProto)
      ? suCall(suEventCurrentTargetGet, event)
      : suReadOwnData(event, 'currentTarget');
    if (!target || typeof target !== 'object') return false;
    if (suInputCheckedGet && (suHasBrowserWindow || suIsOnProtoChain(target, suInputProto))) {
      if (!suIsOnProtoChain(target, suInputProto)) return false;
      return suCall(suInputCheckedGet, target) === true;
    }
    if (suHasBrowserWindow) return false;
    return suReadOwnData(target, 'checked') === true;
  } catch {
    return false;
  }
}

function suReadControllerSignal(controller: AbortController): AbortSignal {
  const sig = suAbortControllerSignalGet ? suCall(suAbortControllerSignalGet, controller) : suReadChainProp(controller, 'signal');
  if (!sig || typeof sig !== 'object') throw new suTypeError('AbortController signal is unavailable.');
  return sig as AbortSignal;
}

function suAbortSafe(controller: AbortController): void {
  try {
    if (suAbortControllerAbort) {
      suCall(suAbortControllerAbort, controller);
      return;
    }
    const fn = suReadChainProp(controller, 'abort');
    if (typeof fn === 'function') suCall(fn as (this: object) => unknown, controller);
  } catch { /* ignore */ }
}

function suIsSignalAborted(signal: AbortSignal): boolean {
  try {
    if (suAbortSignalAbortedGet) return suCall(suAbortSignalAbortedGet, signal) === true;
    return suReadChainProp(signal, 'aborted') === true;
  } catch {
    return true;
  }
}

function suIsSpeciesIntact(): boolean {
  try {
    const desc = suGetOwnPropertyDescriptor(suPromise, suSymbolSpecies);
    return !!desc && !suHasOwn(desc, 'value') && suHasOwn(desc, 'get') && desc.get === suOrigSpeciesGet;
  } catch {
    return false;
  }
}

function suIsPromiseProtoCtorIntact(): boolean {
  try {
    const desc = suGetOwnPropertyDescriptor(suPromiseProto, 'constructor');
    return !!desc && suHasOwn(desc, 'value') && desc.value === suPromise;
  } catch {
    return false;
  }
}

function suIsCrossRealmPromiseProto(proto: object): boolean {
  try {
    const parent = suGetPrototypeOf(proto);
    if (parent === null || parent === suObjectPrototype || parent === suPromiseProto || suGetPrototypeOf(parent) !== null) return false;
    const tagDesc = suGetOwnPropertyDescriptor(proto, suSymbolToStringTag);
    return !!tagDesc && suHasOwn(tagDesc, 'value') && tagDesc.value === 'Promise';
  } catch {
    return false;
  }
}

function suObserveOutcome(value: unknown, onOk: (resolved: unknown) => void, onErr: () => void): void {
  let settled = false;
  const safeOk = (resolved: unknown) => {
    if (settled) return;
    settled = true;
    try { onOk(resolved); } catch { /* ignore */ }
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
  try { proto = suGetPrototypeOf(value); } catch { safeErr(); return; }
  if (proto === suPromiseProto) {
    let ownCtorDesc: PropertyDescriptor | undefined;
    try { ownCtorDesc = suGetOwnPropertyDescriptor(value, 'constructor'); } catch { safeErr(); return; }
    if (ownCtorDesc === undefined && suIsPromiseProtoCtorIntact() && suIsSpeciesIntact()) {
      try { suCall(suPromiseThen, value as Promise<unknown>, safeOk, safeErr); return; } catch { safeErr(); return; }
    }
    if (ownCtorDesc !== undefined && suHasOwn(ownCtorDesc, 'value') && ownCtorDesc.value === suPromise && suIsSpeciesIntact()) {
      try { suCall(suPromiseThen, value as Promise<unknown>, safeOk, safeErr); return; } catch { safeErr(); return; }
    }
    if (ownCtorDesc === undefined) {
      let extensible = false;
      try { extensible = suIsExtensible(value); } catch { extensible = false; }
      if (extensible) {
        try {
          suDefineProperty(value, 'constructor', suMakeDesc(undefined, true, false, true));
          try { suCall(suPromiseThen, value as Promise<unknown>, safeOk, safeErr); return; }
          finally { suReflectDeleteProperty(value, 'constructor'); }
        } catch { safeErr(); return; }
      }
    }
    safeErr();
    return;
  }
  if (proto !== null && suIsCrossRealmPromiseProto(proto)) {
    let ownCtorDesc: PropertyDescriptor | undefined;
    let extensible = false;
    try {
      ownCtorDesc = suGetOwnPropertyDescriptor(value, 'constructor');
      extensible = suIsExtensible(value);
    } catch { safeErr(); return; }
    if (ownCtorDesc === undefined && extensible) {
      try {
        suDefineProperty(value, 'constructor', suMakeDesc(undefined, true, false, true));
        try { suCall(suPromiseThen, value as Promise<unknown>, safeOk, safeErr); return; }
        finally { suReflectDeleteProperty(value, 'constructor'); }
      } catch { safeErr(); return; }
    }
    safeErr();
    return;
  }
  safeErr();
}

function suValidateCheckNoticeKind(kind: unknown): 'untrusted' | 'stale' | 'unreachable' | 'cancelled' | 'failed' | null {
  switch (kind) {
    case 'untrusted':
    case 'stale':
    case 'unreachable':
    case 'cancelled':
    case 'failed':
      return kind;
    default:
      return null;
  }
}

function suIsErrorNoticeKind(kind: NonNullable<Notice>['kind']): boolean {
  switch (kind) {
    case 'untrusted':
    case 'stale':
    case 'unreachable':
    case 'failed':
    case 'acceptFailed':
      return true;
    default:
      return false;
  }
}

function suNoticeCopy(kind: NonNullable<Notice>['kind']): string {
  switch (kind) {
    case 'none': return u.none;
    case 'untrusted': return u.untrusted;
    case 'stale': return u.stale;
    case 'unreachable': return u.unreachable;
    case 'cancelled': return u.cancelled;
    case 'accepted': return u.accepted;
    case 'acceptFailed': return u.acceptFailed;
    case 'failed': return u.failed;
  }
}
