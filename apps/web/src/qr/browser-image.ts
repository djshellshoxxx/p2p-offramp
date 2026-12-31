import { createQrDecodeClient, type DecodeWorkerPort } from './decode-client.ts';
import { boundedDecodeDimensions, inspectQrImage } from './image-header.ts';
import { fixedFailure, refuse, type QrAppCode, type QrAppResult, type QrPixels } from './protocol.ts';

const NativePromise = Promise;
const NativeBlob = typeof Blob === 'function' ? Blob : undefined;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectIsExtensible = Object.isExtensible;
const objectPrototype = Object.prototype;
const promisePrototype = NativePromise.prototype;
const promiseThen = promisePrototype.then;
const reflectDeleteProperty = Reflect.deleteProperty;
const typedArrayProto = objectGetPrototypeOf(Uint8ClampedArray.prototype) as {
  readonly fill: (value: number, start?: number, end?: number) => Uint8ClampedArray;
};
const typedArrayFill = typedArrayProto.fill;
const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends readonly unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;

const abortSignalAbortedGet = typeof AbortSignal === 'function'
  ? objectGetOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')?.get
  : undefined;
const eventTargetAdd = typeof EventTarget === 'function' ? EventTarget.prototype.addEventListener : undefined;
const eventTargetRemove = typeof EventTarget === 'function' ? EventTarget.prototype.removeEventListener : undefined;

const docObj = typeof document !== 'undefined' ? document : null;
const docCreateElement = docObj !== null && typeof Document === 'function'
  ? Document.prototype.createElement
  : undefined;
const canvasWidthSet = typeof HTMLCanvasElement === 'function'
  ? objectGetOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')?.set
  : undefined;
const canvasHeightSet = typeof HTMLCanvasElement === 'function'
  ? objectGetOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'height')?.set
  : undefined;
const canvasGetContext = typeof HTMLCanvasElement === 'function'
  ? HTMLCanvasElement.prototype.getContext
  : undefined;
const ctx2dDrawImage = (typeof CanvasRenderingContext2D === 'function'
  ? CanvasRenderingContext2D.prototype.drawImage
  : undefined) as ((this: CanvasRenderingContext2D, image: CanvasImageSource, dx: number, dy: number, dw: number, dh: number) => void) | undefined;
const ctx2dGetImageData = typeof CanvasRenderingContext2D === 'function'
  ? CanvasRenderingContext2D.prototype.getImageData
  : undefined;
const imageDataDataGet = typeof ImageData === 'function'
  ? objectGetOwnPropertyDescriptor(ImageData.prototype, 'data')?.get
  : undefined;
const mediaReadyStateGet = typeof HTMLMediaElement === 'function'
  ? objectGetOwnPropertyDescriptor(HTMLMediaElement.prototype, 'readyState')?.get
  : undefined;
const videoWidthGet = typeof HTMLVideoElement === 'function'
  ? objectGetOwnPropertyDescriptor(HTMLVideoElement.prototype, 'videoWidth')?.get
  : undefined;
const videoHeightGet = typeof HTMLVideoElement === 'function'
  ? objectGetOwnPropertyDescriptor(HTMLVideoElement.prototype, 'videoHeight')?.get
  : undefined;
const createBitmapFn = typeof createImageBitmap === 'function' ? createImageBitmap : undefined;
const bitmapWidthGet = typeof ImageBitmap === 'function'
  ? objectGetOwnPropertyDescriptor(ImageBitmap.prototype, 'width')?.get
  : undefined;
const bitmapHeightGet = typeof ImageBitmap === 'function'
  ? objectGetOwnPropertyDescriptor(ImageBitmap.prototype, 'height')?.get
  : undefined;
const bitmapClose = typeof ImageBitmap === 'function' ? ImageBitmap.prototype.close : undefined;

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
  return promise;
}

function ownData(obj: unknown, key: string): { readonly present: boolean; readonly value: unknown } | null {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return null;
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
}

function makeFailureResult(error: unknown): { readonly ok: false; readonly code: QrAppCode } {
  const raw = fixedFailure(error);
  const codeProp = ownData(raw, 'code');
  const code: QrAppCode = codeProp !== null && codeProp.present && typeof codeProp.value === 'string'
    ? (codeProp.value as QrAppCode)
    : 'UNAVAILABLE';
  const out = {};
  defData(out, 'ok', false);
  defData(out, 'code', code);
  return objectFreeze(shieldNonThenable(out)) as unknown as { readonly ok: false; readonly code: QrAppCode };
}

function normalizeAppResult(raw: unknown): QrAppResult<string | null> {
  const okProp = ownData(raw, 'ok');
  if (okProp !== null && okProp.present && okProp.value === true) {
    const valProp = ownData(raw, 'value');
    if (valProp !== null && valProp.present && (valProp.value === null || typeof valProp.value === 'string')) {
      const out = {};
      defData(out, 'ok', true);
      defData(out, 'value', valProp.value);
      return objectFreeze(shieldNonThenable(out)) as unknown as QrAppResult<string | null>;
    }
    return makeFailureResult(null);
  }
  const codeProp = ownData(raw, 'code');
  if (codeProp !== null && codeProp.present && typeof codeProp.value === 'string') {
    const out = {};
    defData(out, 'ok', false);
    defData(out, 'code', codeProp.value as QrAppCode);
    return objectFreeze(shieldNonThenable(out)) as unknown as QrAppResult<string | null>;
  }
  return makeFailureResult(null);
}

function readAbortState(signal: unknown): boolean {
  if (signal === null || typeof signal !== 'object' || typeof abortSignalAbortedGet !== 'function') {
    refuse('INVALID_INPUT');
  }
  try {
    return fnCall(abortSignalAbortedGet, signal) === true;
  } catch {
    return refuse('INVALID_INPUT');
  }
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

function observeOutcome(value: unknown, onOk: (val: unknown) => void, onErr: (err: unknown) => void): void {
  const safeErr = (err: unknown) => safeInvoke(onErr, err, null);
  const safeOk = (val: unknown) => safeInvoke(onOk, val, safeErr);

  if (value !== null && typeof value === 'object' && objectGetPrototypeOf(value) === promisePrototype) {
    const ownCtor = objectGetOwnPropertyDescriptor(value, 'constructor');
    if (ownCtor !== undefined) {
      const ownThen = objectGetOwnPropertyDescriptor(value, 'then');
      if (objectGetOwnPropertyDescriptor(ownCtor, 'value') !== undefined && ownCtor.value === NativePromise && ownThen === undefined) {
        awaitPinnedPromise(value as Promise<unknown>, safeOk, safeErr);
        return;
      }
      safeErr(new Error('INVALID_PROMISE'));
      return;
    }
    if (objectIsExtensible(value)) {
      let attached = false;
      objectDefineProperty(value, 'constructor', makeDesc(undefined, true, false, true));
      try {
        fnCall(promiseThen, value as Promise<unknown>, safeOk, safeErr);
        attached = true;
      } catch {
        attached = false;
      } finally {
        reflectDeleteProperty(value, 'constructor');
      }
      if (attached) return;
    }
    safeErr(new Error('INVALID_PROMISE'));
    return;
  }

  if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
    const thenProp = ownData(value, 'then');
    if (thenProp === null || (thenProp.present && thenProp.value !== undefined)) {
      safeErr(new Error('INVALID_THENABLE'));
      return;
    }
  }
  safeOk(value);
}

function pixelsFrom(source: CanvasImageSource, width: number, height: number): QrPixels {
  const target = boundedDecodeDimensions(width, height);
  const doc = docObj ?? (typeof document !== 'undefined' ? document : null);
  if (doc === null) refuse('UNAVAILABLE');
  const canvas = (typeof docCreateElement === 'function'
    ? fnCall(docCreateElement, doc, 'canvas')
    : doc.createElement('canvas')) as HTMLCanvasElement;
  const setSize = (w: number, h: number) => {
    if (typeof canvasWidthSet === 'function' && typeof canvasHeightSet === 'function') {
      fnCall(canvasWidthSet, canvas, w);
      fnCall(canvasHeightSet, canvas, h);
    } else {
      canvas.width = w;
      canvas.height = h;
    }
  };
  setSize(target.width, target.height);
  try {
    const ctxOpts = objectCreate(null) as Record<string, boolean>;
    ctxOpts.willReadFrequently = true;
    const context = (typeof canvasGetContext === 'function'
      ? fnCall(canvasGetContext, canvas, '2d', ctxOpts as CanvasRenderingContext2DSettings)
      : canvas.getContext('2d', ctxOpts as CanvasRenderingContext2DSettings)) as CanvasRenderingContext2D | null;
    if (!context) refuse('UNAVAILABLE');
    if (typeof ctx2dDrawImage === 'function') {
      fnCall(ctx2dDrawImage, context, source, 0, 0, target.width, target.height);
    } else {
      context.drawImage(source, 0, 0, target.width, target.height);
    }
    const imageData = typeof ctx2dGetImageData === 'function'
      ? fnCall(ctx2dGetImageData, context, 0, 0, target.width, target.height)
      : context.getImageData(0, 0, target.width, target.height);
    const pixels = (typeof imageDataDataGet === 'function'
      ? fnCall(imageDataDataGet, imageData)
      : imageData.data) as Uint8ClampedArray<ArrayBuffer>;
    const frame = {};
    defData(frame, 'width', target.width);
    defData(frame, 'height', target.height);
    defData(frame, 'pixels', pixels);
    return shieldNonThenable(frame) as unknown as QrPixels;
  } finally {
    setSize(0, 0);
  }
}

export function captureQrFrame(video: HTMLVideoElement): QrPixels {
  if (video === null || typeof video !== 'object') refuse('CAMERA_UNAVAILABLE');
  let readyState: unknown;
  let videoWidth: unknown;
  let videoHeight: unknown;
  let usedNative = false;
  if (typeof mediaReadyStateGet === 'function' && typeof videoWidthGet === 'function' && typeof videoHeightGet === 'function') {
    try {
      readyState = fnCall(mediaReadyStateGet, video);
      videoWidth = fnCall(videoWidthGet, video);
      videoHeight = fnCall(videoHeightGet, video);
      usedNative = true;
    } catch {
      usedNative = false;
    }
  }
  if (!usedNative) {
    const rsProp = ownData(video, 'readyState');
    const vwProp = ownData(video, 'videoWidth');
    const vhProp = ownData(video, 'videoHeight');
    if (rsProp === null || !rsProp.present || vwProp === null || !vwProp.present || vhProp === null || !vhProp.present) {
      refuse('CAMERA_UNAVAILABLE');
    }
    readyState = rsProp.value;
    videoWidth = vwProp.value;
    videoHeight = vhProp.value;
  }
  if (typeof readyState !== 'number' || readyState < 2) refuse('CAMERA_UNAVAILABLE');
  if (typeof videoWidth !== 'number' || typeof videoHeight !== 'number') refuse('CAMERA_UNAVAILABLE');
  return pixelsFrom(video, videoWidth, videoHeight);
}

export function createBrowserQrDecoder() {
  const clientOpts = objectCreate(null) as Record<string, unknown>;
  clientOpts.makeWorker = function makeWorker() {
    if (objectGetOwnPropertyDescriptor(objectPrototype, 'credentials') !== undefined) refuse('UNAVAILABLE');
    // Literal `new Worker(new URL(...), { type: 'module', ... })` is required for Vite static Worker bundling.
    const worker = new Worker(new URL('./decode.worker.ts', import.meta.url), { type: 'module', name: 'public-qr-decoder' });
    return worker as unknown as DecodeWorkerPort;
  };
  const client = createQrDecodeClient(clientOpts as unknown as { makeWorker(): DecodeWorkerPort });

  const decodePixels = (pixels: QrPixels, signal: AbortSignal): Promise<QrAppResult<string | null>> => pinPromiseCtor(
    new NativePromise<QrAppResult<string | null>>(resolve => {
      let settled = false;
      let attachedSignal: AbortSignal | null = null;
      let pixelBuf: Uint8ClampedArray<ArrayBuffer> | null = null;
      const cancel = () => client.cancel();

      const cleanup = () => {
        if (attachedSignal !== null && typeof eventTargetRemove === 'function') {
          const sig = attachedSignal;
          attachedSignal = null;
          try { fnCall(eventTargetRemove, sig, 'abort', cancel); } catch { /* ignore cleanup error */ }
        }
        if (pixelBuf !== null) {
          const buf = pixelBuf;
          pixelBuf = null;
          try { fnCall(typedArrayFill, buf, 0); } catch { /* Transfer is detached. */ }
        }
      };

      const finish = (res: QrAppResult<string | null>) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      };

      try {
        const pxProp = ownData(pixels, 'pixels');
        if (pxProp !== null && pxProp.present && pxProp.value !== null && typeof pxProp.value === 'object') {
          pixelBuf = pxProp.value as Uint8ClampedArray<ArrayBuffer>;
        }
        if (readAbortState(signal)) refuse('CANCELLED');
        if (typeof eventTargetAdd !== 'function' || typeof eventTargetRemove !== 'function') refuse('UNAVAILABLE');
        const listenOpts = objectCreate(null) as Record<string, boolean>;
        listenOpts.once = true;
        fnCall(eventTargetAdd, signal, 'abort', cancel, listenOpts as AddEventListenerOptions);
        attachedSignal = signal;

        observeOutcome(
          client.decode(pixels),
          result => {
            try {
              if (readAbortState(signal)) refuse('CANCELLED');
              finish(normalizeAppResult(result));
            } catch (err) {
              finish(makeFailureResult(err));
            }
          },
          err => finish(makeFailureResult(err)),
        );
      } catch (err) {
        finish(makeFailureResult(err));
      }
    }),
  );

  const decodeImage = (bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<QrAppResult<string | null>> => pinPromiseCtor(
    new NativePromise<QrAppResult<string | null>>(resolve => {
      let settled = false;
      let bitmap: ImageBitmap | null = null;

      const closeBitmap = () => {
        if (bitmap !== null) {
          const bm = bitmap;
          bitmap = null;
          try {
            if (typeof bitmapClose === 'function') fnCall(bitmapClose, bm);
            else bm.close();
          } catch { /* ignore bitmap close error */ }
        }
      };

      const finish = (res: QrAppResult<string | null>) => {
        if (settled) return;
        settled = true;
        closeBitmap();
        resolve(res);
      };

      try {
        if (readAbortState(signal)) refuse('CANCELLED');
        const header = inspectQrImage(bytes);
        const BlobCtor = NativeBlob ?? (typeof Blob === 'function' ? Blob : undefined);
        const makeBitmap = createBitmapFn ?? (typeof createImageBitmap === 'function' ? createImageBitmap : undefined);
        if (typeof BlobCtor !== 'function' || typeof makeBitmap !== 'function') refuse('UNAVAILABLE');
        const blobOpts = objectCreate(null) as Record<string, string>;
        blobOpts.type = header.format === 'png' ? 'image/png' : 'image/jpeg';
        // Blob/native image promises are physically uncancellable. The owning file slot remains held until finally.
        const bitmapPromise = makeBitmap(new BlobCtor([bytes], blobOpts as BlobPropertyBag));

        observeOutcome(
          bitmapPromise,
          bmVal => {
            try {
              if (bmVal === null || typeof bmVal !== 'object') refuse('IMAGE_FORMAT');
              bitmap = bmVal as ImageBitmap;
              if (readAbortState(signal)) refuse('CANCELLED');
              const bmWidth = typeof bitmapWidthGet === 'function' ? (fnCall(bitmapWidthGet, bitmap) as number) : bitmap.width;
              const bmHeight = typeof bitmapHeightGet === 'function' ? (fnCall(bitmapHeightGet, bitmap) as number) : bitmap.height;
              if (!(
                (bmWidth === header.width && bmHeight === header.height)
                || (bmWidth === header.height && bmHeight === header.width)
              )) {
                refuse('IMAGE_FORMAT');
              }
              const frame = pixelsFrom(bitmap, bmWidth, bmHeight);
              closeBitmap();
              observeOutcome(
                decodePixels(frame, signal),
                res => finish(normalizeAppResult(res)),
                err => finish(makeFailureResult(err)),
              );
            } catch (err) {
              finish(makeFailureResult(err));
            }
          },
          err => finish(makeFailureResult(err)),
        );
      } catch (err) {
        finish(makeFailureResult(err));
      }
    }),
  );

  const decoder = {};
  defData(decoder, 'decodePixels', decodePixels);
  defData(decoder, 'decodeImage', decodeImage);
  defData(decoder, 'cancel', client.cancel);
  defData(decoder, 'dispose', client.dispose);
  return objectFreeze(shieldNonThenable(decoder)) as unknown as {
    readonly decodePixels: (pixels: QrPixels, signal: AbortSignal) => Promise<QrAppResult<string | null>>;
    readonly decodeImage: (bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal) => Promise<QrAppResult<string | null>>;
    readonly cancel: () => void;
    readonly dispose: () => void;
  };
}
