import { createQrDecodeClient, type DecodeWorkerPort } from './decode-client.ts';
import { boundedDecodeDimensions, inspectQrImage } from './image-header.ts';
import { fixedFailure, QR_APP_CODES, refuse, type QrAppCode, type QrAppResult, type QrPixels } from './protocol.ts';

const MAX_PROTO_DEPTH = 32;

const NativeError = Error;
const NativePromise = Promise;
const NativeWeakSet = WeakSet;
const NativeBlob = typeof Blob === 'function' ? Blob : undefined;
const NativeWorker = typeof Worker === 'function' ? Worker : undefined;
const NativeURL = typeof URL === 'function' ? URL : undefined;
const urlProto = NativeURL !== undefined ? NativeURL.prototype : null;
const urlToString = urlProto !== null ? urlProto.toString : undefined;
const symbolIterator = Symbol.iterator;
const symbolSpecies = Symbol.species;
const symbolToPrimitive = Symbol.toPrimitive;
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
const htmlVideoProto = typeof HTMLVideoElement === 'function' ? HTMLVideoElement.prototype : null;
const mediaReadyStateGet = typeof HTMLMediaElement === 'function'
  ? objectGetOwnPropertyDescriptor(HTMLMediaElement.prototype, 'readyState')?.get
  : undefined;
const videoWidthGet = htmlVideoProto !== null
  ? objectGetOwnPropertyDescriptor(htmlVideoProto, 'videoWidth')?.get
  : undefined;
const videoHeightGet = htmlVideoProto !== null
  ? objectGetOwnPropertyDescriptor(htmlVideoProto, 'videoHeight')?.get
  : undefined;
const createBitmapFn = typeof createImageBitmap === 'function' ? createImageBitmap : undefined;
const imageBitmapProto = typeof ImageBitmap === 'function' ? ImageBitmap.prototype : null;
const bitmapWidthGet = imageBitmapProto !== null
  ? objectGetOwnPropertyDescriptor(imageBitmapProto, 'width')?.get
  : undefined;
const bitmapHeightGet = imageBitmapProto !== null
  ? objectGetOwnPropertyDescriptor(imageBitmapProto, 'height')?.get
  : undefined;
const bitmapClose = imageBitmapProto !== null ? imageBitmapProto.close : undefined;

const VALID_QR_CODES = objectCreate(null) as Record<string, QrAppCode>;
for (let i = 0; i < QR_APP_CODES.length; i++) {
  const code = QR_APP_CODES[i]!;
  VALID_QR_CODES[code] = code;
}

const trustedPromises = new NativeWeakSet<object>();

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

function makeFailureResult(error: unknown): { readonly ok: false; readonly code: QrAppCode } {
  const raw = fixedFailure(error);
  const codeProp = ownData(raw, 'code');
  const rawCode = codeProp !== null && codeProp.present && typeof codeProp.value === 'string' ? codeProp.value : '';
  const code: QrAppCode = VALID_QR_CODES[rawCode] ?? 'UNAVAILABLE';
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
  if (okProp !== null && okProp.present && okProp.value === false) {
    const codeProp = ownData(raw, 'code');
    const rawCode = codeProp !== null && codeProp.present && typeof codeProp.value === 'string' ? codeProp.value : '';
    const validCode = VALID_QR_CODES[rawCode];
    if (validCode !== undefined) {
      const out = {};
      defData(out, 'ok', false);
      defData(out, 'code', validCode);
      return objectFreeze(shieldNonThenable(out)) as unknown as QrAppResult<string | null>;
    }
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

function pixelsFrom(source: CanvasImageSource, width: number, height: number): QrPixels {
  const target = boundedDecodeDimensions(width, height);
  const doc = docObj ?? (typeof document !== 'undefined' ? document : null);
  if (doc === null) refuse('UNAVAILABLE');
  const createEl = typeof docCreateElement === 'function' ? docCreateElement : getTrustedMethod(doc, 'createElement');
  if (typeof createEl !== 'function') refuse('UNAVAILABLE');
  const canvas = fnCall(createEl, doc, 'canvas') as HTMLCanvasElement;
  if (canvas === null || typeof canvas !== 'object') refuse('UNAVAILABLE');
  const setSize = (w: number, h: number) => {
    if (typeof canvasWidthSet === 'function' && typeof canvasHeightSet === 'function') {
      fnCall(canvasWidthSet, canvas, w);
      fnCall(canvasHeightSet, canvas, h);
    } else {
      defData(canvas, 'width', w);
      defData(canvas, 'height', h);
    }
  };
  setSize(target.width, target.height);
  try {
    const ctxOpts = objectCreate(null) as Record<string, boolean>;
    ctxOpts.willReadFrequently = true;
    const getCtx = typeof canvasGetContext === 'function' ? canvasGetContext : getTrustedMethod(canvas, 'getContext');
    if (typeof getCtx !== 'function') refuse('UNAVAILABLE');
    const context = fnCall(getCtx, canvas, '2d', ctxOpts as CanvasRenderingContext2DSettings) as CanvasRenderingContext2D | null;
    if (!context || typeof context !== 'object') refuse('UNAVAILABLE');
    const drawImg = typeof ctx2dDrawImage === 'function' ? ctx2dDrawImage : getTrustedMethod(context, 'drawImage');
    const getImgData = typeof ctx2dGetImageData === 'function' ? ctx2dGetImageData : getTrustedMethod(context, 'getImageData');
    if (typeof drawImg !== 'function' || typeof getImgData !== 'function') refuse('UNAVAILABLE');
    fnCall(drawImg, context, source, 0, 0, target.width, target.height);
    const imageData = fnCall(getImgData, context, 0, 0, target.width, target.height) as ImageData;
    let pixels: Uint8ClampedArray<ArrayBuffer>;
    if (typeof imageDataDataGet === 'function') {
      pixels = fnCall(imageDataDataGet, imageData) as Uint8ClampedArray<ArrayBuffer>;
    } else {
      const dataProp = ownData(imageData, 'data');
      if (dataProp === null || !dataProp.present) refuse('UNAVAILABLE');
      pixels = dataProp.value as Uint8ClampedArray<ArrayBuffer>;
    }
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
  if (htmlVideoProto !== null && typeof mediaReadyStateGet === 'function' && typeof videoWidthGet === 'function' && typeof videoHeightGet === 'function') {
    try {
      readyState = fnCall(mediaReadyStateGet, video);
      videoWidth = fnCall(videoWidthGet, video);
      videoHeight = fnCall(videoHeightGet, video);
    } catch {
      refuse('CAMERA_UNAVAILABLE');
    }
  } else {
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
  if (typeof readyState !== 'number' || !(readyState >= 2)) refuse('CAMERA_UNAVAILABLE');
  if (typeof videoWidth !== 'number' || typeof videoHeight !== 'number') refuse('CAMERA_UNAVAILABLE');
  return pixelsFrom(video, videoWidth, videoHeight);
}

export function createBrowserQrDecoder() {
  const clientOpts = objectCreate(null) as Record<string, unknown>;
  clientOpts.makeWorker = function makeWorker() {
    const urlToStringDesc = urlProto !== null ? objectGetOwnPropertyDescriptor(urlProto, 'toString') : undefined;
    if (
      NativeWorker === undefined
      || typeof Worker !== 'function'
      || Worker !== NativeWorker
      || NativeURL === undefined
      || typeof URL !== 'function'
      || URL !== NativeURL
      || urlProto === null
      || objectGetPrototypeOf(urlProto) !== objectPrototype
      || urlToStringDesc === undefined
      || objectGetOwnPropertyDescriptor(urlToStringDesc, 'value') === undefined
      || urlToStringDesc.value !== urlToString
      || objectGetOwnPropertyDescriptor(urlProto, symbolToPrimitive) !== undefined
      || objectGetOwnPropertyDescriptor(objectPrototype, symbolToPrimitive) !== undefined
      || objectGetOwnPropertyDescriptor(objectPrototype, 'credentials') !== undefined
      || objectGetOwnPropertyDescriptor(objectPrototype, 'type') !== undefined
      || objectGetOwnPropertyDescriptor(objectPrototype, 'name') !== undefined
      || objectGetOwnPropertyDescriptor(objectPrototype, 'href') !== undefined
    ) {
      refuse('UNAVAILABLE');
    }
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
        if (pixels === null || typeof pixels !== 'object') refuse('INVALID_INPUT');
        const wProp = ownData(pixels, 'width');
        const hProp = ownData(pixels, 'height');
        const pxProp = ownData(pixels, 'pixels');
        if (pxProp !== null && pxProp.present && pxProp.value !== null && typeof pxProp.value === 'object') {
          pixelBuf = pxProp.value as Uint8ClampedArray<ArrayBuffer>;
        }
        if (readAbortState(signal)) refuse('CANCELLED');
        if (wProp === null || !wProp.present || hProp === null || !hProp.present || pxProp === null || !pxProp.present) {
          refuse('INVALID_INPUT');
        }
        if (typeof eventTargetAdd !== 'function' || typeof eventTargetRemove !== 'function') refuse('UNAVAILABLE');
        const listenOpts = objectCreate(null) as Record<string, boolean>;
        listenOpts.once = true;
        fnCall(eventTargetAdd, signal, 'abort', cancel, listenOpts as AddEventListenerOptions);
        attachedSignal = signal;

        const cleanFrame = objectCreate(null) as Record<string, unknown>;
        defData(cleanFrame, 'width', wProp.value);
        defData(cleanFrame, 'height', hProp.value);
        defData(cleanFrame, 'pixels', pxProp.value);

        observeOutcome(
          client.decode(cleanFrame as unknown as QrPixels),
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
            if (imageBitmapProto !== null && typeof bitmapClose === 'function') {
              fnCall(bitmapClose, bm);
            } else {
              const closeFn = getTrustedMethod(bm, 'close');
              if (closeFn !== null) fnCall(closeFn, bm);
            }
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
        const bitmapPromise = makeBitmap(new BlobCtor(makeSinglePartIterable(bytes), blobOpts as BlobPropertyBag));

        observeOutcome(
          bitmapPromise,
          bmVal => {
            try {
              if (bmVal === null || typeof bmVal !== 'object') refuse('IMAGE_FORMAT');
              let bmWidth: unknown;
              let bmHeight: unknown;
              if (imageBitmapProto !== null && typeof bitmapWidthGet === 'function' && typeof bitmapHeightGet === 'function') {
                try {
                  bmWidth = fnCall(bitmapWidthGet, bmVal);
                  bmHeight = fnCall(bitmapHeightGet, bmVal);
                } catch {
                  refuse('IMAGE_FORMAT');
                }
                bitmap = bmVal as ImageBitmap;
              } else {
                const bwProp = ownData(bmVal, 'width');
                const bhProp = ownData(bmVal, 'height');
                if (bwProp === null || !bwProp.present || bhProp === null || !bhProp.present) refuse('IMAGE_FORMAT');
                bmWidth = bwProp.value;
                bmHeight = bhProp.value;
                bitmap = bmVal as ImageBitmap;
              }
              if (readAbortState(signal)) refuse('CANCELLED');
              if (typeof bmWidth !== 'number' || typeof bmHeight !== 'number') refuse('IMAGE_FORMAT');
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
