/** Pinned local compiler. Importing this module performs no compilation or chain operation. */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);

const PINNED_SOLC_VERSION = /^0\.8\.38\+commit\.1835d247(?:\.|$)/;
const OZ_PREFIX = '@openzeppelin/contracts/';
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;
const EVEN_HEX = /^(?:[0-9a-fA-F]{2})+$/;
const UNSAFE_CONTRACT_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const NOFOLLOW_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const SOURCE_FILES = Object.freeze(['BasicEscrow.sol', 'TestActors.sol']);

const isPlainRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const isSafeNonEmptyString = value => typeof value === 'string' && value.length > 0 && !value.includes('\0');

export const compilerSettings = Object.freeze({
  optimizer: Object.freeze({ enabled: true, runs: 200 }),
  viaIR: true,
  evmVersion: 'shanghai',
});

/**
 * Reads a bounded UTF-8 regular file synchronously without following leaf symlinks or blocking on FIFOs.
 */
export function readRegularUtf8NoFollow(filePath, maxBytes = MAX_SOURCE_BYTES) {
  if (!isSafeNonEmptyString(filePath) || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 16 * 1024 * 1024) {
    throw new Error('Invalid source file read parameters');
  }
  const initial = lstatSync(filePath, { bigint: true });
  if (initial.isSymbolicLink() || !initial.isFile()) {
    throw new Error('Source path must be a regular file, not a symlink or directory');
  }
  if (initial.size > BigInt(maxBytes)) {
    throw new Error('Source file exceeds maximum allowed size');
  }
  const fd = openSync(filePath, NOFOLLOW_FLAGS);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== initial.dev || opened.ino !== initial.ino || opened.size !== initial.size) {
      throw new Error('Source file changed during read');
    }
    const buffer = Buffer.alloc(Number(initial.size) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const n = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    const after = fstatSync(fd, { bigint: true });
    if (offset > maxBytes || BigInt(offset) !== initial.size ||
        after.dev !== initial.dev || after.ino !== initial.ino || after.size !== initial.size) {
      throw new Error('Source file changed or exceeded size limit');
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset));
  } finally {
    closeSync(fd);
  }
}

function checkRealDirectory(dirPath) {
  let info;
  try {
    info = lstatSync(dirPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return { error: 'Missing pinned dependency' };
    return { error: 'Unsupported import' };
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return { error: 'Unsupported import' };
  return null;
}

/**
 * Resolves a pinned @openzeppelin/contracts/*.sol import with strict segment validation,
 * containment checks, non-symlink root/intermediate directories and leaf file, and bounded non-blocking reads.
 */
export function resolveOpenZeppelinImport(importPath, options = {}) {
  const opts = isPlainRecord(options) ? options : {};
  const ozRoot = opts.ozRoot !== undefined ? opts.ozRoot : resolve(PACKAGE_ROOT, 'node_modules/@openzeppelin/contracts');
  if (!isSafeNonEmptyString(ozRoot)) return { error: 'Unsupported import' };
  if (typeof importPath !== 'string' || !importPath.startsWith(OZ_PREFIX) ||
      !importPath.endsWith('.sol') || importPath.includes('\0') || importPath.includes('\\')) {
    return { error: 'Unsupported import' };
  }
  const rel = importPath.slice(OZ_PREFIX.length);
  const segments = rel.split('/');
  if (segments.length === 0) return { error: 'Unsupported import' };
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..' || !SAFE_SEGMENT.test(segment)) {
      return { error: 'Unsupported import' };
    }
  }
  const baseDir = resolve(ozRoot);
  const target = resolve(baseDir, ...segments);
  if (!target.startsWith(baseDir + sep)) return { error: 'Unsupported import' };

  // Refuse symlinked ozRoot and any symlinked intermediate directory inside @openzeppelin/contracts.
  const baseErr = checkRealDirectory(baseDir);
  if (baseErr) return baseErr;
  let current = baseDir;
  for (let i = 0; i < segments.length - 1; i++) {
    current = resolve(current, segments[i]);
    const dirErr = checkRealDirectory(current);
    if (dirErr) return dirErr;
  }

  let leafInfo;
  try { leafInfo = lstatSync(target); } catch (error) {
    if (error?.code === 'ENOENT') return { error: 'Missing pinned dependency' };
    return { error: 'Unsupported import' };
  }
  if (leafInfo.isSymbolicLink() || !leafInfo.isFile()) return { error: 'Unsupported import' };

  try {
    return { contents: readRegularUtf8NoFollow(target, MAX_SOURCE_BYTES) };
  } catch {
    return { error: 'Missing pinned dependency' };
  }
}

export function compileContracts(options = {}) {
  if (options !== undefined && !isPlainRecord(options)) {
    throw new Error('Invalid compiler options');
  }
  const rootDir = options?.root !== undefined ? options.root : PACKAGE_ROOT;
  if (!isSafeNonEmptyString(rootDir)) throw new Error('Invalid package root');
  const resolvedRoot = resolve(rootDir);
  const compiler = options?.solc !== undefined ? options.solc : require('solc');
  if (!compiler || typeof compiler.version !== 'function' || typeof compiler.compile !== 'function') {
    throw new Error('Unexpected solc build');
  }
  const version = compiler.version();
  if (typeof version !== 'string' || !PINNED_SOLC_VERSION.test(version)) {
    throw new Error('Unexpected solc build');
  }

  const contractsDir = resolve(resolvedRoot, 'contracts');
  const contractsDirInfo = lstatSync(contractsDir);
  if (contractsDirInfo.isSymbolicLink() || !contractsDirInfo.isDirectory()) {
    throw new Error('Contracts directory must be a regular directory');
  }
  const sources = {};
  for (const name of SOURCE_FILES) {
    sources[name] = { content: readRegularUtf8NoFollow(resolve(contractsDir, name), MAX_SOURCE_BYTES) };
  }

  const nodeModulesDir = resolve(resolvedRoot, 'node_modules');
  const ozScopeDir = resolve(nodeModulesDir, '@openzeppelin');
  const ozRoot = resolve(ozScopeDir, 'contracts');
  const input = {
    language: 'Solidity',
    sources,
    settings: {
      optimizer: { enabled: compilerSettings.optimizer.enabled, runs: compilerSettings.optimizer.runs },
      viaIR: compilerSettings.viaIR,
      evmVersion: compilerSettings.evmVersion,
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } },
    },
  };
  const rawOutput = compiler.compile(JSON.stringify(input), {
    import(path) {
      const nmErr = checkRealDirectory(nodeModulesDir);
      if (nmErr) return nmErr;
      const scopeErr = checkRealDirectory(ozScopeDir);
      if (scopeErr) return scopeErr;
      return resolveOpenZeppelinImport(path, { ozRoot });
    },
  });
  let output;
  try {
    output = JSON.parse(rawOutput);
  } catch {
    throw new Error('Compiler returned invalid JSON');
  }
  if (!isPlainRecord(output)) throw new Error('Compiler returned invalid output');
  if (output.errors !== undefined && !Array.isArray(output.errors)) {
    throw new Error('Compiler output has malformed errors');
  }
  const errors = Array.isArray(output.errors) ? output.errors.filter(error => error?.severity === 'error') : [];
  if (errors.length) {
    throw new Error(errors.map(error => String(error.formattedMessage ?? error.message ?? 'Compilation error')).join('\n'));
  }
  if (!isPlainRecord(output.contracts)) throw new Error('Compiler output missing contracts');

  const result = {};
  for (const [source, contracts] of Object.entries(output.contracts)) {
    if (!isPlainRecord(contracts)) throw new Error('Compiler output contains malformed source entry');
    for (const [name, artifact] of Object.entries(contracts)) {
      if (UNSAFE_CONTRACT_NAMES.has(name)) continue;
      if (!isPlainRecord(artifact)) throw new Error(`Invalid compiled artifact for ${name}`);
      const bytecodeObj = artifact.evm?.bytecode?.object;
      if (bytecodeObj === undefined || bytecodeObj === '') continue;
      const deployedObj = artifact.evm?.deployedBytecode?.object;
      if (!Array.isArray(artifact.abi) || typeof bytecodeObj !== 'string' || !EVEN_HEX.test(bytecodeObj) ||
          typeof deployedObj !== 'string' || !EVEN_HEX.test(deployedObj)) {
        throw new Error(`Invalid compiled artifact for ${name}`);
      }
      const sourceContent = Object.hasOwn(sources, source) ? sources[source].content : null;
      Object.defineProperty(result, name, {
        value: {
          abi: artifact.abi,
          bytecode: '0x' + bytecodeObj,
          deployedBytecode: '0x' + deployedObj,
          compiler: version,
          source,
          sourceSha256: sourceContent !== null ? createHash('sha256').update(sourceContent).digest('hex') : null,
        },
        enumerable: true,
        writable: false,
        configurable: false,
      });
    }
  }
  return result;
}

export function compileEscrow(options) {
  const contracts = compileContracts(options);
  if (!Object.hasOwn(contracts, 'BasicEscrow')) {
    throw new Error('Missing BasicEscrow artifact');
  }
  return contracts.BasicEscrow;
}
