import { copyQrPixels, DECODE_TIMEOUT_MS, fixedFailure, MAX_CANDIDATE_TEXT_CHARS, refuse,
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
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const reflectOwnKeys = Reflect.ownKeys;
const reflectApply = Reflect.apply;
const typedArrayPrototype = objectGetPrototypeOf(Uint8Array.prototype) as object;
const typedArrayFill = (typedArrayPrototype as { fill: (value: number) => unknown }).fill;
const typedArrayBufferGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'buffer')!.get!;
const nativeSetTimeout = setTimeout;
const nativeClearTimeout = clearTimeout;

const RESULT_CANCELLED: QrAppResult<string | null> = objectFreeze({ ok: false, code: 'CANCELLED' });
const RESULT_BUSY: QrAppResult<string | null> = objectFreeze({ ok: false, code: 'BUSY' });

function ownData(target: object, key: string): unknown {
  const descriptor = objectGetOwnPropertyDescriptor(target, key);
  if (!descriptor || !objectHasOwn(descriptor, 'value')) refuse('DECODER_PROTOCOL');
  return descriptor.value;
}

function isAllowedDecodeErrorCode(code: unknown): code is 'IMAGE_TOO_LARGE' | 'INVALID_INPUT' | 'MULTIPLE_CODES' | 'QR_TOO_LARGE' | 'UNAVAILABLE' {
  return code === 'IMAGE_TOO_LARGE' || code === 'INVALID_INPUT' || code === 'MULTIPLE_CODES' ||
    code === 'QR_TOO_LARGE' || code === 'UNAVAILABLE';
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
    ? (callback: () => void, milliseconds: number) => reflectApply(scheduleFn, options, [callback, milliseconds])
    : (callback: () => void, milliseconds: number) => nativeSetTimeout(callback, milliseconds);
  const clear = clearFn
    ? (id: ReturnType<typeof setTimeout>) => { reflectApply(clearFn, options, [id]); }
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
          if (disposed && !settled) finish({ ok: false, code: 'CANCELLED' });
          if (settled) { cleanup(); return false; } return true;
        };
        cancelJob = code => finish({ ok: false, code });
        const receive = (event: MessageEvent) => {
          if (settled) return;
          try {
            const value: unknown = event.data;
            if (typeof value !== 'object' || value === null || objectGetPrototypeOf(value) !== objectPrototype) refuse('DECODER_PROTOCOL');
            const keys = reflectOwnKeys(value);
            if (keys.length !== 3) refuse('DECODER_PROTOCOL');
            const replyId = ownData(value, 'id');
            const replyOk = ownData(value, 'ok');
            if (replyId !== id) refuse('DECODER_PROTOCOL');
            if (replyOk === true) {
              const text = ownData(value, 'text');
              if (text !== null && (typeof text !== 'string' || text.length > MAX_CANDIDATE_TEXT_CHARS)) refuse('DECODER_PROTOCOL');
              finish({ ok: true, value: text });
            } else if (replyOk === false) {
              const code = ownData(value, 'code');
              if (!isAllowedDecodeErrorCode(code)) refuse('DECODER_PROTOCOL');
              finish({ ok: false, code });
            } else {
              refuse('DECODER_PROTOCOL');
            }
          } catch { finish({ ok: false, code: 'DECODER_PROTOCOL' }); }
        };
        const onError = () => finish({ ok: false, code: 'UNAVAILABLE' });
        const onMessageError = () => finish({ ok: false, code: 'DECODER_PROTOCOL' });
        try {
          if (makeWorkerFn === null) refuse('UNAVAILABLE');
          callbackActive = true;
          try { owned = copyQrPixels(frame); } finally { callbackActive = false; }
          if (!current()) return;
          callbackActive = true;
          try {
            const created = reflectApply(makeWorkerFn, options, []);
            if (typeof created === 'object' && created !== null) {
              worker = created;
              try {
                const term = created.terminate;
                if (typeof term === 'function') terminateWorker = term;
              } catch { /* Retain physical admission if worker cannot be terminated cleanly. */ }
            }
          } finally { callbackActive = false; }
          if (worker === null) refuse('UNAVAILABLE');
          if (!current()) return;
          let addEventListener: DecodeWorkerPort['addEventListener'];
          let postMessage: DecodeWorkerPort['postMessage'];
          callbackActive = true;
          try {
            addEventListener = worker.addEventListener;
            postMessage = worker.postMessage;
          } finally { callbackActive = false; }
          if (!current()) return;
          if (typeof addEventListener !== 'function' || typeof postMessage !== 'function') refuse('UNAVAILABLE');
          const register = (type: string, handler: (event: MessageEvent) => void): boolean => {
            callbackActive = true;
            try { reflectApply(addEventListener, worker!, [type, handler]); } finally { callbackActive = false; }
            return current();
          };
          if (!register('message', receive)) return;
          if (!register('error', onError)) return;
          if (!register('messageerror', onMessageError)) return;
          callbackActive = true;
          try { timer = schedule(() => finish({ ok: false, code: 'DECODE_TIMEOUT' }), DECODE_TIMEOUT_MS); }
          finally { callbackActive = false; }
          if (!current() || owned === null) return;
          const buffer = reflectApply(typedArrayBufferGet, owned.pixels, []) as ArrayBuffer;
          callbackActive = true;
          try { reflectApply(postMessage, worker, [{ kind: 'decode', id, width: owned.width, height: owned.height, pixels: buffer }, [buffer]]); }
          finally { callbackActive = false; }
          current();
        } catch (error) { callbackActive = false; finish(fixedFailure(error)); cleanup(); }
      });
    },
    cancel() { cancelJob?.('CANCELLED'); },
    dispose() { disposed = true; cancelJob?.('CANCELLED'); },
  });
}
