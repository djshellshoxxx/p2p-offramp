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
import { isPinnedReleaseKey, isSepoliaOnly, SEPOLIA_NETWORK, SEPOLIA_RELEASE_ASSETS, SEPOLIA_RELEASE_CHANNEL, SEPOLIA_RELEASE_KEY_ID } from '../src/testnet/sepolia-network.ts';

const NativeError = Error;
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
const regExpExec = Function.prototype.call.bind(RegExp.prototype.exec);
const bufferAlloc = Buffer.alloc.bind(Buffer);
const bufferToString = Function.prototype.call.bind(Buffer.prototype.toString);
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const utf8Decode = utf8Decoder.decode.bind(utf8Decoder);
const realpathNative = realpathSync.native;
const FS_O_RDONLY = fsConstants.O_RDONLY;
const FS_O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const FS_O_NONBLOCK = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;
const FS_S_IFMT = fsConstants.S_IFMT;
const FS_S_IFREG = fsConstants.S_IFREG;
const FS_S_IFDIR = fsConstants.S_IFDIR;
const FS_S_IFLNK = fsConstants.S_IFLNK;
const isProxy = types.isProxy;
const isPromise = types.isPromise;

const HEX64_RE = /^[0-9a-f]{64}$/;
const HEX64_0X_RE = /^0x[0-9a-f]{64}$/;
const MAX_TRUST_FILE_BYTES = 4_194_304;
const CANONICAL_ABI_PATH = fileURLToPath(new URL('../../../contracts/evm/abi/BasicEscrow.json', import.meta.url));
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
  return cryptoHash('sha256', bytes, 'hex');
}

function readFdExact(fd) {
  const st = fstatSync(fd);
  const mode = ownData(st, 'mode');
  const size = ownData(st, 'size');
  if (!numberIsSafeInteger(mode) || (mode & FS_S_IFMT) !== FS_S_IFREG) throw new NativeError('NOT_REGULAR_FILE');
  if (!numberIsSafeInteger(size) || size < 0 || size > MAX_TRUST_FILE_BYTES) throw new NativeError('FILE_SIZE_INVALID');
  const buf = pinByteLength(bufferAlloc(size), size);
  let offset = 0;
  while (offset < size) {
    const n = readSync(fd, buf, offset, size - offset, null);
    if (!numberIsSafeInteger(n) || n <= 0 || n > size - offset) throw new NativeError('SHORT_READ');
    offset += n;
  }
  const eofProbe = pinByteLength(bufferAlloc(1), 1);
  if (readSync(fd, eofProbe, 0, 1, null) !== 0) throw new NativeError('FILE_GREW');
  const out = objectCreate(null);
  out.buf = buf;
  out.size = size;
  return out;
}

function readTrustFileUnderRoot(realRoot, rootPrefix, relPath) {
  const parts = splitLiteral(relPath, '/');
  let cur = realRoot;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (seg.length === 0 || seg === '.' || seg === '..') throw new NativeError('PATH_INVALID');
    cur = resolve(cur, seg);
    if (!stringStartsWith(cur, rootPrefix)) throw new NativeError('PATH_ESCAPE');
    const st = lstatSync(cur);
    const mode = ownData(st, 'mode');
    if (!numberIsSafeInteger(mode) || (mode & FS_S_IFMT) === FS_S_IFLNK) throw new NativeError('SYMLINK_REFUSED');
    if (i < parts.length - 1 && (mode & FS_S_IFMT) !== FS_S_IFDIR) throw new NativeError('NOT_DIRECTORY');
  }
  if (realpathNative(cur) !== cur) throw new NativeError('SYMLINK_REFUSED');
  const fd = openSync(cur, FS_O_RDONLY | FS_O_NOFOLLOW | FS_O_NONBLOCK);
  try {
    return readFdExact(fd);
  } finally {
    closeSync(fd);
  }
}

function readCanonicalAbi() {
  const fd = openSync(CANONICAL_ABI_PATH, FS_O_RDONLY | FS_O_NOFOLLOW | FS_O_NONBLOCK);
  try {
    return readFdExact(fd);
  } finally {
    closeSync(fd);
  }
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

/** The recorded accepted release, null when none was recorded yet; throws on a malformed or symlinked record. */
function acceptedRelease(realRoot, rootPrefix) {
  let read;
  try {
    read = readTrustFileUnderRoot(realRoot, rootPrefix, TESTNET_ACCEPTED_FILE);
  } catch (error) {
    if (error && typeof error === 'object' && ownData(error, 'code') === 'ENOENT') return null;
    throw new NativeError('ACCEPTED_INVALID');
  }
  let value;
  try {
    value = jsonParse(utf8Decode(read.buf));
  } catch {
    throw new NativeError('ACCEPTED_INVALID');
  }
  if (!isPlainNonProxy(value)) throw new NativeError('ACCEPTED_INVALID');
  const keys = reflectOwnKeys(value);
  if (keys.length !== 2) throw new NativeError('ACCEPTED_INVALID');
  let sawSeq = false;
  let sawSha = false;
  for (let i = 0; i < 2; i++) {
    const k = keys[i];
    if (typeof k !== 'string') throw new NativeError('ACCEPTED_INVALID');
    const desc = objectGetOwnPropertyDescriptor(value, k);
    if (!desc || !desc.enumerable || !isDataDesc(desc)) throw new NativeError('ACCEPTED_INVALID');
    if (k === 'sequence') sawSeq = true;
    else if (k === 'manifestSha256') sawSha = true;
    else throw new NativeError('ACCEPTED_INVALID');
  }
  if (!sawSeq || !sawSha) throw new NativeError('ACCEPTED_INVALID');
  const sequence = ownData(value, 'sequence');
  const manifestSha256 = ownData(value, 'manifestSha256');
  if (!numberIsSafeInteger(sequence) || sequence < 1 || typeof manifestSha256 !== 'string' || regExpExec(HEX64_RE, manifestSha256) === null) {
    throw new NativeError('ACCEPTED_INVALID');
  }
  const out = objectCreate(null);
  out.sequence = sequence;
  out.manifestSha256 = manifestSha256;
  return out;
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
    if (typeof pinnedKeyId !== 'string' || regExpExec(HEX64_RE, pinnedKeyId) === null || !isPinnedReleaseKey(pinnedKeyId, pinnedKeyId)) {
      return failedResult('KEY_ID');
    }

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
      rootPrefix = stringEndsWith(realRoot, sep) ? realRoot : realRoot + sep;
      keyRead = readTrustFileUnderRoot(realRoot, rootPrefix, TRUST_FILE_KEY);
      registryRead = readTrustFileUnderRoot(realRoot, rootPrefix, TRUST_FILE_REGISTRY);
      abiRead = readTrustFileUnderRoot(realRoot, rootPrefix, TRUST_FILE_ABI);
      manifestRead = readTrustFileUnderRoot(realRoot, rootPrefix, TRUST_FILE_MANIFEST);
      envelopeRead = readTrustFileUnderRoot(realRoot, rootPrefix, TRUST_FILE_ENVELOPE);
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

    const verified = await pinPromiseCtor(verifyRelease(
      toFreshUint8Array(manifestRead.buf, manifestRead.size),
      signature,
      trustedKeys,
      highest,
      verifyOpts,
    ));
    if (!isPlainNonProxy(verified) || ownData(verified, 'ok') !== true) {
      const errCode = ownData(ownData(verified, 'error'), 'code');
      return failedResult(typeof errCode === 'string' ? errCode : 'INVALID_INPUT');
    }
    const verifiedVal = ownData(verified, 'value');
    if (!isPlainNonProxy(verifiedVal)) return failedResult('INVALID_INPUT');

    // The announced keyId and the public key must name the same key: neither half of the file can be swapped alone.
    const trustedKeyId = ownData(trusted, 'keyId');
    const verifiedKeyId = ownData(verifiedVal, 'keyId');
    if (typeof trustedKeyId !== 'string' || regExpExec(HEX64_RE, trustedKeyId) === null || verifiedKeyId !== trustedKeyId) {
      return failedResult('KEY_ID');
    }
    if (verifiedKeyId !== pinnedKeyId || !isPinnedReleaseKey(verifiedKeyId, pinnedKeyId)) {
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

    const bound = await pinPromiseCtor(createReleaseRegistry(
      verifiedVal,
      TRUST_FILE_REGISTRY,
      toFreshUint8Array(registryRead.buf, registryRead.size),
    ));
    if (!isPlainNonProxy(bound) || ownData(bound, 'ok') !== true) {
      const boundCode = ownData(ownData(bound, 'error'), 'code');
      return failedResult(typeof boundCode === 'string' ? boundCode : 'INVALID_INPUT');
    }

    // The bytes matched the signed manifest; the registry must name exactly Sepolia (chain id and genesis), whatever its labels say.
    let parsed;
    try {
      parsed = parseRegistryBytes(toFreshUint8Array(registryRead.buf, registryRead.size));
    } catch {
      return failedResult('NETWORK');
    }
    const expectedGenesis = genesisHash !== undefined ? genesisHash : SEPOLIA_GENESIS;
    if (!isSepoliaOnlyPrimordial(parsed, expectedGenesis) || !isSepoliaOnly(parsed, genesisHash)) {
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
    def(valueObj, 'registry', ownData(bound, 'value'));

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

    const bundle = {};
    def(bundle, 'format', TESTNET_TRUST_FORMAT);
    def(bundle, 'keyId', keyId);
    def(bundle, 'publicKey', ownData(trusted, 'publicKey'));
    def(bundle, 'registry', bufferToString(registry, 'base64url'));
    def(bundle, 'abi', bufferToString(abi, 'base64url'));
    def(bundle, 'manifest', bufferToString(manifest, 'base64url'));
    def(bundle, 'envelope', signature);

    const summary = {};
    def(summary, 'keyId', keyId);
    def(summary, 'keyPinned', keyPinned);
    def(summary, 'sequence', ownData(signed, 'sequence'));
    def(summary, 'expiresAt', ownData(signed, 'expiresAt'));
    def(summary, 'registrySha256', sha(registry));
    def(summary, 'abiSha256', sha(abi));
    def(summary, 'manifestSha256', manifestSha256);

    const out = {};
    def(out, 'bundle', bundle);
    def(out, 'summary', summary);
    return shieldNonThenable(out);
  })());
}
