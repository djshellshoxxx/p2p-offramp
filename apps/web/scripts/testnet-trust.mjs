/**
 * Build-time loader for the Sepolia testnet trust bundle (testnet build only). Reads the owner's public testnet key,
 * the registry, the canonical escrow ABI and their signed G15 manifest from the repository, verifies them with the app's
 * own verifier before the build starts, and returns the bundle the build embeds. Missing or invalid inputs stop the build
 * (fail closed). `verifyTestnetTrust` is the single verifier shared with scripts/sepolia (sepolia:verify and the trade
 * tool): the signature, the independently pinned keyId (an unset pin refuses verification), the exact two-asset set
 * (registry and ABI, D3 Option A), the canonical ABI and the Sepolia-only network rule are checked the same way everywhere.
 */
import { hash as cryptoHash } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { types } from 'node:util';
import { createReleaseRegistry, verifyRelease } from '../../../packages/security/index.ts';
import { parseRegistryBytes } from '../../../packages/schemas/index.ts';
import { SEPOLIA_NETWORK, SEPOLIA_RELEASE_ASSETS, SEPOLIA_RELEASE_CHANNEL, SEPOLIA_RELEASE_KEY_ID } from '../src/testnet/sepolia-network.ts';

const NativeBigInt = BigInt;
const NativeError = Error;
const NativeNumber = Number;
const NativePromise = Promise;
const NativeUint8Array = Uint8Array;
const promiseProto = Promise.prototype;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIsExtensible = Object.isExtensible;
const objectPrototype = Object.prototype;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const numberIsSafeInteger = Number.isSafeInteger;
const mathFloor = Math.floor;
const dateNow = Date.now;
const jsonParse = JSON.parse;
const stringStartsWith = Function.prototype.call.bind(String.prototype.startsWith);
const stringEndsWith = Function.prototype.call.bind(String.prototype.endsWith);
const stringIndexOf = Function.prototype.call.bind(String.prototype.indexOf);
const stringSlice = Function.prototype.call.bind(String.prototype.slice);
const stringCharCodeAt = Function.prototype.call.bind(String.prototype.charCodeAt);
const regExpExec = Function.prototype.call.bind(RegExp.prototype.exec);
const bufferAlloc = Buffer.alloc.bind(Buffer);
const bufferToString = Function.prototype.call.bind(Buffer.prototype.toString);
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const utf8Decode = utf8Decoder.decode.bind(utf8Decoder);
const hashSync = cryptoHash;
const fsCloseSync = closeSync;
const fsFstatSync = fstatSync;
const fsLstatSync = lstatSync;
const fsOpenSync = openSync;
const fsReadSync = readSync;
const realpathNative = realpathSync.native;
const pathResolve = resolve;
const pathSep = sep;
const FS_O_RDONLY = fsConstants.O_RDONLY;
const FS_O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const FS_O_NONBLOCK = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;
const FS_S_IFMT_BIG = NativeBigInt(fsConstants.S_IFMT);
const FS_S_IFREG_BIG = NativeBigInt(fsConstants.S_IFREG);
const FS_S_IFDIR_BIG = NativeBigInt(fsConstants.S_IFDIR);
const FS_S_IFLNK_BIG = NativeBigInt(fsConstants.S_IFLNK);
const isProxy = types.isProxy;
const isPromise = types.isPromise;
const isUint8Array = types.isUint8Array;

const BIGINT_STAT_OPTS = objectCreate(null);
BIGINT_STAT_OPTS.bigint = true;
BIGINT_STAT_OPTS.throwIfNoEntry = true;

const BIGINT_STAT_OPT_OPTS = objectCreate(null);
BIGINT_STAT_OPT_OPTS.bigint = true;
BIGINT_STAT_OPT_OPTS.throwIfNoEntry = false;

const HEX64_RE = /^[0-9a-f]{64}$/;
const HEX64_0X_RE = /^0x[0-9a-f]{64}$/;
const CANONICAL_INT_RE = /^(?:0|[1-9][0-9]{0,15})$/;
const MAX_TRUST_FILE_BYTES = 4_194_304n;
const MAX_ACCEPTED_FILE_BYTES = 8_192n;
const CANONICAL_REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SEPOLIA_ID = SEPOLIA_NETWORK.id;
const SEPOLIA_CHAIN = SEPOLIA_NETWORK.chain;
const SEPOLIA_CHAIN_ID = SEPOLIA_NETWORK.chainIdentity;
const SEPOLIA_GENESIS = SEPOLIA_NETWORK.genesisHash;
const SEPOLIA_ENV = SEPOLIA_NETWORK.environment;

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
  if ((typeof obj !== 'object' && typeof obj !== 'function') || obj === null || isProxy(obj)) return undefined;
  const desc = objectGetOwnPropertyDescriptor(obj, key);
  return isDataDesc(desc) ? desc.value : undefined;
}

function hasObjectProtoThen() {
  return objectGetOwnPropertyDescriptor(objectPrototype, 'then') !== undefined;
}

function shieldNonThenable(obj) {
  if (typeof obj !== 'object' || obj === null || isProxy(obj) || !objectIsExtensible(obj)) return obj;
  if (!objectGetOwnPropertyDescriptor(obj, 'then')) {
    const desc = objectCreate(null);
    desc.value = undefined;
    desc.writable = true;
    desc.enumerable = false;
    desc.configurable = true;
    objectDefineProperty(obj, 'then', desc);
  }
  return obj;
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

function awaitTrustedNativePromise(invokeFn) {
  return pinPromiseCtor((async () => {
    if (hasObjectProtoThen()) return null;
    let promise;
    try {
      promise = invokeFn();
    } catch {
      return null;
    }
    if (!isSafeNativePromise(promise)) return null;
    let resolved;
    try {
      resolved = await promise;
    } catch {
      return null;
    }
    if (hasObjectProtoThen()) return null;
    const out = objectCreate(null);
    out.value = resolved;
    return out;
  })());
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

function toFreshUint8Array(buf, byteLen) {
  const out = new NativeUint8Array(byteLen);
  for (let i = 0; i < byteLen; i++) out[i] = buf[i];
  return out;
}

function bytesEqual(a, lenA, b, lenB) {
  if (lenA !== lenB) return false;
  for (let i = 0; i < lenA; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sha(bytes) {
  return hashSync('sha256', bytes, 'hex');
}

function sameRegularStat(st, expectedDev, expectedIno, expectedSize) {
  const mode = ownData(st, 'mode');
  const dev = ownData(st, 'dev');
  const ino = ownData(st, 'ino');
  const size = ownData(st, 'size');
  return typeof mode === 'bigint' && (mode & FS_S_IFMT_BIG) === FS_S_IFREG_BIG &&
    dev === expectedDev && ino === expectedIno && size === expectedSize;
}

function readTrustFileUnderRoot(realRoot, rootPrefix, relPath, maxBytesBig, optional = false) {
  const parts = splitLiteral(relPath, '/');
  let cur = realRoot;
  let leafStat = null;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (seg.length === 0 || seg === '.' || seg === '..') throw new NativeError('PATH_INVALID');
    cur = pathResolve(cur, seg);
    if (!stringStartsWith(cur, rootPrefix)) throw new NativeError('PATH_ESCAPE');
    const isOptionalLeaf = optional && i === parts.length - 1;
    let st;
    try {
      st = fsLstatSync(cur, isOptionalLeaf ? BIGINT_STAT_OPT_OPTS : BIGINT_STAT_OPTS);
    } catch {
      throw new NativeError('FILE_UNREADABLE');
    }
    if (isOptionalLeaf && st === undefined) return null;
    const mode = ownData(st, 'mode');
    if (typeof mode !== 'bigint' || (mode & FS_S_IFMT_BIG) === FS_S_IFLNK_BIG) throw new NativeError('SYMLINK_REFUSED');
    if (i < parts.length - 1) {
      if ((mode & FS_S_IFMT_BIG) !== FS_S_IFDIR_BIG) throw new NativeError('NOT_DIRECTORY');
    } else {
      if ((mode & FS_S_IFMT_BIG) !== FS_S_IFREG_BIG) throw new NativeError('NOT_REGULAR_FILE');
      leafStat = st;
    }
  }
  const leafDev = ownData(leafStat, 'dev');
  const leafIno = ownData(leafStat, 'ino');
  const leafSize = ownData(leafStat, 'size');
  if (typeof leafDev !== 'bigint' || typeof leafIno !== 'bigint' ||
      typeof leafSize !== 'bigint' || leafSize < 0n || leafSize > maxBytesBig) {
    throw new NativeError('FILE_SIZE_INVALID');
  }
  if (realpathNative(cur) !== cur) throw new NativeError('SYMLINK_REFUSED');
  const fd = fsOpenSync(cur, FS_O_RDONLY | FS_O_NOFOLLOW | FS_O_NONBLOCK);
  try {
    const preStat = fsFstatSync(fd, BIGINT_STAT_OPTS);
    if (!sameRegularStat(preStat, leafDev, leafIno, leafSize)) throw new NativeError('FILE_CHANGED');
    if (realpathNative(cur) !== cur) throw new NativeError('SYMLINK_REFUSED');
    const numSize = NativeNumber(leafSize);
    const buf = pinByteLength(bufferAlloc(numSize), numSize);
    let offset = 0;
    while (offset < numSize) {
      const n = fsReadSync(fd, buf, offset, numSize - offset, null);
      if (!numberIsSafeInteger(n) || n <= 0 || n > numSize - offset) throw new NativeError('SHORT_READ');
      offset += n;
    }
    const eofProbe = pinByteLength(bufferAlloc(1), 1);
    if (fsReadSync(fd, eofProbe, 0, 1, null) !== 0) throw new NativeError('FILE_GREW');
    const postStat = fsFstatSync(fd, BIGINT_STAT_OPTS);
    if (!sameRegularStat(postStat, leafDev, leafIno, leafSize)) throw new NativeError('FILE_CHANGED');
    const out = objectCreate(null);
    out.buf = buf;
    out.size = numSize;
    return out;
  } finally {
    fsCloseSync(fd);
  }
}

function readCanonicalAbi() {
  const realRepo = realpathNative(CANONICAL_REPO_ROOT);
  const repoPrefix = stringEndsWith(realRepo, pathSep) ? realRepo : realRepo + pathSep;
  return readTrustFileUnderRoot(realRepo, repoPrefix, TRUST_FILE_ABI, MAX_TRUST_FILE_BYTES, false);
}

/**
 * Embedded bundle format. PROPOSAL pending owner approval (D3 leaves the name to the owner): v2 adds the signed ABI bytes
 * so that one two-asset manifest verifies at build time and at runtime. Registry-only v1 bundles are refused; none was
 * ever committed or shipped. Must equal TESTNET_TRUST_FORMAT in apps/web/src/testnet/sepolia-source.ts.
 */
export const TESTNET_TRUST_FORMAT = 'p2p-offramp/testnet-trust/v2';
/** Every bundle version shares this prefix; the build-policy scan refuses any of them outside the testnet artifact. */
export const TESTNET_TRUST_FORMAT_PREFIX = 'p2p-offramp/testnet-trust/';

const rawTrustFiles = {};
def(rawTrustFiles, 'key', 'security/testnet-trust/sepolia-release-key.pub.json');
def(rawTrustFiles, 'registry', ownData(SEPOLIA_RELEASE_ASSETS, 'registry'));
def(rawTrustFiles, 'abi', ownData(SEPOLIA_RELEASE_ASSETS, 'abi'));
def(rawTrustFiles, 'manifest', 'registry/testnet/sepolia.release.json');
def(rawTrustFiles, 'envelope', 'registry/testnet/sepolia.release.sig.json');
export const TESTNET_TRUST_FILES = objectFreeze(rawTrustFiles);
const TRUST_FILE_KEY = ownData(TESTNET_TRUST_FILES, 'key');
const TRUST_FILE_REGISTRY = ownData(TESTNET_TRUST_FILES, 'registry');
const TRUST_FILE_ABI = ownData(TESTNET_TRUST_FILES, 'abi');
const TRUST_FILE_MANIFEST = ownData(TESTNET_TRUST_FILES, 'manifest');
const TRUST_FILE_ENVELOPE = ownData(TESTNET_TRUST_FILES, 'envelope');

/** Optional record of the last accepted release ({sequence, manifestSha256}); written by `sepolia:verify -- --accept`. */
export const TESTNET_ACCEPTED_FILE = 'registry/testnet/sepolia.accepted.json';

const VERIFY_OPTION_KEYS = objectCreate(null);
VERIFY_OPTION_KEYS.nowSeconds = true;
VERIFY_OPTION_KEYS.highestSequence = true;
VERIFY_OPTION_KEYS.genesisHash = true;
VERIFY_OPTION_KEYS.pinnedKeyId = true;

const LOAD_OPTION_KEYS = objectCreate(null);
LOAD_OPTION_KEYS.nowSeconds = true;
LOAD_OPTION_KEYS.pinnedKeyId = true;

function parseOptionsObject(options, allowedKeys) {
  const parsed = objectCreate(null);
  if (options === undefined) return parsed;
  if (!isPlainNonProxy(options)) return null;
  const keys = reflectOwnKeys(options);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (typeof k !== 'string' || allowedKeys[k] !== true) return null;
    const desc = objectGetOwnPropertyDescriptor(options, k);
    if (!desc || !desc.enumerable || !isDataDesc(desc)) return null;
    parsed[k] = desc.value;
  }
  return parsed;
}

/**
 * Strict flat-object JSON parser for `sepolia.accepted.json` (matching build-evm.mjs strictness):
 * rejects UTF-8 BOM, duplicate keys, `__proto__`/`constructor`/`prototype`, non-canonical integers (e.g. `1.0`, `1e0`),
 * extra/missing keys, and any nested structures.
 */
function parseStrictAcceptedJson(source) {
  let pos = 0;
  const len = source.length;
  const skipWs = () => {
    while (pos < len) {
      const c = stringCharCodeAt(source, pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) pos++;
      else break;
    }
  };
  const readString = () => {
    if (pos >= len || stringCharCodeAt(source, pos) !== 0x22) throw new NativeError('ACCEPTED_INVALID');
    const start = pos++;
    while (pos < len) {
      const c = stringCharCodeAt(source, pos++);
      if (c === 0x5c) {
        if (pos >= len) throw new NativeError('ACCEPTED_INVALID');
        pos++;
      } else if (c === 0x22) {
        let parsed;
        try {
          parsed = jsonParse(stringSlice(source, start, pos));
        } catch {
          throw new NativeError('ACCEPTED_INVALID');
        }
        if (typeof parsed !== 'string') throw new NativeError('ACCEPTED_INVALID');
        return parsed;
      } else if (c < 0x20) {
        throw new NativeError('ACCEPTED_INVALID');
      }
    }
    throw new NativeError('ACCEPTED_INVALID');
  };
  const readCanonicalInt = () => {
    const start = pos;
    while (pos < len) {
      const c = stringCharCodeAt(source, pos);
      if (c >= 0x30 && c <= 0x39) pos++;
      else break;
    }
    const raw = stringSlice(source, start, pos);
    if (regExpExec(CANONICAL_INT_RE, raw) === null) throw new NativeError('ACCEPTED_INVALID');
    const num = NativeNumber(raw);
    if (!numberIsSafeInteger(num)) throw new NativeError('ACCEPTED_INVALID');
    return num;
  };
  skipWs();
  if (pos >= len || stringCharCodeAt(source, pos) !== 0x7b) throw new NativeError('ACCEPTED_INVALID');
  pos++;
  skipWs();
  if (pos < len && stringCharCodeAt(source, pos) === 0x7d) throw new NativeError('ACCEPTED_INVALID');
  const out = objectCreate(null);
  let count = 0;
  for (;;) {
    skipWs();
    const key = readString();
    if (++count > 2 || objectHasOwn(out, key) || (key !== 'sequence' && key !== 'manifestSha256')) {
      throw new NativeError('ACCEPTED_INVALID');
    }
    skipWs();
    if (pos >= len || stringCharCodeAt(source, pos++) !== 0x3a) throw new NativeError('ACCEPTED_INVALID');
    skipWs();
    if (key === 'sequence') {
      const seq = readCanonicalInt();
      if (seq < 1) throw new NativeError('ACCEPTED_INVALID');
      out.sequence = seq;
    } else {
      const shaHex = readString();
      if (regExpExec(HEX64_RE, shaHex) === null) throw new NativeError('ACCEPTED_INVALID');
      out.manifestSha256 = shaHex;
    }
    skipWs();
    if (pos >= len) throw new NativeError('ACCEPTED_INVALID');
    const sepChar = stringCharCodeAt(source, pos++);
    if (sepChar === 0x7d) break;
    if (sepChar !== 0x2c) throw new NativeError('ACCEPTED_INVALID');
  }
  skipWs();
  if (pos !== len || count !== 2 || !objectHasOwn(out, 'sequence') || !objectHasOwn(out, 'manifestSha256')) {
    throw new NativeError('ACCEPTED_INVALID');
  }
  return out;
}

/** The recorded accepted release, null when genuinely absent (leaf ENOENT); throws on any malformed or symlinked record. */
function acceptedRelease(realRoot, rootPrefix) {
  let read;
  try {
    read = readTrustFileUnderRoot(realRoot, rootPrefix, TESTNET_ACCEPTED_FILE, MAX_ACCEPTED_FILE_BYTES, true);
  } catch {
    throw new NativeError('ACCEPTED_INVALID');
  }
  if (read === null) return null;
  let text;
  try {
    text = utf8Decode(read.buf);
  } catch {
    throw new NativeError('ACCEPTED_INVALID');
  }
  return parseStrictAcceptedJson(text);
}

function isSepoliaOnlyPrimordial(parsed, expectedGenesis) {
  if (!isPlainNonProxy(parsed)) return false;
  const networks = ownData(parsed, 'networks');
  if (!arrayIsArray(networks) || isProxy(networks) || networks.length !== 1) return false;
  const netDesc = objectGetOwnPropertyDescriptor(networks, 0);
  if (!isDataDesc(netDesc) || !isPlainNonProxy(netDesc.value)) return false;
  const net = netDesc.value;
  return ownData(net, 'id') === SEPOLIA_ID &&
    ownData(net, 'chain') === SEPOLIA_CHAIN &&
    ownData(net, 'chainIdentity') === SEPOLIA_CHAIN_ID &&
    ownData(net, 'genesisHash') === expectedGenesis &&
    ownData(net, 'environment') === SEPOLIA_ENV;
}

function failedResult(code) {
  const errorObj = {};
  def(errorObj, 'code', code);
  shieldNonThenable(errorObj);
  const res = {};
  def(res, 'ok', false);
  def(res, 'error', errorObj);
  return shieldNonThenable(res);
}

/**
 * Verifies the trust files under `root`: G15 signature by the independently pinned key, its keyId, the exact asset set
 * {registry, ABI}, the canonical ABI, then the Sepolia-only rule. When a release was accepted before (TESTNET_ACCEPTED_FILE),
 * a lower sequence, or another manifest at the accepted sequence, is RELEASE_ROLLBACK (G25 §4.3). Never throws for bad
 * input; failure codes are KEY_UNPINNED, MISSING, JSON, ACCEPTED_INVALID, KEY_ID, NETWORK or a G15 code (a registry-only
 * manifest, a manifest naming an unsupplied asset, edited bytes or a non-canonical ABI are ASSET_MISMATCH).
 * `genesisHash` is overridable only by local proofs on a node started with Sepolia's chain id.
 */
export function verifyTestnetTrust(root, options = undefined) {
  return pinPromiseCtor((async () => {
    const opts = parseOptionsObject(options, VERIFY_OPTION_KEYS);
    if (opts === null) return failedResult('INVALID_INPUT');

    const pinnedKeyId = opts.pinnedKeyId !== undefined ? opts.pinnedKeyId : SEPOLIA_RELEASE_KEY_ID;
    if (pinnedKeyId === null) return failedResult('KEY_UNPINNED');
    if (typeof pinnedKeyId !== 'string' || regExpExec(HEX64_RE, pinnedKeyId) === null) {
      return failedResult('KEY_ID');
    }

    // Fail closed if Object.prototype.then is poisoned in this realm: async helpers in packages/security return
    // frozen plain objects that PromiseResolve would pass through a poisoned Object.prototype.then.
    if (hasObjectProtoThen()) return failedResult('INVALID_INPUT');

    const nowSeconds = opts.nowSeconds !== undefined ? opts.nowSeconds : () => mathFloor(dateNow() / 1000);
    if (typeof nowSeconds !== 'function' || isProxy(nowSeconds)) return failedResult('INVALID_INPUT');

    const highestSequence = opts.highestSequence !== undefined ? opts.highestSequence : 0;
    if (!numberIsSafeInteger(highestSequence) || highestSequence < 0) return failedResult('ACCEPTED_INVALID');

    const genesisHash = opts.genesisHash;
    if (genesisHash !== undefined && (typeof genesisHash !== 'string' || regExpExec(HEX64_0X_RE, genesisHash) === null)) {
      return failedResult('NETWORK');
    }

    if (typeof root !== 'string' || root.length === 0 || stringIndexOf(root, '\0') !== -1) {
      return failedResult('MISSING');
    }

    let realRoot, rootPrefix, keyRead, registryRead, abiRead, manifestRead, envelopeRead;
    try {
      realRoot = realpathNative(root);
      rootPrefix = stringEndsWith(realRoot, pathSep) ? realRoot : realRoot + pathSep;
      keyRead = readTrustFileUnderRoot(realRoot, rootPrefix, TRUST_FILE_KEY, MAX_TRUST_FILE_BYTES, false);
      registryRead = readTrustFileUnderRoot(realRoot, rootPrefix, TRUST_FILE_REGISTRY, MAX_TRUST_FILE_BYTES, false);
      abiRead = readTrustFileUnderRoot(realRoot, rootPrefix, TRUST_FILE_ABI, MAX_TRUST_FILE_BYTES, false);
      manifestRead = readTrustFileUnderRoot(realRoot, rootPrefix, TRUST_FILE_MANIFEST, MAX_TRUST_FILE_BYTES, false);
      envelopeRead = readTrustFileUnderRoot(realRoot, rootPrefix, TRUST_FILE_ENVELOPE, MAX_TRUST_FILE_BYTES, false);
    } catch {
      return failedResult('MISSING');
    }

    let trusted, signature;
    try {
      trusted = jsonParse(utf8Decode(keyRead.buf));
      signature = jsonParse(utf8Decode(envelopeRead.buf));
      if (!isPlainNonProxy(trusted) || !isPlainNonProxy(signature)) return failedResult('JSON');
    } catch {
      return failedResult('JSON');
    }

    let accepted;
    try {
      accepted = acceptedRelease(realRoot, rootPrefix);
    } catch {
      return failedResult('ACCEPTED_INVALID');
    }

    const acceptedSeq = accepted !== null ? accepted.sequence : 0;
    const highest = acceptedSeq > highestSequence ? acceptedSeq : highestSequence;

    const trustedKeys = [];
    def(trustedKeys, 0, ownData(trusted, 'publicKey'));

    const registryAsset = {};
    def(registryAsset, 'path', TRUST_FILE_REGISTRY);
    def(registryAsset, 'bytes', toFreshUint8Array(registryRead.buf, registryRead.size));
    const abiAsset = {};
    def(abiAsset, 'path', TRUST_FILE_ABI);
    def(abiAsset, 'bytes', toFreshUint8Array(abiRead.buf, abiRead.size));
    const assets = [];
    def(assets, 0, registryAsset);
    def(assets, 1, abiAsset);

    const verifyOpts = {};
    def(verifyOpts, 'channel', SEPOLIA_RELEASE_CHANNEL);
    def(verifyOpts, 'assets', assets);
    def(verifyOpts, 'nowSeconds', nowSeconds);
    if (accepted !== null && acceptedSeq === highest) {
      def(verifyOpts, 'installedManifestSha256', accepted.manifestSha256);
    }

    const verifiedWrap = await awaitTrustedNativePromise(() => verifyRelease(
      toFreshUint8Array(manifestRead.buf, manifestRead.size),
      signature,
      trustedKeys,
      highest,
      verifyOpts,
    ));
    if (verifiedWrap === null) return failedResult('INVALID_INPUT');
    const verified = verifiedWrap.value;
    if (!isPlainNonProxy(verified) || ownData(verified, 'ok') !== true) {
      const errCode = ownData(ownData(verified, 'error'), 'code');
      return failedResult(typeof errCode === 'string' ? errCode : 'INVALID_INPUT');
    }
    const verifiedVal = ownData(verified, 'value');
    if (!isPlainNonProxy(verifiedVal)) return failedResult('INVALID_INPUT');
    const verifiedManifest = ownData(verifiedVal, 'manifest');
    const verifiedManifestSha = ownData(verifiedVal, 'manifestSha256');
    const verifiedSeq = ownData(verifiedManifest, 'sequence');
    const verifiedExp = ownData(verifiedManifest, 'expiresAt');
    if (!isPlainNonProxy(verifiedManifest) ||
        !numberIsSafeInteger(verifiedSeq) || verifiedSeq < 1 ||
        !numberIsSafeInteger(verifiedExp) || verifiedExp < 0 ||
        typeof verifiedManifestSha !== 'string' || regExpExec(HEX64_RE, verifiedManifestSha) === null) {
      return failedResult('INVALID_INPUT');
    }

    // The announced keyId and the public key must name the same key: neither half of the file can be swapped alone.
    const trustedKeyId = ownData(trusted, 'keyId');
    const verifiedKeyId = ownData(verifiedVal, 'keyId');
    if (typeof trustedKeyId !== 'string' || regExpExec(HEX64_RE, trustedKeyId) === null || verifiedKeyId !== trustedKeyId) {
      return failedResult('KEY_ID');
    }
    if (verifiedKeyId !== pinnedKeyId) {
      return failedResult('KEY_ID');
    }

    // A signed ABI other than the committed one could never be packaged by the recovery builder (build-evm.mjs), which
    // compares bytes with that file: refuse it here too, so an accepted release is always packageable.
    let canonicalAbi;
    try {
      canonicalAbi = readCanonicalAbi();
    } catch {
      return failedResult('ASSET_MISMATCH');
    }
    if (!bytesEqual(abiRead.buf, abiRead.size, canonicalAbi.buf, canonicalAbi.size)) {
      return failedResult('ASSET_MISMATCH');
    }

    const boundWrap = await awaitTrustedNativePromise(() => createReleaseRegistry(
      verifiedVal,
      TRUST_FILE_REGISTRY,
      toFreshUint8Array(registryRead.buf, registryRead.size),
    ));
    if (boundWrap === null) return failedResult('INVALID_INPUT');
    const bound = boundWrap.value;
    if (!isPlainNonProxy(bound) || ownData(bound, 'ok') !== true) {
      const boundCode = ownData(ownData(bound, 'error'), 'code');
      return failedResult(typeof boundCode === 'string' ? boundCode : 'INVALID_INPUT');
    }
    const boundRegistry = ownData(bound, 'value');
    if (typeof boundRegistry !== 'object' || boundRegistry === null || isProxy(boundRegistry)) {
      return failedResult('INVALID_INPUT');
    }

    // The bytes matched the signed manifest; the registry must name exactly Sepolia (chain id and genesis), whatever its labels say.
    let parsed;
    try {
      parsed = parseRegistryBytes(toFreshUint8Array(registryRead.buf, registryRead.size));
    } catch {
      return failedResult('NETWORK');
    }
    const expectedGenesis = genesisHash !== undefined ? genesisHash : SEPOLIA_GENESIS;
    if (!isSepoliaOnlyPrimordial(parsed, expectedGenesis)) {
      return failedResult('NETWORK');
    }

    const valueObj = {};
    def(valueObj, 'keyPinned', pinnedKeyId !== null);
    def(valueObj, 'trusted', trusted);
    def(valueObj, 'signature', signature);
    def(valueObj, 'registryBytes', registryRead.buf);
    def(valueObj, 'abiBytes', abiRead.buf);
    def(valueObj, 'manifestBytes', manifestRead.buf);
    def(valueObj, 'verified', verifiedVal);
    def(valueObj, 'registry', boundRegistry);
    shieldNonThenable(valueObj);

    const okObj = {};
    def(okObj, 'ok', true);
    def(okObj, 'value', valueObj);
    return shieldNonThenable(okObj);
  })());
}

export function loadTestnetTrust(root, options = undefined) {
  return pinPromiseCtor((async () => {
    const opts = parseOptionsObject(options, LOAD_OPTION_KEYS);
    if (opts === null) throw new NativeError('TESTNET_TRUST_INVALID: INVALID_INPUT');

    const forward = {};
    if (opts.nowSeconds !== undefined) def(forward, 'nowSeconds', opts.nowSeconds);
    if (opts.pinnedKeyId !== undefined) def(forward, 'pinnedKeyId', opts.pinnedKeyId);

    const checked = await verifyTestnetTrust(root, forward);
    if (!isPlainNonProxy(checked) || ownData(checked, 'ok') !== true) {
      const code = ownData(ownData(checked, 'error'), 'code');
      throw new NativeError(code === 'MISSING' ? 'TESTNET_TRUST_MISSING' : `TESTNET_TRUST_INVALID: ${typeof code === 'string' ? code : 'INVALID_INPUT'}`);
    }

    const val = ownData(checked, 'value');
    if (!isPlainNonProxy(val)) throw new NativeError('TESTNET_TRUST_INVALID: INVALID_INPUT');
    const keyPinned = ownData(val, 'keyPinned');
    const trusted = ownData(val, 'trusted');
    const signature = ownData(val, 'signature');
    const registry = ownData(val, 'registryBytes');
    const abi = ownData(val, 'abiBytes');
    const manifest = ownData(val, 'manifestBytes');
    const verified = ownData(val, 'verified');
    const signed = ownData(verified, 'manifest');
    const manifestSha256 = ownData(verified, 'manifestSha256');
    const keyId = ownData(trusted, 'keyId');
    const publicKey = ownData(trusted, 'publicKey');
    const sequence = ownData(signed, 'sequence');
    const expiresAt = ownData(signed, 'expiresAt');

    if (typeof keyPinned !== 'boolean' ||
        !isPlainNonProxy(trusted) ||
        !isPlainNonProxy(publicKey) ||
        !isPlainNonProxy(signature) ||
        !isPlainNonProxy(verified) ||
        !isPlainNonProxy(signed) ||
        typeof keyId !== 'string' || regExpExec(HEX64_RE, keyId) === null ||
        typeof manifestSha256 !== 'string' || regExpExec(HEX64_RE, manifestSha256) === null ||
        !numberIsSafeInteger(sequence) || sequence < 1 ||
        !numberIsSafeInteger(expiresAt) || expiresAt < 0 ||
        !isUint8Array(registry) || isProxy(registry) ||
        !isUint8Array(abi) || isProxy(abi) ||
        !isUint8Array(manifest) || isProxy(manifest)) {
      throw new NativeError('TESTNET_TRUST_INVALID: INVALID_INPUT');
    }

    // `bundle` keeps exact 7 own keys without extra non-enumerable properties (required by sepolia-source.ts).
    const bundle = {};
    def(bundle, 'format', TESTNET_TRUST_FORMAT);
    def(bundle, 'keyId', keyId);
    def(bundle, 'publicKey', publicKey);
    def(bundle, 'registry', bufferToString(registry, 'base64url'));
    def(bundle, 'abi', bufferToString(abi, 'base64url'));
    def(bundle, 'manifest', bufferToString(manifest, 'base64url'));
    def(bundle, 'envelope', signature);

    const summary = {};
    def(summary, 'keyId', keyId);
    def(summary, 'keyPinned', keyPinned);
    def(summary, 'sequence', sequence);
    def(summary, 'expiresAt', expiresAt);
    def(summary, 'registrySha256', sha(registry));
    def(summary, 'abiSha256', sha(abi));
    def(summary, 'manifestSha256', manifestSha256);
    shieldNonThenable(summary);

    const out = {};
    def(out, 'bundle', bundle);
    def(out, 'summary', summary);
    return shieldNonThenable(out);
  })());
}
