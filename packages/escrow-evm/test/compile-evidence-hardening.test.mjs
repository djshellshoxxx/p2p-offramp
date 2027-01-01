/**
 * Offline adversarial hardening tests for packages/escrow-evm/scripts/{compile,evidence}.mjs.
 * Runs in `npm test` without requiring packages/escrow-evm/node_modules (uses injected mock solc/anvil
 * and isolated temp directories with real symlinks and FIFOs).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  compileContracts,
  compileEscrow,
  compilerSettings,
  readRegularUtf8NoFollow,
  resolveOpenZeppelinImport,
} from '../scripts/compile.mjs';
import { collectEscrowEvidence } from '../scripts/evidence.mjs';

const run = promisify(execFile);
const EVIDENCE_FILE = fileURLToPath(new URL('../scripts/evidence.mjs', import.meta.url));
const VALID_SOLC_VERSION = '0.8.38+commit.1835d247.Emscripten.clang';
const VALID_ANVIL_VERSION = 'anvil Version: 1.7.1-stable (4072e48705af9d93e3c0f6e29e93b5e9a40caed8 2026-01-01T00:00:00Z)';
const sha = value => createHash('sha256').update(value).digest('hex');

async function makeTempPackage(t) {
  const root = await mkdtemp(resolve(tmpdir(), 'p2p-escrow-scripts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(resolve(root, 'contracts'), { recursive: true });
  await mkdir(resolve(root, 'node_modules/@openzeppelin/contracts/utils'), { recursive: true });
  await writeFile(resolve(root, 'contracts/BasicEscrow.sol'), '// SPDX-License-Identifier: MIT\ncontract BasicEscrow {}\n');
  await writeFile(resolve(root, 'contracts/TestActors.sol'), '// SPDX-License-Identifier: MIT\ncontract TestToken {}\n');
  await writeFile(
    resolve(root, 'node_modules/@openzeppelin/contracts/utils/ReentrancyGuard.sol'),
    '// SPDX-License-Identifier: MIT\nabstract contract ReentrancyGuard {}\n',
  );
  return root;
}

function makeMockSolc({
  version = VALID_SOLC_VERSION,
  output,
  rawOutput,
  onCompile,
} = {}) {
  return {
    version: () => version,
    compile(inputJson, callbacks) {
      if (rawOutput !== undefined) return rawOutput;
      const parsed = JSON.parse(inputJson);
      if (onCompile) return JSON.stringify(onCompile(parsed, callbacks));
      return JSON.stringify(output ?? {
        contracts: {
          'BasicEscrow.sol': {
            BasicEscrow: {
              abi: [{ type: 'function', name: 'fund', inputs: [], outputs: [] }],
              evm: { bytecode: { object: '60016000' }, deployedBytecode: { object: '60026000' } },
            },
          },
          'TestActors.sol': {
            TestToken: {
              abi: [],
              evm: { bytecode: { object: '6003' }, deployedBytecode: { object: '6004' } },
            },
          },
        },
      });
    },
  };
}

test('compile: compilerSettings is deeply frozen including nested optimizer', () => {
  assert.equal(Object.isFrozen(compilerSettings), true);
  assert.equal(Object.isFrozen(compilerSettings.optimizer), true);
  assert.throws(() => { compilerSettings.optimizer.enabled = false; }, TypeError);
  assert.throws(() => { compilerSettings.optimizer.runs = 1; }, TypeError);
  assert.deepEqual(compilerSettings, { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'shanghai' });
});

test('compile: resolveOpenZeppelinImport enforces strict path containment, .sol suffix, non-symlink ozRoot/subdirs/leaf, and FIFO refusal', async t => {
  const root = await makeTempPackage(t);
  const ozRoot = resolve(root, 'node_modules/@openzeppelin/contracts');

  const ok = resolveOpenZeppelinImport('@openzeppelin/contracts/utils/ReentrancyGuard.sol', { ozRoot });
  assert.equal(ok.error, undefined);
  assert.match(ok.contents, /ReentrancyGuard/);

  // Traversal, prefix confusion, backslash, NUL, non-.sol, empty/dot segments, non-string all refused.
  for (const badPath of [
    null,
    undefined,
    123,
    '',
    '@openzeppelin/contracts-evil/Foo.sol',
    '@openzeppelin/contracts/../solc/index.js',
    '@openzeppelin/contracts/utils/../../package.json',
    '@openzeppelin/contracts/utils\\ReentrancyGuard.sol',
    '@openzeppelin/contracts/utils/ReentrancyGuard.sol\0.txt',
    '@openzeppelin/contracts/utils/ReentrancyGuard.txt',
    '@openzeppelin/contracts//utils/ReentrancyGuard.sol',
    '@openzeppelin/contracts/./utils/ReentrancyGuard.sol',
    '@openzeppelin/contracts/utils/Missing.sol',
  ]) {
    const res = resolveOpenZeppelinImport(badPath, { ozRoot });
    assert.equal(typeof res.error, 'string', `must refuse ${String(badPath)}`);
    assert.equal(res.contents, undefined);
  }

  // Symlinked file inside @openzeppelin/contracts must be refused.
  const secret = resolve(root, 'secret.sol');
  await writeFile(secret, 'contract Secret {}');
  const linkedFile = resolve(ozRoot, 'utils/Linked.sol');
  await symlink(secret, linkedFile);
  assert.equal(resolveOpenZeppelinImport('@openzeppelin/contracts/utils/Linked.sol', { ozRoot }).error, 'Unsupported import');

  // Symlinked intermediate directory inside @openzeppelin/contracts must be refused.
  const externalDir = resolve(root, 'ext-dir');
  await mkdir(externalDir);
  await writeFile(resolve(externalDir, 'Leak.sol'), 'contract Leak {}');
  await symlink(externalDir, resolve(ozRoot, 'linked-dir'));
  assert.equal(resolveOpenZeppelinImport('@openzeppelin/contracts/linked-dir/Leak.sol', { ozRoot }).error, 'Unsupported import');

  // Symlinked ozRoot itself must be refused even for single-segment imports (M2).
  const symlinkedOzRoot = resolve(root, 'symlinked-oz');
  await symlink(ozRoot, symlinkedOzRoot);
  assert.equal(resolveOpenZeppelinImport('@openzeppelin/contracts/utils/ReentrancyGuard.sol', { ozRoot: symlinkedOzRoot }).error, 'Unsupported import');

  // FIFO inside @openzeppelin/contracts refused promptly without blocking.
  const fifoPath = resolve(ozRoot, 'utils/Fifo.sol');
  await run('mkfifo', [fifoPath]);
  const started = Date.now();
  assert.equal(typeof resolveOpenZeppelinImport('@openzeppelin/contracts/utils/Fifo.sol', { ozRoot }).error, 'string');
  assert.ok(Date.now() - started < 1000, 'FIFO import must not hang');
});

test('compile: readRegularUtf8NoFollow refuses symlinks, directories, FIFOs, oversized files, invalid UTF-8, and bad params', async t => {
  const dir = await mkdtemp(resolve(tmpdir(), 'p2p-compile-read-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  for (const [p, m] of [['', 1024], ['bad\0p', 1024], [null, 1024], [resolve(dir, 'a.sol'), 0], [resolve(dir, 'a.sol'), -1], [resolve(dir, 'a.sol'), 17 * 1024 * 1024]]) {
    assert.throws(() => readRegularUtf8NoFollow(p, m), /Invalid/i);
  }

  const target = resolve(dir, 'a.sol');
  await writeFile(target, 'contract A {}');
  const link = resolve(dir, 'link.sol');
  await symlink(target, link);
  assert.throws(() => readRegularUtf8NoFollow(link), /regular file|symlink|Invalid/i);
  assert.throws(() => readRegularUtf8NoFollow(dir), /regular file|directory|Invalid/i);

  const huge = resolve(dir, 'huge.sol');
  await writeFile(huge, 'a'.repeat(1025));
  assert.throws(() => readRegularUtf8NoFollow(huge, 1024), /size|exceeds|Invalid/i);

  const badUtf8 = resolve(dir, 'bad-utf8.sol');
  await writeFile(badUtf8, Buffer.from([0xff, 0xfe, 0x80]));
  assert.throws(() => readRegularUtf8NoFollow(badUtf8, 1024));

  const fifo = resolve(dir, 'fifo.sol');
  await run('mkfifo', [fifo]);
  assert.throws(() => readRegularUtf8NoFollow(fifo), /regular file|FIFO|Invalid/i);

  assert.equal(readRegularUtf8NoFollow(target, 1024), 'contract A {}');
});

test('compile: compileContracts/compileEscrow validate solc version, symlinked contracts/node_modules/@openzeppelin, malformed artifacts/JSON/errors, abstract skipping, and prototype safety', async t => {
  const root = await makeTempPackage(t);

  // Version pin rejects spoofed prefix extensions and older builds.
  for (const badVersion of ['0.8.38+commit.1835d2479999', '0.8.37+commit.1835d247.Emscripten.clang', '', null]) {
    assert.throws(
      () => compileContracts({ root, solc: makeMockSolc({ version: badVersion }) }),
      /Unexpected solc build/,
      String(badVersion),
    );
  }

  // Invalid compiler JSON fails closed.
  assert.throws(() => compileContracts({ root, solc: makeMockSolc({ rawOutput: '{broken json' }) }), /invalid JSON/i);

  // Compiler errors, malformed errors field, null artifact (L1), non-array abi, empty deployedBytecode, and bad hex all fail closed.
  for (const badOutput of [
    { errors: [{ severity: 'error', formattedMessage: 'Syntax error' }] },
    { errors: 'not-an-array', contracts: {} },
    { contracts: null },
    { contracts: { 'BasicEscrow.sol': null } },
    { contracts: { 'BasicEscrow.sol': { BasicEscrow: null } } },
    { contracts: { 'BasicEscrow.sol': { BasicEscrow: 'not-an-object' } } },
    {
      contracts: {
        'BasicEscrow.sol': {
          BasicEscrow: { abi: 'not-array', evm: { bytecode: { object: '6000' }, deployedBytecode: { object: '6000' } } },
        },
      },
    },
    {
      contracts: {
        'BasicEscrow.sol': {
          BasicEscrow: { abi: [], evm: { bytecode: { object: '600' }, deployedBytecode: { object: '6000' } } },
        },
      },
    },
    {
      contracts: {
        'BasicEscrow.sol': {
          BasicEscrow: { abi: [], evm: { bytecode: { object: 'zzzz' }, deployedBytecode: { object: '6000' } } },
        },
      },
    },
    {
      contracts: {
        'BasicEscrow.sol': {
          BasicEscrow: { abi: [], evm: { bytecode: { object: '6000' }, deployedBytecode: { object: '' } } },
        },
      },
    },
    {
      contracts: {
        'BasicEscrow.sol': {
          BasicEscrow: { abi: [], evm: { bytecode: { object: '6000' }, deployedBytecode: { object: 'nothex' } } },
        },
      },
    },
  ]) {
    assert.throws(() => compileContracts({ root, solc: makeMockSolc({ output: badOutput }) }), JSON.stringify(badOutput));
  }

  // Abstract/interface contracts with empty bytecode are skipped; __proto__/constructor/prototype are ignored; source 'toString' returns null sourceSha256.
  const mixedResult = compileContracts({
    root,
    solc: makeMockSolc({
      output: {
        contracts: {
          'BasicEscrow.sol': {
            IERC20: { abi: [], evm: { bytecode: { object: '' }, deployedBytecode: { object: '' } } },
            ['__proto__']: { abi: [], evm: { bytecode: { object: '6000' }, deployedBytecode: { object: '6000' } } },
            constructor: { abi: [], evm: { bytecode: { object: '6000' }, deployedBytecode: { object: '6000' } } },
            prototype: { abi: [], evm: { bytecode: { object: '6000' }, deployedBytecode: { object: '6000' } } },
            BasicEscrow: { abi: [], evm: { bytecode: { object: '6001' }, deployedBytecode: { object: '6002' } } },
          },
          toString: {
            Helper: { abi: [], evm: { bytecode: { object: '6003' }, deployedBytecode: { object: '6004' } } },
          },
        },
      },
    }),
  });
  assert.equal(({}).abi, undefined);
  assert.equal(Object.hasOwn(mixedResult, '__proto__'), false);
  assert.equal(Object.hasOwn(mixedResult, 'constructor'), false);
  assert.equal(Object.hasOwn(mixedResult, 'prototype'), false);
  assert.equal(Object.hasOwn(mixedResult, 'IERC20'), false);
  assert.equal(mixedResult.Helper.sourceSha256, null);

  // compileEscrow throws cleanly when BasicEscrow is absent.
  assert.throws(
    () => compileEscrow({
      root,
      solc: makeMockSolc({
        output: {
          contracts: {
            'TestActors.sol': {
              TestToken: { abi: [], evm: { bytecode: { object: '6000' }, deployedBytecode: { object: '6000' } } },
            },
          },
        },
      }),
    }),
    /Missing BasicEscrow/,
  );

  // Happy path passes exact pinned compilerSettings and safe import callback.
  let seenInput, importBad, importGood;
  const compiled = compileContracts({
    root,
    solc: makeMockSolc({
      onCompile(parsed, callbacks) {
        seenInput = parsed;
        importBad = callbacks.import('@openzeppelin/contracts/../secret.sol');
        importGood = callbacks.import('@openzeppelin/contracts/utils/ReentrancyGuard.sol');
        return {
          contracts: {
            'BasicEscrow.sol': {
              BasicEscrow: {
                abi: [{ type: 'function', name: 'fund', inputs: [], outputs: [] }],
                evm: { bytecode: { object: '60016000' }, deployedBytecode: { object: '60026000' } },
              },
            },
          },
        };
      },
    }),
  });
  assert.deepEqual(seenInput.settings.optimizer, { enabled: true, runs: 200 });
  assert.equal(seenInput.settings.viaIR, true);
  assert.equal(seenInput.settings.evmVersion, 'shanghai');
  assert.equal(importBad.error, 'Unsupported import');
  assert.match(importGood.contents, /ReentrancyGuard/);
  assert.equal(compiled.BasicEscrow.bytecode, '0x60016000');
  assert.equal(compiled.BasicEscrow.deployedBytecode, '0x60026000');
  assert.equal(compiled.BasicEscrow.compiler, VALID_SOLC_VERSION);
  assert.match(compiled.BasicEscrow.sourceSha256, /^[0-9a-f]{64}$/);

  // Symlinked node_modules/@openzeppelin refused inside compileContracts import callback (M2).
  const symScopeRoot = await makeTempPackage(t);
  const extOz = resolve(symScopeRoot, 'ext-oz');
  await rename(resolve(symScopeRoot, 'node_modules/@openzeppelin'), extOz);
  await symlink(extOz, resolve(symScopeRoot, 'node_modules/@openzeppelin'));
  let scopeImportRes;
  compileContracts({
    root: symScopeRoot,
    solc: makeMockSolc({
      onCompile(_parsed, callbacks) {
        scopeImportRes = callbacks.import('@openzeppelin/contracts/utils/ReentrancyGuard.sol');
        return { contracts: {} };
      },
    }),
  });
  assert.equal(scopeImportRes.error, 'Unsupported import');

  // Symlinked contracts/ directory refused before reading sources.
  const symContractsRoot = await makeTempPackage(t);
  const extContracts = resolve(symContractsRoot, 'ext-contracts');
  await rename(resolve(symContractsRoot, 'contracts'), extContracts);
  await symlink(extContracts, resolve(symContractsRoot, 'contracts'));
  assert.throws(() => compileContracts({ root: symContractsRoot, solc: makeMockSolc() }), /regular directory/i);

  // Symlinked source contract refused before compilation.
  const externalSol = resolve(root, 'external.sol');
  await writeFile(externalSol, 'contract Evil {}');
  await rm(resolve(root, 'contracts/BasicEscrow.sol'));
  await symlink(externalSol, resolve(root, 'contracts/BasicEscrow.sol'));
  assert.throws(() => compileContracts({ root, solc: makeMockSolc() }));
});

test('evidence: import inertness under eval/print and query/fragment preload URLs (M1)', () => {
  const fileUrl = pathToFileURL(EVIDENCE_FILE).href;

  // 1) Eval mode with evidence.mjs as argv[1] MUST NOT trigger CLI main execution.
  const evalRes = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', 'const mod = await import(process.argv[1]); if (typeof mod.collectEscrowEvidence !== "function") process.exit(2);', EVIDENCE_FILE],
    { encoding: 'utf8' },
  );
  assert.equal(evalRes.status, 0, evalRes.stderr);
  assert.equal(evalRes.stdout, '');

  // 2) Preload via --import with query string or fragment against EVIDENCE_FILE (no -e, real argv[1]):
  // ONLY `source.search || source.hash` keeps the preloaded copy inert while main runs once.
  for (const suffix of ['?preload=1', '#frag']) {
    const preloadRes = spawnSync(
      process.execPath,
      ['--import', `${fileUrl}${suffix}`, EVIDENCE_FILE],
      { encoding: 'utf8' },
    );
    assert.equal(preloadRes.stderr.includes(suffix), false, `${suffix} preload must not execute main: ${preloadRes.stderr}`);
    if (preloadRes.status === 0) {
      // If packages/escrow-evm/node_modules is installed locally, main emits exactly ONE valid JSON object (not two).
      assert.doesNotThrow(() => JSON.parse(preloadRes.stdout), `${suffix} preload must not emit duplicate JSON`);
    } else {
      assert.equal(preloadRes.stdout, '', `${suffix} must not print evidence JSON`);
    }
  }
});

test('evidence: collectEscrowEvidence verifies anchored anvil pin, relative path resolution, post-exec TOCTOU, lockfile/tmp integrity & shadows, FIFOs, and hex bytecode', async t => {
  const dir = await mkdtemp(resolve(tmpdir(), 'p2p-escrow-evidence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const anvilBin = resolve(dir, 'anvil');
  await writeFile(anvilBin, Buffer.from('FAKE_ANVIL_BINARY'));
  const lockPath = resolve(dir, 'package-lock.json');
  const validLock = {
    lockfileVersion: 3,
    packages: {
      'node_modules/solc': { version: '0.8.38', integrity: 'sha512-solc' },
      'node_modules/ethers': { version: '6.17.0', integrity: 'sha512-ethers' },
      'node_modules/@foundry-rs/anvil-linux-amd64': { version: '1.7.1', integrity: 'sha512-anvil' },
      'node_modules/@openzeppelin/contracts': { version: '5.0.2', integrity: 'sha512-oz' },
      'node_modules/tmp': { version: '0.2.7', integrity: 'sha512-tmp' },
    },
  };
  await writeFile(lockPath, JSON.stringify(validLock));

  const validArtifact = {
    abi: [{ type: 'function', name: 'fund' }],
    bytecode: '0x60016000',
    deployedBytecode: '0x60026000',
    compiler: VALID_SOLC_VERSION,
    source: 'BasicEscrow.sol',
    sourceSha256: 'a'.repeat(64),
  };

  let capturedBin, capturedExecOpts;
  const runAnvilOk = (bin, _args, opts) => { capturedBin = bin; capturedExecOpts = opts; return VALID_ANVIL_VERSION + '\n'; };

  // Happy path with relative anvilPath resolves to absolute path before invoking runAnvilFn (L2).
  const relAnvil = relative(process.cwd(), anvilBin);
  const evidence = collectEscrowEvidence({
    anvilPath: relAnvil,
    lockPath,
    compileEscrowFn: () => validArtifact,
    runAnvilFn: runAnvilOk,
  });
  assert.equal(capturedBin, anvilBin, 'anvilPath must be resolved to absolute path before exec');
  assert.equal(evidence.localOnly, true);
  assert.equal(evidence.releaseEnabled, false);
  assert.equal(evidence.runtimeTemplateIsDeployedIdentity, false);
  assert.equal(evidence.compiler, VALID_SOLC_VERSION);
  assert.equal(evidence.anvilVersion, VALID_ANVIL_VERSION);
  assert.equal(evidence.anvilBinarySha256, sha(Buffer.from('FAKE_ANVIL_BINARY')));
  assert.equal(evidence.dependencyLockSha256, sha(JSON.stringify(validLock)));
  assert.equal(evidence.solcTmpOverride, '0.2.7');
  assert.equal(evidence.creationBytecodeSha256, sha(Buffer.from('60016000', 'hex')));
  assert.equal(evidence.runtimeTemplateSha256, sha(Buffer.from('60026000', 'hex')));
  assert.deepEqual(capturedExecOpts.env, { PATH: '' });
  assert.equal(evidence.dependencies.solc.version, '0.8.38');
  assert.equal(evidence.dependencies['@openzeppelin/contracts'].integrity, 'sha512-oz');

  // Post-exec anvil binary swap TOCTOU detection (L2).
  const swappableAnvil = resolve(dir, 'anvil-swap');
  await writeFile(swappableAnvil, Buffer.from('ORIGINAL_ANVIL'));
  assert.throws(
    () => collectEscrowEvidence({
      anvilPath: swappableAnvil,
      lockPath,
      compileEscrowFn: () => validArtifact,
      runAnvilFn: () => {
        // Synchronously replace binary during exec
        spawnSync('sh', ['-c', `printf 'REPLACED_ANVIL_DIFF_SIZE' > "${swappableAnvil}"`]);
        return VALID_ANVIL_VERSION + '\n';
      },
    }),
    /changed during verification/i,
  );

  // Anchored Anvil version/commit checks refuse 1.7.10, version-only, and commit-only mismatches (L3).
  for (const badVer of [
    'anvil Version: 1.7.10 (4072e48705af9d93e3c0f6e29e93b5e9a40caed8)\n',
    'anvil Version: 1.7.1-stable (deadbeef00000000000000000000000000000000)\n',
    'anvil Version: 1.7.0 (4072e48705af9d93e3c0f6e29e93b5e9a40caed8)\n',
  ]) {
    assert.throws(
      () => collectEscrowEvidence({ anvilPath: anvilBin, lockPath, compileEscrowFn: () => validArtifact, runAnvilFn: () => badVer }),
      /Unexpected Anvil build/,
      badVer,
    );
  }

  // Invalid / non-hex / uppercase 0X bytecode refused instead of silently truncating Buffer.from(..., 'hex').
  for (const badArt of [
    { ...validArtifact, bytecode: '0X6001' },
    { ...validArtifact, bytecode: '0x600' },
    { ...validArtifact, bytecode: '0xzzzz' },
    { ...validArtifact, deployedBytecode: '0x123' },
  ]) {
    assert.throws(
      () => collectEscrowEvidence({ anvilPath: anvilBin, lockPath, compileEscrowFn: () => badArt, runAnvilFn: runAnvilOk }),
      /bytecode|hex|Invalid/i,
    );
  }

  // Symlinked anvil binary, symlinked lockfile, FIFO lockfile, and corrupt-UTF8 lockfile all refused.
  const anvilLink = resolve(dir, 'anvil-link');
  await symlink(anvilBin, anvilLink);
  assert.throws(() => collectEscrowEvidence({ anvilPath: anvilLink, lockPath, compileEscrowFn: () => validArtifact, runAnvilFn: runAnvilOk }));

  const lockLink = resolve(dir, 'lock-link.json');
  await symlink(lockPath, lockLink);
  assert.throws(() => collectEscrowEvidence({ anvilPath: anvilBin, lockPath: lockLink, compileEscrowFn: () => validArtifact, runAnvilFn: runAnvilOk }));

  const fifoLock = resolve(dir, 'fifo-lock.json');
  await run('mkfifo', [fifoLock]);
  const fifoStart = Date.now();
  assert.throws(() => collectEscrowEvidence({ anvilPath: anvilBin, lockPath: fifoLock, compileEscrowFn: () => validArtifact, runAnvilFn: runAnvilOk }));
  assert.ok(Date.now() - fifoStart < 1000);

  const badUtf8Lock = resolve(dir, 'bad-utf8-lock.json');
  await writeFile(badUtf8Lock, Buffer.from([0xff, 0xfe, 0x80]));
  assert.throws(() => collectEscrowEvidence({ anvilPath: anvilBin, lockPath: badUtf8Lock, compileEscrowFn: () => validArtifact, runAnvilFn: runAnvilOk }), /package-lock/);

  // Drifted tmp override, missing tmp integrity, nested solc/tmp shadow (L3), and missing dependency all refused.
  const badTmpLock = resolve(dir, 'bad-tmp-lock.json');
  const drifted = structuredClone(validLock);
  drifted.packages['node_modules/tmp'].version = '0.2.6';
  await writeFile(badTmpLock, JSON.stringify(drifted));
  assert.throws(() => collectEscrowEvidence({ anvilPath: anvilBin, lockPath: badTmpLock, compileEscrowFn: () => validArtifact, runAnvilFn: runAnvilOk }), /tmp/i);

  const noIntegrityTmp = resolve(dir, 'no-integrity-tmp-lock.json');
  const missingInt = structuredClone(validLock);
  delete missingInt.packages['node_modules/tmp'].integrity;
  await writeFile(noIntegrityTmp, JSON.stringify(missingInt));
  assert.throws(() => collectEscrowEvidence({ anvilPath: anvilBin, lockPath: noIntegrityTmp, compileEscrowFn: () => validArtifact, runAnvilFn: runAnvilOk }), /tmp/i);

  const shadowedTmp = resolve(dir, 'shadowed-tmp-lock.json');
  const shadow = structuredClone(validLock);
  shadow.packages['node_modules/solc/node_modules/tmp'] = { version: '0.2.6', integrity: 'sha512-old' };
  await writeFile(shadowedTmp, JSON.stringify(shadow));
  assert.throws(() => collectEscrowEvidence({ anvilPath: anvilBin, lockPath: shadowedTmp, compileEscrowFn: () => validArtifact, runAnvilFn: runAnvilOk }), /nested solc tmp/i);

  const missingDepLock = resolve(dir, 'missing-dep-lock.json');
  const missingDep = structuredClone(validLock);
  delete missingDep.packages['node_modules/ethers'];
  await writeFile(missingDepLock, JSON.stringify(missingDep));
  assert.throws(() => collectEscrowEvidence({ anvilPath: anvilBin, lockPath: missingDepLock, compileEscrowFn: () => validArtifact, runAnvilFn: runAnvilOk }), /dependency/i);
});
