/** The public image decoder is a separate, exact module/asset role; it is never a private runtime Worker. */
import { hash as cryptoHash } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { types } from 'node:util';

const NativeError = Error;
const NativePromise = Promise;
const promiseProto = Promise.prototype;
const fnCall = Function.prototype.call.bind(Function.prototype.call);
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIsExtensible = Object.isExtensible;
const objectPrototype = Object.prototype;
const reflectGet = Reflect.get;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const numberIsSafeInteger = Number.isSafeInteger;
const jsonParse = JSON.parse;
const stringStartsWith = Function.prototype.call.bind(String.prototype.startsWith);
const stringEndsWith = Function.prototype.call.bind(String.prototype.endsWith);
const stringIncludes = Function.prototype.call.bind(String.prototype.includes);
const stringIndexOf = Function.prototype.call.bind(String.prototype.indexOf);
const regExpExec = Function.prototype.call.bind(RegExp.prototype.exec);
const bufferAlloc = Buffer.alloc.bind(Buffer);
const utf8Encoder = new TextEncoder();
const utf8Encode = utf8Encoder.encode.bind(utf8Encoder);
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const utf8Decode = utf8Decoder.decode.bind(utf8Decoder);
const realpathNative = realpathSync.native;
const FS_O_RDONLY = fsConstants.O_RDONLY;
const FS_O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const FS_O_NONBLOCK = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;
const FS_S_IFMT = fsConstants.S_IFMT;
const FS_S_IFREG = fsConstants.S_IFREG;
const FS_S_IFDIR = fsConstants.S_IFDIR;
const isProxy = types.isProxy;
const isPromise = types.isPromise;
const isUint8Array = types.isUint8Array;
const MAX_PROTO_HOPS = 32;

export const QR_DECODER_ENTRY = 'apps/web/src/qr/decode.worker.ts';
export const QR_DECODER_GRAPH = 'qr-graph-worker.json';
export const JSQR_DIST_SHA256 = 'bc40c8a15196236b2314db0856f72ca0b49980cd5413b8c852a7349f5fee0859';
export const QR_DECODER_MODULES = objectFreeze([
  QR_DECODER_ENTRY,
  'apps/web/src/qr/decoder.ts',
  'apps/web/src/qr/protocol.ts',
  'node_modules/jsqr/dist/jsQR.js',
]);

const ALLOWED_QR_MODULES = objectCreate(null);
ALLOWED_QR_MODULES[QR_DECODER_ENTRY] = true;
ALLOWED_QR_MODULES['apps/web/src/qr/decoder.ts'] = true;
ALLOWED_QR_MODULES['apps/web/src/qr/protocol.ts'] = true;
ALLOWED_QR_MODULES['node_modules/jsqr/dist/jsQR.js'] = true;
const ALLOWED_QR_MODULE_COUNT = 4;

const ASSET_PATTERN = /^assets\/decode\.worker-[A-Za-z0-9_-]+\.js$/;
const JSQR_PATH_RE = /(?:^|\/)node_modules\/jsqr(?:\/|$)/i;
const HEX64_RE = /^[0-9a-f]{64}$/;

function def(target, key, value) {
  const desc = objectCreate(null);
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

function pinByteLength(view, length) {
  const desc = objectCreate(null);
  desc.value = length;
  desc.writable = false;
  desc.enumerable = false;
  desc.configurable = true;
  objectDefineProperty(view, 'byteLength', desc);
  return view;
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

function digest(value) {
  if (typeof value === 'string') return cryptoHash('sha256', utf8Encode(value), 'hex');
  if (isUint8Array(value) && !isProxy(value)) return cryptoHash('sha256', value, 'hex');
  throw new NativeError('QR_DECODER_ASSET');
}

function readRegularFileNoFollow(filePath) {
  const fd = openSync(filePath, FS_O_RDONLY | FS_O_NOFOLLOW | FS_O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    const mode = ownData(st, 'mode');
    const size = ownData(st, 'size');
    if (!numberIsSafeInteger(mode) || (mode & FS_S_IFMT) !== FS_S_IFREG) throw new NativeError('QR_DECODER_GRAPH');
    if (!numberIsSafeInteger(size) || size < 0 || size > 16_777_216) throw new NativeError('QR_DECODER_GRAPH');
    const buf = pinByteLength(bufferAlloc(size), size);
    let offset = 0;
    while (offset < size) {
      const n = readSync(fd, buf, offset, size - offset, null);
      if (!numberIsSafeInteger(n) || n <= 0 || n > size - offset) throw new NativeError('QR_DECODER_GRAPH');
      offset += n;
    }
    const eofProbe = pinByteLength(bufferAlloc(1), 1);
    if (readSync(fd, eofProbe, 0, 1, null) !== 0) throw new NativeError('QR_DECODER_GRAPH');
    return buf;
  } finally {
    closeSync(fd);
  }
}

export function assertQrDecoderModule(path) {
  if (typeof path !== 'string' || ALLOWED_QR_MODULES[path] !== true) {
    throw new NativeError(`QR_DECODER_MODULE: ${typeof path === 'string' ? path : '<invalid>'}`);
  }
}

export function assertNotQrDecoderModule(path) {
  if (typeof path !== 'string' || path.length === 0) {
    throw new NativeError('QR_DECODER_SCOPE: <invalid>');
  }
  if (path === QR_DECODER_ENTRY || path === 'apps/web/src/qr/decoder.ts' || regExpExec(JSQR_PATH_RE, path) !== null) {
    throw new NativeError(`QR_DECODER_SCOPE: ${path}`);
  }
}

function checkedModules(modules) {
  if (!arrayIsArray(modules) || isProxy(modules) || modules.length !== ALLOWED_QR_MODULE_COUNT) {
    throw new NativeError('QR_DECODER_MODULE');
  }
  const seen = objectCreate(null);
  let seenCount = 0;
  const cloned = [];
  for (let i = 0; i < modules.length; i++) {
    const desc = objectGetOwnPropertyDescriptor(modules, i);
    if (!isDataDesc(desc) || !isPlainNonProxy(desc.value)) throw new NativeError('QR_DECODER_MODULE');
    const item = desc.value;
    const modPath = ownData(item, 'path');
    assertQrDecoderModule(modPath);
    if (seen[modPath] === true) throw new NativeError('QR_DECODER_MODULE');
    seen[modPath] = true;
    seenCount++;
    const sha = ownData(item, 'sha256');
    if (typeof sha !== 'string' || regExpExec(HEX64_RE, sha) === null) throw new NativeError('QR_DECODER_MODULE');
    if (modPath === 'node_modules/jsqr/dist/jsQR.js' && sha !== JSQR_DIST_SHA256) throw new NativeError('QR_DECODER_PIN');
    const rec = {};
    def(rec, 'path', modPath);
    def(rec, 'sha256', sha);
    def(cloned, i, rec);
  }
  if (seenCount !== ALLOWED_QR_MODULE_COUNT) throw new NativeError('QR_DECODER_MODULE');
  return cloned;
}

function readHostProp(obj, key) {
  if ((typeof obj !== 'object' && typeof obj !== 'function') || obj === null) return undefined;
  let cur = obj;
  let hops = 0;
  while (cur !== null && cur !== objectPrototype) {
    if (++hops > MAX_PROTO_HOPS) throw new NativeError('QR_DECODER_ASSET');
    const desc = objectGetOwnPropertyDescriptor(cur, key);
    if (desc) {
      if (isProxy(obj)) return reflectGet(obj, key, obj);
      if (objectHasOwn(desc, 'get')) return typeof desc.get === 'function' ? fnCall(desc.get, obj) : undefined;
      if (objectHasOwn(desc, 'value')) return desc.value;
      return undefined;
    }
    cur = objectGetPrototypeOf(cur);
  }
  return undefined;
}

export function qrDecoderGraph(modules, bundle, repositoryPath) {
  const safeModules = checkedModules(modules);
  if (typeof bundle !== 'object' || bundle === null || typeof repositoryPath !== 'function' || isProxy(repositoryPath)) {
    throw new NativeError('QR_DECODER_ASSET');
  }
  const bundleIsProxy = isProxy(bundle);
  const keys = reflectOwnKeys(bundle);
  const entries = [];
  let entryCount = 0;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (typeof k !== 'string') continue;
    const desc = objectGetOwnPropertyDescriptor(bundle, k);
    if (!desc || !desc.enumerable) continue;
    const file = bundleIsProxy
      ? reflectGet(bundle, k, bundle)
      : objectHasOwn(desc, 'get') ? (typeof desc.get === 'function' ? fnCall(desc.get, bundle) : undefined) : desc.value;
    if (typeof file !== 'object' || file === null) throw new NativeError('QR_DECODER_ASSET');
    if (readHostProp(file, 'type') === 'chunk' && readHostProp(file, 'isEntry') === true) {
      def(entries, entryCount++, file);
    }
  }
  if (entryCount !== 1) throw new NativeError('QR_DECODER_ASSET');
  const entry = entries[0];
  const fileName = readHostProp(entry, 'fileName');
  const facadeModuleId = readHostProp(entry, 'facadeModuleId');
  const code = readHostProp(entry, 'code');
  if (typeof fileName !== 'string' || regExpExec(ASSET_PATTERN, fileName) === null ||
      fnCall(repositoryPath, undefined, facadeModuleId) !== QR_DECODER_ENTRY ||
      typeof code !== 'string') {
    throw new NativeError('QR_DECODER_ASSET');
  }
  const assetObj = {};
  def(assetObj, 'path', fileName);
  def(assetObj, 'sha256', digest(code));
  const out = {};
  def(out, 'version', 1);
  def(out, 'scope', 'public-qr-decoder');
  def(out, 'entry', QR_DECODER_ENTRY);
  def(out, 'asset', assetObj);
  def(out, 'modules', safeModules);
  def(out, 'authority', 'none');
  def(out, 'privateRuntime', false);
  def(out, 'network', false);
  return out;
}

function parseGraph(text) {
  if (typeof text !== 'string') throw new NativeError('QR_DECODER_GRAPH');
  let graph;
  try { graph = jsonParse(text); } catch { throw new NativeError('QR_DECODER_GRAPH'); }
  if (!isPlainNonProxy(graph) ||
      ownData(graph, 'version') !== 1 ||
      ownData(graph, 'scope') !== 'public-qr-decoder' ||
      ownData(graph, 'entry') !== QR_DECODER_ENTRY ||
      ownData(graph, 'authority') !== 'none' ||
      ownData(graph, 'privateRuntime') !== false ||
      ownData(graph, 'network') !== false) {
    throw new NativeError('QR_DECODER_GRAPH');
  }
  checkedModules(ownData(graph, 'modules'));
  return graph;
}

export function inspectQrArtifact(files, documentModules, nativeModules) {
  if (!isPlainNonProxy(files)) throw new NativeError('CORE_GRAPH_INVALID');
  if (!arrayIsArray(documentModules) || isProxy(documentModules) || !arrayIsArray(nativeModules) || isProxy(nativeModules)) {
    throw new NativeError('CORE_GRAPH_INVALID');
  }
  let expected = false;
  for (let i = 0; i < documentModules.length; i++) {
    const desc = objectGetOwnPropertyDescriptor(documentModules, i);
    if (!isDataDesc(desc) || !isPlainNonProxy(desc.value)) throw new NativeError('CORE_GRAPH_INVALID');
    const modPath = ownData(desc.value, 'path');
    assertNotQrDecoderModule(modPath);
    if (modPath === 'apps/web/src/ui/QrPanel.tsx') expected = true;
  }
  for (let i = 0; i < nativeModules.length; i++) {
    const desc = objectGetOwnPropertyDescriptor(nativeModules, i);
    if (!isDataDesc(desc) || !isPlainNonProxy(desc.value)) throw new NativeError('CORE_GRAPH_INVALID');
    assertNotQrDecoderModule(ownData(desc.value, 'path'));
  }

  const fileKeys = reflectOwnKeys(files);
  const assets = [];
  let assetCount = 0;
  for (let i = 0; i < fileKeys.length; i++) {
    const k = fileKeys[i];
    if (typeof k !== 'string') continue;
    const desc = objectGetOwnPropertyDescriptor(files, k);
    if (!desc) continue;
    if (!isDataDesc(desc)) throw new NativeError('CORE_GRAPH_INVALID');
    if (regExpExec(ASSET_PATTERN, k) !== null) def(assets, assetCount++, k);
  }
  const graphDesc = objectGetOwnPropertyDescriptor(files, QR_DECODER_GRAPH);
  if (graphDesc !== undefined && !isDataDesc(graphDesc)) throw new NativeError('CORE_GRAPH_INVALID');
  const graphPresent = graphDesc !== undefined;
  if (!expected) {
    if (assetCount > 0 || graphPresent) throw new NativeError('QR_DECODER_UNREACHABLE');
    return null;
  }
  if (!graphPresent) throw new NativeError('QR_DECODER_GRAPH');
  if (assetCount !== 1) throw new NativeError('QR_DECODER_ASSET');

  const graph = parseGraph(graphDesc.value);
  const graphAsset = ownData(graph, 'asset');
  const assetKey = assets[0];
  const assetContents = ownData(files, assetKey);
  if (!isPlainNonProxy(graphAsset) ||
      ownData(graphAsset, 'path') !== assetKey ||
      typeof assetContents !== 'string' ||
      ownData(graphAsset, 'sha256') !== digest(assetContents)) {
    throw new NativeError('QR_DECODER_ASSET');
  }

  const licensesRaw = ownData(files, 'third-party-licenses.json');
  if (typeof licensesRaw !== 'string') throw new NativeError('LICENSE_ATTRIBUTION_MISSING');
  let licenses;
  try { licenses = jsonParse(licensesRaw); } catch { throw new NativeError('LICENSE_ATTRIBUTION_MISSING'); }
  if (!arrayIsArray(licenses) || isProxy(licenses)) throw new NativeError('LICENSE_ATTRIBUTION_MISSING');
  let licenseFound = false;
  for (let i = 0; i < licenses.length; i++) {
    const lDesc = objectGetOwnPropertyDescriptor(licenses, i);
    if (!isDataDesc(lDesc) || !isPlainNonProxy(lDesc.value)) continue;
    const item = lDesc.value;
    const itemText = ownData(item, 'text');
    if (ownData(item, 'name') === 'jsqr' &&
        ownData(item, 'version') === '1.4.0' &&
        ownData(item, 'identifier') === 'Apache-2.0' &&
        typeof itemText === 'string' &&
        stringIncludes(itemText, 'Apache License') &&
        stringIncludes(itemText, 'Version 2.0')) {
      licenseFound = true;
      break;
    }
  }
  if (!licenseFound) throw new NativeError('LICENSE_ATTRIBUTION_MISSING');

  const out = {};
  def(out, 'decoderVersion', '1.4.0');
  def(out, 'dependencySha256', JSQR_DIST_SHA256);
  def(out, 'graph', QR_DECODER_GRAPH);
  def(out, 'worker', assetKey);
  def(out, 'authority', 'none');
  def(out, 'physicalDeviceQualification', false);
  return out;
}

export function completeQrWorkerLicense(directory, inventory, dependencyRoot) {
  return pinPromiseCtor((async () => {
    if (typeof directory !== 'string' || directory.length === 0 || stringIndexOf(directory, '\0') !== -1) {
      throw new NativeError('QR_DECODER_GRAPH');
    }
    if (!arrayIsArray(inventory) || isProxy(inventory)) {
      throw new NativeError('LICENSE_ATTRIBUTION_MISSING');
    }
    if (typeof dependencyRoot !== 'string' || dependencyRoot.length === 0 || stringIndexOf(dependencyRoot, '\0') !== -1) {
      throw new NativeError('QR_DECODER_PIN');
    }

    const realDir = realpathNative(directory);
    const dirPrefix = stringEndsWith(realDir, sep) ? realDir : realDir + sep;
    const graphPath = resolve(realDir, QR_DECODER_GRAPH);
    if (!stringStartsWith(graphPath, dirPrefix)) throw new NativeError('QR_DECODER_GRAPH');
    let text;
    try {
      text = utf8Decode(readRegularFileNoFollow(graphPath));
    } catch (error) {
      if (error && typeof error === 'object' && ownData(error, 'code') === 'ENOENT') return;
      throw error;
    }
    parseGraph(text);

    const realDepRoot = realpathNative(dependencyRoot);
    const depPrefix = stringEndsWith(realDepRoot, sep) ? realDepRoot : realDepRoot + sep;
    const jsqrRoot = resolve(realDepRoot, 'jsqr');
    const jsqrDist = resolve(jsqrRoot, 'dist');
    if (!stringStartsWith(jsqrRoot, depPrefix) || !stringStartsWith(jsqrDist, depPrefix)) throw new NativeError('QR_DECODER_PIN');
    const jsqrRootStat = lstatSync(jsqrRoot);
    const jsqrRootMode = ownData(jsqrRootStat, 'mode');
    const jsqrDistStat = lstatSync(jsqrDist);
    const jsqrDistMode = ownData(jsqrDistStat, 'mode');
    if (!numberIsSafeInteger(jsqrRootMode) || (jsqrRootMode & FS_S_IFMT) !== FS_S_IFDIR ||
        !numberIsSafeInteger(jsqrDistMode) || (jsqrDistMode & FS_S_IFMT) !== FS_S_IFDIR ||
        realpathNative(jsqrRoot) !== jsqrRoot || realpathNative(jsqrDist) !== jsqrDist) {
      throw new NativeError('QR_DECODER_PIN');
    }
    const pkgPath = resolve(jsqrRoot, 'package.json');
    const licPath = resolve(jsqrRoot, 'LICENSE');
    const distPath = resolve(jsqrDist, 'jsQR.js');
    const manifest = jsonParse(utf8Decode(readRegularFileNoFollow(pkgPath)));
    const license = utf8Decode(readRegularFileNoFollow(licPath));
    const distBytes = readRegularFileNoFollow(distPath);
    if (!isPlainNonProxy(manifest) ||
        ownData(manifest, 'name') !== 'jsqr' ||
        ownData(manifest, 'version') !== '1.4.0' ||
        ownData(manifest, 'license') !== 'Apache-2.0' ||
        !stringIncludes(license, 'Apache License') ||
        !stringIncludes(license, 'Version 2.0') ||
        digest(distBytes) !== JSQR_DIST_SHA256) {
      throw new NativeError('QR_DECODER_PIN');
    }

    let existing = null;
    for (let i = 0; i < inventory.length; i++) {
      const desc = objectGetOwnPropertyDescriptor(inventory, i);
      if (!isDataDesc(desc) || !isPlainNonProxy(desc.value)) throw new NativeError('LICENSE_ATTRIBUTION_MISSING');
      if (ownData(desc.value, 'name') === 'jsqr') {
        existing = desc.value;
        break;
      }
    }
    if (existing !== null) {
      if (ownData(existing, 'version') !== '1.4.0' ||
          ownData(existing, 'identifier') !== 'Apache-2.0' ||
          ownData(existing, 'text') !== license) {
        throw new NativeError('LICENSE_ATTRIBUTION_MISSING');
      }
    } else {
      const entry = {};
      def(entry, 'name', ownData(manifest, 'name'));
      def(entry, 'version', ownData(manifest, 'version'));
      def(entry, 'identifier', ownData(manifest, 'license'));
      def(entry, 'text', license);
      def(inventory, inventory.length, entry);
    }
  })());
}
