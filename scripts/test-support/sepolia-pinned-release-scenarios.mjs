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
const MAX_PROTO_DEPTH = 32;

const NativeError = Error;
const NativePromise = Promise;
const NativeBigInt = BigInt;
const NativeNumber = Number;
const NativeWeakSet = WeakSet;
const NativeTextDecoder = TextDecoder;
const bufferAllocUnsafe = Buffer.allocUnsafe;
const bufferToString = Buffer.prototype.toString;
const arrayIsArray = Array.isArray;
const jsonParse = JSON.parse;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectIsExtensible = Object.isExtensible;
const objectPrototype = Object.prototype;
const reflectDeleteProperty = Reflect.deleteProperty;
const promiseThen = Promise.prototype.then;
const weakSetAdd = NativeWeakSet.prototype.add;
const weakSetHas = NativeWeakSet.prototype.has;
const stringIndexOf = String.prototype.indexOf;
const stringSlice = String.prototype.slice;
const textDecode = NativeTextDecoder.prototype.decode;
const fnCall = Function.prototype.call.bind(Function.prototype.call);
const fnApply = Function.prototype.call.bind(Function.prototype.apply);
const isProxy = utilTypes.isProxy;
const isNativePromise = utilTypes.isPromise;

const guardErrorBrand = new NativeWeakSet();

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

function guardError(code) {
  const err = new NativeError(code);
  fnCall(weakSetAdd, guardErrorBrand, err);
  return err;
}

function isGuardError(err) {
  return err !== null && typeof err === 'object' && !isProxy(err) && fnCall(weakSetHas, guardErrorBrand, err);
}

function assertNoObjectProtoThen() {
  if (objectGetOwnPropertyDescriptor(objectPrototype, 'then') !== undefined) {
    throw guardError('SCENARIO_OBJECT_PROTO_THEN');
  }
}

function assertNoInheritedThen(obj) {
  let proto = objectGetPrototypeOf(obj);
  for (let depth = 0; depth < MAX_PROTO_DEPTH; depth++) {
    if (proto === null) return;
    if (isProxy(proto)) throw guardError('SCENARIO_INVALID_OUTPUT');
    if (objectGetOwnPropertyDescriptor(proto, 'then') !== undefined) {
      throw guardError('SCENARIO_OBJECT_PROTO_THEN');
    }
    proto = objectGetPrototypeOf(proto);
  }
  throw guardError('SCENARIO_INVALID_OUTPUT');
}

function safeInvoke(fn, arg, fallbackErr) {
  try {
    fn(arg);
  } catch (err) {
    if (fallbackErr !== null) {
      try { fallbackErr(err); } catch { /* swallow secondary handler error */ }
    }
  }
}

async function awaitPinnedPromise(promise, safeOk, safeErr) {
  let value;
  try {
    value = await promise;
  } catch (err) {
    safeErr(err);
    return;
  }
  safeOk(value);
}

function observeNativePromise(promise, onOk, onErr) {
  const safeErr = err => safeInvoke(onErr, err, null);
  const safeOk = val => safeInvoke(onOk, val, safeErr);

  const ownCtor = objectGetOwnPropertyDescriptor(promise, 'constructor');
  if (ownCtor !== undefined) {
    if (objectGetOwnPropertyDescriptor(ownCtor, 'value') !== undefined && ownCtor.value === NativePromise) {
      awaitPinnedPromise(promise, safeOk, safeErr);
      return;
    }
    safeErr(guardError('SCENARIO_INVALID_PROMISE'));
    return;
  }
  if (!objectIsExtensible(promise)) {
    safeErr(guardError('SCENARIO_INVALID_PROMISE'));
    return;
  }
  objectDefineProperty(promise, 'constructor', {
    __proto__: null,
    value: undefined,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  try {
    fnCall(promiseThen, promise, safeOk, safeErr);
  } finally {
    reflectDeleteProperty(promise, 'constructor');
  }
}

function safeAwait(value) {
  return pinPromiseCtor(new NativePromise((resolve, reject) => {
    const finishOk = resolved => {
      try {
        assertNoObjectProtoThen();
        if (resolved !== null && (typeof resolved === 'object' || typeof resolved === 'function')) {
          if (isProxy(resolved)) {
            reject(guardError('SCENARIO_INVALID_OUTPUT'));
            return;
          }
          const thenDesc = objectGetOwnPropertyDescriptor(resolved, 'then');
          if (thenDesc !== undefined) {
            if (objectGetOwnPropertyDescriptor(thenDesc, 'value') === undefined || thenDesc.value !== undefined) {
              reject(guardError('SCENARIO_INVALID_OUTPUT'));
              return;
            }
          } else {
            assertNoInheritedThen(resolved);
          }
        }
        resolve(resolved);
      } catch (err) {
        reject(err);
      }
    };
    try {
      assertNoObjectProtoThen();
      if (isNativePromise(value)) {
        if (isProxy(value)) {
          reject(guardError('SCENARIO_INVALID_PROMISE'));
          return;
        }
        observeNativePromise(value, finishOk, reject);
        return;
      }
      finishOk(value);
    } catch (err) {
      reject(err);
    }
  }));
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
    const size = NativeNumber(pre.size);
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
  const normalizedRoot = pathResolve(root);
  const rootSt = fsLstatSync(normalizedRoot, STAT_OPTS);
  if ((rootSt.mode & S_IFMT_BIG) !== S_IFDIR_BIG) throw new NativeError('SCENARIO_ROOT_NOT_DIR');
  let cur = normalizedRoot;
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

function optionalOutDirSha(outDir, filename) {
  const normalizedOut = pathResolve(outDir);
  const outSt = fsLstatSync(normalizedOut, OPTIONAL_STAT_OPTS);
  if (outSt === undefined) return null;
  if ((outSt.mode & S_IFMT_BIG) !== S_IFDIR_BIG) throw new NativeError('SCENARIO_OUT_NOT_DIR');
  const filePath = pathResolve(normalizedOut, filename);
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

function isSafeAbsolutePath(value) {
  return typeof value === 'string' && value.length > 0 && fnCall(stringIndexOf, value, '\0') === -1 && pathIsAbsolute(value);
}

function isSafeCaseName(value) {
  return typeof value === 'string' && value.length > 0 && value !== '__proto__' && value !== 'constructor' && value !== 'prototype';
}

function parseCases(input) {
  if (input === null || typeof input !== 'object' || isProxy(input) || arrayIsArray(input)) {
    throw new NativeError('SCENARIO_INVALID_INPUT');
  }
  const casesProp = ownData(input, 'cases');
  if (!casesProp.present || !arrayIsArray(casesProp.value) || isProxy(casesProp.value) || casesProp.value.length > MAX_CASES) {
    throw new NativeError('SCENARIO_INVALID_INPUT');
  }
  const rawCases = casesProp.value;
  const seenNames = objectCreate(null);
  const parsed = [];

  for (let i = 0; i < rawCases.length; i++) {
    const itemProp = ownData(rawCases, i);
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
    if (seenNames[caseName] === true) throw new NativeError('SCENARIO_DUPLICATE_CASE');
    seenNames[caseName] = true;

    // Absolute paths only: a relative output directory would land in the checkout this child runs from.
    if (!rootProp.present || !outDirProp.present || !isSafeAbsolutePath(rootProp.value) || !isSafeAbsolutePath(outDirProp.value)) {
      throw new NativeError('SCENARIO_PATH_NOT_ABSOLUTE');
    }
    if (deployProp.present && deployProp.value !== undefined && typeof deployProp.value !== 'string') {
      throw new NativeError('SCENARIO_INVALID_INPUT');
    }
    if (legacyProp.present && legacyProp.value !== undefined && typeof legacyProp.value !== 'boolean') {
      throw new NativeError('SCENARIO_INVALID_INPUT');
    }

    const entry = objectCreate(null);
    entry.name = caseName;
    entry.root = pathResolve(rootProp.value);
    entry.outDir = pathResolve(outDirProp.value);
    entry.deploymentId = deployProp.present ? deployProp.value : undefined;
    entry.legacyBundle = legacyProp.present && legacyProp.value === true;
    defData(parsed, i, entry);
  }
  return parsed;
}

async function runInternal(input) {
  assertNoObjectProtoThen();
  const cases = parseCases(input);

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
      const entry = cases[i];
      const caseName = entry.name;
      const root = entry.root;
      const outDir = entry.outDir;
      const deploymentId = entry.deploymentId;
      const legacyBundle = entry.legacyBundle;

      const row = objectCreate(null);
      const verified = await safeAwait(runVerifyTestnetTrust(root));
      const verifiedOk = ownData(verified, 'ok').value === true;
      defData(row, 'verify', verifiedOk ? 'ok' : ownData(ownData(verified, 'error').value, 'code').value);

      const cliOpts = objectCreate(null);
      defData(cliOpts, 'root', root);
      if (deploymentId !== undefined) defData(cliOpts, 'deploymentId', deploymentId);
      const cli = await safeAwait(runVerifySepoliaRelease(cliOpts));
      const cliOk = ownData(cli, 'ok').value === true;
      defData(row, 'sepoliaVerify', cliOk ? 'ok' : ownData(ownData(cli, 'error').value, 'code').value);

      let buildOutcome = 'ok';
      try {
        await safeAwait(runLoadTestnetTrust(root));
      } catch (error) {
        if (isGuardError(error)) throw error;
        assertNoObjectProtoThen();
        const msgProp = error !== null && typeof error === 'object' && !isProxy(error) ? ownData(error, 'message') : null;
        buildOutcome = msgProp !== null && msgProp.present && typeof msgProp.value === 'string' ? msgProp.value : 'THREW';
      }
      assertNoObjectProtoThen();
      defData(row, 'build', buildOutcome);

      const sourceFn = runSepoliaRegistrySource(bundleFrom(root, legacyBundle));
      const runtimeRes = await safeAwait(sourceFn());
      defData(row, 'runtime', ownData(runtimeRes, 'kind').value);

      const before = optionalOutDirSha(outDir, 'checksums.json');
      let built = null;
      let packageErrCode = null;
      const buildOpts = objectCreate(null);
      defData(buildOpts, 'outDir', outDir);
      defData(buildOpts, 'root', root);
      if (deploymentId !== undefined) defData(buildOpts, 'deploymentId', deploymentId);
      try {
        built = await safeAwait(runBuildConfiguredEvmRecovery(buildOpts));
      } catch (error) {
        if (isGuardError(error)) throw error;
        assertNoObjectProtoThen();
        let code = 'THREW';
        if (error !== null && typeof error === 'object' && !isProxy(error)) {
          const desc = objectGetOwnPropertyDescriptor(error, 'code');
          if (desc !== undefined && objectGetOwnPropertyDescriptor(desc, 'value') !== undefined && desc.value !== undefined) {
            code = desc.value;
          }
        }
        packageErrCode = code;
      }
      assertNoObjectProtoThen();

      if (packageErrCode !== null) {
        defData(row, 'package', packageErrCode);
      } else {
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
          const fileEntry = ownData(builtFiles, j).value;
          defData(filePaths, j, ownData(fileEntry, 'path').value);
        }
        defData(row, 'files', filePaths);
      }

      if (before !== null) {
        defData(row, 'existingPackageUnchanged', before === optionalOutDirSha(outDir, 'checksums.json'));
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
