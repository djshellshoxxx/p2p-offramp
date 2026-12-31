import { fixedFailure, QR_APP_CODES, refuse, type QrAppCode, type QrAppResult } from './protocol.ts';

export interface CameraTrack { stop(): void }
export interface CameraStream { getTracks(): CameraTrack[] }
export interface CameraSnapshot { readonly state: 'idle' | 'requesting' | 'live' | 'error'; readonly error: QrAppCode | null }
export interface CameraCaptureOptions<S extends CameraStream> { request(): Promise<S>; attach(stream: S): void; detach(): void }

const MAX_PROTO_DEPTH = 32;

const NativeError = Error;
const NativePromise = Promise;
const NativeSet = Set;
const NativeWeakSet = WeakSet;
const symbolSpecies = Symbol.species;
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
const origSpeciesGet = objectGetOwnPropertyDescriptor(NativePromise, symbolSpecies)?.get;
const reflectDeleteProperty = Reflect.deleteProperty;
const setAdd = NativeSet.prototype.add;
const setDelete = NativeSet.prototype.delete;
const setClear = NativeSet.prototype.clear;
const setForEach = NativeSet.prototype.forEach;
const weakSetAdd = NativeWeakSet.prototype.add;
const weakSetHas = NativeWeakSet.prototype.has;
const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends readonly unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;

const mediaStreamProto = typeof MediaStream === 'function' ? MediaStream.prototype : null;
const mediaStreamGetTracks = mediaStreamProto !== null ? mediaStreamProto.getTracks : undefined;
const mediaStreamTrackProto = typeof MediaStreamTrack === 'function' ? MediaStreamTrack.prototype : null;
const mediaStreamTrackStop = mediaStreamTrackProto !== null ? mediaStreamTrackProto.stop : undefined;

const VALID_QR_CODES = objectCreate(null) as Record<string, QrAppCode>;
for (let i = 0; i < QR_APP_CODES.length; i++) {
  const code = QR_APP_CODES[i]!;
  VALID_QR_CODES[code] = code;
}

const trustedPromises = new NativeWeakSet<object>();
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

function makeOkResult(): QrAppResult {
  const out = {};
  defData(out, 'ok', true);
  return objectFreeze(shieldNonThenable(out)) as unknown as QrAppResult;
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

function stop(stream: CameraStream | null): void {
  if (!stream) return;
  try {
    let tracks: unknown;
    if (mediaStreamProto !== null && typeof mediaStreamGetTracks === 'function' && hasProto(stream, mediaStreamProto)) {
      tracks = fnCall(mediaStreamGetTracks, stream as unknown as MediaStream);
    } else {
      const getTracks = getTrustedMethod(stream, 'getTracks');
      if (getTracks === null) return;
      tracks = fnCall(getTracks, stream);
    }
    if (!arrayIsArray(tracks)) return;
    for (let i = 0; i < tracks.length; i++) {
      try {
        const trackDesc = objectGetOwnPropertyDescriptor(tracks, i);
        if (trackDesc === undefined || objectGetOwnPropertyDescriptor(trackDesc, 'value') === undefined) continue;
        const track = trackDesc.value;
        if (track === null || typeof track !== 'object') continue;
        if (mediaStreamTrackProto !== null && typeof mediaStreamTrackStop === 'function' && hasProto(track, mediaStreamTrackProto)) {
          fnCall(mediaStreamTrackStop, track as unknown as MediaStreamTrack);
        } else {
          const stopFn = getTrustedMethod(track, 'stop');
          if (stopFn !== null) fnCall(stopFn, track);
        }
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
