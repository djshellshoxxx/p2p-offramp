/** Fixture-only failed acknowledgment. The caller has observed the marker and withheld forwarding. */
import assert from 'node:assert/strict';
import { types } from 'node:util';

const NativeAssertionError = assert.AssertionError;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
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
const reflectOwnKeys = Reflect.ownKeys;
const stringToLowerCase = Function.prototype.call.bind(String.prototype.toLowerCase);
const regExpTest = Function.prototype.call.bind(RegExp.prototype.test);
const isProxy = types.isProxy;

const BODY = 'Acknowledgment unavailable.';
const BODY_BYTE_LENGTH = 27;
const MAX_HEADERS = 32;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_UNSAFE_VALUE_RE = /[\r\n\0]/;
const RESERVED_HEADERS = objectCreate(null);
RESERVED_HEADERS['content-type'] = true;
RESERVED_HEADERS['content-length'] = true;
RESERVED_HEADERS['cache-control'] = true;
RESERVED_HEADERS['transfer-encoding'] = true;

function def(target, key, value) {
  objectDefineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

function isPlainNonProxy(value) {
  if (typeof value !== 'object' || value === null || isProxy(value)) return false;
  const proto = objectGetPrototypeOf(value);
  return proto === objectPrototype || proto === null;
}

export function rejectWithheldSolanaSend(response, headers) {
  // An empty reset on a reused connection permits browser transport replay before application code
  // sees the failure. Complete this HTTP failure instead: the application still has no successful
  // transaction acknowledgment, while this fixture can assert one physical send without inducing
  // that separate transport behavior. This is not a raw-reset or general retransmission guarantee.
  assertOk(typeof response === 'object' && response !== null && !isProxy(response), 'response must be a non-Proxy object');
  assertOk(typeof response.writeHead === 'function' && typeof response.end === 'function', 'response must support writeHead and end');
  assertOk(response.headersSent !== true && response.destroyed !== true, 'response must be open and unsent');

  const merged = {};
  if (headers !== undefined) {
    assertOk(isPlainNonProxy(headers), 'headers must be a non-Proxy plain object');
    const keys = reflectOwnKeys(headers);
    assertOk(keys.length <= MAX_HEADERS, 'too many response headers');
    const seen = objectCreate(null);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      assertOk(typeof key === 'string' && regExpTest(HEADER_NAME_RE, key), 'invalid HTTP header name');
      const lower = stringToLowerCase(key);
      assertOk(RESERVED_HEADERS[lower] !== true, 'caller headers cannot override fixed withheld-send headers');
      assertOk(seen[lower] !== true, 'duplicate HTTP header name');
      seen[lower] = true;
      const desc = objectGetOwnPropertyDescriptor(headers, key);
      assertOk(desc && !('get' in desc) && !('set' in desc) && desc.enumerable, 'header must be an own enumerable data property');
      assertOk(typeof desc.value === 'string' && !regExpTest(HEADER_UNSAFE_VALUE_RE, desc.value), 'invalid HTTP header value');
      def(merged, key, desc.value);
    }
  }
  def(merged, 'Content-Type', 'text/plain');
  def(merged, 'Content-Length', BODY_BYTE_LENGTH);
  def(merged, 'Cache-Control', 'no-store');
  const head = response.writeHead(503, merged);
  assertOk(typeof head === 'object' && head !== null && !isProxy(head) && typeof head.end === 'function', 'writeHead must return an endable response');
  head.end(BODY);
}
