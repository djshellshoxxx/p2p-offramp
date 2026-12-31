/** Local test harness only. Poll one submitted hash; never submit or retry a transaction. */
import { types as utilTypes } from 'node:util';

const ATTEMPTS = 40;
const BUDGET_MS = 5000;
const DELAY_MS = 50;
const MAX_PROTO_DEPTH = 32;

const NativeError = Error;
const NativePromise = Promise;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectIsExtensible = Object.isExtensible;
const reflectDeleteProperty = Reflect.deleteProperty;
const arrayIsArray = Array.isArray;
const numberIsFinite = Number.isFinite;
const stringCharCodeAt = String.prototype.charCodeAt;
const promiseThen = Promise.prototype.then;
const fnCall = Function.prototype.call.bind(Function.prototype.call);
const perfObj = globalThis.performance;
const perfNow = perfObj && typeof perfObj.now === 'function' ? perfObj.now : null;
const isProxy = utilTypes.isProxy;
const isNativePromise = utilTypes.isPromise;

const failure = () => new NativeError('Fixture receipt unavailable.');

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
    if (isProxy(proto)) throw failure();
    if (objectGetOwnPropertyDescriptor(proto, 'then') !== undefined) throw failure();
    proto = objectGetPrototypeOf(proto);
  }
  throw failure();
}

function isHex64Hash(value) {
  if (typeof value !== 'string' || value.length !== 66) return false;
  if (fnCall(stringCharCodeAt, value, 0) !== 48 || fnCall(stringCharCodeAt, value, 1) !== 120) return false;
  for (let i = 2; i < 66; i++) {
    const c = fnCall(stringCharCodeAt, value, i);
    const isDigit = c >= 48 && c <= 57;
    const isUpper = c >= 65 && c <= 70;
    const isLower = c >= 97 && c <= 102;
    if (!isDigit && !isUpper && !isLower) return false;
  }
  return true;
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
    safeErr(failure());
    return;
  }
  if (!objectIsExtensible(promise)) {
    safeErr(failure());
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
      safeInvoke(onErr, failure(), null);
      return;
    }
    observeNativePromise(value, onOk, onErr);
    return;
  }
  if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
    if (isProxy(value)) {
      safeInvoke(onErr, failure(), null);
      return;
    }
    const thenProp = ownData(value, 'then');
    if (thenProp === null || (thenProp.present && thenProp.value !== undefined)) {
      safeInvoke(onErr, failure(), null);
      return;
    }
  }
  safeInvoke(onOk, value, err => safeInvoke(onErr, err, null));
}

function defaultNow() {
  if (perfNow === null) throw failure();
  return fnCall(perfNow, perfObj);
}

function defaultWait(milliseconds) {
  return pinPromiseCtor(new NativePromise((resolve, reject) => {
    try {
      const setTimer = globalThis.setTimeout;
      if (typeof setTimer !== 'function' || isProxy(setTimer)) {
        reject(failure());
        return;
      }
      setTimer(() => resolve(undefined), milliseconds);
    } catch {
      reject(failure());
    }
  }));
}

function validateAndShieldReceipt(receipt, hash) {
  if (receipt === null || typeof receipt !== 'object' || isProxy(receipt) || arrayIsArray(receipt)) {
    throw failure();
  }
  const txHash = ownData(receipt, 'transactionHash');
  const status = ownData(receipt, 'status');
  if (txHash === null || !txHash.present || txHash.value !== hash || status === null || !status.present || status.value !== '0x1') {
    throw failure();
  }
  const ownThen = ownData(receipt, 'then');
  if (ownThen === null || (ownThen.present && ownThen.value !== undefined)) throw failure();
  if (!ownThen.present) {
    if (objectIsExtensible(receipt)) {
      objectDefineProperty(receipt, 'then', {
        __proto__: null,
        value: undefined,
        writable: false,
        enumerable: false,
        configurable: false,
      });
    } else {
      assertNoInheritedThen(receipt);
    }
  }
  return receipt;
}

export function waitForFixtureReceipt(rpc, hash, options = undefined) {
  return pinPromiseCtor(new NativePromise((resolve, reject) => {
    let settled = false;
    const fail = () => {
      if (settled) return;
      settled = true;
      reject(failure());
    };
    const succeed = value => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    try {
      if (typeof rpc !== 'function' || isProxy(rpc) || !isHex64Hash(hash)) {
        fail();
        return;
      }

      let nowFn = defaultNow;
      let waitFn = defaultWait;
      if (options !== undefined) {
        if (options === null || typeof options !== 'object' || isProxy(options) || arrayIsArray(options)) {
          fail();
          return;
        }
        const nowProp = ownData(options, 'now');
        if (nowProp === null) {
          fail();
          return;
        }
        if (nowProp.present && nowProp.value !== undefined) {
          if (typeof nowProp.value !== 'function' || isProxy(nowProp.value)) {
            fail();
            return;
          }
          nowFn = nowProp.value;
        }
        const waitProp = ownData(options, 'wait');
        if (waitProp === null) {
          fail();
          return;
        }
        if (waitProp.present && waitProp.value !== undefined) {
          if (typeof waitProp.value !== 'function' || isProxy(waitProp.value)) {
            fail();
            return;
          }
          waitFn = waitProp.value;
        }
      }

      const start = nowFn();
      let previous = start;
      if (typeof start !== 'number' || !numberIsFinite(start) || start < 0) {
        fail();
        return;
      }

      const remaining = () => {
        const time = nowFn();
        if (typeof time !== 'number' || !numberIsFinite(time) || time < previous || time - start >= BUDGET_MS) {
          throw failure();
        }
        previous = time;
        return BUDGET_MS - (time - start);
      };

      const runAttempt = attempt => {
        if (settled) return;
        let attemptDone = false;
        let timer;
        let clearTimer = null;
        const clear = () => {
          if (timer !== undefined) {
            const t = timer;
            timer = undefined;
            if (typeof clearTimer === 'function') {
              try { clearTimer(t); } catch { /* ignore cleanup error */ }
            }
          }
        };

        try {
          const budget = remaining();
          const setTimer = globalThis.setTimeout;
          clearTimer = globalThis.clearTimeout;
          if (typeof setTimer !== 'function' || isProxy(setTimer) || typeof clearTimer !== 'function' || isProxy(clearTimer)) {
            fail();
            return;
          }

          timer = setTimer(() => {
            if (attemptDone) return;
            attemptDone = true;
            timer = undefined;
            fail();
          }, budget);

          if (settled || attemptDone) {
            clear();
            return;
          }

          const rpcOut = rpc('eth_getTransactionReceipt', [hash]);

          observeOutcome(
            rpcOut,
            receipt => {
              if (attemptDone || settled) return;
              attemptDone = true;
              clear();
              try {
                remaining();
                if (receipt !== null) {
                  succeed(validateAndShieldReceipt(receipt, hash));
                  return;
                }
                if (attempt + 1 === ATTEMPTS) {
                  fail();
                  return;
                }
                const rem = remaining();
                const delay = DELAY_MS < rem ? DELAY_MS : rem;
                const waitOut = waitFn(delay);
                observeOutcome(waitOut, () => runAttempt(attempt + 1), fail);
              } catch {
                fail();
              }
            },
            () => {
              if (attemptDone || settled) return;
              attemptDone = true;
              clear();
              fail();
            },
          );
        } catch {
          attemptDone = true;
          clear();
          fail();
        }
      };

      runAttempt(0);
    } catch {
      fail();
    }
  }));
}
