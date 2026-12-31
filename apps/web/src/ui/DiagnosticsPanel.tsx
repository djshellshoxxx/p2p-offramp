import { Fragment, useEffect, useRef, useState, type ReactElement } from 'react';
import type { Diagnostics, DiagnosticCollection, DiagnosticPreview, DiagnosticErrorCode } from '../../../../packages/diagnostics/index.ts';
import { diagnosticsMessages as m } from './diagnostics-messages.ts';

function download(bytes: Uint8Array) {
  if (!dpBlob || !dpUrlOwner || !dpCreateObjectURL || !dpRevokeObjectURL) {
    throw new dpTypeError('Download APIs are unavailable.');
  }
  const doc = dpReadAmbientDocument();
  if (!doc) throw new dpTypeError('Document is unavailable.');
  const copy = dpCopyBytes(bytes);
  let url: string | undefined;
  let anchor: HTMLAnchorElement | undefined;
  try {
    const blobOpts = dpCreate(null) as { type: string };
    blobOpts.type = 'application/json';
    url = dpFnCall(dpCreateObjectURL, dpUrlOwner, new dpBlob([copy], blobOpts));
    anchor = dpCreateAnchor(doc);
    anchor.href = url;
    anchor.download = 'p2p-diagnostics.json';
    dpAppendToBody(doc, anchor);
    dpClickAnchor(anchor);
  } finally {
    dpWipeBytes(copy);
    if (anchor !== undefined) {
      try { dpRemoveAnchor(anchor); } catch { /* ignore */ }
    }
    if (url !== undefined) {
      const targetUrl = url;
      if (dpSetTimeout) {
        dpSetTimeout(() => {
          try { dpFnCall(dpRevokeObjectURL, dpUrlOwner, targetUrl); } catch { /* ignore */ }
        }, 1000);
      } else {
        try { dpFnCall(dpRevokeObjectURL, dpUrlOwner, targetUrl); } catch { /* ignore */ }
      }
    }
  }
}
export function DiagnosticsPanel({ service }: { readonly service: Diagnostics | null }) {
  const refreshButton = useRef<HTMLButtonElement>(null);
  const [collection, setCollection] = useState<DiagnosticCollection | null>(null);
  const [selected, setSelected] = useState<readonly number[]>([]);
  const [preview, setPreview] = useState<DiagnosticPreview | null>(null);
  const [notice, setNotice] = useState<'downloaded' | 'cleared' | null>(null);
  const [error, setError] = useState<DiagnosticErrorCode | null>(null);
  function discardPreview() { setPreview(previous => { if (previous) dpWipeBytes(previous.bytes); return null; }); }
  function refresh() {
    discardPreview(); setSelected([]); setNotice(null); setError(null);
    if (!service) { setCollection(null); return; }
    const result = service.collectDiagnostics();
    if (result.ok) setCollection(result.value); else { setCollection(null); setError(result.error.code); }
  }
  useEffect(() => { refresh(); }, [service]);
  useEffect(() => () => { if (preview) dpWipeBytes(preview.bytes); }, [preview]);
  function showPreview() {
    if (!service || !collection) return;
    discardPreview(); setError(null); setNotice(null);
    const result = service.previewExport(collection, selected);
    if (result.ok) setPreview(result.value); else setError(result.error.code);
  }
  function savePreview() {
    if (!service || !preview) return;
    setNotice(null); setError(null);
    const result = service.confirmExport(preview);
    if (!result.ok) {
      discardPreview(); setError(result.error.code);
      dpFocus(refreshButton.current);
      return;
    }
    try { download(result.value); setNotice('downloaded'); }
    catch { setError('REDACTION_FAILED'); }
    finally { dpWipeBytes(result.value); }
  }
  function clear() {
    discardPreview(); setSelected([]); setCollection(null); setError(null); setNotice(null);
    const result = service?.clearDiagnostics();
    if (result?.ok) { refresh(); setNotice('cleared'); } else setError(result?.error.code ?? 'STORAGE_UNAVAILABLE');
  }

  const errorText = error !== null && dpHasOwn(m.errors, error) ? m.errors[error] : null;
  const noticeText = notice === 'downloaded' ? m.downloaded : notice === 'cleared' ? m.cleared : null;

  const warningNodes: ReactElement[] = [];
  if (collection && dpIsArray(collection.warnings)) {
    let wIdx = 0;
    for (let i = 0; i < collection.warnings.length; i++) {
      if (!dpHasOwn(collection.warnings, i)) continue;
      const warning: unknown = collection.warnings[i];
      if (typeof warning !== 'string' || !dpHasOwn(m.warnings, warning)) continue;
      dpDefineProperty(
        warningNodes,
        wIdx++,
        dpMakePlainDesc(<p className="notice" key={warning}>{m.warnings[warning as keyof typeof m.warnings]}</p>),
      );
    }
  }

  const eventNodes: ReactElement[] = [];
  if (collection?.configured && dpIsArray(collection.events)) {
    let eIdx = 0;
    for (let index = 0; index < collection.events.length; index++) {
      if (!dpHasOwn(collection.events, index)) continue;
      const event = collection.events[index];
      if (!event || typeof event !== 'object') continue;
      const itemIndex = index;
      dpDefineProperty(
        eventNodes,
        eIdx++,
        dpMakePlainDesc(
          <label key={itemIndex} className="checkbox-label">
            <input type="checkbox" checked={dpContainsIndex(selected, itemIndex)} onChange={change => {
              const checked = change.currentTarget.checked;
              discardPreview(); setNotice(null);
              setSelected(old => checked ? dpAddIndex(old, itemIndex) : dpRemoveIndex(old, itemIndex));
            }} />
            <span>{m.event(itemIndex + 1)} <code>{event.timeBucket}</code> · {event.module} · {event.operation} · {event.errorCode}</span>
          </label>,
        ),
      );
    }
  }

  const previewRowNodes: ReactElement[] = [];
  if (preview && dpIsArray(preview.rows)) {
    let rIdx = 0;
    for (let i = 0; i < preview.rows.length; i++) {
      if (!dpHasOwn(preview.rows, i)) continue;
      const row = preview.rows[i];
      if (!row || typeof row !== 'object') continue;
      dpDefineProperty(
        previewRowNodes,
        rIdx++,
        dpMakePlainDesc(
          <Fragment key={`${row.event}-${row.field}`}>
            <dt>{m.event(row.event)} · {row.field}</dt><dd><code><bdi>{row.value}</bdi></code></dd>
          </Fragment>,
        ),
      );
    }
  }

  return <section className="panel" aria-labelledby="diagnostics-title">
    <h2 id="diagnostics-title">{m.title}</h2><p>{m.help}</p><p className="helper">{m.privacy}</p>
    {!collection?.configured ? <p className="warning" role="status">{m.unconfigured}</p> : <p>{m.retention}</p>}
    <div className="actions"><button type="button" ref={refreshButton} onClick={refresh}>{m.refresh}</button>
      <button type="button" disabled={!service} onClick={clear}>{m.clear}</button></div>
    {errorText ? <p className="notice error" role="alert">{errorText}</p> : null}
    {noticeText ? <p className="notice" role="status">{noticeText}</p> : null}
    {collection?.configured && eventNodes.length === 0 ? <p role="status">{m.empty}</p> : null}
    {warningNodes.length ? warningNodes : null}
    {collection?.configured && eventNodes.length ? <>
      <fieldset className="profile-choices"><legend>{m.select}</legend>
        {eventNodes}
      </fieldset>
      <button type="button" disabled={selected.length === 0} onClick={showPreview}>{m.preview}</button>
    </> : null}
    {preview ? <section className="plain-section" aria-labelledby="diagnostics-preview-title">
      <h3 id="diagnostics-preview-title">{m.previewTitle}</h3><p>{m.sharing}</p>
      <dl className="terms">{previewRowNodes}</dl>
      <label htmlFor="diagnostics-bytes">{m.exactBytes}</label>
      <textarea id="diagnostics-bytes" className="diagnostics-export" rows={12} readOnly value={dpDecodeUtf8(preview.bytes)} />
      <p className="helper">{m.byteCount(preview.bytes.length)}</p>
      <button type="button" onClick={savePreview}>{m.download}</button>
    </section> : null}
  </section>;
}

// Keep internal WebIDL/intrinsic captures below `function download(` so source-slicing
// harnesses (`export-panels-locale.test.mjs`) evaluate the complete helper set cleanly.
const dpFnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const dpIsArray = Array.isArray;
const dpBlob = typeof Blob === 'function' ? Blob : null;
const dpTypeError = TypeError;
const dpUint8Array = Uint8Array;
const dpU8Fill = Uint8Array.prototype.fill;
const dpTypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const dpU8ByteLengthGet = (() => {
  const d = Object.getOwnPropertyDescriptor(dpTypedArrayProto, 'byteLength');
  return d && Object.hasOwn(d, 'get') && typeof d.get === 'function'
    ? (d.get as (this: Uint8Array) => number)
    : null;
})();
const dpDecoder = typeof TextDecoder === 'function' ? new TextDecoder() : null;
const dpDecoderDecode = typeof TextDecoder === 'function' ? TextDecoder.prototype.decode : null;
const dpCreate = Object.create;
const dpDefineProperty = Object.defineProperty;
const dpGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const dpGetPrototypeOf = Object.getPrototypeOf;
const dpHasOwn = Object.hasOwn;
const dpObjectPrototype = Object.prototype;
const DP_MAX_PROTO_DEPTH = 32;

const dpNativeDocument = typeof document === 'object' && document !== null ? document : null;
const dpHasBrowserWindow = typeof Window === 'function';
const dpDocumentProto = typeof Document === 'function' ? Document.prototype : null;
const dpElementProto = typeof Element === 'function' ? Element.prototype : null;
const dpHtmlElementProto = typeof HTMLElement === 'function' ? HTMLElement.prototype : null;
const dpHtmlAnchorProto = typeof HTMLAnchorElement === 'function' ? HTMLAnchorElement.prototype : null;
const dpSetTimeout = typeof setTimeout === 'function' ? setTimeout : null;
const dpUrlOwner: object | null =
  typeof URL === 'function' || (typeof URL === 'object' && URL !== null) ? (URL as unknown as object) : null;

function dpCaptureGetter(start: object | null, prop: string): ((this: object) => unknown) | null {
  let cursor = start;
  for (let depth = 0; depth < DP_MAX_PROTO_DEPTH && cursor !== null && cursor !== dpObjectPrototype; depth++) {
    const desc = dpGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      return dpHasOwn(desc, 'get') && typeof desc.get === 'function'
        ? (desc.get as (this: object) => unknown)
        : null;
    }
    cursor = dpGetPrototypeOf(cursor);
  }
  return null;
}

function dpCaptureMethod(start: object | null, prop: string): ((this: object, ...args: unknown[]) => unknown) | null {
  let cursor = start;
  for (let depth = 0; depth < DP_MAX_PROTO_DEPTH && cursor !== null && cursor !== dpObjectPrototype; depth++) {
    const desc = dpGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      return dpHasOwn(desc, 'value') && typeof desc.value === 'function'
        ? (desc.value as (this: object, ...args: unknown[]) => unknown)
        : null;
    }
    cursor = dpGetPrototypeOf(cursor);
  }
  return null;
}

function dpIsOnProtoChain(target: object, proto: object | null): boolean {
  if (proto === null) return false;
  let cursor: object | null = target;
  for (let depth = 0; depth < DP_MAX_PROTO_DEPTH && cursor !== null; depth++) {
    cursor = dpGetPrototypeOf(cursor);
    if (cursor === proto) return true;
  }
  return false;
}

const dpCreateObjectURL = dpCaptureMethod(dpUrlOwner, 'createObjectURL') as ((this: object, obj: Blob) => string) | null;
const dpRevokeObjectURL = dpCaptureMethod(dpUrlOwner, 'revokeObjectURL') as ((this: object, url: string) => void) | null;
const dpDocCreateElement = dpCaptureMethod(dpDocumentProto, 'createElement');
const dpDocBodyGet = dpCaptureGetter(dpDocumentProto, 'body');
const dpElementAppend = dpCaptureMethod(dpElementProto, 'append');
const dpAnchorClick = dpCaptureMethod(dpHtmlElementProto, 'click') ?? dpCaptureMethod(dpHtmlAnchorProto, 'click');
const dpAnchorRemove = dpCaptureMethod(dpElementProto, 'remove') ?? dpCaptureMethod(dpHtmlAnchorProto, 'remove');
const dpHtmlElementFocus = dpCaptureMethod(dpHtmlElementProto, 'focus');

function dpMakePlainDesc(value: unknown): PropertyDescriptor {
  const desc = dpCreate(null) as { value: unknown; writable: boolean; enumerable: boolean; configurable: boolean };
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  return desc as PropertyDescriptor;
}

function dpReadChainProp(target: object, prop: string): unknown {
  let cursor: object | null = target;
  for (let depth = 0; depth < DP_MAX_PROTO_DEPTH && cursor !== null && cursor !== dpObjectPrototype; depth++) {
    const desc = dpGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      if (dpHasOwn(desc, 'value')) return desc.value;
      if (dpHasOwn(desc, 'get') && typeof desc.get === 'function') {
        return dpFnCall(desc.get as (this: object) => unknown, target);
      }
      return undefined;
    }
    cursor = dpGetPrototypeOf(cursor);
  }
  return undefined;
}

function dpReadAmbientDocument(): object | null {
  if (dpNativeDocument !== null) return dpNativeDocument;
  try {
    const doc = dpReadChainProp(globalThis, 'document');
    return typeof doc === 'object' && doc !== null ? (doc as object) : null;
  } catch {
    return null;
  }
}

function dpCreateAnchor(doc: object): HTMLAnchorElement {
  if (dpDocCreateElement && (dpHasBrowserWindow || dpIsOnProtoChain(doc, dpDocumentProto))) {
    return dpFnCall(dpDocCreateElement, doc, 'a') as HTMLAnchorElement;
  }
  if (dpHasBrowserWindow) throw new dpTypeError('Document createElement is unavailable.');
  const fn = dpReadChainProp(doc, 'createElement');
  if (typeof fn !== 'function') throw new dpTypeError('Document createElement is unavailable.');
  return dpFnCall(fn as (this: object, tag: string) => unknown, doc, 'a') as HTMLAnchorElement;
}

function dpAppendToBody(doc: object, anchor: HTMLAnchorElement): void {
  const body = dpDocBodyGet && (dpHasBrowserWindow || dpIsOnProtoChain(doc, dpDocumentProto))
    ? dpFnCall(dpDocBodyGet, doc)
    : (!dpHasBrowserWindow ? dpReadChainProp(doc, 'body') : null);
  if (!body || typeof body !== 'object') throw new dpTypeError('Document body is unavailable.');
  if (dpElementAppend && (dpHasBrowserWindow || dpIsOnProtoChain(body, dpElementProto))) {
    dpFnCall(dpElementAppend, body, anchor);
    return;
  }
  if (dpHasBrowserWindow) throw new dpTypeError('Document body append is unavailable.');
  const fn = dpReadChainProp(body, 'append');
  if (typeof fn !== 'function') throw new dpTypeError('Document body append is unavailable.');
  dpFnCall(fn as (this: object, node: unknown) => unknown, body, anchor);
}

function dpClickAnchor(anchor: HTMLAnchorElement): void {
  if (dpAnchorClick && (dpHasBrowserWindow || dpIsOnProtoChain(anchor, dpHtmlElementProto) || dpIsOnProtoChain(anchor, dpHtmlAnchorProto))) {
    dpFnCall(dpAnchorClick, anchor);
    return;
  }
  if (dpHasBrowserWindow) throw new dpTypeError('Anchor click is unavailable.');
  const fn = dpReadChainProp(anchor, 'click');
  if (typeof fn !== 'function') throw new dpTypeError('Anchor click is unavailable.');
  dpFnCall(fn as (this: object) => unknown, anchor);
}

function dpRemoveAnchor(anchor: HTMLAnchorElement): void {
  if (dpAnchorRemove && (dpHasBrowserWindow || dpIsOnProtoChain(anchor, dpElementProto) || dpIsOnProtoChain(anchor, dpHtmlAnchorProto))) {
    dpFnCall(dpAnchorRemove, anchor);
    return;
  }
  if (dpHasBrowserWindow) return;
  const fn = dpReadChainProp(anchor, 'remove');
  if (typeof fn === 'function') dpFnCall(fn as (this: object) => unknown, anchor);
}

function dpFocus(el: unknown): void {
  if (!el || typeof el !== 'object') return;
  try {
    if (dpHtmlElementFocus && (dpHasBrowserWindow || dpIsOnProtoChain(el, dpHtmlElementProto))) {
      dpFnCall(dpHtmlElementFocus, el);
      return;
    }
    if (dpHasBrowserWindow) return;
    const fn = dpReadChainProp(el, 'focus');
    if (typeof fn === 'function') dpFnCall(fn as (this: object) => unknown, el);
  } catch { /* ignore */ }
}

function dpCopyBytes(input: Uint8Array): Uint8Array<ArrayBuffer> {
  if (!dpU8ByteLengthGet || !input || typeof input !== 'object') throw new dpTypeError('Expected Uint8Array.');
  const len = dpFnCall(dpU8ByteLengthGet, input);
  const copy = new dpUint8Array(len);
  for (let i = 0; i < len; i++) copy[i] = input[i]!;
  return copy;
}

function dpWipeBytes(buf: Uint8Array | null | undefined): void {
  if (!buf || typeof buf !== 'object') return;
  try { dpFnCall(dpU8Fill, buf, 0); } catch { /* ignore */ }
}

function dpDecodeUtf8(bytes: Uint8Array): string {
  if (!dpDecoder || !dpDecoderDecode) return '';
  try { return dpFnCall(dpDecoderDecode, dpDecoder, bytes); } catch { return ''; }
}

function dpContainsIndex(list: readonly number[], target: number): boolean {
  for (let i = 0; i < list.length; i++) {
    if (list[i] === target) return true;
  }
  return false;
}

function dpAddIndex(list: readonly number[], index: number): readonly number[] {
  const next: number[] = [];
  let outIdx = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === index) continue;
    dpDefineProperty(next, outIdx++, dpMakePlainDesc(list[i]));
  }
  dpDefineProperty(next, outIdx, dpMakePlainDesc(index));
  return next;
}

function dpRemoveIndex(list: readonly number[], index: number): readonly number[] {
  const next: number[] = [];
  let outIdx = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === index) continue;
    dpDefineProperty(next, outIdx++, dpMakePlainDesc(list[i]));
  }
  return next;
}
