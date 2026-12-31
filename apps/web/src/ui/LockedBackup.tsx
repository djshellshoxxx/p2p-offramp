import { useEffect, useRef, useState, type ReactElement } from 'react';
import { messages as m } from './messages.ts';

type LockedExport = { readonly type: 'backup.exportLocked'; readonly profileId: string; readonly uncheckedAcknowledged: true };
type ExportResult = { readonly ok: boolean; readonly backupBytes?: Uint8Array; readonly backupAuthentication?: 'not-checked' };

const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const NativeBlob = typeof Blob === 'function' ? Blob : null;
const NativePromise = Promise;
const NativeTypeError = TypeError;
const NativeUint8Array = Uint8Array;
const u8Fill = Uint8Array.prototype.fill;
const promiseProto = Promise.prototype;
const promiseThen = Promise.prototype.then;
const symbolIterator = Symbol.iterator;
const symbolSpecies = Symbol.species;
const symbolToStringTag = Symbol.toStringTag;
const origSpeciesGet = Object.getOwnPropertyDescriptor(Promise, symbolSpecies)?.get ?? null;
const arrayIsArray = Array.isArray;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIsExtensible = Object.isExtensible;
const objectPrototype = Object.prototype;
const reflectDeleteProperty = Reflect.deleteProperty;
const MAX_PROTO_DEPTH = 32;

const typedArrayProto = objectGetPrototypeOf(Uint8Array.prototype) as object;
const typedArrayTagGet = (() => {
  const d = objectGetOwnPropertyDescriptor(typedArrayProto, symbolToStringTag);
  return d && objectHasOwn(d, 'get') && typeof d.get === 'function'
    ? (d.get as (this: unknown) => unknown)
    : null;
})();
const typedArrayByteLengthGet = (() => {
  const d = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength');
  return d && objectHasOwn(d, 'get') && typeof d.get === 'function'
    ? (d.get as (this: Uint8Array) => number)
    : null;
})();
const typedArrayBufferGet = (() => {
  const d = objectGetOwnPropertyDescriptor(typedArrayProto, 'buffer');
  return d && objectHasOwn(d, 'get') && typeof d.get === 'function'
    ? (d.get as (this: Uint8Array) => ArrayBufferLike)
    : null;
})();
const arrayBufferDetachedGet = (() => {
  const d = objectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached');
  return d && objectHasOwn(d, 'get') && typeof d.get === 'function'
    ? (d.get as (this: ArrayBuffer) => boolean)
    : null;
})();

const NativeDocument = typeof document === 'object' && document !== null ? document : null;
const hasBrowserWindow = typeof Window === 'function';
const documentProto = typeof Document === 'function' ? Document.prototype : null;
const nativeDocProto = NativeDocument ? objectGetPrototypeOf(NativeDocument) : documentProto;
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

function captureSetterOnChain(start: object | null, prop: string): ((this: object, value: unknown) => void) | null {
  let cursor = start;
  for (let depth = 0; depth < MAX_PROTO_DEPTH && cursor !== null && cursor !== objectPrototype; depth++) {
    const desc = objectGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      return objectHasOwn(desc, 'set') && typeof desc.set === 'function'
        ? (desc.set as (this: object, value: unknown) => void)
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
const docCreateElement = captureMethodOnChain(nativeDocProto, 'createElement') ?? captureMethodOnChain(documentProto, 'createElement');
const docBodyGet = captureGetterOnChain(nativeDocProto, 'body') ?? captureGetterOnChain(documentProto, 'body');
const elementAppend = captureMethodOnChain(elementProto, 'append');
const anchorClick = captureMethodOnChain(htmlElementProto, 'click') ?? captureMethodOnChain(htmlAnchorProto, 'click');
const anchorRemove = captureMethodOnChain(elementProto, 'remove') ?? captureMethodOnChain(htmlAnchorProto, 'remove');
const anchorHrefSet = captureSetterOnChain(htmlAnchorProto, 'href');
const anchorDownloadSet = captureSetterOnChain(htmlAnchorProto, 'download');

function makeDesc(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = objectCreate(null) as { value: unknown; writable: boolean; enumerable: boolean; configurable: boolean };
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc as PropertyDescriptor;
}

function makePlainDesc(value: unknown): PropertyDescriptor {
  return makeDesc(value, true, true, true);
}

function makeSingleBlobParts(part: BlobPart): BlobPart[] {
  const parts = objectCreate(null) as Record<PropertyKey, unknown>;
  parts[0] = part;
  parts.length = 1;
  parts[symbolIterator] = function () {
    let yielded = false;
    const iter = objectCreate(null) as { next: () => { value: unknown; done: boolean } };
    iter.next = function () {
      const res = objectCreate(null) as { value: unknown; done: boolean };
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

function readOwnData(target: unknown, key: PropertyKey): unknown {
  if (!target || typeof target !== 'object') return undefined;
  try {
    const desc = objectGetOwnPropertyDescriptor(target, key);
    return desc && objectHasOwn(desc, 'value') ? desc.value : undefined;
  } catch {
    return undefined;
  }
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
  if (docCreateElement && (hasBrowserWindow || isOnProtoChain(doc, documentProto) || isOnProtoChain(doc, nativeDocProto))) {
    return fnCall(docCreateElement, doc, 'a') as HTMLAnchorElement;
  }
  if (hasBrowserWindow) throw new NativeTypeError('Document createElement is unavailable.');
  const fn = readChainProp(doc, 'createElement');
  if (typeof fn !== 'function') throw new NativeTypeError('Document createElement is unavailable.');
  return fnCall(fn as (this: object, tag: string) => unknown, doc, 'a') as HTMLAnchorElement;
}

function setAnchorProp(
  anchor: HTMLAnchorElement,
  prop: 'href' | 'download',
  setter: ((this: object, value: unknown) => void) | null,
  value: string,
): void {
  if (setter && (hasBrowserWindow || isOnProtoChain(anchor, htmlAnchorProto))) {
    fnCall(setter, anchor, value);
    return;
  }
  if (hasBrowserWindow) throw new NativeTypeError(`Anchor ${prop} setter is unavailable.`);
  objectDefineProperty(anchor, prop, makePlainDesc(value));
}

function appendToBody(doc: object, anchor: HTMLAnchorElement): void {
  const body = docBodyGet && (hasBrowserWindow || isOnProtoChain(doc, documentProto) || isOnProtoChain(doc, nativeDocProto))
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

function copyUint8Bytes(input: unknown): Uint8Array<ArrayBuffer> {
  if (!typedArrayTagGet || !typedArrayByteLengthGet || !typedArrayBufferGet || !input || typeof input !== 'object') {
    throw new NativeTypeError('Expected Uint8Array.');
  }
  if (fnCall(typedArrayTagGet, input) !== 'Uint8Array') {
    throw new NativeTypeError('Expected Uint8Array.');
  }
  const buf = fnCall(typedArrayBufferGet, input as Uint8Array);
  let detached = false;
  if (arrayBufferDetachedGet) {
    try { detached = fnCall(arrayBufferDetachedGet, buf as ArrayBuffer) === true; }
    catch { detached = false; }
  }
  if (detached) throw new NativeTypeError('Detached Uint8Array buffer.');
  const len = fnCall(typedArrayByteLengthGet, input as Uint8Array);
  const copy = new NativeUint8Array(len);
  for (let i = 0; i < len; i++) copy[i] = (input as Uint8Array)[i]!;
  return copy;
}

function scheduleRevokeUrl(targetUrl: string): void {
  if (!urlOwner || !nativeRevokeObjectURL) return;
  const revokeNow = () => {
    try { fnCall(nativeRevokeObjectURL, urlOwner, targetUrl); } catch { /* ignore */ }
  };
  if (nativeSetTimeout) {
    try {
      fnCall(nativeSetTimeout, globalThis, revokeNow, 1000);
      return;
    } catch {
      revokeNow();
      return;
    }
  }
  revokeNow();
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

function observeExportOutcome(
  value: unknown,
  onOk: (result: unknown) => void,
  onErr: () => void,
): void {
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

function containsProfile(profiles: readonly string[], target: string): boolean {
  if (!arrayIsArray(profiles) || typeof target !== 'string' || target.length === 0) return false;
  for (let i = 0; i < profiles.length; i++) {
    if (readOwnData(profiles, i) === target) return true;
  }
  return false;
}

/** The browser controls saving. An emitted download cannot authenticate the file. */
export function downloadEncryptedBackup(input: Uint8Array): string {
  let bytes: Uint8Array<ArrayBuffer> | null = null;
  let url: string | undefined;
  let link: HTMLAnchorElement | undefined;
  try {
    if (!NativeBlob || !urlOwner || !nativeCreateObjectURL || !nativeRevokeObjectURL) {
      throw new NativeTypeError('Download APIs are unavailable.');
    }
    const doc = readAmbientDocument();
    if (!doc) throw new NativeTypeError('Document is unavailable.');
    bytes = copyUint8Bytes(input);
    const blobOpts = objectCreate(null) as { type: string };
    blobOpts.type = 'application/octet-stream';
    const blob = new NativeBlob(makeSingleBlobParts(bytes), blobOpts);
    link = createAnchor(doc);
    url = fnCall(nativeCreateObjectURL, urlOwner, blob);
    setAnchorProp(link, 'href', anchorHrefSet, url);
    setAnchorProp(link, 'download', anchorDownloadSet, 'p2p-offramp-profile.backup.json');
    appendToBody(doc, link);
    clickAnchor(link);
    return m.exported;
  } catch {
    return m.lockedExportFailed;
  } finally {
    if (link !== undefined) {
      try { removeAnchor(link); } catch { /* ignore */ }
    }
    if (url !== undefined) {
      scheduleRevokeUrl(url);
    }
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
  const mounted = useRef(false);
  const pending = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const hasSelected = containsProfile(profiles, profile);
  const eligible = !busy && consent && hasSelected;
  function download() {
    if (!eligible || pending.current) return;
    pending.current = true;
    setConsent(false); setNotice('');
    const cmd = objectCreate(null) as {
      type: 'backup.exportLocked';
      profileId: string;
      uncheckedAcknowledged: true;
    };
    cmd.type = 'backup.exportLocked';
    cmd.profileId = profile;
    cmd.uncheckedAcknowledged = true;
    try {
      const outcome = send(cmd);
      observeExportOutcome(
        outcome,
        result => {
          pending.current = false;
          if (!mounted.current) return;
          const ok = readOwnData(result, 'ok');
          const backupBytes = readOwnData(result, 'backupBytes');
          const auth = readOwnData(result, 'backupAuthentication');
          if (ok !== true || !backupBytes || auth !== 'not-checked') return;
          setNotice(downloadEncryptedBackup(backupBytes as Uint8Array));
        },
        () => {
          pending.current = false;
          if (mounted.current) setNotice(m.lockedExportFailed);
        },
      );
    } catch {
      pending.current = false;
      if (mounted.current) setNotice(m.lockedExportFailed);
    }
  }
  const options: ReactElement[] = [];
  if (arrayIsArray(profiles)) {
    let outIdx = 0;
    for (let i = 0; i < profiles.length; i++) {
      const id = readOwnData(profiles, i);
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
    <button disabled={!eligible} onClick={() => { download(); }}>{m.export}</button>
    {notice && <p role="status">{notice}</p>}
  </details>;
}
