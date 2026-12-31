import { arrayBufferBytes, refuse, type QrAppCode } from './protocol.ts';

export interface QrFile { readonly size: number; arrayBuffer(): Promise<ArrayBuffer> }

const MAX_PROTO_DEPTH = 32;

const NativePromise = Promise;
const NativeUint8Array = Uint8Array;
const NativeWeakSet = WeakSet;
const symbolSpecies = Symbol.species;
const numberIsSafeInteger = Number.isSafeInteger;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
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
const typedArrayProto = objectGetPrototypeOf(Uint8Array.prototype) as {
  readonly fill: (value: number, start?: number, end?: number) => Uint8Array;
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
const blobProto = typeof Blob === 'function' ? Blob.prototype : null;
const blobSizeGet = blobProto !== null
  ? objectGetOwnPropertyDescriptor(blobProto, 'size')?.get
  : undefined;
const blobArrayBuffer = blobProto !== null ? blobProto.arrayBuffer : undefined;

const trustedPromises = new NativeWeakSet<object>();
let physicalOwner: object | null = null;

function makeDesc(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc;
}

function fixedAppError(code: QrAppCode): unknown {
  try {
    refuse(code);
  } catch (err) {
    return err;
  }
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

function assertNoInheritedThen(obj: object): void {
  let proto: object | null;
  try {
    proto = objectGetPrototypeOf(obj);
  } catch {
    refuse('UNAVAILABLE');
  }
  for (let depth = 0; depth < MAX_PROTO_DEPTH; depth++) {
    if (proto === null) return;
    try {
      if (objectGetOwnPropertyDescriptor(proto, 'then') !== undefined) refuse('UNAVAILABLE');
      proto = objectGetPrototypeOf(proto);
    } catch {
      refuse('UNAVAILABLE');
    }
  }
  refuse('UNAVAILABLE');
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

function shieldReturnValue<T>(value: T): T {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return value;
  const ownThen = ownData(value, 'then');
  if (ownThen === null || (ownThen.present && ownThen.value !== undefined)) refuse('UNAVAILABLE');
  if (!ownThen.present) {
    let extensible = false;
    try {
      extensible = objectIsExtensible(value);
    } catch {
      refuse('UNAVAILABLE');
    }
    if (extensible) {
      try {
        objectDefineProperty(value, 'then', makeDesc(undefined, false, false, false));
      } catch {
        refuse('UNAVAILABLE');
      }
    } else {
      assertNoInheritedThen(value as object);
    }
  }
  return value;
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

function readFileInfo(file: unknown): { readonly size: number; readonly read: () => unknown } {
  if (file === null || typeof file !== 'object') refuse('INVALID_INPUT');
  if (typeof blobSizeGet === 'function' && typeof blobArrayBuffer === 'function') {
    let isNativeBlob = false;
    let blobSize = -1;
    try {
      blobSize = fnCall(blobSizeGet, file) as number;
      isNativeBlob = true;
    } catch {
      isNativeBlob = false;
    }
    if (isNativeBlob) {
      return {
        __proto__: null,
        size: blobSize,
        read: () => fnCall(blobArrayBuffer, file as Blob),
      } as unknown as { readonly size: number; readonly read: () => unknown };
    }
    if (blobProto !== null && hasProto(file, blobProto)) refuse('INVALID_INPUT');
  }
  const sizeProp = ownData(file, 'size');
  if (sizeProp === null || !sizeProp.present || typeof sizeProp.value !== 'number') refuse('INVALID_INPUT');
  const readProp = ownData(file, 'arrayBuffer');
  if (readProp === null || !readProp.present || typeof readProp.value !== 'function') refuse('INVALID_INPUT');
  const readFn = readProp.value as (this: unknown) => unknown;
  return {
    __proto__: null,
    size: sizeProp.value,
    read: () => fnCall(readFn, file),
  } as unknown as { readonly size: number; readonly read: () => unknown };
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
      safeErr(fixedAppError('UNAVAILABLE'));
      return;
    }

    if (proto === promisePrototype) {
      let ownCtor: PropertyDescriptor | undefined;
      try {
        ownCtor = objectGetOwnPropertyDescriptor(value, 'constructor');
      } catch {
        safeErr(fixedAppError('UNAVAILABLE'));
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
            safeErr(fixedAppError('UNAVAILABLE'));
            return;
          }
        }
        safeErr(fixedAppError('UNAVAILABLE'));
        return;
      }

      let extensible = false;
      try {
        extensible = objectIsExtensible(value);
      } catch {
        safeErr(fixedAppError('UNAVAILABLE'));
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
      safeErr(fixedAppError('UNAVAILABLE'));
      return;
    }
  }

  if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
    const thenProp = ownData(value, 'then');
    if (thenProp === null || (thenProp.present && thenProp.value !== undefined) || hasNonObjectProtoThen(value as object)) {
      safeErr(fixedAppError('UNAVAILABLE'));
      return;
    }
  }
  safeOk(value);
}

/** One physical local QR read/hash job across remounts. Abort cannot release a native promise before it settles. */
export function withQrFile<T>(
  file: QrFile,
  maximum: number,
  signal: AbortSignal,
  consume: (bytes: Uint8Array<ArrayBuffer>) => Promise<T>,
): Promise<T> {
  return pinPromiseCtor(new NativePromise<T>((resolve, reject) => {
    let settled = false;
    let owner: object | null = null;
    let bytes: Uint8Array<ArrayBuffer> | null = null;
    let attachedSignal: AbortSignal | null = null;

    const wipe = () => {
      try {
        if (bytes !== null) fnCall(typedArrayFill, bytes, 0);
      } catch { /* Detached buffer. */ }
    };

    const cleanup = () => {
      wipe();
      if (attachedSignal !== null && typeof eventTargetRemove === 'function') {
        const sig = attachedSignal;
        attachedSignal = null;
        try { fnCall(eventTargetRemove, sig, 'abort', wipe); } catch { /* ignore cleanup error */ }
      }
      if (owner !== null && physicalOwner === owner) {
        physicalOwner = null;
        owner = null;
      }
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (val: T) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    try {
      if (physicalOwner !== null) refuse('BUSY');
      owner = objectCreate(null) as object;
      physicalOwner = owner;

      if (!numberIsSafeInteger(maximum) || maximum < 1) refuse('INVALID_INPUT');
      if (typeof consume !== 'function') refuse('INVALID_INPUT');
      if (readAbortState(signal)) refuse('CANCELLED');
      if (typeof eventTargetAdd !== 'function' || typeof eventTargetRemove !== 'function') refuse('UNAVAILABLE');

      const listenOpts = objectCreate(null) as Record<string, boolean>;
      listenOpts.once = true;
      fnCall(eventTargetAdd, signal, 'abort', wipe, listenOpts as AddEventListenerOptions);
      attachedSignal = signal;

      const info = readFileInfo(file);
      const size = info.size;
      if (readAbortState(signal)) refuse('CANCELLED');
      if (!numberIsSafeInteger(size) || size < 1) refuse('INVALID_INPUT');
      if (size > maximum) refuse('FILE_TOO_LARGE');

      const readOut = info.read();

      observeOutcome(
        readOut,
        buffer => {
          try {
            const length = arrayBufferBytes(buffer);
            bytes = new NativeUint8Array(buffer as ArrayBuffer);
            if (readAbortState(signal)) refuse('CANCELLED');
            if (length > maximum) refuse('FILE_TOO_LARGE');
            if (length !== size) refuse('INVALID_INPUT');
            const consumeOut = consume(bytes);
            observeOutcome(
              consumeOut,
              result => {
                try {
                  if (readAbortState(signal)) refuse('CANCELLED');
                  succeed(shieldReturnValue(result as T));
                } catch (err) {
                  fail(err);
                }
              },
              fail,
            );
          } catch (err) {
            fail(err);
          }
        },
        fail,
      );
    } catch (err) {
      fail(err);
    }
  }));
}
