/** Offline test-vector oracle. No application imports, Noble code, network, or dependency installation.
 * Pass an existing node_modules containing js-sha3 0.8.0 and elliptic 6.6.1. Both tools are MIT licensed.
 * These fixtures check G16 integration; they do not qualify either provider or enable the app capability.
 */
import { createRequire } from 'node:module';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { isMain } from '../lib/is-main.mjs';

const MAX_LOCKFILE_BYTES = 16 * 1024 * 1024;
const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;
const MAX_SOURCE_FILE_BYTES = 4 * 1024 * 1024;
const SRI_PATTERN = /^(?:sha256-[A-Za-z0-9+/]{43}=|sha384-[A-Za-z0-9+/]{64}|sha512-[A-Za-z0-9+/]{86}==)$/;
const HEX64_PATTERN = /^[0-9a-f]{64}$/;
const HEX130_PATTERN = /^[0-9a-f]{130}$/;
const JS_EXT_PATTERN = /\.(?:js|cjs)$/;

const objGetOwnPropDesc = Object.getOwnPropertyDescriptor;
const objHasOwn = Object.hasOwn;
const arrayIsArray = Array.isArray;
const reflectApply = Reflect.apply;
const regexTest = RegExp.prototype.test;

function testPattern(pattern, value) {
  return reflectApply(regexTest, pattern, [value]);
}

function readOwnData(obj, key) {
  if (typeof obj !== 'object' || obj === null) return undefined;
  const desc = objGetOwnPropDesc(obj, key);
  if (!desc || !objHasOwn(desc, 'value')) return undefined;
  return desc.value;
}

function assertContained(baseRealDir, candidateRealPath) {
  const rel = relative(baseRealDir, candidateRealPath);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new Error('Oracle path escapes expected root.');
  }
}

function assertNoSymlinkSegments(baseRealDir, targetPath) {
  const rel = relative(baseRealDir, targetPath);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new Error('Oracle path escapes expected root.');
  }
  const parts = rel.split(sep);
  let cursor = baseRealDir;
  for (let i = 0; i < parts.length; i++) {
    cursor = join(cursor, parts[i]);
    const st = lstatSync(cursor);
    if (st.isSymbolicLink()) {
      throw new Error('Oracle input must not traverse symlinks.');
    }
  }
}

function readRegularBoundedFile(candidatePath, expectedRealParent, maxBytes) {
  assertNoSymlinkSegments(expectedRealParent, candidatePath);
  const lst = lstatSync(candidatePath, { bigint: true });
  if (lst.isSymbolicLink() || !lst.isFile() || lst.size < 0n || lst.size > BigInt(maxBytes)) {
    throw new Error('Oracle input must be a regular non-symlink file within size bound.');
  }
  const realFile = realpathSync(candidatePath);
  assertContained(expectedRealParent, realFile);
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const fd = openSync(realFile, flags);
  try {
    const fst = fstatSync(fd, { bigint: true });
    if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino || fst.size < 0n || fst.size > BigInt(maxBytes)) {
      throw new Error('Oracle input exceeds size bound or is non-regular.');
    }
    const chunks = [];
    let total = 0;
    const chunkBuf = Buffer.alloc(65536);
    while (true) {
      const remaining = maxBytes + 1 - total;
      const toRead = remaining < chunkBuf.length ? remaining : chunkBuf.length;
      const bytesRead = readSync(fd, chunkBuf, 0, toRead, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error('Oracle input exceeds size bound or is non-regular.');
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }
    const postStat = fstatSync(fd, { bigint: true });
    if (!postStat.isFile() || postStat.dev !== lst.dev || postStat.ino !== lst.ino) {
      throw new Error('Oracle input changed during read.');
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

export function validateOracleRoot(rootArg) {
  if (typeof rootArg !== 'string' || rootArg.length === 0 || rootArg.length > 4096 || rootArg.includes('\0')) {
    throw new Error('Pass the absolute existing node_modules directory.');
  }
  if (!isAbsolute(rootArg)) {
    throw new Error('Pass the absolute existing node_modules directory.');
  }
  const resolved = resolve(rootArg);
  if (basename(resolved) !== 'node_modules') {
    throw new Error('Oracle directory must be named node_modules.');
  }
  const st = lstatSync(resolved);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error('Oracle node_modules must be a real non-symlink directory.');
  }
  const realRoot = realpathSync(resolved);
  if (basename(realRoot) !== 'node_modules') {
    throw new Error('Oracle directory must resolve to node_modules.');
  }
  return realRoot;
}

function resolveContainedPkgDir(realRoot, name) {
  const pkgDir = resolve(realRoot, name);
  assertNoSymlinkSegments(realRoot, pkgDir);
  const pkgDirStat = lstatSync(pkgDir);
  if (pkgDirStat.isSymbolicLink() || !pkgDirStat.isDirectory()) {
    throw new Error('Unexpected offline oracle package directory.');
  }
  const realPkgDir = realpathSync(pkgDir);
  assertContained(realRoot, realPkgDir);
  return realPkgDir;
}

export function generateIndependentVectors(rootArg) {
  const realRoot = validateOracleRoot(rootArg);
  const parentReal = dirname(realRoot);
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');

  const lockBytes = readRegularBoundedFile(resolve(parentReal, 'package-lock.json'), parentReal, MAX_LOCKFILE_BYTES);
  const lock = JSON.parse(lockBytes.toString('utf8'));
  const packages = readOwnData(lock, 'packages');
  if (typeof packages !== 'object' || packages === null) {
    throw new Error('Invalid offline oracle package-lock.json.');
  }

  const provider = (name, version, sourceFile) => {
    const realPkgDir = resolveContainedPkgDir(realRoot, name);
    const pkgJsonBytes = readRegularBoundedFile(resolve(realPkgDir, 'package.json'), realPkgDir, MAX_PACKAGE_JSON_BYTES);
    const p = JSON.parse(pkgJsonBytes.toString('utf8'));
    const pVersion = readOwnData(p, 'version');
    const pLicense = readOwnData(p, 'license');
    if (pVersion !== version || pLicense !== 'MIT') {
      throw new Error('Unexpected offline oracle package.');
    }
    const lockEntry = readOwnData(packages, `node_modules/${name}`);
    const lockVersion = readOwnData(lockEntry, 'version');
    const lockedIntegrity = readOwnData(lockEntry, 'integrity');
    if (
      lockVersion !== version ||
      typeof lockedIntegrity !== 'string' ||
      !testPattern(SRI_PATTERN, lockedIntegrity)
    ) {
      throw new Error('Unexpected offline oracle lockfile integrity.');
    }
    const sourceBytes = readRegularBoundedFile(resolve(realPkgDir, sourceFile), realPkgDir, MAX_SOURCE_FILE_BYTES);
    return {
      name,
      version,
      license: pLicense,
      sourceFile,
      sourceSha256: sha(sourceBytes),
      lockedIntegrity,
    };
  };

  const provenance = {
    kind: 'offline independent integration oracle; not provider approval',
    sourcePackageLockSha256: sha(lockBytes),
    providers: [
      provider('js-sha3', '0.8.0', 'src/sha3.js'),
      provider('elliptic', '6.6.1', 'lib/elliptic/ec/index.js'),
    ],
  };

  const loadContainedPackage = (name, expectedEntryRel) => {
    const realPkgDir = resolveContainedPkgDir(realRoot, name);
    // Scope createRequire to the package's own package.json so resolution stays anchored in the oracle root.
    const pkgRequire = createRequire(resolve(realPkgDir, 'package.json'));
    const entryPath = pkgRequire.resolve(realPkgDir);
    assertNoSymlinkSegments(realPkgDir, entryPath);
    const entryStat = lstatSync(entryPath);
    if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
      throw new Error('Oracle package entry must be a regular non-symlink file.');
    }
    const realEntry = realpathSync(entryPath);
    assertContained(realPkgDir, realEntry);
    if (!testPattern(JS_EXT_PATTERN, realEntry)) {
      throw new Error('Oracle package entry must be a JavaScript module.');
    }
    if (expectedEntryRel !== undefined && realEntry !== resolve(realPkgDir, expectedEntryRel)) {
      throw new Error('Oracle package entry does not match hashed provenance source.');
    }
    return pkgRequire(realEntry);
  };

  const sha3Mod = loadContainedPackage('js-sha3', 'src/sha3.js');
  const ellipticMod = loadContainedPackage('elliptic');
  const keccak_256 = readOwnData(sha3Mod, 'keccak_256');
  const EC = readOwnData(ellipticMod, 'ec');
  if (typeof keccak_256 !== 'function' || typeof EC !== 'function') {
    throw new Error('Unexpected offline oracle module exports.');
  }

  const ec = new EC('secp256k1');
  const hash = bytes => {
    const out = keccak_256(bytes);
    if (typeof out !== 'string' || !testPattern(HEX64_PATTERN, out)) {
      throw new Error('Unexpected oracle keccak output.');
    }
    return out;
  };
  const utf8Hash = text => hash(Buffer.from(text, 'utf8'));
  const uint = value => BigInt(value).toString(16).padStart(64, '0');
  const address = value => value.slice(2).padStart(64, '0');
  const hashWords = words => hash(Buffer.from(words.join(''), 'hex'));
  // Exact field order and type string transcribed from canonical G16, not from the TS implementation.
  const fields = [['v', 'uint8'], ['orderId', 'bytes32'], ['revision', 'uint64'], ['networkId', 'string'], ['deploymentId', 'string'],
    ['seller', 'address'], ['buyer', 'address'], ['assetKind', 'uint8'], ['asset', 'address'], ['amountBaseUnits', 'uint256'],
    ['privateAgreementHash', 'bytes32'], ['capabilitiesHash', 'bytes32'], ['sellerNonce', 'bytes32'],
    ['acceptBeforeSeconds', 'uint64'], ['escrowExpirySeconds', 'uint64'], ['mode', 'uint8']];
  const type = `TradeTerms(${fields.map(([name, fieldType]) => `${fieldType} ${name}`).join(',')})`;
  const typeHash = utf8Hash(type);
  const domainTypeHash = utf8Hash('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)');
  const digest = (domain, terms) => {
    const values = { ...terms, v: 1, mode: 0, assetKind: terms.assetKind === 'native' ? 0 : 1 };
    const structHash = hashWords([typeHash, ...fields.map(([name, fieldType]) => fieldType === 'string' ? utf8Hash(values[name])
      : fieldType === 'address' ? address(values[name]) : fieldType === 'bytes32' ? values[name] : uint(values[name]))]);
    const domainSeparator = hashWords([domainTypeHash, utf8Hash('P2POfframp'), utf8Hash('1'), uint(domain.chainId), address(domain.verifyingContract)]);
    return { typeHash, domainSeparator, structHash, termsHash: hash(Buffer.from(`1901${domainSeparator}${structHash}`, 'hex')) };
  };
  const domain = { chainId: '31337', verifyingContract: `0x${'22'.repeat(20)}` };
  const terms = { orderId: 'a'.repeat(64), revision: '1', networkId: 'local-evm', deploymentId: 'escrow-v1',
    seller: `0x${'33'.repeat(20)}`, buyer: `0x${'44'.repeat(20)}`, assetKind: 'native', asset: `0x${'0'.repeat(40)}`,
    amountBaseUnits: '1000000000000000000', privateAgreementHash: 'b'.repeat(64), capabilitiesHash: 'c'.repeat(64),
    sellerNonce: 'd'.repeat(64), acceptBeforeSeconds: '1700000000', escrowExpirySeconds: '1700086400' };
  const max64 = ((1n << 64n) - 1n).toString();
  const max256 = ((1n << 256n) - 1n).toString();
  const cases = [
    ['native', domain, terms],
    ['erc20', domain, { ...terms, assetKind: 'erc20', asset: `0x${'11'.repeat(20)}` }],
    ['maximum-width', domain, { ...terms, revision: max64, amountBaseUnits: max256, acceptBeforeSeconds: max64, escrowExpirySeconds: max64 }],
    ['maximum-chain-and-text', { ...domain, chainId: max256 }, { ...terms, networkId: 'n'.repeat(64), deploymentId: 'd'.repeat(64) }],
  ];
  // Public, synthetic scalars 1 and 2 are deliberately unsuitable for funds.
  const keys = [1, 2].map(value => ec.keyFromPrivate(value.toString(16).padStart(64, '0'), 'hex'));
  const publicKey = key => key.getPublic(false, 'hex');
  const account = key => `0x${hash(Buffer.from(publicKey(key).slice(2), 'hex')).slice(-40)}`;
  const sign = (key, termsHash, role) => {
    const signature = key.sign(termsHash, { canonical: true });
    if (signature.recoveryParam !== 0 && signature.recoveryParam !== 1) throw new Error('Unexpected recovery identifier.');
    if (!ec.verify(termsHash, signature, key) || ec.recoverPubKey(Buffer.from(termsHash, 'hex'), signature, signature.recoveryParam).encode('hex', false) !== publicKey(key)) {
      throw new Error('Oracle signature self-check failed.');
    }
    const hexSig = signature.r.toString(16, 64) + signature.s.toString(16, 64) + (27 + signature.recoveryParam).toString(16);
    if (!testPattern(HEX130_PATTERN, hexSig)) throw new Error('Unexpected oracle signature encoding.');
    return { role, account: account(key), publicKey: publicKey(key), signature: hexSig };
  };
  const signedTerms = { ...terms, seller: account(keys[0]), buyer: account(keys[1]) };
  cases.push(
    ['signed-native', domain, signedTerms],
    ['signed-erc20-other-domain', { chainId: '1', verifyingContract: `0x${'55'.repeat(20)}` }, { ...signedTerms, assetKind: 'erc20', asset: `0x${'11'.repeat(20)}` }],
  );
  const vectors = cases.map(([id, caseDomain, caseTerms]) => {
    const expected = digest(caseDomain, caseTerms);
    return {
      id,
      domain: caseDomain,
      terms: caseTerms,
      ...expected,
      ...(id.startsWith('signed-') ? { acceptances: keys.map((key, index) => sign(key, expected.termsHash, index === 0 ? 'seller' : 'buyer')) } : {}),
    };
  });
  return { version: 1, provenance, vectors };
}

export function main(argv) {
  if (!arrayIsArray(argv) || argv.length !== 1) {
    throw new Error('Pass the absolute existing node_modules directory.');
  }
  const rootArg = readOwnData(argv, '0');
  const output = generateIndependentVectors(rootArg);
  console.log(JSON.stringify(output, null, 2));
  return 0;
}

if (isMain(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
