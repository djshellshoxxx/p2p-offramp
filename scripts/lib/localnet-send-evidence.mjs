/** Test-only evidence assertion. Call with decoded records read from durable encrypted storage immediately before a fixture wallet send. */
import assert from 'node:assert/strict';
import { types } from 'node:util';

const NativeBigInt = BigInt;
const arrayIsArray = Array.isArray;
const arrayProto = Array.prototype;
const bigIntToString = BigInt.prototype.toString;
const isProxy = types.isProxy;
const jsonParse = JSON.parse;
const numberIsSafeInteger = Number.isSafeInteger;
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectProto = Object.prototype;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;

const PREPARED_FIELDS = objectFreeze(['v', 'chainId', 'from', 'to', 'data', 'value', 'nonce', 'preparedAtBlock']);
const TX_FIELDS = objectFreeze(['from', 'to', 'data', 'value', 'nonce', 'chainId']);
const MAX_PREPARED_JSON_CHARS = 65536;

function isOwnEnumData(desc) {
  return desc !== undefined && objectHasOwn(desc, 'enumerable') && desc.enumerable === true &&
    objectHasOwn(desc, 'value');
}

function isPlainNonProxy(value) {
  if (typeof value !== 'object' || value === null || arrayIsArray(value) || isProxy(value)) return false;
  const proto = objectGetPrototypeOf(value);
  return proto === objectProto || proto === null;
}

function ownData(target, key) {
  if (!isPlainNonProxy(target)) return undefined;
  const desc = objectGetOwnPropertyDescriptor(target, key);
  return isOwnEnumData(desc) ? desc.value : undefined;
}

function isCanonicalIndexBelow(key, len) {
  if (key.length < 1 || key.length > 16) return false;
  const first = reflectApply(stringCharCodeAt, key, [0]);
  if (first < 48 || first > 57) return false;
  if (key.length > 1 && first === 48) return false;
  let value = first - 48;
  for (let i = 1; i < key.length; i++) {
    const ch = reflectApply(stringCharCodeAt, key, [i]);
    if (ch < 48 || ch > 57) return false;
    value = value * 10 + (ch - 48);
    if (value >= len) return false;
  }
  return value >= 0 && value < len;
}

function checkStrictJson(source) {
  assert.ok(source.length > 0 && source.length <= MAX_PREPARED_JSON_CHARS, 'preparedRequest size out of bounds');
  const stackKind = objectCreate(null);
  const stackExpectKey = objectCreate(null);
  const stackKeys = objectCreate(null);
  let depth = 0;
  const len = source.length;
  for (let index = 0; index < len; index++) {
    const ch = reflectApply(stringCharCodeAt, source, [index]);
    if (ch === 34) {
      const start = index;
      for (index++; index < len; index++) {
        const cur = reflectApply(stringCharCodeAt, source, [index]);
        if (cur === 92) index++;
        else if (cur === 34) break;
      }
      assert.ok(index < len, 'unterminated string in preparedRequest');
      if (depth > 0 && stackKind[depth - 1] === 1 && stackExpectKey[depth - 1] === true) {
        const key = jsonParse(reflectApply(stringSlice, source, [start, index + 1]));
        const seen = stackKeys[depth - 1];
        assert.notEqual(seen[key], true, 'duplicate key in preparedRequest');
        seen[key] = true;
        stackExpectKey[depth - 1] = false;
      }
    } else if (ch === 123 || ch === 91) {
      assert.ok(depth < 4, 'preparedRequest nesting depth exceeded');
      const isObj = ch === 123;
      stackKind[depth] = isObj ? 1 : 0;
      stackExpectKey[depth] = isObj;
      stackKeys[depth] = isObj ? objectCreate(null) : null;
      depth++;
    } else if (ch === 125 || ch === 93) {
      const expectedKind = ch === 125 ? 1 : 0;
      assert.ok(depth > 0 && stackKind[depth - 1] === expectedKind, 'mismatched bracket in preparedRequest');
      depth--;
    } else if (ch === 44 && depth > 0 && stackKind[depth - 1] === 1) {
      stackExpectKey[depth - 1] = true;
    }
  }
  assert.equal(depth, 0, 'unbalanced structure in preparedRequest');
}

function exactPlainObject(value, fields, label) {
  assert.ok(isPlainNonProxy(value), `${label} must be a non-Proxy plain object`);
  const expected = objectCreate(null);
  for (let i = 0; i < fields.length; i++) expected[fields[i]] = true;
  const out = objectCreate(null);
  for (let i = 0; i < fields.length; i++) {
    const k = fields[i];
    const desc = objectGetOwnPropertyDescriptor(value, k);
    assert.ok(isOwnEnumData(desc), `${label}.${k} must be an own enumerable data property`);
    out[k] = desc.value;
  }
  const keys = reflectOwnKeys(value);
  assert.equal(keys.length, fields.length, `${label} must contain exact fields`);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    assert.ok(typeof k === 'string' && expected[k] === true, `${label} contains unexpected key`);
  }
  return out;
}

function isLowerHexDigit(ch) {
  return (ch >= 48 && ch <= 57) || (ch >= 97 && ch <= 102);
}

function isHexAddress(value) {
  if (typeof value !== 'string' || value.length !== 42) return false;
  if (reflectApply(stringCharCodeAt, value, [0]) !== 48 || reflectApply(stringCharCodeAt, value, [1]) !== 120) {
    return false;
  }
  for (let i = 2; i < 42; i++) {
    if (!isLowerHexDigit(reflectApply(stringCharCodeAt, value, [i]))) return false;
  }
  return true;
}

function isEvenLowerHex(value) {
  if (typeof value !== 'string' || value.length < 2 || (value.length & 1) !== 0) return false;
  if (reflectApply(stringCharCodeAt, value, [0]) !== 48 || reflectApply(stringCharCodeAt, value, [1]) !== 120) {
    return false;
  }
  for (let i = 2; i < value.length; i++) {
    if (!isLowerHexDigit(reflectApply(stringCharCodeAt, value, [i]))) return false;
  }
  return true;
}

function isDecimalUint78(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 78) return false;
  const first = reflectApply(stringCharCodeAt, value, [0]);
  if (value.length === 1) return first >= 48 && first <= 57;
  if (first < 49 || first > 57) return false;
  for (let i = 1; i < value.length; i++) {
    const ch = reflectApply(stringCharCodeAt, value, [i]);
    if (ch < 48 || ch > 57) return false;
  }
  return true;
}

function hexQuantity(decimalStr) {
  return '0x' + reflectApply(bigIntToString, NativeBigInt(decimalStr), [16]);
}

function walletTransaction(intent) {
  const preparedRequest = ownData(intent, 'preparedRequest');
  assert.equal(typeof preparedRequest, 'string', 'preparedRequest must be a JSON string');
  checkStrictJson(preparedRequest);
  const parsed = jsonParse(preparedRequest);
  const prepared = exactPlainObject(parsed, PREPARED_FIELDS, 'preparedRequest');
  assert.equal(prepared.v, 1);
  assert.ok(isHexAddress(prepared.from), 'prepared.from must be a lowercase 20-byte hex address');
  assert.ok(isHexAddress(prepared.to), 'prepared.to must be a lowercase 20-byte hex address');
  assert.ok(isEvenLowerHex(prepared.data), 'prepared.data must be even lowercase hex');
  assert.ok(isDecimalUint78(prepared.chainId), 'prepared.chainId must be a canonical decimal uint');
  assert.ok(isDecimalUint78(prepared.value), 'prepared.value must be a canonical decimal uint');
  assert.ok(isDecimalUint78(prepared.nonce), 'prepared.nonce must be a canonical decimal uint');
  assert.ok(isDecimalUint78(prepared.preparedAtBlock), 'prepared.preparedAtBlock must be a canonical decimal uint');
  // Deliberately reconstruct independently of the application projector. Match the complete physical wallet call,
  // including the finite token approval's destination and value; extra or omitted EIP-1193 fields do not qualify.
  const out = objectCreate(null);
  out.from = prepared.from;
  out.to = prepared.to;
  out.data = prepared.data;
  out.value = hexQuantity(prepared.value);
  out.nonce = hexQuantity(prepared.nonce);
  out.chainId = hexQuantity(prepared.chainId);
  return out;
}

function sameTx(left, right) {
  return left.from === right.from &&
    left.to === right.to &&
    left.data === right.data &&
    left.value === right.value &&
    left.nonce === right.nonce &&
    left.chainId === right.chainId;
}

export function assertLocalnetSendMarked(intents, transaction, profileId) {
  assert.ok(typeof profileId === 'string' && profileId.length > 0, 'profileId must be a non-empty string');
  assert.ok(
    typeof intents === 'object' && intents !== null && arrayIsArray(intents) && !isProxy(intents) &&
      objectGetPrototypeOf(intents) === arrayProto,
    'intents must be a non-Proxy plain array',
  );
  const lenDesc = objectGetOwnPropertyDescriptor(intents, 'length');
  assert.ok(
    lenDesc !== undefined && objectHasOwn(lenDesc, 'value') && numberIsSafeInteger(lenDesc.value) && lenDesc.value >= 0,
    'intents length must be a safe non-negative integer',
  );
  const len = lenDesc.value;
  const intentKeys = reflectOwnKeys(intents);
  assert.equal(intentKeys.length, len + 1, 'intents must be a dense array');
  for (let i = 0; i < intentKeys.length; i++) {
    const k = intentKeys[i];
    assert.ok(typeof k === 'string' && (k === 'length' || isCanonicalIndexBelow(k, len)), 'intents contains non-index keys');
  }
  const expectedTx = exactPlainObject(transaction, TX_FIELDS, 'transaction');

  let matchedCount = 0;
  let marker;
  let markerSubmission;
  for (let i = 0; i < len; i++) {
    const desc = objectGetOwnPropertyDescriptor(intents, i);
    assert.ok(isOwnEnumData(desc), 'intent slot must be an own enumerable data property');
    const intent = desc.value;
    assert.ok(isPlainNonProxy(intent), 'intent must be a non-Proxy plain object');
    if (ownData(intent, 'state') !== 'broadcast-unknown') continue;
    const binding = ownData(intent, 'binding');
    const submission = ownData(intent, 'submission');
    assert.ok(
      isPlainNonProxy(binding) && isPlainNonProxy(submission),
      'intent binding and submission must be non-Proxy plain objects',
    );
    if (ownData(binding, 'chain') !== 'evm' || ownData(submission, 'chain') !== 'evm') continue;
    if (sameTx(walletTransaction(intent), expectedTx)) {
      matchedCount++;
      marker = intent;
      markerSubmission = submission;
    }
  }
  assert.equal(matchedCount, 1, 'one durable marker precedes the exact wallet transaction');
  assert.equal(ownData(marker, 'version'), 2, 'legacy history cannot prove a new send marker');
  assert.equal(ownData(marker, 'originProfileId'), profileId, 'the current profile owns the new send marker');
  const sendMarkedAt = ownData(marker, 'sendMarkedAt');
  const createdAt = ownData(marker, 'createdAt');
  const updatedAt = ownData(marker, 'updatedAt');
  assert.ok(
    numberIsSafeInteger(sendMarkedAt) && sendMarkedAt >= 0 &&
      numberIsSafeInteger(createdAt) && createdAt >= 0 &&
      numberIsSafeInteger(updatedAt) &&
      sendMarkedAt >= createdAt && sendMarkedAt <= updatedAt,
    'the durable marker has a valid persisted timestamp',
  );
  assert.equal(ownData(marker, 'account'), expectedTx.from, 'the durable journal account matches the wallet send');
  assert.equal(
    ownData(markerSubmission, 'nonce'),
    reflectApply(bigIntToString, NativeBigInt(expectedTx.nonce), [10]),
    'the durable journal nonce matches the wallet send',
  );
  assert.equal(ownData(markerSubmission, 'hash'), null, 'the pre-send marker has no returned transaction hash');
  return marker;
}
