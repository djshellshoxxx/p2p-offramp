import { useLayoutEffect, useState } from 'react';
import { createScreenCounts, type ScreenCategory, type ScreenCountsController } from '../analytics/screen-counts.ts';

/** Retire before paint on selection changes; StrictMode replay gets a fresh off session. */
export function useScreenCounts(owner: object | null, scope: number, category: ScreenCategory | null): ScreenCountsController {
  const [session, setSession] = useState(createScreenCounts);
  const [visibilityRevision, setVisibilityRevision] = useState(0);
  useLayoutEffect(() => {
    if (session.controller.getSnapshot().retired) { setSession(createScreenCounts()); return; }
    const doc = uscReadAmbientDocument();
    const win = uscReadAmbientWindow();
    const visibility = () => {
      if (!uscIsDocumentVisible(doc)) session.observer.commit(null, false);
      setVisibilityRevision(value => value + 1);
    };
    const hide = () => session.observer.retire();
    const show = (event: PageTransitionEvent) => {
      if (uscIsEventPersisted(event)) { session.observer.retire(); setSession(createScreenCounts()); }
    };
    let docBound = false;
    let hideBound = false;
    let showBound = false;
    try {
      uscBindListener(doc, 'visibilitychange', visibility); docBound = true;
      uscBindListener(win, 'pagehide', hide); hideBound = true;
      uscBindListener(win, 'pageshow', show as (event: Event) => void); showBound = true;
    } catch {
      if (showBound) { try { uscUnbindListener(win, 'pageshow', show as (event: Event) => void); } catch { /* ignore */ } }
      if (hideBound) { try { uscUnbindListener(win, 'pagehide', hide); } catch { /* ignore */ } }
      if (docBound) { try { uscUnbindListener(doc, 'visibilitychange', visibility); } catch { /* ignore */ } }
      session.observer.retire();
      return;
    }
    return () => {
      try { uscUnbindListener(doc, 'visibilitychange', visibility); } catch { /* ignore */ }
      try { uscUnbindListener(win, 'pagehide', hide); } catch { /* ignore */ }
      try { uscUnbindListener(win, 'pageshow', show as (event: Event) => void); } catch { /* ignore */ }
      session.observer.retire();
    };
  }, [session, owner, scope]);
  useLayoutEffect(() => {
    session.observer.commit(category, uscIsDocumentVisible(uscReadAmbientDocument()));
  }, [session, category, visibilityRevision]);
  return session.controller;
}

// Keep internal WebIDL/intrinsic captures below `export function useScreenCounts` so source-slicing
// harnesses (`app-shell-locale.test.mjs`) evaluate the complete helper set without identifier clashes.
const uscFnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const uscGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const uscGetPrototypeOf = Object.getPrototypeOf;
const uscHasOwn = Object.hasOwn;
const uscObjectPrototype = Object.prototype;
const USC_MAX_PROTO_DEPTH = 32;

const uscNativeWindow = typeof window === 'object' && window !== null ? window : null;
const uscNativeDocument = typeof document === 'object' && document !== null ? document : null;
const uscHasBrowserWindow = typeof Window === 'function';
const uscHasBrowserDocument = typeof Document === 'function';
const uscHasBrowserPageTransitionEvent = typeof PageTransitionEvent === 'function';
const uscEventTargetProto = typeof EventTarget === 'function' ? EventTarget.prototype : null;

function uscCaptureGetterOnChain(start: object | null, prop: string): ((this: object) => unknown) | null {
  let cursor = start;
  for (let depth = 0; depth < USC_MAX_PROTO_DEPTH && cursor !== null && cursor !== uscObjectPrototype; depth++) {
    const desc = uscGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      return uscHasOwn(desc, 'get') && typeof desc.get === 'function'
        ? (desc.get as (this: object) => unknown)
        : null;
    }
    cursor = uscGetPrototypeOf(cursor);
  }
  return null;
}

function uscCaptureMethodOnChain(start: object | null, prop: string): ((this: object, ...args: unknown[]) => unknown) | null {
  let cursor = start;
  for (let depth = 0; depth < USC_MAX_PROTO_DEPTH && cursor !== null && cursor !== uscObjectPrototype; depth++) {
    const desc = uscGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      return uscHasOwn(desc, 'value') && typeof desc.value === 'function'
        ? (desc.value as (this: object, ...args: unknown[]) => unknown)
        : null;
    }
    cursor = uscGetPrototypeOf(cursor);
  }
  return null;
}

const uscAddEventListener = uscCaptureMethodOnChain(uscEventTargetProto, 'addEventListener');
const uscRemoveEventListener = uscCaptureMethodOnChain(uscEventTargetProto, 'removeEventListener');
const uscDocVisibilityStateGet = uscHasBrowserDocument ? uscCaptureGetterOnChain(Document.prototype, 'visibilityState') : null;
const uscPageTransitionPersistedGet = uscHasBrowserPageTransitionEvent
  ? uscCaptureGetterOnChain(PageTransitionEvent.prototype, 'persisted')
  : null;

function uscIsOnProtoChain(target: object, proto: object | null): boolean {
  if (proto === null) return false;
  let cursor: object | null = target;
  for (let depth = 0; depth < USC_MAX_PROTO_DEPTH && cursor !== null; depth++) {
    cursor = uscGetPrototypeOf(cursor);
    if (cursor === proto) return true;
  }
  return false;
}

function uscReadChainProp(target: object, prop: string): unknown {
  let cursor: object | null = target;
  for (let depth = 0; depth < USC_MAX_PROTO_DEPTH && cursor !== null && cursor !== uscObjectPrototype; depth++) {
    const desc = uscGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      if (uscHasOwn(desc, 'value')) return desc.value;
      if (uscHasOwn(desc, 'get') && typeof desc.get === 'function') {
        return uscFnCall(desc.get as (this: object) => unknown, target);
      }
      return undefined;
    }
    cursor = uscGetPrototypeOf(cursor);
  }
  return undefined;
}

function uscReadAmbientWindow(): object | null {
  if (uscNativeWindow !== null) return uscNativeWindow;
  try {
    const candidate = uscReadChainProp(globalThis, 'window');
    return typeof candidate === 'object' && candidate !== null ? (candidate as object) : null;
  } catch {
    return null;
  }
}

function uscReadAmbientDocument(): object | null {
  if (uscNativeDocument !== null) return uscNativeDocument;
  try {
    const candidate = uscReadChainProp(globalThis, 'document');
    return typeof candidate === 'object' && candidate !== null ? (candidate as object) : null;
  } catch {
    return null;
  }
}

function uscIsDocumentVisible(doc: object | null): boolean {
  if (!doc) return false;
  if (uscDocVisibilityStateGet) {
    try { return uscFnCall(uscDocVisibilityStateGet, doc) === 'visible'; } catch { return false; }
  }
  if (uscHasBrowserDocument) return false;
  try { return uscReadChainProp(doc, 'visibilityState') === 'visible'; } catch { return false; }
}

function uscIsEventPersisted(event: unknown): boolean {
  if (!event || typeof event !== 'object') return false;
  if (uscPageTransitionPersistedGet) {
    try { return uscFnCall(uscPageTransitionPersistedGet, event) === true; } catch { return false; }
  }
  if (uscHasBrowserPageTransitionEvent) return false;
  try { return uscReadChainProp(event, 'persisted') === true; } catch { return false; }
}

const uscTypeError = TypeError;

function uscBindListener(target: object | null, type: string, listener: (event: Event) => void): void {
  if (!target) return;
  if (uscAddEventListener && (uscHasBrowserWindow || uscIsOnProtoChain(target, uscEventTargetProto))) {
    uscFnCall(uscAddEventListener, target, type, listener);
    return;
  }
  if (uscHasBrowserWindow) throw new uscTypeError('EventTarget addEventListener is unavailable.');
  const fn = uscReadChainProp(target, 'addEventListener');
  if (typeof fn !== 'function') throw new uscTypeError('EventTarget addEventListener is unavailable.');
  uscFnCall(fn as (this: object, ...args: unknown[]) => unknown, target, type, listener);
}

function uscUnbindListener(target: object | null, type: string, listener: (event: Event) => void): void {
  if (!target) return;
  if (uscRemoveEventListener && (uscHasBrowserWindow || uscIsOnProtoChain(target, uscEventTargetProto))) {
    uscFnCall(uscRemoveEventListener, target, type, listener);
    return;
  }
  if (uscHasBrowserWindow) return;
  const fn = uscReadChainProp(target, 'removeEventListener');
  if (typeof fn === 'function') uscFnCall(fn as (this: object, ...args: unknown[]) => unknown, target, type, listener);
}
