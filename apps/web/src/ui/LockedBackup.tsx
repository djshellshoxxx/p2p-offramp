import { useState, type ReactElement } from 'react';
import { messages as m } from './messages.ts';

type LockedExport = { readonly type: 'backup.exportLocked'; readonly profileId: string; readonly uncheckedAcknowledged: true };
type ExportResult = { readonly ok: boolean; readonly backupBytes?: Uint8Array; readonly backupAuthentication?: 'not-checked' };

const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const NativeBlob = typeof Blob === 'function' ? Blob : null;
const NativeTypeError = TypeError;
const NativeUint8Array = Uint8Array;
const u8Fill = Uint8Array.prototype.fill;
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const u8ByteLengthGet = (() => {
  const d = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteLength');
  return d && Object.hasOwn(d, 'get') && typeof d.get === 'function'
    ? (d.get as (this: Uint8Array) => number)
    : null;
})();
const arrayIsArray = Array.isArray;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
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
const nativeSetTimeout = typeof setTimeout === 'function' ? setTimeout : null;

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
  if (hasBrowserWindow) throw new NativeTypeError('Document createElement is unavailable.');
  const fn = readChainProp(doc, 'createElement');
  if (typeof fn !== 'function') throw new NativeTypeError('Document createElement is unavailable.');
  return fnCall(fn as (this: object, tag: string) => unknown, doc, 'a') as HTMLAnchorElement;
}

function appendToBody(doc: object, anchor: HTMLAnchorElement): void {
  const body = docBodyGet && (hasBrowserWindow || isOnProtoChain(doc, documentProto))
    ? fnCall(docBodyGet, doc)
    : (!hasBrowserWindow ? readChainProp(doc, 'body') : null);
  if (!body || typeof body !== 'object') throw new NativeTypeError('Document body is unavailable.');
  if (elementAppend && (hasBrowserWindow || isOnProtoChain(body, elementProto))) {
    fnCall(elementAppend, body, anchor);
    return;
  }
  if (hasBrowserWindow) throw new NativeTypeError('Document body append is unavailable.');
  const fn = readChainProp(body, 'append');
  if (typeof fn !== 'function') throw new NativeTypeError('Document body append is unavailable.');
  fnCall(fn as (this: object, node: unknown) => unknown, body, anchor);
}

function clickAnchor(anchor: HTMLAnchorElement): void {
  if (anchorClick && (hasBrowserWindow || isOnProtoChain(anchor, htmlElementProto) || isOnProtoChain(anchor, htmlAnchorProto))) {
    fnCall(anchorClick, anchor);
    return;
  }
  if (hasBrowserWindow) throw new NativeTypeError('Anchor click is unavailable.');
  const fn = readChainProp(anchor, 'click');
  if (typeof fn !== 'function') throw new NativeTypeError('Anchor click is unavailable.');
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

function copyUint8Bytes(input: Uint8Array): Uint8Array<ArrayBuffer> {
  if (!u8ByteLengthGet || !input || typeof input !== 'object') throw new NativeTypeError('Expected Uint8Array.');
  const len = fnCall(u8ByteLengthGet, input);
  const copy = new NativeUint8Array(len);
  for (let i = 0; i < len; i++) copy[i] = input[i]!;
  return copy;
}

function containsProfile(profiles: readonly string[], target: string): boolean {
  if (!arrayIsArray(profiles) || typeof target !== 'string' || target.length === 0) return false;
  for (let i = 0; i < profiles.length; i++) {
    if (!objectHasOwn(profiles, i)) continue;
    if (profiles[i] === target) return true;
  }
  return false;
}

/** The browser controls saving. An emitted download cannot authenticate the file. */
export function downloadEncryptedBackup(input: Uint8Array): string {
  let bytes: Uint8Array<ArrayBuffer> | null = null;
  try {
    if (!NativeBlob || !urlOwner || !nativeCreateObjectURL || !nativeRevokeObjectURL) {
      throw new NativeTypeError('Download APIs are unavailable.');
    }
    const doc = readAmbientDocument();
    if (!doc) throw new NativeTypeError('Document is unavailable.');
    bytes = copyUint8Bytes(input);
    const blobOpts = objectCreate(null) as { type: string };
    blobOpts.type = 'application/octet-stream';
    const blob = new NativeBlob([bytes], blobOpts);
    const link = createAnchor(doc);
    const url = fnCall(nativeCreateObjectURL, urlOwner, blob);
    try {
      link.href = url;
      link.download = 'p2p-offramp-profile.backup.json';
      appendToBody(doc, link);
      clickAnchor(link);
      return m.exported;
    } finally {
      try { removeAnchor(link); } catch { /* ignore */ }
      if (nativeSetTimeout) {
        nativeSetTimeout(() => {
          try { fnCall(nativeRevokeObjectURL, urlOwner, url); } catch { /* ignore */ }
        }, 1000);
      } else {
        try { fnCall(nativeRevokeObjectURL, urlOwner, url); } catch { /* ignore */ }
      }
    }
  } catch {
    return m.lockedExportFailed;
  } finally {
    if (bytes) {
      try { fnCall(u8Fill, bytes, 0); } catch { /* ignore */ }
    }
  }
}

/** Export one encrypted profile without opening a private session or contacting a relay. */
export function LockedBackup({ profiles, busy, send }: {
  profiles: readonly string[]; busy: boolean; send: (command: LockedExport) => Promise<ExportResult | undefined>;
}) {
  const [profile, setProfile] = useState(''), [consent, setConsent] = useState(false);
  const [notice, setNotice] = useState('');
  const hasSelected = containsProfile(profiles, profile);
  const eligible = !busy && consent && hasSelected;
  async function download() {
    if (!eligible) return;
    setConsent(false); setNotice('');
    const result = await send({ type: 'backup.exportLocked', profileId: profile, uncheckedAcknowledged: true });
    if (!result?.ok || !result.backupBytes || result.backupAuthentication !== 'not-checked') return;
    setNotice(downloadEncryptedBackup(result.backupBytes));
  }
  const options: ReactElement[] = [];
  if (arrayIsArray(profiles)) {
    let outIdx = 0;
    for (let i = 0; i < profiles.length; i++) {
      if (!objectHasOwn(profiles, i)) continue;
      const id: unknown = profiles[i];
      if (typeof id !== 'string') continue;
      objectDefineProperty(options, outIdx++, makePlainDesc(<option key={id} value={id}>{id}</option>));
    }
  }
  return <details className="panel">
    <summary>{m.lockedExportTitle}</summary>
    <p>{m.backupHelp}</p>
    <p className="warning"><strong>{m.unchecked}</strong> {m.uncheckedHelp}</p>
    <label htmlFor="locked-export-profile">{m.lockedExportProfile}</label>
    <select id="locked-export-profile" disabled={busy} value={profile}
      onChange={event => { setProfile(event.target.value); setConsent(false); setNotice(''); }}>
      <option value="">{m.lockedExportChoose}</option>
      {options}
    </select>
    <label className="checkbox-label">
      <input type="checkbox" checked={consent} disabled={busy || !hasSelected}
        onChange={event => setConsent(event.target.checked)} />{m.consent}
    </label>
    <button disabled={!eligible} onClick={() => { void download(); }}>{m.export}</button>
    {notice && <p role="status">{notice}</p>}
  </details>;
}
