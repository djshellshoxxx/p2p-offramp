/** Test-only browser result correlation. No previous attempt can complete a later wait. */
export const MAX_UPDATE_ATTEMPTS = 32;
export type AttemptState<T> =
  | Readonly<{ id: number; state: 'pending' }>
  | Readonly<{ id: number; state: 'completed'; result: T }>
  | Readonly<{ id: number; state: 'failed'; error: string }>;

interface Attempt<T> {
  state: AttemptState<T>;
  readonly promise: Promise<T>;
}

const OBJ_PROTO = Object.prototype;
const NativeMap = Map;
const NativePromise = Promise;
const NativeError = Error;
const objCreate = Object.create;
const objDefineProperty = Object.defineProperty;
const objFreeze = Object.freeze;
const objGetOwnPropDesc = Object.getOwnPropertyDescriptor;
const objGetPrototypeOf = Object.getPrototypeOf;
const objHasOwn = Object.hasOwn;
const objIsExtensible = Object.isExtensible;
const numberIsSafeInteger = Number.isSafeInteger;
const reflectApply = Reflect.apply;
const reflectDeleteProperty = Reflect.deleteProperty;
const scheduleMicrotask = queueMicrotask;
const mapGet = Map.prototype.get;
const mapSet = Map.prototype.set;
const mapSizeGet = Object.getOwnPropertyDescriptor(Map.prototype, 'size')!.get!;
const promiseThen = Promise.prototype.then;

function makeDescriptor(value: unknown, enumerable: boolean, writable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = objCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = enumerable;
  desc.writable = writable;
  desc.configurable = configurable;
  return desc;
}

function defineReadonlyData(target: object, key: string, value: unknown): void {
  objDefineProperty(target, key, makeDescriptor(value, true, false, false));
}

function makePendingState<T>(id: number): AttemptState<T> {
  const state = objCreate(OBJ_PROTO) as AttemptState<T>;
  defineReadonlyData(state, 'id', id);
  defineReadonlyData(state, 'state', 'pending');
  return objFreeze(state);
}

function makeCompletedState<T>(id: number, result: T): AttemptState<T> {
  const state = objCreate(OBJ_PROTO) as AttemptState<T>;
  defineReadonlyData(state, 'id', id);
  defineReadonlyData(state, 'state', 'completed');
  defineReadonlyData(state, 'result', result);
  return objFreeze(state);
}

function makeFailedState<T>(id: number): AttemptState<T> {
  const state = objCreate(OBJ_PROTO) as AttemptState<T>;
  defineReadonlyData(state, 'id', id);
  defineReadonlyData(state, 'state', 'failed');
  defineReadonlyData(state, 'error', 'UPDATE_ATTEMPT_FAILED');
  return objFreeze(state);
}

function hasInheritedThen(value: object): boolean {
  let cursor: object | null;
  try {
    cursor = objGetPrototypeOf(value);
  } catch {
    return true;
  }
  let depth = 0;
  while (cursor !== null && depth++ < 32) {
    if (objHasOwn(cursor, 'then')) return true;
    try {
      cursor = objGetPrototypeOf(cursor);
    } catch {
      return true;
    }
  }
  return cursor !== null;
}

/**
 * Resolves `promise` with `value` without triggering inherited `Object.prototype.then`
 * on plain objects. For extensible objects with no own `then`, temporarily shadows own
 * `then: undefined` synchronously across `resolve(value)` and restores immediately in `finally`.
 * Non-extensible objects inheriting a poisoned prototype `then` fail closed to `reject`.
 */
function safeResolve<T>(resolve: (v: T) => void, reject: (reason?: unknown) => void, value: unknown): void {
  if (typeof value !== 'object' && typeof value !== 'function') {
    resolve(value as T);
    return;
  }
  if (value === null) {
    resolve(value as T);
    return;
  }
  let hasOwnThen = false;
  try {
    hasOwnThen = objHasOwn(value, 'then');
  } catch {
    reject(new NativeError('UPDATE_ATTEMPT_FAILED'));
    return;
  }
  if (hasOwnThen) {
    resolve(value as T);
    return;
  }
  let extensible = false;
  try {
    extensible = objIsExtensible(value);
  } catch {
    reject(new NativeError('UPDATE_ATTEMPT_FAILED'));
    return;
  }
  if (extensible) {
    let shadowed = false;
    try {
      objDefineProperty(value, 'then', makeDescriptor(undefined, false, true, true));
      shadowed = true;
      resolve(value as T);
      return;
    } catch (error) {
      reject(error);
      return;
    } finally {
      if (shadowed) {
        try { reflectDeleteProperty(value, 'then'); } catch { /* Best-effort restore. */ }
      }
    }
  }
  if (hasInheritedThen(value)) {
    reject(new NativeError('UPDATE_ATTEMPT_FAILED'));
    return;
  }
  resolve(value as T);
}

function resolvesConstructorToUndefined(candidate: object): boolean {
  let cursor: object | null = candidate;
  let depth = 0;
  while (cursor !== null && depth++ < 32) {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = objGetOwnPropDesc(cursor, 'constructor');
    } catch {
      return false;
    }
    if (desc !== undefined) {
      return objHasOwn(desc, 'value') && desc.value === undefined;
    }
    try {
      cursor = objGetPrototypeOf(cursor);
    } catch {
      return false;
    }
  }
  return cursor === null;
}

function hasPrototypeInChain(candidate: object, targetProto: object): boolean {
  let cursor: object | null;
  try {
    cursor = objGetPrototypeOf(candidate);
  } catch {
    return true;
  }
  let depth = 0;
  while (cursor !== null && depth++ < 32) {
    if (cursor === targetProto) return true;
    try {
      cursor = objGetPrototypeOf(cursor);
    } catch {
      return true;
    }
  }
  return cursor !== null;
}

function cloneDescriptorToNullProto(desc: PropertyDescriptor): PropertyDescriptor {
  const copy = objCreate(null) as PropertyDescriptor;
  if (objHasOwn(desc, 'enumerable') && desc.enumerable !== undefined) copy.enumerable = desc.enumerable;
  if (objHasOwn(desc, 'configurable') && desc.configurable !== undefined) copy.configurable = desc.configurable;
  if (objHasOwn(desc, 'value')) {
    copy.value = desc.value;
    if (objHasOwn(desc, 'writable') && desc.writable !== undefined) copy.writable = desc.writable;
  } else {
    if (objHasOwn(desc, 'get') && desc.get !== undefined) copy.get = desc.get;
    if (objHasOwn(desc, 'set') && desc.set !== undefined) copy.set = desc.set;
  }
  return copy;
}

/**
 * Attaches fulfillment/rejection callbacks to a native Promise without invoking
 * `Promise.prototype.then`, `Promise.prototype.constructor`, or `Promise[Symbol.species]`.
 * Returns `'adopted'` if `candidate` was a genuine native Promise and handlers were attached,
 * `'not-promise'` if `candidate` is not a native Promise, or `'unadoptable'` if it is a
 * non-patchable Promise whose `constructor` prevents safely bypassing `SpeciesConstructor`.
 */
function tryAdoptNativePromise(
  candidate: object,
  onFulfilled: (value: unknown) => void,
  onRejected: (reason: unknown) => void,
): 'adopted' | 'not-promise' | 'unadoptable' {
  let hadOwnCtor = false;
  let origCtorDesc: PropertyDescriptor | undefined;
  let patchedCtor = false;
  let safeWithoutPatch = false;
  try {
    hadOwnCtor = objHasOwn(candidate, 'constructor');
    origCtorDesc = hadOwnCtor ? objGetOwnPropDesc(candidate, 'constructor') : undefined;
    const canPatch = hadOwnCtor
      ? Boolean(origCtorDesc && origCtorDesc.configurable)
      : objIsExtensible(candidate);
    if (canPatch) {
      objDefineProperty(candidate, 'constructor', makeDescriptor(undefined, false, true, true));
      patchedCtor = true;
    } else {
      safeWithoutPatch = resolvesConstructorToUndefined(candidate);
      if (!safeWithoutPatch && hasPrototypeInChain(candidate, NativePromise.prototype)) {
        return 'unadoptable';
      }
    }
    // Own `constructor: undefined` makes ECMA-262 SpeciesConstructor return %Promise% directly
    // without touching Promise.prototype.constructor or Promise[Symbol.species].
    reflectApply(promiseThen, candidate, [onFulfilled, onRejected]);
    return 'adopted';
  } catch {
    // If `constructor` resolved to undefined (patched or innate), the only TypeError from
    // promiseThen is the Promise internal-slot brand check (not a native Promise).
    if (patchedCtor || safeWithoutPatch) return 'not-promise';
    // Non-Promise non-extensible objects (e.g. Object.freeze({ a: 1 })) fail the brand check
    // before SpeciesConstructor runs.
    return hasPrototypeInChain(candidate, NativePromise.prototype) ? 'unadoptable' : 'not-promise';
  } finally {
    if (patchedCtor) {
      try {
        if (hadOwnCtor && origCtorDesc) {
          objDefineProperty(candidate, 'constructor', cloneDescriptorToNullProto(origCtorDesc));
        } else {
          reflectDeleteProperty(candidate, 'constructor');
        }
      } catch { /* Best-effort restore. */ }
    }
  }
}

export class AttemptLedger<T> {
  readonly #attempts = new NativeMap<number, Attempt<T>>();

  start(run: () => Promise<T>): number {
    if (typeof run !== 'function') throw new NativeError('INVALID_UPDATE_ATTEMPT');
    const size = reflectApply(mapSizeGet, this.#attempts, []) as number;
    if (size >= MAX_UPDATE_ATTEMPTS) throw new NativeError('UPDATE_ATTEMPT_LIMIT');
    // Admit synchronously; the callback cannot run before its own pending state exists.
    const id = size + 1;
    const attempt: Attempt<T> = objCreate(null) as Attempt<T>;
    attempt.state = makePendingState<T>(id);

    const promise = new NativePromise<T>((resolve, reject) => {
      let settled = false;
      const settleFulfilled = (value: unknown) => {
        if (settled) return;
        settled = true;
        safeResolve<T>(resolve, reject, value);
      };
      const settleRejected = (reason: unknown) => {
        if (settled) return;
        settled = true;
        reject(reason);
      };

      scheduleMicrotask(() => {
        let out: unknown;
        try {
          out = run();
        } catch (error) {
          settleRejected(error);
          return;
        }
        if (typeof out === 'object' && out !== null) {
          const status = tryAdoptNativePromise(out, settleFulfilled, settleRejected);
          if (status === 'adopted') return;
          if (status === 'unadoptable') {
            settleRejected(new NativeError('UPDATE_ATTEMPT_FAILED'));
            return;
          }
        }
        settleFulfilled(out);
      });
    });

    // Pin own `constructor: undefined` on the owned promise so attaching the state-sync
    // reactions never touches Promise.prototype.constructor or Promise[Symbol.species].
    objDefineProperty(promise, 'constructor', makeDescriptor(undefined, false, false, false));
    // Attach both reactions immediately (before any caller wait() subscriber) so attempt.state
    // always matches the owned promise outcome and polled-only rejections never go unhandled.
    void reflectApply(promiseThen, promise, [
      (result: T) => { attempt.state = makeCompletedState<T>(id, result); },
      () => { attempt.state = makeFailedState<T>(id); },
    ]);

    defineReadonlyData(attempt, 'promise', promise);
    reflectApply(mapSet, this.#attempts, [id, attempt]);
    return id;
  }

  #get(id: number): Attempt<T> {
    if (typeof id !== 'number' || !numberIsSafeInteger(id) || id < 1) throw new NativeError('UNKNOWN_UPDATE_ATTEMPT');
    const attempt = reflectApply(mapGet, this.#attempts, [id]) as Attempt<T> | undefined;
    if (!attempt) throw new NativeError('UNKNOWN_UPDATE_ATTEMPT');
    return attempt;
  }

  read(id: number): AttemptState<T> { return this.#get(id).state; }

  /** The owned promise retains the original failure; polled snapshots expose a fixed label. */
  wait(id: number): Promise<T> { return this.#get(id).promise; }
}
