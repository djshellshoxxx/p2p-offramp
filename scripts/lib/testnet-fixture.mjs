/**
 * TEST ONLY: writes a complete, ephemeral-key Sepolia testnet trust root into a temporary directory (owner public key,
 * G11 registry with a fixture deployment, the canonical escrow ABI, and the one signed G15 manifest over both plus its
 * envelope), plus a builder for G16 terms-review documents that match it. The private key never leaves this process.
 * Never used by any build or release.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { types } from 'node:util';
import { ABI_ASSET, buildManifest, keygen, REGISTRY_ASSET, signManifest } from '../sepolia/owner-release.mjs';
import { TRUSTED_KEY_PATH } from '../sepolia/verify-release.mjs';
import { encodeCapabilities, encodePrivateAgreement, TERMS_REVIEW_FORMAT } from '../../packages/domain/index.ts';

const NativeAssertionError = assert.AssertionError;
const NativePromise = Promise;
const NativeString = String;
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
const numberIsSafeInteger = Number.isSafeInteger;
const dateNow = Date.now.bind(Date);
const mathFloor = Math.floor;
const jsonStringify = JSON.stringify;
const stringIndexOf = Function.prototype.call.bind(String.prototype.indexOf);
const stringStartsWith = Function.prototype.call.bind(String.prototype.startsWith);
const stringEndsWith = Function.prototype.call.bind(String.prototype.endsWith);
const isProxy = types.isProxy;
const isPromise = types.isPromise;
const isUint8Array = types.isUint8Array;

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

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

function assertValidRoot(root) {
  assertOk(typeof root === 'string' && root.length > 0 && stringIndexOf(root, '\0') === -1, 'root must be a non-empty path without NUL bytes');
  return resolve(root);
}

function assertInsideRoot(resolvedRoot, target) {
  const prefix = stringEndsWith(resolvedRoot, sep) ? resolvedRoot : resolvedRoot + sep;
  assertOk(stringStartsWith(target, prefix), 'target path must remain inside trust root');
  return target;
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
  def(runtime, 'keccak256', 'e'.repeat(64));
  def(runtime, 'upgradeable', false);

  const supportedAssetIds = [];
  def(supportedAssetIds, 0, 'native');

  const deployment = {};
  def(deployment, 'id', 'escrow-sepolia-v1');
  def(deployment, 'address', FIXTURE_ESCROW);
  def(deployment, 'protocolVersion', 1);
  def(deployment, 'artifactSha256', 'd'.repeat(64));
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

export function copySigningInputs(root) {
  return pinPromiseCtor((async () => {
    const resolvedRoot = assertValidRoot(root);
    const mkdirOpts = objectCreate(null);
    mkdirOpts.recursive = true;
    for (let i = 0; i < SIGNING_INPUT_LIST.length; i++) {
      const file = SIGNING_INPUT_LIST[i];
      const dest = assertInsideRoot(resolvedRoot, resolve(resolvedRoot, file));
      mkdirSync(resolve(dest, '..'), mkdirOpts);
      copyFileSync(resolve(ROOT, file), dest);
    }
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
    let abi = undefined;
    let sequence = 1;
    let owner = undefined;
    let editManifest = () => {};

    if (options !== undefined) {
      assertAllowedOwnKeys(options, TRUST_OPT_KEYS);
      if (objectHasOwn(options, 'now') && ownData(options, 'now') !== undefined) {
        now = ownData(options, 'now');
        assertOk(numberIsSafeInteger(now) && now > 0, 'now must be a positive safe integer');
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
        abi = ownData(options, 'abi');
        assertOk(typeof abi === 'string' || (isUint8Array(abi) && !isProxy(abi)), 'abi must be a string or non-Proxy Uint8Array');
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
        assertOk(typeof editManifest === 'function', 'editManifest must be a function');
      }
    }

    if (registry === undefined) registry = fixtureRegistry();
    if (owner === undefined) owner = keygen();
    const ownerKeyId = ownData(owner, 'keyId');
    const ownerPublicKey = ownData(owner, 'publicKey');
    const ownerPrivateJwk = ownData(owner, 'privateJwk');
    assertOk(typeof ownerKeyId === 'string' && ownerKeyId.length > 0, 'owner.keyId must be a non-empty string');
    assertOk(ownerPublicKey !== undefined && ownerPrivateJwk !== undefined, 'owner must include publicKey and privateJwk');

    await copySigningInputs(resolvedRoot);
    const mkdirOpts = objectCreate(null);
    mkdirOpts.recursive = true;
    const abiPath = assertInsideRoot(resolvedRoot, resolve(resolvedRoot, ABI_ASSET));
    const regPath = assertInsideRoot(resolvedRoot, resolve(resolvedRoot, REGISTRY_ASSET));
    const keyPath = assertInsideRoot(resolvedRoot, resolve(resolvedRoot, TRUSTED_KEY_PATH));
    const manifestPath = assertInsideRoot(resolvedRoot, resolve(resolvedRoot, 'registry/testnet/sepolia.release.json'));
    const sigPath = assertInsideRoot(resolvedRoot, resolve(resolvedRoot, 'registry/testnet/sepolia.release.sig.json'));

    if (abi !== undefined) writeFileSync(abiPath, abi);
    mkdirSync(resolve(regPath, '..'), mkdirOpts);
    writeFileSync(regPath, jsonStringify(registry, null, 2) + '\n');
    mkdirSync(resolve(keyPath, '..'), mkdirOpts);
    const keyDoc = {};
    def(keyDoc, 'keyId', ownerKeyId);
    def(keyDoc, 'publicKey', ownerPublicKey);
    writeFileSync(keyPath, jsonStringify(keyDoc));

    const regBytes = readFileSync(regPath);
    const abiBytes = readFileSync(abiPath);

    const manifestOpts = {};
    def(manifestOpts, 'registry', regBytes);
    def(manifestOpts, 'abi', abiBytes);
    def(manifestOpts, 'sequence', sequence);
    def(manifestOpts, 'days', days);
    def(manifestOpts, 'now', now - 60);
    def(manifestOpts, 'root', resolvedRoot);
    def(manifestOpts, 'sourceCommit', 'c'.repeat(40));
    const mBuild = pinPromiseCtor(buildManifest(manifestOpts));
    assertOk(isSafeNativePromise(mBuild), 'buildManifest must return native promise');
    const manifest = await mBuild;
    editManifest(manifest, sha);
    const signed = signManifest(ownerPrivateJwk, manifest);

    writeFileSync(manifestPath, signed.manifestBytes);
    writeFileSync(sigPath, jsonStringify(signed.envelope));

    const out = {};
    def(out, 'keyId', ownerKeyId);
    def(out, 'expiresAt', now - 60 + days * 86_400);
    def(out, 'manifestSha256', signed.envelope.manifestSha256);
    def(out, 'sequence', sequence);
    return shieldNonThenable(out);
  })());
}

/** A G16 terms-review document for the fixture deployment; deadlines relative to `nowSeconds`. */
export function fixtureTermsDocument(nowSeconds, options = undefined) {
  return pinPromiseCtor((async () => {
    assertOk(numberIsSafeInteger(nowSeconds) && nowSeconds >= 0, 'nowSeconds must be a non-negative safe integer');
    let deploymentId = 'escrow-sepolia-v1';
    if (options !== undefined) {
      assertAllowedOwnKeys(options, TERMS_OPT_KEYS);
      if (objectHasOwn(options, 'deploymentId') && ownData(options, 'deploymentId') !== undefined) {
        deploymentId = ownData(options, 'deploymentId');
        assertOk(typeof deploymentId === 'string' && deploymentId.length > 0, 'deploymentId must be a non-empty string');
      }
    }
    const orderId = 'a7'.repeat(32);
    const emptyCaps = [];
    const privateAgreement = {};
    def(privateAgreement, 'v', 1);
    def(privateAgreement, 'orderId', orderId);
    def(privateAgreement, 'revision', '1');
    def(privateAgreement, 'fiatCurrency', 'EUR');
    def(privateAgreement, 'fiatMinorUnits', '100');
    def(privateAgreement, 'fiatScale', 2);
    def(privateAgreement, 'paymentInstructions', 'SEPOLIA TESTNET FIXTURE. No fiat payment is made.');
    def(privateAgreement, 'capabilities', emptyCaps);
    def(privateAgreement, 'agreementSalt', '4b'.repeat(32));

    const privateAgreementHash = sha(encodePrivateAgreement(privateAgreement));
    const capabilitiesHash = sha(encodeCapabilities(emptyCaps));

    const terms = {};
    def(terms, 'orderId', orderId);
    def(terms, 'revision', '1');
    def(terms, 'networkId', 'sepolia');
    def(terms, 'deploymentId', deploymentId);
    def(terms, 'seller', FIXTURE_SELLER);
    def(terms, 'buyer', FIXTURE_BUYER);
    def(terms, 'assetKind', 'native');
    def(terms, 'asset', `0x${'0'.repeat(40)}`);
    def(terms, 'amountBaseUnits', '100000000000000');
    def(terms, 'privateAgreementHash', privateAgreementHash);
    def(terms, 'capabilitiesHash', capabilitiesHash);
    def(terms, 'sellerNonce', '9d'.repeat(32));
    def(terms, 'acceptBeforeSeconds', NativeString(nowSeconds + 900));
    def(terms, 'escrowExpirySeconds', NativeString(nowSeconds + 7200));

    const out = {};
    def(out, 'format', TERMS_REVIEW_FORMAT);
    def(out, 'terms', terms);
    def(out, 'privateAgreement', privateAgreement);
    return shieldNonThenable(out);
  })());
}
