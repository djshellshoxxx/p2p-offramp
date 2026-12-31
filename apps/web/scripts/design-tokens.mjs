#!/usr/bin/env node
/**
 * Renders apps/web/src/ui/design/tokens.json into CSS custom properties. `--check` fails when the committed
 * tokens.css differs from the rendering (the drift gate also runs in apps/web/test/design-tokens.test.mjs).
 * Token paths become property names: color.action.primary -> --color-action-primary.
 */
import { closeSync, constants as fsConstants, fstatSync, ftruncateSync, openSync, readSync, realpathSync, writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { types } from 'node:util';

const NativeError = Error;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const numberIsSafeInteger = Number.isSafeInteger;
const jsonParse = JSON.parse;
const stringStartsWith = Function.prototype.call.bind(String.prototype.startsWith);
const regExpExec = Function.prototype.call.bind(RegExp.prototype.exec);
const bufferAlloc = Buffer.alloc.bind(Buffer);
const typedArrayProto = objectGetPrototypeOf(Uint8Array.prototype);
const typedArrayByteLengthGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength').get);
const utf8Encoder = new TextEncoder();
const utf8Encode = utf8Encoder.encode.bind(utf8Encoder);
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const utf8Decode = utf8Decoder.decode.bind(utf8Decoder);
const realpathNative = realpathSync.native;
const FS_O_RDONLY = fsConstants.O_RDONLY;
const FS_O_WRONLY = fsConstants.O_WRONLY;
const FS_O_CREAT = fsConstants.O_CREAT;
const FS_O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const FS_O_NONBLOCK = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;
const FS_S_IFMT = fsConstants.S_IFMT;
const FS_S_IFREG = fsConstants.S_IFREG;
const isProxy = types.isProxy;

export const TOKENS_JSON = fileURLToPath(new URL('../src/ui/design/tokens.json', import.meta.url));
export const TOKENS_CSS = fileURLToPath(new URL('../src/ui/design/tokens.css', import.meta.url));
const NAME_RE = /^[a-z0-9-]+$/;
const SAFE_VALUE_RE = /^[#(),.%" A-Za-z0-9-]+$/;
const UNSAFE_CSS_RE = /url\(|expression|@|;|[{}]/i;
const MAX_TOKEN_DEPTH = 32;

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

function joinSegments(segments, sep, extra) {
  let out = '';
  for (let i = 0; i < segments.length; i++) {
    if (i > 0) out += sep;
    out += segments[i];
  }
  if (extra !== undefined) out += (segments.length > 0 ? sep : '') + extra;
  return out;
}

function flattenInto(tree, prefix, out, outLenRef, depth) {
  if (depth > MAX_TOKEN_DEPTH) throw new NativeError('TOKEN_DEPTH_EXCEEDED');
  if (!isPlainNonProxy(tree)) throw new NativeError('TOKEN_NODE_INVALID');
  const keys = reflectOwnKeys(tree);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (typeof key !== 'string') continue;
    const desc = objectGetOwnPropertyDescriptor(tree, key);
    if (!desc || !desc.enumerable) continue;
    if (!isDataDesc(desc)) throw new NativeError(`TOKEN_NODE_INVALID: ${joinSegments(prefix, '.', key)}`);
    if (stringStartsWith(key, '$')) continue;
    if (regExpExec(NAME_RE, key) === null) throw new NativeError(`TOKEN_NAME_INVALID: ${joinSegments(prefix, '.', key)}`);
    const node = desc.value;
    if (!isPlainNonProxy(node)) throw new NativeError(`TOKEN_NODE_INVALID: ${joinSegments(prefix, '.', key)}`);
    const valDesc = objectGetOwnPropertyDescriptor(node, '$value');
    if (valDesc !== undefined) {
      if (!isDataDesc(valDesc) || typeof valDesc.value !== 'string' ||
          regExpExec(SAFE_VALUE_RE, valDesc.value) === null ||
          regExpExec(UNSAFE_CSS_RE, valDesc.value) !== null) {
        throw new NativeError(`TOKEN_VALUE_INVALID: ${joinSegments(prefix, '.', key)}`);
      }
      const pair = [];
      def(pair, 0, joinSegments(prefix, '-', key));
      def(pair, 1, valDesc.value);
      def(out, outLenRef.count++, pair);
    } else {
      const nextPrefix = [];
      for (let j = 0; j < prefix.length; j++) def(nextPrefix, j, prefix[j]);
      def(nextPrefix, prefix.length, key);
      flattenInto(node, nextPrefix, out, outLenRef, depth + 1);
    }
  }
}

/** Flattens token leaves ({$value}) into [path, value] pairs in source order; refuses unsafe names or values. */
export function flattenTokens(tree, prefix = []) {
  if (!arrayIsArray(prefix) || isProxy(prefix)) throw new NativeError('TOKEN_PREFIX_INVALID');
  const safePrefix = [];
  for (let i = 0; i < prefix.length; i++) {
    const desc = objectGetOwnPropertyDescriptor(prefix, i);
    if (!isDataDesc(desc) || typeof desc.value !== 'string' || regExpExec(NAME_RE, desc.value) === null) {
      throw new NativeError('TOKEN_PREFIX_INVALID');
    }
    def(safePrefix, i, desc.value);
  }
  const out = [];
  const outLenRef = objectCreate(null);
  outLenRef.count = 0;
  flattenInto(tree, safePrefix, out, outLenRef, 0);
  return out;
}

export function renderTokensCss(tree) {
  const pairs = flattenTokens(tree);
  let out = '/* Generated from tokens.json by apps/web/scripts/design-tokens.mjs. Do not edit by hand. */\n:root {\n';
  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i];
    out += `  --${pair[0]}: ${pair[1]};\n`;
  }
  out += '}\n@media (prefers-reduced-motion: reduce) {\n  :root { --motion-duration-fast: 0ms; --motion-duration-base: 0ms; }\n}\n';
  return out;
}

function readUtf8NoFollow(filePath) {
  const fd = openSync(filePath, FS_O_RDONLY | FS_O_NOFOLLOW | FS_O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    const mode = ownData(st, 'mode');
    const size = ownData(st, 'size');
    if (!numberIsSafeInteger(mode) || (mode & FS_S_IFMT) !== FS_S_IFREG) throw new NativeError('TOKEN_FILE_INVALID');
    if (!numberIsSafeInteger(size) || size < 0 || size > 4_194_304) throw new NativeError('TOKEN_FILE_INVALID');
    const buf = pinByteLength(bufferAlloc(size), size);
    let offset = 0;
    while (offset < size) {
      const n = readSync(fd, buf, offset, size - offset, null);
      if (!numberIsSafeInteger(n) || n <= 0 || n > size - offset) throw new NativeError('TOKEN_FILE_INVALID');
      offset += n;
    }
    const eofProbe = pinByteLength(bufferAlloc(1), 1);
    if (readSync(fd, eofProbe, 0, 1, null) !== 0) throw new NativeError('TOKEN_FILE_INVALID');
    return utf8Decode(buf);
  } finally {
    closeSync(fd);
  }
}

function writeUtf8NoFollow(filePath, text) {
  if (typeof text !== 'string') throw new NativeError('TOKEN_FILE_INVALID');
  const bytes = utf8Encode(text);
  const totalBytes = typedArrayByteLengthGet(bytes);
  pinByteLength(bytes, totalBytes);
  const fd = openSync(filePath, FS_O_WRONLY | FS_O_CREAT | FS_O_NOFOLLOW | FS_O_NONBLOCK, 0o644);
  try {
    const st = fstatSync(fd);
    const mode = ownData(st, 'mode');
    if (!numberIsSafeInteger(mode) || (mode & FS_S_IFMT) !== FS_S_IFREG) throw new NativeError('TOKEN_FILE_INVALID');
    ftruncateSync(fd, 0);
    let offset = 0;
    while (offset < totalBytes) {
      const n = writeSync(fd, bytes, offset, totalBytes - offset, null);
      if (!numberIsSafeInteger(n) || n <= 0 || n > totalBytes - offset) throw new NativeError('TOKEN_FILE_INVALID');
      offset += n;
    }
  } finally {
    closeSync(fd);
  }
}

function isMainEntry() {
  const arg1 = process.argv[1];
  if (typeof arg1 !== 'string' || arg1.length === 0) return false;
  try {
    return realpathNative(fileURLToPath(import.meta.url)) === realpathNative(arg1);
  } catch {
    return fileURLToPath(import.meta.url) === arg1;
  }
}

if (isMainEntry()) {
  const rendered = renderTokensCss(jsonParse(readUtf8NoFollow(TOKENS_JSON)));
  let checkFlag = false;
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === '--check') { checkFlag = true; break; }
  }
  if (checkFlag) {
    let current = '';
    try { current = readUtf8NoFollow(TOKENS_CSS); } catch { current = ''; }
    if (current !== rendered) {
      console.error('tokens.css is out of date: run node apps/web/scripts/design-tokens.mjs');
      process.exit(1);
    }
    console.log('tokens.css matches tokens.json');
  } else {
    writeUtf8NoFollow(TOKENS_CSS, rendered);
    console.log(`wrote ${TOKENS_CSS}`);
  }
}
