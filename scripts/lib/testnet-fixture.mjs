/**
 * TEST ONLY: writes a complete, ephemeral-key Sepolia testnet trust root into a temporary directory (owner public key,
 * G11 registry with a fixture deployment, the canonical escrow ABI, and the one signed G15 manifest over both plus its
 * envelope), plus a builder for G16 terms-review documents that match it. The private key never leaves this process.
 * Never used by any build or release.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { parse as parsePath, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { types } from 'node:util';
import { ABI_ASSET, buildManifest, keygen, REGISTRY_ASSET, signManifest } from '../sepolia/owner-release.mjs';
import { TRUSTED_KEY_PATH } from '../sepolia/verify-release.mjs';
import { encodeCapabilities, encodePrivateAgreement, TERMS_REVIEW_FORMAT } from '../../packages/domain/index.ts';

const NativeAssertionError = assert.AssertionError;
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
const objectIsExtensible = Object.isExtensible;
const objectPrototype = Object.prototype;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const numberIsSafeInteger = Number.isSafeInteger;
const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER;
const dateNow = Date.now.bind(Date);
const mathFloor = Math.floor;
const jsonStringify = JSON.stringify;
const stringIndexOf = Function.prototype.call.bind(String.prototype.indexOf);
const stringStartsWith = Function.prototype.call.bind(String.prototype.startsWith);
const stringEndsWith = Function.prototype.call.bind(String.prototype.endsWith);
const stringSplit = Function.prototype.call.bind(String.prototype.split);
const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype);
const typedArrayByteLengthGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength').get);
const hashProto = objectGetPrototypeOf(createHash('sha256'));
const hashUpdate = Function.prototype.call.bind(hashProto.update);
const hashDigest = Function.prototype.call.bind(hashProto.digest);
const utf8Encoder = new TextEncoder();
const utf8Encode = utf8Encoder.encode.bind(utf8Encoder);
const FS_O_WRONLY = fsConstants.O_WRONLY;
const FS_O_CREAT = fsConstants.O_CREAT;
const FS_O_TRUNC = fsConstants.O_TRUNC;
const FS_O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const FS_O_NONBLOCK = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;
const FS_S_IFMT = fsConstants.S_IFMT;
const FS_S_IFDIR = fsConstants.S_IFDIR;
const FS_S_IFREG = fsConstants.S_IFREG;
const isProxy = types.isProxy;
const isPromise = types.isPromise;
const isUint8Array = types.isUint8Array;

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RESOLVED_REPO_ROOT = resolve(ROOT);
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const FIXTURE_KECCAK = 'e'.repeat(64);
const FIXTURE_ARTIFACT_SHA = 'd'.repeat(64);
const FIXTURE_SOURCE_COMMIT = 'c'.repeat(40);
const FIXTURE_ORDER_ID = 'a7'.repeat(32);
const FIXTURE_AGREEMENT_SALT = '4b'.repeat(32);
const FIXTURE_SELLER_NONCE = '9d'.repeat(32);

function sha(bytes) {
  const h = createHash('sha256');
  hashUpdate(h, bytes);
  return hashDigest(h, 'hex');
}

const REGISTRY_OPT_KEYS = objectCreate(null);
REGISTRY_OPT_KEYS.environment = true;

const TRUST_OPT_KEYS = objectCreate(null);
TRUST_OPT_KEYS.now = true;
TRUST_OPT_KEYS.days = true;
TRUST_OPT_KEYS.registry = true;
TRUST_OPT_KEYS.abi = true;
TRUST_OPT_KEYS.sequence = true;
TRUST_OPT_KEYS.owner = true;
TRUST_OPT_KEYS.editManifest = true;

const TERMS_OPT_KEYS = objectCreate(null);
TERMS_OPT_KEYS.deploymentId = true;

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

function toNullProtoJsonTree(value, depth = 0) {
  assertOk(depth <= 64, 'JSON nesting limit exceeded');
  assertOk(typeof value !== 'bigint', 'JSON value must not be a BigInt');
  if (value === null || typeof value !== 'object') return value;
  assertOk(!isProxy(value), 'JSON value must not be a Proxy');
  if (arrayIsArray(value)) {
    const arr = [];
    for (let i = 0; i < value.length; i++) {
      const desc = objectGetOwnPropertyDescriptor(value, i);
      assertOk(isDataDesc(desc), 'JSON array element must be an own data property');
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
    assertOk(isDataDesc(desc), 'JSON object property must be a data descriptor');
    assertOk(k !== 'toJSON' || typeof desc.value !== 'function', 'JSON object must not define callable toJSON');
    if (desc.value !== undefined) {
      out[k] = toNullProtoJsonTree(desc.value, depth + 1);
    }
  }
  return out;
}

function stringifySafe(value, space = undefined) {
  return jsonStringify(toNullProtoJsonTree(value), null, space);
}

function assertAllowedOwnKeys(obj, allowed) {
  assertOk(isPlainNonProxy(obj), 'options must be a non-Proxy plain object');
  const keys = reflectOwnKeys(obj);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    assertOk(typeof key === 'string' && allowed[key] === true, 'unexpected option key');
    const desc = objectGetOwnPropertyDescriptor(obj, key);
    assertOk(isDataDesc(desc) && desc.enumerable, 'option must be own enumerable data');
  }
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

function assertValidRoot(root) {
  assertOk(typeof root === 'string' && root.length > 0 && stringIndexOf(root, '\0') === -1, 'root must be a non-empty path without NUL bytes');
  const resolved = resolve(root);
  const parsed = parsePath(resolved);
  assertOk(resolved !== parsed.root, 'trust root must not be the filesystem root');
  assertOk(resolved !== RESOLVED_REPO_ROOT, 'trust root must not be the live repository root');
  return resolved;
}

function ensureSafeRoot(resolvedRoot) {
  let exists = true;
  try {
    const st = lstatSync(resolvedRoot);
    const mode = ownData(st, 'mode');
    assertOk(numberIsSafeInteger(mode) && (mode & FS_S_IFMT) === FS_S_IFDIR, 'trust root must be a real directory, not a symlink or file');
  } catch (err) {
    if (err && ownData(err, 'code') === 'ENOENT') exists = false;
    else throw err;
  }
  if (!exists) {
    const mkdirOpts = objectCreate(null);
    mkdirOpts.recursive = true;
    mkdirSync(resolvedRoot, mkdirOpts);
    const st = lstatSync(resolvedRoot);
    const mode = ownData(st, 'mode');
    assertOk(numberIsSafeInteger(mode) && (mode & FS_S_IFMT) === FS_S_IFDIR, 'trust root must be a real directory');
  }
  const realRoot = realpathSync(resolvedRoot);
  assertOk(realRoot !== parsePath(realRoot).root && realRoot !== realpathSync(RESOLVED_REPO_ROOT), 'resolved trust root must not escape to system or repository root');
  return realRoot;
}

function writeFileNoFollow(realRoot, relPath, bytes) {
  const rootPrefix = stringEndsWith(realRoot, sep) ? realRoot : realRoot + sep;
  const segments = stringSplit(relPath, '/');
  assertOk(segments.length >= 1, 'relative target path must not be empty');
  let cur = realRoot;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    assertOk(seg.length > 0 && seg !== '.' && seg !== '..', 'invalid relative path segment');
    cur = resolve(cur, seg);
    assertOk(stringStartsWith(cur, rootPrefix), 'intermediate path escaped trust root');
    let dirExists = true;
    try {
      const st = lstatSync(cur);
      const mode = ownData(st, 'mode');
      assertOk(numberIsSafeInteger(mode) && (mode & FS_S_IFMT) === FS_S_IFDIR, 'intermediate path must be a real directory, not a symlink');
    } catch (err) {
      if (err && ownData(err, 'code') === 'ENOENT') dirExists = false;
      else throw err;
    }
    if (!dirExists) mkdirSync(cur);
    const realCur = realpathSync(cur);
    assertOk(stringStartsWith(realCur, rootPrefix), 'canonical intermediate directory escaped trust root');
  }
  const filename = segments[segments.length - 1];
  assertOk(filename.length > 0 && filename !== '.' && filename !== '..', 'invalid target filename');
  const target = resolve(cur, filename);
  assertOk(stringStartsWith(target, rootPrefix), 'target file escaped trust root');
  try {
    const st = lstatSync(target);
    const mode = ownData(st, 'mode');
    assertOk(numberIsSafeInteger(mode) && (mode & FS_S_IFMT) === FS_S_IFREG, 'target file must be a regular file, not a symlink or directory');
  } catch (err) {
    if (!err || ownData(err, 'code') !== 'ENOENT') throw err;
  }
  const fd = openSync(target, FS_O_WRONLY | FS_O_CREAT | FS_O_TRUNC | FS_O_NOFOLLOW | FS_O_NONBLOCK, 0o644);
  try {
    const st = fstatSync(fd);
    const mode = ownData(st, 'mode');
    assertOk(numberIsSafeInteger(mode) && (mode & FS_S_IFMT) === FS_S_IFREG, 'opened target must be a regular file');
    writeFileSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
}

export const FIXTURE_ESCROW = `0x${'5e'.repeat(20)}`;
export const FIXTURE_SELLER = '0xacf7b7c8271e99b3be70c3f476c7c20963e06b8e';
export const FIXTURE_BUYER = '0x3b0d3efcce062566bd2a28c2f2bba7e1d1504ee5';

export function fixtureRegistry(options = undefined) {
  let environment = 'testnet';
  if (options !== undefined) {
    assertAllowedOwnKeys(options, REGISTRY_OPT_KEYS);
    if (objectHasOwn(options, 'environment')) {
      const envVal = ownData(options, 'environment');
      if (envVal !== undefined) {
        assertOk(typeof envVal === 'string' && envVal.length > 0, 'environment must be a non-empty string');
        environment = envVal;
      }
    }
  }
  const endpoint = {};
  def(endpoint, 'id', 'sepolia-public');
  def(endpoint, 'url', 'https://ethereum-sepolia-rpc.publicnode.com/');
  const endpoints = [];
  def(endpoints, 0, endpoint);

  const finality = {};
  def(finality, 'kind', 'evm-finalized-tag');

  const asset = {};
  def(asset, 'id', 'native');
  def(asset, 'kind', 'native');
  def(asset, 'address', null);
  def(asset, 'decimals', 18);
  def(asset, 'transferPolicy', 'exact-transfer');
  const assets = [];
  def(assets, 0, asset);

  const runtime = {};
  def(runtime, 'kind', 'evm-code');
  def(runtime, 'keccak256', FIXTURE_KECCAK);
  def(runtime, 'upgradeable', false);

  const supportedAssetIds = [];
  def(supportedAssetIds, 0, 'native');

  const deployment = {};
  def(deployment, 'id', 'escrow-sepolia-v1');
  def(deployment, 'address', FIXTURE_ESCROW);
  def(deployment, 'protocolVersion', 1);
  def(deployment, 'artifactSha256', FIXTURE_ARTIFACT_SHA);
  def(deployment, 'runtime', runtime);
  def(deployment, 'supportedAssetIds', supportedAssetIds);
  const deployments = [];
  def(deployments, 0, deployment);

  const network = {};
  def(network, 'id', 'sepolia');
  def(network, 'chain', 'evm');
  def(network, 'chainIdentity', '11155111');
  def(network, 'genesisHash', '0x25a5cc106eea7138acab33231d7160d69cb777ee0c2c553fcddf5138993e6dd9');
  def(network, 'endpoints', endpoints);
  def(network, 'finality', finality);
  def(network, 'assets', assets);
  def(network, 'deployments', deployments);
  def(network, 'environment', environment);
  const networks = [];
  def(networks, 0, network);

  const out = {};
  def(out, 'version', 1);
  def(out, 'releaseId', 'sepolia-testnet-fixture');
  def(out, 'networks', networks);
  return out;
}

const SIGNING_INPUT_LIST = ['contracts/evm/foundry.toml', 'package-lock.json', 'THIRD_PARTY_NOTICES.md', ABI_ASSET];
/** Files a signing root needs besides the trust files (manifest digests and the canonical ABI asset). */
export const SIGNING_INPUTS = objectFreeze(['contracts/evm/foundry.toml', 'package-lock.json', 'THIRD_PARTY_NOTICES.md', ABI_ASSET]);

function copySigningInputsSync(resolvedRoot) {
  const realRoot = ensureSafeRoot(resolvedRoot);
  let canonicalAbiBytes = null;
  for (let i = 0; i < SIGNING_INPUT_LIST.length; i++) {
    const file = SIGNING_INPUT_LIST[i];
    const sourceBytes = readFileSync(resolve(ROOT, file));
    writeFileNoFollow(realRoot, file, sourceBytes);
    if (file === ABI_ASSET) canonicalAbiBytes = sourceBytes;
  }
  const result = objectCreate(null);
  result.realRoot = realRoot;
  result.canonicalAbiBytes = canonicalAbiBytes;
  return result;
}

export function copySigningInputs(root) {
  return pinPromiseCtor((async () => {
    const resolvedRoot = assertValidRoot(root);
    copySigningInputsSync(resolvedRoot);
  })());
}

/**
 * Writes the trust root under `root`; `now` (unix seconds) anchors the manifest window [now - 60, now + days]. Signs
 * whatever `registry` and `abi` are given (no owner-tool checks), so tests can model a key that signed a wrong registry or
 * ABI. `owner` (a keygen() result) reuses a key across roots; `editManifest(manifest, sha)` models adversarial manifests,
 * for example a registry-only asset list or one naming an asset that is never supplied.
 */
export function writeTestnetTrust(root, options = undefined) {
  return pinPromiseCtor((async () => {
    const resolvedRoot = assertValidRoot(root);
    let now = mathFloor(dateNow() / 1000);
    let days = 30;
    let registry = undefined;
    let abiBytesOverride = null;
    let sequence = 1;
    let owner = undefined;
    let editManifest = () => {};

    if (options !== undefined) {
      assertAllowedOwnKeys(options, TRUST_OPT_KEYS);
      if (objectHasOwn(options, 'now') && ownData(options, 'now') !== undefined) {
        now = ownData(options, 'now');
        assertOk(numberIsSafeInteger(now) && now >= 60, 'now must be a safe integer >= 60');
      }
      if (objectHasOwn(options, 'days') && ownData(options, 'days') !== undefined) {
        days = ownData(options, 'days');
        assertOk(numberIsSafeInteger(days) && days > 0, 'days must be a positive safe integer');
      }
      if (objectHasOwn(options, 'registry') && ownData(options, 'registry') !== undefined) {
        registry = ownData(options, 'registry');
        assertOk(isPlainNonProxy(registry), 'registry must be a non-Proxy plain object');
      }
      if (objectHasOwn(options, 'abi') && ownData(options, 'abi') !== undefined) {
        const rawAbi = ownData(options, 'abi');
        if (typeof rawAbi === 'string') {
          abiBytesOverride = utf8Encode(rawAbi);
        } else {
          assertOk(isUint8Array(rawAbi) && !isProxy(rawAbi), 'abi must be a string or non-Proxy Uint8Array');
          // Snapshot caller bytes synchronously before any await to prevent async mutation TOCTOU.
          const len = typedArrayByteLengthGet(rawAbi);
          const copy = new NativeUint8Array(len);
          for (let i = 0; i < len; i++) copy[i] = rawAbi[i];
          abiBytesOverride = copy;
        }
      }
      if (objectHasOwn(options, 'sequence') && ownData(options, 'sequence') !== undefined) {
        sequence = ownData(options, 'sequence');
        assertOk(numberIsSafeInteger(sequence) && sequence >= 1, 'sequence must be a positive safe integer');
      }
      if (objectHasOwn(options, 'owner') && ownData(options, 'owner') !== undefined) {
        owner = ownData(options, 'owner');
        assertOk(isPlainNonProxy(owner), 'owner must be a non-Proxy plain object');
      }
      if (objectHasOwn(options, 'editManifest') && ownData(options, 'editManifest') !== undefined) {
        editManifest = ownData(options, 'editManifest');
        assertOk(typeof editManifest === 'function' && !isProxy(editManifest), 'editManifest must be a non-Proxy function');
      }
    }

    const spanSeconds = days * 86_400;
    const createdAt = now - 60;
    const expiresAt = createdAt + spanSeconds;
    assertOk(numberIsSafeInteger(spanSeconds) && numberIsSafeInteger(expiresAt) && expiresAt > createdAt,
      'manifest validity window overflows safe integer seconds');

    if (registry === undefined) registry = fixtureRegistry();
    if (owner === undefined) owner = keygen();
    const ownerKeyId = ownData(owner, 'keyId');
    const ownerPublicKey = ownData(owner, 'publicKey');
    const ownerPrivateJwk = ownData(owner, 'privateJwk');
    assertOk(typeof ownerKeyId === 'string' && ownerKeyId.length > 0, 'owner.keyId must be a non-empty string');
    assertOk(isPlainNonProxy(ownerPublicKey) && isPlainNonProxy(ownerPrivateJwk), 'owner publicKey and privateJwk must be non-Proxy plain objects');
    // Snapshot private JWK into a null-prototype tree synchronously before any disk writes or await to prevent prototype inheritance, nested traps, and async mutation TOCTOU.
    const privateJwkSnapshot = toNullProtoJsonTree(ownerPrivateJwk);
    assertOk(
      typeof privateJwkSnapshot.kty === 'string' &&
      typeof privateJwkSnapshot.crv === 'string' &&
      typeof privateJwkSnapshot.x === 'string' &&
      typeof privateJwkSnapshot.y === 'string' &&
      typeof privateJwkSnapshot.d === 'string',
      'owner.privateJwk must carry own string EC JWK fields (kty, crv, x, y, d)',
    );

    // Serialize registry & key document synchronously before any await or disk write.
    const regBytes = utf8Encode(stringifySafe(registry, 2) + '\n');
    const keyDoc = objectCreate(null);
    keyDoc.keyId = ownerKeyId;
    keyDoc.publicKey = ownerPublicKey;
    const keyBytes = utf8Encode(stringifySafe(keyDoc));

    const { realRoot, canonicalAbiBytes } = copySigningInputsSync(resolvedRoot);
    const abiBytes = abiBytesOverride !== null ? abiBytesOverride : canonicalAbiBytes;
    if (abiBytesOverride !== null) writeFileNoFollow(realRoot, ABI_ASSET, abiBytesOverride);
    writeFileNoFollow(realRoot, REGISTRY_ASSET, regBytes);
    writeFileNoFollow(realRoot, TRUSTED_KEY_PATH, keyBytes);

    const manifestOpts = objectCreate(null);
    manifestOpts.registry = regBytes;
    manifestOpts.abi = abiBytes;
    manifestOpts.sequence = sequence;
    manifestOpts.days = days;
    manifestOpts.now = createdAt;
    manifestOpts.root = realRoot;
    manifestOpts.sourceCommit = FIXTURE_SOURCE_COMMIT;
    const mBuild = pinPromiseCtor(buildManifest(manifestOpts));
    assertOk(isSafeNativePromise(mBuild), 'buildManifest must return native promise');
    const manifest = await mBuild;
    assertOk(isPlainNonProxy(manifest), 'buildManifest must return a non-Proxy plain object');
    assertOk(editManifest(manifest, sha) === undefined, 'editManifest must be synchronous and return undefined');
    const signed = signManifest(privateJwkSnapshot, manifest);
    assertOk(isPlainNonProxy(signed), 'signManifest must return a non-Proxy plain object');
    const manifestBytes = ownData(signed, 'manifestBytes');
    const envelope = ownData(signed, 'envelope');
    assertOk(isUint8Array(manifestBytes) && !isProxy(manifestBytes), 'signed.manifestBytes must be a Uint8Array');
    assertOk(isPlainNonProxy(envelope), 'signed.envelope must be a non-Proxy plain object');
    const manifestSha256 = ownData(envelope, 'manifestSha256');
    assertOk(typeof manifestSha256 === 'string' && manifestSha256.length === 64, 'signed.envelope.manifestSha256 must be a 64-hex digest');

    writeFileNoFollow(realRoot, 'registry/testnet/sepolia.release.json', manifestBytes);
    writeFileNoFollow(realRoot, 'registry/testnet/sepolia.release.sig.json', utf8Encode(stringifySafe(envelope)));

    const out = {};
    def(out, 'keyId', ownerKeyId);
    def(out, 'expiresAt', expiresAt);
    def(out, 'manifestSha256', manifestSha256);
    def(out, 'sequence', sequence);
    return shieldNonThenable(out);
  })());
}

/** A G16 terms-review document for the fixture deployment; deadlines relative to `nowSeconds`. */
export function fixtureTermsDocument(nowSeconds, options = undefined) {
  return pinPromiseCtor((async () => {
    assertOk(numberIsSafeInteger(nowSeconds) && nowSeconds >= 0 && nowSeconds <= MAX_SAFE_INT - 7200,
      'nowSeconds must be a non-negative safe integer within deadline bounds');
    let deploymentId = 'escrow-sepolia-v1';
    if (options !== undefined) {
      assertAllowedOwnKeys(options, TERMS_OPT_KEYS);
      if (objectHasOwn(options, 'deploymentId') && ownData(options, 'deploymentId') !== undefined) {
        deploymentId = ownData(options, 'deploymentId');
        assertOk(typeof deploymentId === 'string' && deploymentId.length > 0, 'deploymentId must be a non-empty string');
      }
    }
    const emptyCaps = [];
    const privateAgreement = {};
    def(privateAgreement, 'v', 1);
    def(privateAgreement, 'orderId', FIXTURE_ORDER_ID);
    def(privateAgreement, 'revision', '1');
    def(privateAgreement, 'fiatCurrency', 'EUR');
    def(privateAgreement, 'fiatMinorUnits', '100');
    def(privateAgreement, 'fiatScale', 2);
    def(privateAgreement, 'paymentInstructions', 'SEPOLIA TESTNET FIXTURE. No fiat payment is made.');
    def(privateAgreement, 'capabilities', emptyCaps);
    def(privateAgreement, 'agreementSalt', FIXTURE_AGREEMENT_SALT);

    const privateAgreementHash = sha(encodePrivateAgreement(privateAgreement));
    const capabilitiesHash = sha(encodeCapabilities(emptyCaps));

    const terms = {};
    def(terms, 'orderId', FIXTURE_ORDER_ID);
    def(terms, 'revision', '1');
    def(terms, 'networkId', 'sepolia');
    def(terms, 'deploymentId', deploymentId);
    def(terms, 'seller', FIXTURE_SELLER);
    def(terms, 'buyer', FIXTURE_BUYER);
    def(terms, 'assetKind', 'native');
    def(terms, 'asset', ZERO_ADDRESS);
    def(terms, 'amountBaseUnits', '100000000000000');
    def(terms, 'privateAgreementHash', privateAgreementHash);
    def(terms, 'capabilitiesHash', capabilitiesHash);
    def(terms, 'sellerNonce', FIXTURE_SELLER_NONCE);
    def(terms, 'acceptBeforeSeconds', NativeString(nowSeconds + 900));
    def(terms, 'escrowExpirySeconds', NativeString(nowSeconds + 7200));

    const out = {};
    def(out, 'format', TERMS_REVIEW_FORMAT);
    def(out, 'terms', terms);
    def(out, 'privateAgreement', privateAgreement);
    return shieldNonThenable(out);
  })());
}
