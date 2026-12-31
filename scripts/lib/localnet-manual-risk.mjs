import assert from 'node:assert/strict';
import { types } from 'node:util';

const NativeAssertionError = assert.AssertionError;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const arrayPrototype = Array.prototype;
const numberIsSafeInteger = Number.isSafeInteger;
const regExpExec = Function.prototype.call.bind(RegExp.prototype.exec);
const isProxy = types.isProxy;

const HEX64_RE = /^[0-9a-f]{64}$/;
const MAX_FIELDS = 256;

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

function isDataDesc(desc) {
  return !!(desc && objectHasOwn(desc, 'value') && !objectHasOwn(desc, 'get') && !objectHasOwn(desc, 'set'));
}

function isPlainNonProxy(value) {
  if (typeof value !== 'object' || value === null || isProxy(value)) return false;
  const proto = objectGetPrototypeOf(value);
  return proto === objectPrototype || proto === null;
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

/** Synthetic controller tests explicitly accept the same disclosure and role as the human-facing click. */
export function confirmManualRisk(review, role) {
  assertOk(role === 'seller' || role === 'buyer', 'role must be seller or buyer');
  assertOk(isPlainNonProxy(review), 'review must be a non-Proxy plain object');
  const reviewId = ownData(review, 'id');
  assertOk(typeof reviewId === 'string' && reviewId.length > 0, 'review.id must be a non-empty string');
  const fields = ownData(review, 'fields');
  assertOk(arrayIsArray(fields) && !isProxy(fields) && objectGetPrototypeOf(fields) === arrayPrototype
    && numberIsSafeInteger(fields.length) && fields.length > 0 && fields.length <= MAX_FIELDS,
    'review.fields must be a bounded non-Proxy array');
  let termsHash = null;
  let tradeIdMatches = 0;
  for (let i = 0; i < fields.length; i++) {
    const desc = objectGetOwnPropertyDescriptor(fields, i);
    assertOk(isDataDesc(desc), 'review.fields must not be sparse');
    const field = desc.value;
    assertOk(isPlainNonProxy(field), 'review field must be a non-Proxy plain object');
    const label = ownData(field, 'label');
    assertOk(typeof label === 'string', 'review field label must be a string');
    if (label === 'Trade ID') {
      termsHash = ownData(field, 'value');
      tradeIdMatches++;
    }
  }
  assertEqual(tradeIdMatches, 1, 'review must contain exactly one Trade ID field');
  assertOk(typeof termsHash === 'string' && regExpExec(HEX64_RE, termsHash) !== null, 'Trade ID must be 64 lowercase hex characters');

  const manualRisk = ownData(review, 'manualRisk');
  assertExactOwnKeys(manualRisk, ['disclosureVersion', 'termsHash', 'role']);
  assertEqual(ownData(manualRisk, 'disclosureVersion'), 'manual-v1');
  assertEqual(ownData(manualRisk, 'termsHash'), termsHash);
  assertEqual(ownData(manualRisk, 'role'), role);

  const outRisk = {};
  def(outRisk, 'disclosureVersion', 'manual-v1');
  def(outRisk, 'termsHash', termsHash);
  def(outRisk, 'role', role);
  def(outRisk, 'sellerWithholdingAcknowledged', true);
  def(outRisk, 'railReversibilityAcknowledged', true);
  def(outRisk, 'deadlineRiskAcknowledged', true);
  const out = {};
  def(out, 'type', 'review.confirm');
  def(out, 'reviewId', reviewId);
  def(out, 'manualRisk', outRisk);
  return out;
}
