import assert from 'node:assert/strict';
import { types } from 'node:util';

const NativeAssertionError = assert.AssertionError;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectIsExtensible = Object.isExtensible;
const objectPrototype = Object.prototype;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const arrayPrototype = Array.prototype;
const numberIsSafeInteger = Number.isSafeInteger;
const NativeError = Error;
const NativePromise = Promise;
const promiseProto = Promise.prototype;
const isProxy = types.isProxy;
const isPromise = types.isPromise;

export const WARM_READS = 8;
export const MAX_TRANSPORT_TRIALS = 8;

function assertOk(cond, message) {
  if (!cond) {
    const opts = objectCreate(null);
    opts.message = message ?? 'assertion failed';
    opts.actual = false;
    opts.expected = true;
    opts.operator = '==';
    throw new NativeAssertionError(opts);
  }
}

function assertEqual(actual, expected, message) {
  if (!objectIs(actual, expected)) {
    const opts = objectCreate(null);
    opts.message = message ?? 'assertion failed';
    opts.actual = actual;
    opts.expected = expected;
    opts.operator = 'strictEqual';
    throw new NativeAssertionError(opts);
  }
}

function def(target, key, value) {
  const desc = objectCreate(null);
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

function shieldNonThenable(obj) {
  const desc = objectCreate(null);
  desc.value = undefined;
  desc.writable = true;
  desc.enumerable = false;
  desc.configurable = true;
  objectDefineProperty(obj, 'then', desc);
  return obj;
}

function isDataDesc(desc) {
  return !!(desc && objectHasOwn(desc, 'value') && !objectHasOwn(desc, 'get') && !objectHasOwn(desc, 'set'));
}

function isPlainNonProxy(value) {
  if (typeof value !== 'object' || value === null || isProxy(value)) return false;
  const proto = objectGetPrototypeOf(value);
  return proto === objectPrototype || proto === null;
}

function isDenseNonProxyArray(value, expectedLength) {
  if (!arrayIsArray(value) || isProxy(value) || objectGetPrototypeOf(value) !== arrayPrototype) return false;
  if (value.length !== expectedLength) return false;
  for (let i = 0; i < expectedLength; i++) {
    if (!isDataDesc(objectGetOwnPropertyDescriptor(value, i))) return false;
  }
  return true;
}

function ownData(obj, key) {
  const desc = objectGetOwnPropertyDescriptor(obj, key);
  return isDataDesc(desc) ? desc.value : undefined;
}

function assertExactOwnKeys(obj, expectedKeys) {
  assertOk(isPlainNonProxy(obj), 'expected a non-Proxy plain object');
  const keys = reflectOwnKeys(obj);
  assertEqual(keys.length, expectedKeys.length, 'unexpected object key count');
  const allowed = objectCreate(null);
  for (let i = 0; i < expectedKeys.length; i++) allowed[expectedKeys[i]] = true;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    assertOk(typeof k === 'string' && allowed[k] === true, 'unexpected object key');
    const desc = objectGetOwnPropertyDescriptor(obj, k);
    assertOk(isDataDesc(desc) && desc.enumerable, 'object key must be own enumerable data');
  }
}

function pinPromiseCtor(p) {
  if (isPromise(p) && !isProxy(p) && objectGetPrototypeOf(p) === promiseProto && !objectGetOwnPropertyDescriptor(p, 'then')) {
    const ownCtor = objectGetOwnPropertyDescriptor(p, 'constructor');
    if (!ownCtor && objectIsExtensible(p)) {
      const desc = objectCreate(null);
      desc.value = NativePromise;
      desc.writable = false;
      desc.enumerable = false;
      desc.configurable = true;
      objectDefineProperty(p, 'constructor', desc);
    }
  }
  return p;
}

function isSafeNativePromise(value) {
  if (!isPromise(value) || isProxy(value) || objectGetPrototypeOf(value) !== promiseProto) return false;
  if (objectGetOwnPropertyDescriptor(value, 'then')) return false;
  pinPromiseCtor(value);
  const ownCtor = objectGetOwnPropertyDescriptor(value, 'constructor');
  if (ownCtor) return isDataDesc(ownCtor) && ownCtor.value === NativePromise;
  const protoCtor = objectGetOwnPropertyDescriptor(promiseProto, 'constructor');
  return isDataDesc(protoCtor) && protoCtor.value === NativePromise;
}

function hasThenableProperty(value) {
  let cur = value;
  while (cur !== null) {
    if (isProxy(cur)) return true;
    const desc = objectGetOwnPropertyDescriptor(cur, 'then');
    if (desc) {
      if (objectHasOwn(desc, 'get') || objectHasOwn(desc, 'set')) return true;
      return typeof desc.value === 'function';
    }
    cur = objectGetPrototypeOf(cur);
  }
  return false;
}

function readSocket(record) {
  assertOk(isPlainNonProxy(record), 'socket record must be a non-Proxy plain object');
  const socket = ownData(record, 'socket');
  assertOk(numberIsSafeInteger(socket) && socket > 0, 'socket identifier must be a positive safe integer');
  return socket;
}

/** Only an invariant-clean cold connection permits another independent public-string trial. */
export function qualifyWarmedSolanaTransport(runTrial) {
  return pinPromiseCtor((async () => {
    assertOk(typeof runTrial === 'function', 'runTrial must be a function');
    const trials = [];
    let totalAppCalls = 0;
    let totalFetchCalls = 0;
    let totalFetchFailures = 0;
    let totalPhysicalSendPosts = 0;
    let totalUnexpectedRequests = 0;
    let totalFixtureErrors = 0;
    const totalStatuses = [];
    let totalStatusesIdx = 0;

    for (let number = 1; number <= MAX_TRANSPORT_TRIALS; number++) {
      // Execution, assertions and teardown errors propagate immediately; they are never retried.
      const rawTrial = runTrial(number);
      let trialResult;
      if (isPromise(rawTrial)) {
        if (!isSafeNativePromise(rawTrial)) throw new NativeError('runTrial returned unsafe promise');
        trialResult = await rawTrial;
      } else {
        if ((typeof rawTrial === 'object' && rawTrial !== null) || typeof rawTrial === 'function') {
          if (isProxy(rawTrial) || hasThenableProperty(rawTrial)) throw new NativeError('runTrial returned unsafe thenable');
        }
        trialResult = rawTrial;
      }
      assertExactOwnKeys(trialResult, ['observed', 'warm', 'sends', 'completed', 'errors', 'pageErrors', 'unexpected']);

      const observed = ownData(trialResult, 'observed');
      const warm = ownData(trialResult, 'warm');
      const sends = ownData(trialResult, 'sends');
      const completed = ownData(trialResult, 'completed');
      const errors = ownData(trialResult, 'errors');
      const pageErrors = ownData(trialResult, 'pageErrors');
      const unexpected = ownData(trialResult, 'unexpected');

      assertExactOwnKeys(observed, ['applicationCalls', 'fetchCalls', 'fetchFailures', 'statuses', 'refusal']);
      assertEqual(ownData(observed, 'applicationCalls'), 1);
      assertEqual(ownData(observed, 'fetchCalls'), 1);
      assertEqual(ownData(observed, 'fetchFailures'), 0);
      assertEqual(ownData(observed, 'refusal'), 'RPC_UNAVAILABLE');
      const obsStatuses = ownData(observed, 'statuses');
      assertOk(isDenseNonProxyArray(obsStatuses, 1) && ownData(obsStatuses, 0) === 503, 'observed.statuses must be [503]');

      assertOk(isDenseNonProxyArray(warm, WARM_READS + 1), 'warm reads array length mismatch');
      assertOk(isDenseNonProxyArray(sends, 1), 'one physical POST for the one application send call in each trial');
      assertOk(isDenseNonProxyArray(completed, 1) && ownData(completed, 0) === 503, 'completed statuses must be [503]');
      assertOk(isDenseNonProxyArray(errors, 0), 'trial fixture errors must be empty');
      assertOk(isDenseNonProxyArray(pageErrors, 0), 'trial pageErrors must be empty');
      assertOk(isDenseNonProxyArray(unexpected, 0), 'trial unexpected requests must be empty');

      const warmSockets = [];
      let warmedConnection = false;
      const sendSocket = readSocket(ownData(sends, 0));
      for (let i = 0; i < WARM_READS + 1; i++) {
        const sock = readSocket(ownData(warm, i));
        if (i < WARM_READS) {
          def(warmSockets, i, sock);
          if (sock === sendSocket) warmedConnection = true;
        }
      }

      const statusesCopy = [];
      def(statusesCopy, 0, 503);
      const completedCopy = [];
      def(completedCopy, 0, 503);
      const entry = {};
      def(entry, 'number', number);
      def(entry, 'applicationCalls', 1);
      def(entry, 'fetchCalls', 1);
      def(entry, 'fetchFailures', 0);
      def(entry, 'statuses', statusesCopy);
      def(entry, 'refusal', 'RPC_UNAVAILABLE');
      def(entry, 'warmedConnection', warmedConnection);
      def(entry, 'warmSockets', warmSockets);
      def(entry, 'sendSocket', sendSocket);
      def(entry, 'physicalSendPosts', 1);
      def(entry, 'completedStatuses', completedCopy);
      def(entry, 'unexpectedRequests', 0);
      def(entry, 'fixtureErrors', 0);
      def(trials, number - 1, entry);

      totalAppCalls += 1;
      totalFetchCalls += 1;
      totalFetchFailures += 0;
      totalPhysicalSendPosts += 1;
      totalUnexpectedRequests += 0;
      totalFixtureErrors += 0;
      def(totalStatuses, totalStatusesIdx++, 503);

      if (warmedConnection) {
        const totals = {};
        def(totals, 'applicationCalls', totalAppCalls);
        def(totals, 'fetchCalls', totalFetchCalls);
        def(totals, 'fetchFailures', totalFetchFailures);
        def(totals, 'statuses', totalStatuses);
        def(totals, 'physicalSendPosts', totalPhysicalSendPosts);
        def(totals, 'unexpectedRequests', totalUnexpectedRequests);
        def(totals, 'fixtureErrors', totalFixtureErrors);
        const out = {};
        def(out, 'trials', trials);
        def(out, 'qualifiedTrial', number);
        def(out, 'totals', totals);
        return shieldNonThenable(out);
      }
    }
    const error = new NativeError(`No actual warmed connection in ${MAX_TRANSPORT_TRIALS} invariant-clean transport trials.`);
    def(error, 'trials', trials);
    throw error;
  })());
}
