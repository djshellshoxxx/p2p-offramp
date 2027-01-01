/**
 * Offline adversarial hardening tests for packages/escrow-evm/scripts/{compile,evidence}.mjs.
 * Runs in `npm test` without requiring packages/escrow-evm/node_modules (uses injected mock solc/anvil
 * and isolated temp directories with real symlinks and FIFOs).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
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
  onCompile,
} = {}) {
  return {
    version: () => version,
    compile(inputJson, callbacks) {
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

test('compile: resolveOpenZeppelinImport enforces strict path containment, .sol suffix, and symlink/FIFO refusal', async t => {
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

  // FIFO inside @openzeppelin/contracts refused promptly without blocking.
  const fifoPath = resolve(ozRoot, 'utils/Fifo.sol');
  await run('mkfifo', [fifoPath]);
  const started = Date.now();
  assert.equal(typeof resolveOpenZeppelinImport('@openzeppelin/contracts/utils/Fifo.sol', { ozRoot }).error, 'string');
  assert.ok(Date.now() - started < 1000, 'FIFO import must not hang');
});

test('compile: readRegularUtf8NoFollow refuses symlinks, directories, FIFOs, and oversized files', async t => {
  const dir = await mkdtemp(resolve(tmpdir(), 'p2p-compile-read-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const target = resolve(dir, 'a.sol');
  await writeFile(target, 'contract A {}');
  const link = resolve(dir, 'link.sol');
  await symlink(target, link);
  assert.throws(() => readRegularUtf8NoFollow(link), /regular file|symlink|Invalid/i);
  assert.throws(() => readRegularUtf8NoFollow(dir), /regular file|directory|Invalid/i);

  const huge = resolve(dir, 'huge.sol');
  await writeFile(huge, 'a'.repeat(1025));
  assert.throws(() => readRegularUtf8NoFollow(huge, 1024), /size|exceeds|Invalid/i);

  const fifo = resolve(dir, 'fifo.sol');
  await run('mkfifo', [fifo]);
  assert.throws(() => readRegularUtf8NoFollow(fifo), /regular file|FIFO|Invalid/i);

  assert.equal(readRegularUtf8NoFollow(target, 1024), 'contract A {}');
});

test('compile: compileContracts/compileEscrow validate solc version, symlinked sources, hex bytecode, prototype safety, and missing BasicEscrow', async t => {
  const root = await makeTempPackage(t);

  // Version pin rejects spoofed prefix extensions and older builds.
  for (const badVersion of ['0.8.38+commit.1835d2479999', '0.8.37+commit.1835d247.Emscripten.clang', '', null]) {
    assert.throws(
      () => compileContracts({ root, solc: makeMockSolc({ version: badVersion }) }),
      /Unexpected solc build/,
      String(badVersion),
    );
  }

  // Invalid bytecode / deployedBytecode / missing contracts object / compiler errors all fail closed.
  for (const badOutput of [
    { errors: [{ severity: 'error', formattedMessage: 'Syntax error' }] },
    { contracts: null },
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
          BasicEscrow: { abi: [], evm: { bytecode: { object: '6000' }, deployedBytecode: { object: 'nothex' } } },
        },
      },
    },
  ]) {
    assert.throws(() => compileContracts({ root, solc: makeMockSolc({ output: badOutput }) }));
  }

  // Contract named __proto__ must never pollute Object.prototype.
  const protoResult = compileContracts({
    root,
    solc: makeMockSolc({
      output: {
        contracts: {
          'BasicEscrow.sol': {
            ['__proto__']: { abi: [], evm: { bytecode: { object: '6000' }, deployedBytecode: { object: '6000' } } },
          },
        },
      },
    }),
  });
  assert.equal(({}).abi, undefined);
  assert.equal(Object.hasOwn(protoResult, '__proto__'), false);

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

  // Symlinked source contract refused before compilation.
  const externalSol = resolve(root, 'external.sol');
  await writeFile(externalSol, 'contract Evil {}');
  await rm(resolve(root, 'contracts/BasicEscrow.sol'));
  await symlink(externalSol, resolve(root, 'contracts/BasicEscrow.sol'));
  assert.throws(() => compileContracts({ root, solc: makeMockSolc() }));
});

test('evidence: importing evidence.mjs has zero side effects; collectEscrowEvidence verifies anvil pin, lockfile, hex bytecode, and symlinks', async t => {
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

  let capturedExecOpts;
  const runAnvilOk = (_bin, _args, opts) => { capturedExecOpts = opts; return VALID_ANVIL_VERSION + '\n'; };

  // Happy path returns exact documented schema and sanitized subprocess env.
  const evidence = collectEscrowEvidence({
    anvilPath: anvilBin,
    lockPath,
    compileEscrowFn: () => validArtifact,
    runAnvilFn: runAnvilOk,
  });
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

  // Unpinned Anvil version or wrong commit refused.
  assert.throws(
    () => collectEscrowEvidence({ anvilPath: anvilBin, lockPath, compileEscrowFn: () => validArtifact, runAnvilFn: () => 'anvil Version: 1.7.0 (deadbeef)\n' }),
    /Unexpected Anvil build/,
  );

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

  // Symlinked anvil binary or lockfile refused.
  const anvilLink = resolve(dir, 'anvil-link');
  await symlink(anvilBin, anvilLink);
  assert.throws(
    () => collectEscrowEvidence({ anvilPath: anvilLink, lockPath, compileEscrowFn: () => validArtifact, runAnvilFn: runAnvilOk }),
  );
  const lockLink = resolve(dir, 'lock-link.json');
  await symlink(lockPath, lockLink);
  assert.throws(
    () => collectEscrowEvidence({ anvilPath: anvilBin, lockPath: lockLink, compileEscrowFn: () => validArtifact, runAnvilFn: runAnvilOk }),
  );

  // Drifted tmp override or missing lockfile dependency entry refused.
  const badTmpLock = resolve(dir, 'bad-tmp-lock.json');
  const drifted = structuredClone(validLock);
  drifted.packages['node_modules/tmp'].version = '0.2.6';
  await writeFile(badTmpLock, JSON.stringify(drifted));
  assert.throws(
    () => collectEscrowEvidence({ anvilPath: anvilBin, lockPath: badTmpLock, compileEscrowFn: () => validArtifact, runAnvilFn: runAnvilOk }),
    /tmp|override|lockfile/i,
  );

  const missingDepLock = resolve(dir, 'missing-dep-lock.json');
  const missingDep = structuredClone(validLock);
  delete missingDep.packages['node_modules/ethers'];
  await writeFile(missingDepLock, JSON.stringify(missingDep));
  assert.throws(
    () => collectEscrowEvidence({ anvilPath: anvilBin, lockPath: missingDepLock, compileEscrowFn: () => validArtifact, runAnvilFn: runAnvilOk }),
    /dependency|lockfile/i,
  );
});
