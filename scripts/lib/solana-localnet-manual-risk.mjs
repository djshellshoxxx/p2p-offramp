/** Test-only user actions. No source or runtime defaults to accepted risk. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { decodeBase64url, parseStrictJsonBytes } from '../../packages/schemas/index.ts';

const NativeAssertionError = assert.AssertionError;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectIs = Object.is;
const objectIsExtensible = Object.isExtensible;
const objectPrototype = Object.prototype;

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
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const arrayPrototype = Array.prototype;
const numberIsSafeInteger = Number.isSafeInteger;
const stringSlice = Function.prototype.call.bind(String.prototype.slice);
const regExpTest = Function.prototype.call.bind(RegExp.prototype.test);
const NativePromise = Promise;
const promiseProto = Promise.prototype;
const isProxy = types.isProxy;
const isPromise = types.isPromise;

const HEX32_RE = /^[0-9a-f]{32}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const ZERO32 = '0'.repeat(32);
const MAX_RECORDS = 10000;

function def(target, key, value) {
  objectDefineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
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
    const desc = objectGetOwnPropertyDescriptor(value, String(i));
    if (!desc || 'get' in desc || 'set' in desc) return false;
  }
  return true;
}

function ownData(obj, key) {
  const desc = objectGetOwnPropertyDescriptor(obj, key);
  return desc && !('get' in desc) && !('set' in desc) ? desc.value : undefined;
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
    assertOk(desc && !('get' in desc) && !('set' in desc) && desc.enumerable, 'object key must be own enumerable data');
  }
}

function pinPromiseCtor(p) {
  if (isPromise(p) && !isProxy(p) && objectGetPrototypeOf(p) === promiseProto && !objectGetOwnPropertyDescriptor(p, 'then')) {
    const ownCtor = objectGetOwnPropertyDescriptor(p, 'constructor');
    if (!ownCtor && objectIsExtensible(p)) {
      objectDefineProperty(p, 'constructor', { value: NativePromise, writable: false, enumerable: false, configurable: true });
    }
  }
  return p;
}

function isSafeNativePromise(value) {
  if (!isPromise(value) || isProxy(value) || objectGetPrototypeOf(value) !== promiseProto) return false;
  if (objectGetOwnPropertyDescriptor(value, 'then')) return false;
  pinPromiseCtor(value);
  const ownCtor = objectGetOwnPropertyDescriptor(value, 'constructor');
  if (ownCtor) return !('get' in ownCtor) && ownCtor.value === NativePromise;
  const protoCtor = objectGetOwnPropertyDescriptor(promiseProto, 'constructor');
  return Boolean(protoCtor && !('get' in protoCtor) && protoCtor.value === NativePromise);
}

async function awaitSafe(value) {
  if (!isPromise(value)) return value;
  assertOk(isSafeNativePromise(value), 'expected a safe native promise');
  return await value;
}

function parseSelection(selection) {
  assertOk(isPlainNonProxy(selection), 'selection must be a non-Proxy plain object');
  const keys = reflectOwnKeys(selection);
  assertEqual(keys.length, 1, 'selection must specify exactly one of proposalId or tradeId');
  const key = keys[0];
  assertOk(key === 'proposalId' || key === 'tradeId', 'selection key must be proposalId or tradeId');
  const desc = objectGetOwnPropertyDescriptor(selection, key);
  assertOk(desc && !('get' in desc) && !('set' in desc) && desc.enumerable, 'selection key must be own enumerable data');
  assertOk(typeof desc.value === 'string' && desc.value.length > 0, 'selection identifier must be a non-empty string');
  return { funding: key === 'proposalId', key, value: desc.value };
}

function assertController(controller) {
  assertOk(typeof controller === 'object' && controller !== null && !isProxy(controller), 'controller must be a non-Proxy object');
  assertOk(typeof controller.snapshot === 'function' && typeof controller.dispatch === 'function', 'controller must provide snapshot and dispatch');
}

export function acknowledgeSolanaRisk(controller, selection) {
  return pinPromiseCtor((async () => {
    assertController(controller);
    const { funding, value } = parseSelection(selection);
    const snapshot = controller.snapshot();
    assertOk(isPlainNonProxy(snapshot), 'controller snapshot must be a non-Proxy plain object');
    const list = ownData(snapshot, funding ? 'proposals' : 'trades');
    assertOk(isDenseNonProxyArray(list), 'snapshot items must be a dense non-Proxy array');
    let view = null;
    let matches = 0;
    for (let i = 0; i < list.length; i++) {
      const item = ownData(list, String(i));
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
    assertOk(typeof termsHash === 'string' && regExpTest(HEX64_RE, termsHash), 'termsHash must be 64 lowercase hex characters');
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
    const acknowledged = await awaitSafe(controller.dispatch(cmd));
    assertOk(isPlainNonProxy(acknowledged), 'acknowledgement result must be a non-Proxy plain object');
    assertEqual(ownData(acknowledged, 'ok'), true, ownData(acknowledged, 'code'));
  })());
}

export function acknowledgeAndConnect(controller, selection) {
  return pinPromiseCtor((async () => {
    assertController(controller);
    const parsed = parseSelection(selection);
    await acknowledgeSolanaRisk(controller, selection);
    const cmd = {};
    def(cmd, 'type', parsed.funding ? 'funding.wallet.connect' : 'wallet.connect');
    def(cmd, parsed.key, parsed.value);
    return await awaitSafe(controller.dispatch(cmd));
  })());
}

export function acknowledgeSolanaRiskInBrowser(section) {
  return pinPromiseCtor((async () => {
    assertOk(typeof section === 'object' && section !== null && !isProxy(section) && typeof section.locator === 'function',
      'section must be a non-Proxy Playwright locator');
    const risk = section.locator('[data-manual-risk]');
    await awaitSafe(risk.waitFor());
    if (await awaitSafe(risk.getAttribute('data-manual-risk')) === 'acknowledged') return;
    const acknowledgeOpts = {};
    def(acknowledgeOpts, 'name', 'Acknowledge settlement risks');
    def(acknowledgeOpts, 'exact', true);
    const acknowledge = risk.getByRole('button', acknowledgeOpts);
    const checks = risk.getByRole('checkbox');
    assertEqual(await awaitSafe(checks.count()), 3);
    for (let i = 0; i < 3; i++) {
      assertEqual(await awaitSafe(acknowledge.isDisabled()), true);
      assertEqual(await awaitSafe(checks.nth(i).isChecked()), false);
      await awaitSafe(checks.nth(i).check());
    }
    await awaitSafe(acknowledge.click());
    await awaitSafe(section.locator('[data-manual-risk="acknowledged"]').waitFor());
  })());
}

/** Independently inspect the encrypted row before each synthetic external signer invocation. */
export function assertSolanaRiskRecord(snapshot, profileId, termsHash, role) {
  assertOk(isPlainNonProxy(snapshot), 'snapshot must be a non-Proxy plain object');
  assertOk(typeof profileId === 'string' && regExpTest(HEX32_RE, profileId), 'profileId must be 32 lowercase hex characters');
  assertNotEqual(profileId, ZERO32, 'profileId must be non-zero');
  assertOk(typeof termsHash === 'string' && regExpTest(HEX64_RE, termsHash), 'termsHash must be 64 lowercase hex characters');
  assertOk(role === 'seller' || role === 'buyer', 'role must be seller or buyer');
  const records = ownData(snapshot, 'records');
  assertOk(isDenseNonProxyArray(records), 'snapshot.records must be a dense non-Proxy array');
  const id = stringSlice(createHash('sha256').update('p2p-offramp/solana-local-manual-risk/v1:manual-v1:'
    + profileId + ':' + role + ':' + termsHash).digest('hex'), 0, 32);
  let record = null;
  let matchCount = 0;
  for (let i = 0; i < records.length; i++) {
    const entry = ownData(records, String(i));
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
