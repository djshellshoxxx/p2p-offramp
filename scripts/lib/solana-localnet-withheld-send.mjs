/** Fixture-only failed acknowledgment. The caller has observed the marker and withheld forwarding. */
import assert from 'node:assert/strict';
import { types } from 'node:util';

const NativeAssertionError = assert.AssertionError;
const fnCall = Function.prototype.call.bind(Function.prototype.call);
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const reflectOwnKeys = Reflect.ownKeys;
const stringToLowerCase = Function.prototype.call.bind(String.prototype.toLowerCase);
const regExpExec = Function.prototype.call.bind(RegExp.prototype.exec);
const isProxy = types.isProxy;

const BODY = 'Acknowledgment unavailable.';
const BODY_BYTE_LENGTH = 27;
const MAX_HEADERS = 32;
const MAX_HEADER_NAME_LENGTH = 128;
const MAX_HEADER_VALUE_LENGTH = 4096;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_UNSAFE_VALUE_RE = /[\x00-\x08\x0a-\x1f\x7f]/;
const RESERVED_HEADERS = objectCreate(null);
RESERVED_HEADERS['content-type'] = true;
RESERVED_HEADERS['content-length'] = true;
RESERVED_HEADERS['cache-control'] = true;
RESERVED_HEADERS['transfer-encoding'] = true;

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

function getNonObjectProtoMethod(obj, key) {
  let cur = obj;
  while (cur !== null && cur !== objectPrototype) {
    if (isProxy(cur)) return undefined;
    const desc = objectGetOwnPropertyDescriptor(cur, key);
    if (desc) return isDataDesc(desc) && typeof desc.value === 'function' ? desc.value : undefined;
    cur = objectGetPrototypeOf(cur);
  }
  return undefined;
}

function getNonObjectProtoFlag(obj, key) {
  let cur = obj;
  while (cur !== null && cur !== objectPrototype) {
    if (isProxy(cur)) return true;
    const desc = objectGetOwnPropertyDescriptor(cur, key);
    if (desc) {
      if (isDataDesc(desc)) return desc.value === true;
      if (objectHasOwn(desc, 'get') && typeof desc.get === 'function') return fnCall(desc.get, obj) === true;
      return true;
    }
    cur = objectGetPrototypeOf(cur);
  }
  return false;
}

export function rejectWithheldSolanaSend(response, headers) {
  // An empty reset on a reused connection permits browser transport replay before application code
  // sees the failure. Complete this HTTP failure instead: the application still has no successful
  // transaction acknowledgment, while this fixture can assert one physical send without inducing
  // that separate transport behavior. This is not a raw-reset or general retransmission guarantee.
  assertOk(typeof response === 'object' && response !== null && !isProxy(response), 'response must be a non-Proxy object');
  const writeHeadFn = getNonObjectProtoMethod(response, 'writeHead');
  const endFn = getNonObjectProtoMethod(response, 'end');
  assertOk(typeof writeHeadFn === 'function' && typeof endFn === 'function', 'response must support writeHead and end');
  assertOk(!getNonObjectProtoFlag(response, 'headersSent') && !getNonObjectProtoFlag(response, 'destroyed'), 'response must be open and unsent');

  const merged = {};
  if (headers !== undefined) {
    assertOk(isPlainNonProxy(headers), 'headers must be a non-Proxy plain object');
    const keys = reflectOwnKeys(headers);
    assertOk(keys.length <= MAX_HEADERS, 'too many response headers');
    const seen = objectCreate(null);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      assertOk(typeof key === 'string' && key.length <= MAX_HEADER_NAME_LENGTH && regExpExec(HEADER_NAME_RE, key) !== null, 'invalid HTTP header name');
      const lower = stringToLowerCase(key);
      assertOk(RESERVED_HEADERS[lower] !== true, 'caller headers cannot override fixed withheld-send headers');
      assertOk(seen[lower] !== true, 'duplicate HTTP header name');
      seen[lower] = true;
      const desc = objectGetOwnPropertyDescriptor(headers, key);
      assertOk(isDataDesc(desc) && desc.enumerable, 'header must be an own enumerable data property');
      assertOk(typeof desc.value === 'string' && desc.value.length <= MAX_HEADER_VALUE_LENGTH && regExpExec(HEADER_UNSAFE_VALUE_RE, desc.value) === null,
        'invalid HTTP header value');
      def(merged, key, desc.value);
    }
  }
  def(merged, 'Content-Type', 'text/plain');
  def(merged, 'Content-Length', BODY_BYTE_LENGTH);
  def(merged, 'Cache-Control', 'no-store');
  const head = fnCall(writeHeadFn, response, 503, merged);
  assertOk(typeof head === 'object' && head !== null && !isProxy(head), 'writeHead must return a non-Proxy response');
  const headEndFn = getNonObjectProtoMethod(head, 'end');
  assertOk(typeof headEndFn === 'function', 'writeHead must return an endable response');
  fnCall(headEndFn, head, BODY);
}
