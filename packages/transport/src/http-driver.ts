/** Bounded injected HTTP I/O within an issued G05 scope. This driver issues no consent or route evidence. */
import type { RouteError, TransportResult } from '../../schemas/index.ts';
import type { TransportScope } from './policy.ts';

export const MAX_HTTP_BYTES = 65536;
export const MAX_HTTP_OPERATIONS = 8;
export const MAX_HTTP_READS = 1024;
export interface HttpResponsePort {
  readonly ok: boolean;
  readonly redirected: boolean;
  readonly url: string;
  readonly headers: Pick<Headers, 'get'>;
  readonly body: ReadableStream<Uint8Array> | null;
  /** Fetch Response.type. A port that omits it promises an unfiltered header list. */
  readonly type?: string;
}
export type HttpFetchPort = (url: string, init: RequestInit) => Promise<HttpResponsePort>;

const nativeApply = Reflect.apply;
const nativeCreate = Object.create;
const nativeDefineProperty = Object.defineProperty;
const nativeFreeze = Object.freeze;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeGetPrototypeOf = Object.getPrototypeOf;
const nativeHasOwn = Object.hasOwn;
const objectProto = Object.prototype;
const NativeTypeError = TypeError;
const NativeURL = URL;
const NativeUint8Array = Uint8Array;
const nativeUint8ArrayProto = Uint8Array.prototype;
const stringCharCodeAt = String.prototype.charCodeAt;

const urlProtocolGet = nativeGetOwnPropertyDescriptor(URL.prototype, 'protocol')!.get!;
const urlUsernameGet = nativeGetOwnPropertyDescriptor(URL.prototype, 'username')!.get!;
const urlPasswordGet = nativeGetOwnPropertyDescriptor(URL.prototype, 'password')!.get!;
const urlHashGet = nativeGetOwnPropertyDescriptor(URL.prototype, 'hash')!.get!;
const urlHrefGet = nativeGetOwnPropertyDescriptor(URL.prototype, 'href')!.get!;

const typedArrayProto = nativeGetPrototypeOf(Uint8Array.prototype) as object;
const typedArrayToStringTagGet = nativeGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get!;
const typedArrayByteLengthGet = nativeGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get!;
const typedArrayByteOffsetGet = nativeGetOwnPropertyDescriptor(typedArrayProto, 'byteOffset')!.get!;
const typedArrayBufferGet = nativeGetOwnPropertyDescriptor(typedArrayProto, 'buffer')!.get!;
const typedArraySet = (typedArrayProto as { set: (src: ArrayLike<number>, offset?: number) => void }).set;
const typedArrayFill = (typedArrayProto as { fill: (value: number) => Uint8Array }).fill;
const arrayBufferByteLengthGet = nativeGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const arrayBufferDetachedGet = nativeGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get;
const arrayBufferResizableGet = nativeGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'resizable')?.get;

const headersHas = typeof Headers === 'function' ? Headers.prototype.has : undefined;
const headersGet = typeof Headers === 'function' ? Headers.prototype.get : undefined;
const abortSignalAbortedGet = typeof AbortSignal === 'function' ? nativeGetOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')?.get : undefined;
const eventTargetAdd = typeof EventTarget === 'function' ? EventTarget.prototype.addEventListener : undefined;
const eventTargetRemove = typeof EventTarget === 'function' ? EventTarget.prototype.removeEventListener : undefined;
const readableStreamLockedGet = typeof ReadableStream === 'function' ? nativeGetOwnPropertyDescriptor(ReadableStream.prototype, 'locked')?.get : undefined;
const readableStreamGetReader = typeof ReadableStream === 'function' ? ReadableStream.prototype.getReader : undefined;
const nativeReaderProto = typeof ReadableStreamDefaultReader === 'function' ? ReadableStreamDefaultReader.prototype : undefined;
const readerRead = typeof ReadableStreamDefaultReader === 'function' ? ReadableStreamDefaultReader.prototype.read : undefined;
const readerCancel = typeof ReadableStreamDefaultReader === 'function' ? ReadableStreamDefaultReader.prototype.cancel : undefined;
const responseOkGet = typeof Response === 'function' ? nativeGetOwnPropertyDescriptor(Response.prototype, 'ok')?.get : undefined;
const responseRedirectedGet = typeof Response === 'function' ? nativeGetOwnPropertyDescriptor(Response.prototype, 'redirected')?.get : undefined;
const responseUrlGet = typeof Response === 'function' ? nativeGetOwnPropertyDescriptor(Response.prototype, 'url')?.get : undefined;
const responseTypeGet = typeof Response === 'function' ? nativeGetOwnPropertyDescriptor(Response.prototype, 'type')?.get : undefined;
const responseHeadersGet = typeof Response === 'function' ? nativeGetOwnPropertyDescriptor(Response.prototype, 'headers')?.get : undefined;
const responseBodyGet = typeof Response === 'function' ? nativeGetOwnPropertyDescriptor(Response.prototype, 'body')?.get : undefined;

const IDENTITY_CODES = nativeFreeze([105, 100, 101, 110, 116, 105, 116, 121]);
const MAX_PROTO_DEPTH = 32;

interface ReaderHandle {
  readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly native: boolean;
}

function defineProp(target: object, key: PropertyKey, value: unknown): void {
  const desc = nativeCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  nativeDefineProperty(target, key, desc);
}

function ownDataValue(target: object, key: PropertyKey): { readonly found: boolean; readonly value: unknown } {
  const desc = nativeGetOwnPropertyDescriptor(target, key);
  if (desc === undefined || !nativeHasOwn(desc, 'value')) return { found: false, value: undefined };
  return { found: true, value: desc.value };
}

function readNonObjectProto(target: object, key: PropertyKey): unknown {
  let current: object | null = target;
  for (let depth = 0; current !== null && current !== objectProto && depth < MAX_PROTO_DEPTH; depth++) {
    const desc = nativeGetOwnPropertyDescriptor(current, key);
    if (desc !== undefined) {
      if (nativeHasOwn(desc, 'get')) {
        const getter = desc.get;
        return typeof getter === 'function' ? nativeApply(getter, target, []) : undefined;
      }
      return desc.value;
    }
    current = nativeGetPrototypeOf(current);
  }
  return undefined;
}

function hasProto(target: object, proto: object): boolean {
  let current: object | null = nativeGetPrototypeOf(target);
  for (let depth = 0; current !== null && depth < MAX_PROTO_DEPTH; depth++) {
    if (current === proto) return true;
    current = nativeGetPrototypeOf(current);
  }
  return false;
}

function isRealUint8Array(value: unknown): value is Uint8Array {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return nativeApply(typedArrayToStringTagGet, value, []) === 'Uint8Array';
  } catch {
    return false;
  }
}

function isDetached(arr: Uint8Array): boolean {
  const buf = nativeApply(typedArrayBufferGet, arr, []);
  if (arrayBufferDetachedGet !== undefined) {
    try {
      return nativeApply(arrayBufferDetachedGet, buf, []) === true;
    } catch {
      return false;
    }
  }
  return false;
}

function isPlainFixedArrayBuffer(buf: unknown, expectedByteLength: number): boolean {
  if (typeof buf !== 'object' || buf === null) return false;
  try {
    // ArrayBuffer.prototype.byteLength rejects SharedArrayBuffer and non-ArrayBuffer receivers.
    const byteLen = nativeApply(arrayBufferByteLengthGet, buf, []) as number;
    if (byteLen !== expectedByteLength) return false;
    if (arrayBufferDetachedGet !== undefined && nativeApply(arrayBufferDetachedGet, buf, []) === true) return false;
    if (arrayBufferResizableGet !== undefined && nativeApply(arrayBufferResizableGet, buf, []) === true) return false;
    return true;
  } catch {
    return false;
  }
}

function getByteLength(arr: Uint8Array): number {
  return nativeApply(typedArrayByteLengthGet, arr, []) as number;
}

function wipeBytes(arr: Uint8Array): void {
  try {
    if (!isDetached(arr)) nativeApply(typedArrayFill, arr, [0]);
  } catch {
    /* Best-effort zeroization; never throw from cleanup. */
  }
}

function isValidIsolatedCopy(candidate: unknown, expectedLength: number, srcBuffer: unknown): candidate is Uint8Array {
  if (!isRealUint8Array(candidate)) return false;
  if (nativeGetPrototypeOf(candidate) !== nativeUint8ArrayProto) return false;
  if ((nativeApply(typedArrayByteOffsetGet, candidate, []) as number) !== 0) return false;
  if (getByteLength(candidate) !== expectedLength) return false;
  const copyBuf = nativeApply(typedArrayBufferGet, candidate, []);
  if (copyBuf === srcBuffer) return false;
  return isPlainFixedArrayBuffer(copyBuf, expectedLength);
}

function allocateDetachedPostBody(src: Uint8Array, length: number): Uint8Array | null {
  const srcBuf = nativeApply(typedArrayBufferGet, src, []);
  let copy: unknown;
  try {
    copy = new Uint8Array(length);
  } catch {
    copy = new NativeUint8Array(length);
  }
  const dest: Uint8Array = isValidIsolatedCopy(copy, length, srcBuf)
    ? copy
    : new NativeUint8Array(length);
  try {
    if (isDetached(src) || getByteLength(src) !== length) {
      wipeBytes(dest);
      return null;
    }
    nativeApply(typedArraySet, dest, [src]);
    return dest;
  } catch {
    wipeBytes(dest);
    return null;
  }
}

function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0b || code === 0x0c;
}

function parseContentLength(value: string): number | null {
  const len = value.length;
  if (len === 0 || len > 6) return null;
  const first = nativeApply(stringCharCodeAt, value, [0]);
  if (first < 48 || first > 57) return null;
  if (first === 48) return len === 1 ? 0 : null;
  let total = first - 48;
  for (let i = 1; i < len; i++) {
    const code = nativeApply(stringCharCodeAt, value, [i]);
    if (code < 48 || code > 57) return null;
    total = total * 10 + (code - 48);
  }
  return total;
}

function classifyContentEncoding(coding: string): 'empty' | 'identity' | 'other' {
  let start = 0;
  let end = coding.length;
  while (start < end && isAsciiWhitespace(nativeApply(stringCharCodeAt, coding, [start]))) start++;
  while (end > start && isAsciiWhitespace(nativeApply(stringCharCodeAt, coding, [end - 1]))) end--;
  const len = end - start;
  if (len === 0) return 'empty';
  if (len !== 8) return 'other';
  for (let i = 0; i < 8; i++) {
    let code = nativeApply(stringCharCodeAt, coding, [start + i]);
    if (code >= 65 && code <= 90) code += 32;
    if (code !== IDENTITY_CODES[i]) return 'other';
  }
  return 'identity';
}

function readHeader(headers: Pick<Headers, 'get'>, name: string): unknown {
  if (typeof headers !== 'object' || headers === null) throw new NativeTypeError('Invalid headers');
  if (headersHas !== undefined && headersGet !== undefined) {
    let isNative = false;
    try {
      nativeApply(headersHas, headers, [name]);
      isNative = true;
    } catch {
      isNative = false;
    }
    if (isNative) return nativeApply(headersGet, headers, [name]);
  }
  const getFn = readNonObjectProto(headers, 'get');
  if (typeof getFn !== 'function') throw new NativeTypeError('Invalid headers');
  return nativeApply(getFn, headers, [name]);
}

/** True only when Content-Length positively describes the bytes the body stream yields.
 * Fetch removes content codings before exposing the body, while Content-Length keeps the encoded size.
 * A CORS-filtered response hides Content-Encoding but exposes Content-Length, so absence proves nothing there.
 */
function declaresBodyLength(headers: Pick<Headers, 'get'>, type: unknown): boolean {
  const coding = readHeader(headers, 'content-encoding');
  if (coding !== null && typeof coding !== 'string') throw new NativeTypeError('Invalid content-encoding header');
  // An empty coding list means no coding was applied, exactly like a missing header.
  const kind = coding === null ? 'empty' : classifyContentEncoding(coding);
  // A visible coding is authoritative: only an explicit identity coding leaves the length unchanged.
  if (kind === 'identity') return true;
  if (kind === 'other') return false;
  // A missing coding proves identity only on an unfiltered header list.
  return type === undefined || type === 'basic' || type === 'default';
}

function isSignalAborted(signal: unknown): boolean {
  if (typeof signal !== 'object' || signal === null) return true;
  if (abortSignalAbortedGet !== undefined) {
    try {
      return nativeApply(abortSignalAbortedGet, signal, []) !== false;
    } catch {
      /* Structural mock signal fallback below. */
    }
  }
  try {
    return readNonObjectProto(signal, 'aborted') !== false;
  } catch {
    return true;
  }
}

function isScopeCurrent(scope: unknown): boolean {
  if (typeof scope !== 'object' || scope === null) return false;
  try {
    const currentFn = readNonObjectProto(scope, 'current');
    if (typeof currentFn !== 'function') return false;
    return nativeApply(currentFn, scope, []) === true;
  } catch {
    return false;
  }
}

function isCancelled(scope: unknown, signal: unknown): boolean {
  return isSignalAborted(signal) || !isScopeCurrent(scope);
}

function attachAbortListener(signal: unknown, listener: () => void): void {
  if (typeof signal !== 'object' || signal === null) throw new NativeTypeError('Invalid signal');
  const opts = nativeCreate(null) as AddEventListenerOptions;
  defineProp(opts, 'once', true);
  if (eventTargetAdd !== undefined && abortSignalAbortedGet !== undefined) {
    let isNative = false;
    try {
      nativeApply(abortSignalAbortedGet, signal, []);
      isNative = true;
    } catch {
      isNative = false;
    }
    if (isNative) {
      nativeApply(eventTargetAdd, signal, ['abort', listener, opts]);
      return;
    }
  }
  const addFn = readNonObjectProto(signal, 'addEventListener');
  if (typeof addFn !== 'function') throw new NativeTypeError('Invalid signal');
  nativeApply(addFn, signal, ['abort', listener, opts]);
}

function detachAbortListener(signal: unknown, listener: () => void): void {
  if (typeof signal !== 'object' || signal === null) return;
  try {
    if (eventTargetRemove !== undefined && abortSignalAbortedGet !== undefined) {
      let isNative = false;
      try {
        nativeApply(abortSignalAbortedGet, signal, []);
        isNative = true;
      } catch {
        isNative = false;
      }
      if (isNative) {
        nativeApply(eventTargetRemove, signal, ['abort', listener]);
        return;
      }
    }
    const removeFn = readNonObjectProto(signal, 'removeEventListener');
    if (typeof removeFn === 'function') nativeApply(removeFn, signal, ['abort', listener]);
  } catch {
    /* Cleanup must never throw or block zeroization / slot release. */
  }
}

function acquireReader(body: unknown): ReaderHandle | undefined {
  if (body === null || body === undefined) return undefined;
  if (typeof body !== 'object') throw new NativeTypeError('Invalid response body');
  if (readableStreamLockedGet !== undefined && readableStreamGetReader !== undefined) {
    let isNativeStream = false;
    try {
      nativeApply(readableStreamLockedGet, body, []);
      isNativeStream = true;
    } catch {
      isNativeStream = false;
    }
    if (isNativeStream) {
      const reader = nativeApply(readableStreamGetReader, body, []) as ReadableStreamDefaultReader<Uint8Array>;
      return { reader, native: true };
    }
  }
  const getReaderFn = readNonObjectProto(body, 'getReader');
  if (typeof getReaderFn !== 'function') throw new NativeTypeError('Invalid response body');
  const reader = nativeApply(getReaderFn, body, []) as ReadableStreamDefaultReader<Uint8Array>;
  if (typeof reader !== 'object' || reader === null) throw new NativeTypeError('Invalid stream reader');
  const native = nativeReaderProto !== undefined && hasProto(reader, nativeReaderProto);
  return { reader, native };
}

function readNextChunk(handle: ReaderHandle): Promise<unknown> {
  if (handle.native && readerRead !== undefined) {
    return nativeApply(readerRead, handle.reader, []) as Promise<unknown>;
  }
  const readFn = readNonObjectProto(handle.reader, 'read');
  if (typeof readFn !== 'function') throw new NativeTypeError('Invalid stream reader');
  return nativeApply(readFn, handle.reader, []) as Promise<unknown>;
}

function suppressRejection(promise: unknown): void {
  void (async (): Promise<void> => {
    try { await promise; } catch { /* Suppress detached rejection without SpeciesConstructor or Promise.prototype.then. */ }
  })();
}

function cancelReaderSyncSafe(handle: ReaderHandle | undefined, fireAndForget: boolean): unknown {
  if (handle === undefined) return undefined;
  try {
    let promise: unknown;
    if (handle.native && readerCancel !== undefined) {
      promise = nativeApply(readerCancel, handle.reader, []);
    } else {
      const cancelFn = readNonObjectProto(handle.reader, 'cancel');
      if (typeof cancelFn !== 'function') return undefined;
      promise = nativeApply(cancelFn, handle.reader, []);
    }
    if (fireAndForget && promise !== null && typeof promise === 'object') {
      suppressRejection(promise);
    }
    return promise;
  } catch {
    return undefined;
  }
}

function readResponseFields(response: unknown): {
  readonly ok: unknown;
  readonly redirected: unknown;
  readonly url: unknown;
  readonly type: unknown;
  readonly headers: unknown;
  readonly body: unknown;
} {
  if (typeof response !== 'object' || response === null) throw new NativeTypeError('Invalid response');
  if (
    responseOkGet !== undefined &&
    responseRedirectedGet !== undefined &&
    responseUrlGet !== undefined &&
    responseTypeGet !== undefined &&
    responseHeadersGet !== undefined &&
    responseBodyGet !== undefined
  ) {
    let isNative = false;
    let okValue: unknown;
    try {
      okValue = nativeApply(responseOkGet, response, []);
      isNative = true;
    } catch {
      isNative = false;
    }
    if (isNative) {
      return {
        body: nativeApply(responseBodyGet, response, []),
        ok: okValue,
        redirected: nativeApply(responseRedirectedGet, response, []),
        url: nativeApply(responseUrlGet, response, []),
        type: nativeApply(responseTypeGet, response, []),
        headers: nativeApply(responseHeadersGet, response, []),
      };
    }
  }
  return {
    body: readNonObjectProto(response, 'body'),
    ok: readNonObjectProto(response, 'ok'),
    redirected: readNonObjectProto(response, 'redirected'),
    url: readNonObjectProto(response, 'url'),
    type: readNonObjectProto(response, 'type'),
    headers: readNonObjectProto(response, 'headers'),
  };
}

function isRouteError(value: unknown): value is RouteError {
  return (
    value === 'INVALID_ENDPOINT' ||
    value === 'POLICY_BLOCKED' ||
    value === 'CANCELLED' ||
    value === 'LIMIT_EXCEEDED' ||
    value === 'ROUTE_UNAVAILABLE' ||
    value === 'TIMEOUT'
  );
}

const fail = (error: RouteError): TransportResult<never> => nativeFreeze({ ok: false, error });

/** Construct only with a reviewed fetch implementation. The caller binds URL to its trusted registry grant.
 * No default fetch, redirect retry, credentials, route fallback or publication retry exists.
 * Slots remain occupied until native fetch/read settles, even when scope.run has returned cancellation.
 */
export class BoundedHttpDriver {
  readonly #fetch: HttpFetchPort;
  #pending = 0;
  constructor(fetch: HttpFetchPort) {
    if (typeof fetch !== 'function') throw new NativeTypeError('BoundedHttpDriver requires a fetch function.');
    this.#fetch = fetch;
  }
  get pending(): number { return this.#pending; }
  async request(scope: TransportScope, endpoint: string, body?: Uint8Array): Promise<TransportResult<Uint8Array>> {
    let pinnedHref: string;
    let payload: Uint8Array | undefined;
    try {
      if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 2048) return fail('INVALID_ENDPOINT');
      for (let i = 0; i < endpoint.length; i++) {
        if (nativeApply(stringCharCodeAt, endpoint, [i]) === 0x23) return fail('INVALID_ENDPOINT');
      }
      const url = new NativeURL(endpoint);
      const protocol = nativeApply(urlProtocolGet, url, []) as string;
      const username = nativeApply(urlUsernameGet, url, []) as string;
      const password = nativeApply(urlPasswordGet, url, []) as string;
      const hash = nativeApply(urlHashGet, url, []) as string;
      pinnedHref = nativeApply(urlHrefGet, url, []) as string;
      if (protocol !== 'https:' || username !== '' || password !== '' || hash !== '' || pinnedHref !== endpoint) {
        return fail('INVALID_ENDPOINT');
      }
      if (body !== undefined) {
        if (!isRealUint8Array(body) || isDetached(body)) return fail('INVALID_ENDPOINT');
        const length = getByteLength(body);
        if (length > MAX_HTTP_BYTES) return fail('LIMIT_EXCEEDED');
        const copy = allocateDetachedPostBody(body, length);
        if (copy === null) return fail('INVALID_ENDPOINT');
        payload = copy;
      }
    } catch {
      if (payload !== undefined) wipeBytes(payload);
      return fail('INVALID_ENDPOINT');
    }

    let scopeRun: TransportScope['run'];
    try {
      if (typeof scope !== 'object' || scope === null) {
        if (payload !== undefined) wipeBytes(payload);
        return fail('CANCELLED');
      }
      if (!isScopeCurrent(scope) || isSignalAborted(readNonObjectProto(scope, 'signal'))) {
        if (payload !== undefined) wipeBytes(payload);
        return fail('CANCELLED');
      }
      const runFn = readNonObjectProto(scope, 'run');
      if (typeof runFn !== 'function') {
        if (payload !== undefined) wipeBytes(payload);
        return fail('CANCELLED');
      }
      scopeRun = runFn as TransportScope['run'];
    } catch {
      if (payload !== undefined) wipeBytes(payload);
      return fail('CANCELLED');
    }

    if (this.#pending >= MAX_HTTP_OPERATIONS) {
      if (payload !== undefined) wipeBytes(payload);
      return fail('LIMIT_EXCEEDED');
    }

    this.#pending++;
    let invoked = false;
    let outerSettled = false;
    let payloadWiped = false;
    let released = false;
    let producedResult: TransportResult<Uint8Array> | undefined;
    let capturedSignal: unknown;
    let cancelActiveReader: (() => void) | undefined;
    const wipePayload = (): void => {
      if (payloadWiped) return;
      payloadWiped = true;
      if (payload !== undefined) wipeBytes(payload);
    };
    const releaseSlot = (): void => {
      wipePayload();
      if (released) return;
      released = true;
      this.#pending--;
    };

    try {
      const result: unknown = await nativeApply(scopeRun, scope, [async (signal: AbortSignal): Promise<TransportResult<Uint8Array>> => {
        if (invoked || outerSettled) return fail('CANCELLED');
        invoked = true;
        capturedSignal = signal;
        let readerHandle: ReaderHandle | undefined;
        const chunks: Uint8Array[] = [];
        let chunkCount = 0;
        let listenerAttached = false;
        const cancel = (): void => { void cancelReaderSyncSafe(readerHandle, true); };
        cancelActiveReader = cancel;
        const finish = (outcome: TransportResult<Uint8Array>): TransportResult<Uint8Array> => {
          if (outerSettled) {
            if (outcome.ok) wipeBytes(outcome.value);
            const cancelled = fail('CANCELLED');
            producedResult = cancelled;
            return cancelled;
          }
          producedResult = outcome;
          return outcome;
        };
        try {
          attachAbortListener(signal, cancel);
          listenerAttached = true;
          if (outerSettled || isCancelled(scope, signal)) return finish(fail('CANCELLED'));
          const reqHeaders = nativeCreate(null) as Record<string, string>;
          defineProp(reqHeaders, 'Accept', 'application/json');
          if (payload !== undefined) defineProp(reqHeaders, 'Content-Type', 'application/json');
          const init = nativeCreate(null) as RequestInit & Record<string, unknown>;
          defineProp(init, 'method', payload === undefined ? 'GET' : 'POST');
          defineProp(init, 'redirect', 'error');
          defineProp(init, 'credentials', 'omit');
          defineProp(init, 'cache', 'no-store');
          defineProp(init, 'referrerPolicy', 'no-referrer');
          defineProp(init, 'signal', signal);
          defineProp(init, 'headers', reqHeaders);
          if (payload !== undefined) defineProp(init, 'body', payload as Uint8Array<ArrayBuffer>);

          const rawResponse = await nativeApply(this.#fetch, undefined, [pinnedHref, init]);
          const response = readResponseFields(rawResponse);
          readerHandle = acquireReader(response.body);
          if (outerSettled || isCancelled(scope, signal)) return finish(fail('CANCELLED'));
          if (response.ok !== true || response.redirected !== false || response.url !== pinnedHref) {
            return finish(fail('ROUTE_UNAVAILABLE'));
          }
          if (typeof response.headers !== 'object' || response.headers === null) {
            return finish(fail('ROUTE_UNAVAILABLE'));
          }
          const rawLength = readHeader(response.headers as Pick<Headers, 'get'>, 'content-length');
          let parsedLength: number | null = null;
          if (rawLength !== null) {
            if (typeof rawLength !== 'string') return finish(fail('LIMIT_EXCEEDED'));
            parsedLength = parseContentLength(rawLength);
            if (parsedLength === null) return finish(fail('LIMIT_EXCEEDED'));
          }
          // Invariant: only an identity length may refuse early or be compared with the decoded total.
          // Otherwise the streamed decoded-byte cap below is the sole size bound.
          const declared = parsedLength !== null && declaresBodyLength(response.headers as Pick<Headers, 'get'>, response.type)
            ? parsedLength
            : null;
          if (declared !== null && declared > MAX_HTTP_BYTES) return finish(fail('LIMIT_EXCEEDED'));
          if (readerHandle === undefined) return finish(fail('ROUTE_UNAVAILABLE'));

          let total = 0;
          let reads = 0;
          for (;;) {
            if (outerSettled || isCancelled(scope, signal)) return finish(fail('CANCELLED'));
            if (++reads > MAX_HTTP_READS) return finish(fail('LIMIT_EXCEEDED'));
            const next = await readNextChunk(readerHandle);
            if (outerSettled || isCancelled(scope, signal)) return finish(fail('CANCELLED'));
            if (typeof next !== 'object' || next === null) return finish(fail('ROUTE_UNAVAILABLE'));
            const doneField = ownDataValue(next, 'done');
            if (!doneField.found || typeof doneField.value !== 'boolean') return finish(fail('ROUTE_UNAVAILABLE'));
            if (doneField.value) break;
            const valueField = ownDataValue(next, 'value');
            if (!valueField.found || !isRealUint8Array(valueField.value) || isDetached(valueField.value)) {
              return finish(fail('ROUTE_UNAVAILABLE'));
            }
            const chunk = valueField.value;
            const chunkLen = getByteLength(chunk);
            total += chunkLen;
            if (total > MAX_HTTP_BYTES) return finish(fail('LIMIT_EXCEEDED'));
            const copy = new NativeUint8Array(chunkLen);
            nativeApply(typedArraySet, copy, [chunk]);
            defineProp(chunks, chunkCount++, copy);
          }
          if (declared !== null && total !== declared) return finish(fail('ROUTE_UNAVAILABLE'));
          const bytes = new NativeUint8Array(total);
          let offset = 0;
          for (let i = 0; i < chunkCount; i++) {
            const chunk = chunks[i]!;
            nativeApply(typedArraySet, bytes, [chunk, offset]);
            offset += getByteLength(chunk);
          }
          if (outerSettled || isCancelled(scope, signal)) {
            wipeBytes(bytes);
            return finish(fail('CANCELLED'));
          }
          return finish(nativeFreeze({ ok: true as const, value: bytes }));
        } catch {
          return finish(fail(outerSettled || isCancelled(scope, signal) ? 'CANCELLED' : 'ROUTE_UNAVAILABLE'));
        } finally {
          cancelActiveReader = undefined;
          if (listenerAttached) detachAbortListener(signal, cancel);
          for (let i = 0; i < chunkCount; i++) wipeBytes(chunks[i]!);
          wipePayload();
          try { await cancelReaderSyncSafe(readerHandle, false); } catch { /* No foreign diagnostics or retry. */ }
          releaseSlot();
        }
      }]);

      if (typeof result !== 'object' || result === null) {
        if (producedResult !== undefined && producedResult.ok) wipeBytes(producedResult.value);
        return fail('ROUTE_UNAVAILABLE');
      }
      const okField = ownDataValue(result, 'ok');
      if (!okField.found || typeof okField.value !== 'boolean') {
        if (producedResult !== undefined && producedResult.ok) wipeBytes(producedResult.value);
        return fail('ROUTE_UNAVAILABLE');
      }
      if (okField.value) {
        const valueField = ownDataValue(result, 'value');
        if (!invoked || producedResult === undefined || !valueField.found || valueField.value !== producedResult) {
          if (producedResult !== undefined && producedResult.ok) wipeBytes(producedResult.value);
          return fail('ROUTE_UNAVAILABLE');
        }
        if (producedResult.ok && isCancelled(scope, capturedSignal)) {
          wipeBytes(producedResult.value);
          return fail('CANCELLED');
        }
        return producedResult;
      }
      if (producedResult !== undefined && producedResult.ok) wipeBytes(producedResult.value);
      const errField = ownDataValue(result, 'error');
      if (errField.found && isRouteError(errField.value)) return fail(errField.value);
      return fail('ROUTE_UNAVAILABLE');
    } catch {
      if (producedResult !== undefined && producedResult.ok) wipeBytes(producedResult.value);
      return fail('ROUTE_UNAVAILABLE');
    } finally {
      outerSettled = true;
      if (!invoked) releaseSlot();
      else if (!released && cancelActiveReader !== undefined) cancelActiveReader();
    }
  }
}


