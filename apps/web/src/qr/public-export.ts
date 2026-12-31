import { MAX_CANDIDATE_TEXT_CHARS, QR_APP_CODES, fixedFailure, refuse, type QrAppCode, type QrAppResult } from './protocol.ts';

const PUBLIC_PREFIX = 'P2POFFRAMP:1:';
const MAX_PROTO_DEPTH = 32;

const NativeError = Error;
const NativePromise = Promise;
const NativeWeakSet = WeakSet;
const NativeBlob = typeof Blob === 'function' ? Blob : undefined;
const NativeURL = typeof URL === 'function' ? URL : undefined;
const urlCreateObjectURL = NativeURL && typeof NativeURL.createObjectURL === 'function' ? NativeURL.createObjectURL : undefined;
const urlRevokeObjectURL = NativeURL && typeof NativeURL.revokeObjectURL === 'function' ? NativeURL.revokeObjectURL : undefined;
const nativeSetTimeout = typeof globalThis.setTimeout === 'function' ? globalThis.setTimeout : undefined;
const symbolIterator = Symbol.iterator;
const symbolSpecies = Symbol.species;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectIsExtensible = Object.isExtensible;
const objectPrototype = Object.prototype;
const promisePrototype = NativePromise.prototype;
const promiseThen = promisePrototype.then;
const origSpeciesGet = objectGetOwnPropertyDescriptor(NativePromise, symbolSpecies)?.get;
const reflectDeleteProperty = Reflect.deleteProperty;
const weakSetAdd = NativeWeakSet.prototype.add;
const weakSetHas = NativeWeakSet.prototype.has;
const stringStartsWith = String.prototype.startsWith;
const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends readonly unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;

const navigatorProto = typeof Navigator === 'function' ? Navigator.prototype : null;
const navigatorClipboardGet = navigatorProto !== null
  ? objectGetOwnPropertyDescriptor(navigatorProto, 'clipboard')?.get
  : undefined;
const clipboardProto = typeof Clipboard === 'function' ? Clipboard.prototype : null;
const clipboardWriteText = clipboardProto !== null ? clipboardProto.writeText : undefined;
const docObj = typeof document !== 'undefined' ? document : null;
const docProto = typeof Document === 'function' ? Document.prototype : null;
const docBodyGet = docProto !== null
  ? objectGetOwnPropertyDescriptor(docProto, 'body')?.get
  : undefined;
const docCreateElement = docProto !== null ? docProto.createElement : undefined;
const anchorHrefSet = typeof HTMLAnchorElement === 'function'
  ? objectGetOwnPropertyDescriptor(HTMLAnchorElement.prototype, 'href')?.set
  : undefined;
const anchorDownloadSet = typeof HTMLAnchorElement === 'function'
  ? objectGetOwnPropertyDescriptor(HTMLAnchorElement.prototype, 'download')?.set
  : undefined;
const htmlElementClick = typeof HTMLElement === 'function' ? HTMLElement.prototype.click : undefined;
const elementRemove = typeof Element === 'function' ? Element.prototype.remove : undefined;
const elementAppend = typeof Element === 'function' ? Element.prototype.append : undefined;

const VALID_QR_CODES = objectCreate(null) as Record<string, QrAppCode>;
for (let i = 0; i < QR_APP_CODES.length; i++) {
  const code = QR_APP_CODES[i]!;
  VALID_QR_CODES[code] = code;
}

const trustedPromises = new NativeWeakSet<object>();
let clipboardOwner: object | null = null;

function makeDesc(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc;
}

function defData<T extends object>(target: T, key: string, value: unknown): T {
  objectDefineProperty(target, key, makeDesc(value, true, true, true));
  return target;
}

function shieldNonThenable<T extends object>(target: T): T {
  objectDefineProperty(target, 'then', makeDesc(undefined, false, false, false));
  return target;
}

function pinPromiseCtor<T>(promise: Promise<T>): Promise<T> {
  objectDefineProperty(promise, 'constructor', makeDesc(NativePromise, false, false, false));
  fnCall(weakSetAdd, trustedPromises, promise);
  return promise;
}

function ownData(obj: unknown, key: string): { readonly present: boolean; readonly value: unknown } | null {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return null;
  try {
    const desc = objectGetOwnPropertyDescriptor(obj, key);
    if (desc === undefined) return { __proto__: null, present: false, value: undefined } as unknown as {
      readonly present: boolean;
      readonly value: unknown;
    };
    if (objectGetOwnPropertyDescriptor(desc, 'value') === undefined) return null;
    return { __proto__: null, present: true, value: desc.value } as unknown as {
      readonly present: boolean;
      readonly value: unknown;
    };
  } catch {
    return null;
  }
}

function hasProto(obj: object, target: object): boolean {
  try {
    let cur: object | null = objectGetPrototypeOf(obj);
    for (let depth = 0; depth < 8 && cur !== null; depth++) {
      if (cur === target) return true;
      cur = objectGetPrototypeOf(cur);
    }
  } catch {
    return false;
  }
  return false;
}

function hasNonObjectProtoThen(obj: object): boolean {
  let proto: object | null;
  try {
    proto = objectGetPrototypeOf(obj);
  } catch {
    return true;
  }
  for (let depth = 0; depth < MAX_PROTO_DEPTH; depth++) {
    if (proto === null || proto === objectPrototype) return false;
    try {
      if (objectGetOwnPropertyDescriptor(proto, 'then') !== undefined) return true;
      proto = objectGetPrototypeOf(proto);
    } catch {
      return true;
    }
  }
  return true;
}

function getTrustedMethod(target: unknown, key: string): ((...args: unknown[]) => unknown) | null {
  if (target === null || typeof target !== 'object') return null;
  try {
    let cur: object | null = target;
    for (let depth = 0; depth < 8 && cur !== null && cur !== objectPrototype; depth++) {
      const desc = objectGetOwnPropertyDescriptor(cur, key);
      if (desc !== undefined) {
        if (objectGetOwnPropertyDescriptor(desc, 'value') === undefined) return null;
        return typeof desc.value === 'function' ? (desc.value as (...args: unknown[]) => unknown) : null;
      }
      cur = objectGetPrototypeOf(cur);
    }
  } catch {
    return null;
  }
  return null;
}

function makeSinglePartIterable(part: BlobPart): BlobPart[] {
  const iterable = objectCreate(null) as Record<PropertyKey, unknown>;
  iterable[symbolIterator] = function iterator() {
    let done = false;
    const it = objectCreate(null) as Record<string, unknown>;
    it.next = function next() {
      const step = objectCreate(null) as Record<string, unknown>;
      if (done) {
        step.value = undefined;
        step.done = true;
        return step;
      }
      done = true;
      step.value = part;
      step.done = false;
      return step;
    };
    return it;
  };
  return iterable as unknown as BlobPart[];
}

function makeOkResult(): QrAppResult {
  const out = {};
  defData(out, 'ok', true);
  return objectFreeze(shieldNonThenable(out)) as unknown as QrAppResult;
}

function makeCodeFailure(code: QrAppCode): { readonly ok: false; readonly code: QrAppCode } {
  const out = {};
  defData(out, 'ok', false);
  defData(out, 'code', code);
  return objectFreeze(shieldNonThenable(out)) as unknown as { readonly ok: false; readonly code: QrAppCode };
}

function makeFailureResult(error: unknown): { readonly ok: false; readonly code: QrAppCode } {
  const raw = fixedFailure(error);
  const codeProp = ownData(raw, 'code');
  const rawCode = codeProp !== null && codeProp.present && typeof codeProp.value === 'string' ? codeProp.value : '';
  const code: QrAppCode = VALID_QR_CODES[rawCode] ?? 'UNAVAILABLE';
  return makeCodeFailure(code);
}

function isValidPublicQrText(text: unknown): text is string {
  return typeof text === 'string'
    && text.length <= MAX_CANDIDATE_TEXT_CHARS
    && fnCall(stringStartsWith, text, PUBLIC_PREFIX);
}

function safeInvoke<A>(fn: (arg: A) => void, arg: A, fallbackErr: ((err: unknown) => void) | null): void {
  try {
    fn(arg);
  } catch (err) {
    if (fallbackErr !== null) {
      try { fallbackErr(err); } catch { /* swallow secondary handler error */ }
    }
  }
}

async function awaitPinnedPromise(promise: Promise<unknown>, safeOk: (val: unknown) => void, safeErr: (err: unknown) => void): Promise<void> {
  let value: unknown;
  try {
    value = await promise;
  } catch (err) {
    safeErr(err);
    return;
  }
  safeOk(value);
}

function isSpeciesIntact(): boolean {
  try {
    const desc = objectGetOwnPropertyDescriptor(NativePromise, symbolSpecies);
    return desc !== undefined
      && objectGetOwnPropertyDescriptor(desc, 'value') === undefined
      && desc.get === origSpeciesGet;
  } catch {
    return false;
  }
}

function observeOutcome(value: unknown, onOk: (val: unknown) => void, onErr: (err: unknown) => void): void {
  const safeErr = (err: unknown) => safeInvoke(onErr, err, null);
  const safeOk = (val: unknown) => safeInvoke(onOk, val, safeErr);

  if (value !== null && typeof value === 'object') {
    if (fnCall(weakSetHas, trustedPromises, value)) {
      awaitPinnedPromise(value as Promise<unknown>, safeOk, safeErr);
      return;
    }

    let proto: object | null;
    try {
      proto = objectGetPrototypeOf(value);
    } catch {
      safeErr(new NativeError('INVALID_PROMISE'));
      return;
    }

    if (proto === promisePrototype) {
      let ownCtor: PropertyDescriptor | undefined;
      try {
        ownCtor = objectGetOwnPropertyDescriptor(value, 'constructor');
      } catch {
        safeErr(new NativeError('INVALID_PROMISE'));
        return;
      }

      if (ownCtor !== undefined) {
        if (
          objectGetOwnPropertyDescriptor(ownCtor, 'value') !== undefined
          && ownCtor.value === NativePromise
          && isSpeciesIntact()
        ) {
          try {
            fnCall(promiseThen, value as Promise<unknown>, safeOk, safeErr);
            return;
          } catch {
            safeErr(new NativeError('INVALID_PROMISE'));
            return;
          }
        }
        safeErr(new NativeError('INVALID_PROMISE'));
        return;
      }

      let extensible = false;
      try {
        extensible = objectIsExtensible(value);
      } catch {
        safeErr(new NativeError('INVALID_PROMISE'));
        return;
      }

      if (extensible) {
        let defined = false;
        let attached = false;
        try {
          objectDefineProperty(value, 'constructor', makeDesc(undefined, true, false, true));
          defined = true;
          fnCall(promiseThen, value as Promise<unknown>, safeOk, safeErr);
          attached = true;
        } catch {
          attached = false;
        } finally {
          if (defined) {
            try { reflectDeleteProperty(value, 'constructor'); } catch { /* ignore cleanup error */ }
          }
        }
        if (attached) return;
      }
      safeErr(new NativeError('INVALID_PROMISE'));
      return;
    }
  }

  if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
    const thenProp = ownData(value, 'then');
    if (thenProp === null || (thenProp.present && thenProp.value !== undefined) || hasNonObjectProtoThen(value as object)) {
      safeErr(new NativeError('INVALID_THENABLE'));
      return;
    }
  }
  safeOk(value);
}

function resolveClipboard(): { readonly clipboard: unknown; readonly writeText: (text: string) => unknown } {
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  if (nav === null || typeof nav !== 'object') refuse('UNAVAILABLE');
  let clipboard: unknown = null;
  if (navigatorProto !== null && typeof navigatorClipboardGet === 'function' && hasProto(nav, navigatorProto)) {
    try {
      clipboard = fnCall(navigatorClipboardGet, nav);
    } catch {
      clipboard = null;
    }
  } else {
    const prop = ownData(nav, 'clipboard');
    if (prop !== null && prop.present) clipboard = prop.value;
  }
  if (clipboard === null || typeof clipboard !== 'object') refuse('UNAVAILABLE');

  if (clipboardProto !== null && typeof clipboardWriteText === 'function' && hasProto(clipboard, clipboardProto)) {
    return {
      __proto__: null,
      clipboard,
      writeText: (t: string) => fnCall(clipboardWriteText, clipboard as Clipboard, t),
    } as unknown as { readonly clipboard: unknown; readonly writeText: (text: string) => unknown };
  }
  const writeFn = getTrustedMethod(clipboard, 'writeText');
  if (writeFn === null) refuse('UNAVAILABLE');
  return {
    __proto__: null,
    clipboard,
    writeText: (t: string) => fnCall(writeFn, clipboard, t),
  } as unknown as { readonly clipboard: unknown; readonly writeText: (text: string) => unknown };
}

/** The caller supplies only a current confirmed public code; physical clipboard admission survives UI cancellation. */
export function copyPublicQrText(text: string): Promise<QrAppResult> {
  return pinPromiseCtor(new NativePromise<QrAppResult>(resolve => {
    if (clipboardOwner !== null) {
      resolve(makeCodeFailure('BUSY'));
      return;
    }
    const owner = objectCreate(null) as object;
    clipboardOwner = owner;
    let settled = false;

    const finish = (result: QrAppResult) => {
      if (settled) return;
      settled = true;
      if (clipboardOwner === owner) clipboardOwner = null;
      resolve(result);
    };

    try {
      if (!isValidPublicQrText(text)) refuse('INVALID_INPUT');
      const clip = resolveClipboard();
      observeOutcome(
        clip.writeText(text),
        () => finish(makeOkResult()),
        err => finish(makeFailureResult(err)),
      );
    } catch (error) {
      finish(makeFailureResult(error));
    }
  }));
}

export function downloadPublicQrText(text: string): void {
  if (!isValidPublicQrText(text)) refuse('INVALID_INPUT');
  const BlobCtor = NativeBlob ?? (typeof Blob === 'function' ? Blob : undefined);
  const createUrl = urlCreateObjectURL ?? (typeof URL === 'function' ? URL.createObjectURL : undefined);
  const revokeUrl = urlRevokeObjectURL ?? (typeof URL === 'function' ? URL.revokeObjectURL : undefined);
  const doc = docObj ?? (typeof document !== 'undefined' ? document : null);
  if (typeof BlobCtor !== 'function' || typeof createUrl !== 'function' || typeof revokeUrl !== 'function' || doc === null || typeof doc !== 'object') {
    refuse('UNAVAILABLE');
  }

  let body: unknown = null;
  if (docProto !== null && typeof docBodyGet === 'function') {
    if (!hasProto(doc, docProto)) refuse('UNAVAILABLE');
    try {
      body = fnCall(docBodyGet, doc);
    } catch {
      refuse('UNAVAILABLE');
    }
  } else {
    const bodyProp = ownData(doc, 'body');
    if (bodyProp !== null && bodyProp.present) body = bodyProp.value;
  }
  if (body === null || typeof body !== 'object') refuse('UNAVAILABLE');

  const createEl = typeof docCreateElement === 'function' ? docCreateElement : getTrustedMethod(doc, 'createElement');
  if (typeof createEl !== 'function') refuse('UNAVAILABLE');

  const blobOpts = objectCreate(null) as Record<string, string>;
  blobOpts.type = 'text/plain;charset=utf-8';
  const url = fnCall(createUrl, NativeURL ?? URL, new BlobCtor(makeSinglePartIterable(text), blobOpts as BlobPropertyBag));
  let anchor: HTMLAnchorElement | null = null;
  try {
    anchor = fnCall(createEl, doc, 'a') as HTMLAnchorElement;
    if (anchor === null || typeof anchor !== 'object') refuse('UNAVAILABLE');
    if (typeof anchorHrefSet === 'function' && typeof anchorDownloadSet === 'function') {
      fnCall(anchorHrefSet, anchor, url);
      fnCall(anchorDownloadSet, anchor, 'p2p-offramp-public-qr.txt');
    } else {
      defData(anchor, 'href', url);
      defData(anchor, 'download', 'p2p-offramp-public-qr.txt');
    }
    const appendFn = typeof elementAppend === 'function' ? elementAppend : getTrustedMethod(body, 'append');
    const clickFn = typeof htmlElementClick === 'function' ? htmlElementClick : getTrustedMethod(anchor, 'click');
    if (typeof appendFn !== 'function' || typeof clickFn !== 'function') refuse('UNAVAILABLE');
    fnCall(appendFn, body as Element, anchor);
    fnCall(clickFn, anchor);
  } finally {
    if (anchor !== null) {
      try {
        const removeFn = typeof elementRemove === 'function' ? elementRemove : getTrustedMethod(anchor, 'remove');
        if (typeof removeFn === 'function') fnCall(removeFn, anchor);
      } catch { /* ignore DOM cleanup error */ }
    }
    let scheduled = false;
    if (typeof nativeSetTimeout === 'function') {
      try {
        fnCall(nativeSetTimeout, globalThis, () => {
          try { fnCall(revokeUrl, NativeURL ?? URL, url); } catch { /* ignore revoke error */ }
        }, 1000);
        scheduled = true;
      } catch {
        scheduled = false;
      }
    }
    if (!scheduled) {
      try { fnCall(revokeUrl, NativeURL ?? URL, url); } catch { /* ignore revoke error */ }
    }
  }
}
