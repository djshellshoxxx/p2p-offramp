/**
 * Dev-only adapter: exposes a viem client as the read-only EvmReadRpc that packages/chain-evm/src/reader.ts expects.
 * Test oracle plumbing only; never imported by app code. Only an explicit read allowlist is forwarded and nothing here
 * signs, sends or retries. Build the client with retries disabled (http(url, { retryCount: 0, batch: false })) so the
 * reader's own bounded-read/timeout semantics are unchanged.
 */
import { types as utilTypes } from 'node:util';

const MAX_PROTO_DEPTH = 32;

const NativeError = Error;
const NativePromise = Promise;
const NativeWeakSet = WeakSet;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectIsExtensible = Object.isExtensible;
const objectPrototype = Object.prototype;
const reflectDeleteProperty = Reflect.deleteProperty;
const arrayIsArray = Array.isArray;
const promiseThen = Promise.prototype.then;
const weakSetAdd = NativeWeakSet.prototype.add;
const weakSetHas = NativeWeakSet.prototype.has;
const fnCall = Function.prototype.call.bind(Function.prototype.call);
const isProxy = utilTypes.isProxy;
const isNativePromise = utilTypes.isPromise;

const abortSignalAbortedGet = objectGetOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')?.get;
const eventTargetAdd = EventTarget.prototype.addEventListener;
const eventTargetRemove = EventTarget.prototype.removeEventListener;

const viemErrorBrand = new NativeWeakSet();

export const READ_METHOD_ALLOWLIST = objectFreeze([
  'eth_chainId',
  'eth_getBlockByNumber',
  'eth_getCode',
  'eth_call',
  'eth_getTransactionReceipt',
  'eth_getTransactionByHash',
  'eth_blockNumber',
]);

const ALLOWED = objectCreate(null);
ALLOWED.eth_chainId = true;
ALLOWED.eth_getBlockByNumber = true;
ALLOWED.eth_getCode = true;
ALLOWED.eth_call = true;
ALLOWED.eth_getTransactionReceipt = true;
ALLOWED.eth_getTransactionByHash = true;
ALLOWED.eth_blockNumber = true;

function defData(target, key, value) {
  objectDefineProperty(target, key, {
    __proto__: null,
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  return target;
}

function pinPromiseCtor(promise) {
  objectDefineProperty(promise, 'constructor', {
    __proto__: null,
    value: NativePromise,
    writable: false,
    enumerable: false,
    configurable: false,
  });
  return promise;
}

function isViemReadRpcError(err) {
  return err !== null && typeof err === 'object' && !isProxy(err) && fnCall(weakSetHas, viemErrorBrand, err);
}

function ownData(obj, key) {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function') || isProxy(obj)) {
    return null;
  }
  const desc = objectGetOwnPropertyDescriptor(obj, key);
  if (desc === undefined) return { __proto__: null, present: false, value: undefined };
  if (objectGetOwnPropertyDescriptor(desc, 'value') === undefined) return null;
  return { __proto__: null, present: true, value: desc.value };
}

function assertNoInheritedThen(obj) {
  let proto = objectGetPrototypeOf(obj);
  for (let depth = 0; depth < MAX_PROTO_DEPTH; depth++) {
    if (proto === null) return;
    if (isProxy(proto)) throw new ViemReadRpcError('provider error');
    if (objectGetOwnPropertyDescriptor(proto, 'then') !== undefined) {
      throw new ViemReadRpcError('provider error');
    }
    proto = objectGetPrototypeOf(proto);
  }
  throw new ViemReadRpcError('provider error');
}

function getTrustedMethod(target, key) {
  if (target === null || typeof target !== 'object' || isProxy(target)) {
    throw new NativeError('viem read rpc: invalid publicClient');
  }
  let cur = target;
  for (let depth = 0; depth < 8 && cur !== null && cur !== objectPrototype; depth++) {
    if (isProxy(cur)) throw new NativeError('viem read rpc: invalid publicClient');
    const desc = objectGetOwnPropertyDescriptor(cur, key);
    if (desc !== undefined) {
      if (objectGetOwnPropertyDescriptor(desc, 'value') === undefined) {
        throw new NativeError('viem read rpc: invalid publicClient');
      }
      if (typeof desc.value !== 'function' || isProxy(desc.value)) {
        throw new NativeError('viem read rpc: invalid publicClient');
      }
      return desc.value;
    }
    cur = objectGetPrototypeOf(cur);
  }
  throw new NativeError('viem read rpc: invalid publicClient');
}

function readAbortState(signal) {
  if (signal === null || typeof signal !== 'object' || isProxy(signal) || typeof abortSignalAbortedGet !== 'function') {
    throw new ViemReadRpcError('invalid signal');
  }
  try {
    return fnCall(abortSignalAbortedGet, signal) === true;
  } catch {
    throw new ViemReadRpcError('invalid signal');
  }
}

function safeInvoke(fn, arg, fallbackErr) {
  try {
    fn(arg);
  } catch (err) {
    if (fallbackErr !== null) {
      try { fallbackErr(err); } catch { /* swallow secondary handler error */ }
    }
  }
}

async function awaitPinnedPromise(promise, safeOk, safeErr) {
  let value;
  try {
    value = await promise;
  } catch (err) {
    safeErr(err);
    return;
  }
  safeOk(value);
}

function observeNativePromise(promise, onOk, onErr) {
  const safeErr = err => safeInvoke(onErr, err, null);
  const safeOk = val => safeInvoke(onOk, val, safeErr);

  const ownCtor = objectGetOwnPropertyDescriptor(promise, 'constructor');
  if (ownCtor !== undefined) {
    if (objectGetOwnPropertyDescriptor(ownCtor, 'value') !== undefined && ownCtor.value === NativePromise) {
      awaitPinnedPromise(promise, safeOk, safeErr);
      return;
    }
    safeErr(new ViemReadRpcError('provider error'));
    return;
  }
  if (!objectIsExtensible(promise)) {
    safeErr(new ViemReadRpcError('provider error'));
    return;
  }
  objectDefineProperty(promise, 'constructor', {
    __proto__: null,
    value: undefined,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  try {
    fnCall(promiseThen, promise, safeOk, safeErr);
  } finally {
    reflectDeleteProperty(promise, 'constructor');
  }
}

function observeOutcome(value, onOk, onErr) {
  if (isNativePromise(value)) {
    if (isProxy(value)) {
      safeInvoke(onErr, new ViemReadRpcError('provider error'), null);
      return;
    }
    observeNativePromise(value, onOk, onErr);
    return;
  }
  if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
    if (isProxy(value)) {
      safeInvoke(onErr, new ViemReadRpcError('provider error'), null);
      return;
    }
    const thenProp = ownData(value, 'then');
    if (thenProp === null || (thenProp.present && thenProp.value !== undefined)) {
      safeInvoke(onErr, new ViemReadRpcError('provider error'), null);
      return;
    }
  }
  safeInvoke(onOk, value, err => safeInvoke(onErr, err, null));
}

function shieldResult(result) {
  if (result === null || (typeof result !== 'object' && typeof result !== 'function')) return result;
  if (isProxy(result)) throw new ViemReadRpcError('provider error');
  const ownThen = ownData(result, 'then');
  if (ownThen === null || (ownThen.present && ownThen.value !== undefined)) {
    throw new ViemReadRpcError('provider error');
  }
  if (!ownThen.present) {
    if (objectIsExtensible(result)) {
      objectDefineProperty(result, 'then', {
        __proto__: null,
        value: undefined,
        writable: false,
        enumerable: false,
        configurable: false,
      });
    } else {
      assertNoInheritedThen(result);
    }
  }
  return result;
}

function normalizeProviderError(error) {
  if (isViemReadRpcError(error)) return error;
  const codeProp = ownData(error, 'code');
  const code = codeProp !== null && codeProp.present && typeof codeProp.value === 'number' ? codeProp.value : undefined;
  return new ViemReadRpcError('provider error', code);
}

/** Fixed-text error: never carries a URL, request body or provider message. */
export class ViemReadRpcError extends NativeError {
  constructor(kind, code) {
    const safeKind = typeof kind === 'string' ? kind : 'provider error';
    super(`viem read rpc: ${safeKind}`);
    fnCall(weakSetAdd, viemErrorBrand, this);
    defData(this, 'name', 'ViemReadRpcError');
    defData(this, 'kind', safeKind);
    defData(this, 'code', code);
  }
}

const abortError = () => new ViemReadRpcError('aborted');

export function createViemReadRpc(publicClient) {
  const clientRequest = getTrustedMethod(publicClient, 'request');

  const request = input => pinPromiseCtor(new NativePromise((resolve, reject) => {
    let settled = false;
    let attachedSignal = null;
    let onAbort = null;

    const cleanup = () => {
      if (attachedSignal !== null && onAbort !== null) {
        const sig = attachedSignal;
        const listener = onAbort;
        attachedSignal = null;
        onAbort = null;
        try { fnCall(eventTargetRemove, sig, 'abort', listener); } catch { /* ignore cleanup error */ }
      }
    };

    const fail = err => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = value => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    try {
      if (input === null || typeof input !== 'object' || isProxy(input) || arrayIsArray(input)) {
        fail(new ViemReadRpcError('method not allowed'));
        return;
      }

      const methodProp = ownData(input, 'method');
      if (methodProp === null || !methodProp.present || typeof methodProp.value !== 'string' || ALLOWED[methodProp.value] !== true) {
        fail(new ViemReadRpcError('method not allowed'));
        return;
      }
      const method = methodProp.value;

      const paramsProp = ownData(input, 'params');
      if (paramsProp === null) {
        fail(new ViemReadRpcError('invalid params'));
        return;
      }
      const copiedParams = [];
      if (paramsProp.present && paramsProp.value !== undefined) {
        const rawParams = paramsProp.value;
        if (!arrayIsArray(rawParams) || isProxy(rawParams)) {
          fail(new ViemReadRpcError('invalid params'));
          return;
        }
        const len = rawParams.length;
        for (let i = 0; i < len; i++) {
          const elemProp = ownData(rawParams, i);
          if (elemProp === null) {
            fail(new ViemReadRpcError('invalid params'));
            return;
          }
          defData(copiedParams, i, elemProp.value);
        }
      }

      const signalProp = ownData(input, 'signal');
      if (signalProp === null) {
        fail(new ViemReadRpcError('invalid signal'));
        return;
      }
      let signal = undefined;
      if (signalProp.present && signalProp.value !== undefined) {
        signal = signalProp.value;
        if (readAbortState(signal)) {
          fail(abortError());
          return;
        }
      }

      if (signal !== undefined) {
        onAbort = () => fail(abortError());
        const opts = objectCreate(null);
        opts.once = true;
        fnCall(eventTargetAdd, signal, 'abort', onAbort, opts);
        attachedSignal = signal;
      }

      // viem's request() takes no AbortSignal, so abort is honored by racing; the physical request is left to drain.
      const reqArg = {};
      defData(reqArg, 'method', method);
      defData(reqArg, 'params', copiedParams);

      let physicalOut;
      try {
        physicalOut = fnCall(clientRequest, publicClient, reqArg);
      } catch (error) {
        fail(normalizeProviderError(error));
        return;
      }

      observeOutcome(
        physicalOut,
        result => {
          if (settled) return;
          try {
            if (signal !== undefined && readAbortState(signal)) {
              fail(abortError());
              return;
            }
            succeed(shieldResult(result));
          } catch (err) {
            fail(isViemReadRpcError(err) ? err : new ViemReadRpcError('provider error'));
          }
        },
        error => {
          if (settled) return;
          try {
            fail(normalizeProviderError(error));
          } catch {
            fail(new ViemReadRpcError('provider error'));
          }
        },
      );
    } catch (error) {
      fail(isViemReadRpcError(error) ? error : new ViemReadRpcError('provider error'));
    }
  }));

  const rpc = {};
  defData(rpc, 'request', request);
  objectDefineProperty(rpc, 'then', {
    __proto__: null,
    value: undefined,
    writable: false,
    enumerable: false,
    configurable: false,
  });
  return objectFreeze(rpc);
}
