import { useLayoutEffect, useState, useSyncExternalStore, type ReactElement } from 'react';
import { SCREEN_CATEGORIES, type ScreenCategory, type ScreenCountSnapshot, type ScreenCountsController } from '../analytics/screen-counts.ts';

const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const NativeBlob = typeof Blob === 'function' ? Blob : null;
const NativeError = Error;
const numberIsSafeInteger = Number.isSafeInteger;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const MAX_PROTO_DEPTH = 32;

const NativeDocument = typeof document === 'object' && document !== null ? document : null;
const hasBrowserWindow = typeof Window === 'function';
const documentProto = typeof Document === 'function' ? Document.prototype : null;
const elementProto = typeof Element === 'function' ? Element.prototype : null;
const htmlElementProto = typeof HTMLElement === 'function' ? HTMLElement.prototype : null;
const htmlAnchorProto = typeof HTMLAnchorElement === 'function' ? HTMLAnchorElement.prototype : null;
const urlOwner: object | null =
  typeof URL === 'function' || (typeof URL === 'object' && URL !== null) ? (URL as unknown as object) : null;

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

const nativeCreateObjectURL = captureMethodOnChain(urlOwner, 'createObjectURL') as ((this: object, obj: Blob) => string) | null;
const nativeRevokeObjectURL = captureMethodOnChain(urlOwner, 'revokeObjectURL') as ((this: object, url: string) => void) | null;
const docCreateElement = captureMethodOnChain(documentProto, 'createElement');
const docBodyGet = captureGetterOnChain(documentProto, 'body');
const elementAppend = captureMethodOnChain(elementProto, 'append');
const anchorClick = captureMethodOnChain(htmlElementProto, 'click') ?? captureMethodOnChain(htmlAnchorProto, 'click');
const anchorRemove = captureMethodOnChain(elementProto, 'remove') ?? captureMethodOnChain(htmlAnchorProto, 'remove');

function makePlainDesc(value: unknown): PropertyDescriptor {
  const desc = objectCreate(null) as { value: unknown; writable: boolean; enumerable: boolean; configurable: boolean };
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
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

function readAmbientDocument(): object | null {
  if (NativeDocument !== null) return NativeDocument;
  try {
    const doc = readChainProp(globalThis, 'document');
    return typeof doc === 'object' && doc !== null ? (doc as object) : null;
  } catch {
    return null;
  }
}

function createAnchor(doc: object): HTMLAnchorElement {
  if (docCreateElement && (hasBrowserWindow || isOnProtoChain(doc, documentProto))) {
    return fnCall(docCreateElement, doc, 'a') as HTMLAnchorElement;
  }
  if (hasBrowserWindow) throw new NativeError('FILE_EXPORT_UNAVAILABLE');
  const fn = readChainProp(doc, 'createElement');
  if (typeof fn !== 'function') throw new NativeError('FILE_EXPORT_UNAVAILABLE');
  return fnCall(fn as (this: object, tag: string) => unknown, doc, 'a') as HTMLAnchorElement;
}

function appendToBodyIfPresent(doc: object, anchor: HTMLAnchorElement): void {
  const body = docBodyGet && (hasBrowserWindow || isOnProtoChain(doc, documentProto))
    ? fnCall(docBodyGet, doc)
    : (!hasBrowserWindow ? readChainProp(doc, 'body') : null);
  if (!body || typeof body !== 'object') return;
  if (elementAppend && (hasBrowserWindow || isOnProtoChain(body, elementProto))) {
    fnCall(elementAppend, body, anchor);
    return;
  }
  if (hasBrowserWindow) return;
  const fn = readChainProp(body, 'append');
  if (typeof fn === 'function') fnCall(fn as (this: object, node: unknown) => unknown, body, anchor);
}

function clickAnchor(anchor: HTMLAnchorElement): void {
  if (anchorClick && (hasBrowserWindow || isOnProtoChain(anchor, htmlElementProto) || isOnProtoChain(anchor, htmlAnchorProto))) {
    fnCall(anchorClick, anchor);
    return;
  }
  if (hasBrowserWindow) throw new NativeError('FILE_EXPORT_UNAVAILABLE');
  const fn = readChainProp(anchor, 'click');
  if (typeof fn !== 'function') throw new NativeError('FILE_EXPORT_UNAVAILABLE');
  fnCall(fn as (this: object) => unknown, anchor);
}

function removeAnchor(anchor: HTMLAnchorElement): void {
  if (anchorRemove && (hasBrowserWindow || isOnProtoChain(anchor, elementProto) || isOnProtoChain(anchor, htmlAnchorProto))) {
    fnCall(anchorRemove, anchor);
    return;
  }
  if (hasBrowserWindow) return;
  const fn = readChainProp(anchor, 'remove');
  if (typeof fn === 'function') fnCall(fn as (this: object) => unknown, anchor);
}

const CAPTURED_CATEGORIES: readonly ScreenCategory[] = (() => {
  const copy: ScreenCategory[] = [];
  for (let i = 0; i < SCREEN_CATEGORIES.length; i++) {
    objectDefineProperty(copy, i, makePlainDesc(SCREEN_CATEGORIES[i]));
  }
  return objectFreeze(copy);
})();

export interface LocalScreenAnalyticsMessages {
  readonly title: string; readonly help: string; readonly off: string; readonly on: string; readonly unavailable: string;
  readonly optIn: string; readonly optOut: string; readonly clear: string; readonly reviewExport: string;
  readonly previewTitle: string; readonly download: string; readonly exportUnavailable: string;
  readonly screenColumn: string; readonly countColumn: string; readonly categoryLabels: Readonly<Record<ScreenCategory, string>>;
}
const absent: ScreenCountSnapshot = objectFreeze({ enabled: false, retired: true,
  counts: objectFreeze({ home: 0, offers: 0, trade: 0, recovery: 0, settings: 0 }), preview: null });
const noSnapshot = () => absent, noSubscription = () => () => {};

function safeCount(counts: unknown, category: ScreenCategory): number {
  if (!counts || typeof counts !== 'object') return 0;
  try {
    const desc = objectGetOwnPropertyDescriptor(counts, category);
    if (!desc || !objectHasOwn(desc, 'value')) return 0;
    const value = desc.value;
    return typeof value === 'number' && numberIsSafeInteger(value) && value >= 0 ? (value === 0 ? 0 : value) : 0;
  } catch {
    return 0;
  }
}

/** Settings receives user controls and fixed counters, never the App's committed-view observer. */
export function LocalScreenAnalytics({ controller, messages: m }: { readonly controller: ScreenCountsController | null; readonly messages: LocalScreenAnalyticsMessages }) {
  const snapshot = useSyncExternalStore(controller?.subscribe ?? noSubscription, controller?.getSnapshot ?? noSnapshot, controller?.getSnapshot ?? noSnapshot);
  const [failedOwner, setFailedOwner] = useState<ScreenCountsController | null>(null);
  // Error feedback retains no export text or stale preview object after erasure.
  useLayoutEffect(() => { setFailedOwner(null); }, [controller, snapshot.preview]);
  function download() {
    if (!controller || !snapshot.preview) return;
    const selected = snapshot.preview, text = controller.confirmExport(selected);
    if (text === null) { setFailedOwner(controller); return; }
    let url: string | undefined, anchor: HTMLAnchorElement | undefined;
    try {
      if (!NativeBlob || !urlOwner || !nativeCreateObjectURL || !nativeRevokeObjectURL) {
        throw new NativeError('FILE_EXPORT_UNAVAILABLE');
      }
      const doc = readAmbientDocument();
      if (!doc) throw new NativeError('FILE_EXPORT_UNAVAILABLE');
      const blobOpts = objectCreate(null) as { type: string };
      blobOpts.type = 'application/json';
      url = fnCall(nativeCreateObjectURL, urlOwner, new NativeBlob([text], blobOpts));
      anchor = createAnchor(doc);
      anchor.href = url;
      anchor.download = 'p2p-offramp-screen-counts.json';
      anchor.rel = 'noopener noreferrer';
      // Native file helpers can fail or synchronously trigger lifecycle changes.
      // Recheck the exact preview after them, immediately before the explicit download.
      if (controller.confirmExport(selected) !== text) { setFailedOwner(controller); return; }
      appendToBodyIfPresent(doc, anchor);
      if (controller.confirmExport(selected) !== text) { setFailedOwner(controller); return; }
      clickAnchor(anchor);
    } catch { setFailedOwner(controller); }
    finally {
      if (anchor !== undefined) {
        try { removeAnchor(anchor); } catch { /* ignore */ }
      }
      if (url !== undefined && urlOwner && nativeRevokeObjectURL) {
        try { fnCall(nativeRevokeObjectURL, urlOwner, url); } catch { setFailedOwner(controller); }
      }
    }
  }
  const rows: ReactElement[] = [];
  for (let i = 0; i < CAPTURED_CATEGORIES.length; i++) {
    const category = CAPTURED_CATEGORIES[i]!;
    const label = objectHasOwn(m.categoryLabels, category) ? m.categoryLabels[category] : category;
    objectDefineProperty(
      rows,
      i,
      makePlainDesc(<tr key={category}><th scope="row">{label}</th><td>{safeCount(snapshot.counts, category)}</td></tr>),
    );
  }
  return <section className="plain-section" aria-labelledby="local-screen-counts-title">
    <h2 id="local-screen-counts-title">{m.title}</h2><p>{m.help}</p>
    <p role="status">{snapshot.retired ? m.unavailable : snapshot.enabled ? m.on : m.off}</p>
    {!snapshot.retired ? <>
      <table aria-label={m.title}><thead><tr><th scope="col">{m.screenColumn}</th><th scope="col">{m.countColumn}</th></tr></thead>
        <tbody>{rows}</tbody>
      </table>
      <div className="actions">{snapshot.enabled ? <>
        <button id="local-screen-counts-opt-out" type="button" onClick={() => controller?.optOut()}>{m.optOut}</button>
        <button id="local-screen-counts-clear" type="button" onClick={() => controller?.clear()}>{m.clear}</button>
        <button id="local-screen-counts-review" type="button" onClick={() => controller?.reviewExport()}>{m.reviewExport}</button>
      </> : <button id="local-screen-counts-opt-in" type="button" onClick={() => controller?.optIn()}>{m.optIn}</button>}</div>
      {snapshot.preview ? <>
        <label htmlFor="local-screen-counts-export">{m.previewTitle}</label>
        <textarea id="local-screen-counts-export" className="diagnostics-export" dir="ltr" rows={10} readOnly value={snapshot.preview.text} spellCheck={false} />
        <button id="local-screen-counts-download" type="button" onClick={download}>{m.download}</button>
        {failedOwner === controller ? <p role="alert">{m.exportUnavailable}</p> : null}
      </> : null}
    </> : null}
  </section>;
}
