import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { messages as m } from './messages.ts';

const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const NativePromise = Promise;
const NativeSet = Set;
const NativeTypeError = TypeError;
const setAdd = Set.prototype.add;
const setDelete = Set.prototype.delete;
const setHas = Set.prototype.has;
const setValues = Set.prototype.values;
const setIteratorNext = Object.getPrototypeOf(new NativeSet().values()).next as (this: IterableIterator<() => void>) => IteratorResult<() => void>;
const promiseProto = Promise.prototype;
const promiseThen = Promise.prototype.then;
const symbolSpecies = Symbol.species;
const symbolToStringTag = Symbol.toStringTag;
const origSpeciesGet = Object.getOwnPropertyDescriptor(Promise, symbolSpecies)?.get ?? null;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIsExtensible = Object.isExtensible;
const objectPrototype = Object.prototype;
const reflectDeleteProperty = Reflect.deleteProperty;
const MAX_PROTO_DEPTH = 32;

const hasBrowserWindow = typeof Window === 'function';
const NativeNavigator = hasBrowserWindow && typeof navigator === 'object' && navigator !== null ? navigator : null;
const navigatorOwnClipboardDesc =
  NativeNavigator !== null ? objectGetOwnPropertyDescriptor(NativeNavigator, 'clipboard') : undefined;
const navigatorOwnClipboardDataAtLoad =
  navigatorOwnClipboardDesc !== undefined && objectHasOwn(navigatorOwnClipboardDesc, 'value');
const hasBrowserNavigator = hasBrowserWindow && typeof Navigator === 'function';
const clipboardProto = typeof Clipboard === 'function' ? Clipboard.prototype : null;
const hasBrowserClipboard = clipboardProto !== null;
const htmlInputProto = typeof HTMLInputElement === 'function' ? HTMLInputElement.prototype : null;
const hasBrowserHtmlInput = htmlInputProto !== null;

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

function isOnProtoChain(target: object, proto: object | null): boolean {
  if (proto === null) return false;
  let cursor: object | null = target;
  for (let depth = 0; depth < MAX_PROTO_DEPTH && cursor !== null; depth++) {
    cursor = objectGetPrototypeOf(cursor);
    if (cursor === proto) return true;
  }
  return false;
}

// Capture prototype or own accessor getters/methods ONLY — never invoke navigator.clipboard at module load.
const navigatorClipboardGet: ((this: object) => unknown) | null = (() => {
  if (!hasBrowserNavigator || navigatorOwnClipboardDataAtLoad) return null;
  if (
    navigatorOwnClipboardDesc !== undefined &&
    objectHasOwn(navigatorOwnClipboardDesc, 'get') &&
    typeof navigatorOwnClipboardDesc.get === 'function'
  ) {
    return navigatorOwnClipboardDesc.get as (this: object) => unknown;
  }
  return captureGetterOnChain(Navigator.prototype, 'clipboard');
})();
const clipboardWriteText = clipboardProto ? captureMethodOnChain(clipboardProto, 'writeText') : null;
const htmlInputSelect = htmlInputProto ? captureMethodOnChain(htmlInputProto, 'select') : null;

function makeDesc(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = objectCreate(null) as { value: unknown; writable: boolean; enumerable: boolean; configurable: boolean };
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc as PropertyDescriptor;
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

function readAmbientNavigator(): object | null {
  if (NativeNavigator !== null) return NativeNavigator;
  try {
    const nav = readChainProp(globalThis, 'navigator');
    return typeof nav === 'object' && nav !== null ? (nav as object) : null;
  } catch {
    return null;
  }
}

function readClipboard(nav: object): object | null {
  if (navigatorClipboardGet) {
    const clip = fnCall(navigatorClipboardGet, nav);
    return typeof clip === 'object' && clip !== null ? (clip as object) : null;
  }
  if (hasBrowserNavigator && !navigatorOwnClipboardDataAtLoad) return null;
  const clip = readChainProp(nav, 'clipboard');
  return typeof clip === 'object' && clip !== null ? (clip as object) : null;
}

function invokeWriteText(clipboard: object, text: string): unknown {
  if (clipboardWriteText && isOnProtoChain(clipboard, clipboardProto)) {
    return fnCall(clipboardWriteText, clipboard, text);
  }
  if (hasBrowserClipboard && !navigatorOwnClipboardDataAtLoad) {
    throw new NativeTypeError('Clipboard writeText is unavailable.');
  }
  const fn = readChainProp(clipboard, 'writeText');
  if (typeof fn !== 'function') throw new NativeTypeError('Clipboard writeText is unavailable.');
  return fnCall(fn as (this: object, value: string) => unknown, clipboard, text);
}

function selectInputElement(input: unknown): void {
  if (!input || typeof input !== 'object') return;
  try {
    if (htmlInputSelect && isOnProtoChain(input, htmlInputProto)) {
      fnCall(htmlInputSelect, input);
      return;
    }
    if (hasBrowserHtmlInput) return;
    const fn = readChainProp(input, 'select');
    if (typeof fn === 'function') fnCall(fn as (this: object) => unknown, input);
  } catch { /* ignore */ }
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
    const thenDesc = objectGetOwnPropertyDescriptor(proto, 'then');
    return !!tagDesc && objectHasOwn(tagDesc, 'value') && tagDesc.value === 'Promise' &&
      !!thenDesc && objectHasOwn(thenDesc, 'value') && typeof thenDesc.value === 'function';
  } catch {
    return false;
  }
}

function observeWriteOutcome(value: unknown, onOk: () => void, onErr: () => void): void {
  let settled = false;
  const safeOk = () => {
    if (settled) return;
    settled = true;
    try { onOk(); } catch { /* ignore */ }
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
  try {
    proto = objectGetPrototypeOf(value);
  } catch {
    safeErr();
    return;
  }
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

// The current page owns the physical clipboard promise. Changing routes or
// mounting another view cannot cancel it or release admission before it settles.
let clipboardPending = false;
const clipboardListeners = new NativeSet<() => void>();
const clipboardSnapshot = () => clipboardPending;
const clipboardServerSnapshot = () => false;
const subscribeClipboard = (listener: () => void) => {
  fnCall(setAdd, clipboardListeners, listener);
  return () => { fnCall(setDelete, clipboardListeners, listener); };
};
function publishClipboardPending(value: boolean) {
  clipboardPending = value;
  const snapshot: (() => void)[] = [];
  let count = 0;
  const iter = fnCall(setValues, clipboardListeners);
  for (;;) {
    const step = fnCall(setIteratorNext, iter);
    if (step.done) break;
    objectDefineProperty(snapshot, count++, makeDesc(step.value, true, true, true));
  }
  for (let i = 0; i < count; i++) {
    const listener = snapshot[i]!;
    if (!fnCall(setHas, clipboardListeners, listener)) continue;
    try { listener(); } catch { /* A view cannot release or strand physical admission. */ }
  }
}

/** Display-only address supplied by the composition root; clipboard use requires this button. */
export function GenericAppShare({ appLink }: { readonly appLink: string | null }) {
  const resolvedLink = typeof appLink === 'string' && appLink.length > 0 ? appLink : null;
  const owner = useMemo(() => ({ appLink: resolvedLink }), [resolvedLink]);
  const currentOwner = useRef(owner); currentOwner.current = owner;
  const mounted = useRef(false), sequence = useRef(0);
  const busy = useSyncExternalStore(subscribeClipboard, clipboardSnapshot, clipboardServerSnapshot);
  const [notice, setNotice] = useState<{ readonly owner: typeof owner; readonly sequence: number; readonly kind: 'copied' | 'manual' } | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; sequence.current++; };
  }, []);

  function copy() {
    if (!mounted.current || !resolvedLink || clipboardPending) return;
    const attempt = ++sequence.current, clickedOwner = owner;
    setNotice(null); publishClipboardPending(true);
    let finalized = false;
    const finish = (kind: 'copied' | 'manual') => {
      if (finalized) return;
      finalized = true;
      publishClipboardPending(false);
      if (mounted.current && currentOwner.current === clickedOwner && sequence.current === attempt) {
        setNotice({ owner: clickedOwner, sequence: attempt, kind });
      }
    };
    try {
      if (!mounted.current || currentOwner.current !== clickedOwner || sequence.current !== attempt) {
        finish('manual');
        return;
      }
      const nav = readAmbientNavigator();
      const clipboard = nav ? readClipboard(nav) : null;
      if (!clipboard) {
        finish('manual');
        return;
      }
      const outcome = invokeWriteText(clipboard, resolvedLink);
      observeWriteOutcome(outcome, () => finish('copied'), () => finish('manual'));
    } catch {
      /* A fixed manual fallback never reflects browser/private exception text. */
      finish('manual');
    }
  }

  const feedback = notice?.owner === owner && notice.sequence === sequence.current ? notice.kind : null;
  return <section className="plain-section" aria-labelledby="generic-app-share-title">
    <h2 id="generic-app-share-title">{m.shareAppTitle}</h2>
    <p id="generic-app-share-help">{m.shareAppHelp}</p>
    {resolvedLink === null ? <p role="status">{m.shareAppUnavailable}</p> : <>
      <label htmlFor="generic-app-url">{m.shareAppUrl}</label>
      <input id="generic-app-url" type="text" dir="ltr" readOnly value={resolvedLink} autoComplete="off" spellCheck={false} aria-describedby="generic-app-share-help" onFocus={event => selectInputElement(event.currentTarget)} />
      <div className="actions"><button type="button" disabled={busy} aria-busy={busy} onClick={() => { copy(); }}>{m.shareAppCopy}</button></div>
      <p role="status">{feedback === 'copied' ? m.shareAppCopied : feedback === 'manual' ? m.shareAppCopyUnavailable : ''}</p>
    </>}
  </section>;
}
