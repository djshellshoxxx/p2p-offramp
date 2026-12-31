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
const symSpecies = Symbol.species;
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

/**
 * Descriptor-only check proving that `SpeciesConstructor(candidate, %Promise%)` cannot invoke
 * any accessor (`constructor` or `[Symbol.species]`), throw on non-object `constructor`, or
 * dispatch to a foreign constructor. Returns `true` only when `constructor` is absent/data-`undefined`,
 * or an object whose `[Symbol.species]` resolves to absent or data `undefined`/`null`/`NativePromise`.
 */
function isSpeciesSafeData(candidate: object): boolean {
  let cursor: object | null = candidate;
  let depth = 0;
  let ctorDesc: PropertyDescriptor | undefined;
  while (cursor !== null && depth++ < 32) {
    try {
      ctorDesc = objGetOwnPropDesc(cursor, 'constructor');
    } catch {
      return false;
    }
    if (ctorDesc !== undefined) break;
    try {
      cursor = objGetPrototypeOf(cursor);
    } catch {
      return false;
    }
  }
  if (ctorDesc === undefined) return cursor === null;
  if (!objHasOwn(ctorDesc, 'value')) return false;
  const ctor = ctorDesc.value;
  if (ctor === undefined) return true;
  if ((typeof ctor !== 'object' && typeof ctor !== 'function') || ctor === null) return false;

  let speciesCursor: object | null = ctor;
  let speciesDepth = 0;
  let speciesDesc: PropertyDescriptor | undefined;
  while (speciesCursor !== null && speciesDepth++ < 32) {
    try {
      speciesDesc = objGetOwnPropDesc(speciesCursor, symSpecies);
    } catch {
      return false;
    }
    if (speciesDesc !== undefined) break;
    try {
      speciesCursor = objGetPrototypeOf(speciesCursor);
    } catch {
      return false;
    }
  }
  if (speciesDesc === undefined) return speciesCursor === null;
  if (!objHasOwn(speciesDesc, 'value')) return false;
  const species = speciesDesc.value;
  return species === undefined || species === null || species === NativePromise;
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
 * non-patchable object whose `constructor`/`[Symbol.species]` chain is not descriptor-safe.
 */
function tryAdoptNativePromise(
  candidate: object,
  onFulfilled: (value: unknown) => void,
  onRejected: (reason: unknown) => void,
): 'adopted' | 'not-promise' | 'unadoptable' {
  let hadOwnCtor = false;
  let origCtorDesc: PropertyDescriptor | undefined;
  let patchedCtor = false;
  try {
    hadOwnCtor = objHasOwn(candidate, 'constructor');
    origCtorDesc = hadOwnCtor ? objGetOwnPropDesc(candidate, 'constructor') : undefined;
    const canPatch = hadOwnCtor
      ? Boolean(origCtorDesc && origCtorDesc.configurable)
      : objIsExtensible(candidate);
    if (canPatch) {
      objDefineProperty(candidate, 'constructor', makeDescriptor(undefined, false, true, true));
      patchedCtor = true;
    } else if (!isSpeciesSafeData(candidate)) {
      return 'unadoptable';
    }
    // Own `constructor: undefined` (or verified species-safe data) makes ECMA-262
    // SpeciesConstructor return %Promise% directly without invoking accessors or foreign ctors.
    reflectApply(promiseThen, candidate, [onFulfilled, onRejected]);
    return 'adopted';
  } catch {
    // Because SpeciesConstructor was either bypassed via `constructor: undefined` or proven
    // descriptor-safe before calling promiseThen, any thrown TypeError is the Promise brand check.
    return 'not-promise';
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
