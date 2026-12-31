import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { hash as cryptoHash } from 'node:crypto';
import { types } from 'node:util';
import { isOptionalPackagePath } from '../../../scripts/lib/optional-packages.mjs';
import { buildLocalnetContentPolicy, buildSolanaLocalnetContentPolicy, buildOfflineContentPolicy } from '../../../packages/security/src/content-policy.ts';
import { inspectApplicationSource, inspectArtifactFiles, safeArtifactPath } from './artifact-policy.mjs';
import { QR_DECODER_ENTRY, QR_DECODER_GRAPH, assertQrDecoderModule, assertNotQrDecoderModule, qrDecoderGraph } from './qr-build-policy.mjs';

const NativeBigInt = BigInt;
const NativeError = Error;
const NativeNumber = Number;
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
const jsonStringify = JSON.stringify;
const stringIncludes = Function.prototype.call.bind(String.prototype.includes);
const stringIndexOf = Function.prototype.call.bind(String.prototype.indexOf);
const stringSlice = Function.prototype.call.bind(String.prototype.slice);
const stringStartsWith = Function.prototype.call.bind(String.prototype.startsWith);
const stringEndsWith = Function.prototype.call.bind(String.prototype.endsWith);
const stringToUpperCase = Function.prototype.call.bind(String.prototype.toUpperCase);
const stringLocaleCompare = Function.prototype.call.bind(String.prototype.localeCompare);
const regExpExec = Function.prototype.call.bind(RegExp.prototype.exec);
const arrayIteratorProto = objectGetPrototypeOf([].values());
const arrayIteratorNext = arrayIteratorProto.next;
const setIteratorProto = objectGetPrototypeOf(new Set().values());
const setIteratorNext = setIteratorProto.next;
const mapIteratorProto = objectGetPrototypeOf(new Map().values());
const mapIteratorNext = mapIteratorProto.next;
const bufferAlloc = Buffer.alloc.bind(Buffer);
const utf8Encoder = new TextEncoder();
const utf8Encode = utf8Encoder.encode.bind(utf8Encoder);
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const utf8Decode = utf8Decoder.decode.bind(utf8Decoder);
const utf8LossyDecoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
const utf8LossyDecode = utf8LossyDecoder.decode.bind(utf8LossyDecoder);
const realpathNative = realpathSync.native;
const FS_O_RDONLY = fsConstants.O_RDONLY;
const FS_O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const FS_O_NONBLOCK = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;
const FS_S_IFMT_BIG = NativeBigInt(fsConstants.S_IFMT);
const FS_S_IFREG_BIG = NativeBigInt(fsConstants.S_IFREG);
const FS_S_IFLNK_BIG = NativeBigInt(fsConstants.S_IFLNK);
const MAX_SOURCE_BYTES = 16_777_216n;
const MAX_PROTO_HOPS = 32;
const MAX_MODULE_IDS = 100_000;
const isProxy = types.isProxy;
const isPromise = types.isPromise;
const isUint8Array = types.isUint8Array;

const UNSAFE_PATH_SYNTAX_RE = /[\u0000-\u001f\u007f?#%]/;
const DRIVE_PREFIX_RE = /^([A-Za-z]:)(\/.*)$/;
const DRIVE_BARE_RE = /^[A-Za-z]:(?:$|[^/])/;
const DRIVE_START_RE = /^[a-zA-Z]:/;
const DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const FIRST_ASSET_TAG_RE = /<(?:script|link|img)\b/i;
const ADMITTED_EXT_RE = /\.(?:[cm]?[jt]sx?|css|html)$/;
const JS_TS_EXT_RE = /\.[cm]?[jt]sx?$/;
const UNSAFE_CSS_SOURCE_RE = /@(?:import\b|\\)|url\s*\(/i;
const PERSONALIZATION_PATH_RE = /(?:^|\/)packages\/personalization(?:\/|$)/i;
const WALLET_DISCOVERY_RE = /(?:^|\/)packages\/wallet\/src\/discovery/i;
const TESTS_FIXTURES_RE = /(?:^|\/)(?:test|tests|fixtures)(?:\/|$)/i;
const SOLANA_FORBIDDEN_PKGS_RE = /(?:^|\/)packages\/(?:extensions|chain-evm|relay|exchange|wallet)(?:\/|$)|(?:^|\/)(?:05_ADVANCED|06_)/i;
const LOCALNET_SUBTREE_CI_RE = /^apps\/web\/src\/localnet\//i;
const SOLANA_SUBTREE_CI_RE = /^apps\/web\/src\/solana-localnet\//i;
const CHAIN_SOLANA_ANY_CI_RE = /(?:^|\/)packages\/chain-solana\//i;
const CHAIN_SOLANA_ROOT_RE = /^packages\/chain-solana\//;
const PKG_LOCALNET_TS_CI_RE = /^packages\/[^/]+\/localnet\.ts$/i;
const NODE_MODULES_CI_RE = /^node_modules\//i;
const REACT_DEPS_RE = /^node_modules\/(?:react|react-dom|scheduler)\//;
const WALLET_EVM_CI_RE = /^packages\/wallet\/src\/evm-/i;
const EVM_OR_RELAY_ANY_CI_RE = /(?:^|\/)packages\/(?:chain-evm|relay)(?:\/|$)/i;
const EVM_OR_RELAY_ROOT_RE = /^packages\/(?:chain-evm|relay)\//;
const LOCALNET_FORBIDDEN_PKGS_RE = /(?:^|\/)packages\/(?:extensions|chain-solana)(?:\/|$)|(?:^|\/)(?:05_ADVANCED|06_)/i;
const DEFAULT_WALLET_EVM_CI_RE = /^packages\/wallet\/src\/evm-(?:execution|adapter|terms)\.ts$/i;
const DEFAULT_FORBIDDEN_PKGS_RE = /(?:^|\/)packages\/(?:extensions|chain-evm|chain-solana|relay)(?:\/|$)|(?:^|\/)(?:05_ADVANCED|06_)/i;

const ALLOWED_VIRTUAL_MODULE_IDS = objectCreate(null);
ALLOWED_VIRTUAL_MODULE_IDS['\0vite/preload-helper.js'] = true;
ALLOWED_VIRTUAL_MODULE_IDS['\0vite/modulepreload-polyfill.js'] = true;
ALLOWED_VIRTUAL_MODULE_IDS['\0vite/dynamic-import-helper.js'] = true;
ALLOWED_VIRTUAL_MODULE_IDS['\0vite/wasm-helper.js'] = true;
ALLOWED_VIRTUAL_MODULE_IDS['\0rolldown/runtime.js'] = true;
ALLOWED_VIRTUAL_MODULE_IDS['vite/modulepreload-polyfill'] = true;
ALLOWED_VIRTUAL_MODULE_IDS['vite/preload-helper'] = true;
ALLOWED_VIRTUAL_MODULE_IDS['rolldown:runtime'] = true;

const POLICY_PLACEHOLDER = '<!-- OFFLINE_CONTENT_POLICY -->';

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

function getTrustedMethod(obj, key) {
  if ((typeof obj !== 'object' && typeof obj !== 'function') || obj === null) return undefined;
  let cur = obj;
  let hops = 0;
  while (cur !== null && cur !== objectPrototype) {
    if (++hops > MAX_PROTO_HOPS) throw new NativeError('NON_CORE_MODULE');
    if (isProxy(cur)) return undefined;
    const desc = objectGetOwnPropertyDescriptor(cur, key);
    if (desc) return isDataDesc(desc) && typeof desc.value === 'function' && !isProxy(desc.value) ? desc.value : undefined;
    cur = objectGetPrototypeOf(cur);
  }
  return undefined;
}

function readHostProp(obj, key) {
  if ((typeof obj !== 'object' && typeof obj !== 'function') || obj === null) return undefined;
  let cur = obj;
  let hops = 0;
  while (cur !== null && cur !== objectPrototype) {
    if (++hops > MAX_PROTO_HOPS) throw new NativeError('NON_CORE_MODULE');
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

function replaceLiteralAll(input, search, replacement) {
  let pos = stringIndexOf(input, search);
  if (pos === -1) return input;
  let out = '';
  let last = 0;
  const step = search.length;
  while (pos !== -1) {
    out += stringSlice(input, last, pos) + replacement;
    last = pos + step;
    pos = stringIndexOf(input, search, last);
  }
  return out + stringSlice(input, last);
}

function splitLiteral(input, delimiter) {
  const out = [];
  let idx = 0;
  let last = 0;
  const step = delimiter.length;
  let pos = stringIndexOf(input, delimiter);
  while (pos !== -1) {
    def(out, idx++, stringSlice(input, last, pos));
    last = pos + step;
    pos = stringIndexOf(input, delimiter, last);
  }
  def(out, idx, stringSlice(input, last));
  return out;
}

function posixNormalize(p) {
  if (p.length === 0) return '.';
  const isAbs = stringStartsWith(p, '/');
  const trailingSlash = stringEndsWith(p, '/');
  const segs = splitLiteral(p, '/');
  const stack = [];
  let len = 0;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (s === '' || s === '.') continue;
    if (s === '..') {
      if (len > 0 && stack[len - 1] !== '..') len--;
      else if (!isAbs) def(stack, len++, '..');
    } else {
      def(stack, len++, s);
    }
  }
  let res = '';
  for (let i = 0; i < len; i++) res += (i > 0 ? '/' : '') + stack[i];
  if (res.length === 0) return isAbs ? '/' : (trailingSlash ? './' : '.');
  if (trailingSlash) res += '/';
  return isAbs ? '/' + res : res;
}

function stripTrailingSlash(p) {
  return p.length > 1 && stringEndsWith(p, '/') ? stringSlice(p, 0, p.length - 1) : p;
}

function posixResolve(base, rel) {
  const combined = stringStartsWith(rel, '/') ? rel : (stringEndsWith(base, '/') ? base + rel : base + '/' + rel);
  return stripTrailingSlash(posixNormalize(combined));
}

function posixRelative(from, to) {
  const a = stripTrailingSlash(posixNormalize(from));
  const b = stripTrailingSlash(posixNormalize(to));
  if (a === b) return '';
  const aSegs = a === '/' ? [] : splitLiteral(stringSlice(a, 1), '/');
  const bSegs = b === '/' ? [] : splitLiteral(stringSlice(b, 1), '/');
  const minLen = aSegs.length < bSegs.length ? aSegs.length : bSegs.length;
  let k = 0;
  while (k < minLen && aSegs[k] === bSegs[k]) k++;
  let out = '';
  for (let i = k; i < aSegs.length; i++) out += (out.length > 0 ? '/' : '') + '..';
  for (let i = k; i < bSegs.length; i++) out += (out.length > 0 ? '/' : '') + bSegs[i];
  return out;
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

function toNullProtoJsonTree(value, depth = 0) {
  if (depth > 64) throw new NativeError('NON_CORE_MODULE');
  if (typeof value === 'bigint') throw new NativeError('NON_CORE_MODULE');
  if (value === null || typeof value !== 'object') return value;
  if (isProxy(value)) throw new NativeError('NON_CORE_MODULE');
  if (arrayIsArray(value)) {
    const arr = [];
    for (let i = 0; i < value.length; i++) {
      const desc = objectGetOwnPropertyDescriptor(value, i);
      if (!isDataDesc(desc)) throw new NativeError('NON_CORE_MODULE');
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
  if (!isPlainNonProxy(value)) throw new NativeError('NON_CORE_MODULE');
  const out = objectCreate(null);
  const keys = reflectOwnKeys(value);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (typeof k !== 'string') continue;
    const desc = objectGetOwnPropertyDescriptor(value, k);
    if (!desc || !desc.enumerable) continue;
    if (!isDataDesc(desc)) throw new NativeError('NON_CORE_MODULE');
    if (k === 'toJSON' && typeof desc.value === 'function') throw new NativeError('NON_CORE_MODULE');
    if (desc.value !== undefined) out[k] = toNullProtoJsonTree(desc.value, depth + 1);
  }
  return out;
}

function stringifySafe(value, space = undefined) {
  return jsonStringify(toNullProtoJsonTree(value), null, space);
}

function sha256Text(text) {
  return cryptoHash('sha256', utf8Encode(text), 'hex');
}

function escapeAttribute(value) {
  let out = replaceLiteralAll(value, '&', '&amp;');
  out = replaceLiteralAll(out, '"', '&quot;');
  out = replaceLiteralAll(out, '<', '&lt;');
  out = replaceLiteralAll(out, '>', '&gt;');
  return out;
}

function hasUnsafePathSyntax(value) {
  return regExpExec(UNSAFE_PATH_SYNTAX_RE, value) !== null;
}

function splitDrivePrefix(posixPath) {
  const match = regExpExec(DRIVE_PREFIX_RE, posixPath);
  const out = objectCreate(null);
  if (match !== null) {
    out.drive = stringToUpperCase(match[1]);
    out.path = match[2];
    return out;
  }
  out.drive = '';
  out.path = posixPath;
  return out;
}

function toSplitPosix(value) {
  const slash = replaceLiteralAll(value, '\\', '/');
  if (regExpExec(DRIVE_BARE_RE, slash) !== null) throw new NativeError('NON_CORE_MODULE');
  const split = splitDrivePrefix(slash);
  if (split.drive) {
    const out = objectCreate(null);
    out.drive = split.drive;
    out.path = posixNormalize(split.path);
    return out;
  }
  const resolvedSlash = replaceLiteralAll(resolve(value), '\\', '/');
  const resolvedSplit = splitDrivePrefix(resolvedSlash);
  const out = objectCreate(null);
  out.drive = resolvedSplit.drive;
  out.path = posixNormalize(resolvedSplit.path);
  return out;
}

export function offlinePolicy(delivery) {
  const opts = objectCreate(null);
  opts.version = 1;
  opts.releaseId = 'local-development';
  opts.delivery = delivery;
  return buildOfflineContentPolicy(opts);
}

/** Localnet build profile only: the offline policy with connect-src naming exactly the injected loopback relay origin. */
export function localnetPolicy(delivery, relayOrigin) {
  const opts = objectCreate(null);
  opts.version = 1;
  opts.releaseId = 'local-development';
  opts.delivery = delivery;
  opts.relayOrigin = relayOrigin;
  return buildLocalnetContentPolicy(opts);
}

export function policyMarkup(policy) {
  if (!isPlainNonProxy(policy)) throw new NativeError('POLICY_INVALID');
  const meta = ownData(policy, 'meta');
  if (!arrayIsArray(meta) || isProxy(meta)) throw new NativeError('POLICY_INVALID');
  let out = '';
  for (let i = 0; i < meta.length; i++) {
    const desc = objectGetOwnPropertyDescriptor(meta, i);
    if (!isDataDesc(desc) || !isPlainNonProxy(desc.value)) throw new NativeError('POLICY_INVALID');
    const record = desc.value;
    const content = ownData(record, 'content');
    if (typeof content !== 'string') throw new NativeError('POLICY_INVALID');
    if (i > 0) out += '\n    ';
    if (objectHasOwn(record, 'httpEquiv')) {
      const httpEquiv = ownData(record, 'httpEquiv');
      if (typeof httpEquiv !== 'string' || httpEquiv.length === 0) throw new NativeError('POLICY_INVALID');
      out += `<meta http-equiv="${escapeAttribute(httpEquiv)}" content="${escapeAttribute(content)}">`;
    } else {
      const name = ownData(record, 'name');
      if (typeof name !== 'string' || name.length === 0) throw new NativeError('POLICY_INVALID');
      out += `<meta name="${escapeAttribute(name)}" content="${escapeAttribute(content)}">`;
    }
  }
  return out;
}

/**
 * Module admission (A3). The localnet profile is the ONLY profile with exceptions: the reviewed EVM wallet modules,
 * chain-evm, relay (its WebSocket( token only in packages/relay/src/pool.ts), exchange, the three localnet facades, the
 * apps/web/src/localnet subtree and the @noble/{curves,hashes,ciphers} dependencies. Every other profile keeps the prior
 * rules and additionally refuses each localnet-only module, so a default/demo/testnet build that reached one fails.
 */
const LOCALNET_WALLET_MODULES = /^packages\/wallet\/src\/(?:discovery|evm-(?:adapter|terms|submit|escrow|payment-preflight|peer-acceptance|peer-envelope|peer-replay|peer-verifier|peer-port))\.ts$/;
const LOCALNET_FACADES_RE = /^packages\/(?:wallet|domain|chain-evm)\/localnet\.ts$/;
const LOCALNET_ONLY_MODULES_CI = [
  /^packages\/wallet\/src\/(?:discovery|evm-(?:adapter|terms|submit|escrow|payment-preflight|peer-acceptance|peer-envelope|peer-replay|peer-verifier|peer-port))\.ts$/i,
  /^packages\/(?:wallet|domain|chain-evm)\/localnet\.ts$/i,
  /^packages\/(?:chain-evm|relay|exchange)\//i,
  /^apps\/web\/src\/localnet\//i,
];
const LOCALNET_DEPENDENCIES = /^node_modules\/@noble\/(?:curves|hashes|ciphers)\//;
export const LOCALNET_WEBSOCKET_MODULE = 'packages/relay/src/pool.ts';
const PERSONALIZATION_WORKER_MODULES = objectCreate(null);
PERSONALIZATION_WORKER_MODULES['packages/personalization/favorites.ts'] = true;
PERSONALIZATION_WORKER_MODULES['packages/personalization/src/favorites.ts'] = true;
PERSONALIZATION_WORKER_MODULES['packages/personalization/templates.ts'] = true;
PERSONALIZATION_WORKER_MODULES['packages/personalization/src/trade-draft-store.ts'] = true;

/** Throws NON_CORE_MODULE / UNREVIEWED_DEPENDENCY for a repository-relative module path the profile does not admit. */
export function assertModuleAdmitted(path, localnet = false, solanaLocalnet = false, privateWorker = false) {
  if (typeof localnet !== 'boolean' || typeof solanaLocalnet !== 'boolean' || typeof privateWorker !== 'boolean') {
    throw new NativeError('NON_CORE_MODULE');
  }
  if (typeof path !== 'string' || path.length === 0) throw new NativeError('NON_CORE_MODULE');
  // Optional packages have no document or private Worker exception in any profile.
  if (isOptionalPackagePath(path)) throw new NativeError('NON_CORE_MODULE');
  if (localnet && solanaLocalnet) throw new NativeError('LOCALNET_PROFILE_EXCLUSIVE');
  assertNotQrDecoderModule(path);
  if (hasUnsafePathSyntax(path) || stringIncludes(path, '\\') || stringStartsWith(path, '/') ||
      stringEndsWith(path, '/') || stringIncludes(path, '//') || regExpExec(DRIVE_START_RE, path) !== null) {
    throw new NativeError('NON_CORE_MODULE');
  }
  const normalized = posixNormalize(path);
  assertNotQrDecoderModule(normalized);
  if (normalized !== path || normalized === '.' || normalized === '..' || stringStartsWith(normalized, '../')) {
    throw new NativeError('NON_CORE_MODULE');
  }
  // Exactly the reviewed favorites/templates facades and native consumers are Worker-only.
  // The broad package barrel and nested/look-alike paths never acquire this permission.
  if (regExpExec(PERSONALIZATION_PATH_RE, path) !== null && (!privateWorker || PERSONALIZATION_WORKER_MODULES[path] !== true)) {
    throw new NativeError('NON_CORE_MODULE');
  }
  if (regExpExec(WALLET_DISCOVERY_RE, path) !== null && regExpExec(LOCALNET_WALLET_MODULES, path) === null) {
    throw new NativeError('NON_CORE_MODULE');
  }
  if (solanaLocalnet) {
    if (stringStartsWith(path, '../') || regExpExec(TESTS_FIXTURES_RE, path) !== null ||
        regExpExec(SOLANA_FORBIDDEN_PKGS_RE, path) !== null ||
        regExpExec(LOCALNET_SUBTREE_CI_RE, path) !== null) {
      throw new NativeError('NON_CORE_MODULE');
    }
    if (regExpExec(CHAIN_SOLANA_ANY_CI_RE, path) !== null && regExpExec(CHAIN_SOLANA_ROOT_RE, path) === null) {
      throw new NativeError('NON_CORE_MODULE');
    }
    if (regExpExec(PKG_LOCALNET_TS_CI_RE, path) !== null && path !== 'packages/chain-solana/localnet.ts') {
      throw new NativeError('NON_CORE_MODULE');
    }
    if (regExpExec(NODE_MODULES_CI_RE, path) !== null &&
        regExpExec(REACT_DEPS_RE, path) === null &&
        regExpExec(LOCALNET_DEPENDENCIES, path) === null) {
      throw new NativeError(`UNREVIEWED_DEPENDENCY: ${path}`);
    }
    return;
  }
  if (regExpExec(SOLANA_SUBTREE_CI_RE, path) !== null) throw new NativeError('NON_CORE_MODULE');
  if (localnet) {
    if (regExpExec(WALLET_EVM_CI_RE, path) !== null && regExpExec(LOCALNET_WALLET_MODULES, path) === null) {
      throw new NativeError('NON_CORE_MODULE');
    }
    // chain-evm and relay are admitted only at their own top-level package roots, never as nested look-alike paths.
    const evmOrRelay = regExpExec(EVM_OR_RELAY_ANY_CI_RE, path) !== null && regExpExec(EVM_OR_RELAY_ROOT_RE, path) === null;
    if (stringStartsWith(path, '../') || regExpExec(TESTS_FIXTURES_RE, path) !== null || evmOrRelay ||
        regExpExec(LOCALNET_FORBIDDEN_PKGS_RE, path) !== null) {
      throw new NativeError('NON_CORE_MODULE');
    }
    if (regExpExec(PKG_LOCALNET_TS_CI_RE, path) !== null && regExpExec(LOCALNET_FACADES_RE, path) === null) {
      throw new NativeError('NON_CORE_MODULE');
    }
    if (regExpExec(NODE_MODULES_CI_RE, path) !== null &&
        regExpExec(REACT_DEPS_RE, path) === null &&
        regExpExec(LOCALNET_DEPENDENCIES, path) === null) {
      throw new NativeError(`UNREVIEWED_DEPENDENCY: ${path}`);
    }
    return;
  }
  for (let i = 0; i < LOCALNET_ONLY_MODULES_CI.length; i++) {
    if (regExpExec(LOCALNET_ONLY_MODULES_CI[i], path) !== null) throw new NativeError('NON_CORE_MODULE');
  }
  if (regExpExec(DEFAULT_WALLET_EVM_CI_RE, path) !== null) throw new NativeError('NON_CORE_MODULE');
  if (stringStartsWith(path, '../') || regExpExec(TESTS_FIXTURES_RE, path) !== null ||
      regExpExec(DEFAULT_FORBIDDEN_PKGS_RE, path) !== null) {
    throw new NativeError('NON_CORE_MODULE');
  }
  if (regExpExec(NODE_MODULES_CI_RE, path) !== null && regExpExec(REACT_DEPS_RE, path) === null) {
    throw new NativeError(`UNREVIEWED_DEPENDENCY: ${path}`);
  }
}

function localnetProfile(localnet) {
  if (localnet === null || localnet === undefined) return null;
  if (typeof localnet !== 'object' || isProxy(localnet) || objectGetPrototypeOf(localnet) !== objectPrototype) {
    throw new NativeError('LOCALNET_PROFILE_INVALID');
  }
  const keys = reflectOwnKeys(localnet);
  if (keys.length !== 1 || keys[0] !== 'relayOrigin') throw new NativeError('LOCALNET_PROFILE_INVALID');
  const desc = objectGetOwnPropertyDescriptor(localnet, 'relayOrigin');
  if (!isDataDesc(desc) || !desc.enumerable || typeof desc.value !== 'string') throw new NativeError('LOCALNET_PROFILE_INVALID');
  const out = {};
  def(out, 'relayOrigin', desc.value);
  return objectFreeze(out);
}

function solanaLocalnetProfile(solanaLocalnet) {
  if (solanaLocalnet === null || solanaLocalnet === undefined) return null;
  if (typeof solanaLocalnet !== 'object' || isProxy(solanaLocalnet) || objectGetPrototypeOf(solanaLocalnet) !== objectPrototype) {
    throw new NativeError('SOLANA_LOCALNET_PROFILE_INVALID');
  }
  const keys = reflectOwnKeys(solanaLocalnet);
  if (keys.length !== 1 || keys[0] !== 'rpcOrigin') throw new NativeError('SOLANA_LOCALNET_PROFILE_INVALID');
  const desc = objectGetOwnPropertyDescriptor(solanaLocalnet, 'rpcOrigin');
  if (!isDataDesc(desc) || !desc.enumerable || typeof desc.value !== 'string') throw new NativeError('SOLANA_LOCALNET_PROFILE_INVALID');
  const out = {};
  def(out, 'rpcOrigin', desc.value);
  return objectFreeze(out);
}

function collectModuleIds(ctx) {
  const getModuleIds = getTrustedMethod(ctx, 'getModuleIds');
  if (typeof getModuleIds !== 'function') throw new NativeError('NON_CORE_MODULE');
  const raw = fnCall(getModuleIds, ctx);
  const out = [];
  let idx = 0;
  if (arrayIsArray(raw) && !isProxy(raw)) {
    if (raw.length > MAX_MODULE_IDS) throw new NativeError('NON_CORE_MODULE');
    for (let i = 0; i < raw.length; i++) {
      const desc = objectGetOwnPropertyDescriptor(raw, i);
      if (!isDataDesc(desc)) throw new NativeError('NON_CORE_MODULE');
      def(out, idx++, desc.value);
    }
    return out;
  }
  if (typeof raw !== 'object' || raw === null || isProxy(raw)) throw new NativeError('NON_CORE_MODULE');
  const proto = objectGetPrototypeOf(raw);
  const ownNext = objectGetOwnPropertyDescriptor(raw, 'next');
  let nextFn;
  if (!ownNext && proto === arrayIteratorProto) nextFn = arrayIteratorNext;
  else if (!ownNext && proto === setIteratorProto) nextFn = setIteratorNext;
  else if (!ownNext && proto === mapIteratorProto) nextFn = mapIteratorNext;
  else nextFn = getTrustedMethod(raw, 'next');
  if (typeof nextFn !== 'function') throw new NativeError('NON_CORE_MODULE');
  for (;;) {
    const step = fnCall(nextFn, raw);
    if (typeof step !== 'object' || step === null || isProxy(step)) throw new NativeError('NON_CORE_MODULE');
    const done = ownData(step, 'done');
    if (done === true) break;
    if (done !== false) throw new NativeError('NON_CORE_MODULE');
    if (idx >= MAX_MODULE_IDS) throw new NativeError('NON_CORE_MODULE');
    def(out, idx++, ownData(step, 'value'));
  }
  return out;
}

function sortModulesByPath(modules, count) {
  for (let i = 1; i < count; i++) {
    const cur = modules[i];
    const curPath = ownData(cur, 'path');
    let j = i - 1;
    while (j >= 0 && stringLocaleCompare(ownData(modules[j], 'path'), curPath, 'en') > 0) {
      def(modules, j + 1, modules[j]);
      j--;
    }
    def(modules, j + 1, cur);
  }
}

function readRegularUtf8Strict(cleanPath, leafStat, qrDecoder, path) {
  const fd = openSync(cleanPath, FS_O_RDONLY | FS_O_NOFOLLOW | FS_O_NONBLOCK);
  try {
    const bigOpts = objectCreate(null);
    bigOpts.bigint = true;
    const fdStat = fstatSync(fd, bigOpts);
    const mode = ownData(fdStat, 'mode');
    const dev = ownData(fdStat, 'dev');
    const ino = ownData(fdStat, 'ino');
    const size = ownData(fdStat, 'size');
    if (typeof mode !== 'bigint' || (mode & FS_S_IFMT_BIG) !== FS_S_IFREG_BIG ||
        dev !== ownData(leafStat, 'dev') || ino !== ownData(leafStat, 'ino') || size !== ownData(leafStat, 'size') ||
        typeof size !== 'bigint' || size < 0n || size > MAX_SOURCE_BYTES) {
      throw new NativeError(qrDecoder ? `QR_DECODER_MODULE: ${path}` : 'NON_CORE_MODULE');
    }
    const numSize = NativeNumber(size);
    const buf = pinByteLength(bufferAlloc(numSize), numSize);
    let offset = 0;
    while (offset < numSize) {
      const n = readSync(fd, buf, offset, numSize - offset, null);
      if (!numberIsSafeInteger(n) || n <= 0 || n > numSize - offset) {
        throw new NativeError(qrDecoder ? `QR_DECODER_MODULE: ${path}` : 'NON_CORE_MODULE');
      }
      offset += n;
    }
    const eofProbe = pinByteLength(bufferAlloc(1), 1);
    if (readSync(fd, eofProbe, 0, 1, null) !== 0) {
      throw new NativeError(qrDecoder ? `QR_DECODER_MODULE: ${path}` : 'NON_CORE_MODULE');
    }
    return utf8Decode(buf);
  } finally {
    closeSync(fd);
  }
}

/**
 * Runs for document and native Worker builds; records real bundler module graphs. `localnet` ({ relayOrigin }) is set
 * only by the library-only localnet build (apps/web/vite.config.ts createViteConfig); every other build omits it.
 */
export function staticBuildPlugin(repositoryRoot, delivery = 'meta', worker = false, localnet = null, solanaLocalnet = null) {
  if (typeof repositoryRoot !== 'string' || repositoryRoot.length === 0 || stringIndexOf(repositoryRoot, '\0') !== -1) {
    throw new NativeError('NON_CORE_MODULE');
  }
  if (typeof delivery !== 'string' || delivery.length === 0) throw new NativeError('POLICY_INVALID');
  if (typeof worker !== 'boolean') throw new NativeError('NON_CORE_MODULE');
  const profile = localnetProfile(localnet);
  const solanaProfile = solanaLocalnetProfile(solanaLocalnet);
  if (profile && solanaProfile) throw new NativeError('LOCALNET_PROFILE_EXCLUSIVE');
  const solanaPolicy = level => {
    const opts = objectCreate(null);
    opts.version = 1;
    opts.releaseId = 'local-development';
    opts.delivery = level;
    opts.rpcOrigin = solanaProfile.rpcOrigin;
    return buildSolanaLocalnetContentPolicy(opts);
  };
  const policy = solanaProfile ? solanaPolicy(delivery) : profile ? localnetPolicy(delivery, profile.relayOrigin) : offlinePolicy(delivery);
  let viteRoot = null;

  const transformIndexHtml = {};
  def(transformIndexHtml, 'order', 'post');
  def(transformIndexHtml, 'handler', html => {
    if (typeof html !== 'string') throw new NativeError('POLICY_PLACEHOLDER_MISSING');
    const idx = stringIndexOf(html, POLICY_PLACEHOLDER);
    if (idx === -1) throw new NativeError('POLICY_PLACEHOLDER_MISSING');
    const markup = policyMarkup(policy);
    const protectedHtml = stringSlice(html, 0, idx) + markup + stringSlice(html, idx + POLICY_PLACEHOLDER.length);
    if (delivery === 'meta') {
      const cspIdx = stringIndexOf(protectedHtml, 'http-equiv="Content-Security-Policy"');
      const tagMatch = regExpExec(FIRST_ASSET_TAG_RE, protectedHtml);
      const firstTagIdx = tagMatch !== null ? tagMatch.index : -1;
      if (cspIdx === -1 || (firstTagIdx !== -1 && cspIdx > firstTagIdx)) throw new NativeError('POLICY_ORDER');
    }
    return protectedHtml;
  });

  const plugin = {};
  def(plugin, 'name', `p2p-offline-static-${worker ? 'worker' : 'document'}`);
  def(plugin, 'apply', 'build');
  def(plugin, 'enforce', 'post');
  def(plugin, 'configResolved', resolvedConfig => {
    if (typeof resolvedConfig === 'object' && resolvedConfig !== null) {
      const rootVal = readHostProp(resolvedConfig, 'root');
      if (typeof rootVal === 'string' && rootVal.length > 0 && stringIndexOf(rootVal, '\0') === -1) viteRoot = rootVal;
    }
  });
  def(plugin, 'transformIndexHtml', transformIndexHtml);
  def(plugin, 'generateBundle', function generateBundle(_options, bundle) {
    const ctx = this;
    return pinPromiseCtor((async () => {
      if (typeof bundle !== 'object' || bundle === null) throw new NativeError('NON_CORE_MODULE');
      const modules = [];
      let moduleCount = 0;
      const admittedModulePaths = objectCreate(null);
      const rootResolved = resolve(repositoryRoot);
      const rootSplit = toSplitPosix(repositoryRoot);
      let viteRootSplit;
      if (viteRoot !== null) {
        viteRootSplit = toSplitPosix(viteRoot);
      } else {
        viteRootSplit = objectCreate(null);
        viteRootSplit.drive = rootSplit.drive;
        viteRootSplit.path = posixResolve(rootSplit.path, 'apps/web');
      }
      if (viteRootSplit.drive !== rootSplit.drive) throw new NativeError('NON_CORE_MODULE');
      const htmlEntryRel = posixRelative(rootSplit.path, posixResolve(viteRootSplit.path, 'index.html'));
      const stripQuery = id => {
        const queryIndex = stringIndexOf(id, '?');
        return queryIndex >= 0 ? stringSlice(id, 0, queryIndex) : id;
      };
      const resolveModuleId = id => {
        if (typeof id !== 'string' || id.length === 0) throw new NativeError('NON_CORE_MODULE');
        if (isOptionalPackagePath(id)) throw new NativeError('NON_CORE_MODULE');
        if (ALLOWED_VIRTUAL_MODULE_IDS[id] === true) {
          const v = objectCreate(null);
          v.virtual = true;
          return v;
        }
        if (stringStartsWith(id, '\0')) throw new NativeError('NON_CORE_MODULE');
        const clean = stripQuery(id);
        const cleanIsAbs = isAbsolute(clean) || regExpExec(DRIVE_ABS_RE, clean) !== null;
        if (hasUnsafePathSyntax(clean) || (sep === '/' && stringIncludes(clean, '\\')) || !cleanIsAbs) {
          throw new NativeError('NON_CORE_MODULE');
        }
        const cleanSlash = replaceLiteralAll(clean, '\\', '/');
        if (regExpExec(DRIVE_BARE_RE, cleanSlash) !== null) throw new NativeError('NON_CORE_MODULE');
        const cleanSplit = splitDrivePrefix(cleanSlash);
        if (cleanSplit.drive !== rootSplit.drive) throw new NativeError('NON_CORE_MODULE');
        const cleanPosix = posixNormalize(cleanSplit.path);
        if (cleanSplit.path !== cleanPosix) throw new NativeError('NON_CORE_MODULE');
        const path = posixRelative(rootSplit.path, cleanPosix);
        if (isOptionalPackagePath(path)) throw new NativeError('NON_CORE_MODULE');
        const res = objectCreate(null);
        res.virtual = false;
        res.clean = `${cleanSplit.drive}${cleanPosix}`;
        res.path = path;
        return res;
      };
      const repositoryPath = id => {
        try {
          const resolved = resolveModuleId(id);
          return resolved.virtual ? '' : resolved.path;
        } catch {
          return '';
        }
      };

      const moduleIds = collectModuleIds(ctx);
      let qrDecoder = false;
      if (worker) {
        for (let i = 0; i < moduleIds.length; i++) {
          if (repositoryPath(moduleIds[i]) === QR_DECODER_ENTRY) {
            qrDecoder = true;
            break;
          }
        }
      }
      if (qrDecoder && (profile !== null || solanaProfile !== null)) throw new NativeError('QR_DECODER_SCOPE');

      const getModuleInfo = getTrustedMethod(ctx, 'getModuleInfo');
      let realRootSplit = null;
      const bigStatOpts = objectCreate(null);
      bigStatOpts.bigint = true;

      for (let mIdx = 0; mIdx < moduleIds.length; mIdx++) {
        const id = moduleIds[mIdx];
        if (typeof id === 'string' && isOptionalPackagePath(id)) throw new NativeError('NON_CORE_MODULE');
        if (typeof getModuleInfo !== 'function') throw new NativeError('EXTERNAL_MODULE');
        const info = fnCall(getModuleInfo, ctx, id);
        if (typeof info !== 'object' || info === null || !!readHostProp(info, 'isExternal')) {
          throw new NativeError('EXTERNAL_MODULE');
        }
        const resolved = resolveModuleId(id);
        if (resolved.virtual) continue;
        const clean = resolved.clean;
        const path = resolved.path;
        if (qrDecoder) assertQrDecoderModule(path);
        else assertModuleAdmitted(path, profile !== null, solanaProfile !== null, worker);
        if (regExpExec(ADMITTED_EXT_RE, clean) === null) throw new NativeError('UNREVIEWED_MODULE_TYPE');

        const parts = splitLiteral(path, '/');
        let current = rootResolved;
        let leafStat = null;
        for (let i = 0; i < parts.length; i++) {
          current = resolve(current, parts[i]);
          const entryStat = lstatSync(current, bigStatOpts);
          const entryMode = ownData(entryStat, 'mode');
          if (typeof entryMode !== 'bigint' || (entryMode & FS_S_IFMT_BIG) === FS_S_IFLNK_BIG) {
            throw new NativeError(qrDecoder ? `QR_DECODER_MODULE: ${path}` : 'NON_CORE_MODULE');
          }
          if (i === parts.length - 1) leafStat = entryStat;
        }
        const leafMode = leafStat ? ownData(leafStat, 'mode') : null;
        if (typeof leafMode !== 'bigint' || (leafMode & FS_S_IFMT_BIG) !== FS_S_IFREG_BIG) {
          throw new NativeError(qrDecoder ? `QR_DECODER_MODULE: ${path}` : 'NON_CORE_MODULE');
        }
        if (realRootSplit === null) realRootSplit = toSplitPosix(realpathNative(rootResolved));
        const realTargetSplit = toSplitPosix(realpathNative(clean));
        if (realTargetSplit.drive !== realRootSplit.drive) {
          throw new NativeError(qrDecoder ? `QR_DECODER_MODULE: ${path}` : 'NON_CORE_MODULE');
        }
        const realRel = posixRelative(realRootSplit.path, realTargetSplit.path);
        if (realRel !== path) throw new NativeError(qrDecoder ? `QR_DECODER_MODULE: ${path}` : 'NON_CORE_MODULE');
        if (qrDecoder) assertQrDecoderModule(realRel);
        else assertModuleAdmitted(realRel, profile !== null, solanaProfile !== null, worker);

        const source = readRegularUtf8Strict(clean, leafStat, qrDecoder, path);
        if (stringEndsWith(clean, '.css') && regExpExec(UNSAFE_CSS_SOURCE_RE, source) !== null) {
          throw new NativeError(`SOURCE_POLICY: ${path}`);
        }
        if ((!stringStartsWith(path, 'node_modules/') || qrDecoder) && regExpExec(JS_TS_EXT_RE, clean) !== null) {
          const inspectOpts = objectCreate(null);
          inspectOpts.allowWebSocketConstructor = profile !== null && path === LOCALNET_WEBSOCKET_MODULE;
          inspectOpts.allowFetch = solanaProfile !== null && worker && path === 'apps/web/src/solana-localnet/rpc.ts';
          inspectApplicationSource(path, source, inspectOpts);
        }
        admittedModulePaths[path] = true;
        const modRec = {};
        def(modRec, 'path', path);
        def(modRec, 'sha256', sha256Text(source));
        def(modules, moduleCount++, modRec);
      }

      const bundleIsProxy = isProxy(bundle);
      const bundleKeys = reflectOwnKeys(bundle);
      const artifactFiles = {};
      for (let bIdx = 0; bIdx < bundleKeys.length; bIdx++) {
        const bKey = bundleKeys[bIdx];
        if (typeof bKey !== 'string') continue;
        const bDesc = objectGetOwnPropertyDescriptor(bundle, bKey);
        if (!bDesc || !bDesc.enumerable) continue;
        const asset = bundleIsProxy
          ? reflectGet(bundle, bKey, bundle)
          : objectHasOwn(bDesc, 'get') ? (typeof bDesc.get === 'function' ? fnCall(bDesc.get, bundle) : undefined) : bDesc.value;
        if (typeof asset !== 'object' || asset === null) throw new NativeError('NON_CORE_MODULE');
        const assetType = readHostProp(asset, 'type');
        if (assetType === 'asset') {
          const rawOriginals = readHostProp(asset, 'originalFileNames');
          if (rawOriginals !== undefined && (!arrayIsArray(rawOriginals) || isProxy(rawOriginals))) {
            throw new NativeError('NON_CORE_MODULE');
          }
          const originals = rawOriginals !== undefined ? rawOriginals : [];
          for (let i = 0; i < originals.length; i++) {
            const oDesc = objectGetOwnPropertyDescriptor(originals, i);
            const rawOriginal = isDataDesc(oDesc) ? oDesc.value : undefined;
            if (typeof rawOriginal !== 'string' || rawOriginal.length === 0) throw new NativeError('NON_CORE_MODULE');
            if (isOptionalPackagePath(rawOriginal)) throw new NativeError('NON_CORE_MODULE');
            if (hasUnsafePathSyntax(rawOriginal) || (sep === '/' && stringIncludes(rawOriginal, '\\'))) throw new NativeError('NON_CORE_MODULE');
            const originalSlash = replaceLiteralAll(rawOriginal, '\\', '/');
            if (regExpExec(DRIVE_BARE_RE, originalSlash) !== null) throw new NativeError('NON_CORE_MODULE');
            const originalSplit = splitDrivePrefix(originalSlash);
            const originalIsAbs = isAbsolute(rawOriginal) || originalSplit.drive !== '' || stringStartsWith(originalSlash, '/');
            let resolvedPosix;
            if (originalIsAbs) {
              if (originalSplit.drive !== rootSplit.drive) throw new NativeError('NON_CORE_MODULE');
              resolvedPosix = posixNormalize(originalSplit.path);
              if (originalSplit.path !== resolvedPosix) throw new NativeError('NON_CORE_MODULE');
            } else {
              resolvedPosix = posixResolve(viteRootSplit.path, originalSlash);
            }
            const rel = posixRelative(rootSplit.path, resolvedPosix);
            if (isOptionalPackagePath(rel)) throw new NativeError('NON_CORE_MODULE');
            if (qrDecoder) assertQrDecoderModule(rel);
            else assertModuleAdmitted(rel, profile !== null, solanaProfile !== null, worker);
            const rawAssetName = readHostProp(asset, 'fileName');
            const assetName = typeof rawAssetName === 'string' ? rawAssetName : '';
            if (assetName === 'index.html') {
              if (rel !== htmlEntryRel) throw new NativeError('NON_CORE_MODULE');
            } else if (stringEndsWith(assetName, '.css')) {
              if (rel !== htmlEntryRel && admittedModulePaths[rel] !== true) throw new NativeError('NON_CORE_MODULE');
            } else {
              throw new NativeError('UNREVIEWED_MODULE_TYPE');
            }
          }
        }
        const safeName = safeArtifactPath(bKey);
        if (assetType === 'chunk') {
          const code = readHostProp(asset, 'code');
          if (typeof code !== 'string') throw new NativeError('NON_CORE_MODULE');
          def(artifactFiles, safeName, code);
        } else {
          const src = readHostProp(asset, 'source');
          if (typeof src === 'string') {
            def(artifactFiles, safeName, src);
          } else if (isUint8Array(src) && !isProxy(src)) {
            def(artifactFiles, safeName, utf8LossyDecode(src));
          } else {
            throw new NativeError('NON_CORE_MODULE');
          }
        }
      }

      sortModulesByPath(modules, moduleCount);
      let graph;
      if (qrDecoder) {
        graph = qrDecoderGraph(modules, bundle, repositoryPath);
      } else {
        graph = {};
        def(graph, 'version', 1);
        def(graph, 'scope', worker ? 'native-worker' : 'document');
        def(graph, 'modules', modules);
        def(graph, 'frameworkDomInternals', 'React DOM contains internal HTML sink code. Application token checks and browser hostile-text probes are separate evidence.');
        def(graph, 'completeXssProof', false);
      }

      const emitFile = getTrustedMethod(ctx, 'emitFile');
      if (typeof emitFile !== 'function') throw new NativeError('NON_CORE_MODULE');
      const graphAsset = {};
      def(graphAsset, 'type', 'asset');
      def(graphAsset, 'fileName', qrDecoder ? QR_DECODER_GRAPH : worker ? 'core-graph-worker.json' : 'core-graph-document.json');
      def(graphAsset, 'source', stringifySafe(graph, 2) + '\n');
      fnCall(emitFile, ctx, graphAsset);

      if (!worker) {
        const policyDoc = {};
        const pKeys = reflectOwnKeys(policy);
        for (let i = 0; i < pKeys.length; i++) {
          const k = pKeys[i];
          if (typeof k !== 'string') continue;
          const pDesc = objectGetOwnPropertyDescriptor(policy, k);
          if (pDesc && pDesc.enumerable && isDataDesc(pDesc)) def(policyDoc, k, pDesc.value);
        }
        def(policyDoc, 'releaseAcceptance', false);
        def(policyDoc, 'ReleaseEnabled', 0);
        const cpAsset = {};
        def(cpAsset, 'type', 'asset');
        def(cpAsset, 'fileName', 'content-policy.json');
        def(cpAsset, 'source', stringifySafe(policyDoc, 2) + '\n');
        fnCall(emitFile, ctx, cpAsset);

        const headerPolicy = solanaProfile ? solanaPolicy('header') : profile ? localnetPolicy('header', profile.relayOrigin) : offlinePolicy('header');
        const hpHeaders = ownData(headerPolicy, 'headers');
        if (!isPlainNonProxy(hpHeaders)) throw new NativeError('POLICY_INVALID');
        let headersSource = '/*\n';
        const hKeys = reflectOwnKeys(hpHeaders);
        for (let i = 0; i < hKeys.length; i++) {
          const k = hKeys[i];
          if (typeof k !== 'string') continue;
          const hDesc = objectGetOwnPropertyDescriptor(hpHeaders, k);
          if (hDesc && hDesc.enumerable && isDataDesc(hDesc)) headersSource += `  ${k}: ${hDesc.value}\n`;
        }
        const hAsset = {};
        def(hAsset, 'type', 'asset');
        def(hAsset, 'fileName', '_headers');
        def(hAsset, 'source', headersSource);
        fnCall(emitFile, ctx, hAsset);
      }

      // This first scan runs before final HTML emission. The build CLI scans the on-disk final set.
      inspectArtifactFiles(artifactFiles);
    })());
  });
  return plugin;
}
