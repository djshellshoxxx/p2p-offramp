/** External browser fixture only. The emitted app and both of its module Workers are always real. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { types } from 'node:util';
import { chromium } from 'playwright-core';
import { resolveChromiumPath } from './chromium-path.mjs';
import { buildWeb } from '../../apps/web/scripts/build.mjs';

const NativeAssertionError = assert.AssertionError;
const NativePromise = Promise;
const NativeURL = URL;
const NativeUint8Array = Uint8Array;
const NativeInt8Array = Int8Array;
const promiseProto = Promise.prototype;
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
const numberIsSafeInteger = Number.isSafeInteger;
const jsonParse = JSON.parse;
const jsonStringify = JSON.stringify;
const stringStartsWith = Function.prototype.call.bind(String.prototype.startsWith);
const stringEndsWith = Function.prototype.call.bind(String.prototype.endsWith);
const stringIndexOf = Function.prototype.call.bind(String.prototype.indexOf);
const stringSlice = Function.prototype.call.bind(String.prototype.slice);
const stringCharCodeAt = Function.prototype.call.bind(String.prototype.charCodeAt);
const regExpExec = Function.prototype.call.bind(RegExp.prototype.exec);
const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype);
const typedArrayBufferGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(typedArrayProto, 'buffer').get);
const typedArrayByteLengthGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength').get);
const bufferFrom = Buffer.from.bind(Buffer);
const bufferAlloc = Buffer.alloc.bind(Buffer);
const bufferSubarray = Function.prototype.call.bind(Buffer.prototype.subarray);
const urlOriginGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(NativeURL.prototype, 'origin').get);
const urlProtocolGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(NativeURL.prototype, 'protocol').get);
const urlHostnameGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(NativeURL.prototype, 'hostname').get);
const urlPathnameGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(NativeURL.prototype, 'pathname').get);
const urlSearchGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(NativeURL.prototype, 'search').get);
const urlHashGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(NativeURL.prototype, 'hash').get);
const hashProto = objectGetPrototypeOf(createHash('sha256'));
const hashUpdate = Function.prototype.call.bind(hashProto.update);
const hashDigest = Function.prototype.call.bind(hashProto.digest);
const utf8Encoder = new TextEncoder();
const utf8Encode = utf8Encoder.encode.bind(utf8Encoder);
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const utf8Decode = utf8Decoder.decode.bind(utf8Decoder);
const FS_O_RDONLY = fsConstants.O_RDONLY;
const FS_O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const FS_O_NONBLOCK = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;
const FS_S_IFMT = fsConstants.S_IFMT;
const FS_S_IFREG = fsConstants.S_IFREG;
const isProxy = types.isProxy;
const isPromise = types.isPromise;
const isUint8Array = types.isUint8Array;

const root = fileURLToPath(new URL('../../', import.meta.url));
const PREFIX = 'P2POFFRAMP:1:';
const MAX_QR_TEXT_LEN = 3085;
const HEX32_RE = /^[0-9a-f]{32}$/;
const ALLOWED_STATIC_EXT_RE = /\.(?:html|js|css|json)$/;
const DECODE_WORKER_RE = /(?:^|\/)decode\.worker-[A-Za-z0-9_-]+\.js$/;
const VAULT_WORKER_RE = /(?:^|\/)vault\.worker-[A-Za-z0-9_-]+\.js$/;
const BASE45_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
const BASE45_TABLE = new NativeInt8Array(128);
for (let i = 0; i < 128; i++) BASE45_TABLE[i] = -1;
for (let i = 0; i < BASE45_ALPHABET.length; i++) BASE45_TABLE[stringCharCodeAt(BASE45_ALPHABET, i)] = i;

const NO_QR_AUTH_OPTS = objectCreate(null);
NO_QR_AUTH_OPTS.expectedPrivateOperations = true;
NO_QR_AUTH_OPTS.allowTrustedActivity = true;

const BASELINE_PRIVATE_OPS = objectCreate(null);
BASELINE_PRIVATE_OPS.init = true;
BASELINE_PRIVATE_OPS.status = true;
BASELINE_PRIVATE_OPS.listProfiles = true;

const ACTIVITY_KEYS = ['generation', 'operation', 'requestId', 'version'];
const DECODE_KEYS = ['height', 'id', 'kind', 'pixels', 'width'];
const OBSERVED_ZERO_KEYS = ['wallet', 'fetch', 'sockets', 'beacon'];
const UNLOCK_LOCK_OPS = ['unlock', 'lock'];
const ONE_BYTE_32_B64U = bufferAlloc(32, 1).toString('base64url');
const RECORD_ID_01 = '01'.repeat(16);
const ACCOUNT_12 = `0x${'12'.repeat(20)}`;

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

function shieldNonThenable(obj) {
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

function getTrustedMethod(obj, key) {
  let cur = obj;
  while (cur !== null && cur !== objectPrototype) {
    if (isProxy(cur)) return undefined;
    const desc = objectGetOwnPropertyDescriptor(cur, key);
    if (desc) return isDataDesc(desc) && typeof desc.value === 'function' && !isProxy(desc.value) ? desc.value : undefined;
    cur = objectGetPrototypeOf(cur);
  }
  return undefined;
}

function pinPromiseCtor(p) {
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

function isSafeNativePromise(value) {
  if (!isPromise(value) || isProxy(value) || objectGetPrototypeOf(value) !== promiseProto) return false;
  if (objectGetOwnPropertyDescriptor(value, 'then')) return false;
  pinPromiseCtor(value);
  const ownCtor = objectGetOwnPropertyDescriptor(value, 'constructor');
  if (ownCtor) return isDataDesc(ownCtor) && ownCtor.value === NativePromise;
  const protoCtor = objectGetOwnPropertyDescriptor(promiseProto, 'constructor');
  return isDataDesc(protoCtor) && protoCtor.value === NativePromise;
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

function sortStringsInPlace(arr, len) {
  for (let i = 1; i < len; i++) {
    const cur = arr[i];
    let j = i - 1;
    while (j >= 0 && arr[j] > cur) {
      def(arr, j + 1, arr[j]);
      j--;
    }
    def(arr, j + 1, cur);
  }
}

function canonicalNullProto(value, depth = 0) {
  assertOk(depth <= 64, 'JSON nesting depth exceeded');
  assertOk(typeof value !== 'bigint', 'JSON value must not be BigInt');
  if (value === null || typeof value !== 'object') return value;
  assertOk(!isProxy(value), 'JSON value must not be a Proxy');
  if (arrayIsArray(value)) {
    const arr = [];
    for (let i = 0; i < value.length; i++) {
      const desc = objectGetOwnPropertyDescriptor(value, i);
      assertOk(isDataDesc(desc), 'JSON array element must be own data');
      def(arr, i, canonicalNullProto(desc.value, depth + 1));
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
  const rawKeys = reflectOwnKeys(value);
  const strKeys = [];
  let keyCount = 0;
  for (let i = 0; i < rawKeys.length; i++) {
    const k = rawKeys[i];
    if (typeof k !== 'string') continue;
    const desc = objectGetOwnPropertyDescriptor(value, k);
    if (!desc || !desc.enumerable) continue;
    assertOk(isDataDesc(desc), 'JSON object property must be data');
    assertOk(k !== 'toJSON' || typeof desc.value !== 'function', 'JSON object must not define callable toJSON');
    if (desc.value !== undefined) def(strKeys, keyCount++, k);
  }
  sortStringsInPlace(strKeys, keyCount);
  const out = objectCreate(null);
  for (let i = 0; i < keyCount; i++) {
    const k = strKeys[i];
    out[k] = canonicalNullProto(ownData(value, k), depth + 1);
  }
  return out;
}

function canonicalJson(value) {
  return jsonStringify(canonicalNullProto(value));
}

function assertStringArrayEqual(actual, expected, message) {
  assertOk(arrayIsArray(actual) && !isProxy(actual), message ?? 'expected an array');
  assertEqual(actual.length, expected.length, message ?? 'array length mismatch');
  for (let i = 0; i < expected.length; i++) {
    const desc = objectGetOwnPropertyDescriptor(actual, i);
    assertOk(isDataDesc(desc), message ?? 'array element must be own data');
    assertEqual(desc.value, expected[i], message ?? 'array element mismatch');
  }
}

function copyUint8Array(bytes) {
  assertOk(isUint8Array(bytes) && !isProxy(bytes), 'expected a non-Proxy Uint8Array');
  const len = typedArrayByteLengthGet(bytes);
  const copy = new NativeUint8Array(len);
  for (let i = 0; i < len; i++) copy[i] = bytes[i];
  return copy;
}

function readRegularFileNoFollow(filePath) {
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

export function sha256(bytes) {
  const h = createHash('sha256');
  if (typeof bytes === 'string') {
    hashUpdate(h, utf8Encode(bytes));
  } else {
    hashUpdate(h, copyUint8Array(bytes));
  }
  return hashDigest(h, 'hex');
}

export function upload(name, buffer, mimeType = 'application/octet-stream') {
  assertOk(typeof name === 'string' && name.length > 0 && stringIndexOf(name, '\0') === -1, 'upload name must be a non-empty string without NUL bytes');
  assertOk(typeof mimeType === 'string' && mimeType.length > 0, 'upload mimeType must be a non-empty string');
  const copy = copyUint8Array(buffer);
  const out = {};
  def(out, 'name', name);
  def(out, 'mimeType', mimeType);
  def(out, 'buffer', bufferFrom(typedArrayBufferGet(copy), 0, typedArrayByteLengthGet(copy)));
  return out;
}

/** Independent text-only fixture oracle. It does not import the production codec or encoder. */
export function readPublicEnvelope(text) {
  assertOk(typeof text === 'string', 'QR envelope text must be a string');
  assertOk(stringStartsWith(text, PREFIX), 'QR envelope must start with P2POFFRAMP:1:');
  assertOk(text.length <= MAX_QR_TEXT_LEN, 'QR envelope text exceeds maximum length');
  const body = stringSlice(text, PREFIX.length);
  const bodyLen = body.length;
  assertOk(bodyLen > 0 && bodyLen % 3 !== 1, 'QR Base45 payload length is invalid');
  const outByteLen = ((bodyLen / 3) | 0) * 2 + (bodyLen % 3 === 2 ? 1 : 0);
  const bytes = new NativeUint8Array(outByteLen);
  let bytePos = 0;
  for (let offset = 0; offset < bodyLen; offset += 3) {
    const rem = bodyLen - offset;
    const chunkLen = rem >= 3 ? 3 : rem;
    const c0 = stringCharCodeAt(body, offset);
    const c1 = stringCharCodeAt(body, offset + 1);
    const d0 = c0 < 128 ? BASE45_TABLE[c0] : -1;
    const d1 = c1 < 128 ? BASE45_TABLE[c1] : -1;
    assertOk(d0 >= 0 && d1 >= 0, 'invalid Base45 character');
    if (chunkLen === 3) {
      const c2 = stringCharCodeAt(body, offset + 2);
      const d2 = c2 < 128 ? BASE45_TABLE[c2] : -1;
      assertOk(d2 >= 0, 'invalid Base45 character');
      const value = d0 + 45 * d1 + 2025 * d2;
      assertOk(value <= 65535, 'Base45 3-char block overflow');
      bytes[bytePos++] = value >> 8;
      bytes[bytePos++] = value & 255;
    } else {
      const value = d0 + 45 * d1;
      assertOk(value <= 255, 'Base45 2-char block overflow');
      bytes[bytePos++] = value;
    }
  }
  const raw = utf8Decode(bytes);
  const envelope = jsonParse(raw);
  assertOk(isPlainNonProxy(envelope), 'decoded QR envelope must be a plain object');
  assertEqual(canonicalJson(envelope), raw, 'decoded QR envelope is not canonical JSON');
  assertOk(objectHasOwn(envelope, 'payload') && ownData(envelope, 'payload') !== undefined, 'QR envelope must include payload');
  const payload = ownData(envelope, 'payload');
  const payloadSha256 = ownData(envelope, 'payloadSha256');
  assertEqual(sha256(canonicalJson(payload)), payloadSha256, 'QR envelope payloadSha256 mismatch');
  assertEqual(ownData(envelope, 'protocol'), 'p2p-offramp-qr', 'unexpected QR protocol');
  assertEqual(ownData(envelope, 'v'), 1, 'unexpected QR version');
  const requestId = ownData(envelope, 'requestId');
  assertOk(typeof requestId === 'string' && regExpExec(HEX32_RE, requestId) !== null, 'invalid QR requestId');
  return envelope;
}

function instrument() {
  const observed = { wallet: 0, fetch: 0, sockets: 0, beacon: 0, cameraRequests: 0, privateOperations: [], workers: [], policy: [] };
  const fixture = { observed, mode: 'deny', canvas: null, pending: null, streams: [], producers: [] };
  let inputEvent;
  // Observe before AppRuntime installs its document capture handlers. Event phase returns to zero
  // after dispatch, so unrelated asynchronous messages cannot reuse an earlier trusted input.
  for (const type of ['keydown', 'pointerdown']) document.addEventListener(type, event => { inputEvent = event; }, { capture: true });
  window.__qrFixture = fixture;
  const prompt = async () => { observed.wallet++; throw Error('FIXTURE_WALLET_DENIED'); };
  Object.defineProperty(window, 'ethereum', { configurable: true, value: { request: prompt, enable: prompt } });
  Object.defineProperty(window, 'solana', { configurable: true, value: { connect: prompt, signTransaction: prompt, signMessage: prompt } });
  const fetch = window.fetch;
  window.fetch = (...args) => { observed.fetch++; return fetch(...args); };
  const Socket = window.WebSocket;
  window.WebSocket = class extends Socket { constructor(...args) { observed.sockets++; super(...args); } };
  const beacon = navigator.sendBeacon.bind(navigator);
  navigator.sendBeacon = (...args) => { observed.beacon++; return beacon(...args); };
  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    constructor(url, options) {
      super(url, options);
      this.observation = { url: String(url), type: options?.type, terminated: 0, sent: [], replies: 0 };
      observed.workers.push(this.observation);
      this.addEventListener('message', () => this.observation.replies++);
    }
    postMessage(message, transfer) {
      this.observation.sent.push({ keys: Object.keys(message).sort(), kind: message.kind, operation: message.operation,
        width: message.width, height: message.height, pixelBytes: message.pixels?.byteLength,
        version: message.version, requestId: message.requestId, generation: message.generation,
        activityInput: message.operation === 'activity' ? { trusted: inputEvent?.isTrusted === true,
          dispatching: (inputEvent?.eventPhase ?? 0) > 0, type: inputEvent?.type } : undefined });
      if (message.operation) observed.privateOperations.push(message.operation);
      if (transfer === undefined) super.postMessage(message); else super.postMessage(message, transfer);
    }
    terminate() { this.observation.terminated++; super.terminate(); }
  };
  document.addEventListener('securitypolicyviolation', event => observed.policy.push(event.effectiveDirective));
  fixture.setCameraFrame = async bytes => {
    const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' }));
    try {
      const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height;
      canvas.getContext('2d').drawImage(bitmap, 0, 0); fixture.canvas = canvas;
    } finally { bitmap.close(); }
  };
  const stream = () => {
    if (!fixture.canvas) throw Error('FIXTURE_FRAME_REQUIRED');
    const source = fixture.canvas, canvas = document.createElement('canvas');
    canvas.width = source.width; canvas.height = source.height;
    const context = canvas.getContext('2d'), value = canvas.captureStream(0), track = value.getVideoTracks()[0];
    if (!context || typeof track?.requestFrame !== 'function') throw Error('FIXTURE_FRAME_PRODUCER_UNAVAILABLE');
    fixture.streams.push(value);
    const producer = { frames: 0, active: true }; fixture.producers.push(producer);
    // A static canvas painted before capture does not keep producing camera frames. Repaint after the
    // stream is attached as well, and stop the fixture producer when the app stops the actual track.
    const paint = () => {
      if (track.readyState === 'ended') { producer.active = false; clearInterval(timer); return; }
      context.clearRect(0, 0, canvas.width, canvas.height); context.drawImage(source, 0, 0);
      track.requestFrame(); producer.frames++;
    };
    const timer = setInterval(paint, 200); paint();
    // Real CanvasCaptureMediaStreamTrack, real video.srcObject and real video-to-canvas capture.
    return value;
  };
  fixture.releaseCamera = () => {
    if (!fixture.pending) throw Error('FIXTURE_NO_PENDING_CAMERA');
    const resolve = fixture.pending; fixture.pending = null; resolve(stream());
  };
  if (!navigator.mediaDevices) throw Error('FIXTURE_MEDIA_DEVICES_REQUIRED');
  navigator.mediaDevices.getUserMedia = async constraints => {
    observed.cameraRequests++;
    if (constraints.audio !== false || !constraints.video) throw Error('FIXTURE_CAMERA_CONSTRAINTS');
    if (fixture.mode === 'deny') throw new DOMException('Synthetic permission denial', 'NotAllowedError');
    if (fixture.mode === 'hold') return new Promise(resolve => { fixture.pending = resolve; });
    return stream();
  };
}

export function startQrBrowserFixture() {
  return pinPromiseCtor((async () => {
    const temporary = await pinPromiseCtor(mkdtemp(resolve(tmpdir(), 'p2p-public-qr-')));
    const unexpected = [];
    const contexts = [];
    let unexpectedIdx = 0;
    let contextsIdx = 0;
    let browser;
    let server;
    let closing = null;
    const close = () => {
      if (closing === null) {
        closing = pinPromiseCtor((async () => {
          if (browser) await pinPromiseCtor(browser.close());
          if (server) {
            server.closeAllConnections();
            await pinPromiseCtor(new NativePromise(done => server.close(done)));
          }
          const rmOpts = objectCreate(null);
          rmOpts.recursive = true;
          rmOpts.force = true;
          await pinPromiseCtor(rm(temporary, rmOpts));
        })());
      }
      return closing;
    };
    try {
      const out = resolve(temporary, 'web');
      const buildOpts = objectCreate(null);
      buildOpts.outDir = out;
      const evidence = await pinPromiseCtor(buildWeb(buildOpts));
      assertOk(isPlainNonProxy(evidence), 'buildWeb must return plain object evidence');
      assertEqual(ownData(evidence, 'ReleaseEnabled'), 0);
      assertEqual(ownData(evidence, 'releaseAcceptance'), false);
      const qrMeta = ownData(evidence, 'qr');
      assertOk(isPlainNonProxy(qrMeta), 'buildWeb evidence.qr must be a plain object');
      assertEqual(ownData(qrMeta, 'authority'), 'none');
      assertEqual(ownData(qrMeta, 'physicalDeviceQualification'), false);

      const realOut = realpathSync(out);
      const realOutPrefix = stringEndsWith(realOut, sep) ? realOut : realOut + sep;
      server = createServer((request, response) => {
        response.setHeader('Cache-Control', 'no-store');
        response.setHeader('X-Content-Type-Options', 'nosniff');
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          response.writeHead(405);
          response.end();
          return;
        }
        let pathname;
        try {
          pathname = urlPathnameGet(new NativeURL(request.url ?? '/', 'http://127.0.0.1'));
        } catch {
          response.writeHead(400);
          response.end();
          return;
        }
        if (stringIndexOf(pathname, '\0') !== -1) {
          response.writeHead(400);
          response.end();
          return;
        }
        const target = resolve(realOut, pathname === '/' ? 'index.html' : '.' + pathname);
        if (!stringStartsWith(target, realOutPrefix) || regExpExec(ALLOWED_STATIC_EXT_RE, target) === null) {
          response.writeHead(404);
          response.end();
          return;
        }
        try {
          const canonicalTarget = realpathSync(target);
          if (!stringStartsWith(canonicalTarget, realOutPrefix) || regExpExec(ALLOWED_STATIC_EXT_RE, canonicalTarget) === null) {
            response.writeHead(404);
            response.end();
            return;
          }
          const bytes = readRegularFileNoFollow(canonicalTarget);
          const contentType = stringEndsWith(canonicalTarget, '.js') ? 'text/javascript'
            : stringEndsWith(canonicalTarget, '.css') ? 'text/css'
              : stringEndsWith(canonicalTarget, '.html') ? 'text/html' : 'application/json';
          response.setHeader('Content-Type', contentType);
          response.end(request.method === 'HEAD' ? undefined : bytes);
        } catch {
          response.writeHead(404);
          response.end();
        }
      });
      server.on('upgrade', (_request, socket) => {
        def(unexpected, unexpectedIdx++, 'UNEXPECTED_WEBSOCKET');
        socket.destroy();
      });
      await pinPromiseCtor(new NativePromise((done, fail) => {
        server.once('error', fail);
        server.listen(0, '127.0.0.1', done);
      }));
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? ownData(addr, 'port') : null;
      assertOk(numberIsSafeInteger(port) && port > 0 && port <= 65535, 'invalid QR server port');
      const origin = `http://127.0.0.1:${port}`;
      const launchOpts = objectCreate(null);
      launchOpts.executablePath = resolveChromiumPath();
      const launchArgs = [];
      def(launchArgs, 0, '--no-sandbox');
      launchOpts.args = launchArgs;
      browser = await pinPromiseCtor(chromium.launch(launchOpts));

      const python = jsonParse(utf8Decode(readRegularFileNoFollow(resolve(root, 'packages/storage/test/fixtures/vault-python-v1.json'))));
      const cleanEnvelope = canonicalNullProto(ownData(python, 'envelope'));
      const backupObject = objectCreate(null);
      backupObject.format = 'p2p-offramp-backup';
      backupObject.version = 1;
      backupObject.envelope = cleanEnvelope;
      backupObject.checksum = sha256(jsonStringify(cleanEnvelope));
      const backup = bufferFrom(jsonStringify(backupObject));
      const differentBackup = bufferFrom(jsonStringify(backupObject, null, 2));

      const refBinding = objectCreate(null);
      refBinding.chain = 'evm';
      refBinding.networkId = 'evm:1';
      refBinding.deploymentId = 'escrow-v1';
      refBinding.tradeId = 'trade-1';
      const refItem = objectCreate(null);
      refItem.recordId = RECORD_ID_01;
      refItem.intentId = ONE_BYTE_32_B64U;
      refItem.binding = refBinding;
      refItem.account = ACCOUNT_12;
      refItem.action = 'fund';
      refItem.storedState = 'broadcast-unknown';
      refItem.chainReference = null;
      refItem.nonce = '1';
      const refItems = [];
      def(refItems, 0, refItem);
      const refItemsToJsonDesc = objectCreate(null);
      refItemsToJsonDesc.value = undefined;
      refItemsToJsonDesc.writable = true;
      refItemsToJsonDesc.enumerable = false;
      refItemsToJsonDesc.configurable = true;
      objectDefineProperty(refItems, 'toJSON', refItemsToJsonDesc);
      const refDoc = objectCreate(null);
      refDoc.format = 'p2p-offramp/offline-recovery-references/v1';
      refDoc.authority = 'unverified-offline-reference';
      refDoc.localSnapshotRevision = 0;
      refDoc.items = refItems;
      const references = bufferFrom(jsonStringify(refDoc));

      const page = () => pinPromiseCtor((async () => {
        const ctxOpts = objectCreate(null);
        ctxOpts.serviceWorkers = 'block';
        ctxOpts.acceptDownloads = true;
        const viewport = objectCreate(null);
        viewport.width = 1280;
        viewport.height = 1000;
        ctxOpts.viewport = viewport;
        const context = await pinPromiseCtor(browser.newContext(ctxOpts));
        def(contexts, contextsIdx++, context);
        await pinPromiseCtor(context.addInitScript(instrument));
        await pinPromiseCtor(context.route('**/*', route => {
          try {
            const destination = new NativeURL(route.request().url());
            if (urlOriginGet(destination) === origin && urlHostnameGet(destination) === '127.0.0.1') return route.continue();
          } catch { /* fall through to abort */ }
          def(unexpected, unexpectedIdx++, 'UNEXPECTED_NETWORK');
          return route.abort();
        }));
        await pinPromiseCtor(context.routeWebSocket(() => true, socket => {
          def(unexpected, unexpectedIdx++, 'UNEXPECTED_WEBSOCKET');
          socket.close();
        }));
        const value = await pinPromiseCtor(context.newPage());
        value.on('pageerror', error => {
          def(unexpected, unexpectedIdx++, `PAGE_ERROR:${error && typeof error.message === 'string' ? error.message : 'unknown'}`);
        });
        value.on('dialog', dialog => {
          def(unexpected, unexpectedIdx++, 'UNEXPECTED_DIALOG');
          void dialog.dismiss();
        });
        await pinPromiseCtor(value.goto(origin + '/#/recovery'));
        const headingOpts = objectCreate(null);
        headingOpts.name = 'Public QR tools';
        headingOpts.exact = true;
        await pinPromiseCtor(value.getByRole('heading', headingOpts).waitFor());
        const refreshOpts = objectCreate(null);
        refreshOpts.name = 'Refresh vault status';
        refreshOpts.exact = true;
        await pinPromiseCtor(value.getByRole('button', refreshOpts).waitFor());
        return value;
      })());

      const outObj = {};
      def(outObj, 'page', page);
      def(outObj, 'origin', origin);
      def(outObj, 'evidence', evidence);
      def(outObj, 'python', python);
      def(outObj, 'backup', backup);
      def(outObj, 'differentBackup', differentBackup);
      def(outObj, 'references', references);
      def(outObj, 'unexpected', unexpected);
      def(outObj, 'close', close);
      def(outObj, 'browserVersion', () => browser.version());
      def(outObj, 'contexts', contexts);
      return shieldNonThenable(outObj);
    } catch (error) {
      await close();
      throw error;
    }
  })());
}

export function noQrAuthority(page, options = undefined) {
  return pinPromiseCtor((async () => {
    assertOk(typeof page === 'object' && page !== null && !isProxy(page), 'page must be a non-Proxy object');
    const pageEvaluate = getTrustedMethod(page, 'evaluate');
    assertOk(typeof pageEvaluate === 'function', 'page must provide evaluate');

    let expectedPrivateOperations = [];
    let allowTrustedActivity = false;
    if (options !== undefined) {
      assertOk(isPlainNonProxy(options), 'noQrAuthority options must be a non-Proxy plain object');
      const keys = reflectOwnKeys(options);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        assertOk(typeof key === 'string' && NO_QR_AUTH_OPTS[key] === true, 'unexpected noQrAuthority option');
        const desc = objectGetOwnPropertyDescriptor(options, key);
        assertOk(isDataDesc(desc) && desc.enumerable, 'noQrAuthority option must be own enumerable data');
      }
      if (objectHasOwn(options, 'expectedPrivateOperations')) {
        const rawOps = ownData(options, 'expectedPrivateOperations');
        if (rawOps !== undefined) {
          assertOk(arrayIsArray(rawOps) && !isProxy(rawOps), 'expectedPrivateOperations must be a non-Proxy array');
          // Snapshot expectedPrivateOperations synchronously before await to prevent async array mutation TOCTOU.
          const snapOps = [];
          for (let i = 0; i < rawOps.length; i++) {
            const desc = objectGetOwnPropertyDescriptor(rawOps, i);
            assertOk(isDataDesc(desc) && typeof desc.value === 'string', 'expectedPrivateOperations entries must be strings');
            def(snapOps, i, desc.value);
          }
          expectedPrivateOperations = snapOps;
        }
      }
      if (objectHasOwn(options, 'allowTrustedActivity')) {
        const rawAllow = ownData(options, 'allowTrustedActivity');
        if (rawAllow !== undefined) {
          assertOk(typeof rawAllow === 'boolean', 'allowTrustedActivity must be a boolean');
          allowTrustedActivity = rawAllow;
        }
      }
    }

    const rawEval = fnCall(pageEvaluate, page, async () => ({
      observed: window.__qrFixture.observed,
      localStorage: localStorage.length,
      sessionStorage: sessionStorage.length,
      caches: typeof caches === 'undefined' ? [] : await caches.keys(),
      registrations: navigator.serviceWorker ? (await navigator.serviceWorker.getRegistrations()).length : 0,
      tracks: window.__qrFixture.streams.flatMap(stream => stream.getTracks().map(track => track.readyState)),
      href: location.href,
    }));
    const snapshot = isPromise(rawEval) ? await prepareSafeAwait(rawEval) : prepareSafeAwait(rawEval);
    assertNotProxyOrThenable(snapshot);
    assertOk(isPlainNonProxy(snapshot), 'QR authority snapshot must be a non-Proxy plain object');

    const observed = ownData(snapshot, 'observed');
    assertOk(isPlainNonProxy(observed), 'snapshot.observed must be a non-Proxy plain object');
    for (let i = 0; i < OBSERVED_ZERO_KEYS.length; i++) {
      const key = OBSERVED_ZERO_KEYS[i];
      assertEqual(ownData(observed, key), 0, key);
    }
    assertEqual(ownData(snapshot, 'localStorage'), 0);
    assertEqual(ownData(snapshot, 'sessionStorage'), 0);
    const cachesList = ownData(snapshot, 'caches');
    assertOk(arrayIsArray(cachesList) && !isProxy(cachesList) && cachesList.length === 0, 'caches must be empty');
    assertEqual(ownData(snapshot, 'registrations'), 0);
    const policy = ownData(observed, 'policy');
    assertOk(arrayIsArray(policy) && !isProxy(policy) && policy.length === 0, 'unchanged actual CSP must permit only the intended local flow');

    // The existing Recovery/Unlock forms read the opaque profile inventory on mount. No QR operation may mutate it.
    const rawPrivateOps = ownData(observed, 'privateOperations');
    assertOk(arrayIsArray(rawPrivateOps) && !isProxy(rawPrivateOps), 'observed.privateOperations must be an array');
    const privateOps = [];
    let privateOpsIdx = 0;
    const nonActivityOps = [];
    let nonActivityIdx = 0;
    let observedActivityCount = 0;
    for (let i = 0; i < rawPrivateOps.length; i++) {
      const desc = objectGetOwnPropertyDescriptor(rawPrivateOps, i);
      assertOk(isDataDesc(desc) && typeof desc.value === 'string', 'privateOperations entry must be a string');
      const op = desc.value;
      if (BASELINE_PRIVATE_OPS[op] === true) continue;
      def(privateOps, privateOpsIdx++, op);
      if (op === 'activity') observedActivityCount++;
      else def(nonActivityOps, nonActivityIdx++, op);
    }
    if (allowTrustedActivity) {
      assertStringArrayEqual(expectedPrivateOperations, UNLOCK_LOCK_OPS, 'allowTrustedActivity requires expectedPrivateOperations ["unlock", "lock"]');
      assertOk(privateOpsIdx >= 2, 'trusted activity requires unlock and lock operations');
      assertEqual(privateOps[0], 'unlock');
      assertEqual(privateOps[privateOpsIdx - 1], 'lock');
    }
    assertStringArrayEqual(allowTrustedActivity ? nonActivityOps : privateOps, expectedPrivateOperations, 'QR cannot dispatch private domain operations');

    const href = ownData(snapshot, 'href');
    assertOk(typeof href === 'string' && href.length > 0, 'snapshot.href must be a non-empty string');
    const pageUrl = new NativeURL(href);
    const pageProtocol = urlProtocolGet(pageUrl);
    const pageOrigin = urlOriginGet(pageUrl);
    assertOk((pageProtocol === 'http:' || pageProtocol === 'https:') && pageOrigin !== 'null',
      'snapshot.href must have a concrete http(s) origin');

    const workers = ownData(observed, 'workers');
    assertOk(arrayIsArray(workers) && !isProxy(workers), 'observed.workers must be an array');
    let activityMessages = 0;
    for (let i = 0; i < workers.length; i++) {
      const wDesc = objectGetOwnPropertyDescriptor(workers, i);
      assertOk(isDataDesc(wDesc) && isPlainNonProxy(wDesc.value), 'worker record must be a plain object');
      const worker = wDesc.value;
      assertEqual(ownData(worker, 'type'), 'module');
      const workerUrlRaw = ownData(worker, 'url');
      assertOk(typeof workerUrlRaw === 'string' && workerUrlRaw.length > 0, 'worker.url must be a non-empty string');
      const workerUrl = new NativeURL(workerUrlRaw, href);
      const workerProtocol = urlProtocolGet(workerUrl);
      const workerOrigin = urlOriginGet(workerUrl);
      const workerPathname = urlPathnameGet(workerUrl);
      const workerSearch = urlSearchGet(workerUrl);
      const workerHash = urlHashGet(workerUrl);
      assertOk((workerProtocol === 'http:' || workerProtocol === 'https:') && workerOrigin !== 'null',
        'worker URL must have a concrete http(s) origin');
      assertEqual(workerOrigin, pageOrigin, 'worker origin must match page origin');
      assertOk(workerSearch === '' && workerHash === '', 'worker URL must not include query string or fragment');

      const sent = ownData(worker, 'sent');
      assertOk(arrayIsArray(sent) && !isProxy(sent), 'worker.sent must be an array');
      for (let j = 0; j < sent.length; j++) {
        const mDesc = objectGetOwnPropertyDescriptor(sent, j);
        assertOk(isDataDesc(mDesc) && isPlainNonProxy(mDesc.value), 'worker message record must be a plain object');
        const message = mDesc.value;
        if (ownData(message, 'operation') === 'activity') {
          assertEqual(allowTrustedActivity, true);
          activityMessages++;
          assertStringArrayEqual(ownData(message, 'keys'), ACTIVITY_KEYS, 'unexpected activity message keys');
          assertEqual(ownData(message, 'version'), 1);
          const reqId = ownData(message, 'requestId');
          const gen = ownData(message, 'generation');
          assertOk(numberIsSafeInteger(reqId) && reqId > 0, 'activity requestId must be positive safe integer');
          assertOk(numberIsSafeInteger(gen) && gen >= 0, 'activity generation must be non-negative safe integer');
          const actInput = ownData(message, 'activityInput');
          assertOk(isPlainNonProxy(actInput), 'activityInput must be a plain object');
          assertEqual(ownData(actInput, 'trusted'), true);
          assertEqual(ownData(actInput, 'dispatching'), true);
          const actType = ownData(actInput, 'type');
          assertOk(actType === 'keydown' || actType === 'pointerdown', 'activity input type must be keydown or pointerdown');
        }
      }
      if (regExpExec(DECODE_WORKER_RE, workerPathname) !== null) {
        assertEqual(ownData(worker, 'terminated'), 1, 'each physical decode Worker must terminate');
        for (let j = 0; j < sent.length; j++) {
          const message = ownData(sent, j);
          assertStringArrayEqual(ownData(message, 'keys'), DECODE_KEYS, 'unexpected decode message keys');
          assertEqual(ownData(message, 'kind'), 'decode');
          const width = ownData(message, 'width');
          const height = ownData(message, 'height');
          const pixelBytes = ownData(message, 'pixelBytes');
          assertOk(numberIsSafeInteger(width) && width > 0 && numberIsSafeInteger(height) && height > 0,
            'decode dimensions must be positive safe integers');
          assertOk(numberIsSafeInteger(pixelBytes) && pixelBytes === width * height * 4 && pixelBytes <= 4_000_000,
            'decode pixelBytes out of bounds');
        }
      } else {
        assertOk(regExpExec(VAULT_WORKER_RE, workerPathname) !== null, 'unexpected worker script URL');
      }
    }
    assertEqual(activityMessages, observedActivityCount);

    const tracks = ownData(snapshot, 'tracks');
    assertOk(arrayIsArray(tracks) && !isProxy(tracks), 'snapshot.tracks must be an array');
    for (let i = 0; i < tracks.length; i++) {
      const tDesc = objectGetOwnPropertyDescriptor(tracks, i);
      assertOk(isDataDesc(tDesc) && tDesc.value === 'ended', 'all requested camera tracks must stop');
    }
    return shieldNonThenable(snapshot);
  })());
}
