import { decodeQrPixels } from './decoder.ts';
import { arrayBufferBytes, checkPixelDimensions, fixedFailure, refuse, type QrDecodeReply } from './protocol.ts';

type WorkerErrorCode = 'IMAGE_TOO_LARGE' | 'INVALID_INPUT' | 'MULTIPLE_CODES' | 'QR_TOO_LARGE';

const NativeUint8ClampedArray = Uint8ClampedArray;
const numberIsSafeInteger = Number.isSafeInteger;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectPrototype = Object.prototype;
const reflectOwnKeys = Reflect.ownKeys;
const typedArrayProto = objectGetPrototypeOf(Uint8ClampedArray.prototype) as {
  readonly fill: (value: number, start?: number, end?: number) => Uint8ClampedArray;
};
const typedArrayFill = typedArrayProto.fill;
const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends readonly unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;

const messageEventProto = typeof MessageEvent === 'function' ? MessageEvent.prototype : null;
const messageEventDataGet = messageEventProto !== null
  ? objectGetOwnPropertyDescriptor(messageEventProto, 'data')?.get
  : undefined;

const WORKER_ERROR_CODES = objectCreate(null) as Record<string, WorkerErrorCode>;
WORKER_ERROR_CODES.IMAGE_TOO_LARGE = 'IMAGE_TOO_LARGE';
WORKER_ERROR_CODES.INVALID_INPUT = 'INVALID_INPUT';
WORKER_ERROR_CODES.MULTIPLE_CODES = 'MULTIPLE_CODES';
WORKER_ERROR_CODES.QR_TOO_LARGE = 'QR_TOO_LARGE';

const EXPECTED_KEYS = objectCreate(null) as Record<string, boolean>;
EXPECTED_KEYS.kind = true;
EXPECTED_KEYS.id = true;
EXPECTED_KEYS.width = true;
EXPECTED_KEYS.height = true;
EXPECTED_KEYS.pixels = true;

function defData<T extends object>(target: T, key: string, value: unknown): T {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
  return target;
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

function readEventData(event: unknown): unknown {
  if (event === null || typeof event !== 'object') refuse('INVALID_INPUT');
  if (messageEventProto !== null && typeof messageEventDataGet === 'function' && hasProto(event, messageEventProto)) {
    try {
      return fnCall(messageEventDataGet, event);
    } catch {
      return refuse('INVALID_INPUT');
    }
  }
  const prop = ownData(event, 'data');
  if (prop === null || !prop.present) refuse('INVALID_INPUT');
  return prop.value;
}

const endpoint = self as unknown as DedicatedWorkerGlobalScope;
const endpointPostMessage = endpoint.postMessage;
const endpointAddEventListener = endpoint.addEventListener;

fnCall(endpointAddEventListener, endpoint, 'message', (event: Event) => {
  let id = 0;
  let pixels: Uint8ClampedArray<ArrayBuffer> | null = null;
  let reply: QrDecodeReply;
  try {
    const value = readEventData(event);
    let proto: object | null;
    let keys: (string | symbol)[];
    try {
      if (typeof value !== 'object' || value === null) refuse('INVALID_INPUT');
      proto = objectGetPrototypeOf(value);
      if (proto !== objectPrototype) refuse('INVALID_INPUT');
      keys = reflectOwnKeys(value);
    } catch {
      refuse('INVALID_INPUT');
    }
    if (keys.length !== 5) refuse('INVALID_INPUT');

    const fields = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (typeof k !== 'string' || EXPECTED_KEYS[k] !== true) refuse('INVALID_INPUT');
      let d: PropertyDescriptor | undefined;
      try {
        d = objectGetOwnPropertyDescriptor(value, k);
      } catch {
        refuse('INVALID_INPUT');
      }
      if (d === undefined || !d.enumerable || objectGetOwnPropertyDescriptor(d, 'value') === undefined) {
        refuse('INVALID_INPUT');
      }
      fields[k] = d.value;
    }

    if (
      fields.kind !== 'decode'
      || typeof fields.id !== 'number'
      || !numberIsSafeInteger(fields.id)
      || fields.id < 1
    ) {
      refuse('INVALID_INPUT');
    }

    id = fields.id;
    const width = fields.width;
    const height = fields.height;
    checkPixelDimensions(width, height);
    if (arrayBufferBytes(fields.pixels) !== width * (height as number) * 4) refuse('INVALID_INPUT');
    pixels = new NativeUint8ClampedArray(fields.pixels as ArrayBuffer);

    const frame = objectCreate(null) as Record<string, unknown>;
    defData(frame, 'width', width);
    defData(frame, 'height', height);
    defData(frame, 'pixels', pixels);
    const text = decodeQrPixels(frame as unknown as { readonly width: number; readonly height: number; readonly pixels: Uint8ClampedArray<ArrayBuffer> });

    const okReply = {};
    defData(okReply, 'id', id);
    defData(okReply, 'ok', true);
    defData(okReply, 'text', text);
    reply = okReply as QrDecodeReply;
  } catch (error) {
    const failure = fixedFailure(error);
    const codeProp = ownData(failure, 'code');
    const rawCode = codeProp !== null && codeProp.present && typeof codeProp.value === 'string' ? codeProp.value : '';
    const code: WorkerErrorCode | 'UNAVAILABLE' = WORKER_ERROR_CODES[rawCode] ?? 'UNAVAILABLE';
    const errReply = {};
    defData(errReply, 'id', id);
    defData(errReply, 'ok', false);
    defData(errReply, 'code', code);
    reply = errReply as QrDecodeReply;
  } finally {
    if (pixels !== null) {
      try { fnCall(typedArrayFill, pixels, 0); } catch { /* ignore detached buffer */ }
    }
  }
  fnCall(endpointPostMessage, endpoint, reply);
});
