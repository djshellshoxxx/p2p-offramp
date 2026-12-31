import { DECODE_TIMEOUT_MS, MAX_CANDIDATE_TEXT_CHARS, MAX_DECODE_EDGE, MAX_DECODE_PIXELS, QR_APP_CODES, refuse,
  type QrAppCode, type QrAppResult, type QrDecodeRequest, type QrPixels } from './protocol.ts';
export interface DecodeWorkerPort {
  postMessage(message: QrDecodeRequest, transfer: Transferable[]): void;
  addEventListener(type: string, listener: (event: MessageEvent) => void): void;
  removeEventListener(type: string, listener: (event: MessageEvent) => void): void;
  terminate(): void;
}
export interface QrDecodeClientOptions {
  makeWorker(): DecodeWorkerPort;
  schedule?: (callback: () => void, milliseconds: number) => ReturnType<typeof setTimeout>;
  clear?: (id: ReturnType<typeof setTimeout>) => void;
}

const NativePromise = Promise;
const NativeUint8ClampedArray = Uint8ClampedArray;
const uint8ClampedArrayPrototype = NativeUint8ClampedArray.prototype;
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const arrayBufferIsView = ArrayBuffer.isView;
const numberIsSafeInteger = Number.isSafeInteger;
const reflectOwnKeys = Reflect.ownKeys;
const reflectApply = Reflect.apply;
const typedArrayPrototype = objectGetPrototypeOf(Uint8Array.prototype) as object;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')!.get!;
const typedArraySet = (typedArrayPrototype as { set: (array: ArrayLike<number>, offset?: number) => void }).set;
const typedArrayFill = (typedArrayPrototype as { fill: (value: number) => unknown }).fill;
const typedArrayBufferGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'buffer')!.get!;
const nativeSetTimeout = setTimeout;
const nativeClearTimeout = clearTimeout;

const MAX_PROTO_DEPTH = 32;

const qrAppErrorPrototype: object | null = (() => {
  try { refuse('UNAVAILABLE'); } catch (error) {
    return typeof error === 'object' && error !== null ? objectGetPrototypeOf(error) as object | null : null;
  }
})();

const FIXED_FAILURES: Record<QrAppCode, { readonly ok: false; readonly code: QrAppCode }> = (() => {
  const table = objectCreate(null) as Record<QrAppCode, { readonly ok: false; readonly code: QrAppCode }>;
  for (let i = 0; i < QR_APP_CODES.length; i++) {
    const code = QR_APP_CODES[i]!;
    table[code] = objectFreeze({ ok: false, code });
  }
  return objectFreeze(table);
})();

const RESULT_CANCELLED = FIXED_FAILURES.CANCELLED;
const RESULT_BUSY = FIXED_FAILURES.BUSY;
const RESULT_UNAVAILABLE = FIXED_FAILURES.UNAVAILABLE;
const RESULT_DECODER_PROTOCOL = FIXED_FAILURES.DECODER_PROTOCOL;
const RESULT_DECODE_TIMEOUT = FIXED_FAILURES.DECODE_TIMEOUT;

function failure(code: QrAppCode): { readonly ok: false; readonly code: QrAppCode } {
  return FIXED_FAILURES[code] ?? RESULT_UNAVAILABLE;
}

function hasPrototypeInChain(value: object, targetProto: object): boolean {
  let cursor: object | null = objectGetPrototypeOf(value) as object | null;
  for (let depth = 0; cursor !== null && depth < MAX_PROTO_DEPTH; depth++) {
    if (cursor === targetProto) return true;
    cursor = objectGetPrototypeOf(cursor) as object | null;
  }
  return false;
}

function safeFailure(error: unknown): { readonly ok: false; readonly code: QrAppCode } {
  try {
    if (qrAppErrorPrototype !== null && typeof error === 'object' && error !== null &&
        hasPrototypeInChain(error, qrAppErrorPrototype)) {
      const field = objectGetOwnPropertyDescriptor(error, 'code');
      if (field && objectHasOwn(field, 'value') && typeof field.value === 'string') {
        const mapped = FIXED_FAILURES[field.value as QrAppCode];
        if (mapped !== undefined) return mapped;
      }
    }
  } catch { /* Foreign errors and diagnostics are never returned. */ }
  return RESULT_UNAVAILABLE;
}

const MISSING_PROP = {};

function ownData(target: object, key: string): unknown {
  const descriptor = objectGetOwnPropertyDescriptor(target, key);
  if (!descriptor || !objectHasOwn(descriptor, 'value')) return MISSING_PROP;
  return descriptor.value;
}

function isAllowedDecodeErrorCode(code: unknown): code is 'IMAGE_TOO_LARGE' | 'INVALID_INPUT' | 'MULTIPLE_CODES' | 'QR_TOO_LARGE' | 'UNAVAILABLE' {
  return code === 'IMAGE_TOO_LARGE' || code === 'INVALID_INPUT' || code === 'MULTIPLE_CODES' ||
    code === 'QR_TOO_LARGE' || code === 'UNAVAILABLE';
}

function copyPixelsChecked(frame: QrPixels): { readonly ok: true; readonly value: QrPixels } | { readonly ok: false; readonly code: QrAppCode } {
  if (typeof frame !== 'object' || frame === null) return { ok: false, code: 'INVALID_INPUT' };
  const width: unknown = frame.width;
  const height: unknown = frame.height;
  const pixels: unknown = frame.pixels;
  if (typeof width !== 'number' || typeof height !== 'number' ||
      !numberIsSafeInteger(width) || !numberIsSafeInteger(height) || width < 1 || height < 1) {
    return { ok: false, code: 'INVALID_INPUT' };
  }
  if (width > MAX_DECODE_EDGE || height > MAX_DECODE_EDGE || width * height > MAX_DECODE_PIXELS) {
    return { ok: false, code: 'IMAGE_TOO_LARGE' };
  }
  let length: number;
  try {
    if (typeof pixels !== 'object' || pixels === null || !arrayBufferIsView(pixels) ||
        reflectApply(typedArrayTagGet, pixels, []) !== 'Uint8ClampedArray' ||
        !hasPrototypeInChain(pixels, uint8ClampedArrayPrototype)) {
      return { ok: false, code: 'INVALID_INPUT' };
    }
    length = reflectApply(typedArrayByteLengthGet, pixels, []) as number;
  } catch {
    return { ok: false, code: 'INVALID_INPUT' };
  }
  if (length !== width * height * 4) return { ok: false, code: 'INVALID_INPUT' };
  let copy: Uint8ClampedArray<ArrayBuffer>;
  try {
    copy = new NativeUint8ClampedArray(length);
    reflectApply(typedArraySet, copy, [pixels]);
  } catch {
    return { ok: false, code: 'INVALID_INPUT' };
  }
  return { ok: true, value: { width, height, pixels: copy } };
}

let physicalDecoderOwner: object | null = null;
/** A deadline terminates the actual Worker; there is no abandoned CPU job behind a released promise. */
export function createQrDecodeClient(options: QrDecodeClientOptions) {
  let counter = 0, disposed = false;
  let cancelJob: ((code: QrAppCode) => void) | null = null;
  let makeWorkerFn: (() => DecodeWorkerPort) | null = null;
  let scheduleFn: ((callback: () => void, milliseconds: number) => ReturnType<typeof setTimeout>) | null = null;
  let clearFn: ((id: ReturnType<typeof setTimeout>) => void) | null = null;
  if (typeof options === 'object' && options !== null) {
    try {
      const mw = options.makeWorker;
      const sc = options.schedule;
      const cl = options.clear;
      if (typeof mw === 'function' &&
          (sc === undefined || typeof sc === 'function') &&
          (cl === undefined || typeof cl === 'function')) {
        makeWorkerFn = mw;
        scheduleFn = sc ?? null;
        clearFn = cl ?? null;
      }
    } catch { /* Malformed options fail closed on decode(). */ }
  }
  const schedule = scheduleFn
    ? (callback: () => void, milliseconds: number) => reflectApply(scheduleFn, undefined, [callback, milliseconds])
    : (callback: () => void, milliseconds: number) => nativeSetTimeout(callback, milliseconds);
  const clear = clearFn
    ? (id: ReturnType<typeof setTimeout>) => { reflectApply(clearFn, undefined, [id]); }
    : (id: ReturnType<typeof setTimeout>) => { nativeClearTimeout(id); };
  return objectFreeze({
    async decode(frame: QrPixels): Promise<QrAppResult<string | null>> {
      if (disposed) return RESULT_CANCELLED;
      if (cancelJob || physicalDecoderOwner !== null) return RESULT_BUSY;
      const owner = {}; physicalDecoderOwner = owner;
      return new NativePromise(resolve => {
        const id = ++counter;
        let worker: DecodeWorkerPort | null = null, terminateWorker: (() => void) | null = null;
        let timer: ReturnType<typeof setTimeout> | null = null, settled = false;
        let owned: QrPixels | null = null, callbackActive = false, stopped = false, cleaning = false;
        const cleanup = () => {
          if (cleaning) return; cleaning = true;
          try {
            if (timer !== null) { try { clear(timer); } catch { /* Native timer cleanup is best effort. */ } timer = null; }
            if (worker !== null && !stopped) {
              try {
                if (terminateWorker !== null) reflectApply(terminateWorker, worker, []);
                else worker.terminate();
                stopped = true;
              } catch { /* Retain physical admission if the host cannot stop an existing Worker. */ }
            }
            if (owned !== null) {
              try { reflectApply(typedArrayFill, owned.pixels, [0]); } catch { /* A transferred buffer is detached. */ }
              owned = null;
            }
            // A reentrant cancellation cannot release admission while a factory may still return a live Worker.
            if (!callbackActive && (worker === null || stopped) && physicalDecoderOwner === owner) physicalDecoderOwner = null;
          } finally { cleaning = false; }
        };
        const finish = (result: QrAppResult<string | null>) => {
          if (settled) return; settled = true;
          cleanup();
          cancelJob = null; resolve(objectFreeze(result));
        };
        const current = () => {
          if (disposed && !settled) finish(RESULT_CANCELLED);
          if (settled) { cleanup(); return false; } return true;
        };
        cancelJob = code => finish(failure(code));
        const receive = (event: MessageEvent) => {
          if (settled) return;
          try {
            const value: unknown = event.data;
            if (typeof value !== 'object' || value === null || objectGetPrototypeOf(value) !== objectPrototype) {
              finish(RESULT_DECODER_PROTOCOL); return;
            }
            const keys = reflectOwnKeys(value);
            if (keys.length !== 3) { finish(RESULT_DECODER_PROTOCOL); return; }
            const replyId = ownData(value, 'id');
            const replyOk = ownData(value, 'ok');
            if (replyId === MISSING_PROP || replyOk === MISSING_PROP || replyId !== id) {
              finish(RESULT_DECODER_PROTOCOL); return;
            }
            if (replyOk === true) {
              const text = ownData(value, 'text');
              if (text === MISSING_PROP || (text !== null && (typeof text !== 'string' || text.length > MAX_CANDIDATE_TEXT_CHARS))) {
                finish(RESULT_DECODER_PROTOCOL); return;
              }
              finish({ ok: true, value: text });
            } else if (replyOk === false) {
              const code = ownData(value, 'code');
              if (!isAllowedDecodeErrorCode(code)) { finish(RESULT_DECODER_PROTOCOL); return; }
              finish(failure(code));
            } else {
              finish(RESULT_DECODER_PROTOCOL);
            }
          } catch { finish(RESULT_DECODER_PROTOCOL); }
        };
        const onError = () => finish(RESULT_UNAVAILABLE);
        const onMessageError = () => finish(RESULT_DECODER_PROTOCOL);
        try {
          if (makeWorkerFn === null) { finish(RESULT_UNAVAILABLE); return; }
          callbackActive = true;
          let copied: { readonly ok: true; readonly value: QrPixels } | { readonly ok: false; readonly code: QrAppCode };
          try { copied = copyPixelsChecked(frame); } finally { callbackActive = false; }
          if (copied.ok) owned = copied.value;
          if (!current()) return;
          if (!copied.ok) { finish(failure(copied.code)); return; }
          callbackActive = true;
          try {
            const created = reflectApply(makeWorkerFn, options, []);
            if (typeof created === 'object' && created !== null) {
              try {
                const term = created.terminate;
                if (typeof term === 'function') terminateWorker = term;
              } catch { /* Retain physical admission if worker cannot be terminated cleanly. */ }
              finally { worker = created; }
            }
          } finally { callbackActive = false; }
          if (worker === null) { finish(RESULT_UNAVAILABLE); return; }
          if (!current()) return;
          if (terminateWorker === null) { finish(RESULT_UNAVAILABLE); return; }
          let addEventListener: DecodeWorkerPort['addEventListener'];
          let postMessage: DecodeWorkerPort['postMessage'];
          callbackActive = true;
          try {
            addEventListener = worker.addEventListener;
            postMessage = worker.postMessage;
          } finally { callbackActive = false; }
          if (!current()) return;
          if (typeof addEventListener !== 'function' || typeof postMessage !== 'function') { finish(RESULT_UNAVAILABLE); return; }
          const register = (type: string, handler: (event: MessageEvent) => void): boolean => {
            callbackActive = true;
            try { reflectApply(addEventListener, worker!, [type, handler]); } finally { callbackActive = false; }
            return current();
          };
          if (!register('message', receive)) return;
          if (!register('error', onError)) return;
          if (!register('messageerror', onMessageError)) return;
          callbackActive = true;
          try { timer = schedule(() => finish(RESULT_DECODE_TIMEOUT), DECODE_TIMEOUT_MS); }
          finally { callbackActive = false; }
          if (!current() || owned === null) return;
          const buffer = reflectApply(typedArrayBufferGet, owned.pixels, []) as ArrayBuffer;
          callbackActive = true;
          try { reflectApply(postMessage, worker, [{ kind: 'decode', id, width: owned.width, height: owned.height, pixels: buffer }, [buffer]]); }
          finally { callbackActive = false; }
          current();
        } catch (error) {
          callbackActive = false;
          try { finish(safeFailure(error)); } finally { cleanup(); }
        }
      });
    },
    cancel() { cancelJob?.('CANCELLED'); },
    dispose() { disposed = true; cancelJob?.('CANCELLED'); },
  });
}
