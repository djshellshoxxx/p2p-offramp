/** Development-only upstream relay process. No download, public listener, identity or app wiring. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { spawn, execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { isAbsolute } from 'node:path';
import { types } from 'node:util';
import { setTimeout as pause } from 'node:timers/promises';

const NativeAssertionError = assert.AssertionError;
const NativeError = Error;
const NativePromise = Promise;
const NativeString = String;
const NativeUint8Array = Uint8Array;
const promiseProto = Promise.prototype;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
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
const dateNow = Date.now.bind(Date);
const jsonParse = JSON.parse;
const stringIndexOf = Function.prototype.call.bind(String.prototype.indexOf);
const stringToLowerCase = Function.prototype.call.bind(String.prototype.toLowerCase);
const stringTrim = Function.prototype.call.bind(String.prototype.trim);
const regExpExec = Function.prototype.call.bind(RegExp.prototype.exec);
const typedArrayBufferGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(objectGetPrototypeOf(NativeUint8Array.prototype), 'buffer').get);
const nativeFetch = globalThis.fetch;
const AbortSignalTimeout = AbortSignal.timeout.bind(AbortSignal);
const isProxy = types.isProxy;
const isPromise = types.isPromise;
const HEX64_RE = /^[0-9a-f]{64}$/;
const START_OPTIONS_ALLOWED = objectCreate(null);
START_OPTIONS_ALLOWED.auth = true;
START_OPTIONS_ALLOWED.eagerAuth = true;
START_OPTIONS_ALLOWED.binary = true;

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

function ownData(obj, key) {
  const desc = objectGetOwnPropertyDescriptor(obj, key);
  return isDataDesc(desc) ? desc.value : undefined;
}

function deepFreeze(value) {
  if (typeof value !== 'object' || value === null) return value;
  if (arrayIsArray(value)) {
    for (let i = 0; i < value.length; i++) deepFreeze(ownData(value, i));
  } else {
    const keys = reflectOwnKeys(value);
    for (let i = 0; i < keys.length; i++) deepFreeze(ownData(value, keys[i]));
  }
  return objectFreeze(value);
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

const rawPin = jsonParse(await readFile(new URL('../fixtures/nostr-relay/nak.json', import.meta.url), 'utf8'));
assertOk(isPlainNonProxy(rawPin), 'nak pin must be a plain object');
const rawBinaryPin = ownData(rawPin, 'binary');
assertOk(isPlainNonProxy(rawBinaryPin), 'nak binary pin must be a plain object');
const PIN_VERSION = ownData(rawPin, 'version');
const PIN_SOURCE = ownData(rawPin, 'source');
const PIN_PLATFORM = ownData(rawBinaryPin, 'platform');
const PIN_ARCH = ownData(rawBinaryPin, 'arch');
const PIN_SHA256 = ownData(rawBinaryPin, 'sha256');
assertOk(typeof PIN_VERSION === 'string' && PIN_VERSION.length > 0, 'invalid nak pin version');
assertOk(typeof PIN_SOURCE === 'string' && PIN_SOURCE.length > 0, 'invalid nak pin source');
assertOk(typeof PIN_PLATFORM === 'string' && PIN_PLATFORM.length > 0, 'invalid nak pin platform');
assertOk(typeof PIN_ARCH === 'string' && PIN_ARCH.length > 0, 'invalid nak pin arch');
assertOk(typeof PIN_SHA256 === 'string' && regExpExec(HEX64_RE, PIN_SHA256) !== null, 'invalid nak pin sha256');

export const NAK_PIN = deepFreeze(rawPin);

function buildSanitizedEnv() {
  const env = objectCreate(null);
  const src = process.env;
  if (typeof src !== 'object' || src === null || isProxy(src)) return env;
  const keys = reflectOwnKeys(src);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (typeof key !== 'string') continue;
    if (stringToLowerCase(key) === 'nostr_secret_key') continue;
    const desc = objectGetOwnPropertyDescriptor(src, key);
    if (isDataDesc(desc) && desc.enumerable && typeof desc.value === 'string') {
      def(env, key, desc.value);
    }
  }
  return env;
}

function runVersionCheck(binary, env) {
  return pinPromiseCtor(new NativePromise((resolve, reject) => {
    const opts = objectCreate(null);
    opts.env = env;
    opts.timeout = 5_000;
    opts.maxBuffer = 4096;
    opts.shell = false;
    const args = [];
    def(args, 0, '--version');
    execFile(binary, args, opts, (error, stdout) => {
      if (error) reject(error);
      else resolve(typeof stdout === 'string' ? stdout : '');
    });
  }));
}

export function verifyNak(binary = undefined) {
  return pinPromiseCtor((async () => {
    assertEqual(process.platform, PIN_PLATFORM, 'The recorded native relay binary is Linux only');
    assertEqual(process.arch, PIN_ARCH, 'The recorded native relay binary is x64 only');
    let candidate = binary;
    if (candidate === undefined) {
      const env = process.env;
      candidate = typeof env === 'object' && env !== null && !isProxy(env) ? ownData(env, 'P2P_NAK') : undefined;
    }
    assertOk(typeof candidate === 'string' && candidate.length > 0 && stringIndexOf(candidate, '\0') === -1 && isAbsolute(candidate),
      'Set P2P_NAK to the absolute path of the pinned nak binary');

    const openFlags = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
    const fd = openSync(candidate, openFlags);
    try {
      const info = fstatSync(fd);
      assertOk(info.isFile(), 'P2P_NAK must name a regular file');
      assertOk((info.mode & 0o002) === 0, 'P2P_NAK must not be world-writable');
      const digest = createHash('sha256');
      const chunk = new NativeUint8Array(65536);
      for (;;) {
        const bytesRead = readSync(fd, chunk, 0, 65536, null);
        assertOk(numberIsSafeInteger(bytesRead) && bytesRead >= 0 && bytesRead <= 65536, 'invalid read count');
        if (bytesRead === 0) break;
        const slice = bytesRead === 65536 ? chunk : new NativeUint8Array(typedArrayBufferGet(chunk), 0, bytesRead);
        digest.update(slice);
      }
      assertEqual(digest.digest('hex'), PIN_SHA256, 'Native relay binary does not match the release digest');
    } finally {
      closeSync(fd);
    }

    const versionStdout = await runVersionCheck(candidate, buildSanitizedEnv());
    assertEqual(stringTrim(versionStdout), `nak version ${PIN_VERSION}`);
    return candidate;
  })());
}

function vacantPort() {
  return pinPromiseCtor(new NativePromise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? ownData(address, 'port') : null;
      server.close(error => {
        if (error) reject(error);
        else if (!numberIsSafeInteger(port) || port <= 0 || port > 65535) reject(new NativeError('Invalid loopback port'));
        else resolve(port);
      });
    });
  }));
}

function exited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForExit(child, timeoutMs) {
  return pinPromiseCtor((async () => {
    const deadline = dateNow() + timeoutMs;
    while (!exited(child) && dateNow() < deadline) {
      const p = pinPromiseCtor(pause(20));
      assertOk(isSafeNativePromise(p), 'pause must return native promise');
      await p;
    }
    return exited(child);
  })());
}

export function startNak(options = undefined) {
  return pinPromiseCtor((async () => {
    let auth = false;
    let eagerAuth = false;
    let binary = undefined;
    if (options !== undefined) {
      assertOk(isPlainNonProxy(options), 'startNak options must be a non-Proxy plain object');
      const keys = reflectOwnKeys(options);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        assertOk(typeof key === 'string' && START_OPTIONS_ALLOWED[key] === true, 'unexpected startNak option');
        const desc = objectGetOwnPropertyDescriptor(options, key);
        assertOk(isDataDesc(desc) && desc.enumerable, 'startNak option must be own enumerable data');
      }
      if (objectHasOwn(options, 'auth')) {
        const v = ownData(options, 'auth');
        if (v !== undefined) {
          assertOk(typeof v === 'boolean', 'startNak auth must be a boolean');
          auth = v;
        }
      }
      if (objectHasOwn(options, 'eagerAuth')) {
        const v = ownData(options, 'eagerAuth');
        if (v !== undefined) {
          assertOk(typeof v === 'boolean', 'startNak eagerAuth must be a boolean');
          eagerAuth = v;
        }
      }
      if (objectHasOwn(options, 'binary')) {
        const v = ownData(options, 'binary');
        if (v !== undefined) {
          assertOk(typeof v === 'string', 'startNak binary must be a string');
          binary = v;
        }
      }
    }

    const executable = await verifyNak(binary);
    const port = await vacantPort();
    const args = [];
    let argIdx = 0;
    def(args, argIdx++, 'serve');
    def(args, argIdx++, '--hostname');
    def(args, argIdx++, '127.0.0.1');
    def(args, argIdx++, '--port');
    def(args, argIdx++, NativeString(port));
    if (auth) def(args, argIdx++, '--auth');
    if (eagerAuth) def(args, argIdx++, '--eager-auth');

    // The relay does not sign. Do not inherit a user's optional nak signing identity.
    const env = buildSanitizedEnv();
    const spawnOpts = objectCreate(null);
    spawnOpts.env = env;
    spawnOpts.shell = false;
    const stdio = [];
    def(stdio, 0, 'ignore');
    def(stdio, 1, 'pipe');
    def(stdio, 2, 'pipe');
    spawnOpts.stdio = stdio;
    const child = spawn(executable, args, spawnOpts);
    let spawnError = false;
    child.once('error', () => { spawnError = true; });
    // Drain upstream diagnostic output without retaining event bodies or secret material.
    child.stdout.resume();
    child.stderr.resume();

    let closing = null;
    const close = () => {
      if (closing === null) {
        closing = pinPromiseCtor((async () => {
          if (spawnError || exited(child)) return;
          child.kill('SIGTERM');
          if (!(await waitForExit(child, 2_000))) {
            child.kill('SIGKILL');
            assertOk(await waitForExit(child, 2_000), 'Owned native relay did not exit');
          }
        })());
      }
      return closing;
    };

    const httpUrl = `http://127.0.0.1:${port}/`;
    try {
      const deadline = dateNow() + 8_000;
      while (dateNow() < deadline) {
        assertOk(!spawnError && !exited(child), 'Owned native relay exited during startup');
        try {
          const headers = objectCreate(null);
          headers.Accept = 'application/nostr+json';
          const fetchOpts = objectCreate(null);
          fetchOpts.headers = headers;
          fetchOpts.signal = AbortSignalTimeout(300);
          const fetchPromise = pinPromiseCtor(nativeFetch(httpUrl, fetchOpts));
          assertOk(isSafeNativePromise(fetchPromise), 'fetch must return native promise');
          const response = await fetchPromise;
          assertOk(response && response.ok === true, 'relay NIP-11 probe failed');
          const textPromise = pinPromiseCtor(response.text());
          assertOk(isSafeNativePromise(textPromise), 'response.text must return native promise');
          const rawText = await textPromise;
          const info = jsonParse(rawText);
          assertOk(isPlainNonProxy(info), 'relay NIP-11 info must be a plain object');
          assertEqual(ownData(info, 'name'), 'nak serve');
          assertEqual(ownData(info, 'version'), PIN_VERSION);
          assertEqual(ownData(info, 'software'), PIN_SOURCE);
          // Refuse an occupied-port/stale-process result if our own child could not bind.
          const p = pinPromiseCtor(pause(30));
          assertOk(isSafeNativePromise(p), 'pause must return native promise');
          await p;
          assertOk(!spawnError && !exited(child), 'Owned native relay is not the responding process');
          const out = {};
          def(out, 'wsUrl', `ws://127.0.0.1:${port}/`);
          def(out, 'info', deepFreeze(info));
          def(out, 'close', close);
          shieldNonThenable(out);
          return objectFreeze(out);
        } catch { /* Startup is bounded; no alternative host or relay is tried. */ }
        const p = pinPromiseCtor(pause(30));
        assertOk(isSafeNativePromise(p), 'pause must return native promise');
        await p;
      }
      throw new NativeError('Pinned native relay did not become ready on its owned loopback port');
    } catch (error) {
      await close();
      throw error;
    }
  })());
}
