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
    url = dpFnCall(dpCreateObjectURL, dpUrlOwner, new dpBlob(dpMakeSingleBlobParts(copy), blobOpts));
    anchor = dpCreateAnchor(doc);
    dpSetAnchorProp(anchor, 'href', dpAnchorHrefSet, url);
    dpSetAnchorProp(anchor, 'download', dpAnchorDownloadSet, 'p2p-diagnostics.json');
    dpAppendToBody(doc, anchor);
    dpClickAnchor(anchor);
  } finally {
    dpWipeBytes(copy);
    if (anchor !== undefined) {
      try { dpRemoveAnchor(anchor); } catch { /* ignore */ }
    }
    if (url !== undefined) {
      dpScheduleRevokeUrl(url);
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
  function discardPreview() {
    setPreview(previous => {
      const prevBytes = dpReadOwnData(previous, 'bytes');
      if (prevBytes) dpWipeBytes(prevBytes);
      return null;
    });
  }
  function refresh() {
    discardPreview(); setSelected([]); setNotice(null); setError(null);
    if (!service) { setCollection(null); return; }
    const result = service.collectDiagnostics();
    const ok = dpReadOwnData(result, 'ok');
    if (ok === true) {
      const value = dpReadOwnData(result, 'value');
      if (value && typeof value === 'object') {
        setCollection(value as DiagnosticCollection);
        return;
      }
      setCollection(null);
      setError('REDACTION_FAILED');
      return;
    }
    setCollection(null);
    setError(dpReadErrorCode(result, 'REDACTION_FAILED'));
  }
  useEffect(() => { refresh(); }, [service]);
  useEffect(() => () => {
    const prevBytes = dpReadOwnData(preview, 'bytes');
    if (prevBytes) dpWipeBytes(prevBytes);
  }, [preview]);
  function showPreview() {
    if (!service || !collection) return;
    discardPreview(); setError(null); setNotice(null);
    const result = service.previewExport(collection, selected);
    if (dpReadOwnData(result, 'ok') === true) {
      const value = dpReadOwnData(result, 'value');
      if (value && typeof value === 'object') {
        setPreview(value as DiagnosticPreview);
        return;
      }
      setError('REDACTION_FAILED');
      return;
    }
    setError(dpReadErrorCode(result, 'REDACTION_FAILED'));
  }
  function savePreview() {
    if (!service || !preview) return;
    setNotice(null); setError(null);
    const result = service.confirmExport(preview);
    if (dpReadOwnData(result, 'ok') !== true) {
      discardPreview();
      setError(dpReadErrorCode(result, 'REDACTION_FAILED'));
      dpFocus(refreshButton.current);
      return;
    }
    const exportBytes = dpReadOwnData(result, 'value');
    try {
      download(exportBytes as Uint8Array);
      setNotice('downloaded');
    } catch {
      setError('REDACTION_FAILED');
    } finally {
      dpWipeBytes(exportBytes);
    }
  }
  function clear() {
    discardPreview(); setSelected([]); setCollection(null); setError(null); setNotice(null);
    const result = service?.clearDiagnostics();
    if (dpReadOwnData(result, 'ok') === true) {
      refresh();
      setNotice('cleared');
    } else {
      setError(dpReadErrorCode(result, 'STORAGE_UNAVAILABLE'));
    }
  }

  const errorText = typeof error === 'string' && dpHasOwn(m.errors, error) ? m.errors[error] : null;
  const noticeText = notice === 'downloaded' ? m.downloaded : notice === 'cleared' ? m.cleared : null;

  const isConfigured = dpReadOwnData(collection, 'configured') === true;
  const rawWarnings = dpReadOwnData(collection, 'warnings');
  const warningNodes: ReactElement[] = [];
  if (dpIsArray(rawWarnings)) {
    let wIdx = 0;
    for (let i = 0; i < rawWarnings.length; i++) {
      const warning = dpReadOwnData(rawWarnings, i);
      if (typeof warning !== 'string' || !dpHasOwn(m.warnings, warning)) continue;
      dpDefineProperty(
        warningNodes,
        wIdx++,
        dpMakePlainDesc(<p className="notice" key={warning}>{m.warnings[warning as keyof typeof m.warnings]}</p>),
      );
    }
  }

  const rawEvents = dpReadOwnData(collection, 'events');
  const eventNodes: ReactElement[] = [];
  if (isConfigured && dpIsArray(rawEvents)) {
    let eIdx = 0;
    for (let index = 0; index < rawEvents.length; index++) {
      const event = dpReadOwnData(rawEvents, index);
      if (!event || typeof event !== 'object') continue;
      const timeBucket = dpReadOwnData(event, 'timeBucket');
      const moduleName = dpReadOwnData(event, 'module');
      const operation = dpReadOwnData(event, 'operation');
      const errorCode = dpReadOwnData(event, 'errorCode');
      if (
        typeof timeBucket !== 'string' ||
        typeof moduleName !== 'string' ||
        typeof operation !== 'string' ||
        typeof errorCode !== 'string'
      ) continue;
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
            <span>{m.event(itemIndex + 1)} <code>{timeBucket}</code> · {moduleName} · {operation} · {errorCode}</span>
          </label>,
        ),
      );
    }
  }

  const previewRowNodes: ReactElement[] = [];
  const rawRows = dpReadOwnData(preview, 'rows');
  if (dpIsArray(rawRows)) {
    let rIdx = 0;
    for (let i = 0; i < rawRows.length; i++) {
      const row = dpReadOwnData(rawRows, i);
      if (!row || typeof row !== 'object') continue;
      const rowEvent = dpReadOwnData(row, 'event');
      const rowField = dpReadOwnData(row, 'field');
      const rowValue = dpReadOwnData(row, 'value');
      if (
        typeof rowEvent !== 'number' ||
        !dpIsSafeInteger(rowEvent) ||
        rowEvent < 0 ||
        typeof rowField !== 'string' ||
        typeof rowValue !== 'string'
      ) continue;
      dpDefineProperty(
        previewRowNodes,
        rIdx++,
        dpMakePlainDesc(
          <Fragment key={`${dpString(rowEvent)}-${rowField}-${dpString(rIdx)}`}>
            <dt>{m.event(rowEvent)} · {rowField}</dt><dd><code><bdi>{rowValue}</bdi></code></dd>
          </Fragment>,
        ),
      );
    }
  }

  const previewBytes = dpReadOwnData(preview, 'bytes');
  const previewByteLen = preview ? dpByteLength(previewBytes) : 0;
  const previewDecoded = preview ? dpDecodeUtf8(previewBytes) : '';

  return <section className="panel" aria-labelledby="diagnostics-title">
    <h2 id="diagnostics-title">{m.title}</h2><p>{m.help}</p><p className="helper">{m.privacy}</p>
    {!isConfigured ? <p className="warning" role="status">{m.unconfigured}</p> : <p>{m.retention}</p>}
    <div className="actions"><button type="button" ref={refreshButton} onClick={refresh}>{m.refresh}</button>
      <button type="button" disabled={!service} onClick={clear}>{m.clear}</button></div>
    {errorText ? <p className="notice error" role="alert">{errorText}</p> : null}
    {noticeText ? <p className="notice" role="status">{noticeText}</p> : null}
    {isConfigured && eventNodes.length === 0 ? <p role="status">{m.empty}</p> : null}
    {warningNodes.length ? warningNodes : null}
    {isConfigured && eventNodes.length ? <>
      <fieldset className="profile-choices"><legend>{m.select}</legend>
        {eventNodes}
      </fieldset>
      <button type="button" disabled={selected.length === 0} onClick={showPreview}>{m.preview}</button>
    </> : null}
    {preview ? <section className="plain-section" aria-labelledby="diagnostics-preview-title">
      <h3 id="diagnostics-preview-title">{m.previewTitle}</h3><p>{m.sharing}</p>
      <dl className="terms">{previewRowNodes}</dl>
      <label htmlFor="diagnostics-bytes">{m.exactBytes}</label>
      <textarea id="diagnostics-bytes" className="diagnostics-export" rows={12} readOnly value={previewDecoded} />
      <p className="helper">{m.byteCount(previewByteLen)}</p>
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
const dpIsSafeInteger = Number.isSafeInteger;
const dpString = String;
const dpBlob = typeof Blob === 'function' ? Blob : null;
const dpTypeError = TypeError;
const dpUint8Array = Uint8Array;
const dpU8Fill = Uint8Array.prototype.fill;
const dpSymbolIterator = Symbol.iterator;
const dpSymbolToStringTag = Symbol.toStringTag;
const dpCreate = Object.create;
const dpDefineProperty = Object.defineProperty;
const dpGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const dpGetPrototypeOf = Object.getPrototypeOf;
const dpHasOwn = Object.hasOwn;
const dpObjectPrototype = Object.prototype;
const DP_MAX_PROTO_DEPTH = 32;

const dpTypedArrayProto = dpGetPrototypeOf(Uint8Array.prototype) as object;
const dpTypedArrayTagGet = (() => {
  const d = dpGetOwnPropertyDescriptor(dpTypedArrayProto, dpSymbolToStringTag);
  return d && dpHasOwn(d, 'get') && typeof d.get === 'function'
    ? (d.get as (this: unknown) => unknown)
    : null;
})();
const dpU8ByteLengthGet = (() => {
  const d = dpGetOwnPropertyDescriptor(dpTypedArrayProto, 'byteLength');
  return d && dpHasOwn(d, 'get') && typeof d.get === 'function'
    ? (d.get as (this: Uint8Array) => number)
    : null;
})();
const dpU8BufferGet = (() => {
  const d = dpGetOwnPropertyDescriptor(dpTypedArrayProto, 'buffer');
  return d && dpHasOwn(d, 'get') && typeof d.get === 'function'
    ? (d.get as (this: Uint8Array) => ArrayBufferLike)
    : null;
})();
const dpAbDetachedGet = (() => {
  const d = dpGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached');
  return d && dpHasOwn(d, 'get') && typeof d.get === 'function'
    ? (d.get as (this: ArrayBuffer) => boolean)
    : null;
})();
const dpDecoder = typeof TextDecoder === 'function' ? new TextDecoder() : null;
const dpDecoderDecode = typeof TextDecoder === 'function' ? TextDecoder.prototype.decode : null;

const dpNativeDocument = typeof document === 'object' && document !== null ? document : null;
const dpHasBrowserWindow = typeof Window === 'function';
const dpDocumentProto = typeof Document === 'function' ? Document.prototype : null;
const dpNativeDocProto = dpNativeDocument ? dpGetPrototypeOf(dpNativeDocument) : dpDocumentProto;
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

function dpCaptureSetter(start: object | null, prop: string): ((this: object, value: unknown) => void) | null {
  let cursor = start;
  for (let depth = 0; depth < DP_MAX_PROTO_DEPTH && cursor !== null && cursor !== dpObjectPrototype; depth++) {
    const desc = dpGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      return dpHasOwn(desc, 'set') && typeof desc.set === 'function'
        ? (desc.set as (this: object, value: unknown) => void)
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
const dpDocCreateElement = dpCaptureMethod(dpNativeDocProto, 'createElement') ?? dpCaptureMethod(dpDocumentProto, 'createElement');
const dpDocBodyGet = dpCaptureGetter(dpNativeDocProto, 'body') ?? dpCaptureGetter(dpDocumentProto, 'body');
const dpElementAppend = dpCaptureMethod(dpElementProto, 'append');
const dpAnchorClick = dpCaptureMethod(dpHtmlElementProto, 'click') ?? dpCaptureMethod(dpHtmlAnchorProto, 'click');
const dpAnchorRemove = dpCaptureMethod(dpElementProto, 'remove') ?? dpCaptureMethod(dpHtmlAnchorProto, 'remove');
const dpAnchorHrefSet = dpCaptureSetter(dpHtmlAnchorProto, 'href');
const dpAnchorDownloadSet = dpCaptureSetter(dpHtmlAnchorProto, 'download');
const dpHtmlElementFocus = dpCaptureMethod(dpHtmlElementProto, 'focus');

function dpMakePlainDesc(value: unknown): PropertyDescriptor {
  const desc = dpCreate(null) as { value: unknown; writable: boolean; enumerable: boolean; configurable: boolean };
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  return desc as PropertyDescriptor;
}

function dpMakeSingleBlobParts(part: BlobPart): BlobPart[] {
  const parts = dpCreate(null) as Record<PropertyKey, unknown>;
  parts[0] = part;
  parts.length = 1;
  parts[dpSymbolIterator] = function () {
    let yielded = false;
    const iter = dpCreate(null) as { next: () => { value: unknown; done: boolean } };
    iter.next = function () {
      const res = dpCreate(null) as { value: unknown; done: boolean };
      if (!yielded) {
        yielded = true;
        res.value = part;
        res.done = false;
      } else {
        res.value = undefined;
        res.done = true;
      }
      return res;
    };
    return iter;
  };
  return parts as unknown as BlobPart[];
}

function dpReadOwnData(target: unknown, key: PropertyKey): unknown {
  if (!target || typeof target !== 'object') return undefined;
  try {
    const desc = dpGetOwnPropertyDescriptor(target, key);
    return desc && dpHasOwn(desc, 'value') ? desc.value : undefined;
  } catch {
    return undefined;
  }
}

function dpReadErrorCode(result: unknown, fallback: DiagnosticErrorCode): DiagnosticErrorCode {
  const errObj = dpReadOwnData(result, 'error');
  const code = dpReadOwnData(errObj, 'code');
  return typeof code === 'string' && dpHasOwn(m.errors, code) ? (code as DiagnosticErrorCode) : fallback;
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
  if (dpDocCreateElement && (dpHasBrowserWindow || dpIsOnProtoChain(doc, dpDocumentProto) || dpIsOnProtoChain(doc, dpNativeDocProto))) {
    return dpFnCall(dpDocCreateElement, doc, 'a') as HTMLAnchorElement;
  }
  if (dpHasBrowserWindow) throw new dpTypeError('Document createElement is unavailable.');
  const fn = dpReadChainProp(doc, 'createElement');
  if (typeof fn !== 'function') throw new dpTypeError('Document createElement is unavailable.');
  return dpFnCall(fn as (this: object, tag: string) => unknown, doc, 'a') as HTMLAnchorElement;
}

function dpSetAnchorProp(
  anchor: HTMLAnchorElement,
  prop: 'href' | 'download',
  setter: ((this: object, value: unknown) => void) | null,
  value: string,
): void {
  if (setter && (dpHasBrowserWindow || dpIsOnProtoChain(anchor, dpHtmlAnchorProto))) {
    dpFnCall(setter, anchor, value);
    return;
  }
  if (dpHasBrowserWindow) throw new dpTypeError(`Anchor ${prop} setter is unavailable.`);
  dpDefineProperty(anchor, prop, dpMakePlainDesc(value));
}

function dpAppendToBody(doc: object, anchor: HTMLAnchorElement): void {
  const body = dpDocBodyGet && (dpHasBrowserWindow || dpIsOnProtoChain(doc, dpDocumentProto) || dpIsOnProtoChain(doc, dpNativeDocProto))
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

function dpScheduleRevokeUrl(targetUrl: string): void {
  if (!dpUrlOwner || !dpRevokeObjectURL) return;
  const revokeNow = () => {
    try { dpFnCall(dpRevokeObjectURL, dpUrlOwner, targetUrl); } catch { /* ignore */ }
  };
  if (dpSetTimeout) {
    try {
      dpFnCall(dpSetTimeout, globalThis, revokeNow, 1000);
      return;
    } catch {
      revokeNow();
      return;
    }
  }
  revokeNow();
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

function dpIsStrictUint8Array(input: unknown): input is Uint8Array {
  if (!dpTypedArrayTagGet || !dpU8ByteLengthGet || !dpU8BufferGet || !input || typeof input !== 'object') return false;
  try {
    if (dpFnCall(dpTypedArrayTagGet, input) !== 'Uint8Array') return false;
    const buf = dpFnCall(dpU8BufferGet, input as Uint8Array);
    if (dpAbDetachedGet) {
      let detached = false;
      try { detached = dpFnCall(dpAbDetachedGet, buf as ArrayBuffer) === true; }
      catch { detached = false; }
      if (detached) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function dpCopyBytes(input: unknown): Uint8Array<ArrayBuffer> {
  if (!dpIsStrictUint8Array(input) || !dpU8ByteLengthGet) throw new dpTypeError('Expected Uint8Array.');
  const len = dpFnCall(dpU8ByteLengthGet, input);
  const copy = new dpUint8Array(len);
  for (let i = 0; i < len; i++) copy[i] = input[i]!;
  return copy;
}

function dpByteLength(input: unknown): number {
  if (!dpIsStrictUint8Array(input) || !dpU8ByteLengthGet) return 0;
  try {
    const len = dpFnCall(dpU8ByteLengthGet, input);
    return dpIsSafeInteger(len) && len >= 0 ? len : 0;
  } catch {
    return 0;
  }
}

function dpWipeBytes(buf: unknown): void {
  if (!dpIsStrictUint8Array(buf)) return;
  try { dpFnCall(dpU8Fill, buf, 0); } catch { /* ignore */ }
}

function dpDecodeUtf8(bytes: unknown): string {
  if (!dpDecoder || !dpDecoderDecode || !dpIsStrictUint8Array(bytes)) return '';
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
