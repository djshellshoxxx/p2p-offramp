/** G13: this wrapper is exclusively for policy-authorized idempotent reads, never wallet/economic calls. */
import type { CoreResult } from '../../schemas/index.ts';
import { createCoreError, normalizeError } from './errors.ts';

export const READ_MAX_ATTEMPTS = 3;
export const READ_ATTEMPT_TIMEOUT_MS = 10_000;
export const READ_OPERATION_BUDGET_MS = 35_000;
export interface ReadRetryOptions {
  readonly signal: AbortSignal;
  readonly operationId: string;
  /** The owning generation/policy boundary; false invalidates outputs and forbids new attempts. */
  readonly isCurrent?: () => boolean;
}
export interface ReadRetryRuntime {
  now(): number;
  random(): number;
  schedule(callback: () => void, delayMs: number): () => void;
}
type ReadOperation<T> = (signal: AbortSignal) => Promise<CoreResult<T>>;
type Retrier = <T>(operation: ReadOperation<T>, options: ReadRetryOptions) => Promise<CoreResult<T>>;

const nativeGlobal = globalThis;
const NativeAbortController = typeof AbortController === 'function' ? AbortController : undefined;
const NativeAbortSignal = typeof AbortSignal === 'function' ? AbortSignal : undefined;
const NativeEventTarget = typeof EventTarget === 'function' ? EventTarget : undefined;
const NativePromise = Promise;
const NativeUint32Array = Uint32Array;
const NativeArrayBuffer = ArrayBuffer;
const NativeDataView = DataView;
const NativeSet = Set;
const nativeSetTimeout = typeof nativeGlobal.setTimeout === 'function' ? nativeGlobal.setTimeout : undefined;
const nativeClearTimeout = typeof nativeGlobal.clearTimeout === 'function' ? nativeGlobal.clearTimeout : undefined;
const nativeQueueMicrotask = typeof nativeGlobal.queueMicrotask === 'function' ? nativeGlobal.queueMicrotask : undefined;
const nativePerformance = nativeGlobal.performance;
const nativePerformanceNow = nativePerformance && typeof nativePerformance.now === 'function' ? nativePerformance.now : undefined;
const numberIsFinite = Number.isFinite;
const mathFloor = Math.floor;
const mathMax = Math.max;
const mathMin = Math.min;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetOwnPropertySymbols = Object.getOwnPropertySymbols;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const reflectApply = Reflect.apply;
const stringCharCodeAt = String.prototype.charCodeAt;
const symbolIterator = Symbol.iterator;
const setAdd = NativeSet.prototype.add;
const setHas = NativeSet.prototype.has;

const nativeSignalPrototype = NativeAbortSignal ? NativeAbortSignal.prototype : undefined;
const nativeEventTargetPrototype = NativeEventTarget ? NativeEventTarget.prototype : undefined;
const nativeAddListener = nativeEventTargetPrototype ? nativeEventTargetPrototype.addEventListener : undefined;
const nativeRemoveListener = nativeEventTargetPrototype ? nativeEventTargetPrototype.removeEventListener : undefined;
const abortControllerAbort = NativeAbortController ? NativeAbortController.prototype.abort : undefined;
const abortControllerSignalGet = NativeAbortController
  ? objectGetOwnPropertyDescriptor(NativeAbortController.prototype, 'signal')?.get
  : undefined;
const abortSignalAbortedGet = nativeSignalPrototype
  ? objectGetOwnPropertyDescriptor(nativeSignalPrototype, 'aborted')?.get
  : undefined;
const nativeSignalAny: ((signals: Iterable<AbortSignal>) => AbortSignal) | undefined =
  NativeAbortSignal && typeof (NativeAbortSignal as unknown as { any?: unknown }).any === 'function'
    ? (NativeAbortSignal as unknown as { any: (signals: Iterable<AbortSignal>) => AbortSignal }).any.bind(NativeAbortSignal)
    : undefined;

// Capture internal hook symbols defined on AbortSignal.prototype / EventTarget.prototype (e.g. Node 24
// kNewListener / kRemoveListener) so a tampered genuine AbortSignal cannot intercept listener attachment.
const PROTOTYPE_HOOK_SYMBOLS = (() => {
  const syms = new NativeSet<symbol>();
  if (nativeSignalPrototype) {
    const own = objectGetOwnPropertySymbols(nativeSignalPrototype);
    for (let i = 0; i < own.length; i++) reflectApply(setAdd, syms, [own[i]!]);
  }
  if (nativeEventTargetPrototype) {
    const own = objectGetOwnPropertySymbols(nativeEventTargetPrototype);
    for (let i = 0; i < own.length; i++) reflectApply(setAdd, syms, [own[i]!]);
  }
  return syms;
})();

const typedArrayProto = objectGetPrototypeOf(NativeUint32Array.prototype);
const typedArrayBufferGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'buffer')!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get!;
const typedArrayFill = typedArrayProto.fill as (value: number, start?: number, end?: number) => Uint32Array;
const arrayBufferDetachedGet = objectGetOwnPropertyDescriptor(NativeArrayBuffer.prototype, 'detached')?.get;
const dataViewGetUint32 = NativeDataView.prototype.getUint32;

const ONCE_LISTENER_OPTIONS: AddEventListenerOptions = (() => {
  const opts = objectCreate(null) as { once: boolean };
  opts.once = true;
  return objectFreeze(opts) as AddEventListenerOptions;
})();

const RUNTIME_FAULT = objectFreeze(objectCreate(null));

const nativeIsProxy: ((value: unknown) => boolean) | undefined = (() => {
  try {
    const ownData = (target: unknown, key: string): unknown => {
      if (typeof target !== 'object' || target === null) return undefined;
      const d = objectGetOwnPropertyDescriptor(target, key);
      return d && objectHasOwn(d, 'value') ? d.value : undefined;
    };
    const proc = (nativeGlobal as { process?: unknown }).process;
    const getBuiltin = ownData(proc, 'getBuiltinModule');
    if (typeof getBuiltin !== 'function') return undefined;
    const mod = reflectApply(getBuiltin, proc, ['node:util']);
    const types = ownData(mod, 'types');
    const isProxy = ownData(types, 'isProxy');
    return typeof isProxy === 'function' ? (isProxy as (value: unknown) => boolean).bind(types) : undefined;
  } catch { return undefined; }
})();

const BRAND_OK_SENTINEL = objectFreeze(objectCreate(null));

function probeSentinelBrand(input: unknown): boolean {
  if (!nativeSignalAny) return false;
  let yielded = false;
  let brandPassed = false;
  const iterable = objectCreate(null) as Record<symbol, () => Iterator<AbortSignal>>;
  iterable[symbolIterator] = () => {
    const iter = objectCreate(null) as { next(): IteratorResult<AbortSignal> };
    iter.next = () => {
      if (!yielded) {
        yielded = true;
        const step = objectCreate(null) as { done: boolean; value: AbortSignal };
        step.done = false;
        step.value = input as AbortSignal;
        return step as IteratorResult<AbortSignal>;
      }
      brandPassed = true;
      throw BRAND_OK_SENTINEL;
    };
    return iter;
  };
  try {
    nativeSignalAny(iterable as unknown as Iterable<AbortSignal>);
    return false;
  } catch (err) {
    return brandPassed && err === BRAND_OK_SENTINEL;
  }
}

function makeSingleSignalIterable(input: unknown): Iterable<AbortSignal> {
  let yielded = false;
  const iterable = objectCreate(null) as Record<symbol, () => Iterator<AbortSignal>>;
  iterable[symbolIterator] = () => {
    const iter = objectCreate(null) as { next(): IteratorResult<AbortSignal> };
    iter.next = () => {
      const step = objectCreate(null) as { done: boolean; value: AbortSignal | undefined };
      if (!yielded) {
        yielded = true;
        step.done = false;
        step.value = input as AbortSignal;
      } else {
        step.done = true;
        step.value = undefined;
      }
      return step as IteratorResult<AbortSignal>;
    };
    return iter;
  };
  return iterable as unknown as Iterable<AbortSignal>;
}

// Verify at module load whether AbortSignal.any validates signals[0]'s internal brand before calling next()
// a second time (true on Chromium/Firefox/WebKit and Node >= 24.16; false on Node <= 24.15 which collects
// the iterable before running validateAbortSignal).
const sentinelBrandCheckSupported: boolean = (() => {
  if (!nativeSignalAny || !nativeSignalPrototype || !NativeAbortController) return false;
  try {
    const real = new NativeAbortController().signal;
    const forged = objectCreate(nativeSignalPrototype);
    const syms = objectGetOwnPropertySymbols(real);
    for (let i = 0; i < syms.length; i++) {
      const d = objectGetOwnPropertyDescriptor(real, syms[i]!);
      if (d) objectDefineProperty(forged, syms[i]!, d);
    }
    return !probeSentinelBrand(forged) && probeSentinelBrand(real);
  } catch {
    return false;
  }
})();

function hasAbortSignalBrand(input: unknown): boolean {
  if (!nativeSignalAny) return true;
  if (sentinelBrandCheckSupported) return probeSentinelBrand(input);
  try {
    nativeSignalAny(makeSingleSignalIterable(input));
    return true;
  } catch {
    return false;
  }
}

function isHex32(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 32) return false;
  for (let i = 0; i < 32; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

function isValidAbortSignal(input: unknown): input is AbortSignal {
  if (typeof input !== 'object' || input === null) return false;
  if (!nativeSignalPrototype || !nativeEventTargetPrototype || !abortSignalAbortedGet) return false;
  try {
    if (nativeIsProxy) {
      let cur: object | null = input;
      let hops = 0;
      while (cur !== null) {
        if (hops++ > 8 || nativeIsProxy(cur)) return false;
        cur = objectGetPrototypeOf(cur);
      }
    } else if (!hasAbortSignalBrand(input)) {
      // In browser/WebIDL environments without util.types.isProxy, run the native WebIDL brand check
      // BEFORE any prototype/symbol inspection so Proxy(AbortSignal) triggers zero traps.
      return false;
    }
    if (objectGetPrototypeOf(input) !== nativeSignalPrototype) return false;
    if (objectGetPrototypeOf(nativeSignalPrototype) !== nativeEventTargetPrototype) return false;
    if (objectGetPrototypeOf(nativeEventTargetPrototype) !== objectPrototype) return false;
    // Reject any own property shadowing AbortSignal's state accessors ('aborted' / 'reason') so
    // tampered signals fail closed across all runtimes and Node <= 24.15 AbortSignal.any never
    // invokes an attacker's own getter. (Own addEventListener/removeEventListener properties are
    // already bypassed because we invoke captured EventTarget.prototype methods directly.)
    if (objectGetOwnPropertyDescriptor(input, 'aborted') !== undefined) return false;
    if (objectGetOwnPropertyDescriptor(input, 'reason') !== undefined) return false;
    // Reject tampered own internal symbols (accessor replacements or shadowed prototype hook symbols).
    const ownSymbols = objectGetOwnPropertySymbols(input);
    for (let i = 0; i < ownSymbols.length; i++) {
      const sym = ownSymbols[i]!;
      if (reflectApply(setHas, PROTOTYPE_HOOK_SYMBOLS, [sym])) return false;
      const d = objectGetOwnPropertyDescriptor(input, sym);
      if (!d || !objectHasOwn(d, 'value')) return false;
    }
    // On Node (where nativeIsProxy ran first), enforce internal WebIDL brand check AFTER own-name and
    // own-symbol sanitization so forged Object.create(AbortSignal.prototype) with copied own symbols is rejected.
    if (nativeIsProxy && !hasAbortSignalBrand(input)) return false;
    const aborted = reflectApply(abortSignalAbortedGet, input, []);
    return typeof aborted === 'boolean';
  } catch {
    return false;
  }
}

function signalAborted(sig: AbortSignal): boolean {
  if (!abortSignalAbortedGet) return true;
  return reflectApply(abortSignalAbortedGet, sig, []) === true;
}

function signalOf(controller: AbortController): AbortSignal {
  if (!abortControllerSignalGet) throw RUNTIME_FAULT;
  return reflectApply(abortControllerSignalGet, controller, []) as AbortSignal;
}

function abortController(controller: AbortController): void {
  if (!abortControllerAbort) return;
  try { reflectApply(abortControllerAbort, controller, []); } catch { /* Already aborted. */ }
}

const runtime: ReadRetryRuntime = {
  now: () => {
    if (!nativePerformance || !nativePerformanceNow) throw RUNTIME_FAULT;
    return reflectApply(nativePerformanceNow, nativePerformance, []) as number;
  },
  random: () => {
    const buf = new NativeUint32Array(1);
    try {
      const nativeCrypto = nativeGlobal.crypto;
      const fill = nativeCrypto.getRandomValues;
      if (typeof fill !== 'function') throw RUNTIME_FAULT;
      const out = reflectApply(fill, nativeCrypto, [buf]);
      if (out !== buf) throw RUNTIME_FAULT;
      const backing = reflectApply(typedArrayBufferGet, buf, []) as ArrayBuffer;
      if ((arrayBufferDetachedGet && reflectApply(arrayBufferDetachedGet, backing, []) === true) || reflectApply(typedArrayByteLengthGet, buf, []) !== 4) {
        throw RUNTIME_FAULT;
      }
      const view = new NativeDataView(backing, 0, 4);
      return (reflectApply(dataViewGetUint32, view, [0, true]) as number) / 0x1_0000_0000;
    } finally {
      try { reflectApply(typedArrayFill, buf, [0]); } catch { /* Best-effort wipe. */ }
    }
  },
  schedule(callback, delayMs) {
    if (!nativeSetTimeout || !nativeClearTimeout) throw RUNTIME_FAULT;
    const timer = reflectApply(nativeSetTimeout, nativeGlobal, [callback, delayMs]) as ReturnType<typeof setTimeout>;
    return () => { reflectApply(nativeClearTimeout, nativeGlobal, [timer]); };
  },
};

/** Clock/random scheduling injection preserves the fixed policy limits; it is used by deterministic tests. */
export function createReadRetrier(time: ReadRetryRuntime): Retrier {
  return async function retry<T>(operation: ReadOperation<T>, options: ReadRetryOptions): Promise<CoreResult<T>> {
    const invalidError = (opId = ''): CoreResult<never> =>
      objectFreeze({ ok: false as const, error: createCoreError('INVALID_INPUT', { operationId: opId, readOnly: true }) });

    if (typeof options !== 'object' || options === null) return invalidError();
    let rawSignal: unknown;
    let rawOperationId: unknown;
    let rawIsCurrent: unknown;
    try {
      const proto = objectGetPrototypeOf(options);
      if (proto !== objectPrototype && proto !== null) return invalidError();
      const sigDesc = objectGetOwnPropertyDescriptor(options, 'signal');
      if (!sigDesc || !objectHasOwn(sigDesc, 'enumerable') || sigDesc.enumerable !== true || !objectHasOwn(sigDesc, 'value')) return invalidError();
      rawSignal = sigDesc.value;
      const idDesc = objectGetOwnPropertyDescriptor(options, 'operationId');
      if (!idDesc || !objectHasOwn(idDesc, 'enumerable') || idDesc.enumerable !== true || !objectHasOwn(idDesc, 'value')) return invalidError();
      rawOperationId = idDesc.value;
      const curDesc = objectGetOwnPropertyDescriptor(options, 'isCurrent');
      if (curDesc !== undefined) {
        if (!objectHasOwn(curDesc, 'enumerable') || curDesc.enumerable !== true || !objectHasOwn(curDesc, 'value')) return invalidError();
        rawIsCurrent = curDesc.value;
      }
    } catch {
      return invalidError();
    }

    if (!isHex32(rawOperationId)) return invalidError();
    const operationId = rawOperationId;
    const error = (code: Parameters<typeof createCoreError>[0]): CoreResult<never> =>
      objectFreeze({ ok: false as const, error: createCoreError(code, { operationId, readOnly: true }) });

    if (typeof operation !== 'function' || !isValidAbortSignal(rawSignal)) return error('INVALID_INPUT');
    if (rawIsCurrent !== undefined && typeof rawIsCurrent !== 'function') return error('INVALID_INPUT');
    if (!NativeAbortController || !nativeAddListener || !nativeRemoveListener || !nativeQueueMicrotask) return error('UNAVAILABLE');
    const AbortCtl = NativeAbortController;
    const addListener = nativeAddListener;
    const removeListener = nativeRemoveListener;
    const queueMicro = nativeQueueMicrotask;
    const externalSignal = rawSignal;
    const isCurrentFn = rawIsCurrent as (() => boolean) | undefined;

    const current = (): boolean => {
      try {
        return !signalAborted(externalSignal) && (isCurrentFn === undefined || reflectApply(isCurrentFn, undefined, []) === true);
      } catch { return false; }
    };
    if (!current()) return error('CANCELLED');
    let runtimeFailed = false, clockFault = false, previousTime = -Infinity;
    const now = (): number => {
      try {
        const value = time.now();
        if (typeof value !== 'number') { clockFault = true; return NaN; }
        if (!numberIsFinite(value)) return value;
        if (objectIs(value, -0) || value < 0 || value < previousTime) { clockFault = true; return NaN; }
        previousTime = value; return value;
      } catch { clockFault = true; return NaN; }
    };
    const started = now();
    if (!current()) return error('CANCELLED');
    if (!numberIsFinite(started) || clockFault) return error('UNAVAILABLE');
    const cancelTimer = (cancel: () => void): void => { try { cancel(); } catch { runtimeFailed = true; } };
    let elapsed = 0;
    const remaining = (): number => {
      const value = now();
      if (!current()) return -1;
      if (!numberIsFinite(value)) return 0;
      elapsed = mathMax(elapsed, value - started);
      return mathMax(0, READ_OPERATION_BUDGET_MS - elapsed);
    };
    const attempt = (budget: number): Promise<{ readonly result: CoreResult<T>; readonly operationSettled: boolean }> =>
      new NativePromise(resolve => {
        const controller = new AbortCtl();
        const attemptSignal = signalOf(controller);
        let finished = false, settled = false, timedOut = false;
        let clearTimer: () => void = () => undefined;
        const finish = (result: CoreResult<T>): void => {
          if (finished) return;
          finished = true;
          cancelTimer(clearTimer);
          try { reflectApply(removeListener, externalSignal, ['abort', onAbort]); } catch { /* Cleanup cannot throw. */ }
          // Use a null-prototype box so Promise resolution never consults Object.prototype.then.
          const outcome = objectCreate(null) as { result: CoreResult<T>; operationSettled: boolean };
          outcome.result = runtimeFailed ? error('UNAVAILABLE') : result;
          outcome.operationSettled = settled;
          resolve(outcome);
        };
        const onAbort = (): void => { abortController(controller); finish(error('CANCELLED')); };
        try {
          reflectApply(addListener, externalSignal, ['abort', onAbort, ONCE_LISTENER_OPTIONS]);
        } catch {
          runtimeFailed = true; abortController(controller); finish(error('UNAVAILABLE')); return;
        }
        try {
          const cancel = time.schedule(() => {
            timedOut = true;
            abortController(controller);
            // Retry only after an abort-aware adapter's actual promise has settled.
            reflectApply(queueMicro, nativeGlobal, [() => finish(current() ? error('TIMEOUT') : error('CANCELLED'))]);
          }, mathMin(READ_ATTEMPT_TIMEOUT_MS, budget));
          if (typeof cancel !== 'function') throw RUNTIME_FAULT;
          clearTimer = cancel;
          if (finished) { cancelTimer(clearTimer); return; }
        } catch { runtimeFailed = true; abortController(controller); finish(error('UNAVAILABLE')); return; }
        if (!current()) { onAbort(); return; }
        if (timedOut) return;
        void (async () => {
          let raw: unknown;
          try {
            raw = await reflectApply(operation, undefined, [attemptSignal]);
          } catch (input) {
            settled = true;
            if (!finished) {
              finish(!current() ? error('CANCELLED') : timedOut ? error('TIMEOUT') : objectFreeze({ ok: false as const, error: normalizeError(input, { operationId, phase: 'read' }) }));
            }
            return;
          }
          settled = true;
          if (finished) return;
          if (!current()) { finish(error('CANCELLED')); return; }
          if (timedOut) { finish(error('TIMEOUT')); return; }
          try {
            if (typeof raw !== 'object' || raw === null) { finish(error('INTEGRITY_FAILURE')); return; }
            const rawProto = objectGetPrototypeOf(raw);
            if (rawProto !== objectPrototype && rawProto !== null) { finish(error('INTEGRITY_FAILURE')); return; }
            const ok = objectGetOwnPropertyDescriptor(raw, 'ok');
            if (!ok || !objectHasOwn(ok, 'enumerable') || ok.enumerable !== true || !objectHasOwn(ok, 'value') || typeof ok.value !== 'boolean') {
              finish(error('INTEGRITY_FAILURE')); return;
            }
            const payload = objectGetOwnPropertyDescriptor(raw, ok.value ? 'value' : 'error');
            if (!payload || !objectHasOwn(payload, 'enumerable') || payload.enumerable !== true || !objectHasOwn(payload, 'value')) {
              finish(error('INTEGRITY_FAILURE')); return;
            }
            finish(ok.value
              ? objectFreeze({ ok: true as const, value: payload.value as T })
              : objectFreeze({ ok: false as const, error: normalizeError(payload.value, { operationId, phase: 'read' }) }));
          } catch { finish(error('INTEGRITY_FAILURE')); }
        })();
      });
    const backoff = (delay: number): Promise<boolean> => new NativePromise(resolve => {
      let done = false;
      let clearTimer: () => void = () => undefined;
      const finish = (valid: boolean): void => {
        if (done) return; done = true; cancelTimer(clearTimer);
        try { reflectApply(removeListener, externalSignal, ['abort', onAbort]); } catch { /* Cleanup cannot throw. */ }
        resolve(valid && !runtimeFailed);
      };
      const onAbort = (): void => finish(false);
      try {
        reflectApply(addListener, externalSignal, ['abort', onAbort, ONCE_LISTENER_OPTIONS]);
      } catch {
        runtimeFailed = true; finish(false); return;
      }
      if (!current()) { finish(false); return; }
      try {
        const cancel = time.schedule(() => finish(current()), delay);
        if (typeof cancel !== 'function') throw RUNTIME_FAULT;
        clearTimer = cancel;
        if (done) cancelTimer(clearTimer);
      } catch { runtimeFailed = true; finish(false); }
    });
    let last: CoreResult<T> = error('UNAVAILABLE');
    for (let index = 0; index < READ_MAX_ATTEMPTS; index++) {
      if (!current()) return error('CANCELLED');
      const budget = remaining();
      if (budget < 0) return error('CANCELLED');
      if (runtimeFailed || clockFault) return error('UNAVAILABLE');
      if (budget === 0) return error('TIMEOUT');
      const { result, operationSettled } = await attempt(budget);
      last = result;
      if (!current()) return error('CANCELLED');
      const left = remaining();
      if (left < 0) return error('CANCELLED');
      if (runtimeFailed || clockFault) return error('UNAVAILABLE');
      if (left === 0) return error('TIMEOUT');
      if (result.ok || !result.error.retryable || !operationSettled || index === READ_MAX_ATTEMPTS - 1) return result;
      let sample: number;
      try { sample = time.random(); } catch { return error(!current() ? 'CANCELLED' : 'UNAVAILABLE'); }
      if (!current()) return error('CANCELLED');
      if (typeof sample !== 'number' || !numberIsFinite(sample) || objectIs(sample, -0) || sample < 0 || sample >= 1) return error('UNAVAILABLE');
      const ceiling = index === 0 ? 500 : 1000;
      const delay = mathFloor(sample * (ceiling + 1));
      const backoffBudget = remaining();
      if (backoffBudget < 0) return error('CANCELLED');
      if (runtimeFailed || clockFault) return error('UNAVAILABLE');
      if (delay >= backoffBudget) return error('TIMEOUT');
      if (!await backoff(delay)) return error(runtimeFailed ? 'UNAVAILABLE' : 'CANCELLED');
      if (runtimeFailed) return error('UNAVAILABLE');
    }
    return last;
  };
}
export const retryRead: Retrier = createReadRetrier(runtime);
