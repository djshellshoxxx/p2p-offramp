/**
 * TEST ONLY. Runs one scenario module in a fresh Node module graph in which apps/web/src/testnet/sepolia-network.ts
 * reads SEPOLIA_RELEASE_KEY_ID as an ephemeral fixture keyId, so the ordinary, override-free code paths (the testnet
 * build loader, the app runtime source, sepolia:verify and buildConfiguredEvmRecovery) can be exercised under a
 * test-only pin (D3 acceptance check 2). Production code has no pin seam and never loads this file; the committed
 * source pin stays null. It replaces the pin literal (null, or a 64-hex owner pin once one is committed) and refuses to
 * run if that declaration cannot be found.
 *
 *   node --import ./scripts/test-support/register-tsx.mjs scripts/test-support/with-test-sepolia-pin.mjs <keyId> <scenario.mjs> <input.json>
 *
 * Prints the scenario's JSON result on stdout.
 */
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { resolve as pathResolveImport } from 'node:path';
import { pathToFileURL as pathToFileURLImport } from 'node:url';
import { types as utilTypes } from 'node:util';

const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const MAX_PROTO_DEPTH = 32;
const PIN_PREFIX = 'export const SEPOLIA_RELEASE_KEY_ID';

const NativeError = Error;
const NativePromise = Promise;
const NativeBigInt = BigInt;
const NativeNumber = Number;
const NativeSet = Set;
const NativeURL = URL;
const NativeTextDecoder = TextDecoder;
const bufferAllocUnsafe = Buffer.allocUnsafe;
const arrayBufferIsView = ArrayBuffer.isView;
const arrayIsArray = Array.isArray;
const numberIsFinite = NativeNumber.isFinite;
const jsonParse = JSON.parse;
const jsonStringify = JSON.stringify;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectIsExtensible = Object.isExtensible;
const objectPrototype = Object.prototype;
const reflectDeleteProperty = Reflect.deleteProperty;
const reflectOwnKeys = Reflect.ownKeys;
const promiseThen = Promise.prototype.then;
const setAdd = Set.prototype.add;
const setDelete = Set.prototype.delete;
const setHas = Set.prototype.has;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringIndexOf = String.prototype.indexOf;
const stringSlice = String.prototype.slice;
const textDecode = NativeTextDecoder.prototype.decode;
const fnCall = Function.prototype.call.bind(Function.prototype.call);
const isProxy = utilTypes.isProxy;
const isNativePromise = utilTypes.isPromise;
const isArrayBuffer = utilTypes.isAnyArrayBuffer;
const isModuleNamespaceObject = utilTypes.isModuleNamespaceObject;

const fsOpenSync = openSync;
const fsFstatSync = fstatSync;
const fsReadSync = readSync;
const fsCloseSync = closeSync;
const registerModuleHooks = registerHooks;
const pathResolve = pathResolveImport;
const toFileURL = pathToFileURLImport;
const stdoutObj = process.stdout;
const stdoutWrite = stdoutObj.write;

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

function assertNoObjectProtoThen() {
  if (objectGetOwnPropertyDescriptor(objectPrototype, 'then') !== undefined) {
    throw new NativeError('TEST_PIN_OBJECT_PROTO_THEN');
  }
}

function assertNoInheritedThen(obj) {
  let proto = objectGetPrototypeOf(obj);
  for (let depth = 0; depth < MAX_PROTO_DEPTH; depth++) {
    if (proto === null) return;
    if (isProxy(proto)) throw new NativeError('TEST_PIN_INVALID_RESULT');
    if (objectGetOwnPropertyDescriptor(proto, 'then') !== undefined) {
      throw new NativeError('TEST_PIN_OBJECT_PROTO_THEN');
    }
    proto = objectGetPrototypeOf(proto);
  }
  throw new NativeError('TEST_PIN_INVALID_RESULT');
}

function safeInvoke(fn, arg, fallbackErr) {
  try {
    fn(arg);
  } catch (err) {
    if (fallbackErr !== null) {
      try { fallbackErr(err); } catch { /* swallow secondary handler error */ }
    }
  }
}

async function awaitPinnedPromise(promise, safeOk, safeErr) {
  let value;
  try {
    value = await promise;
  } catch (err) {
    safeErr(err);
    return;
  }
  safeOk(value);
}

function observeNativePromise(promise, onOk, onErr) {
  const safeErr = err => safeInvoke(onErr, err, null);
  const safeOk = val => safeInvoke(onOk, val, safeErr);

  const ownCtor = objectGetOwnPropertyDescriptor(promise, 'constructor');
  if (ownCtor !== undefined) {
    if (objectGetOwnPropertyDescriptor(ownCtor, 'value') !== undefined && ownCtor.value === NativePromise) {
      awaitPinnedPromise(promise, safeOk, safeErr);
      return;
    }
    safeErr(new NativeError('TEST_PIN_INVALID_PROMISE'));
    return;
  }
  if (!objectIsExtensible(promise)) {
    safeErr(new NativeError('TEST_PIN_INVALID_PROMISE'));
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
    fnCall(promiseThen, promise, safeOk, safeErr);
  } finally {
    reflectDeleteProperty(promise, 'constructor');
  }
}

function safeAwait(value) {
  return pinPromiseCtor(new NativePromise((resolve, reject) => {
    const finishOk = resolved => {
      try {
        assertNoObjectProtoThen();
        if (resolved !== null && (typeof resolved === 'object' || typeof resolved === 'function')) {
          if (isProxy(resolved)) {
            reject(new NativeError('TEST_PIN_INVALID_RESULT'));
            return;
          }
          const thenDesc = objectGetOwnPropertyDescriptor(resolved, 'then');
          if (thenDesc !== undefined) {
            if (objectGetOwnPropertyDescriptor(thenDesc, 'value') === undefined || thenDesc.value !== undefined) {
              reject(new NativeError('TEST_PIN_INVALID_RESULT'));
              return;
            }
          } else {
            assertNoInheritedThen(resolved);
          }
        }
        resolve(resolved);
      } catch (err) {
        reject(err);
      }
    };
    try {
      assertNoObjectProtoThen();
      if (isNativePromise(value)) {
        if (isProxy(value)) {
          reject(new NativeError('TEST_PIN_INVALID_PROMISE'));
          return;
        }
        observeNativePromise(value, finishOk, reject);
        return;
      }
      finishOk(value);
    } catch (err) {
      reject(err);
    }
  }));
}

function isLowerHex64(value) {
  if (typeof value !== 'string' || value.length !== 64) return false;
  for (let i = 0; i < 64; i++) {
    const c = fnCall(stringCharCodeAt, value, i);
    const isDigit = c >= 48 && c <= 57;
    const isLower = c >= 97 && c <= 102;
    if (!isDigit && !isLower) return false;
  }
  return true;
}

function isValidPathArg(value) {
  return typeof value === 'string' && value.length > 0 && fnCall(stringIndexOf, value, '\0') === -1;
}

function assertRegularFileNoFollow(filePath) {
  const fd = fsOpenSync(filePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const st = fsFstatSync(fd, STAT_OPTS);
    if ((st.mode & S_IFMT_BIG) !== S_IFREG_BIG) throw new NativeError('TEST_PIN_NOT_REGULAR_FILE');
  } finally {
    fsCloseSync(fd);
  }
}

function readRegularUtf8NoFollow(filePath, maxBytes) {
  const fd = fsOpenSync(filePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const pre = fsFstatSync(fd, STAT_OPTS);
    if ((pre.mode & S_IFMT_BIG) !== S_IFREG_BIG) throw new NativeError('TEST_PIN_NOT_REGULAR_FILE');
    if (pre.size < 0n || pre.size > NativeBigInt(maxBytes)) throw new NativeError('TEST_PIN_FILE_TOO_LARGE');
    const size = NativeNumber(pre.size);
    const buf = pinByteLength(bufferAllocUnsafe(size), size);
    let offset = 0;
    while (offset < size) {
      const n = fsReadSync(fd, buf, offset, size - offset, null);
      if (n <= 0) throw new NativeError('TEST_PIN_SHORT_READ');
      offset += n;
    }
    const probe = pinByteLength(bufferAllocUnsafe(1), 1);
    if (fsReadSync(fd, probe, 0, 1, null) !== 0) throw new NativeError('TEST_PIN_FILE_GREW');
    const post = fsFstatSync(fd, STAT_OPTS);
    if (post.dev !== pre.dev || post.ino !== pre.ino || post.size !== pre.size) {
      throw new NativeError('TEST_PIN_FILE_CHANGED');
    }
    return fnCall(textDecode, strictUtf8, buf);
  } finally {
    fsCloseSync(fd);
  }
}

function isWs(c) {
  return c === 32 || c === 9 || c === 10 || c === 13;
}

function skipWs(text, pos) {
  const len = text.length;
  while (pos < len && isWs(fnCall(stringCharCodeAt, text, pos))) pos++;
  return pos;
}

function matchLiteral(text, pos, lit) {
  const len = lit.length;
  if (pos + len > text.length) return -1;
  for (let i = 0; i < len; i++) {
    if (fnCall(stringCharCodeAt, text, pos + i) !== fnCall(stringCharCodeAt, lit, i)) return -1;
  }
  return pos + len;
}

function parsePinDeclaration(text, startPos) {
  let pos = startPos + PIN_PREFIX.length;
  const afterWs = skipWs(text, pos);
  if (afterWs < text.length && fnCall(stringCharCodeAt, text, afterWs) === 58) { // ':'
    pos = skipWs(text, afterWs + 1);
    pos = matchLiteral(text, pos, 'string');
    if (pos === -1) return null;
    pos = skipWs(text, pos);
    if (pos >= text.length || fnCall(stringCharCodeAt, text, pos) !== 124) return null; // '|'
    pos = skipWs(text, pos + 1);
    pos = matchLiteral(text, pos, 'null');
    if (pos === -1) return null;
  }
  pos = skipWs(text, pos);
  if (pos >= text.length || fnCall(stringCharCodeAt, text, pos) !== 61) return null; // '='
  pos = skipWs(text, pos + 1);
  const valStart = pos;
  const nullEnd = matchLiteral(text, pos, 'null');
  let valEnd = -1;
  if (nullEnd !== -1) {
    valEnd = nullEnd;
  } else if (pos + 66 <= text.length) {
    const q = fnCall(stringCharCodeAt, text, pos);
    if ((q === 39 || q === 34) && fnCall(stringCharCodeAt, text, pos + 65) === q) {
      const hex = fnCall(stringSlice, text, pos + 1, pos + 65);
      if (isLowerHex64(hex)) valEnd = pos + 66;
    }
  }
  if (valEnd === -1) return null;
  if (valEnd >= text.length || fnCall(stringCharCodeAt, text, valEnd) !== 59) return null; // ';'
  return { __proto__: null, valStart, valEnd, declEnd: valEnd + 1 };
}

function replacePinLiteral(text, pin) {
  let found = null;
  let searchFrom = 0;
  while (searchFrom <= text.length) {
    const idx = fnCall(stringIndexOf, text, PIN_PREFIX, searchFrom);
    if (idx === -1) break;
    const parsed = parsePinDeclaration(text, idx);
    if (parsed !== null) {
      if (found !== null) throw new NativeError('TEST_PIN_SITE_AMBIGUOUS');
      found = parsed;
      searchFrom = parsed.declEnd;
    } else {
      searchFrom = idx + PIN_PREFIX.length;
    }
  }
  if (found === null) throw new NativeError('TEST_PIN_SITE_NOT_FOUND');
  return `${fnCall(stringSlice, text, 0, found.valStart)}"${pin}"${fnCall(stringSlice, text, found.valEnd)}`;
}

function toNullProtoJsonTree(value, seen, depth) {
  if (depth > 64) throw new NativeError('TEST_PIN_JSON_DEPTH');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return numberIsFinite(value) ? value : null;
  if (typeof value !== 'object') throw new NativeError('TEST_PIN_JSON_TYPE');
  if (isProxy(value)) throw new NativeError('TEST_PIN_JSON_PROXY');
  if (fnCall(setHas, seen, value)) throw new NativeError('TEST_PIN_JSON_CYCLE');
  fnCall(setAdd, seen, value);
  try {
    if (arrayIsArray(value)) {
      const out = [];
      objectDefineProperty(out, 'toJSON', {
        __proto__: null,
        value: undefined,
        writable: false,
        enumerable: false,
        configurable: false,
      });
      const len = value.length;
      for (let i = 0; i < len; i++) {
        const desc = objectGetOwnPropertyDescriptor(value, i);
        if (desc === undefined) {
          defData(out, i, null);
          continue;
        }
        if (objectGetOwnPropertyDescriptor(desc, 'value') === undefined) throw new NativeError('TEST_PIN_JSON_ACCESSOR');
        defData(out, i, desc.value === undefined ? null : toNullProtoJsonTree(desc.value, seen, depth + 1));
      }
      return out;
    }
    const proto = objectGetPrototypeOf(value);
    if (proto !== null && proto !== objectPrototype) throw new NativeError('TEST_PIN_JSON_PROTO');
    const out = objectCreate(null);
    const keys = reflectOwnKeys(value);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (typeof k !== 'string') continue;
      const desc = objectGetOwnPropertyDescriptor(value, k);
      if (desc === undefined || !desc.enumerable) continue;
      if (objectGetOwnPropertyDescriptor(desc, 'value') === undefined) throw new NativeError('TEST_PIN_JSON_ACCESSOR');
      if (desc.value === undefined) continue;
      defData(out, k, toNullProtoJsonTree(desc.value, seen, depth + 1));
    }
    return out;
  } finally {
    fnCall(setDelete, seen, value);
  }
}

const argv = process.argv;
if (!arrayIsArray(argv) || argv.length !== 5) throw new NativeError('TEST_PIN_USAGE');
const pin = argv[2];
const scenario = argv[3];
const input = argv[4];
if (!isLowerHex64(pin) || !isValidPathArg(scenario) || !isValidPathArg(input)) {
  throw new NativeError('TEST_PIN_USAGE');
}

const resolvedScenario = pathResolve(scenario);
const resolvedInput = pathResolve(input);
assertRegularFileNoFollow(resolvedScenario);
const parsedInput = toNullProtoJsonTree(jsonParse(readRegularUtf8NoFollow(resolvedInput, MAX_INPUT_BYTES)), new NativeSet(), 0);

const target = new NativeURL('../../apps/web/src/testnet/sepolia-network.ts', import.meta.url).href;
let applied = 0;
const hooks = objectCreate(null);
hooks.load = function load(url, context, nextLoad) {
  const result = nextLoad(url, context);
  if (url !== target) return result;
  if (result === null || typeof result !== 'object' || isProxy(result)) {
    throw new NativeError('TEST_PIN_SITE_NOT_FOUND');
  }
  const srcDesc = objectGetOwnPropertyDescriptor(result, 'source');
  if (srcDesc === undefined || objectGetOwnPropertyDescriptor(srcDesc, 'value') === undefined) {
    throw new NativeError('TEST_PIN_SITE_NOT_FOUND');
  }
  const rawSource = srcDesc.value;
  if (isProxy(rawSource)) throw new NativeError('TEST_PIN_SITE_NOT_FOUND');
  let text;
  if (typeof rawSource === 'string') {
    text = rawSource;
  } else if (arrayBufferIsView(rawSource) || isArrayBuffer(rawSource)) {
    text = fnCall(textDecode, strictUtf8, rawSource);
  } else {
    throw new NativeError('TEST_PIN_SITE_NOT_FOUND');
  }
  const patched = replacePinLiteral(text, pin);
  applied++;
  const nextResult = objectCreate(null);
  const keys = reflectOwnKeys(result);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k === 'source') continue;
    const d = objectGetOwnPropertyDescriptor(result, k);
    if (d !== undefined && d.enumerable && objectGetOwnPropertyDescriptor(d, 'value') !== undefined) {
      defData(nextResult, k, d.value);
    }
  }
  defData(nextResult, 'source', patched);
  return nextResult;
};
registerModuleHooks(hooks);

assertNoObjectProtoThen();
const scenarioMod = await safeAwait(import(toFileURL(resolvedScenario).href));
if (!isModuleNamespaceObject(scenarioMod) || isProxy(scenarioMod)) {
  throw new NativeError('TEST_PIN_SCENARIO_INVALID');
}
const defaultDesc = objectGetOwnPropertyDescriptor(scenarioMod, 'default');
if (defaultDesc === undefined || objectGetOwnPropertyDescriptor(defaultDesc, 'value') === undefined || typeof defaultDesc.value !== 'function') {
  throw new NativeError('TEST_PIN_SCENARIO_INVALID');
}
const result = await safeAwait(defaultDesc.value(parsedInput));
const networkMod = await safeAwait(import(target));
if (!isModuleNamespaceObject(networkMod) || isProxy(networkMod)) {
  throw new NativeError('TEST_PIN_NOT_APPLIED');
}
const keyDesc = objectGetOwnPropertyDescriptor(networkMod, 'SEPOLIA_RELEASE_KEY_ID');
if (applied !== 1 || keyDesc === undefined || objectGetOwnPropertyDescriptor(keyDesc, 'value') === undefined || keyDesc.value !== pin) {
  throw new NativeError('TEST_PIN_NOT_APPLIED');
}
const safeOutput = toNullProtoJsonTree(result, new NativeSet(), 0);
fnCall(stdoutWrite, stdoutObj, `${jsonStringify(safeOutput)}\n`);
