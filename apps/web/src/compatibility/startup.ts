/** Trusted Bootstrap composition only. API presence may refuse initialization; it never grants wallet,
 * device or storage qualification. The existing runtime still owns actual construction and service checks. */
import { runtimeFailure, type RuntimeResult } from '../../../../packages/schemas/index.ts';
import { REQUIRED_CAPABILITIES } from './model.ts';
import type { StartupCapabilitySnapshot } from './probe.ts';

const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const NativePromise = Promise;
const NativeTypeError = TypeError;
const NativeWeakSet = WeakSet;
const weakSetAdd = WeakSet.prototype.add;
const weakSetHas = WeakSet.prototype.has;
const trustedPromises = new NativeWeakSet<Promise<unknown>>();
const promiseProto = Promise.prototype;
const promiseThen = Promise.prototype.then;
const symbolSpecies = Symbol.species;
const origSpeciesGet = Object.getOwnPropertyDescriptor(Promise, symbolSpecies)?.get ?? null;
const arrayIsArray = Array.isArray;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIsExtensible = Object.isExtensible;
const objectPrototype = Object.prototype;
const reflectDeleteProperty = Reflect.deleteProperty;

const MAX_PROTO_DEPTH = 32;

type RequiredCapability = (typeof REQUIRED_CAPABILITIES)[number];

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

function definePlain(target: object, key: string | number, value: unknown): void {
  objectDefineProperty(target, key, makeDesc(value, true, true, true));
}

const CAPTURED_REQUIRED: readonly RequiredCapability[] = (() => {
  const copy: RequiredCapability[] = [];
  for (let i = 0; i < REQUIRED_CAPABILITIES.length; i++) {
    objectDefineProperty(copy, i, makeDesc(REQUIRED_CAPABILITIES[i], false, true, false));
  }
  return objectFreeze(copy);
})();

function cloneAllRequired(): RequiredCapability[] {
  const out: RequiredCapability[] = [];
  for (let i = 0; i < CAPTURED_REQUIRED.length; i++) {
    definePlain(out, i, CAPTURED_REQUIRED[i]);
  }
  return out;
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

const symbolToStringTag = Symbol.toStringTag;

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
    // Unconditionally reject any Promise subclass/derivative even if Promise.prototype.then was deleted.
    if (next === promiseProto) return true;
    try {
      if (objectGetOwnPropertyDescriptor(next, 'then') !== undefined) return true;
    } catch {
      return true;
    }
    cursor = next;
  }
  return true;
}

function reachesObjectPrototype(value: object): boolean {
  let cursor: object | null = value;
  for (let depth = 0; depth < MAX_PROTO_DEPTH; depth++) {
    let next: object | null;
    try {
      next = objectGetPrototypeOf(cursor);
    } catch {
      return true;
    }
    if (next === null) return false;
    if (next === objectPrototype) return true;
    cursor = next;
  }
  return true;
}

function isObjectProtoThenPolluted(): boolean {
  try {
    return objectGetOwnPropertyDescriptor(objectPrototype, 'then') !== undefined;
  } catch {
    return true;
  }
}

function toNullProtoFailure<T>(failure: RuntimeResult<T>): RuntimeResult<T> {
  const out = objectCreate(null) as Record<string, unknown>;
  out.ok = false;
  const errObj = ownValue(failure, 'error');
  const errCopy = objectCreate(null) as Record<string, unknown>;
  const code = ownValue(errObj, 'code');
  errCopy.code = typeof code === 'string' ? code : 'UNSUPPORTED_ENVIRONMENT';
  const messageKey = ownValue(errObj, 'messageKey');
  errCopy.messageKey = typeof messageKey === 'string' ? messageKey : 'runtime.error.unsupported_environment';
  out.error = objectFreeze(errCopy);
  return objectFreeze(out) as unknown as RuntimeResult<T>;
}

const UNSUPPORTED_ENV_FAILURE = runtimeFailure('UNSUPPORTED_ENVIRONMENT');
const UNSUPPORTED_ENV_FAILURE_NULL_PROTO = toNullProtoFailure(UNSUPPORTED_ENV_FAILURE);

function safeResolve<T>(
  val: unknown,
  resolve: (value: T) => void,
  reject: (reason?: unknown) => void,
): void {
  if (val === null || (typeof val !== 'object' && typeof val !== 'function')) {
    resolve(val as T);
    return;
  }
  let ownThenDesc: PropertyDescriptor | undefined;
  try {
    ownThenDesc = objectGetOwnPropertyDescriptor(val, 'then');
  } catch {
    reject(new NativeTypeError('Invalid promise outcome.'));
    return;
  }
  if (ownThenDesc !== undefined || hasNonObjectProtoThen(val)) {
    reject(new NativeTypeError('Custom thenables are not accepted.'));
    return;
  }
  if (isObjectProtoThenPolluted() && reachesObjectPrototype(val)) {
    let extensible = false;
    try { extensible = objectIsExtensible(val); } catch { extensible = false; }
    if (extensible) {
      try {
        objectDefineProperty(val, 'then', makeDesc(undefined, true, false, true));
        try {
          resolve(val as T);
          return;
        } finally {
          reflectDeleteProperty(val, 'then');
        }
      } catch {
        reject(new NativeTypeError('Invalid promise outcome.'));
        return;
      }
    }
    reject(new NativeTypeError('Invalid promise outcome.'));
    return;
  }
  resolve(val as T);
}

function observeOutcome(value: unknown, onOk: (resolved: unknown) => void, onErr: (reason: unknown) => void): void {
  let settled = false;
  const safeOk = (resolved: unknown) => {
    if (settled) return;
    settled = true;
    try { onOk(resolved); } catch { /* ignore */ }
  };
  const safeErr = (reason: unknown) => {
    if (settled) return;
    settled = true;
    try { onErr(reason); } catch { /* ignore */ }
  };
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    safeOk(value);
    return;
  }
  let isTrusted = false;
  let proto: object | null = null;
  try {
    isTrusted = fnCall(weakSetHas, trustedPromises, value as Promise<unknown>);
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

// Use the same observation for service admission and the recovery notice.
// Read only own data properties. A missing field or failed read cannot grant admission.
function ownValue(object: unknown, key: string): unknown {
  if (!object || typeof object !== 'object') return undefined;
  const property = objectGetOwnPropertyDescriptor(object, key);
  return property && objectHasOwn(property, 'value') ? property.value : undefined;
}

export function requiredApiStatus(snapshot: StartupCapabilitySnapshot): {
  eligible: boolean;
  missing: readonly RequiredCapability[];
} {
  try {
    if (!snapshot || typeof snapshot !== 'object' || arrayIsArray(snapshot)) {
      const fallback = {} as { eligible: boolean; missing: readonly RequiredCapability[] };
      definePlain(fallback, 'eligible', false);
      definePlain(fallback, 'missing', cloneAllRequired());
      return fallback;
    }
    const required = ownValue(snapshot, 'required');
    const storage = ownValue(snapshot, 'storageAccess');
    const mode = ownValue(snapshot, 'mode');
    const missing: RequiredCapability[] = [];
    let missingCount = 0;
    const requiredObj = required && typeof required === 'object' && !arrayIsArray(required) ? required : null;
    for (let i = 0; i < CAPTURED_REQUIRED.length; i++) {
      const key = CAPTURED_REQUIRED[i]!;
      const present = requiredObj !== null && ownValue(requiredObj, key) === 'present';
      if (!present || (key === 'indexeddb' && storage !== 'available' && storage !== 'unverified')) {
        definePlain(missing, missingCount++, key);
      }
    }
    const out = {} as { eligible: boolean; missing: readonly RequiredCapability[] };
    definePlain(out, 'eligible', missingCount === 0 && mode === 'runtime-candidate');
    definePlain(out, 'missing', missing);
    return out;
  } catch {
    const fallback = {} as { eligible: boolean; missing: readonly RequiredCapability[] };
    definePlain(fallback, 'eligible', false);
    definePlain(fallback, 'missing', cloneAllRequired());
    return fallback;
  }
}

export function startWithRequiredApis<T>(
  snapshot: StartupCapabilitySnapshot,
  initialize: () => Promise<RuntimeResult<T>>,
): Promise<RuntimeResult<T>> {
  return pinPromise<RuntimeResult<T>>((resolve, reject) => {
    try {
      const status = requiredApiStatus(snapshot);
      if (!status.eligible) {
        resolve((isObjectProtoThenPolluted() ? UNSUPPORTED_ENV_FAILURE_NULL_PROTO : UNSUPPORTED_ENV_FAILURE) as RuntimeResult<T>);
        return;
      }
      if (typeof initialize !== 'function') {
        reject(new NativeTypeError('initialize must be a function.'));
        return;
      }
      const outcome = initialize();
      observeOutcome(outcome, value => safeResolve<RuntimeResult<T>>(value, resolve, reject), reject);
    } catch (err) {
      reject(err);
    }
  });
}
