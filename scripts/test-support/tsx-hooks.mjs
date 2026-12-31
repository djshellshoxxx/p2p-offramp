import { transformWithOxc } from 'vite';
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from 'node:fs';
import { fileURLToPath as fileURLToPathImport } from 'node:url';
import { types as utilTypes } from 'node:util';

const MAX_TSX_BYTES = 16 * 1024 * 1024;

const NativeError = Error;
const NativePromise = Promise;
const NativeBigInt = BigInt;
const NativeTextDecoder = TextDecoder;
const bufferAllocUnsafe = Buffer.allocUnsafe;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectIsExtensible = Object.isExtensible;
const objectPrototype = Object.prototype;
const reflectDeleteProperty = Reflect.deleteProperty;
const promiseThen = Promise.prototype.then;
const stringStartsWith = String.prototype.startsWith;
const stringEndsWith = String.prototype.endsWith;
const stringIndexOf = String.prototype.indexOf;
const textDecode = NativeTextDecoder.prototype.decode;
const fnCall = Function.prototype.call.bind(Function.prototype.call);
const isProxy = utilTypes.isProxy;
const isNativePromise = utilTypes.isPromise;

const oxcTransform = transformWithOxc;
const urlToPath = fileURLToPathImport;
const fsOpenSync = openSync;
const fsFstatSync = fstatSync;
const fsReadSync = readSync;
const fsCloseSync = closeSync;

const O_RDONLY = fsConstants.O_RDONLY;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fsConstants.O_NONBLOCK ?? 0;
const S_IFMT_BIG = NativeBigInt(fsConstants.S_IFMT);
const S_IFREG_BIG = NativeBigInt(fsConstants.S_IFREG);
const STAT_OPTS = objectCreate(null);
STAT_OPTS.bigint = true;

const strictUtf8 = new NativeTextDecoder('utf-8', { __proto__: null, fatal: true, ignoreBOM: true });

function defData(target, key, value) {
  objectDefineProperty(target, key, {
    __proto__: null,
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  return target;
}

function pinByteLength(buf, size) {
  objectDefineProperty(buf, 'byteLength', {
    __proto__: null,
    value: size,
    writable: false,
    enumerable: false,
    configurable: false,
  });
  return buf;
}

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

function shieldNonThenable(obj) {
  objectDefineProperty(obj, 'then', {
    __proto__: null,
    value: undefined,
    writable: false,
    enumerable: false,
    configurable: false,
  });
  return obj;
}

function hasObjectProtoThen() {
  return objectGetOwnPropertyDescriptor(objectPrototype, 'then') !== undefined;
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
    onErr(new NativeError('TSX_HOOK_INVALID_PROMISE'));
    return;
  }
  if (!objectIsExtensible(promise)) {
    onErr(new NativeError('TSX_HOOK_INVALID_PROMISE'));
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
      onErr(new NativeError('TSX_HOOK_INVALID_PROMISE'));
      return;
    }
    observeNativePromise(value, onOk, onErr);
    return;
  }
  onOk(value);
}

function readRegularUtf8NoFollow(filePath) {
  const fd = fsOpenSync(filePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const pre = fsFstatSync(fd, STAT_OPTS);
    if ((pre.mode & S_IFMT_BIG) !== S_IFREG_BIG) throw new NativeError('TSX_HOOK_NOT_REGULAR_FILE');
    if (pre.size < 0n || pre.size > NativeBigInt(MAX_TSX_BYTES)) throw new NativeError('TSX_HOOK_FILE_TOO_LARGE');
    const size = Number(pre.size);
    const buf = pinByteLength(bufferAllocUnsafe(size), size);
    let offset = 0;
    while (offset < size) {
      const n = fsReadSync(fd, buf, offset, size - offset, null);
      if (n <= 0) throw new NativeError('TSX_HOOK_SHORT_READ');
      offset += n;
    }
    const probe = pinByteLength(bufferAllocUnsafe(1), 1);
    if (fsReadSync(fd, probe, 0, 1, null) !== 0) throw new NativeError('TSX_HOOK_FILE_GREW');
    const post = fsFstatSync(fd, STAT_OPTS);
    if (post.dev !== pre.dev || post.ino !== pre.ino || post.size !== pre.size) {
      throw new NativeError('TSX_HOOK_FILE_CHANGED');
    }
    return fnCall(textDecode, strictUtf8, buf);
  } finally {
    fsCloseSync(fd);
  }
}

export function load(url, context, next) {
  return pinPromiseCtor(new NativePromise((resolve, reject) => {
    try {
      if (typeof url !== 'string') {
        reject(new NativeError('TSX_HOOK_INVALID_URL'));
        return;
      }
      if (!fnCall(stringStartsWith, url, 'file:') || !fnCall(stringEndsWith, url, '.tsx')) {
        if (typeof next !== 'function' || isProxy(next)) {
          reject(new NativeError('TSX_HOOK_INVALID_NEXT'));
          return;
        }
        observeOutcome(next(url, context), resolve, reject);
        return;
      }
      const filePath = urlToPath(url);
      if (typeof filePath !== 'string' || filePath.length === 0 || fnCall(stringIndexOf, filePath, '\0') !== -1) {
        reject(new NativeError('TSX_HOOK_INVALID_PATH'));
        return;
      }
      const source = readRegularUtf8NoFollow(filePath);
      const jsx = {};
      defData(jsx, 'runtime', 'automatic');
      const opts = {};
      defData(opts, 'lang', 'tsx');
      defData(opts, 'jsx', jsx);

      if (hasObjectProtoThen()) {
        reject(new NativeError('TSX_HOOK_OBJECT_PROTO_THEN'));
        return;
      }
      observeOutcome(
        oxcTransform(source, filePath, opts),
        out => {
          try {
            if (out === null || typeof out !== 'object' || isProxy(out)) {
              reject(new NativeError('TSX_HOOK_INVALID_OUTPUT'));
              return;
            }
            const codeDesc = objectGetOwnPropertyDescriptor(out, 'code');
            if (codeDesc === undefined || objectGetOwnPropertyDescriptor(codeDesc, 'value') === undefined || typeof codeDesc.value !== 'string') {
              reject(new NativeError('TSX_HOOK_INVALID_OUTPUT'));
              return;
            }
            const res = {};
            defData(res, 'format', 'module');
            defData(res, 'source', codeDesc.value);
            defData(res, 'shortCircuit', true);
            resolve(shieldNonThenable(res));
          } catch (err) {
            reject(err);
          }
        },
        reject,
      );
    } catch (err) {
      reject(err);
    }
  }));
}
