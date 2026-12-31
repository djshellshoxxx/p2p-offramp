/** Shared primordial hardening helpers for browser test fixtures (D8 Tier B internal module). */
import assert from 'node:assert/strict';
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from 'node:fs';
import { types } from 'node:util';

const NativeAssertionError = assert.AssertionError;
const NativePromise = Promise;
const NativeUint8Array = Uint8Array;
const promiseProto = Promise.prototype;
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
const numberIsSafeInteger = Number.isSafeInteger;
const nativeSetTimeout = globalThis.setTimeout;
const jsonStringify = JSON.stringify;
const stringIndexOf = Function.prototype.call.bind(String.prototype.indexOf);
const regExpExec = Function.prototype.call.bind(RegExp.prototype.exec);
const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype);
const typedArrayByteLengthGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength').get);
const bufferFrom = Buffer.from.bind(Buffer);
const bufferAlloc = Buffer.alloc.bind(Buffer);
const bufferSubarray = Function.prototype.call.bind(Buffer.prototype.subarray);
const bufferToString = Function.prototype.call.bind(Buffer.prototype.toString);
const FS_O_RDONLY = fsConstants.O_RDONLY;
const FS_O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const FS_O_NONBLOCK = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;
const FS_S_IFMT = fsConstants.S_IFMT;
const FS_S_IFREG = fsConstants.S_IFREG;
const isProxy = types.isProxy;
const isPromise = types.isPromise;

const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const MAX_SOLANA_WIRE_BYTES = 1232;
const MAX_SOLANA_WIRE_B64 = 1644;

export function assertOk(cond, message) {
  if (!cond) {
    const opts = objectCreate(null);
    opts.message = typeof message === 'string' ? message : 'assertion failed';
    throw new NativeAssertionError(opts);
  }
}

export function assertEqual(actual, expected, message) {
  if (!objectIs(actual, expected)) {
    const opts = objectCreate(null);
    opts.message = typeof message === 'string' ? message : 'assertion failed';
    throw new NativeAssertionError(opts);
  }
}

export function def(target, key, value) {
  const desc = objectCreate(null);
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

export function isDataDesc(desc) {
  return !!(desc && objectHasOwn(desc, 'value') && !objectHasOwn(desc, 'get') && !objectHasOwn(desc, 'set'));
}

export function isPlainNonProxy(value) {
  if (typeof value !== 'object' || value === null || isProxy(value)) return false;
  const proto = objectGetPrototypeOf(value);
  return proto === objectPrototype || proto === null;
}

export function ownData(obj, key) {
  const desc = objectGetOwnPropertyDescriptor(obj, key);
  return isDataDesc(desc) ? desc.value : undefined;
}

export function hasThenableProperty(value) {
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

export function shieldNonThenable(obj) {
  assertOk(typeof obj === 'object' && obj !== null && !isProxy(obj), 'expected a non-Proxy object');
  const existing = objectGetOwnPropertyDescriptor(obj, 'then');
  if (existing && isDataDesc(existing) && typeof existing.value !== 'function') return obj;
  if (!objectIsExtensible(obj)) {
    if (!hasThenableProperty(obj)) return obj;
    const clone = {};
    const keys = reflectOwnKeys(obj);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const desc = objectGetOwnPropertyDescriptor(obj, k);
      if (desc && isDataDesc(desc) && desc.enumerable) def(clone, k, desc.value);
    }
    return shieldNonThenable(clone);
  }
  const desc = objectCreate(null);
  desc.value = undefined;
  desc.writable = true;
  desc.enumerable = false;
  desc.configurable = true;
  objectDefineProperty(obj, 'then', desc);
  return obj;
}

export function getTrustedMethod(obj, key) {
  let cur = obj;
  while (cur !== null && cur !== objectPrototype) {
    if (isProxy(cur)) return undefined;
    const desc = objectGetOwnPropertyDescriptor(cur, key);
    if (desc) return isDataDesc(desc) && typeof desc.value === 'function' && !isProxy(desc.value) ? desc.value : undefined;
    cur = objectGetPrototypeOf(cur);
  }
  return undefined;
}

export function assertLocator(loc, name) {
  assertOk(typeof loc === 'object' && loc !== null && !isProxy(loc), `${name} must be a non-Proxy object`);
  return loc;
}

export function pinPromiseCtor(p) {
  if (isPromise(p) && !isProxy(p) && objectGetPrototypeOf(p) === promiseProto && !objectGetOwnPropertyDescriptor(p, 'then')) {
    const ownCtor = objectGetOwnPropertyDescriptor(p, 'constructor');
    if (!ownCtor && objectIsExtensible(p)) {
      const desc = objectCreate(null);
      desc.value = NativePromise;
      desc.writable = false;
      desc.enumerable = false;
      desc.configurable = false;
      objectDefineProperty(p, 'constructor', desc);
    }
  }
  return p;
}

export function isSafeNativePromise(value) {
  if (!isPromise(value) || isProxy(value) || objectGetPrototypeOf(value) !== promiseProto) return false;
  if (objectGetOwnPropertyDescriptor(value, 'then')) return false;
  pinPromiseCtor(value);
  const ownCtor = objectGetOwnPropertyDescriptor(value, 'constructor');
  if (ownCtor) return isDataDesc(ownCtor) && ownCtor.value === NativePromise;
  const protoCtor = objectGetOwnPropertyDescriptor(promiseProto, 'constructor');
  return isDataDesc(protoCtor) && protoCtor.value === NativePromise;
}

export function assertNotProxyOrThenable(value) {
  if ((typeof value === 'object' && value !== null) || typeof value === 'function') {
    assertOk(!isProxy(value), 'unexpected Proxy value');
    assertOk(!hasThenableProperty(value), 'unexpected non-Promise thenable');
  }
}

export function prepareSafeAwait(value) {
  if (isPromise(value)) {
    assertOk(isSafeNativePromise(value), 'expected a safe native promise');
    return value;
  }
  assertNotProxyOrThenable(value);
  return value;
}

export function sleepMs(ms) {
  assertOk(numberIsSafeInteger(ms) && ms >= 0, 'sleep duration must be a non-negative safe integer');
  return pinPromiseCtor(new NativePromise(resolvePromise => {
    nativeSetTimeout(resolvePromise, ms);
  }));
}

export function toNullProtoJsonTree(value, depth = 0) {
  assertOk(depth <= 64, 'JSON nesting depth exceeded');
  assertOk(typeof value !== 'bigint', 'JSON value must not be BigInt');
  if (value === null || typeof value !== 'object') return value;
  assertOk(!isProxy(value), 'JSON value must not be a Proxy');
  if (arrayIsArray(value)) {
    const arr = [];
    for (let i = 0; i < value.length; i++) {
      const desc = objectGetOwnPropertyDescriptor(value, i);
      assertOk(isDataDesc(desc), 'JSON array element must be own data');
      def(arr, i, toNullProtoJsonTree(desc.value, depth + 1));
    }
    const toJsonDesc = objectCreate(null);
    toJsonDesc.value = undefined;
    toJsonDesc.writable = true;
    toJsonDesc.enumerable = false;
    toJsonDesc.configurable = true;
    objectDefineProperty(arr, 'toJSON', toJsonDesc);
    return arr;
  }
  assertOk(isPlainNonProxy(value), 'JSON object must be a non-Proxy plain object');
  const out = objectCreate(null);
  const keys = reflectOwnKeys(value);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (typeof k !== 'string') continue;
    const desc = objectGetOwnPropertyDescriptor(value, k);
    if (!desc || !desc.enumerable) continue;
    assertOk(isDataDesc(desc), 'JSON object property must be data');
    assertOk(k !== 'toJSON' || typeof desc.value !== 'function', 'JSON object must not define callable toJSON');
    if (desc.value !== undefined) out[k] = toNullProtoJsonTree(desc.value, depth + 1);
  }
  return out;
}

export function stringifySafe(value) {
  return jsonStringify(toNullProtoJsonTree(value));
}

export function buildPortableBackupFixture(envelope, sha256Fn) {
  assertOk(isPlainNonProxy(envelope), 'backup envelope must be a non-Proxy plain object');
  assertOk(typeof sha256Fn === 'function' && !isProxy(sha256Fn), 'sha256Fn must be a non-Proxy function');
  const cleanEnvelope = toNullProtoJsonTree(envelope);
  const checksum = sha256Fn(jsonStringify(cleanEnvelope));
  assertOk(typeof checksum === 'string' && regExpExec(HEX64_RE, checksum) !== null, 'backup checksum must be 64-hex');
  const backupObject = objectCreate(null);
  backupObject.format = 'p2p-offramp-backup';
  backupObject.version = 1;
  backupObject.envelope = cleanEnvelope;
  backupObject.checksum = checksum;
  const out = objectCreate(null);
  out.checksum = checksum;
  out.backup = bufferFrom(jsonStringify(backupObject));
  out.differentBackup = bufferFrom(jsonStringify(backupObject, null, 2));
  return out;
}

export function readRegularFileNoFollow(filePath) {
  assertOk(typeof filePath === 'string' && filePath.length > 0 && stringIndexOf(filePath, '\0') === -1, 'filePath must be a non-empty string without NUL bytes');
  const fd = openSync(filePath, FS_O_RDONLY | FS_O_NOFOLLOW | FS_O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    const mode = ownData(st, 'mode');
    const size = ownData(st, 'size');
    assertOk(numberIsSafeInteger(mode) && (mode & FS_S_IFMT) === FS_S_IFREG, 'target must be a regular file');
    assertOk(numberIsSafeInteger(size) && size >= 0 && size <= 16_777_216, 'file size out of bounds');
    const buf = bufferAlloc(size);
    let offset = 0;
    while (offset < size) {
      const n = readSync(fd, buf, offset, size - offset, null);
      assertOk(numberIsSafeInteger(n) && n >= 0 && n <= size - offset, 'invalid read count');
      if (n === 0) break;
      offset += n;
    }
    return offset === size ? buf : bufferSubarray(buf, 0, offset);
  } finally {
    closeSync(fd);
  }
}

export function decodeCanonicalSolanaWire(rawBase64, requireUnsigned) {
  assertOk(typeof requireUnsigned === 'boolean', 'requireUnsigned must be a boolean');
  assertOk(
    typeof rawBase64 === 'string' && rawBase64.length > 0 && rawBase64.length <= MAX_SOLANA_WIRE_B64 &&
    regExpExec(STRICT_BASE64_RE, rawBase64) !== null,
    'Solana wire transaction must be canonical base64 within 1232-byte limit',
  );
  const wire = bufferFrom(rawBase64, 'base64');
  const byteLen = typedArrayByteLengthGet(wire);
  assertOk(byteLen > 65 && byteLen <= MAX_SOLANA_WIRE_BYTES, 'Solana wire transaction length out of bounds');
  assertEqual(bufferToString(wire, 'base64'), rawBase64, 'Solana wire base64 is non-canonical');
  assertEqual(wire[0], 1, 'Solana wire transaction must carry exactly 1 signature slot');
  if (requireUnsigned) {
    for (let i = 1; i < 65; i++) assertEqual(wire[i], 0, 'unsigned transaction signature slot must be zeroed');
  }
  const sigBytes = bufferSubarray(wire, 1, 65);
  const messageBytes = bufferSubarray(wire, 65);
  const parsed = objectCreate(null);
  parsed.wire = wire;
  parsed.sigBytes = sigBytes;
  parsed.messageBytes = messageBytes;
  parsed.messageBase64 = bufferToString(messageBytes, 'base64');
  return parsed;
}
