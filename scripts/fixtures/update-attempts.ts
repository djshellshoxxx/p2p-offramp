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
const numberIsSafeInteger = Number.isSafeInteger;
const reflectApply = Reflect.apply;
const mapGet = Map.prototype.get;
const mapSet = Map.prototype.set;
const mapSizeGet = Object.getOwnPropertyDescriptor(Map.prototype, 'size')!.get!;
const promiseThen = Promise.prototype.then;

function defineReadonlyData(target: object, key: string, value: unknown): void {
  const desc = objCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = false;
  desc.configurable = false;
  objDefineProperty(target, key, desc);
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

function resolvedUndefined(): Promise<void> {
  return new NativePromise<void>(resolve => { resolve(undefined); });
}

export class AttemptLedger<T> {
  readonly #attempts = new NativeMap<number, Attempt<T>>();

  start(run: () => Promise<T>): number {
    if (typeof run !== 'function') throw new NativeError('INVALID_UPDATE_ATTEMPT');
    const size = reflectApply(mapSizeGet, this.#attempts, []) as number;
    if (size >= MAX_UPDATE_ATTEMPTS) throw new NativeError('UPDATE_ATTEMPT_LIMIT');
    // Admit synchronously; the callback cannot run before its own pending state exists.
    const id = size + 1;
    const promise = new NativePromise<T>((resolve, reject) => {
      void reflectApply(promiseThen, resolvedUndefined(), [() => {
        let out: unknown;
        try {
          out = run();
        } catch (error) {
          reject(error);
          return;
        }
        let adopted = false;
        if (typeof out === 'object' && out !== null) {
          try {
            reflectApply(promiseThen, out, [resolve, reject]);
            adopted = true;
          } catch {
            // Non-Promise values (including plain objects or custom thenables) fall through to resolve.
          }
        }
        if (!adopted) resolve(out as T);
      }]);
    });
    const attempt: Attempt<T> = objCreate(null) as Attempt<T>;
    attempt.state = makePendingState<T>(id);
    defineReadonlyData(attempt, 'promise', promise);
    reflectApply(mapSet, this.#attempts, [id, attempt]);
    // Both handlers are attached immediately, including when the caller only polls read().
    // Completion has no public setter or caller-selected identity.
    void reflectApply(promiseThen, promise, [
      (result: T) => { attempt.state = makeCompletedState<T>(id, result); },
      () => { attempt.state = makeFailedState<T>(id); },
    ]);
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
