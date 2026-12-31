import { fixedFailure, refuse, type QrAppCode, type QrAppResult } from './protocol.ts';

export interface CameraTrack { stop(): void }
export interface CameraStream { getTracks(): CameraTrack[] }
export interface CameraSnapshot { readonly state: 'idle' | 'requesting' | 'live' | 'error'; readonly error: QrAppCode | null }
export interface CameraCaptureOptions<S extends CameraStream> { request(): Promise<S>; attach(stream: S): void; detach(): void }

const NativePromise = Promise;
const NativeSet = Set;
const arrayIsArray = Array.isArray;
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
const setAdd = NativeSet.prototype.add;
const setDelete = NativeSet.prototype.delete;
const setClear = NativeSet.prototype.clear;
const setForEach = NativeSet.prototype.forEach;
const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends readonly unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;

let permissionOwner: object | null = null;

function makeDesc(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc;
}

function defData<T extends object>(target: T, key: string | number, value: unknown): T {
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

function getTrustedMethod(target: unknown, key: string): ((...args: unknown[]) => unknown) | null {
  if (target === null || typeof target !== 'object') return null;
  let cur: object | null = target;
  for (let depth = 0; depth < 8 && cur !== null && cur !== objectPrototype; depth++) {
    const desc = objectGetOwnPropertyDescriptor(cur, key);
    if (desc !== undefined) {
      if (objectGetOwnPropertyDescriptor(desc, 'value') === undefined) return null;
      return typeof desc.value === 'function' ? (desc.value as (...args: unknown[]) => unknown) : null;
    }
    cur = objectGetPrototypeOf(cur);
  }
  return null;
}

function makeOkResult(): QrAppResult {
  const out = {};
  defData(out, 'ok', true);
  return objectFreeze(shieldNonThenable(out)) as unknown as QrAppResult;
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

function makeSnapshot(state: CameraSnapshot['state'], error: QrAppCode | null): CameraSnapshot {
  const snap = {};
  defData(snap, 'state', state);
  defData(snap, 'error', error);
  return objectFreeze(shieldNonThenable(snap)) as unknown as CameraSnapshot;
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

function stop(stream: CameraStream | null): void {
  if (!stream) return;
  try {
    const getTracks = getTrustedMethod(stream, 'getTracks');
    if (getTracks === null) return;
    const tracks = fnCall(getTracks, stream);
    if (!arrayIsArray(tracks)) return;
    for (let i = 0; i < tracks.length; i++) {
      try {
        const trackDesc = objectGetOwnPropertyDescriptor(tracks, i);
        if (trackDesc === undefined || objectGetOwnPropertyDescriptor(trackDesc, 'value') === undefined) continue;
        const stopFn = getTrustedMethod(trackDesc.value, 'stop');
        if (stopFn !== null) fnCall(stopFn, trackDesc.value);
      } catch { /* Stop all other tracks. */ }
    }
  } catch { /* Native stream failure. */ }
}

export function createCameraCapture<S extends CameraStream>(options: CameraCaptureOptions<S>) {
  if (options === null || typeof options !== 'object' || arrayIsArray(options)) {
    refuse('INVALID_INPUT');
  }
  const requestFn = getTrustedMethod(options, 'request');
  const attachFn = getTrustedMethod(options, 'attach');
  const detachFn = getTrustedMethod(options, 'detach');
  if (requestFn === null || attachFn === null || detachFn === null) {
    refuse('INVALID_INPUT');
  }

  let epoch = 0;
  let disposed = false;
  let activeStream: S | null = null;
  let activeOwner: object | null = null;
  let snapshot: CameraSnapshot = makeSnapshot('idle', null);
  const listeners = new NativeSet<() => void>();

  const publish = (state: CameraSnapshot['state'], error: QrAppCode | null = null) => {
    snapshot = makeSnapshot(state, error);
    const snap: (() => void)[] = [];
    let idx = 0;
    fnCall(setForEach, listeners, listener => {
      defData(snap, idx++, listener);
    });
    for (let i = 0; i < snap.length; i++) {
      try { snap[i]!(); } catch { /* An observer cannot own the camera. */ }
    }
  };

  const detach = () => {
    try { fnCall(detachFn, options); } catch { /* Cleanup cannot retain tracks or admission. */ }
  };

  const cancel = () => {
    epoch++;
    stop(activeStream);
    activeStream = null;
    detach();
    if (activeOwner !== null && permissionOwner === activeOwner) permissionOwner = null;
    activeOwner = null;
    publish('idle');
  };

  const start = (): Promise<QrAppResult> => pinPromiseCtor(new NativePromise<QrAppResult>(resolve => {
    const generation = epoch;
    let owned: object | null = null;
    let obtained: S | null = null;
    let settled = false;

    const releaseOwned = () => {
      if (owned !== null && permissionOwner === owned) permissionOwner = null;
      owned = null;
    };

    const finishErr = (error: unknown) => {
      if (settled) return;
      settled = true;
      stop(obtained);
      if (obtained !== null) detach();
      obtained = null;
      releaseOwned();
      const failure = makeFailureResult(error);
      if (!disposed && generation === epoch && failure.code !== 'BUSY') {
        publish('error', failure.code);
      }
      resolve(failure);
    };

    const finishOk = () => {
      if (settled) return;
      settled = true;
      releaseOwned();
      resolve(makeOkResult());
    };

    try {
      if (disposed) refuse('CANCELLED');
      if (permissionOwner !== null || activeStream !== null) refuse('BUSY');
      owned = objectCreate(null) as object;
      permissionOwner = owned;
      publish('requesting');
      if (disposed || generation !== epoch) refuse('CANCELLED');

      let reqOut: unknown;
      try {
        reqOut = fnCall(requestFn, options);
      } catch {
        refuse('CAMERA_UNAVAILABLE');
      }

      observeOutcome(
        reqOut,
        streamVal => {
          try {
            if (streamVal === null || typeof streamVal !== 'object') refuse('CAMERA_UNAVAILABLE');
            obtained = streamVal as S;
            if (disposed || generation !== epoch) refuse('CANCELLED');
            try {
              fnCall(attachFn, options, obtained);
            } catch {
              refuse('CAMERA_UNAVAILABLE');
            }
            if (disposed || generation !== epoch) refuse('CANCELLED');
            activeStream = obtained;
            obtained = null;
            activeOwner = owned;
            owned = null;
            publish('live');
            finishOk();
          } catch (err) {
            finishErr(err);
          }
        },
        () => {
          try {
            refuse('CAMERA_UNAVAILABLE');
          } catch (err) {
            finishErr(err);
          }
        },
      );
    } catch (err) {
      finishErr(err);
    }
  }));

  const subscribe = (listener: () => void) => {
    if (typeof listener !== 'function') refuse('INVALID_INPUT');
    fnCall(setAdd, listeners, listener);
    return () => { fnCall(setDelete, listeners, listener); };
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    cancel();
    fnCall(setClear, listeners);
  };

  const controller = {};
  defData(controller, 'getSnapshot', () => snapshot);
  defData(controller, 'subscribe', subscribe);
  defData(controller, 'start', start);
  defData(controller, 'cancel', cancel);
  defData(controller, 'dispose', dispose);
  return objectFreeze(shieldNonThenable(controller)) as unknown as {
    readonly getSnapshot: () => CameraSnapshot;
    readonly subscribe: (listener: () => void) => () => void;
    readonly start: () => Promise<QrAppResult>;
    readonly cancel: () => void;
    readonly dispose: () => void;
  };
}
