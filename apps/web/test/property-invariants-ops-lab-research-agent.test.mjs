/**
 * Deterministic seeded property-based invariant suite for Ops, Lab, Research Receipts,
 * Agent Output Gate, NPM Registry Signatures, Acceptance Report, Repo Navigator,
 * Tool-Path Resolution, and G16 Independent Vector Oracle scripts.
 *
 * Production targets covered (11 modules, zero production edits, zero network):
 *   1. scripts/lib/tool-path.mjs
 *   2. scripts/lab/command.mjs
 *   3. scripts/lab/recipe.mjs
 *   4. scripts/lab/run.mjs
 *   5. scripts/research/receipts/receipt.mjs
 *   6. scripts/research/receipts/cli.mjs
 *   7. scripts/agent/check-output.mjs
 *   8. scripts/check-npm-registry-signatures.mjs
 *   9. scripts/acceptance-report.mjs
 *  10. scripts/dev/repo-nav.mjs
 *  11. scripts/vectors/g16_evm_independent.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveTool } from '../../../scripts/lib/tool-path.mjs';
import { runLabCommand } from '../../../scripts/lab/command.mjs';
import {
  IMAGE_DIGEST,
  LabError,
  NODE_VERSION,
  NPM_VERSION,
  cleanLabEnvironment,
  createLabRecipe,
  digestFiles,
  sha256 as labSha256,
  validatePortPolicy,
} from '../../../scripts/lab/recipe.mjs';
import { LAB_COMMANDS, runLab } from '../../../scripts/lab/run.mjs';
import {
  MAX_LOG_BYTES,
  MAX_RECEIPT_BYTES,
  admitReceipt,
  canonicalize,
  makeLog,
  parseCanonical,
  signingBytes,
} from '../../../scripts/research/receipts/receipt.mjs';
import { main as receiptCliMain } from '../../../scripts/research/receipts/cli.mjs';
import { checkBytes, checkIndex } from '../../../scripts/agent/check-output.mjs';
import { acceptanceReport } from '../../../scripts/acceptance-report.mjs';
import {
  DEFAULT_ROOT,
  analyzeChanged,
  classifyChangesTier,
  classifyPathTier,
  extractRelativeSpecifiers,
  findFeature,
  findTests,
  formatChanged,
  formatDeps,
  formatFeature,
  formatSummary,
  formatTests,
  getDeps,
  getSummary,
  parseCliArgs,
  runCli,
  scanWorkspaceDeps,
  usageText,
} from '../../../scripts/dev/repo-nav.mjs';

const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const TSX_IMPORT = resolve(ROOT, 'scripts/test-support/register-tsx.mjs');
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

const FIXED_GIT_ENV = Object.freeze({
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'PBT Fixture',
  GIT_AUTHOR_EMAIL: 'pbt@example.invalid',
  GIT_COMMITTER_NAME: 'PBT Fixture',
  GIT_COMMITTER_EMAIL: 'pbt@example.invalid',
  GIT_AUTHOR_DATE: '2027-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2027-01-01T00:00:00Z',
});

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randHex(rng, bytes) {
  let out = '';
  for (let i = 0; i < bytes; i++) {
    out += Math.floor(rng() * 256).toString(16).padStart(2, '0');
  }
  return out;
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function makeEd25519FromSeedHex(seedHex) {
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seedHex, 'hex')]),
    format: 'der',
    type: 'pkcs8',
  });
  const publicKey = createPublicKey(privateKey);
  const publicKeyPem = publicKey.export({ format: 'pem', type: 'spki' });
  return { privateKey, publicKey, publicKeyPem };
}

async function withTempDir(prefix, fn) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeTree(base, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(base, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
}

function gitRun(cwd, args, dateIso = '2027-01-01T00:00:00Z') {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
    cwd,
    env: { ...FIXED_GIT_ENV, GIT_AUTHOR_DATE: dateIso, GIT_COMMITTER_DATE: dateIso },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitRepo(cwd) {
  gitRun(cwd, ['init', '-b', 'main']);
}

function commitAll(cwd, msg, dateIso = '2027-01-01T00:00:00Z') {
  gitRun(cwd, ['add', '-A'], dateIso);
  gitRun(cwd, ['commit', '--allow-empty', '-m', msg], dateIso);
  return gitRun(cwd, ['rev-parse', 'HEAD'], dateIso);
}

function captureProcessStreams(fn) {
  let out = '';
  let err = '';
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = chunk => {
    out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  };
  process.stderr.write = chunk => {
    err += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  };
  try {
    const ret = fn();
    return { ret, stdout: out, stderr: err };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

// ============================================================================
// TEST 1: scripts/lib/tool-path.mjs
// ============================================================================
test('PBT: lib/tool-path.mjs resolveTool name grammar, PATH sanitization, world-writable skips & fallback', async () => {
  const seed = 0x10810001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=lib-tool-path`;

  // 1. Invalid tool names fail closed with TOOL_NAME_INVALID.
  for (const badName of [undefined, null, 123, '', '-git', '.git', '_git', 'a/b', 'a\\b', 'a b', 'a;b', 'a'.repeat(65)]) {
    assert.throws(() => resolveTool(badName, '/usr/bin'), /^Error: TOOL_NAME_INVALID$/, `${tag} badName=${JSON.stringify(badName)}: throws TOOL_NAME_INVALID`);
  }

  // 2. Filesystem PATH resolution invariants.
  await withTempDir('pbt-tool-path-', async base => {
    const safe1 = join(base, 'safe-1');
    const safe2 = join(base, 'safe-2');
    const worldDir = join(base, 'world-dir');
    const fileAsDir = join(base, 'file-as-dir');
    await mkdir(safe1, { recursive: true, mode: 0o755 });
    await mkdir(safe2, { recursive: true, mode: 0o755 });
    await mkdir(worldDir, { recursive: true, mode: 0o755 });
    await chmod(safe1, 0o755);
    await chmod(safe2, 0o755);
    await chmod(worldDir, 0o777);
    await writeFile(fileAsDir, 'not-a-dir\n', { mode: 0o755 });

    const toolName = `pbt-tool-${randHex(rng, 4)}.v1_0`;
    const maxName = `t${'a'.repeat(63)}`;
    assert.equal(maxName.length, 64, `${tag}: maxName is exactly 64 chars`);

    // Plant unsafe / non-qualifying candidates before safe2!
    const worldBin = join(worldDir, toolName);
    await writeFile(worldBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await chmod(worldBin, 0o755);

    const worldWritableExec = join(safe1, toolName);
    await writeFile(worldWritableExec, '#!/bin/sh\nexit 0\n', { mode: 0o777 });
    await chmod(worldWritableExec, 0o777);

    const dirNamedTool = join(safe1, 'dir-tool');
    await mkdir(dirNamedTool, { mode: 0o755 });
    const nonExecTool = join(safe1, 'nonexec-tool');
    await writeFile(nonExecTool, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
    await chmod(nonExecTool, 0o644);

    // Plant valid executables in safe2!
    const validExec = join(safe2, toolName);
    const validMax = join(safe2, maxName);
    await writeFile(validExec, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await chmod(validExec, 0o755);
    await writeFile(validMax, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await chmod(validMax, 0o755);

    const compositePath = ['relative/bin', join(base, 'missing-dir'), fileAsDir, worldDir, safe1, safe2].join(delimiter);
    assert.equal(resolveTool(toolName, compositePath), validExec, `${tag}: skips relative, missing, file-as-dir, world-writable dir, and world-writable file to pick safe2`);
    assert.equal(resolveTool(maxName, compositePath), validMax, `${tag}: accepts boundary 64-char tool name`);
    assert.throws(() => resolveTool('dir-tool', compositePath), /^Error: TOOL_NOT_FOUND$/, `${tag}: directory matching tool name skipped -> TOOL_NOT_FOUND`);
    assert.throws(() => resolveTool('nonexec-tool', compositePath), /^Error: TOOL_NOT_FOUND$/, `${tag}: non-executable regular file skipped -> TOOL_NOT_FOUND`);
    assert.throws(() => resolveTool('missing-tool', ''), /^Error: TOOL_NOT_FOUND$/, `${tag}: empty searchPath throws TOOL_NOT_FOUND`);

    // Ambient default PATH resolves standard 'sh' to an absolute path.
    const shPath = resolveTool('sh');
    assert.equal(shPath.startsWith('/'), true, `${tag}: default PATH resolves sh to absolute path`);
  });
});

// ============================================================================
// TEST 2: scripts/lab/command.mjs, scripts/lab/recipe.mjs, scripts/lab/run.mjs
// ============================================================================
test('PBT: lab command, recipe & run bounded logs, port/env/digest policies, evidence layout & CLI', async () => {
  const seed = 0x10820001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=lab-command-recipe-run`;

  // 1. Constants & LabError.
  assert.equal(IMAGE_DIGEST.startsWith('sha256:'), true, `${tag}: IMAGE_DIGEST pinned sha256`);
  assert.equal(NODE_VERSION, 'v24.19.0', `${tag}: NODE_VERSION exact pin`);
  assert.equal(NPM_VERSION, '11.17.0', `${tag}: NPM_VERSION exact pin`);
  assert.equal(labSha256('lab-test'), sha256Hex('lab-test'), `${tag}: lab sha256 matches crypto`);
  const le = new LabError('LAB_UNSUPPORTED');
  assert.equal(le instanceof Error && le.code === 'LAB_UNSUPPORTED' && le.message === 'LAB_UNSUPPORTED', true, `${tag}: LabError sets code and message`);
  assert.equal(Object.isFrozen(LAB_COMMANDS), true, `${tag}: LAB_COMMANDS frozen`);
  assert.equal(LAB_COMMANDS.foundation.length, 5, `${tag}: foundation mode has 5 commands`);
  assert.equal(LAB_COMMANDS.journey.length, 4, `${tag}: journey mode has 4 commands`);

  // 2. validatePortPolicy exact contract!
  const validPortCfg = {
    forwardPorts: [3000],
    portsAttributes: { '3000': { label: 'preview' } },
    otherPortsAttributes: { onAutoForward: 'ignore' },
  };
  assert.doesNotThrow(() => validatePortPolicy(validPortCfg), `${tag}: valid port policy accepted`);
  for (const [label, badCfg] of [
    ['wrong-port', { ...validPortCfg, forwardPorts: [3001] }],
    ['extra-port', { ...validPortCfg, forwardPorts: [3000, 8545] }],
    ['missing-port-attr', { ...validPortCfg, portsAttributes: {} }],
    ['visibility-private', { ...validPortCfg, portsAttributes: { '3000': { label: 'preview', visibility: 'private' } } }],
    ['visibility-undefined-own', { ...validPortCfg, portsAttributes: { '3000': { label: 'preview', visibility: undefined } } }],
    ['autoforward-notify', { ...validPortCfg, otherPortsAttributes: { onAutoForward: 'notify' } }],
    ['missing-other-ports', { forwardPorts: [3000], portsAttributes: { '3000': { label: 'preview' } } }],
  ]) {
    assert.throws(() => validatePortPolicy(badCfg), err => err instanceof LabError && err.code === 'PORT_EXPOSURE', `${tag} portPolicy=${label}: throws PORT_EXPOSURE`);
  }

  // 3. cleanLabEnvironment allowlist + forced FOUNDRY_OFFLINE='true'!
  const cleanedEnv = cleanLabEnvironment({
    PATH: '/usr/bin',
    HOME: '/tmp/home',
    TMPDIR: '/tmp',
    LANG: 'C.UTF-8',
    FOUNDRY_BIN: '/opt/foundry',
    FOUNDRY_SOLC: '/opt/solc',
    FOUNDRY_OFFLINE: 'false',
    SEPOLIA_SELLER_PRIVATE_KEY: '0xdeadbeef',
    AWS_SECRET_ACCESS_KEY: 'topsecret',
    NUMERIC_VAL: 42,
  });
  assert.deepEqual(
    cleanedEnv,
    {
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      TMPDIR: '/tmp',
      LANG: 'C.UTF-8',
      FOUNDRY_BIN: '/opt/foundry',
      FOUNDRY_SOLC: '/opt/solc',
      FOUNDRY_OFFLINE: 'true',
    },
    `${tag}: cleanLabEnvironment preserves allowlist only and forces FOUNDRY_OFFLINE=true`,
  );

  await withTempDir('pbt-lab-', async base => {
    // 4. digestFiles order-independence, symlink/component/size/traversal refusals!
    const root = join(base, 'ws');
    await writeTree(root, {
      'dir/a.txt': 'alpha\n',
      'dir/b.txt': 'beta\n',
    });
    const d1 = await digestFiles(root, ['dir/b.txt', 'dir/a.txt']);
    const d2 = await digestFiles(root, ['dir/a.txt', 'dir/b.txt']);
    const expectedDigest = sha256Hex(JSON.stringify([
      { path: 'dir/a.txt', sha256: sha256Hex('alpha\n') },
      { path: 'dir/b.txt', sha256: sha256Hex('beta\n') },
    ]));
    assert.equal(d1, expectedDigest, `${tag}: digestFiles matches canonical sorted JSON sha256`);
    assert.equal(d1, d2, `${tag}: digestFiles is order-independent`);

    await symlink(join(root, 'dir/a.txt'), join(root, 'dir/sym.txt'));
    await symlink(join(root, 'dir'), join(root, 'sym-dir'));
    const over16Path = join(root, 'dir/over16m.bin');
    await writeFile(over16Path, '');
    await truncate(over16Path, 16 * 1024 * 1024 + 1);

    for (const [label, badPaths] of [
      ['traversal', ['dir/../dir/a.txt']],
      ['empty-segment', ['dir//a.txt']],
      ['leading-slash', ['/etc/passwd']],
      ['space-char', ['dir/a b.txt']],
      ['file-symlink', ['dir/sym.txt']],
      ['parent-dir-symlink', ['sym-dir/a.txt']],
      ['directory-entry', ['dir']],
      ['over-16MiB', ['dir/over16m.bin']],
    ]) {
      await assert.rejects(() => digestFiles(root, badPaths), err => err instanceof LabError && err.code === 'LAB_PATH_INVALID', `${tag} digestBad=${label}: throws LAB_PATH_INVALID`);
    }

    // createLabRecipe refuses mismatched host Node version cleanly with LAB_UNSUPPORTED!
    if (process.version !== NODE_VERSION) {
      await assert.rejects(() => createLabRecipe(root), err => err instanceof LabError && err.code === 'LAB_UNSUPPORTED', `${tag}: createLabRecipe refuses non-pinned Node version`);
    }

    // 5. runLabCommand: pre-abort, missing binary, normal stdout+stderr, maxBytes kill, timeoutMs kill, mid-flight abort!
    await assert.rejects(
      () => runLabCommand(process.execPath, ['-e', 'process.exit(0)'], { root, env: cleanLabEnvironment(process.env), signal: AbortSignal.abort() }),
      /^Error: LAB_CANCELLED$/,
      `${tag}: pre-aborted runLabCommand rejects with LAB_CANCELLED`,
    );
    await assert.rejects(
      () => runLabCommand(join(base, 'nonexistent-binary-pbt'), [], { root, env: cleanLabEnvironment(process.env) }),
      /^Error: LAB_COMMAND_FAILED$/,
      `${tag}: spawn ENOENT rejects with LAB_COMMAND_FAILED`,
    );

    const okCmd = await runLabCommand(process.execPath, ['-e', 'process.stdout.write("ok-out\\n"); process.stderr.write("ok-err\\n");'], {
      root,
      env: cleanLabEnvironment(process.env),
    });
    assert.equal(okCmd.exitCode, 0, `${tag}: okCmd exitCode 0`);
    assert.equal(okCmd.exitSignal, null, `${tag}: okCmd exitSignal null`);
    assert.equal(okCmd.bounded, true, `${tag}: okCmd bounded true`);
    assert.equal(okCmd.timedOut, false, `${tag}: okCmd timedOut false`);
    assert.equal(okCmd.cancelled, false, `${tag}: okCmd cancelled false`);
    assert.equal(okCmd.logSha256, sha256Hex(okCmd.log), `${tag}: okCmd logSha256 matches captured log bytes`);
    assert.deepEqual(okCmd.command, [process.execPath, '-e', 'process.stdout.write("ok-out\\n"); process.stderr.write("ok-err\\n");'], `${tag}: okCmd preserves command array`);

    const overCmd = await runLabCommand(process.execPath, ['-e', 'process.stdout.write("x".repeat(4096));'], {
      root,
      env: cleanLabEnvironment(process.env),
      maxBytes: 128,
    });
    assert.equal(overCmd.bounded, false, `${tag}: exceeding maxBytes sets bounded=false`);
    assert.equal(overCmd.log.length <= 128, true, `${tag}: captured log never exceeds maxBytes`);

    const timedCmd = await runLabCommand(process.execPath, ['-e', 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);'], {
      root,
      env: cleanLabEnvironment(process.env),
      timeoutMs: 80,
    });
    assert.equal(timedCmd.timedOut, true, `${tag}: timeoutMs kills child and sets timedOut=true`);

    // Mid-flight AbortSignal cancellation (without hitting timeoutMs)!
    const cancelCmd = await runLabCommand(process.execPath, ['-e', 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);'], {
      root,
      env: cleanLabEnvironment(process.env),
      signal: AbortSignal.timeout(80),
      timeoutMs: 10_000,
    });
    assert.equal(cancelCmd.cancelled, true, `${tag}: mid-flight AbortSignal kills child and sets cancelled=true`);
    assert.equal(cancelCmd.timedOut, false, `${tag}: mid-flight AbortSignal does not set timedOut=true`);

    // 6. runLab: mode allowlist, 0700/0600 evidence directory & files, sanitized env forwarding, failure short-circuit!
    let recipeCalls = 0;
    const fakeRecipe = {
      sourceCommit: randHex(rng, 20),
      sourceDirty: false,
      devcontainerDigest: randHex(rng, 32),
      imageDigest: IMAGE_DIGEST,
      toolVersions: { node: NODE_VERSION, npm: NPM_VERSION },
      lockfileDigest: randHex(rng, 32),
      fixturesDigest: randHex(rng, 32),
      chainIds: ['31337'],
    };
    const fakeCreateRecipe = async () => {
      recipeCalls++;
      return fakeRecipe;
    };

    for (const badMode of [undefined, '', 'evil', '__proto__', 'toString', 'constructor']) {
      await assert.rejects(
        () => runLab({ root, mode: badMode, output: join(base, 'dist-lab'), createRecipe: fakeCreateRecipe, runCommand: async () => { throw new Error('must not run'); } }),
        err => err instanceof LabError && err.code === 'LAB_UNSUPPORTED',
        `${tag} badMode=${String(badMode)}: throws LAB_UNSUPPORTED pre-recipe`,
      );
    }
    assert.equal(recipeCalls, 0, `${tag}: unknown mode refuses before calling createRecipe`);

    for (const mode of ['foundation', 'journey']) {
      const seen = [];
      const labOut = join(base, `out-${mode}`);
      const res = await runLab({
        root,
        mode,
        output: labOut,
        env: { PATH: '/usr/bin', SECRET_KEY: 'must-be-stripped', FOUNDRY_OFFLINE: 'false' },
        createRecipe: fakeCreateRecipe,
        runCommand: async (cmd, args, opts) => {
          seen.push({ cmd, args, env: opts.env });
          const log = Buffer.from(`ran:${cmd}:${args.join(' ')}\n`);
          return { command: [cmd, ...args], exitCode: 0, exitSignal: null, logSha256: sha256Hex(log), log, bounded: true, timedOut: false, cancelled: false };
        },
      });
      assert.equal(res.passed, LAB_COMMANDS[mode].length, `${tag} mode=${mode}: passed matches exact command count`);
      assert.equal(res.qualification, 'local-fake-funds-only', `${tag} mode=${mode}: qualification label exact`);
      assert.equal(res.sourceCommit, fakeRecipe.sourceCommit, `${tag} mode=${mode}: forwards sourceCommit`);
      assert.equal((await stat(labOut)).mode & 0o777, 0o700, `${tag} mode=${mode}: output dir mode 0700`);
      assert.equal((await stat(join(res.output, 'recipe.json'))).mode & 0o777, 0o600, `${tag} mode=${mode}: recipe.json mode 0600`);
      assert.equal((await stat(join(res.output, 'run.json'))).mode & 0o777, 0o600, `${tag} mode=${mode}: run.json mode 0600`);
      const runJson = JSON.parse(await readFile(join(res.output, 'run.json'), 'utf8'));
      assert.equal(runJson.recipeSha256, sha256Hex(JSON.stringify(fakeRecipe)), `${tag} mode=${mode}: run.json records exact recipeSha256`);
      assert.equal(runJson.results.length, LAB_COMMANDS[mode].length, `${tag} mode=${mode}: run.json records every command result`);
      assert.equal(seen.every(s => s.env.SECRET_KEY === undefined && s.env.FOUNDRY_OFFLINE === 'true'), true, `${tag} mode=${mode}: every command receives sanitized offline env`);
    }

    // Command failure modes: exitCode !== 0, bounded: false, timedOut: true, cancelled: true -> LAB_COMMAND_FAILED & short-circuits!
    for (const [label, patch] of [
      ['exit-1', { exitCode: 1 }],
      ['unbounded', { bounded: false }],
      ['timed-out', { timedOut: true }],
      ['cancelled', { cancelled: true }],
    ]) {
      let ran = 0;
      const failOut = join(base, `fail-${label}`);
      await assert.rejects(
        () => runLab({
          root,
          mode: 'journey',
          output: failOut,
          createRecipe: fakeCreateRecipe,
          runCommand: async (cmd, args) => {
            ran++;
            const log = Buffer.from('fail-log\n');
            return { command: [cmd, ...args], exitCode: 0, exitSignal: null, logSha256: sha256Hex(log), log, bounded: true, timedOut: false, cancelled: false, ...(ran === 2 ? patch : {}) };
          },
        }),
        err => err instanceof LabError && err.code === 'LAB_COMMAND_FAILED',
        `${tag} labFail=${label}: throws LAB_COMMAND_FAILED`,
      );
      assert.equal(ran, 2, `${tag} labFail=${label}: stops immediately after failing command #2`);
    }

    // CLI isMain check on invalid mode!
    const cliLab = resolve(ROOT, 'scripts/lab/run.mjs');
    const cBadMode = spawnSync(process.execPath, [cliLab, 'not-a-mode'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    assert.equal(cBadMode.status, 1, `${tag}: lab CLI invalid mode exits 1`);
    assert.equal(cBadMode.stderr.trim(), 'LAB_UNSUPPORTED', `${tag}: lab CLI prints LAB_UNSUPPORTED`);
  });
});

// ============================================================================
// TEST 3: scripts/research/receipts/receipt.mjs & scripts/research/receipts/cli.mjs
// ============================================================================
test('PBT: research/receipts canonicalization, makeLog redaction, admitReceipt verification & CLI', async () => {
  const seed = 0x10830001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=research-receipts`;

  // 1. canonicalize & parseCanonical strict invariants!
  assert.equal(canonicalize({ b: 2, a: [1, true, null, 'x'] }), '{"a":[1,true,null,"x"],"b":2}', `${tag}: canonicalize sorts keys with zero whitespace`);
  assert.deepEqual(parseCanonical(Buffer.from('{"a":1,"b":2}', 'utf8')), { a: 1, b: 2 }, `${tag}: parseCanonical accepts canonical UTF-8 Buffer`);

  let deep = 0;
  for (let i = 0; i < 18; i++) deep = { a: deep };
  for (const [label, badVal] of [
    ['depth-gt-16', deep],
    ['neg-zero', -0],
    ['float', 1.5],
    ['nan', Number.NaN],
    ['null-proto', Object.create(null)],
    ['date-instance', new Date(0)],
  ]) {
    assert.throws(() => canonicalize(badVal), /^Error: EVIDENCE_SCHEMA$/, `${tag} canonBad=${label}: throws EVIDENCE_SCHEMA`);
  }
  for (const [label, badIn] of [
    ['number', 123],
    ['non-canonical-space', '{"a": 1}'],
    ['unsorted-keys', '{"b":1,"a":2}'],
    ['invalid-utf8', Buffer.from([0xff, 0xfe])],
    ['over-max-bytes', `"${'a'.repeat(MAX_RECEIPT_BYTES)}"`],
  ]) {
    assert.throws(() => parseCanonical(badIn), /^Error: EVIDENCE_SCHEMA$/, `${tag} parseCanonBad=${label}: throws EVIDENCE_SCHEMA`);
  }

  // 2. makeLog: secret redaction, secret config bounds, UTF-8 codepoint truncation, post-redaction hashing!
  for (const [label, badSecrets] of [
    ['not-array', 'abc'],
    ['empty-secret', ['']],
    ['non-string-secret', [123]],
    ['over-4096-secret', ['a'.repeat(4097)]],
    ['over-256-secrets', Array.from({ length: 257 }, (_, i) => `s${i}`)],
  ]) {
    assert.throws(() => makeLog(0, 'ok', { secrets: badSecrets }), /^Error: EVIDENCE_SECRET_CONFIGURATION$/, `${tag} secretCfg=${label}: throws EVIDENCE_SECRET_CONFIGURATION`);
  }
  for (const [label, idx, text] of [
    ['neg-idx', -1, 'ok'],
    ['idx-64', 64, 'ok'],
    ['float-idx', 1.5, 'ok'],
    ['non-string', 0, 99],
    ['over-1MiB', 0, 'a'.repeat(1024 * 1024 + 1)],
    ['lone-surrogate', 0, 'bad\uD800text'],
  ]) {
    assert.throws(() => makeLog(idx, text), /^Error: EVIDENCE_SCHEMA$/, `${tag} makeLogBad=${label}: throws EVIDENCE_SCHEMA`);
  }

  const rawSecret = `TopSecretValue${randHex(rng, 8)}`;
  const rawLogText = [
    `known=${rawSecret}`,
    'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    'api_key="mySecretApiKey99"',
    `token=ghp_${'A'.repeat(24)}`,
    `aws=AKIA${'1'.repeat(16)}`,
    'https://alice:hunter2@proxy.example/rpc',
    '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----',
  ].join('\n');
  const logEntry = makeLog(0, rawLogText, { secrets: [rawSecret] });
  assert.equal(logEntry.redacted, true, `${tag}: makeLog marks redacted=true`);
  assert.equal(logEntry.truncated, false, `${tag}: short log not truncated`);
  assert.equal(logEntry.text.includes(rawSecret), false, `${tag}: explicit secret scrubbed`);
  assert.equal(logEntry.text.includes('hunter2'), false, `${tag}: URL password scrubbed`);
  assert.equal(logEntry.text.includes('PRIVATE KEY'), false, `${tag}: PEM private key scrubbed`);
  assert.equal(logEntry.sha256, sha256Hex(logEntry.text), `${tag}: makeLog hashes ONLY post-redaction text`);
  assert.notEqual(logEntry.sha256, sha256Hex(rawLogText), `${tag}: makeLog digest differs from pre-redaction text`);

  // Truncation on 4-byte emoji preserves valid UTF-8 and stays <= MAX_LOG_BYTES!
  const bigEmoji = '🔐'.repeat(2100); // 8400 bytes > 8192
  const truncLog = makeLog(1, bigEmoji);
  assert.equal(truncLog.truncated, true, `${tag}: >8192 byte log sets truncated=true`);
  assert.equal(Buffer.byteLength(truncLog.text) <= MAX_LOG_BYTES, true, `${tag}: truncated log <= MAX_LOG_BYTES`);
  assert.equal(truncLog.text.isWellFormed(), true, `${tag}: truncated emoji log stays well-formed UTF-8`);
  assert.equal(truncLog.sha256, sha256Hex(truncLog.text), `${tag}: truncated log hashes retained bytes`);

  // 3. Full admitReceipt + signingBytes + cli.mjs main() on self-contained temp git repo!
  await withTempDir('pbt-receipts-', async base => {
    const repo = join(base, 'repo');
    await mkdir(repo, { recursive: true });
    initGitRepo(repo);
    const srcBytes = Buffer.from('export const ok = 1;\n');
    const fixBytes = Buffer.from('{"fixture":true}\n');
    await writeTree(repo, {
      'src/app.mjs': srcBytes,
      'test/fix.json': fixBytes,
    });
    const commitSha = commitAll(repo, 'initial receipt source');
    const repository = 'https://github.com/example/p2p-offramp';

    const signerKey = makeEd25519FromSeedHex(randHex(rng, 32));
    const otherKey = makeEd25519FromSeedHex(randHex(rng, 32));
    const rsaKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaPem = rsaKey.publicKey.export({ format: 'pem', type: 'spki' });

    const validPolicy = {
      format: 'p2p-offramp/research-trust/v1',
      repository,
      commit: commitSha,
      requireSigner: false,
      trustedSigners: [{ id: 'auditor-1', publicKeyPem: signerKey.publicKeyPem }],
    };

    const makeBaseReceipt = (overrides = {}) => {
      const log0 = makeLog(0, 'all tests passed\n');
      return {
        format: 'p2p-offramp/research-evidence/v1',
        id: 'rcpt-001',
        repository,
        commit: commitSha,
        createdAt: '2027-01-01T00:00:00.000Z',
        sources: [
          { path: 'src/app.mjs', sha256: sha256Hex(srcBytes) },
          { path: 'test/fix.json', sha256: sha256Hex(fixBytes) },
        ],
        commands: [{
          argv: ['node', '--test', 'src/app.mjs'],
          cwd: '.',
          execution: 'EXECUTED',
          exitCode: 0,
          signal: null,
          tests: { passed: 3, failed: 0, skipped: 0, todo: 0, cancelled: 0 },
        }],
        tools: [{
          name: 'node',
          version: 'v24.24.0',
          origin: 'nodejs.org',
          license: 'MIT',
          sourceCommit: null,
          binarySha256: null,
        }],
        buildConfiguration: [{ name: 'NODE_ENV', value: 'test' }],
        fixtures: [{
          path: 'test/fix.json',
          sha256: sha256Hex(fixBytes),
          origin: 'local-synthetic',
          license: 'MIT',
          rights: 'synthetic-test-only',
          synthetic: true,
        }],
        fixtureNote: 'Synthetic fixture only.',
        result: 'PASS',
        logs: [log0],
        limitations: ['Offline local check only.'],
        reproducibility: ['node --test src/app.mjs'],
        attestation: null,
        ...overrides,
      };
    };

    const signReceiptObj = (rcpt, signerId = 'auditor-1', privKey = signerKey.privateKey) => {
      const withStub = { ...rcpt, attestation: { algorithm: 'Ed25519', signer: signerId, signature: '0'.repeat(128) } };
      const sig = cryptoSign(null, signingBytes(withStub), privKey).toString('hex');
      return { ...rcpt, attestation: { algorithm: 'Ed25519', signer: signerId, signature: sig } };
    };

    assert.throws(() => signingBytes(makeBaseReceipt()), /^Error: EVIDENCE_SIGNER_REQUIRED$/, `${tag}: signingBytes refuses missing attestation`);

    // Signed PASS admitted as TRUSTED_ATTESTATION (never executionVerified or releaseAuthorized)!
    const signedPass = signReceiptObj(makeBaseReceipt());
    const admittedPass = admitReceipt(canonicalize(signedPass), { root: repo, repository, commit: commitSha, policy: validPolicy });
    assert.deepEqual(
      admittedPass,
      { result: 'PASS', admission: 'TRUSTED_ATTESTATION', signer: 'auditor-1', executionVerified: false, releaseAuthorized: false },
      `${tag}: signed PASS admitted with TRUSTED_ATTESTATION and releaseAuthorized=false`,
    );

    // Unauthenticated FAIL admitted when requireSigner=false, refused when requireSigner=true!
    const unauthFail = makeBaseReceipt({ result: 'FAIL' });
    assert.deepEqual(
      admitReceipt(canonicalize(unauthFail), { root: repo, repository, commit: commitSha }),
      { result: 'FAIL', admission: 'UNAUTHENTICATED_RECORD', signer: null, executionVerified: false, releaseAuthorized: false },
      `${tag}: unauthenticated FAIL admitted without policy`,
    );
    assert.throws(
      () => admitReceipt(canonicalize(unauthFail), { root: repo, repository, commit: commitSha, policy: { ...validPolicy, requireSigner: true } }),
      /^Error: EVIDENCE_SIGNER_REQUIRED$/,
      `${tag}: unauthenticated FAIL refused when requireSigner=true`,
    );
    assert.throws(
      () => admitReceipt(canonicalize(makeBaseReceipt({ result: 'PASS' })), { root: repo, repository, commit: commitSha, policy: validPolicy }),
      /^Error: EVIDENCE_SIGNER_REQUIRED$/,
      `${tag}: unauthenticated PASS always throws EVIDENCE_SIGNER_REQUIRED`,
    );

    // Schema & semantics refusal matrix -> EVIDENCE_SCHEMA!
    for (const [label, patch] of [
      ['extra-field', { extra: 1 }],
      ['bad-createdAt-non-iso', { createdAt: '2027-02-30T00:00:00.000Z' }],
      ['non-https-repo', { repository: 'http://github.com/example/repo' }],
      ['repo-with-query', { repository: 'https://github.com/example/repo?x=1' }],
      ['repo-non-canonical', { repository: 'https://GITHUB.COM/example/repo' }],
      ['dup-sources', { sources: [{ path: 'src/app.mjs', sha256: sha256Hex(srcBytes) }, { path: 'src/app.mjs', sha256: sha256Hex(srcBytes) }] }],
      ['dotgit-source', { sources: [{ path: '.git/HEAD', sha256: sha256Hex('x') }], fixtures: [] }],
      ['fixture-not-in-sources', { fixtures: [{ path: 'test/other.json', sha256: sha256Hex('x'), origin: 'o', license: 'MIT', rights: 'r', synthetic: true }] }],
      ['dup-tools', { tools: [makeBaseReceipt().tools[0], makeBaseReceipt().tools[0]] }],
      ['dup-buildConfig', { buildConfiguration: [{ name: 'A', value: '1' }, { name: 'A', value: '2' }] }],
      ['unsafe-cwd', { commands: [{ ...makeBaseReceipt().commands[0], cwd: '../escape' }] }],
      ['log-count-mismatch', { logs: [makeLog(0, 'a'), makeLog(1, 'b')] }],
      ['log-sha-mismatch', { logs: [{ ...makeLog(0, 'a'), sha256: '0'.repeat(64) }] }],
    ]) {
      const badRcpt = makeBaseReceipt({ result: 'FAIL', ...patch });
      assert.throws(() => admitReceipt(canonicalize(badRcpt), { root: repo, repository: badRcpt.repository, commit: commitSha }), /^Error: EVIDENCE_SCHEMA$/, `${tag} schemaBad=${label}: throws EVIDENCE_SCHEMA`);
    }

    // Result contradiction matrix -> EVIDENCE_RESULT_CONTRADICTION!
    for (const [label, cmdPatch] of [
      ['skipped-exec', { execution: 'SKIPPED' }],
      ['nonzero-exit', { exitCode: 1 }],
      ['signal-set', { signal: 'SIGTERM' }],
      ['tests-failed', { tests: { passed: 1, failed: 1, skipped: 0, todo: 0, cancelled: 0 } }],
      ['tests-skipped', { tests: { passed: 1, failed: 0, skipped: 1, todo: 0, cancelled: 0 } }],
      ['tests-todo', { tests: { passed: 1, failed: 0, skipped: 0, todo: 1, cancelled: 0 } }],
      ['tests-cancelled', { tests: { passed: 1, failed: 0, skipped: 0, todo: 0, cancelled: 1 } }],
      ['tests-zero-passed', { tests: { passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0 } }],
      ['tests-null', { tests: null }],
    ]) {
      const base = makeBaseReceipt({ commands: [{ ...makeBaseReceipt().commands[0], ...cmdPatch }] });
      const badPass = signReceiptObj(base);
      assert.throws(() => admitReceipt(canonicalize(badPass), { root: repo, repository, commit: commitSha, policy: validPolicy }), /^Error: EVIDENCE_RESULT_CONTRADICTION$/, `${tag} contradiction=${label}: throws EVIDENCE_RESULT_CONTRADICTION`);
    }

    // Contextual & explicit secret detection -> EVIDENCE_SECRET; redacted placeholder passes!
    const okRedacted = signReceiptObj(makeBaseReceipt({
      buildConfiguration: [{ name: 'api_key', value: '[REDACTED]' }],
      commands: [{ ...makeBaseReceipt().commands[0], argv: ['node', '--token', '[REDACTED]', 'src/app.mjs'] }],
    }));
    assert.equal(admitReceipt(canonicalize(okRedacted), { root: repo, repository, commit: commitSha, policy: validPolicy }).admission, 'TRUSTED_ATTESTATION', `${tag}: [REDACTED] contextual secret fields allowed`);

    for (const [label, patch, secrets] of [
      ['explicit-secret-in-note', { fixtureNote: `contains ${rawSecret}` }, [rawSecret]],
      ['buildConfig-unredacted-secret', { buildConfiguration: [{ name: 'api_key', value: 'plainval' }] }, []],
      ['argv-flag-unredacted-secret', { commands: [{ ...makeBaseReceipt().commands[0], argv: ['node', '--token', 'plainval'] }] }, []],
      ['secret-spanning-argv', { commands: [{ ...makeBaseReceipt().commands[0], argv: ['partA', 'partB'] }] }, ['partA partB']],
      ['github-pat-in-note', { fixtureNote: `leaked ghp_${'B'.repeat(24)}` }, []],
    ]) {
      const leaked = makeBaseReceipt({ result: 'FAIL', ...patch });
      assert.throws(() => admitReceipt(canonicalize(leaked), { root: repo, repository, commit: commitSha, secrets }), /^Error: EVIDENCE_SECRET$/, `${tag} secretLeak=${label}: throws EVIDENCE_SECRET`);
    }

    // Source admission refusals -> EVIDENCE_SOURCE_MISMATCH!
    assert.throws(() => admitReceipt(canonicalize(signedPass), { root: repo, repository: 'https://github.com/other/repo', commit: commitSha, policy: validPolicy }), /^Error: EVIDENCE_SOURCE_MISMATCH$/, `${tag}: repository mismatch refused`);
    assert.throws(() => admitReceipt(canonicalize(signedPass), { root: repo, repository, commit: '0'.repeat(40), policy: validPolicy }), /^Error: EVIDENCE_SOURCE_MISMATCH$/, `${tag}: commit mismatch refused`);
    assert.throws(() => admitReceipt(canonicalize(signedPass), { root: join(repo, 'src'), repository, commit: commitSha, policy: validPolicy }), /^Error: EVIDENCE_SOURCE_MISMATCH$/, `${tag}: subdirectory root (not git toplevel) refused`);

    await writeFile(join(repo, 'src/app.mjs'), 'export const drifted = 2;\n');
    assert.throws(() => admitReceipt(canonicalize(signedPass), { root: repo, repository, commit: commitSha, policy: validPolicy }), /^Error: EVIDENCE_SOURCE_MISMATCH$/, `${tag}: working-tree drift refused`);
    await writeFile(join(repo, 'src/app.mjs'), srcBytes);

    await rm(join(repo, 'src/app.mjs'));
    await symlink(join(repo, 'test/fix.json'), join(repo, 'src/app.mjs'));
    assert.throws(() => admitReceipt(canonicalize(signedPass), { root: repo, repository, commit: commitSha, policy: validPolicy }), /^Error: EVIDENCE_SOURCE_MISMATCH$/, `${tag}: symlinked source file refused`);
    await rm(join(repo, 'src/app.mjs'));
    await writeFile(join(repo, 'src/app.mjs'), srcBytes);

    // Policy & signature refusals!
    for (const [label, badPol] of [
      ['bad-format', { ...validPolicy, format: 'other' }],
      ['wrong-repo', { ...validPolicy, repository: 'https://github.com/other/repo' }],
      ['wrong-commit', { ...validPolicy, commit: '0'.repeat(40) }],
      ['non-bool-require', { ...validPolicy, requireSigner: 'yes' }],
      ['extra-key', { ...validPolicy, extra: 1 }],
      ['dup-signer-id', { ...validPolicy, trustedSigners: [validPolicy.trustedSigners[0], validPolicy.trustedSigners[0]] }],
      ['rsa-not-ed25519', { ...validPolicy, trustedSigners: [{ id: 'rsa-1', publicKeyPem: rsaPem }] }],
    ]) {
      assert.throws(() => admitReceipt(canonicalize(signedPass), { root: repo, repository, commit: commitSha, policy: badPol }), /^Error: EVIDENCE_POLICY$/, `${tag} policyBad=${label}: throws EVIDENCE_POLICY`);
    }

    const untrustedRcpt = signReceiptObj(makeBaseReceipt(), 'unknown-signer', otherKey.privateKey);
    assert.throws(() => admitReceipt(canonicalize(untrustedRcpt), { root: repo, repository, commit: commitSha, policy: validPolicy }), /^Error: EVIDENCE_UNTRUSTED_SIGNER$/, `${tag}: unknown signer throws EVIDENCE_UNTRUSTED_SIGNER`);

    const badSigRcpt = { ...signedPass, attestation: { ...signedPass.attestation, signature: 'a'.repeat(128) } };
    assert.throws(() => admitReceipt(canonicalize(badSigRcpt), { root: repo, repository, commit: commitSha, policy: validPolicy }), /^Error: EVIDENCE_BAD_SIGNATURE$/, `${tag}: bad signature throws EVIDENCE_BAD_SIGNATURE`);

    // 4. scripts/research/receipts/cli.mjs (`main` + spawned CLI)!
    const rcptFile = join(base, 'receipt.json');
    const polFile = join(base, 'policy.json');
    await writeFile(rcptFile, canonicalize(signedPass));
    await writeFile(polFile, canonicalize(validPolicy));

    const prevSecretEnv = process.env.PBT_RECEIPT_SECRET;
    process.env.PBT_RECEIPT_SECRET = 'unusedSecretToken99';
    try {
      const cliOk = captureProcessStreams(() => receiptCliMain([
        'verify', '--receipt', rcptFile, '--root', repo, '--repository', repository, '--commit', commitSha, '--policy', polFile, '--secret-env', 'PBT_RECEIPT_SECRET',
      ]));
      assert.equal(cliOk.ret, 0, `${tag}: receipt CLI main returns 0 on valid signed receipt`);
      assert.equal(JSON.parse(cliOk.stdout).admission, 'TRUSTED_ATTESTATION', `${tag}: receipt CLI prints TRUSTED_ATTESTATION`);

      // Secret present in receipt detected via --secret-env!
      process.env.PBT_RECEIPT_SECRET = 'Synthetic fixture only.';
      const cliLeak = captureProcessStreams(() => receiptCliMain([
        'verify', '--receipt', rcptFile, '--root', repo, '--repository', repository, '--commit', commitSha, '--policy', polFile, '--secret-env', 'PBT_RECEIPT_SECRET',
      ]));
      assert.equal(cliLeak.ret, 1, `${tag}: receipt CLI refuses secret loaded via --secret-env`);
      assert.equal(cliLeak.stderr.trim(), 'EVIDENCE_SECRET', `${tag}: receipt CLI prints fixed EVIDENCE_SECRET without leaking value`);
    } finally {
      if (prevSecretEnv === undefined) delete process.env.PBT_RECEIPT_SECRET;
      else process.env.PBT_RECEIPT_SECRET = prevSecretEnv;
    }

    for (const [label, argv, expectedErr] of [
      ['bad-subcommand', ['check', '--receipt', rcptFile], 'EVIDENCE_ARGUMENTS'],
      ['unknown-flag', ['verify', '--bogus', '1'], 'EVIDENCE_ARGUMENTS'],
      ['repeated-flag', ['verify', '--receipt', rcptFile, '--receipt', rcptFile], 'EVIDENCE_ARGUMENTS'],
      ['flag-as-value', ['verify', '--receipt', '--root', repo], 'EVIDENCE_ARGUMENTS'],
      ['missing-required', ['verify', '--receipt', rcptFile, '--root', repo], 'EVIDENCE_ARGUMENTS'],
      ['bad-secret-env-name', ['verify', '--receipt', rcptFile, '--root', repo, '--repository', repository, '--commit', commitSha, '--secret-env', 'bad-name'], 'EVIDENCE_SECRET_CONFIGURATION'],
      ['unset-secret-env', ['verify', '--receipt', rcptFile, '--root', repo, '--repository', repository, '--commit', commitSha, '--secret-env', 'UNSET_PBT_SECRET_XYZ'], 'EVIDENCE_SECRET_CONFIGURATION'],
      ['dir-as-receipt', ['verify', '--receipt', repo, '--root', repo, '--repository', repository, '--commit', commitSha], 'EVIDENCE_SCHEMA'],
    ]) {
      const r = captureProcessStreams(() => receiptCliMain(argv));
      assert.equal(r.ret, 1, `${tag} cliBad=${label}: returns 1`);
      assert.equal(r.stderr.trim(), expectedErr, `${tag} cliBad=${label}: stderr equals ${expectedErr}`);
    }

    const spawnedCli = spawnSync(process.execPath, [resolve(ROOT, 'scripts/research/receipts/cli.mjs'), 'verify', '--receipt', rcptFile, '--root', repo, '--repository', repository, '--commit', commitSha, '--policy', polFile], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    assert.equal(spawnedCli.status, 0, `${tag}: spawned receipt CLI exits 0: ${spawnedCli.stderr}`);
    assert.equal(JSON.parse(spawnedCli.stdout).result, 'PASS', `${tag}: spawned receipt CLI prints PASS`);
  });
});

// ============================================================================
// TEST 4: scripts/agent/check-output.mjs
// ============================================================================
test('PBT: agent/check-output.mjs checkBytes encodings/credentials, checkIndex protected paths/symlinks/patch-deletions & CLI', async () => {
  const seed = 0x10840001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=agent-check-output`;

  const secretVal = `MySecret/${randHex(rng, 6)}+end`;

  // 1. checkBytes clean & exhaustive refusal matrix!
  assert.doesNotThrow(() => checkBytes(Buffer.from('clean utf8 text\n'), [secretVal]), `${tag}: clean UTF-8 passes checkBytes`);
  assert.throws(() => checkBytes(Buffer.from([0xff, 0xfe]), []), TypeError, `${tag}: invalid UTF-8 fails fatal TextDecoder with TypeError`);
  for (const [label, buf, secrets] of [
    ['not-buffer', 'string-input', []],
    ['over-8MiB', Buffer.alloc(8 * 1024 * 1024 + 1, 0x61), []],
    ['nul-byte', Buffer.from([0x61, 0x00, 0x62]), []],
    ['sk-token', Buffer.from(`key = sk-proj-${'A'.repeat(24)}`), []],
    ['ghp-token', Buffer.from(`tok = ghp_${'B'.repeat(24)}`), []],
    ['github-pat', Buffer.from(`tok = github_pat_${'C'.repeat(24)}`), []],
    ['pem-key', Buffer.from('-----BEGIN EC PRIVATE KEY-----\nabc'), []],
    ['aws-akia', Buffer.from(`AKIA${'1'.repeat(16)}`), []],
    ['short-known-secret', Buffer.from('clean'), ['short77']],
    ['non-string-secret', Buffer.from('clean'), [12345678]],
    ['secret-raw', Buffer.from(`leak ${secretVal} here`), [secretVal]],
    ['secret-base64', Buffer.from(`leak ${Buffer.from(secretVal).toString('base64')} here`), [secretVal]],
    ['secret-hex', Buffer.from(`leak ${Buffer.from(secretVal).toString('hex')} here`), [secretVal]],
    ['secret-url', Buffer.from(`leak ${encodeURIComponent(secretVal)} here`), [secretVal]],
  ]) {
    assert.throws(() => checkBytes(buf, secrets), /^Error: AGENT_OUTPUT_REFUSED$/, `${tag} checkBytesBad=${label}: throws AGENT_OUTPUT_REFUSED`);
  }

  // 2. checkIndex on self-contained temp git repo!
  await withTempDir('pbt-agent-gate-', async base => {
    const repo = join(base, 'repo');
    await mkdir(repo, { recursive: true });
    initGitRepo(repo);
    await writeTree(repo, {
      'src/existing.txt': `line1\n${secretVal}\nline3\n`,
      'src/keep.txt': 'ok\n',
    });
    commitAll(repo, 'base');

    // Clean staged regular + executable + deleted file passes!
    await writeFile(join(repo, 'src/added.sh'), '#!/bin/sh\necho hi\n', { mode: 0o755 });
    await chmod(join(repo, 'src/added.sh'), 0o755);
    await rm(join(repo, 'src/keep.txt'));
    gitRun(repo, ['add', '-A']);
    const okRes = checkIndex(repo, [secretVal]);
    assert.equal(okRes.files, 2, `${tag}: clean staged add + delete counts 2 files`);
    assert.equal(okRes.bytes > 0, true, `${tag}: clean staged bytes counted`);
    gitRun(repo, ['reset', '--hard', 'HEAD']);
    await rm(join(repo, 'src/added.sh'), { force: true });

    // Protected path matrix -> AGENT_OUTPUT_REFUSED!
    for (const protPath of [
      '.github/workflows/x.yml',
      '.husky/pre-commit',
      '.env',
      '.env.local',
      'certs/test.pem',
      'certs/test.key',
      'package.json',
      'package-lock.json',
      'npm-shrinkwrap.json',
      'pnpm-lock.yaml',
      'yarn.lock',
      '.npmrc',
      '.yarnrc.yml',
      '.gitattributes',
      '.gitmodules',
      'Cargo.lock',
      'scripts/agent/evil.mjs',
    ]) {
      await writeTree(repo, { [protPath]: 'harmless\n' });
      gitRun(repo, ['add', '-f', protPath]);
      assert.throws(() => checkIndex(repo), /^Error: AGENT_OUTPUT_REFUSED$/, `${tag} protPath=${protPath}: throws AGENT_OUTPUT_REFUSED`);
      gitRun(repo, ['reset', '--hard', 'HEAD']);
      await rm(join(repo, protPath), { force: true });
    }

    // Staged symlink (mode 120000) -> AGENT_OUTPUT_REFUSED!
    await symlink('keep.txt', join(repo, 'src/sym.txt'));
    gitRun(repo, ['add', 'src/sym.txt']);
    assert.throws(() => checkIndex(repo), /^Error: AGENT_OUTPUT_REFUSED$/, `${tag}: staged symlink refused`);
    gitRun(repo, ['reset', '--hard', 'HEAD']);
    await rm(join(repo, 'src/sym.txt'), { force: true });

    // Secret ONLY in deleted line (new blob is clean!) caught by staged patch scan!
    await writeFile(join(repo, 'src/existing.txt'), 'line1\nline3\n');
    gitRun(repo, ['add', 'src/existing.txt']);
    assert.throws(() => checkIndex(repo, [secretVal]), /^Error: AGENT_OUTPUT_REFUSED$/, `${tag}: secret on deleted diff line caught by patch scan`);
    gitRun(repo, ['reset', '--hard', 'HEAD']);

    // Aggregate staged bytes > 8 MiB across two 5 MiB files -> AGENT_OUTPUT_REFUSED!
    const fiveM = Buffer.alloc(5 * 1024 * 1024, 0x61);
    await writeFile(join(repo, 'src/big1.txt'), fiveM);
    await writeFile(join(repo, 'src/big2.txt'), fiveM);
    gitRun(repo, ['add', 'src/big1.txt', 'src/big2.txt']);
    assert.throws(() => checkIndex(repo), /^Error: AGENT_OUTPUT_REFUSED$/, `${tag}: aggregate >8MiB staged files refused`);
    gitRun(repo, ['reset', '--hard', 'HEAD']);
    await rm(join(repo, 'src/big1.txt'), { force: true });
    await rm(join(repo, 'src/big2.txt'), { force: true });

    // CLI isMain checks!
    const cliAgent = resolve(ROOT, 'scripts/agent/check-output.mjs');
    await writeFile(join(repo, 'src/clean.txt'), 'hello-agent\n');
    gitRun(repo, ['add', 'src/clean.txt']);
    const cPass = spawnSync(process.execPath, [cliAgent, repo], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    assert.equal(cPass.status, 0, `${tag}: agent CLI exits 0 on clean staged index`);
    assert.equal(cPass.stdout, 'Agent output check passed.\n', `${tag}: agent CLI stdout exact`);

    const cSecretFail = spawnSync(process.execPath, [cliAgent, repo], {
      cwd: ROOT,
      env: { ...process.env, AGENT_OUTPUT_SECRET: 'hello-agent' },
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(cSecretFail.status, 1, `${tag}: agent CLI exits 1 when AGENT_OUTPUT_SECRET matches staged file`);
    assert.equal(cSecretFail.stderr, 'AGENT_OUTPUT_REFUSED\n', `${tag}: agent CLI stderr never leaks secret or path`);

    const cBadArgs = spawnSync(process.execPath, [cliAgent], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    assert.equal(cBadArgs.status, 1, `${tag}: agent CLI exits 1 on missing repo arg`);
    assert.equal(cBadArgs.stderr, 'AGENT_OUTPUT_REFUSED\n', `${tag}: agent CLI bad args prints AGENT_OUTPUT_REFUSED`);
  });
});

// ============================================================================
// TEST 5: scripts/check-npm-registry-signatures.mjs
// ============================================================================
test('PBT: check-npm-registry-signatures.mjs real evidence pass and isolated tamper-control refusals', async () => {
  const seed = 0x10850001;
  const tag = `seed=0x${seed.toString(16)} tag=npm-registry-signatures`;
  const scriptPath = resolve(ROOT, 'scripts/check-npm-registry-signatures.mjs');

  // 1. Live retained evidence passes and reports exact digests & verified tamper controls!
  const liveRun = spawnSync(process.execPath, [scriptPath], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
  assert.equal(liveRun.status, 0, `${tag}: live check-npm-registry-signatures exits 0: ${liveRun.stderr}`);
  const liveJson = JSON.parse(liveRun.stdout);
  assert.equal(liveJson.observedDate, '2026-10-26', `${tag}: observedDate exact`);
  assert.equal(liveJson.results.length, 2, `${tag}: verifies both @noble packages`);
  assert.equal(liveJson.results.every(r => r.registrySignatureVerified && r.tamperedMessageRejected && r.tamperedSignatureRejected && r.wrongKeyRejected), true, `${tag}: all signatures and tamper controls verified`);

  // 2. Isolated fixture directory testing every single refusal branch!
  const keysRel = 'docs/evidence/npm-registry-keys-20261026.json';
  const metaRel = 'docs/evidence/npm-signed-package-metadata-20261026.json';
  const origKeys = JSON.parse(await readFile(resolve(ROOT, keysRel), 'utf8'));
  const origMeta = JSON.parse(await readFile(resolve(ROOT, metaRel), 'utf8'));
  const origLock = JSON.parse(await readFile(resolve(ROOT, 'package-lock.json'), 'utf8'));
  const minLock = {
    packages: {
      'node_modules/@noble/hashes': origLock.packages['node_modules/@noble/hashes'],
      'node_modules/@noble/curves': origLock.packages['node_modules/@noble/curves'],
    },
  };

  await withTempDir('pbt-npm-sig-', async base => {
    const writeFixture = async (keysObj, metaObj, lockObj) => {
      await writeTree(base, {
        [keysRel]: JSON.stringify(keysObj, null, 2) + '\n',
        [metaRel]: JSON.stringify(metaObj, null, 2) + '\n',
        'package-lock.json': JSON.stringify(lockObj, null, 2) + '\n',
      });
    };

    await writeFixture(origKeys, origMeta, minLock);
    const okCopy = spawnSync(process.execPath, [scriptPath], { cwd: base, encoding: 'utf8', timeout: 30_000 });
    assert.equal(okCopy.status, 0, `${tag}: isolated copy passes baseline`);

    const activeKeyId = origMeta[0].signatures[0].keyid;
    const activeIdx = origKeys.keys.findIndex(k => k.keyid === activeKeyId);

    for (const [label, mutator, expectedMsg] of [
      ['bad-scheme', (k) => { k.keys[activeIdx].scheme = 'ed25519'; }, 'Unsupported recorded key scheme'],
      ['invalid-expiry', (k) => { k.keys[activeIdx].expires = 'not-a-date'; }, 'Invalid recorded key expiry'],
      ['expired-key', (k) => { k.keys[activeIdx].expires = '2026-10-25T00:00:00Z'; }, 'Recorded key expired at observation date'],
      ['keyid-mismatch', (k) => { k.keys[activeIdx].keyid = 'SHA256:wrong'; }, 'No authoritative recorded key'],
      ['keyid-mismatch-bound', (k, m) => { k.keys[activeIdx].keyid = 'SHA256:wrong'; m[0].signatures[0].keyid = 'SHA256:wrong'; }, 'Registry key ID mismatch'],
      ['missing-provider', (_k, m) => { m.pop(); }, 'Missing provider evidence'],
      ['wrong-version', (_k, m) => { m[0].version = '2.4.1'; }, 'Unexpected evidence package'],
      ['dup-package', (_k, m) => { m[1] = structuredClone(m[0]); }, 'Duplicate evidence package'],
      ['lock-integrity-drift', (_k, _m, l) => { l.packages['node_modules/@noble/hashes'].integrity = 'sha512-tampered'; }, 'Lock differs from signed package'],
      ['empty-signatures', (_k, m) => { m[0].signatures = []; }, 'Unexpected signature set'],
      ['bad-signature-bytes', (_k, m) => {
        const b = Buffer.from(m[0].signatures[0].sig, 'base64');
        b[b.length - 1] ^= 0xff;
        m[0].signatures[0].sig = b.toString('base64');
      }, 'Registry signature failed'],
    ]) {
      const k = structuredClone(origKeys);
      const m = structuredClone(origMeta);
      const l = structuredClone(minLock);
      mutator(k, m, l);
      await writeFixture(k, m, l);
      const res = spawnSync(process.execPath, [scriptPath], { cwd: base, encoding: 'utf8', timeout: 30_000 });
      assert.notEqual(res.status, 0, `${tag} tamper=${label}: exits non-zero`);
      assert.equal(res.stderr.includes(expectedMsg), true, `${tag} tamper=${label}: stderr includes "${expectedMsg}" (got: ${res.stderr.slice(0, 160)})`);
    }
  });
});

// ============================================================================
// TEST 6: scripts/acceptance-report.mjs
// ============================================================================
test('PBT: acceptance-report.mjs scope-only pending/failed decisions, strict JSON/depth/size/symlink guards & CLI', async () => {
  const seed = 0x10860001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=acceptance-report`;

  const commitSha = randHex(rng, 20);
  const specHash = randHex(rng, 32);
  const reportHash = randHex(rng, 32);
  const artifactDigests = [
    { id: 'comp-1', kind: 'compiler', sha256: randHex(rng, 32) },
    { id: 'deps-1', kind: 'dependencies', sha256: randHex(rng, 32) },
    { id: 'recipe-1', kind: 'build-recipe', sha256: randHex(rng, 32) },
    { id: 'asset-1', kind: 'asset', sha256: randHex(rng, 32) },
  ];
  const specDigests = [{ id: 'spec-1', sha256: specHash }];
  const validCandidate = {
    format: 'p2p-offramp/acceptance-candidate/v1',
    sourceCommit: commitSha,
    specDigests,
    artifactDigests,
    contributors: { designers: ['alice'], implementers: ['bob'] },
    requirements: [{
      id: 'REQ-1',
      milestone: 'M1',
      mandatory: true,
      advertised: true,
      targets: [{ id: 'ci-linux', kind: 'automated' }],
      reviewRole: 'independent-reviewer',
    }],
  };
  const makeRecord = (decision = 'passed', result = 'pass') => ({
    id: 'REC-1',
    milestone: 'M1',
    requirementIds: ['REQ-1'],
    specDigests,
    sourceCommit: commitSha,
    artifactDigests,
    testCases: [{ id: 'TC-1', requirementId: 'REQ-1', targetId: 'ci-linux', result, reportDigest: reportHash }],
    targetMatrix: [{ id: 'ci-linux', kind: 'automated', environment: 'ubuntu-24.04' }],
    reportDigests: [reportHash],
    reviewer: { id: 'carol', role: 'independent-reviewer', scope: ['REQ-1'] },
    decision,
    decidedAt: 1_700_000_000,
    expiresOnChange: true,
    supersedes: [],
  });

  await withTempDir('pbt-acc-rep-', async base => {
    const candPath = join(base, 'candidate.json');
    const recPath = join(base, 'records.json');
    await writeFile(candPath, JSON.stringify(validCandidate));
    await writeFile(recPath, JSON.stringify([makeRecord('passed', 'pass')]));

    // 1. Valid candidate + passing record MUST stay pending (exitCode 1, never passed/promoted without trusted library verifyReview)!
    const pendingRes = await acceptanceReport(candPath, recPath);
    assert.equal(pendingRes.exitCode, 1, `${tag}: scope-only report returns exitCode 1 (pending)`);
    assert.equal(pendingRes.report.ok, true, `${tag}: scope-only report ok=true`);
    assert.equal(pendingRes.report.value.decision, 'pending', `${tag}: decision remains pending without verifyReview`);
    assert.equal(pendingRes.report.value.scopeOnly, true, `${tag}: scopeOnly=true`);
    assert.equal(pendingRes.report.value.releaseEnabled, false, `${tag}: releaseEnabled=false`);
    assert.equal(pendingRes.report.value.promotionAllowed, false, `${tag}: promotionAllowed=false`);

    // Failing record -> decision='failed', exitCode 1!
    const failRecPath = join(base, 'records-fail.json');
    await writeFile(failRecPath, JSON.stringify([makeRecord('failed', 'fail')]));
    const failedRes = await acceptanceReport(candPath, failRecPath);
    assert.equal(failedRes.exitCode, 1, `${tag}: failed record returns exitCode 1`);
    assert.equal(failedRes.report.value.decision, 'failed', `${tag}: failed record produces decision=failed`);

    // 2. JSON structure, duplicate keys, nesting depth > 16, >4 MiB limit, symlink, dir, invalid UTF-8!
    const dupKeyPath = join(base, 'dup.json');
    await writeFile(dupKeyPath, '{"a":1,"a":2}');
    assert.deepEqual(await acceptanceReport(dupKeyPath, recPath), { report: { ok: false, error: { code: 'INVALID_INPUT' } }, exitCode: 2 }, `${tag}: duplicate JSON key refused with INVALID_INPUT`);

    const escDupPath = join(base, 'esc-dup.json');
    await writeFile(escDupPath, '{"\\u0061":1,"a":2}');
    assert.deepEqual(await acceptanceReport(escDupPath, recPath), { report: { ok: false, error: { code: 'INVALID_INPUT' } }, exitCode: 2 }, `${tag}: unicode-escaped duplicate key refused with INVALID_INPUT`);

    const deep17Path = join(base, 'deep17.json');
    await writeFile(deep17Path, '['.repeat(17) + ']'.repeat(17));
    assert.deepEqual(await acceptanceReport(deep17Path, recPath), { report: { ok: false, error: { code: 'LIMIT_EXCEEDED' } }, exitCode: 2 }, `${tag}: depth 17 JSON refused with LIMIT_EXCEEDED`);

    const deep16Path = join(base, 'deep16.json');
    await writeFile(deep16Path, '['.repeat(16) + ']'.repeat(16));
    assert.deepEqual(await acceptanceReport(deep16Path, recPath), { report: { ok: false, error: { code: 'INVALID_INPUT' } }, exitCode: 2 }, `${tag}: depth 16 passes depth guard and fails schema as INVALID_INPUT`);

    const over4mPath = join(base, 'over4m.json');
    await writeFile(over4mPath, '');
    await truncate(over4mPath, 4 * 1024 * 1024 + 1);
    assert.deepEqual(await acceptanceReport(over4mPath, recPath), { report: { ok: false, error: { code: 'LIMIT_EXCEEDED' } }, exitCode: 2 }, `${tag}: >4MiB input refused with LIMIT_EXCEEDED`);

    const symPath = join(base, 'sym.json');
    await symlink(candPath, symPath);
    assert.deepEqual(await acceptanceReport(symPath, recPath), { report: { ok: false, error: { code: 'INVALID_INPUT' } }, exitCode: 2 }, `${tag}: symlinked input refused with INVALID_INPUT`);
    assert.deepEqual(await acceptanceReport(base, recPath), { report: { ok: false, error: { code: 'INVALID_INPUT' } }, exitCode: 2 }, `${tag}: directory input refused with INVALID_INPUT`);

    const badUtf8Path = join(base, 'bad-utf8.json');
    await writeFile(badUtf8Path, Buffer.from([0x7b, 0xff, 0x7d]));
    assert.deepEqual(await acceptanceReport(badUtf8Path, recPath), { report: { ok: false, error: { code: 'INVALID_INPUT' } }, exitCode: 2 }, `${tag}: invalid UTF-8 refused with INVALID_INPUT`);

    // 3. CLI isMain checks!
    const cliAcc = resolve(ROOT, 'scripts/acceptance-report.mjs');
    const cBadArgs = spawnSync(process.execPath, ['--import', TSX_IMPORT, cliAcc, candPath], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    assert.equal(cBadArgs.status, 2, `${tag}: CLI wrong arg count exits 2`);
    assert.deepEqual(JSON.parse(cBadArgs.stdout), { ok: false, error: { code: 'INVALID_INPUT' } }, `${tag}: CLI wrong arg count prints INVALID_INPUT`);

    const cValid = spawnSync(process.execPath, ['--import', TSX_IMPORT, cliAcc, candPath, recPath], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    assert.equal(cValid.status, 1, `${tag}: CLI valid scope-only report exits 1 (pending)`);
    assert.equal(JSON.parse(cValid.stdout).value.decision, 'pending', `${tag}: CLI valid report outputs pending decision`);
  });
});

// ============================================================================
// TEST 7: scripts/dev/repo-nav.mjs
// ============================================================================
test('PBT: dev/repo-nav.mjs import extraction, workspace graph, feature/test lookup, D8 tiers, git diff & CLI', async () => {
  const seed = 0x10870001;
  const tag = `seed=0x${seed.toString(16)} tag=dev-repo-nav`;

  assert.equal(DEFAULT_ROOT, ROOT, `${tag}: DEFAULT_ROOT points to repo root`);

  // 1. extractRelativeSpecifiers strips comments without mangling string literals and skips bare imports!
  const sampleSrc = [
    '// import "./commented-line.ts";',
    '/* import "./commented-block.ts"; */',
    'import { a } from "./real-a.ts";',
    'import "node:crypto";',
    'import "./side-effect.mjs";',
    'export * from "../shared/mod.ts";',
    'const x = "https://example.invalid/*not-a-comment*/";',
    'const lazy = () => import("./dynamic-chunk.ts");',
  ].join('\n');
  assert.deepEqual(
    extractRelativeSpecifiers(sampleSrc),
    ['./real-a.ts', '../shared/mod.ts', './side-effect.mjs', './dynamic-chunk.ts'],
    `${tag}: extractRelativeSpecifiers extracts static, re-export, side-effect, and dynamic relative specifiers only`,
  );

  // 2. D8 classifyPathTier & classifyChangesTier exhaustive security-tier matrix!
  for (const [path, expectedTier] of [
    ['contracts/evm/src/BasicEscrow.sol', 'Tier C'],
    ['packages/schemas/src/registry.ts', 'Tier C'],
    ['packages/wallet/src/evm-terms.ts', 'Tier C'],
    ['packages/chain-evm/localnet.ts', 'Tier C'],
    ['packages/chain-solana/src/wallet.ts', 'Tier C'],
    ['packages/nostr-crypto/index.ts', 'Tier C'],
    ['packages/identity/src/service.ts', 'Tier C'],
    ['packages/security/src/release-manifest.ts', 'Tier C'],
    ['packages/storage/src/vault-crypto.ts', 'Tier C'],
    ['packages/domain/src/tx-lifecycle.ts', 'Tier C'],
    ['packages/exchange/src/peer-acceptance.ts', 'Tier C'],
    ['docs/governance/d1.decision.json', 'Tier C'],
    ['scripts/sepolia/lib.mjs', 'Tier C'],
    ['scripts/recovery/evm-cli.mjs', 'Tier C'],
    ['security/sepolia-release-key.public.json', 'Tier C'],
    ['registry/testnet/sepolia.registry.json', 'Tier C'],
    ['apps/web/src/workers/vault.worker.ts', 'Tier C'],
    ['apps/web/scripts/testnet-trust.mjs', 'Tier C'],
    ['docs/wiki-source/claims-register.json', 'Tier C'],
    ['docs/wiki-source/docs-manifest.json', 'Tier C'],
    ['docs/OPERATOR.md', 'Tier A'],
    ['01_protocol/spec-x.md', 'Tier A'],
    ['.github/workflows/ci.yml', 'Tier A'],
    ['agents.md', 'Tier A'],
    ['scripts/dev/repo-nav.mjs', 'Tier A'],
    ['apps/web/test/foo.test.mjs', 'Tier A'],
    ['packages/domain/test/foo.test.mjs', 'Tier A'],
    ['apps/web/src/ui/App.tsx', 'Tier B'],
    ['scripts/governance/check.mjs', 'Tier B'],
    ['package.json', 'Tier B'],
    ['unlisted-top-level.txt', 'Tier B'],
  ]) {
    assert.equal(classifyPathTier(path).tier, expectedTier, `${tag} tierPath=${path}: classified as ${expectedTier}`);
  }

  const mixedTier = classifyChangesTier([
    'docs/OPERATOR.md',
    'apps/web/src/ui/locale/en.ts',
    'docs/wiki-source/claims-register.json',
    'docs/execution/assurance/evidence-manifest.json',
    'packages/stealth/src/index.ts',
  ]);
  assert.equal(mixedTier.tier, 'Tier C', `${tag}: highest tier wins (Tier C)`);
  assert.equal(mixedTier.warnings.length, 4, `${tag}: emits all 4 boundary/binding warnings (en.ts, wiki-source, assurance, D7 optional)`);

  // 3. Synthetic self-contained workspace fixture for scanWorkspaceDeps, getDeps, getSummary, findFeature, findTests, analyzeChanged, formatters & runCli!
  await withTempDir('pbt-repo-nav-', async base => {
    const ws = join(base, 'ws');
    const outsideFile = join(base, 'outside.ts');
    await writeFile(outsideFile, 'export const outside = 1;\n');
    await writeTree(ws, {
      'package.json': JSON.stringify({
        name: 'pbt-fixture-repo',
        engines: { node: '>=24' },
        scripts: {
          test: 'node --test',
          typecheck: 'tsc --noEmit',
          'test:build-policy': 'node policy.mjs',
          'test:evm': 'forge test',
          'test:web:browser': 'node web-browser.mjs',
          'test:localnet:browser': 'node localnet-browser.mjs',
          'check:boundaries': 'node boundaries.mjs',
        },
      }, null, 2) + '\n',
      'packages/schemas/index.ts': 'export const S = 1;\n',
      'packages/schemas/test/schemas.test.mjs': 'import "../index.ts";\n',
      'packages/domain/index.ts': 'import { S } from "../schemas/index.ts";\nexport const D = S;\n',
      'packages/domain/src/tx-lifecycle.ts': 'export const TX = 1;\n',
      'packages/domain/test/tx-lifecycle.test.mjs': 'import "../src/tx-lifecycle.ts";\n',
      'packages/wallet/index.ts': 'import { D } from "../domain/index.ts";\nexport const W = D;\n',
      'packages/wallet/src/escrow.ts': 'export const E = 1;\n',
      'packages/wallet/test/escrow.test.mjs': 'import "../src/escrow.ts";\n',
      'packages/stealth/index.ts': 'export const ST = 1;\n',
      'packages/stealth/README.md': '# Stealth privacy\n',
      'apps/web/src/ui/TradePanel.tsx': 'import { W } from "../../../../packages/wallet/index.ts";\nexport const UI = W;\n',
      'apps/web/src/localnet/controller.ts': 'export const LC = 1;\n',
      'apps/web/test/trade-panel.test.mjs': 'import "../src/ui/TradePanel.tsx";\n',
      'contracts/evm/src/BasicEscrow.sol': '// escrow\n',
      'contracts/evm/test/BasicEscrow.t.sol': '// test\n',
      '01_protocol/spec-escrow.md': '# Escrow Protocol Spec\n',
      'docs/escrow-guide.md': '# Guide\n',
      'docs/archive/old-escrow.md': '# Archived\n',
      'scripts/dev/helper.mjs': 'export const H = 1;\n',
      'scripts/dev/helper.test.mjs': 'import "./helper.mjs";\n',
    });
    await symlink(outsideFile, join(ws, 'packages/domain/src/escape.ts'));
    initGitRepo(ws);
    const c1 = commitAll(ws, 'initial workspace');
    await writeFile(join(ws, 'packages/domain/src/tx-lifecycle.ts'), 'export const TX = 2;\n');
    const c2 = commitAll(ws, 'touch tx-lifecycle', '2027-01-01T00:01:00Z');
    await writeFile(join(ws, 'docs/untracked.md'), '# untracked\n');

    // scanWorkspaceDeps & getDeps!
    const graph = scanWorkspaceDeps(ws);
    assert.deepEqual(graph.packages.get('wallet').directDeps, ['domain'], `${tag}: wallet depends on domain`);
    assert.deepEqual(graph.packages.get('domain').reverseDeps, ['wallet'], `${tag}: domain reverse-dep includes wallet`);
    assert.deepEqual(graph.appDeps, ['wallet'], `${tag}: apps/web depends on wallet`);

    const walletDeps = getDeps(ws, 'packages/wallet/');
    assert.deepEqual(walletDeps.transitiveDeps, ['domain', 'schemas'], `${tag}: wallet transitiveDeps resolves domain + schemas`);
    assert.deepEqual(walletDeps.appConsumers, ['apps/web/src/ui'], `${tag}: wallet appConsumers includes apps/web/src/ui`);
    const webDeps = getDeps(ws, 'web');
    assert.deepEqual(webDeps.transitiveDeps, ['domain', 'schemas', 'wallet'], `${tag}: web alias transitiveDeps resolves full chain`);
    assert.throws(() => getDeps(ws, ''), err => err.exitCode === 2, `${tag}: empty deps target exits 2`);
    assert.throws(() => getDeps(ws, 'nonexistent'), err => err.exitCode === 1, `${tag}: unknown deps package exits 1`);

    // getSummary & formatSummary!
    const sum = getSummary(ws);
    assert.equal(sum.counts.packagesTotal, 4, `${tag}: summary counts 4 packages`);
    assert.equal(sum.counts.packagesCore, 3, `${tag}: summary counts 3 core packages`);
    assert.equal(sum.counts.packagesOptionalD7, 1, `${tag}: summary counts 1 D7 optional package`);
    assert.equal(sum.counts.specs, 1, `${tag}: summary counts 1 spec`);
    assert.equal(formatSummary(sum).includes('pbt-fixture-repo'), true, `${tag}: formatSummary includes repo name`);

    // findFeature & formatFeature (archive excluded!)!
    const feat = findFeature(ws, 'escrow', { limit: 10 });
    assert.equal(feat.specs.some(s => s.path === '01_protocol/spec-escrow.md' && s.title === 'Escrow Protocol Spec'), true, `${tag}: findFeature finds spec and heading`);
    assert.equal(feat.docs.some(d => d.path === 'docs/escrow-guide.md'), true, `${tag}: findFeature finds active doc`);
    assert.equal(feat.docs.some(d => d.path.includes('archive/')), false, `${tag}: findFeature excludes docs/archive/`);
    assert.equal(formatFeature(feat).includes('# Feature lookup: "escrow"'), true, `${tag}: formatFeature renders header`);
    assert.throws(() => findFeature(ws, '   '), err => err.exitCode === 2, `${tag}: blank feature query exits 2`);

    // findTests & formatTests + path containment / symlink escape refusals!
    const domTests = findTests(ws, 'packages/domain/src/tx-lifecycle.ts');
    assert.deepEqual(domTests.directTests, ['packages/domain/test/tx-lifecycle.test.mjs'], `${tag}: findTests maps source file to direct test`);
    const uiTests = findTests(ws, 'apps/web/src/ui/TradePanel.tsx');
    assert.deepEqual(uiTests.directTests, ['apps/web/test/trade-panel.test.mjs'], `${tag}: findTests matches kebab-case React component test`);
    const locTests = findTests(ws, 'apps/web/src/localnet/controller.ts');
    assert.equal(locTests.recommendedCommands.includes('npm run test:localnet:browser'), true, `${tag}: localnet path recommends test:localnet:browser`);
    const devTests = findTests(ws, 'scripts/dev/helper.mjs');
    assert.deepEqual(devTests.directTests, ['scripts/dev/helper.test.mjs'], `${tag}: findTests maps script sibling test`);
    assert.equal(formatTests(domTests).includes('# Test map:'), true, `${tag}: formatTests renders header`);
    assert.equal(formatDeps(walletDeps).includes('# Workspace dependencies: wallet'), true, `${tag}: formatDeps renders header`);

    for (const [label, badTarget, expectedExit] of [
      ['empty', '', 2],
      ['absolute-posix', '/etc/passwd', 2],
      ['absolute-win', 'C:\\Windows\\win.ini', 2],
      ['parent-escape', '../outside.ts', 2],
      ['symlink-escape', 'packages/domain/src/escape.ts', 2],
      ['missing-path', 'packages/domain/src/missing.ts', 1],
      ['unknown-pkg-prefix', 'packages/nope', 1],
    ]) {
      assert.throws(() => findTests(ws, badTarget), err => err.exitCode === expectedExit, `${tag} findTestsBad=${label}: exits ${expectedExit}`);
    }

    // analyzeChanged (single-ref includes untracked; A..B range excludes untracked; invalid refs refused)!
    const headDiff = analyzeChanged(ws, 'HEAD');
    assert.deepEqual(headDiff.changedFiles, ['docs/untracked.md'], `${tag}: single-ref diff includes untracked file`);
    assert.equal(headDiff.d8Tier, 'Tier A', `${tag}: untracked doc classifies Tier A`);

    const rangeDiff = analyzeChanged(ws, `${c1}..${c2}`);
    assert.deepEqual(rangeDiff.changedFiles, ['packages/domain/src/tx-lifecycle.ts'], `${tag}: A..B range excludes untracked files`);
    assert.equal(rangeDiff.d8Tier, 'Tier C', `${tag}: tx-lifecycle range classifies Tier C`);
    assert.deepEqual(rangeDiff.reverseDependentPackages, ['wallet'], `${tag}: range diff reports reverseDependentPackages`);
    assert.equal(formatChanged(rangeDiff).includes('D8 Tier hint: Tier C'), true, `${tag}: formatChanged renders Tier C hint`);

    for (const badRef of ['', '-exec', 'a..b..c', 'a'.repeat(129), 'nonexistent-ref-xyz']) {
      assert.throws(() => analyzeChanged(ws, badRef), err => err.exitCode === 2, `${tag} badRef=${badRef.slice(0, 16)}: exits 2`);
    }

    // parseCliArgs, runCli (text & --json) & CLI isMain!
    assert.equal(usageText().includes('repo-nav.mjs'), true, `${tag}: usageText includes script name`);
    assert.equal(parseCliArgs(['summary', '--json', '--root', ws]).json, true, `${tag}: parseCliArgs parses --json & --root`);
    assert.equal(parseCliArgs(['--root=' + ws, 'summary']).root, ws, `${tag}: parseCliArgs parses --root=`);
    for (const badArgv of [['--root'], ['--root='], ['--unknown-opt']]) {
      assert.throws(() => parseCliArgs(badArgv), err => err.exitCode === 2, `${tag} parseCliBad=${badArgv.join(' ')}: exits 2`);
    }

    const collectIo = () => {
      const out = [];
      const err = [];
      return { out, err, io: { stdout: s => out.push(s), stderr: s => err.push(s) } };
    };
    const rHelp = collectIo();
    assert.equal(runCli(['--help'], rHelp.io), 0, `${tag}: runCli --help exits 0`);
    const rNoCmd = collectIo();
    assert.equal(runCli([], rNoCmd.io), 2, `${tag}: runCli empty argv exits 2`);
    const rUnknownCmd = collectIo();
    assert.equal(runCli(['bogus', '--json', '--root', ws], rUnknownCmd.io), 2, `${tag}: runCli unknown command exits 2`);
    assert.equal(JSON.parse(rUnknownCmd.out.join('')).ok, false, `${tag}: runCli --json error emits JSON ok:false`);

    for (const argv of [
      ['summary', '--json', '--root', ws],
      ['feature', 'escrow', '--json', '--root', ws],
      ['tests', 'domain', '--json', '--root', ws],
      ['deps', 'wallet', '--json', '--root', ws],
      ['changed', `${c1}..${c2}`, '--json', '--root', ws],
    ]) {
      const cap = collectIo();
      assert.equal(runCli(argv, cap.io), 0, `${tag} cli=${argv[0]}: exits 0`);
      assert.equal(typeof JSON.parse(cap.out.join('')), 'object', `${tag} cli=${argv[0]}: emits valid JSON`);
    }

    const spawnedNav = spawnSync(process.execPath, [resolve(ROOT, 'scripts/dev/repo-nav.mjs'), 'summary', '--json', '--root', ws], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    assert.equal(spawnedNav.status, 0, `${tag}: spawned repo-nav.mjs exits 0: ${spawnedNav.stderr}`);
    assert.equal(JSON.parse(spawnedNav.stdout).repo, 'pbt-fixture-repo', `${tag}: spawned repo-nav.mjs inspects fixture --root`);
  });
});

// ============================================================================
// TEST 8: scripts/vectors/g16_evm_independent.mjs
// ============================================================================
test('PBT: vectors/g16_evm_independent.mjs bit-exact G16 vectors and package/self-check refusals', async () => {
  const seed = 0x10880001;
  const tag = `seed=0x${seed.toString(16)} tag=g16-evm-independent`;
  const scriptPath = resolve(ROOT, 'scripts/vectors/g16_evm_independent.mjs');
  const committedVectors = JSON.parse(await readFile(resolve(ROOT, 'packages/wallet/test/fixtures/g16-evm-independent.json'), 'utf8'));

  // 1. Wrong argv count exits non-zero with exact message!
  for (const args of [[], ['a', 'b']]) {
    const r = spawnSync(process.execPath, [scriptPath, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    assert.notEqual(r.status, 0, `${tag} argc=${args.length}: exits non-zero`);
    assert.equal(r.stderr.includes('Pass the absolute existing node_modules directory.'), true, `${tag} argc=${args.length}: prints argv error`);
  }

  // 2. Self-contained offline node_modules fixture wrapping pinned @noble/hashes + @noble/curves!
  await withTempDir('pbt-g16-vec-', async base => {
    const nm = join(base, 'node_modules');
    const nobleHashes = resolve(ROOT, 'node_modules/@noble/hashes/sha3.js');
    const nobleSecp = resolve(ROOT, 'node_modules/@noble/curves/secp256k1.js');

    const jsSha3Source = [
      `const { keccak_256 } = require(${JSON.stringify(nobleHashes)});`,
      'module.exports = { keccak_256: input => Buffer.from(keccak_256(Buffer.isBuffer(input) ? input : Buffer.from(input))).toString("hex") };',
      '',
    ].join('\n');

    const makeEllipticSource = ({ badRecParam = false, badVerify = false } = {}) => [
      `const { secp256k1 } = require(${JSON.stringify(nobleSecp)});`,
      'const wrapBn = bi => ({ toString: (radix, pad = 0) => bi.toString(radix).padStart(pad, "0") });',
      'class EC {',
      '  keyFromPrivate(hex) {',
      '    const priv = Buffer.from(hex, "hex");',
      '    const pubHex = Buffer.from(secp256k1.getPublicKey(priv, false)).toString("hex");',
      '    return {',
      '      _pubHex: pubHex,',
      '      getPublic: () => pubHex,',
      '      sign: (msgHex) => {',
      '        const msg = Buffer.from(msgHex, "hex");',
      '        const recSig = secp256k1.sign(msg, priv, { prehash: false, lowS: true, format: "recovered" });',
      '        const r = BigInt("0x" + Buffer.from(recSig.subarray(1, 33)).toString("hex"));',
      '        const s = BigInt("0x" + Buffer.from(recSig.subarray(33, 65)).toString("hex"));',
      `        return { r: wrapBn(r), s: wrapBn(s), recoveryParam: ${badRecParam ? '2' : 'recSig[0]'}, _raw: recSig };`,
      '      },',
      '    };',
      '  }',
      '  verify(msgHex, sig, key) {',
      `    if (${badVerify ? 'true' : 'false'}) return false;`,
      '    return secp256k1.verify(sig._raw.subarray(1), Buffer.from(msgHex, "hex"), Buffer.from(key._pubHex, "hex"), { prehash: false });',
      '  }',
      '  recoverPubKey(msgBuf, sig) {',
      '    const comp = secp256k1.recoverPublicKey(sig._raw, msgBuf, { prehash: false });',
      '    const uncompHex = Buffer.from(secp256k1.Point.fromBytes(comp).toBytes(false)).toString("hex");',
      '    return { encode: () => uncompHex };',
      '  }',
      '}',
      'module.exports = { ec: EC };',
      '',
    ].join('\n');

    const writeOracleFixture = async ({
      sha3Version = '0.8.0',
      sha3License = 'MIT',
      ellipticVersion = '6.6.1',
      ellipticLicense = 'MIT',
      badRecParam = false,
      badVerify = false,
    } = {}) => {
      const ellipticSrc = makeEllipticSource({ badRecParam, badVerify });
      await writeTree(base, {
        'package-lock.json': JSON.stringify({
          packages: {
            'node_modules/js-sha3': { integrity: 'sha512-pbt-js-sha3' },
            'node_modules/elliptic': { integrity: 'sha512-pbt-elliptic' },
          },
        }, null, 2) + '\n',
        'node_modules/js-sha3/package.json': JSON.stringify({ name: 'js-sha3', version: sha3Version, license: sha3License, main: 'src/sha3.js' }),
        'node_modules/js-sha3/src/sha3.js': jsSha3Source,
        'node_modules/elliptic/package.json': JSON.stringify({ name: 'elliptic', version: ellipticVersion, license: ellipticLicense, main: 'lib/elliptic/ec/index.js' }),
        'node_modules/elliptic/lib/elliptic/ec/index.js': ellipticSrc,
      });
    };

    await writeOracleFixture();
    const okRun = spawnSync(process.execPath, [scriptPath, nm], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    assert.equal(okRun.status, 0, `${tag}: g16_evm_independent exits 0 on valid oracle node_modules: ${okRun.stderr}`);
    const out = JSON.parse(okRun.stdout);
    assert.equal(out.version, 1, `${tag}: emitted version is 1`);
    assert.equal(out.provenance.providers.length, 2, `${tag}: emitted provenance pins 2 providers`);
    assert.equal(out.provenance.sourcePackageLockSha256, sha256Hex(await readFile(join(base, 'package-lock.json'))), `${tag}: provenance binds package-lock.json sha256`);
    assert.deepEqual(out.vectors, committedVectors.vectors, `${tag}: all 6 generated EIP-712 + ECDSA vectors match committed g16-evm-independent.json bit-for-bit`);

    // Refusal matrix: wrong version, wrong license, invalid recoveryParam, failed signature self-check!
    for (const [label, opts, expectedMsg] of [
      ['bad-sha3-version', { sha3Version: '0.8.1' }, 'Unexpected offline oracle package.'],
      ['bad-elliptic-license', { ellipticLicense: 'Apache-2.0' }, 'Unexpected offline oracle package.'],
      ['bad-recovery-param', { badRecParam: true }, 'Unexpected recovery identifier.'],
      ['self-check-verify-false', { badVerify: true }, 'Oracle signature self-check failed.'],
    ]) {
      await writeOracleFixture(opts);
      const badRun = spawnSync(process.execPath, [scriptPath, nm], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
      assert.notEqual(badRun.status, 0, `${tag} oracleBad=${label}: exits non-zero`);
      assert.equal(badRun.stderr.includes(expectedMsg), true, `${tag} oracleBad=${label}: stderr includes "${expectedMsg}"`);
    }
  });
});
