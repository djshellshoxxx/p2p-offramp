import type { LocalnetCommand, LocalnetResult } from './protocol.ts';

const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const NativePromise = Promise;
const NativeTypeError = TypeError;
const promiseProto = Promise.prototype;
const promiseThen = Promise.prototype.then;
const symbolSpecies = Symbol.species;
const symbolToStringTag = Symbol.toStringTag;
const origSpeciesGet = Object.getOwnPropertyDescriptor(Promise, symbolSpecies)?.get ?? null;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIsExtensible = Object.isExtensible;
const objectPrototype = Object.prototype;
const reflectDeleteProperty = Reflect.deleteProperty;

const NativeWeakSet = WeakSet;
const weakSetAdd = WeakSet.prototype.add;
const weakSetHas = WeakSet.prototype.has;
const trustedPromises = new NativeWeakSet<Promise<unknown>>();

const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const typedArrayBufferGet = Object.getOwnPropertyDescriptor(typedArrayProto, 'buffer')!.get as (this: Uint8Array) => ArrayBufferLike;
const typedArrayToStringTagGet = Object.getOwnPropertyDescriptor(typedArrayProto, symbolToStringTag)!.get as (this: Uint8Array) => string | undefined;
const typedArrayFill = Uint8Array.prototype.fill;
const arrayBufferByteLengthGet = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get as (this: ArrayBuffer) => number;

const MAX_PROTO_DEPTH = 32;

function makeDesc(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = objectCreate(null) as {
    value: unknown;
    writable: boolean;
    enumerable: boolean;
    configurable: boolean;
  };
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc as PropertyDescriptor;
}

function isSpeciesIntact(): boolean {
  try {
    const desc = objectGetOwnPropertyDescriptor(NativePromise, symbolSpecies);
    return !!desc && !objectHasOwn(desc, 'value') && desc.get === origSpeciesGet;
  } catch {
    return false;
  }
}

function isPromiseProtoCtorIntact(): boolean {
  try {
    const desc = objectGetOwnPropertyDescriptor(promiseProto, 'constructor');
    return !!desc && objectHasOwn(desc, 'value') && desc.value === NativePromise;
  } catch {
    return false;
  }
}

function pinPromise<T>(executor: (resolve: (value: T) => void, reject: (reason?: unknown) => void) => void): Promise<T> {
  const p = new NativePromise<T>((resolve, reject) => {
    executor(resolve, reject);
  });
  fnCall(weakSetAdd, trustedPromises, p);
  return p;
}

function isCrossRealmPromiseProto(proto: object): boolean {
  try {
    const parent = objectGetPrototypeOf(proto);
    if (parent === null || parent === objectPrototype || parent === promiseProto || objectGetPrototypeOf(parent) !== null) return false;
    const tagDesc = objectGetOwnPropertyDescriptor(proto, symbolToStringTag);
    const thenDesc = objectGetOwnPropertyDescriptor(proto, 'then');
    return !!tagDesc && objectHasOwn(tagDesc, 'value') && tagDesc.value === 'Promise' &&
      !!thenDesc && objectHasOwn(thenDesc, 'value') && typeof thenDesc.value === 'function';
  } catch {
    return false;
  }
}

function hasNonObjectProtoThen(value: object): boolean {
  let cursor: object | null = value;
  for (let depth = 0; depth < MAX_PROTO_DEPTH; depth++) {
    let next: object | null;
    try {
      next = objectGetPrototypeOf(cursor);
    } catch {
      return true;
    }
    if (next === null || next === objectPrototype) return false;
    try {
      if (objectGetOwnPropertyDescriptor(next, 'then') !== undefined) return true;
    } catch {
      return true;
    }
    cursor = next;
  }
  return true;
}

function observeOutcome(value: unknown, onOk: (resolved: unknown) => void, onErr: (reason: unknown) => void): void {
  let settled = false;
  const safeOk = (resolved: unknown) => {
    if (settled) return;
    settled = true;
    try { onOk(resolved); } catch { /* Terminal callback must not throw into microtask queue. */ }
  };
  const safeErr = (reason: unknown) => {
    if (settled) return;
    settled = true;
    try { onErr(reason); } catch { /* Terminal callback must not throw into microtask queue. */ }
  };

  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    safeOk(value);
    return;
  }

  let isTrusted = false;
  try {
    isTrusted = fnCall(weakSetHas, trustedPromises, value as Promise<unknown>);
  } catch {
    safeErr(new NativeTypeError('Invalid promise outcome.'));
    return;
  }

  let proto: object | null;
  try {
    proto = objectGetPrototypeOf(value);
  } catch {
    safeErr(new NativeTypeError('Invalid promise outcome.'));
    return;
  }

  if (isTrusted || proto === promiseProto) {
    let ownCtorDesc: PropertyDescriptor | undefined;
    try {
      ownCtorDesc = objectGetOwnPropertyDescriptor(value, 'constructor');
    } catch {
      safeErr(new NativeTypeError('Invalid promise outcome.'));
      return;
    }
    if (proto === promiseProto && ownCtorDesc === undefined && isPromiseProtoCtorIntact() && isSpeciesIntact()) {
      try {
        fnCall(promiseThen, value as Promise<unknown>, safeOk, safeErr);
        return;
      } catch {
        safeErr(new NativeTypeError('Invalid promise outcome.'));
        return;
      }
    }
    if (ownCtorDesc !== undefined && objectHasOwn(ownCtorDesc, 'value') && ownCtorDesc.value === NativePromise && isSpeciesIntact()) {
      try {
        fnCall(promiseThen, value as Promise<unknown>, safeOk, safeErr);
        return;
      } catch {
        safeErr(new NativeTypeError('Invalid promise outcome.'));
        return;
      }
    }
    if (ownCtorDesc === undefined) {
      let extensible = false;
      try { extensible = objectIsExtensible(value); } catch { extensible = false; }
      if (extensible) {
        try {
          objectDefineProperty(value, 'constructor', makeDesc(undefined, true, false, true));
          try {
            fnCall(promiseThen, value as Promise<unknown>, safeOk, safeErr);
            return;
          } finally {
            reflectDeleteProperty(value, 'constructor');
          }
        } catch {
          safeErr(new NativeTypeError('Invalid promise outcome.'));
          return;
        }
      }
    }
    safeErr(new NativeTypeError('Invalid promise outcome.'));
    return;
  }

  // Allow genuine cross-realm native Promises (e.g., vm.runInNewContext test harness) via [[PromiseState]] check
  // with shadowed constructor so neither VM.Promise.prototype.then nor VM.Promise[Symbol.species] runs.
  if (proto !== null && isCrossRealmPromiseProto(proto)) {
    let ownCtorDesc: PropertyDescriptor | undefined;
    let extensible = false;
    try {
      ownCtorDesc = objectGetOwnPropertyDescriptor(value, 'constructor');
      extensible = objectIsExtensible(value);
    } catch {
      safeErr(new NativeTypeError('Invalid promise outcome.'));
      return;
    }
    if (ownCtorDesc === undefined && extensible) {
      try {
        objectDefineProperty(value, 'constructor', makeDesc(undefined, true, false, true));
        try {
          fnCall(promiseThen, value as Promise<unknown>, safeOk, safeErr);
          return;
        } finally {
          reflectDeleteProperty(value, 'constructor');
        }
      } catch {
        safeErr(new NativeTypeError('Invalid promise outcome.'));
        return;
      }
    }
    safeErr(new NativeTypeError('Invalid promise outcome.'));
    return;
  }

  let ownThenDesc: PropertyDescriptor | undefined;
  try {
    ownThenDesc = objectGetOwnPropertyDescriptor(value, 'then');
  } catch {
    safeErr(new NativeTypeError('Invalid promise outcome.'));
    return;
  }
  if (ownThenDesc !== undefined || hasNonObjectProtoThen(value)) {
    safeErr(new NativeTypeError('Custom thenables are not accepted.'));
    return;
  }
  safeOk(value);
}

function ownData(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null) return undefined;
  try {
    const desc = objectGetOwnPropertyDescriptor(obj, key);
    return desc && objectHasOwn(desc, 'value') ? desc.value : undefined;
  } catch {
    return undefined;
  }
}

interface CapturedBuffer {
  readonly bytes: Uint8Array;
}

function captureLocalCommandBytes(cmd: unknown): CapturedBuffer | undefined {
  const type = ownData(cmd, 'type');
  if (type !== 'backup.restore' && type !== 'backup.verify') return undefined;
  const bytes = ownData(cmd, 'bytes');
  if (typeof bytes !== 'object' || bytes === null) return undefined;
  try {
    if (fnCall(typedArrayToStringTagGet, bytes as Uint8Array) !== 'Uint8Array') return undefined;
    const buf = fnCall(typedArrayBufferGet, bytes as Uint8Array);
    // Genuine local ArrayBuffer passes internal [[ArrayBufferData]] brand check; SharedArrayBuffer throws.
    fnCall(arrayBufferByteLengthGet, buf as ArrayBuffer);
    return { bytes: bytes as Uint8Array };
  } catch {
    return undefined;
  }
}

function zeroCaptured(captured: CapturedBuffer | undefined): void {
  if (!captured) return;
  try {
    fnCall(typedArrayFill, captured.bytes, 0);
  } catch {
    /* Local buffer already detached or unavailable. */
  }
}

/** File reads belong to the UI operation that requested them, before any Worker command exists. */
export type LocalnetUiCommand = LocalnetCommand | (() => Promise<LocalnetCommand>);

export function runLocalnetUiCommand(
  input: LocalnetUiCommand,
  current: () => boolean,
  request: (command: LocalnetCommand) => Promise<LocalnetResult>,
): Promise<LocalnetResult | undefined> {
  return pinPromise<LocalnetResult | undefined>((resolve, reject) => {
    let captured = typeof input !== 'function' ? captureLocalCommandBytes(input) : undefined;
    const finishOk = (value: LocalnetResult | undefined) => {
      zeroCaptured(captured);
      resolve(value);
    };
    const finishErr = (reason: unknown) => {
      zeroCaptured(captured);
      reject(reason);
    };

    try {
      if (typeof current !== 'function' || typeof request !== 'function') {
        finishErr(new NativeTypeError('Invalid UI command callbacks.'));
        return;
      }
      if (!current()) {
        finishOk(undefined);
        return;
      }
      const dispatchCommand = (resolved: unknown) => {
        try {
          if (typeof input === 'function') {
            captured = captureLocalCommandBytes(resolved);
          }
          if (!current()) {
            finishOk(undefined);
            return;
          }
          const reqOutcome = request(resolved as LocalnetCommand);
          observeOutcome(
            reqOutcome,
            result => finishOk(result as LocalnetResult),
            err => finishErr(err),
          );
        } catch (err) {
          finishErr(err);
        }
      };

      if (typeof input === 'function') {
        const inputOutcome = input();
        observeOutcome(inputOutcome, dispatchCommand, err => finishErr(err));
      } else {
        dispatchCommand(input);
      }
    } catch (err) {
      finishErr(err);
    }
  });
}
