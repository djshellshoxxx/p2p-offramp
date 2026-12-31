/**
 * TEST ONLY: run through with-test-sepolia-pin.mjs. For each prepared trust root it calls the ordinary entry points with
 * their default (source) pin and no other override: verifyTestnetTrust (sepolia:verify, trade tool), verifySepoliaRelease,
 * loadTestnetTrust (testnet build), sepoliaRegistrySource (app runtime) and buildConfiguredEvmRecovery (maintained
 * recovery builder). Any network attempt is counted; none is expected. Returns one row of outcome codes per case.
 */
import { hash as cryptoHash } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute as pathIsAbsoluteImport, resolve as pathResolveImport } from 'node:path';
import { types as utilTypes } from 'node:util';
import { loadTestnetTrust, TESTNET_TRUST_FILES, verifyTestnetTrust } from '../../apps/web/scripts/testnet-trust.mjs';
import { sepoliaRegistrySource } from '../../apps/web/src/testnet/sepolia-source.ts';
import { SEPOLIA_RELEASE_KEY_ID } from '../../apps/web/src/testnet/sepolia-network.ts';
import { buildConfiguredEvmRecovery } from '../recovery/build-evm.mjs';
import { verifySepoliaRelease } from '../sepolia/verify-release.mjs';

const MAX_CASES = 1000;
const MAX_ASSET_BYTES = 16 * 1024 * 1024;

const NativeError = Error;
const NativePromise = Promise;
const NativeBigInt = BigInt;
const NativeTextDecoder = TextDecoder;
const bufferAllocUnsafe = Buffer.allocUnsafe;
const bufferToString = Buffer.prototype.toString;
const arrayIsArray = Array.isArray;
const jsonParse = JSON.parse;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectPrototype = Object.prototype;
const reflectDeleteProperty = Reflect.deleteProperty;
const stringIndexOf = String.prototype.indexOf;
const stringSlice = String.prototype.slice;
const textDecode = NativeTextDecoder.prototype.decode;
const fnCall = Function.prototype.call.bind(Function.prototype.call);
const fnApply = Function.prototype.call.bind(Function.prototype.apply);
const isProxy = utilTypes.isProxy;

const hashSync = cryptoHash;
const fsOpenSync = openSync;
const fsFstatSync = fstatSync;
const fsLstatSync = lstatSync;
const fsReadSync = readSync;
const fsCloseSync = closeSync;
const pathIsAbsolute = pathIsAbsoluteImport;
const pathResolve = pathResolveImport;

const runVerifyTestnetTrust = verifyTestnetTrust;
const runVerifySepoliaRelease = verifySepoliaRelease;
const runLoadTestnetTrust = loadTestnetTrust;
const runSepoliaRegistrySource = sepoliaRegistrySource;
const runBuildConfiguredEvmRecovery = buildConfiguredEvmRecovery;
const pinnedKeySnapshot = SEPOLIA_RELEASE_KEY_ID;
const trustKeyPath = TESTNET_TRUST_FILES.key;
const trustRegistryPath = TESTNET_TRUST_FILES.registry;
const trustAbiPath = TESTNET_TRUST_FILES.abi;
const trustManifestPath = TESTNET_TRUST_FILES.manifest;
const trustEnvelopePath = TESTNET_TRUST_FILES.envelope;

const O_RDONLY = fsConstants.O_RDONLY;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fsConstants.O_NONBLOCK ?? 0;
const S_IFMT_BIG = NativeBigInt(fsConstants.S_IFMT);
const S_IFREG_BIG = NativeBigInt(fsConstants.S_IFREG);
const S_IFDIR_BIG = NativeBigInt(fsConstants.S_IFDIR);
const STAT_OPTS = objectCreate(null);
STAT_OPTS.bigint = true;
const OPTIONAL_STAT_OPTS = objectCreate(null);
OPTIONAL_STAT_OPTS.bigint = true;
OPTIONAL_STAT_OPTS.throwIfNoEntry = false;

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

function shieldNonThenable(obj) {
  objectDefineProperty(obj, 'then', {
    __proto__: null,
    value: undefined,
    writable: false,
    enumerable: false,
    configurable: false,
  });
  return obj;
}

function assertNoObjectProtoThen() {
  if (objectGetOwnPropertyDescriptor(objectPrototype, 'then') !== undefined) {
    throw new NativeError('SCENARIO_OBJECT_PROTO_THEN');
  }
}

function ownData(obj, key) {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function') || isProxy(obj)) {
    throw new NativeError('SCENARIO_INVALID_INPUT');
  }
  const desc = objectGetOwnPropertyDescriptor(obj, key);
  if (desc === undefined) return { __proto__: null, present: false, value: undefined };
  if (objectGetOwnPropertyDescriptor(desc, 'value') === undefined) {
    throw new NativeError('SCENARIO_INVALID_INPUT');
  }
  return { __proto__: null, present: true, value: desc.value };
}

function readRegularBytesNoFollow(filePath) {
  const fd = fsOpenSync(filePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const pre = fsFstatSync(fd, STAT_OPTS);
    if ((pre.mode & S_IFMT_BIG) !== S_IFREG_BIG) throw new NativeError('SCENARIO_NOT_REGULAR_FILE');
    if (pre.size < 0n || pre.size > NativeBigInt(MAX_ASSET_BYTES)) throw new NativeError('SCENARIO_FILE_TOO_LARGE');
    const size = Number(pre.size);
    const buf = pinByteLength(bufferAllocUnsafe(size), size);
    let offset = 0;
    while (offset < size) {
      const n = fsReadSync(fd, buf, offset, size - offset, null);
      if (n <= 0) throw new NativeError('SCENARIO_SHORT_READ');
      offset += n;
    }
    const probe = pinByteLength(bufferAllocUnsafe(1), 1);
    if (fsReadSync(fd, probe, 0, 1, null) !== 0) throw new NativeError('SCENARIO_FILE_GREW');
    const post = fsFstatSync(fd, STAT_OPTS);
    if (post.dev !== pre.dev || post.ino !== pre.ino || post.size !== pre.size) {
      throw new NativeError('SCENARIO_FILE_CHANGED');
    }
    return buf;
  } finally {
    fsCloseSync(fd);
  }
}

function readUnderRoot(root, relPath) {
  const rootSt = fsLstatSync(root, STAT_OPTS);
  if ((rootSt.mode & S_IFMT_BIG) !== S_IFDIR_BIG) throw new NativeError('SCENARIO_ROOT_NOT_DIR');
  let cur = root;
  let pos = 0;
  while (pos < relPath.length) {
    const slash = fnCall(stringIndexOf, relPath, '/', pos);
    if (slash === -1) break;
    const seg = fnCall(stringSlice, relPath, pos, slash);
    if (seg.length === 0 || seg === '.' || seg === '..') throw new NativeError('SCENARIO_INVALID_RELPATH');
    cur = pathResolve(cur, seg);
    const dirSt = fsLstatSync(cur, STAT_OPTS);
    if ((dirSt.mode & S_IFMT_BIG) !== S_IFDIR_BIG) throw new NativeError('SCENARIO_SYMLINK_DIR');
    pos = slash + 1;
  }
  const leaf = fnCall(stringSlice, relPath, pos);
  if (leaf.length === 0 || leaf === '.' || leaf === '..') throw new NativeError('SCENARIO_INVALID_RELPATH');
  return readRegularBytesNoFollow(pathResolve(cur, leaf));
}

function sha256Hex(bytes) {
  return hashSync('sha256', bytes, 'hex');
}

function optionalSha(filePath) {
  const st = fsLstatSync(filePath, OPTIONAL_STAT_OPTS);
  if (st === undefined) return null;
  if ((st.mode & S_IFMT_BIG) !== S_IFREG_BIG) throw new NativeError('SCENARIO_NOT_REGULAR_FILE');
  return sha256Hex(readRegularBytesNoFollow(filePath));
}

/** The bundle exactly as the build would embed it (v2, or the legacy registry-only v1 shape), without the build's checks. */
function bundleFrom(root, legacy) {
  const trusted = jsonParse(fnCall(textDecode, strictUtf8, readUnderRoot(root, trustKeyPath)));
  const trustedKeyId = ownData(trusted, 'keyId');
  const trustedPublicKey = ownData(trusted, 'publicKey');
  const registryB64 = fnCall(bufferToString, readUnderRoot(root, trustRegistryPath), 'base64url');
  const manifestB64 = fnCall(bufferToString, readUnderRoot(root, trustManifestPath), 'base64url');
  const envelope = jsonParse(fnCall(textDecode, strictUtf8, readUnderRoot(root, trustEnvelopePath)));

  // Exact plain object with 6 (legacy v1) or 7 (v2) own keys — matches sepolia-source.ts Reflect.ownKeys check.
  const bundle = {};
  defData(bundle, 'format', legacy ? 'p2p-offramp/testnet-trust/v1' : 'p2p-offramp/testnet-trust/v2');
  defData(bundle, 'keyId', trustedKeyId.value);
  defData(bundle, 'publicKey', trustedPublicKey.value);
  defData(bundle, 'registry', registryB64);
  if (!legacy) {
    defData(bundle, 'abi', fnCall(bufferToString, readUnderRoot(root, trustAbiPath), 'base64url'));
  }
  defData(bundle, 'manifest', manifestB64);
  defData(bundle, 'envelope', envelope);
  return bundle;
}

function isSafePath(value) {
  return typeof value === 'string' && value.length > 0 && fnCall(stringIndexOf, value, '\0') === -1 && pathIsAbsolute(value);
}

function isSafeCaseName(value) {
  return typeof value === 'string' && value.length > 0 && value !== '__proto__' && value !== 'constructor' && value !== 'prototype';
}

async function runInternal(input) {
  assertNoObjectProtoThen();
  if (input === null || typeof input !== 'object' || isProxy(input) || arrayIsArray(input)) {
    throw new NativeError('SCENARIO_INVALID_INPUT');
  }
  const casesProp = ownData(input, 'cases');
  if (!casesProp.present || !arrayIsArray(casesProp.value) || isProxy(casesProp.value) || casesProp.value.length > MAX_CASES) {
    throw new NativeError('SCENARIO_INVALID_INPUT');
  }
  const cases = casesProp.value;

  let fetches = 0;
  const realFetchDesc = objectGetOwnPropertyDescriptor(globalThis, 'fetch');
  const realFetch = realFetchDesc !== undefined && objectGetOwnPropertyDescriptor(realFetchDesc, 'value') !== undefined
    ? realFetchDesc.value
    : globalThis.fetch;
  defData(globalThis, 'fetch', function trackedFetch(...args) {
    fetches++;
    if (typeof realFetch !== 'function') throw new NativeError('SCENARIO_FETCH_UNAVAILABLE');
    return fnApply(realFetch, globalThis, args);
  });

  const rows = objectCreate(null);
  try {
    for (let i = 0; i < cases.length; i++) {
      const itemProp = ownData(cases, i);
      if (!itemProp.present || itemProp.value === null || typeof itemProp.value !== 'object' || isProxy(itemProp.value) || arrayIsArray(itemProp.value)) {
        throw new NativeError('SCENARIO_INVALID_INPUT');
      }
      const item = itemProp.value;
      const nameProp = ownData(item, 'name');
      const rootProp = ownData(item, 'root');
      const outDirProp = ownData(item, 'outDir');
      const deployProp = ownData(item, 'deploymentId');
      const legacyProp = ownData(item, 'legacyBundle');

      if (!nameProp.present || !isSafeCaseName(nameProp.value)) throw new NativeError('SCENARIO_INVALID_INPUT');
      const caseName = nameProp.value;
      if (objectGetOwnPropertyDescriptor(rows, caseName) !== undefined) throw new NativeError('SCENARIO_DUPLICATE_CASE');
      // Absolute paths only: a relative output directory would land in the checkout this child runs from.
      if (!rootProp.present || !outDirProp.present || !isSafePath(rootProp.value) || !isSafePath(outDirProp.value)) {
        throw new NativeError('SCENARIO_PATH_NOT_ABSOLUTE');
      }
      const root = rootProp.value;
      const outDir = outDirProp.value;
      if (deployProp.present && deployProp.value !== undefined && typeof deployProp.value !== 'string') {
        throw new NativeError('SCENARIO_INVALID_INPUT');
      }
      const deploymentId = deployProp.present ? deployProp.value : undefined;
      if (legacyProp.present && legacyProp.value !== undefined && typeof legacyProp.value !== 'boolean') {
        throw new NativeError('SCENARIO_INVALID_INPUT');
      }
      const legacyBundle = legacyProp.present && legacyProp.value === true;

      const row = objectCreate(null);
      assertNoObjectProtoThen();
      const verified = await runVerifyTestnetTrust(root);
      assertNoObjectProtoThen();
      const verifiedOk = ownData(verified, 'ok').value === true;
      defData(row, 'verify', verifiedOk ? 'ok' : ownData(ownData(verified, 'error').value, 'code').value);

      const cliOpts = {};
      defData(cliOpts, 'root', root);
      if (deploymentId !== undefined) defData(cliOpts, 'deploymentId', deploymentId);
      const cli = await runVerifySepoliaRelease(cliOpts);
      assertNoObjectProtoThen();
      const cliOk = ownData(cli, 'ok').value === true;
      defData(row, 'sepoliaVerify', cliOk ? 'ok' : ownData(ownData(cli, 'error').value, 'code').value);

      try {
        await runLoadTestnetTrust(root);
        assertNoObjectProtoThen();
        defData(row, 'build', 'ok');
      } catch (error) {
        const msgProp = error !== null && typeof error === 'object' && !isProxy(error) ? ownData(error, 'message') : null;
        defData(row, 'build', msgProp !== null && msgProp.present && typeof msgProp.value === 'string' ? msgProp.value : 'THREW');
      }

      const sourceFn = runSepoliaRegistrySource(bundleFrom(root, legacyBundle));
      const runtimeRes = await sourceFn();
      assertNoObjectProtoThen();
      defData(row, 'runtime', ownData(runtimeRes, 'kind').value);

      const checksumsPath = pathResolve(outDir, 'checksums.json');
      const before = optionalSha(checksumsPath);
      try {
        const buildOpts = {};
        defData(buildOpts, 'outDir', outDir);
        defData(buildOpts, 'root', root);
        if (deploymentId !== undefined) defData(buildOpts, 'deploymentId', deploymentId);
        const built = await runBuildConfiguredEvmRecovery(buildOpts);
        assertNoObjectProtoThen();
        defData(row, 'package', 'ok');
        const builtProfile = ownData(built, 'profile').value;
        const profileOut = objectCreate(null);
        defData(profileOut, 'networkId', ownData(builtProfile, 'networkId').value);
        defData(profileOut, 'deploymentId', ownData(builtProfile, 'deploymentId').value);
        defData(profileOut, 'release', ownData(builtProfile, 'release').value);
        defData(profileOut, 'registrySha256', ownData(ownData(builtProfile, 'registry').value, 'sha256').value);
        defData(profileOut, 'abiSha256', ownData(ownData(builtProfile, 'abi').value, 'sha256').value);
        defData(row, 'profile', profileOut);

        const builtFiles = ownData(built, 'files').value;
        if (!arrayIsArray(builtFiles) || isProxy(builtFiles)) throw new NativeError('SCENARIO_INVALID_OUTPUT');
        const filePaths = [];
        for (let j = 0; j < builtFiles.length; j++) {
          const entry = ownData(builtFiles, j).value;
          defData(filePaths, j, ownData(entry, 'path').value);
        }
        defData(row, 'files', filePaths);
      } catch (error) {
        let code = 'THREW';
        if (error !== null && typeof error === 'object' && !isProxy(error)) {
          const desc = objectGetOwnPropertyDescriptor(error, 'code');
          if (desc !== undefined && objectGetOwnPropertyDescriptor(desc, 'value') !== undefined && desc.value !== undefined) {
            code = desc.value;
          }
        }
        defData(row, 'package', code);
      }

      if (before !== null) {
        defData(row, 'existingPackageUnchanged', before === optionalSha(checksumsPath));
      }
      defData(rows, caseName, row);
    }
  } finally {
    if (realFetchDesc !== undefined) {
      objectDefineProperty(globalThis, 'fetch', realFetchDesc);
    } else {
      reflectDeleteProperty(globalThis, 'fetch');
    }
  }

  const out = {};
  defData(out, 'pin', pinnedKeySnapshot);
  defData(out, 'fetches', fetches);
  defData(out, 'rows', rows);
  return shieldNonThenable(out);
}

export default function run(input) {
  return pinPromiseCtor(runInternal(input));
}
