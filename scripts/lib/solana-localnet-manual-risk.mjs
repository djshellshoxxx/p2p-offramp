/** Test-only user actions. No source or runtime defaults to accepted risk. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { decodeBase64url, parseStrictJsonBytes } from '../../packages/schemas/index.ts';

const NativeAssertionError = assert.AssertionError;
const fnCall = Function.prototype.call.bind(Function.prototype.call);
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
const stringSlice = Function.prototype.call.bind(String.prototype.slice);
const regExpExec = Function.prototype.call.bind(RegExp.prototype.exec);
const NativePromise = Promise;
const promiseProto = Promise.prototype;
const isProxy = types.isProxy;
const isPromise = types.isPromise;

const HEX32_RE = /^[0-9a-f]{32}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const ZERO32 = '0'.repeat(32);
const MAX_RECORDS = 10000;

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

function assertNotEqual(actual, expected, message) {
  if (objectIs(actual, expected)) {
    const opts = objectCreate(null);
    opts.message = message ?? 'assertion failed';
    opts.actual = actual;
    opts.expected = expected;
    opts.operator = 'notStrictEqual';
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

function isDenseNonProxyArray(value) {
  if (!arrayIsArray(value) || isProxy(value) || objectGetPrototypeOf(value) !== arrayPrototype) return false;
  const len = value.length;
  if (!numberIsSafeInteger(len) || len < 0 || len > MAX_RECORDS) return false;
  for (let i = 0; i < len; i++) {
    if (!isDataDesc(objectGetOwnPropertyDescriptor(value, i))) return false;
  }
  return true;
}

function ownData(obj, key) {
  const desc = objectGetOwnPropertyDescriptor(obj, key);
  return isDataDesc(desc) ? desc.value : undefined;
}

function getTrustedMethod(obj, key) {
  let cur = obj;
  while (cur !== null && cur !== objectPrototype) {
    if (isProxy(cur)) return undefined;
    const desc = objectGetOwnPropertyDescriptor(cur, key);
    if (desc) return isDataDesc(desc) && typeof desc.value === 'function' ? desc.value : undefined;
    cur = objectGetPrototypeOf(cur);
  }
  return undefined;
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

function assertNotProxyOrThenable(value) {
  if ((typeof value === 'object' && value !== null) || typeof value === 'function') {
    assertOk(!isProxy(value), 'unexpected Proxy value');
    assertOk(!hasThenableProperty(value), 'unexpected non-Promise thenable');
  }
}

function prepareSafeAwait(value) {
  if (isPromise(value)) {
    assertOk(isSafeNativePromise(value), 'expected a safe native promise');
    return value;
  }
  assertNotProxyOrThenable(value);
  return value;
}

function parseSelection(selection) {
  assertOk(isPlainNonProxy(selection), 'selection must be a non-Proxy plain object');
  const keys = reflectOwnKeys(selection);
  assertEqual(keys.length, 1, 'selection must specify exactly one of proposalId or tradeId');
  const key = keys[0];
  assertOk(key === 'proposalId' || key === 'tradeId', 'selection key must be proposalId or tradeId');
  const desc = objectGetOwnPropertyDescriptor(selection, key);
  assertOk(isDataDesc(desc) && desc.enumerable, 'selection key must be own enumerable data');
  assertOk(typeof desc.value === 'string' && desc.value.length > 0, 'selection identifier must be a non-empty string');
  return { funding: key === 'proposalId', key, value: desc.value };
}

function readControllerMethods(controller) {
  assertOk(typeof controller === 'object' && controller !== null && !isProxy(controller), 'controller must be a non-Proxy object');
  const snapshotFn = getTrustedMethod(controller, 'snapshot');
  const dispatchFn = getTrustedMethod(controller, 'dispatch');
  assertOk(typeof snapshotFn === 'function' && typeof dispatchFn === 'function', 'controller must provide snapshot and dispatch');
  return { snapshotFn, dispatchFn };
}

function assertLocatorObject(loc, name) {
  assertOk(typeof loc === 'object' && loc !== null && !isProxy(loc), `${name} must be a non-Proxy object`);
  return loc;
}

export function acknowledgeSolanaRisk(controller, selection) {
  return pinPromiseCtor((async () => {
    const { snapshotFn, dispatchFn } = readControllerMethods(controller);
    const { funding, value } = parseSelection(selection);
    const snapshot = fnCall(snapshotFn, controller);
    assertOk(isPlainNonProxy(snapshot), 'controller snapshot must be a non-Proxy plain object');
    const list = ownData(snapshot, funding ? 'proposals' : 'trades');
    assertOk(isDenseNonProxyArray(list), 'snapshot items must be a dense non-Proxy array');
    let view = null;
    let matches = 0;
    for (let i = 0; i < list.length; i++) {
      const item = ownData(list, i);
      assertOk(isPlainNonProxy(item), 'snapshot item must be a non-Proxy plain object');
      if (ownData(item, 'id') === value) {
        view = item;
        matches++;
      }
    }
    assertOk(matches === 1 && view !== null, 'explicitly select retained terms to acknowledge');
    if (ownData(view, 'manualRiskAcknowledged') === true) return;
    let termsHash;
    let role;
    if (funding) {
      const binding = ownData(view, 'binding');
      assertOk(isPlainNonProxy(binding), 'proposal binding must be a non-Proxy plain object');
      termsHash = ownData(binding, 'tradeId');
      role = 'seller';
    } else {
      termsHash = ownData(view, 'id');
      role = ownData(view, 'role');
    }
    assertOk(typeof termsHash === 'string' && regExpExec(HEX64_RE, termsHash) !== null, 'termsHash must be 64 lowercase hex characters');
    assertOk(role === 'seller' || role === 'buyer', 'role must be seller or buyer');
    const acknowledgement = {};
    def(acknowledgement, 'termsHash', termsHash);
    def(acknowledgement, 'role', role);
    def(acknowledgement, 'disclosureVersion', 'manual-v1');
    def(acknowledgement, 'sellerWithholdingAcknowledged', true);
    def(acknowledgement, 'railReversibilityAcknowledged', true);
    def(acknowledgement, 'deadlineRiskAcknowledged', true);
    const cmd = {};
    def(cmd, 'type', 'manualRisk.acknowledge');
    def(cmd, 'acknowledgement', acknowledgement);
    const rawAck = fnCall(dispatchFn, controller, cmd);
    const acknowledged = isPromise(rawAck) ? await prepareSafeAwait(rawAck) : prepareSafeAwait(rawAck);
    assertOk(isPlainNonProxy(acknowledged), 'acknowledgement result must be a non-Proxy plain object');
    const code = ownData(acknowledged, 'code');
    const errMsg = typeof code === 'string' ? code : 'manual risk acknowledgement failed';
    assertEqual(ownData(acknowledged, 'ok'), true, errMsg);
  })());
}

export function acknowledgeAndConnect(controller, selection) {
  return pinPromiseCtor((async () => {
    const { dispatchFn } = readControllerMethods(controller);
    const parsed = parseSelection(selection);
    await acknowledgeSolanaRisk(controller, selection);
    const cmd = {};
    def(cmd, 'type', parsed.funding ? 'funding.wallet.connect' : 'wallet.connect');
    def(cmd, parsed.key, parsed.value);
    const rawConnect = fnCall(dispatchFn, controller, cmd);
    const connected = isPromise(rawConnect) ? await prepareSafeAwait(rawConnect) : prepareSafeAwait(rawConnect);
    if (isPlainNonProxy(connected) && !objectHasOwn(connected, 'then') && objectIsExtensible(connected)) {
      shieldNonThenable(connected);
    } else {
      assertNotProxyOrThenable(connected);
    }
    return connected;
  })());
}

export function acknowledgeSolanaRiskInBrowser(section) {
  return pinPromiseCtor((async () => {
    assertLocatorObject(section, 'section');
    const sectionLocatorFn = getTrustedMethod(section, 'locator');
    assertOk(typeof sectionLocatorFn === 'function', 'section must provide locator');
    const risk = assertLocatorObject(fnCall(sectionLocatorFn, section, '[data-manual-risk]'), 'risk locator');
    const riskWaitFor = getTrustedMethod(risk, 'waitFor');
    const riskGetAttr = getTrustedMethod(risk, 'getAttribute');
    const riskGetByRole = getTrustedMethod(risk, 'getByRole');
    assertOk(typeof riskWaitFor === 'function' && typeof riskGetAttr === 'function' && typeof riskGetByRole === 'function',
      'risk locator must provide waitFor, getAttribute, and getByRole');
    const rawWait = fnCall(riskWaitFor, risk);
    if (isPromise(rawWait)) await prepareSafeAwait(rawWait); else prepareSafeAwait(rawWait);
    const rawState = fnCall(riskGetAttr, risk, 'data-manual-risk');
    const state = isPromise(rawState) ? await prepareSafeAwait(rawState) : prepareSafeAwait(rawState);
    if (state === 'acknowledged') return;
    const acknowledgeOpts = {};
    def(acknowledgeOpts, 'name', 'Acknowledge settlement risks');
    def(acknowledgeOpts, 'exact', true);
    const acknowledge = assertLocatorObject(fnCall(riskGetByRole, risk, 'button', acknowledgeOpts), 'acknowledge button');
    const ackIsDisabled = getTrustedMethod(acknowledge, 'isDisabled');
    const ackClick = getTrustedMethod(acknowledge, 'click');
    assertOk(typeof ackIsDisabled === 'function' && typeof ackClick === 'function', 'acknowledge button must provide isDisabled and click');
    const checks = assertLocatorObject(fnCall(riskGetByRole, risk, 'checkbox'), 'checkboxes locator');
    const checksCount = getTrustedMethod(checks, 'count');
    const checksNth = getTrustedMethod(checks, 'nth');
    assertOk(typeof checksCount === 'function' && typeof checksNth === 'function', 'checkboxes locator must provide count and nth');
    const rawCount = fnCall(checksCount, checks);
    const countVal = isPromise(rawCount) ? await prepareSafeAwait(rawCount) : prepareSafeAwait(rawCount);
    assertEqual(countVal, 3);
    for (let i = 0; i < 3; i++) {
      const rawDisabled = fnCall(ackIsDisabled, acknowledge);
      const disabledVal = isPromise(rawDisabled) ? await prepareSafeAwait(rawDisabled) : prepareSafeAwait(rawDisabled);
      assertEqual(disabledVal, true);
      const item = assertLocatorObject(fnCall(checksNth, checks, i), 'checkbox item');
      const itemIsChecked = getTrustedMethod(item, 'isChecked');
      const itemCheck = getTrustedMethod(item, 'check');
      assertOk(typeof itemIsChecked === 'function' && typeof itemCheck === 'function', 'checkbox item must provide isChecked and check');
      const rawChecked = fnCall(itemIsChecked, item);
      const checkedVal = isPromise(rawChecked) ? await prepareSafeAwait(rawChecked) : prepareSafeAwait(rawChecked);
      assertEqual(checkedVal, false);
      const rawCheck = fnCall(itemCheck, item);
      if (isPromise(rawCheck)) await prepareSafeAwait(rawCheck); else prepareSafeAwait(rawCheck);
    }
    const rawClick = fnCall(ackClick, acknowledge);
    if (isPromise(rawClick)) await prepareSafeAwait(rawClick); else prepareSafeAwait(rawClick);
    const ackDone = assertLocatorObject(fnCall(sectionLocatorFn, section, '[data-manual-risk="acknowledged"]'), 'acknowledged locator');
    const ackDoneWait = getTrustedMethod(ackDone, 'waitFor');
    assertOk(typeof ackDoneWait === 'function', 'acknowledged locator must provide waitFor');
    const rawDone = fnCall(ackDoneWait, ackDone);
    if (isPromise(rawDone)) await prepareSafeAwait(rawDone); else prepareSafeAwait(rawDone);
  })());
}

/** Independently inspect the encrypted row before each synthetic external signer invocation. */
export function assertSolanaRiskRecord(snapshot, profileId, termsHash, role) {
  assertOk(isPlainNonProxy(snapshot), 'snapshot must be a non-Proxy plain object');
  assertOk(typeof profileId === 'string' && regExpExec(HEX32_RE, profileId) !== null, 'profileId must be 32 lowercase hex characters');
  assertNotEqual(profileId, ZERO32, 'profileId must be non-zero');
  assertOk(typeof termsHash === 'string' && regExpExec(HEX64_RE, termsHash) !== null, 'termsHash must be 64 lowercase hex characters');
  assertOk(role === 'seller' || role === 'buyer', 'role must be seller or buyer');
  const records = ownData(snapshot, 'records');
  assertOk(isDenseNonProxyArray(records), 'snapshot.records must be a dense non-Proxy array');
  const id = stringSlice(createHash('sha256').update('p2p-offramp/solana-local-manual-risk/v1:manual-v1:'
    + profileId + ':' + role + ':' + termsHash).digest('hex'), 0, 32);
  let record = null;
  let matchCount = 0;
  for (let i = 0; i < records.length; i++) {
    const entry = ownData(records, i);
    assertOk(isPlainNonProxy(entry), 'snapshot record must be a non-Proxy plain object');
    if (ownData(entry, 'id') === id) {
      record = entry;
      matchCount++;
    }
  }
  assertOk(matchCount === 1 && record !== null, 'risk acknowledgement must be durable before the wallet prompt');
  assertExactOwnKeys(record, ['id', 'kind', 'schemaVersion', 'payload']);
  assertEqual(ownData(record, 'kind'), 'preference');
  assertEqual(ownData(record, 'schemaVersion'), 1);
  const consent = parseStrictJsonBytes(decodeBase64url(ownData(record, 'payload'), 1, 1024), 1024);
  assertExactOwnKeys(consent, [
    'version',
    'termsHash',
    'role',
    'disclosureVersion',
    'sellerWithholdingAcknowledged',
    'railReversibilityAcknowledged',
    'deadlineRiskAcknowledged',
    'acceptedAtLocalMs',
  ]);
  const acceptedAtLocalMs = ownData(consent, 'acceptedAtLocalMs');
  assertOk(numberIsSafeInteger(acceptedAtLocalMs) && acceptedAtLocalMs >= 0);
  assertEqual(ownData(consent, 'version'), 1);
  assertEqual(ownData(consent, 'termsHash'), termsHash);
  assertEqual(ownData(consent, 'role'), role);
  assertEqual(ownData(consent, 'disclosureVersion'), 'manual-v1');
  assertEqual(ownData(consent, 'sellerWithholdingAcknowledged'), true);
  assertEqual(ownData(consent, 'railReversibilityAcknowledged'), true);
  assertEqual(ownData(consent, 'deadlineRiskAcknowledged'), true);
}
