/** Local test harness only. Poll one submitted hash; never submit or retry a transaction. */
import { types as utilTypes } from 'node:util';

const ATTEMPTS = 40;
const BUDGET_MS = 5000;
const DELAY_MS = 50;

const NativeError = Error;
const NativePromise = Promise;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectIsExtensible = Object.isExtensible;
const objectPrototype = Object.prototype;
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

function hasObjectProtoThen() {
  return objectGetOwnPropertyDescriptor(objectPrototype, 'then') !== undefined;
}

function ownData(obj, key) {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function') || isProxy(obj)) {
    throw failure();
  }
  const desc = objectGetOwnPropertyDescriptor(obj, key);
  if (desc === undefined) return { __proto__: null, present: false, value: undefined };
  if (objectGetOwnPropertyDescriptor(desc, 'value') === undefined) throw failure();
  return { __proto__: null, present: true, value: desc.value };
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

async function awaitPinnedPromise(promise, onOk, onErr) {
  try {
    onOk(await promise);
  } catch (err) {
    onErr(err);
  }
}

function observeNativePromise(promise, onOk, onErr) {
  const ownCtor = objectGetOwnPropertyDescriptor(promise, 'constructor');
  if (ownCtor !== undefined) {
    if (objectGetOwnPropertyDescriptor(ownCtor, 'value') !== undefined && ownCtor.value === NativePromise) {
      awaitPinnedPromise(promise, onOk, onErr);
      return;
    }
    onErr(failure());
    return;
  }
  if (!objectIsExtensible(promise)) {
    onErr(failure());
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
    fnCall(promiseThen, promise, onOk, onErr);
  } finally {
    reflectDeleteProperty(promise, 'constructor');
  }
}

function observeOutcome(value, onOk, onErr) {
  if (isNativePromise(value)) {
    if (isProxy(value)) {
      onErr(failure());
      return;
    }
    observeNativePromise(value, onOk, onErr);
    return;
  }
  if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
    if (isProxy(value)) {
      onErr(failure());
      return;
    }
    const thenProp = ownData(value, 'then');
    if (thenProp.present && thenProp.value !== undefined) {
      onErr(failure());
      return;
    }
  }
  onOk(value);
}

function defaultNow() {
  if (perfNow === null) throw failure();
  return fnCall(perfNow, perfObj);
}

function defaultWait(milliseconds) {
  return pinPromiseCtor(new NativePromise((resolve, reject) => {
    const setTimer = globalThis.setTimeout;
    if (typeof setTimer !== 'function' || isProxy(setTimer)) {
      reject(failure());
      return;
    }
    try {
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
  if (!txHash.present || txHash.value !== hash || !status.present || status.value !== '0x1') {
    throw failure();
  }
  const ownThen = ownData(receipt, 'then');
  if (ownThen.present && ownThen.value !== undefined) throw failure();
  if (!ownThen.present) {
    if (objectIsExtensible(receipt)) {
      objectDefineProperty(receipt, 'then', {
        __proto__: null,
        value: undefined,
        writable: false,
        enumerable: false,
        configurable: false,
      });
    } else if (hasObjectProtoThen()) {
      throw failure();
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
        if (nowProp.present && nowProp.value !== undefined) {
          if (typeof nowProp.value !== 'function' || isProxy(nowProp.value)) {
            fail();
            return;
          }
          nowFn = nowProp.value;
        }
        const waitProp = ownData(options, 'wait');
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
        let budget;
        try {
          budget = remaining();
        } catch {
          fail();
          return;
        }

        const setTimer = globalThis.setTimeout;
        const clearTimer = globalThis.clearTimeout;
        if (typeof setTimer !== 'function' || isProxy(setTimer) || typeof clearTimer !== 'function' || isProxy(clearTimer)) {
          fail();
          return;
        }

        let attemptDone = false;
        let timer;
        const clear = () => {
          if (timer !== undefined) {
            const t = timer;
            timer = undefined;
            try { clearTimer(t); } catch { /* ignore cleanup error */ }
          }
        };

        try {
          timer = setTimer(() => {
            if (attemptDone) return;
            attemptDone = true;
            timer = undefined;
            fail();
          }, budget);
        } catch {
          fail();
          return;
        }

        let rpcOut;
        try {
          rpcOut = rpc('eth_getTransactionReceipt', [hash]);
        } catch {
          attemptDone = true;
          clear();
          fail();
          return;
        }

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
      };

      runAttempt(0);
    } catch {
      fail();
    }
  }));
}
