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
import { createECDH, createHash, createPrivateKey, createPublicKey, sign as cryptoSign } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { accessSync, constants as fsConstants } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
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
const P384_SPKI_PREFIX = Buffer.from('3076301006072a8648ce3d020106052b81040022036200', 'hex');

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

function makeDeterministicP384SpkiBase64(seedHex48) {
  const ecdh = createECDH('secp384r1');
  ecdh.setPrivateKey(Buffer.from(seedHex48, 'hex'));
  return Buffer.concat([P384_SPKI_PREFIX, ecdh.getPublicKey()]).toString('base64');
}

// Pure deterministic mathematical RSA SPKI (n = 2^1023 + 3, e = 65537) for non-Ed25519 algorithm rejection; no CSPRNG, no private key.
function makeDeterministicRsaSpkiPem() {
  const derLen = n => (n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]));
  const derTlv = (tag, body) => Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
  const rsaMod = Buffer.alloc(129, 0);
  rsaMod[1] = 0x80;
  rsaMod[128] = 0x03;
  const rsaPubSeq = derTlv(0x30, Buffer.concat([derTlv(0x02, rsaMod), derTlv(0x02, Buffer.from([0x01, 0x00, 0x01]))]));
  const rsaAlgId = Buffer.from('300d06092a864886f70d0101010500', 'hex');
  const rsaSpkiDer = derTlv(0x30, Buffer.concat([rsaAlgId, derTlv(0x03, Buffer.concat([Buffer.from([0x00]), rsaPubSeq]))]));
  return createPublicKey({ key: rsaSpkiDer, format: 'der', type: 'spki' }).export({ format: 'pem', type: 'spki' });
}

async function withProcessProps(overrides, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, Object.getOwnPropertyDescriptor(process, key));
    Object.defineProperty(process, key, { value, configurable: true, enumerable: true, writable: false });
  }
  try {
    return await fn();
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc) Object.defineProperty(process, key, desc);
    }
  }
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

  // 2. Filesystem PATH resolution invariants (including unshadowed relative dir & exact 0o002 vs 0o020 bit checks).
  await withTempDir('pbt-tool-path-', async base => {
    const safe1 = join(base, 'safe-1');
    const safe2 = join(base, 'safe-2');
    const groupWritableDir = join(base, 'group-writable-dir');
    const worldOnlyDir = join(base, 'world-only-dir');
    const fileAsDir = join(base, 'file-as-dir');
    await mkdir(safe1, { recursive: true, mode: 0o755 });
    await mkdir(safe2, { recursive: true, mode: 0o755 });
    await mkdir(groupWritableDir, { recursive: true, mode: 0o755 });
    await mkdir(worldOnlyDir, { recursive: true, mode: 0o755 });
    await chmod(safe1, 0o755);
    await chmod(safe2, 0o755);
    await chmod(groupWritableDir, 0o775); // group-writable (0o020), NOT world-writable (0o002) -> MUST be accepted!
    await chmod(worldOnlyDir, 0o757);     // world-writable (0o002), NOT group-writable (0o020) -> MUST be skipped!
    await writeFile(fileAsDir, 'not-a-dir\n', { mode: 0o755 });

    const toolName = `pbt-tool-${randHex(rng, 4)}.v1_0`;
    const groupToolName = `pbt-grp-${randHex(rng, 4)}`;
    const maxName = `t${'a'.repeat(63)}`;
    assert.equal(maxName.length, 64, `${tag}: maxName is exactly 64 chars`);

    // Plant unsafe / non-qualifying candidates before safe2!
    const worldBin = join(worldOnlyDir, toolName);
    await writeFile(worldBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await chmod(worldBin, 0o755);

    const worldOnlyExec = join(safe1, toolName);
    await writeFile(worldOnlyExec, '#!/bin/sh\nexit 0\n', { mode: 0o757 });
    await chmod(worldOnlyExec, 0o757); // world-writable only (0o002 set, 0o020 clear) -> skipped!

    const groupWritableExec = join(groupWritableDir, groupToolName);
    await writeFile(groupWritableExec, '#!/bin/sh\nexit 0\n', { mode: 0o775 });
    await chmod(groupWritableExec, 0o775); // group-writable only (0o020 set, 0o002 clear) -> accepted!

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

    // Existing relative directory pointing to safe2 MUST be skipped by !isAbsolute(directory) (unshadowed)!
    const existingRelativeSafe2 = relative(process.cwd(), safe2);
    assert.equal(existingRelativeSafe2.startsWith('/'), false, `${tag}: existingRelativeSafe2 is genuinely relative`);
    assert.throws(() => resolveTool(toolName, existingRelativeSafe2), /^Error: TOOL_NOT_FOUND$/, `${tag}: existing relative PATH dir containing executable is refused by isAbsolute guard`);

    const compositePath = [existingRelativeSafe2, join(base, 'missing-dir'), fileAsDir, worldOnlyDir, safe1, safe2].join(delimiter);
    assert.equal(resolveTool(toolName, compositePath), validExec, `${tag}: skips existing relative, missing, file-as-dir, world-only-writable dir (0o757), and world-only-writable file (0o757) to pick safe2`);
    assert.equal(resolveTool(groupToolName, groupWritableDir), groupWritableExec, `${tag}: accepts group-writable (0o775) dir and executable (only 0o002 world-writable is excluded)`);
    assert.equal(resolveTool(maxName, compositePath), validMax, `${tag}: accepts boundary 64-char tool name`);
    assert.throws(() => resolveTool('dir-tool', compositePath), /^Error: TOOL_NOT_FOUND$/, `${tag}: directory matching tool name skipped -> TOOL_NOT_FOUND`);
    assert.throws(() => resolveTool('nonexec-tool', compositePath), /^Error: TOOL_NOT_FOUND$/, `${tag}: non-executable regular file skipped -> TOOL_NOT_FOUND`);
    assert.throws(() => resolveTool('missing-tool', ''), /^Error: TOOL_NOT_FOUND$/, `${tag}: empty searchPath throws TOOL_NOT_FOUND`);

    // Ambient default PATH resolves standard 'sh' to an executable regular file ending in '/sh'.
    const shPath = resolveTool('sh');
    assert.equal(shPath.startsWith('/') && shPath.endsWith('/sh'), true, `${tag}: default PATH resolves sh to absolute path ending in /sh`);
    assert.equal((await stat(shPath)).isFile(), true, `${tag}: resolved sh path is a regular file`);
    assert.doesNotThrow(() => accessSync(shPath, fsConstants.X_OK), `${tag}: resolved sh path is executable`);
  });
});

// ============================================================================
// TEST 2: scripts/lab/command.mjs, scripts/lab/recipe.mjs, scripts/lab/run.mjs
// ============================================================================
test('PBT: lab command, recipe & run bounded logs, port/env/digest policies, evidence layout & CLI', async () => {
  const seed = 0x10820001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=lab-command-recipe-run`;

  // 1. Constants, LabError & exact LAB_COMMANDS allowlist (kills M4.1).
  assert.equal(IMAGE_DIGEST.startsWith('sha256:'), true, `${tag}: IMAGE_DIGEST pinned sha256`);
  assert.equal(NODE_VERSION, 'v24.19.0', `${tag}: NODE_VERSION exact pin`);
  assert.equal(NPM_VERSION, '11.17.0', `${tag}: NPM_VERSION exact pin`);
  assert.equal(labSha256('lab-test'), sha256Hex('lab-test'), `${tag}: lab sha256 matches crypto`);
  const le = new LabError('LAB_UNSUPPORTED');
  assert.equal(le instanceof Error && le.code === 'LAB_UNSUPPORTED' && le.message === 'LAB_UNSUPPORTED', true, `${tag}: LabError sets code and message`);
  assert.equal(Object.isFrozen(LAB_COMMANDS), true, `${tag}: LAB_COMMANDS frozen`);
  assert.deepEqual(
    LAB_COMMANDS.foundation,
    [
      ['npm', ['run', 'typecheck']],
      ['npm', ['test']],
      ['npm', ['run', 'check:boundaries']],
      ['npm', ['run', 'test:build-policy']],
      ['npm', ['run', 'build']],
    ],
    `${tag}: LAB_COMMANDS.foundation matches exact allowlisted commands`,
  );
  assert.deepEqual(
    LAB_COMMANDS.journey,
    [
      ['npm', ['run', 'test:evm']],
      ['npm', ['run', 'test:exchange:evm']],
      ['npm', ['run', 'test:payment:preflight']],
      ['npm', ['run', 'test:recovery:evm']],
    ],
    `${tag}: LAB_COMMANDS.journey matches exact allowlisted commands`,
  );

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

  // 3. cleanLabEnvironment full 9-key allowlist, non-string filtering on allowlisted keys & forced FOUNDRY_OFFLINE='true' (kills M3.5, M3.6)!
  const cleanedEnv = cleanLabEnvironment({
    PATH: '/usr/bin',
    HOME: '/tmp/home',
    TMPDIR: '/tmp',
    TMP: '/tmp/t1',
    TEMP: '/tmp/t2',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    FOUNDRY_BIN: '/opt/foundry',
    FOUNDRY_SOLC: '/opt/solc',
    FOUNDRY_OFFLINE: 'false',
    SEPOLIA_SELLER_PRIVATE_KEY: '0xdeadbeef',
    AWS_SECRET_ACCESS_KEY: 'topsecret',
  });
  assert.deepEqual(
    cleanedEnv,
    {
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      TMPDIR: '/tmp',
      TMP: '/tmp/t1',
      TEMP: '/tmp/t2',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      FOUNDRY_BIN: '/opt/foundry',
      FOUNDRY_SOLC: '/opt/solc',
      FOUNDRY_OFFLINE: 'true',
    },
    `${tag}: cleanLabEnvironment preserves all 9 allowlisted keys only and forces FOUNDRY_OFFLINE=true`,
  );
  assert.deepEqual(
    cleanLabEnvironment({ PATH: '/usr/bin', LANG: 42, TMP: null, TEMP: undefined, LC_ALL: true }),
    { PATH: '/usr/bin', FOUNDRY_OFFLINE: 'true' },
    `${tag}: cleanLabEnvironment drops non-string values on allowlisted keys`,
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

    // 4b. createLabRecipe platform/arch/version guards + body & collectFiles security walker (kills M3.12, M3.16, M3.17)!
    await withProcessProps({ platform: 'darwin', arch: 'x64', version: NODE_VERSION }, async () => {
      await assert.rejects(() => createLabRecipe(root), err => err instanceof LabError && err.code === 'LAB_UNSUPPORTED', `${tag}: createLabRecipe refuses non-linux platform`);
    });
    await withProcessProps({ platform: 'linux', arch: 'arm64', version: NODE_VERSION }, async () => {
      await assert.rejects(() => createLabRecipe(root), err => err instanceof LabError && err.code === 'LAB_UNSUPPORTED', `${tag}: createLabRecipe refuses non-x64 arch`);
    });
    await withProcessProps({ platform: 'linux', arch: 'x64', version: 'v24.0.0' }, async () => {
      await assert.rejects(() => createLabRecipe(root), err => err instanceof LabError && err.code === 'LAB_UNSUPPORTED', `${tag}: createLabRecipe refuses non-pinned Node version`);
    });

    const labRepo = join(base, 'lab-repo');
    await mkdir(labRepo, { recursive: true });
    initGitRepo(labRepo);
    const fixtureRel = 'packages/domain/test/fixtures/local-evm-scenario';
    await writeTree(labRepo, {
      '.devcontainer/Dockerfile': 'FROM scratch\n',
      '.devcontainer/devcontainer.json': JSON.stringify(validPortCfg, null, 2) + '\n',
      'scripts/lab/recipe.mjs': '// recipe\n',
      'scripts/lab/run.mjs': '// run\n',
      'scripts/lab/command.mjs': '// command\n',
      'package-lock.json': '{"lockfileVersion":3}\n',
      [`${fixtureRel}/a.json`]: '{"ok":true}\n',
      [`${fixtureRel}/sub/b.json`]: '{"ok":true}\n',
    });
    commitAll(labRepo, 'init lab recipe repo');

    await withProcessProps({ platform: 'linux', arch: 'x64', version: NODE_VERSION }, async () => {
      // Valid repo passes git, port policy, recipe/lockfile digests & collectFiles, reaching checkToolchain -> TOOLCHAIN_MISSING!
      await assert.rejects(
        () => createLabRecipe(labRepo, { PATH: '', HOME: base }),
        err => err.code === 'TOOLCHAIN_MISSING',
        `${tag}: createLabRecipe traverses git, port policy, digests & collectFiles before checkToolchain`,
      );

      // Bad port policy inside devcontainer.json fails with PORT_EXPOSURE before toolchain!
      await writeFile(join(labRepo, '.devcontainer/devcontainer.json'), JSON.stringify({ ...validPortCfg, forwardPorts: [8545] }));
      await assert.rejects(
        () => createLabRecipe(labRepo, { PATH: '', HOME: base }),
        err => err instanceof LabError && err.code === 'PORT_EXPOSURE',
        `${tag}: createLabRecipe enforces validatePortPolicy on repo devcontainer.json`,
      );
      await writeFile(join(labRepo, '.devcontainer/devcontainer.json'), JSON.stringify(validPortCfg, null, 2) + '\n');

      // Oversized >16MiB file inside fixture dir -> collectFiles feeds it to digestFiles -> LAB_PATH_INVALID (kills collectFiles returning [])!
      const bigFixture = join(labRepo, `${fixtureRel}/sub/too-big.bin`);
      await writeFile(bigFixture, '');
      await truncate(bigFixture, 16 * 1024 * 1024 + 1);
      await assert.rejects(
        () => createLabRecipe(labRepo, { PATH: '', HOME: base }),
        err => err instanceof LabError && err.code === 'LAB_PATH_INVALID',
        `${tag}: collectFiles passes discovered nested fixture files to digestFiles`,
      );
      await rm(bigFixture);

      // Symlink inside fixture dir -> collectFiles rejects with LAB_PATH_INVALID!
      const symFixture = join(labRepo, `${fixtureRel}/sym.json`);
      await symlink(join(labRepo, `${fixtureRel}/a.json`), symFixture);
      await assert.rejects(
        () => createLabRecipe(labRepo, { PATH: '', HOME: base }),
        err => err instanceof LabError && err.code === 'LAB_PATH_INVALID',
        `${tag}: collectFiles rejects symlink entry inside fixtures`,
      );
      await rm(symFixture);

      // Nested depth > 16 inside fixture dir -> collectFiles rejects with LAB_PATH_INVALID!
      const deepRel = Array.from({ length: 17 }, (_, i) => `d${i}`).join('/');
      await writeTree(labRepo, { [`${fixtureRel}/${deepRel}/leaf.json`]: '{}\n' });
      await assert.rejects(
        () => createLabRecipe(labRepo, { PATH: '', HOME: base }),
        err => err instanceof LabError && err.code === 'LAB_PATH_INVALID',
        `${tag}: collectFiles rejects fixture nesting depth > 16`,
      );
      await rm(join(labRepo, `${fixtureRel}/d0`), { recursive: true, force: true });

      // Total files > 256 split across 2 subdirs (each <= 256) -> collectFiles state.count rejects with LAB_PATH_INVALID!
      const manyFiles = {};
      for (let i = 0; i < 130; i++) {
        manyFiles[`${fixtureRel}/batch1/f${i}.json`] = '{}\n';
        manyFiles[`${fixtureRel}/batch2/f${i}.json`] = '{}\n';
      }
      await writeTree(labRepo, manyFiles);
      await assert.rejects(
        () => createLabRecipe(labRepo, { PATH: '', HOME: base }),
        err => err instanceof LabError && err.code === 'LAB_PATH_INVALID',
        `${tag}: collectFiles rejects cumulative fixture count > 256`,
      );
      await rm(join(labRepo, `${fixtureRel}/batch1`), { recursive: true, force: true });
      await rm(join(labRepo, `${fixtureRel}/batch2`), { recursive: true, force: true });

      // Total directories > 256 split across 2 parents (0 files!) -> kills directory-level ++state.count > 256 guard (M3.20)!
      for (let i = 0; i < 130; i++) {
        await mkdir(join(labRepo, `${fixtureRel}/empty1/e${i}`), { recursive: true });
        await mkdir(join(labRepo, `${fixtureRel}/empty2/e${i}`), { recursive: true });
      }
      await assert.rejects(
        () => createLabRecipe(labRepo, { PATH: '', HOME: base }),
        err => err instanceof LabError && err.code === 'LAB_PATH_INVALID',
        `${tag}: collectFiles rejects cumulative empty directory count > 256`,
      );
      await rm(join(labRepo, `${fixtureRel}/empty1`), { recursive: true, force: true });
      await rm(join(labRepo, `${fixtureRel}/empty2`), { recursive: true, force: true });

      // Single dir > 256 entries -> collectFiles entries.length rejects with LAB_PATH_INVALID!
      const wideFiles = {};
      for (let i = 0; i < 257; i++) wideFiles[`${fixtureRel}/wide/w${i}.json`] = '{}\n';
      await writeTree(labRepo, wideFiles);
      await assert.rejects(
        () => createLabRecipe(labRepo, { PATH: '', HOME: base }),
        err => err instanceof LabError && err.code === 'LAB_PATH_INVALID',
        `${tag}: collectFiles rejects directory with > 256 entries`,
      );
      await rm(join(labRepo, `${fixtureRel}/wide`), { recursive: true, force: true });

      // Symlinked fixture root directory -> collectFiles rejects with LAB_PATH_INVALID!
      const fixtureAbs = join(labRepo, fixtureRel);
      const movedFixtures = join(base, 'moved-fixtures');
      await mkdir(movedFixtures, { recursive: true });
      await rm(fixtureAbs, { recursive: true, force: true });
      await symlink(movedFixtures, fixtureAbs);
      await assert.rejects(
        () => createLabRecipe(labRepo, { PATH: '', HOME: base }),
        err => err instanceof LabError && err.code === 'LAB_PATH_INVALID',
        `${tag}: collectFiles rejects symlinked fixture root directory`,
      );
    });

    // 5. runLabCommand: pre-abort, ENOENT, stdout+stderr capture, maxBytes kill, timeout SIGTERM, SIGKILL escalation, process-group cleanup & mid-flight abort (kills M2.4, M2.5, M2.7, V2.10, M2.11)!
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
    const okText = okCmd.log.toString('utf8');
    assert.equal(okText.includes('ok-out\n'), true, `${tag}: okCmd captures stdout bytes`);
    assert.equal(okText.includes('ok-err\n'), true, `${tag}: okCmd captures stderr bytes`);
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
    assert.equal(timedCmd.timedOut, true, `${tag}: timeoutMs sets timedOut=true`);
    assert.equal(timedCmd.exitSignal, 'SIGTERM', `${tag}: timeoutMs actively terminates child with SIGTERM`);
    assert.equal(timedCmd.exitCode, null, `${tag}: timed-out child has null exitCode`);
    assert.equal(timedCmd.cancelled, false, `${tag}: timeoutMs does not set cancelled=true`);

    // SIGTERM-ignoring child MUST be escalated to SIGKILL after 2s grace timer (kills M2.4)!
    const sigkillCmd = await runLabCommand(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); require("node:net").createServer().listen(0);'],
      { root, env: cleanLabEnvironment(process.env), timeoutMs: 500 },
    );
    assert.equal(sigkillCmd.timedOut, true, `${tag}: SIGTERM-ignoring child sets timedOut=true`);
    assert.equal(sigkillCmd.exitSignal, 'SIGKILL', `${tag}: SIGTERM-ignoring child escalated to SIGKILL`);
    assert.equal(sigkillCmd.exitCode, null, `${tag}: SIGKILL-escalated child has null exitCode`);

    // Unref'd surviving grandchild in same process group MUST be killed by cleanup SIGKILL (kills M2.5)!
    const readyFile = join(base, 'grandchild-ready');
    const spawnGrandchildScript = [
      'const cp = require("node:child_process");',
      'const fs = require("node:fs");',
      `const ready = ${JSON.stringify(readyFile)};`,
      'const g = cp.spawn(process.execPath, ["-e", `const fs=require("node:fs");require("node:net").createServer().listen(0,()=>{fs.writeFileSync(${JSON.stringify(ready)},"ok");});`], { stdio: "ignore" });',
      'const sab = new Int32Array(new SharedArrayBuffer(4));',
      'for (let i = 0; i < 200 && !fs.existsSync(ready); i++) Atomics.wait(sab, 0, 0, 10);',
      'g.unref();',
      'process.stdout.write(String(g.pid));',
    ].join('\n');
    const orphanCmd = await runLabCommand(process.execPath, ['-e', spawnGrandchildScript], {
      root,
      env: cleanLabEnvironment(process.env),
      timeoutMs: 10_000,
    });
    assert.equal(orphanCmd.exitCode, 0, `${tag}: parent spawning unref'd grandchild exits 0`);
    const grandchildPid = Number(orphanCmd.log.toString('utf8').trim());
    assert.equal(Number.isSafeInteger(grandchildPid) && grandchildPid > 1, true, `${tag}: grandchild PID captured`);
    const isProcessExited = async pid => {
      if (process.platform === 'linux') {
        try {
          const procStat = await readFile(`/proc/${pid}/stat`, 'utf8');
          const closeParen = procStat.lastIndexOf(')');
          const state = closeParen >= 0 ? procStat.slice(closeParen + 2).split(' ')[0] : '';
          return state === 'Z' || state === 'X';
        } catch (err) {
          if (err?.code === 'ENOENT' || err?.code === 'ESRCH') return true;
          throw err;
        }
      }
      try {
        process.kill(pid, 0);
        return false;
      } catch (err) {
        if (err?.code === 'ESRCH') return true;
        throw err;
      }
    };
    try {
      const waitSab = new Int32Array(new SharedArrayBuffer(4));
      let grandchildAlive = true;
      for (let i = 0; i < 100; i++) {
        if (await isProcessExited(grandchildPid)) {
          grandchildAlive = false;
          break;
        }
        Atomics.wait(waitSab, 0, 0, 10);
      }
      assert.equal(grandchildAlive, false, `${tag}: cleanup SIGKILL terminates surviving unref'd grandchild in process group`);
    } finally {
      try { process.kill(grandchildPid, 'SIGKILL'); } catch { /* already reaped */ }
    }

    // Mid-flight AbortSignal cancellation (without hitting timeoutMs)!
    const cancelCmd = await runLabCommand(process.execPath, ['-e', 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);'], {
      root,
      env: cleanLabEnvironment(process.env),
      signal: AbortSignal.timeout(80),
      timeoutMs: 30_000,
    });
    assert.equal(cancelCmd.cancelled, true, `${tag}: mid-flight AbortSignal sets cancelled=true`);
    assert.equal(cancelCmd.exitSignal, 'SIGTERM', `${tag}: mid-flight AbortSignal terminates child with SIGTERM`);
    assert.equal(cancelCmd.exitCode, null, `${tag}: cancelled child has null exitCode`);
    assert.equal(cancelCmd.timedOut, false, `${tag}: mid-flight AbortSignal does not set timedOut=true`);

    // 6. runLab: mode allowlist, 0700/0600 evidence directory & command-N.log files, sanitized env, partial run.json on fail (kills M4.6..M4.9, M4.11)!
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
      assert.deepEqual(JSON.parse(await readFile(join(res.output, 'recipe.json'), 'utf8')), fakeRecipe, `${tag} mode=${mode}: recipe.json contents match fakeRecipe exactly (kills M4.12)`);
      assert.equal((await stat(join(res.output, 'run.json'))).mode & 0o777, 0o600, `${tag} mode=${mode}: run.json mode 0600`);
      const runJson = JSON.parse(await readFile(join(res.output, 'run.json'), 'utf8'));
      assert.equal(runJson.version, 1, `${tag} mode=${mode}: run.json version === 1`);
      assert.equal(runJson.mode, mode, `${tag} mode=${mode}: run.json mode matches`);
      assert.equal(runJson.qualification, 'local-fake-funds-only', `${tag} mode=${mode}: run.json qualification exact`);
      assert.equal(runJson.sourceCommit, fakeRecipe.sourceCommit, `${tag} mode=${mode}: run.json sourceCommit exact`);
      assert.equal(runJson.sourceDirty, false, `${tag} mode=${mode}: run.json sourceDirty exact`);
      assert.equal(runJson.fixtureDigest, fakeRecipe.fixturesDigest, `${tag} mode=${mode}: run.json fixtureDigest exact`);
      assert.deepEqual(runJson.chainIds, fakeRecipe.chainIds, `${tag} mode=${mode}: run.json chainIds exact`);
      assert.deepEqual(runJson.toolVersions, fakeRecipe.toolVersions, `${tag} mode=${mode}: run.json toolVersions exact`);
      assert.equal(runJson.recipeSha256, sha256Hex(JSON.stringify(fakeRecipe)), `${tag} mode=${mode}: run.json records exact recipeSha256`);
      assert.equal(runJson.results.length, LAB_COMMANDS[mode].length, `${tag} mode=${mode}: run.json records every command result`);
      for (let idx = 0; idx < LAB_COMMANDS[mode].length; idx++) {
        const rec = runJson.results[idx];
        const expectedLogName = `command-${idx + 1}.log`;
        const logPath = join(res.output, expectedLogName);
        assert.equal(Object.hasOwn(rec, 'log'), false, `${tag} mode=${mode} idx=${idx}: run.json strips raw log buffer`);
        assert.equal(rec.report, expectedLogName, `${tag} mode=${mode} idx=${idx}: result points to ${expectedLogName}`);
        assert.equal((await stat(logPath)).mode & 0o777, 0o600, `${tag} mode=${mode} idx=${idx}: ${expectedLogName} mode 0600`);
        const [cmd, args] = LAB_COMMANDS[mode][idx];
        assert.equal(await readFile(logPath, 'utf8'), `ran:${cmd}:${args.join(' ')}\n`, `${tag} mode=${mode} idx=${idx}: ${expectedLogName} content exact`);
      }
      assert.equal(seen.every(s => s.env.SECRET_KEY === undefined && s.env.FOUNDRY_OFFLINE === 'true'), true, `${tag} mode=${mode}: every command receives sanitized offline env`);
    }

    // Command failure modes: exitCode !== 0, bounded: false, timedOut: true, cancelled: true -> persists partial run.json + logs, throws LAB_COMMAND_FAILED & short-circuits!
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
            const log = Buffer.from(`fail-log-${ran}\n`);
            return { command: [cmd, ...args], exitCode: 0, exitSignal: null, logSha256: sha256Hex(log), log, bounded: true, timedOut: false, cancelled: false, ...(ran === 2 ? patch : {}) };
          },
        }),
        err => err instanceof LabError && err.code === 'LAB_COMMAND_FAILED',
        `${tag} labFail=${label}: throws LAB_COMMAND_FAILED`,
      );
      assert.equal(ran, 2, `${tag} labFail=${label}: stops immediately after failing command #2`);
      const runSubdirs = await readdir(failOut);
      assert.equal(runSubdirs.length, 1, `${tag} labFail=${label}: created exactly one run evidence dir`);
      const partialDir = join(failOut, runSubdirs[0]);
      const partialRun = JSON.parse(await readFile(join(partialDir, 'run.json'), 'utf8'));
      assert.equal(partialRun.results.length, 2, `${tag} labFail=${label}: partial run.json persisted before throwing`);
      assert.equal(await readFile(join(partialDir, 'command-1.log'), 'utf8'), 'fail-log-1\n', `${tag} labFail=${label}: command-1.log persisted`);
      assert.equal(await readFile(join(partialDir, 'command-2.log'), 'utf8'), 'fail-log-2\n', `${tag} labFail=${label}: command-2.log persisted`);
    }

    // CLI isMain checks: LabError prints error.code, non-LabError prints fixed 'LAB_FAILED' without leaking error.message (kills M4.11)!
    const cliLab = resolve(ROOT, 'scripts/lab/run.mjs');
    const cBadMode = spawnSync(process.execPath, [cliLab, 'not-a-mode'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    assert.equal(cBadMode.status, 1, `${tag}: lab CLI invalid mode exits 1`);
    assert.equal(cBadMode.stderr.trim(), 'LAB_UNSUPPORTED', `${tag}: lab CLI prints LAB_UNSUPPORTED`);

    const preloadHost = `data:text/javascript;base64,${Buffer.from(
      `for (const [k, v] of [['platform','linux'],['arch','x64'],['version',${JSON.stringify(NODE_VERSION)}]]) Object.defineProperty(process, k, { value: v, configurable: true });`,
    ).toString('base64')}`;
    const cNonLabErr = spawnSync(process.execPath, ['--import', preloadHost, cliLab, 'foundation'], {
      cwd: ROOT,
      env: { PATH: '', HOME: base },
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(cNonLabErr.status, 1, `${tag}: lab CLI non-LabError exits 1`);
    assert.equal(cNonLabErr.stderr.trim(), 'LAB_FAILED', `${tag}: lab CLI sanitizes non-LabError to fixed LAB_FAILED`);
  });
});

// ============================================================================
// TEST 3: scripts/research/receipts/receipt.mjs & scripts/research/receipts/cli.mjs
// ============================================================================
test('PBT: research/receipts canonicalization, makeLog redaction, admitReceipt verification & CLI', async () => {
  const seed = 0x10830001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=research-receipts`;

  // 1. canonicalize & parseCanonical strict invariants (kills M5.1, M5.2, M5.3)!
  assert.equal(canonicalize({ b: 2, a: [1, true, null, 'x'] }), '{"a":[1,true,null,"x"],"b":2}', `${tag}: canonicalize sorts keys with zero whitespace`);
  assert.deepEqual(parseCanonical(Buffer.from('{"a":1,"b":2}', 'utf8')), { a: 1, b: 2 }, `${tag}: parseCanonical accepts canonical UTF-8 Buffer`);

  // Exact depth boundary: depth 16 succeeds, depth 17 throws EVIDENCE_SCHEMA (kills M5.1)!
  let depth16 = 0;
  for (let i = 0; i < 16; i++) depth16 = { a: depth16 };
  assert.equal(typeof canonicalize(depth16), 'string', `${tag}: canonicalize accepts exact boundary depth 16`);
  const depth17 = { a: depth16 };

  for (const [label, badVal] of [
    ['depth-17', depth17],
    ['neg-zero', -0],
    ['float', 1.5],
    ['unsafe-int', Number.MAX_SAFE_INTEGER + 1],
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
    ['utf8-bom-prefix', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}', 'utf8')])],
    ['over-max-bytes', `"${'a'.repeat(MAX_RECEIPT_BYTES)}"`],
  ]) {
    assert.throws(() => parseCanonical(badIn), /^Error: EVIDENCE_SCHEMA$/, `${tag} parseCanonBad=${label}: throws EVIDENCE_SCHEMA`);
  }

  // 2. makeLog: secret redaction (all patterns + descending length sort), secret config bounds, UTF-8 truncation, post-redaction hashing (kills M5.13, M5.14, M5.15)!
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
    'Basic dXNlcjpwYXNzMTIz',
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
  assert.equal(logEntry.text.includes('eyJhbGciOiJIUzI1NiJ9'), false, `${tag}: Bearer token scrubbed`);
  assert.equal(logEntry.text.includes('dXNlcjpwYXNzMTIz'), false, `${tag}: Basic credential scrubbed`);
  assert.equal(logEntry.text.includes('mySecretApiKey99'), false, `${tag}: api_key=value scrubbed`);
  assert.equal(logEntry.text.includes('ghp_'), false, `${tag}: GitHub PAT scrubbed`);
  assert.equal(logEntry.text.includes('AKIA'), false, `${tag}: AWS AKIA scrubbed`);
  assert.equal(logEntry.text.includes('hunter2'), false, `${tag}: URL password scrubbed`);
  assert.equal(logEntry.text.includes('PRIVATE KEY'), false, `${tag}: PEM private key scrubbed`);
  assert.equal(logEntry.sha256, sha256Hex(logEntry.text), `${tag}: makeLog hashes ONLY post-redaction text`);
  assert.notEqual(logEntry.sha256, sha256Hex(rawLogText), `${tag}: makeLog digest differs from pre-redaction text`);

  // Overlapping explicit secrets MUST be sorted longest-first so shorter prefix never leaves trailing suffix unredacted (kills M5.15)!
  const overlapLog = makeLog(0, 'val short_longer_secret end', { secrets: ['short', 'short_longer_secret'] });
  assert.equal(overlapLog.text, 'val [REDACTED] end', `${tag}: overlapping secrets redacted longest-first without leaking suffix`);

  // Truncation on 4-byte emoji preserves valid UTF-8 and stays <= MAX_LOG_BYTES!
  const bigEmoji = '🔐'.repeat(2100); // 8400 bytes > 8192
  const truncLog = makeLog(1, bigEmoji);
  assert.equal(truncLog.truncated, true, `${tag}: >8192 byte log sets truncated=true`);
  assert.equal(Buffer.byteLength(truncLog.text) <= MAX_LOG_BYTES, true, `${tag}: truncated log <= MAX_LOG_BYTES`);
  assert.equal(truncLog.text.isWellFormed(), true, `${tag}: truncated emoji log stays well-formed UTF-8`);
  assert.equal(truncLog.sha256, sha256Hex(truncLog.text), `${tag}: truncated log hashes retained bytes`);

  // 3. Full admitReceipt + independent signingBytes oracle + cli.mjs main() on self-contained temp git repo!
  await withTempDir('pbt-receipts-', async base => {
    const repo = join(base, 'repo');
    await mkdir(repo, { recursive: true });
    initGitRepo(repo);
    const srcBytes = Buffer.from('export const ok = 1;\n');
    const fixBytes = Buffer.from('{"fixture":true}\n');
    await writeTree(repo, {
      'src/app.mjs': srcBytes,
      'test/fix.json': fixBytes,
      // Mirror inside sub/ so root=join(repo,'sub') fails ONLY the git toplevel check (kills V5.12)!
      'sub/src/app.mjs': srcBytes,
      'sub/test/fix.json': fixBytes,
    });
    const commitSha = commitAll(repo, 'initial receipt source');
    const repository = 'https://github.com/example/p2p-offramp';

    const signerKey = makeEd25519FromSeedHex(randHex(rng, 32));
    const otherKey = makeEd25519FromSeedHex(randHex(rng, 32));
    const rsaPem = makeDeterministicRsaSpkiPem();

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

    // Independent domain-separated signing oracle (NEVER calls production signingBytes; kills C1: M5.24, M5.25)!
    const independentSigningPayload = (rcpt, signerId) =>
      Buffer.from('p2p-offramp/research-evidence-attestation/v1\n' + canonicalize({
        ...rcpt,
        attestation: { algorithm: 'Ed25519', signer: signerId },
      }));

    const signReceiptObj = (rcpt, signerId = 'auditor-1', privKey = signerKey.privateKey) => {
      const payload = independentSigningPayload(rcpt, signerId);
      const sig = cryptoSign(null, payload, privKey).toString('hex');
      return { ...rcpt, attestation: { algorithm: 'Ed25519', signer: signerId, signature: sig } };
    };

    assert.throws(() => signingBytes(makeBaseReceipt()), /^Error: EVIDENCE_SIGNER_REQUIRED$/, `${tag}: signingBytes refuses missing attestation`);
    const signedPass = signReceiptObj(makeBaseReceipt());
    assert.equal(
      signingBytes(signedPass).equals(independentSigningPayload(makeBaseReceipt(), 'auditor-1')),
      true,
      `${tag}: signingBytes equals exact domain-separated canonical payload excluding signature`,
    );

    // Signed PASS admitted as TRUSTED_ATTESTATION (never executionVerified or releaseAuthorized)!
    const admittedPass = admitReceipt(canonicalize(signedPass), { root: repo, repository, commit: commitSha, policy: validPolicy });
    assert.deepEqual(
      admittedPass,
      { result: 'PASS', admission: 'TRUSTED_ATTESTATION', signer: 'auditor-1', executionVerified: false, releaseAuthorized: false },
      `${tag}: signed PASS admitted with TRUSTED_ATTESTATION and releaseAuthorized=false`,
    );

    // Tampering any receipt field after signing MUST fail with EVIDENCE_BAD_SIGNATURE (kills C1)!
    const tamperedAfterSign = { ...signedPass, fixtureNote: 'Tampered after signing.' };
    assert.throws(
      () => admitReceipt(canonicalize(tamperedAfterSign), { root: repo, repository, commit: commitSha, policy: validPolicy }),
      /^Error: EVIDENCE_BAD_SIGNATURE$/,
      `${tag}: post-sign field tamper throws EVIDENCE_BAD_SIGNATURE`,
    );

    // Multi-command PASS where a non-test step has tests: null alongside a passing test command MUST be admitted (kills M5.30)!
    const multiCmdBase = makeBaseReceipt({
      commands: [
        { argv: ['npm', 'run', 'typecheck'], cwd: '.', execution: 'EXECUTED', exitCode: 0, signal: null, tests: null },
        makeBaseReceipt().commands[0],
      ],
      logs: [makeLog(0, 'typecheck ok\n'), makeLog(1, 'tests ok\n')],
    });
    const signedMultiPass = signReceiptObj(multiCmdBase);
    assert.equal(
      admitReceipt(canonicalize(signedMultiPass), { root: repo, repository, commit: commitSha, policy: validPolicy }).admission,
      'TRUSTED_ATTESTATION',
      `${tag}: multi-command PASS with tests:null build step + passing test step is admitted`,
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

    // Exhaustive shape() rule refusal matrix -> EVIDENCE_SCHEMA (kills all 9 mutants in C3: M5.4..M5.12)!
    const baseCmd = makeBaseReceipt().commands[0];
    const baseFix = makeBaseReceipt().fixtures[0];
    const missingRequiredRcpt = makeBaseReceipt({ result: 'FAIL' });
    delete missingRequiredRcpt.fixtureNote;
    assert.throws(
      () => admitReceipt(canonicalize(missingRequiredRcpt), { root: repo, repository, commit: commitSha }),
      /^Error: EVIDENCE_SCHEMA$/,
      `${tag} shapeBad=missing-required: throws EVIDENCE_SCHEMA`,
    );

    for (const [label, patch] of [
      ['shape-const', { format: 'p2p-offramp/research-evidence/v2' }],
      ['shape-enum-result', { result: 'MAYBE' }],
      ['shape-enum-execution', { commands: [{ ...baseCmd, execution: 'BOGUS' }] }],
      ['shape-type-string', { fixtureNote: 123 }],
      ['shape-type-exitCode', { commands: [{ ...baseCmd, exitCode: '0' }] }],
      ['shape-minLength', { fixtureNote: '' }],
      ['shape-maxLength', { fixtureNote: 'x'.repeat(4097) }],
      ['shape-pattern-id', { id: '-bad-id' }],
      ['shape-pattern-commit', { commit: 'Z'.repeat(40) }],
      ['shape-lone-surrogate', { fixtureNote: 'bad\uD800surrogate' }],
      ['shape-minimum-exitCode', { commands: [{ ...baseCmd, exitCode: -1 }] }],
      ['shape-maximum-exitCode', { commands: [{ ...baseCmd, exitCode: 256 }] }],
      ['shape-minItems-limitations', { limitations: [] }],
      ['shape-maxItems-limitations', { limitations: Array.from({ length: 65 }, (_, i) => `lim-${i}`) }],
      ['shape-additionalProperties', { extra: 1 }],
    ]) {
      const badRcpt = makeBaseReceipt({ result: 'FAIL', ...patch });
      assert.throws(() => admitReceipt(canonicalize(badRcpt), { root: repo, repository, commit: commitSha }), /^Error: EVIDENCE_SCHEMA$/, `${tag} shapeBad=${label}: throws EVIDENCE_SCHEMA`);
    }

    // Semantics refusal matrix -> EVIDENCE_SCHEMA (kills M5.16..M5.19, M5.28, M5.40)!
    const overMaxLogBytesText = '€'.repeat(4000); // 4000 code points <= maxLength 8192, but 12000 UTF-8 bytes > MAX_LOG_BYTES (8192)!
    for (const [label, patch] of [
      ['bad-createdAt-non-iso', { createdAt: '2027-02-30T00:00:00.000Z' }],
      ['non-https-repo', { repository: 'http://github.com/example/repo' }],
      ['repo-with-username', { repository: 'https://alice@github.com/example/repo' }],
      ['repo-with-password', { repository: 'https://:secret@github.com/example/repo' }],
      ['repo-with-query', { repository: 'https://github.com/example/repo?x=1' }],
      ['repo-with-hash', { repository: 'https://github.com/example/repo#frag' }],
      ['repo-non-canonical', { repository: 'https://GITHUB.COM/example/repo' }],
      ['dup-sources', { sources: [{ path: 'src/app.mjs', sha256: sha256Hex(srcBytes) }, { path: 'src/app.mjs', sha256: sha256Hex(srcBytes) }] }],
      ['dotgit-source', { sources: [{ path: '.git/HEAD', sha256: sha256Hex('x') }], fixtures: [] }],
      ['single-dot-source', { sources: [{ path: 'src/./app.mjs', sha256: sha256Hex(srcBytes) }], fixtures: [] }],
      ['dup-fixtures', { fixtures: [baseFix, baseFix] }],
      ['fixture-not-in-sources', { fixtures: [{ ...baseFix, path: 'test/other.json' }] }],
      ['fixture-sha-mismatch-source', { fixtures: [{ ...baseFix, sha256: '0'.repeat(64) }] }],
      ['dup-tools', { tools: [makeBaseReceipt().tools[0], makeBaseReceipt().tools[0]] }],
      ['dup-buildConfig', { buildConfiguration: [{ name: 'A', value: '1' }, { name: 'A', value: '2' }] }],
      ['unsafe-cwd-dotdot', { commands: [{ ...baseCmd, cwd: '../escape' }] }],
      ['unsafe-cwd-single-dot', { commands: [{ ...baseCmd, cwd: 'src/./sub' }] }],
      ['log-count-mismatch', { logs: [makeLog(0, 'a'), makeLog(1, 'b')] }],
      ['dup-log-commandIndex', { commands: [baseCmd, baseCmd], logs: [makeLog(0, 'a'), makeLog(0, 'b')] }],
      ['log-commandIndex-oob', { logs: [makeLog(1, 'a')] }],
      ['log-utf8-over-8192-bytes', { logs: [{ commandIndex: 0, text: overMaxLogBytesText, sha256: sha256Hex(overMaxLogBytesText), redacted: false, truncated: false }] }],
      ['log-sha-mismatch', { logs: [{ ...makeLog(0, 'a'), sha256: '0'.repeat(64) }] }],
    ]) {
      const badRcpt = makeBaseReceipt({ result: 'FAIL', ...patch });
      assert.throws(() => admitReceipt(canonicalize(badRcpt), { root: repo, repository: badRcpt.repository, commit: commitSha }), /^Error: EVIDENCE_SCHEMA$/, `${tag} semanticsBad=${label}: throws EVIDENCE_SCHEMA`);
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
      const baseRcpt = makeBaseReceipt({ commands: [{ ...baseCmd, ...cmdPatch }] });
      const badPass = signReceiptObj(baseRcpt);
      assert.throws(() => admitReceipt(canonicalize(badPass), { root: repo, repository, commit: commitSha, policy: validPolicy }), /^Error: EVIDENCE_RESULT_CONTRADICTION$/, `${tag} contradiction=${label}: throws EVIDENCE_RESULT_CONTRADICTION`);
    }

    // Contextual & explicit secret detection -> EVIDENCE_SECRET; redacted placeholder passes!
    const okRedacted = signReceiptObj(makeBaseReceipt({
      buildConfiguration: [{ name: 'api_key', value: '[REDACTED]' }],
      commands: [{ ...baseCmd, argv: ['node', '--token', '[REDACTED]', 'src/app.mjs'] }],
    }));
    assert.equal(admitReceipt(canonicalize(okRedacted), { root: repo, repository, commit: commitSha, policy: validPolicy }).admission, 'TRUSTED_ATTESTATION', `${tag}: [REDACTED] contextual secret fields allowed`);

    for (const [label, patch, secrets] of [
      ['explicit-secret-in-note', { fixtureNote: `contains ${rawSecret}` }, [rawSecret]],
      ['buildConfig-unredacted-secret', { buildConfiguration: [{ name: 'api_key', value: 'plainval' }] }, []],
      ['argv-flag-unredacted-secret', { commands: [{ ...baseCmd, argv: ['node', '--token', 'plainval'] }] }, []],
      ['secret-spanning-argv', { commands: [{ ...baseCmd, argv: ['partA', 'partB'] }] }, ['partA partB']],
      ['github-pat-in-note', { fixtureNote: `leaked ghp_${'B'.repeat(24)}` }, []],
    ]) {
      const leaked = makeBaseReceipt({ result: 'FAIL', ...patch });
      assert.throws(() => admitReceipt(canonicalize(leaked), { root: repo, repository, commit: commitSha, secrets }), /^Error: EVIDENCE_SECRET$/, `${tag} secretLeak=${label}: throws EVIDENCE_SECRET`);
    }

    // Unshadowed sourceAdmission refusals -> EVIDENCE_SOURCE_MISMATCH (kills all 8 mutants in C4: V5.12, V5.13, M5.20..M5.23, M5.32, M5.33)!
    // 1. Ambient GIT_DIR poisoning MUST be stripped so valid receipt still admits (kills M5.33)!
    const prevGitDir = process.env.GIT_DIR;
    process.env.GIT_DIR = join(base, 'not-a-git-dir');
    try {
      assert.equal(
        admitReceipt(canonicalize(signedPass), { root: repo, repository, commit: commitSha, policy: validPolicy }).admission,
        'TRUSTED_ATTESTATION',
        `${tag}: sourceAdmission strips ambient GIT_* env vars`,
      );
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
    }

    assert.throws(() => admitReceipt(canonicalize(signedPass), { root: repo, repository: 'https://github.com/other/repo', commit: commitSha, policy: validPolicy }), /^Error: EVIDENCE_SOURCE_MISMATCH$/, `${tag}: repository mismatch refused`);

    // 2. Subdirectory containing IDENTICAL src/app.mjs + test/fix.json fails ONLY git toplevel check (kills V5.12)!
    assert.throws(() => admitReceipt(canonicalize(signedPass), { root: join(repo, 'sub'), repository, commit: commitSha, policy: validPolicy }), /^Error: EVIDENCE_SOURCE_MISMATCH$/, `${tag}: subdirectory root with identical files refused by git toplevel guard`);

    // 3. Working-tree drift fails readFileSync hash check!
    await writeFile(join(repo, 'src/app.mjs'), 'export const drifted = 2;\n');
    assert.throws(() => admitReceipt(canonicalize(signedPass), { root: repo, repository, commit: commitSha, policy: validPolicy }), /^Error: EVIDENCE_SOURCE_MISMATCH$/, `${tag}: working-tree drift refused`);
    // 4. Receipt matching drifted working-tree hash but NOT git show commit:path fails ONLY git show check (kills M5.23)!
    const driftedBytes = Buffer.from('export const drifted = 2;\n');
    const driftedRcpt = signReceiptObj(makeBaseReceipt({
      sources: [
        { path: 'src/app.mjs', sha256: sha256Hex(driftedBytes) },
        { path: 'test/fix.json', sha256: sha256Hex(fixBytes) },
      ],
    }));
    assert.throws(() => admitReceipt(canonicalize(driftedRcpt), { root: repo, repository, commit: commitSha, policy: validPolicy }), /^Error: EVIDENCE_SOURCE_MISMATCH$/, `${tag}: receipt matching dirty worktree but not git commit blob refused by git show check`);
    await writeFile(join(repo, 'src/app.mjs'), srcBytes);

    // 5. Symlink pointing to a file with IDENTICAL srcBytes fails ONLY realpathSync !== path check (kills V5.13)!
    const identicalOutside = join(base, 'identical-src.mjs');
    await writeFile(identicalOutside, srcBytes);
    await rm(join(repo, 'src/app.mjs'));
    await symlink(identicalOutside, join(repo, 'src/app.mjs'));
    assert.throws(() => admitReceipt(canonicalize(signedPass), { root: repo, repository, commit: commitSha, policy: validPolicy }), /^Error: EVIDENCE_SOURCE_MISMATCH$/, `${tag}: symlinked source with identical bytes refused by realpathSync guard`);
    await rm(join(repo, 'src/app.mjs'));
    await writeFile(join(repo, 'src/app.mjs'), srcBytes);

    // 6. Unshadowed options.commit !== receipt.commit (M5.32) AND git HEAD !== commit (M5.20) on a 2-commit repo!
    const twoCommitRepo = join(base, 'two-commit-repo');
    await mkdir(twoCommitRepo, { recursive: true });
    initGitRepo(twoCommitRepo);
    await writeTree(twoCommitRepo, { 'src/app.mjs': srcBytes, 'test/fix.json': fixBytes });
    const cOld = commitAll(twoCommitRepo, 'commit 1');
    await writeTree(twoCommitRepo, { 'docs/extra.md': '# extra\n' });
    const cNew = commitAll(twoCommitRepo, 'commit 2', '2027-01-01T00:01:00Z');
    const rcptAtOld = signReceiptObj(makeBaseReceipt({ commit: cOld }));
    // HEAD === cNew === options.commit, files match cNew, ONLY options.commit !== receipt.commit (line 157) rejects!
    assert.throws(
      () => admitReceipt(canonicalize(rcptAtOld), { root: twoCommitRepo, repository, commit: cNew, policy: { ...validPolicy, commit: cNew } }),
      /^Error: EVIDENCE_SOURCE_MISMATCH$/,
      `${tag}: options.commit matching HEAD but differing from receipt.commit refused (kills M5.32)`,
    );
    // options.commit === receipt.commit === cOld (line 157 passes), ONLY git HEAD (cNew) !== cOld (line 166) rejects!
    assert.throws(
      () => admitReceipt(canonicalize(rcptAtOld), { root: twoCommitRepo, repository, commit: cOld, policy: { ...validPolicy, commit: cOld } }),
      /^Error: EVIDENCE_SOURCE_MISMATCH$/,
      `${tag}: receipt/options commit differing from git HEAD refused (kills M5.20)`,
    );

    // 7. Committed 120000 symlink replaced on disk with regular file matching target bytes fails ONLY git ls-tree 100644/100755 guard (kills M5.22)!
    const modeRepo = join(base, 'mode-repo');
    await mkdir(modeRepo, { recursive: true });
    initGitRepo(modeRepo);
    const symTargetStr = 'symlink-target-payload';
    await mkdir(join(modeRepo, 'src'), { recursive: true });
    await symlink(symTargetStr, join(modeRepo, 'src/sym.mjs'));
    const modeCommit = commitAll(modeRepo, 'commit symlink mode 120000');
    await rm(join(modeRepo, 'src/sym.mjs'));
    await writeFile(join(modeRepo, 'src/sym.mjs'), symTargetStr); // regular file on disk, exact bytes match git show!
    const modeRcpt = signReceiptObj(makeBaseReceipt({
      commit: modeCommit,
      sources: [{ path: 'src/sym.mjs', sha256: sha256Hex(symTargetStr) }],
      fixtures: [],
    }));
    assert.throws(
      () => admitReceipt(canonicalize(modeRcpt), { root: modeRepo, repository, commit: modeCommit, policy: { ...validPolicy, commit: modeCommit } }),
      /^Error: EVIDENCE_SOURCE_MISMATCH$/,
      `${tag}: committed 120000 symlink replaced by matching regular file refused by ls-tree blob-mode guard (kills M5.22)`,
    );

    // 8. Total source bytes > 64 MiB across 9 files each < 8 MiB fails ONLY source size cap (kills M5.21)!
    const capRepo = join(base, 'cap-repo');
    await mkdir(capRepo, { recursive: true });
    initGitRepo(capRepo);
    const chunk75 = Buffer.alloc(7_864_320, 0x30); // 7.5 MiB < 8 MiB MAX_SOURCE_BYTES; 9 * 7.5 MiB = 67.5 MiB > 64 MiB!
    const chunkSha = sha256Hex(chunk75);
    const capSources = [];
    for (let i = 0; i < 9; i++) {
      const rel = `src/f${i}.bin`;
      await mkdir(dirname(join(capRepo, rel)), { recursive: true });
      await writeFile(join(capRepo, rel), chunk75);
      capSources.push({ path: rel, sha256: chunkSha });
    }
    const capCommit = commitAll(capRepo, '9 x 7.5MiB files');
    const capRcpt = signReceiptObj(makeBaseReceipt({ commit: capCommit, sources: capSources, fixtures: [] }));
    assert.throws(
      () => admitReceipt(canonicalize(capRcpt), { root: capRepo, repository, commit: capCommit, policy: { ...validPolicy, commit: capCommit } }),
      /^Error: EVIDENCE_SOURCE_MISMATCH$/,
      `${tag}: aggregate >64MiB committed sources refused by size cap guard (kills M5.21)`,
    );

    // Policy & signature refusals (kills M5.34, M5.35)!
    const sixtyFourSigners = [
      { id: 'auditor-1', publicKeyPem: signerKey.publicKeyPem },
      ...Array.from({ length: 63 }, (_, i) => ({ id: `extra-signer-${i}`, publicKeyPem: otherKey.publicKeyPem })),
    ];
    assert.equal(
      admitReceipt(canonicalize(signedPass), { root: repo, repository, commit: commitSha, policy: { ...validPolicy, trustedSigners: sixtyFourSigners } }).admission,
      'TRUSTED_ATTESTATION',
      `${tag}: policy with exactly 64 trustedSigners accepted`,
    );
    const sixtyFiveSigners = [...sixtyFourSigners, { id: 'extra-signer-63', publicKeyPem: otherKey.publicKeyPem }];

    for (const [label, badPol] of [
      ['bad-format', { ...validPolicy, format: 'other' }],
      ['wrong-repo', { ...validPolicy, repository: 'https://github.com/other/repo' }],
      ['wrong-commit', { ...validPolicy, commit: '0'.repeat(40) }],
      ['non-bool-require', { ...validPolicy, requireSigner: 'yes' }],
      ['extra-key', { ...validPolicy, extra: 1 }],
      ['too-many-signers-65', { ...validPolicy, trustedSigners: sixtyFiveSigners }],
      ['bad-signer-id-regex', { ...validPolicy, trustedSigners: [{ id: '-bad-signer', publicKeyPem: signerKey.publicKeyPem }] }],
      ['dup-signer-id', { ...validPolicy, trustedSigners: [validPolicy.trustedSigners[0], validPolicy.trustedSigners[0]] }],
      ['rsa-not-ed25519', { ...validPolicy, trustedSigners: [{ id: 'rsa-1', publicKeyPem: rsaPem }] }],
    ]) {
      assert.throws(() => admitReceipt(canonicalize(signedPass), { root: repo, repository, commit: commitSha, policy: badPol }), /^Error: EVIDENCE_POLICY$/, `${tag} policyBad=${label}: throws EVIDENCE_POLICY`);
    }

    const untrustedRcpt = signReceiptObj(makeBaseReceipt(), 'unknown-signer', otherKey.privateKey);
    assert.throws(() => admitReceipt(canonicalize(untrustedRcpt), { root: repo, repository, commit: commitSha, policy: validPolicy }), /^Error: EVIDENCE_UNTRUSTED_SIGNER$/, `${tag}: unknown signer throws EVIDENCE_UNTRUSTED_SIGNER`);

    const badSigRcpt = { ...signedPass, attestation: { ...signedPass.attestation, signature: 'a'.repeat(128) } };
    assert.throws(() => admitReceipt(canonicalize(badSigRcpt), { root: repo, repository, commit: commitSha, policy: validPolicy }), /^Error: EVIDENCE_BAD_SIGNATURE$/, `${tag}: bad signature throws EVIDENCE_BAD_SIGNATURE`);

    // 4. scripts/research/receipts/cli.mjs (`main` + spawned CLI, unshadowed guards killing H4: V5.14, V5.15, V5.16, M6.2..M6.7)!
    const rcptFile = join(base, 'receipt.json');
    const polFile = join(base, 'policy.json');
    const prettyPolFile = join(base, 'policy-noncanonical.json');
    await writeFile(rcptFile, canonicalize(signedPass));
    await writeFile(polFile, canonicalize(validPolicy));
    await writeFile(prettyPolFile, JSON.stringify(validPolicy, null, 2) + '\n');

    const prevSecretA = process.env.PBT_RECEIPT_SECRET;
    const prevSecretB = process.env.PBT_RECEIPT_SECRET_B;
    const prevBadName = process.env['bad-name'];
    process.env.PBT_RECEIPT_SECRET = 'unusedSecretToken99';
    process.env.PBT_RECEIPT_SECRET_B = 'Synthetic fixture only.';
    process.env['bad-name'] = 'presentButInvalidEnvName';
    try {
      const cliOk = captureProcessStreams(() => receiptCliMain([
        'verify', '--receipt', rcptFile, '--root', repo, '--repository', repository, '--commit', commitSha, '--policy', polFile, '--secret-env', 'PBT_RECEIPT_SECRET',
      ]));
      assert.equal(cliOk.ret, 0, `${tag}: receipt CLI main returns 0 on valid signed receipt`);
      assert.equal(JSON.parse(cliOk.stdout).admission, 'TRUSTED_ATTESTATION', `${tag}: receipt CLI prints TRUSTED_ATTESTATION`);

      // Comma-separated --secret-env loads second env var and catches secret in receipt (kills M6.2)!
      const cliCommaLeak = captureProcessStreams(() => receiptCliMain([
        'verify', '--receipt', rcptFile, '--root', repo, '--repository', repository, '--commit', commitSha, '--policy', polFile, '--secret-env', 'PBT_RECEIPT_SECRET,PBT_RECEIPT_SECRET_B',
      ]));
      assert.equal(cliCommaLeak.ret, 1, `${tag}: receipt CLI comma-splits --secret-env and refuses leaked second secret`);
      assert.equal(cliCommaLeak.stderr.trim(), 'EVIDENCE_SECRET', `${tag}: receipt CLI prints fixed EVIDENCE_SECRET without leaking value`);

      // Unshadowed CLI refusal matrix: ALL 4 required flags are valid & present so each guard is isolated!
      for (const [label, argv, expectedErr] of [
        ['bad-subcommand', ['check', '--receipt', rcptFile, '--root', repo, '--repository', repository, '--commit', commitSha, '--policy', polFile], 'EVIDENCE_ARGUMENTS'],
        ['unknown-flag', ['verify', '--receipt', rcptFile, '--root', repo, '--repository', repository, '--commit', commitSha, '--bogus', '1'], 'EVIDENCE_ARGUMENTS'],
        ['repeated-flag', ['verify', '--receipt', rcptFile, '--receipt', rcptFile, '--root', repo, '--repository', repository, '--commit', commitSha], 'EVIDENCE_ARGUMENTS'],
        ['flag-as-value', ['verify', '--receipt', rcptFile, '--root', repo, '--repository', repository, '--commit', commitSha, '--policy', '--weird'], 'EVIDENCE_ARGUMENTS'],
        ['dangling-flag-no-value', ['verify', '--receipt', rcptFile, '--root', repo, '--repository', repository, '--commit', commitSha, '--policy'], 'EVIDENCE_ARGUMENTS'],
        ['missing-required', ['verify', '--receipt', rcptFile, '--root', repo], 'EVIDENCE_ARGUMENTS'],
        ['bad-secret-env-name-set', ['verify', '--receipt', rcptFile, '--root', repo, '--repository', repository, '--commit', commitSha, '--secret-env', 'bad-name'], 'EVIDENCE_SECRET_CONFIGURATION'],
        ['unset-secret-env', ['verify', '--receipt', rcptFile, '--root', repo, '--repository', repository, '--commit', commitSha, '--secret-env', 'UNSET_PBT_SECRET_XYZ'], 'EVIDENCE_SECRET_CONFIGURATION'],
        ['non-canonical-policy', ['verify', '--receipt', rcptFile, '--root', repo, '--repository', repository, '--commit', commitSha, '--policy', prettyPolFile], 'EVIDENCE_SCHEMA'],
        ['dir-as-receipt', ['verify', '--receipt', repo, '--root', repo, '--repository', repository, '--commit', commitSha], 'EVIDENCE_SCHEMA'],
        ['enoent-sanitized-as-input', ['verify', '--receipt', join(base, 'missing-rcpt.json'), '--root', repo, '--repository', repository, '--commit', commitSha], 'EVIDENCE_INPUT'],
      ]) {
        const r = captureProcessStreams(() => receiptCliMain(argv));
        assert.equal(r.ret, 1, `${tag} cliBad=${label}: returns 1`);
        assert.equal(r.stderr.trim(), expectedErr, `${tag} cliBad=${label}: stderr equals ${expectedErr}`);
      }
    } finally {
      if (prevSecretA === undefined) delete process.env.PBT_RECEIPT_SECRET;
      else process.env.PBT_RECEIPT_SECRET = prevSecretA;
      if (prevSecretB === undefined) delete process.env.PBT_RECEIPT_SECRET_B;
      else process.env.PBT_RECEIPT_SECRET_B = prevSecretB;
      if (prevBadName === undefined) delete process.env['bad-name'];
      else process.env['bad-name'] = prevBadName;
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

  // 2. checkIndex on self-contained temp git repo (kills H6: M7.1, M7.4, M7.5, M7.8, M7.10)!
  await withTempDir('pbt-agent-gate-', async base => {
    const repo = join(base, 'repo');
    await mkdir(repo, { recursive: true });
    initGitRepo(repo);
    const fillerLines = Array.from({ length: 28 }, (_, i) => `filler-${i}`).join('\n');
    await writeTree(repo, {
      'src/existing.txt': `line1\n${secretVal}\nline3\n`,
      'src/far-secret.txt': `${secretVal}\n${fillerLines}\ntail-v1\n`,
      'src/keep.txt': 'ok\n',
      'package.json': '{"name":"fixture"}\n',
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

    // Deleting a protected file (status D) MUST still be refused (kills M7.5)!
    await rm(join(repo, 'package.json'));
    gitRun(repo, ['add', 'package.json']);
    assert.throws(() => checkIndex(repo), /^Error: AGENT_OUTPUT_REFUSED$/, `${tag}: deleting protected package.json refused`);
    gitRun(repo, ['reset', '--hard', 'HEAD']);

    // Protected path matrix including mixed-case variants for /i flag (kills M7.1)!
    for (const protPath of [
      '.github/workflows/x.yml',
      '.husky/pre-commit',
      '.env',
      '.env.local',
      'certs/test.pem',
      'Certs/Test.PEM',
      'certs/test.key',
      'package.json',
      'PACKAGE.JSON',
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
      'SCRIPTS/AGENT/evil.mjs',
    ]) {
      await writeTree(repo, { [protPath]: 'harmless-update\n' });
      gitRun(repo, ['add', '-f', protPath]);
      assert.throws(() => checkIndex(repo), /^Error: AGENT_OUTPUT_REFUSED$/, `${tag} protPath=${protPath}: throws AGENT_OUTPUT_REFUSED`);
      gitRun(repo, ['reset', '--hard', 'HEAD']);
      if (protPath !== 'package.json') await rm(join(repo, protPath), { force: true });
    }

    // Control characters in staged path refused by /[\x00-\x1f\x7f]/ guard (kills M7.4)!
    for (const [label, ctrlPath] of [
      ['tab-char', 'src/bad\tname.txt'],
      ['del-char', 'src/bad\x7fname.txt'],
    ]) {
      await writeFile(join(repo, ctrlPath), 'clean\n');
      gitRun(repo, ['add', ctrlPath]);
      assert.throws(() => checkIndex(repo), /^Error: AGENT_OUTPUT_REFUSED$/, `${tag} ctrlPath=${label}: throws AGENT_OUTPUT_REFUSED`);
      gitRun(repo, ['reset', '--hard', 'HEAD']);
      await rm(join(repo, ctrlPath), { force: true });
    }

    // Per-blob checkBytes scan unshadowed by diff patch scan (kills M7.8)!
    // (a) Binary NUL byte: git diff --cached --binary emits ASCII base85 (no NUL in patch), ONLY per-blob checkBytes catches NUL!
    await writeFile(join(repo, 'src/bin-nul.dat'), Buffer.from([0x61, 0x00, 0x62]));
    gitRun(repo, ['add', 'src/bin-nul.dat']);
    assert.throws(() => checkIndex(repo), /^Error: AGENT_OUTPUT_REFUSED$/, `${tag}: staged binary NUL blob caught by per-blob checkBytes`);
    gitRun(repo, ['reset', '--hard', 'HEAD']);
    await rm(join(repo, 'src/bin-nul.dat'), { force: true });

    // (b) Secret 29 lines outside the 3-line diff context: patch has NO secret, ONLY per-blob checkBytes catches it!
    await writeFile(join(repo, 'src/far-secret.txt'), `${secretVal}\n${fillerLines}\ntail-v2\n`);
    gitRun(repo, ['add', 'src/far-secret.txt']);
    assert.throws(() => checkIndex(repo, [secretVal]), /^Error: AGENT_OUTPUT_REFUSED$/, `${tag}: secret outside diff context caught by per-blob checkBytes`);
    gitRun(repo, ['reset', '--hard', 'HEAD']);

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

    // CLI isMain checks (including extra arg count refusal killing M7.10)!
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

    for (const [label, extraArgs] of [['missing-arg', []], ['extra-arg', [repo, 'unexpected']]]) {
      const cBadArgs = spawnSync(process.execPath, [cliAgent, ...extraArgs], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
      assert.equal(cBadArgs.status, 1, `${tag} cliArgs=${label}: agent CLI exits 1`);
      assert.equal(cBadArgs.stderr, 'AGENT_OUTPUT_REFUSED\n', `${tag} cliArgs=${label}: agent CLI prints AGENT_OUTPUT_REFUSED`);
    }
  });
});

// ============================================================================
// TEST 5: scripts/check-npm-registry-signatures.mjs
// ============================================================================
test('PBT: check-npm-registry-signatures.mjs real evidence pass and isolated tamper-control refusals', async () => {
  const seed = 0x10850001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=npm-registry-signatures`;
  const scriptPath = resolve(ROOT, 'scripts/check-npm-registry-signatures.mjs');
  const keysRel = 'docs/evidence/npm-registry-keys-20261026.json';
  const metaRel = 'docs/evidence/npm-signed-package-metadata-20261026.json';

  // 1. Live retained evidence passes and reports exact digests & verified tamper controls (kills M8.9)!
  const liveRun = spawnSync(process.execPath, [scriptPath], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
  assert.equal(liveRun.status, 0, `${tag}: live check-npm-registry-signatures exits 0: ${liveRun.stderr}`);
  const liveJson = JSON.parse(liveRun.stdout);
  assert.equal(liveJson.observedDate, '2026-10-26', `${tag}: observedDate exact`);
  assert.equal(liveJson.keyEvidenceSha256, sha256Hex(await readFile(resolve(ROOT, keysRel))), `${tag}: keyEvidenceSha256 matches exact file digest`);
  assert.equal(liveJson.signedMetadataSha256, sha256Hex(await readFile(resolve(ROOT, metaRel))), `${tag}: signedMetadataSha256 matches exact file digest`);
  assert.equal(liveJson.results.length, 2, `${tag}: verifies both @noble packages`);
  assert.equal(liveJson.results.every(r => r.registrySignatureVerified && r.tamperedMessageRejected && r.tamperedSignatureRejected && r.wrongKeyRejected), true, `${tag}: all signatures and tamper controls verified`);

  // 2. Isolated fixture directory testing every single refusal branch (kills H7: M8.1..M8.8)!
  const origKeys = JSON.parse(await readFile(resolve(ROOT, keysRel), 'utf8'));
  const origMeta = JSON.parse(await readFile(resolve(ROOT, metaRel), 'utf8'));
  const origLock = JSON.parse(await readFile(resolve(ROOT, 'package-lock.json'), 'utf8'));
  const minLock = {
    packages: {
      'node_modules/@noble/hashes': origLock.packages['node_modules/@noble/hashes'],
      'node_modules/@noble/curves': origLock.packages['node_modules/@noble/curves'],
    },
  };
  const p384SpkiBase64 = makeDeterministicP384SpkiBase64(randHex(rng, 48));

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
      ['bad-keytype', (k) => { k.keys[activeIdx].keytype = 'ssh-ed25519'; }, 'Unsupported recorded key scheme'],
      ['bad-scheme', (k) => { k.keys[activeIdx].scheme = 'ed25519'; }, 'Unsupported recorded key scheme'],
      ['non-string-expiry-parseable-array', (k) => { k.keys[activeIdx].expires = ['2027-01-01T00:00:00Z']; }, 'Invalid recorded key expiry'],
      ['invalid-expiry', (k) => { k.keys[activeIdx].expires = 'not-a-date'; }, 'Invalid recorded key expiry'],
      ['expired-at-exact-observation-date', (k) => { k.keys[activeIdx].expires = '2026-10-26T00:00:00Z'; }, 'Recorded key expired at observation date'],
      ['expired-key', (k) => { k.keys[activeIdx].expires = '2026-10-25T00:00:00Z'; }, 'Recorded key expired at observation date'],
      ['wrong-curve-p384', (k) => { k.keys[activeIdx].key = p384SpkiBase64; }, 'Unexpected registry curve'],
      ['keyid-mismatch', (k) => { k.keys[activeIdx].keyid = 'SHA256:wrong'; }, 'No authoritative recorded key'],
      ['keyid-mismatch-bound', (k, m) => { k.keys[activeIdx].keyid = 'SHA256:wrong'; m[0].signatures[0].keyid = 'SHA256:wrong'; }, 'Registry key ID mismatch'],
      ['missing-provider', (_k, m) => { m.pop(); }, 'Missing provider evidence'],
      ['unexpected-package-name', (_k, m) => { m[0].name = '@noble/unexpected'; }, 'Unexpected evidence package'],
      ['wrong-version', (_k, m) => { m[0].version = '2.4.1'; }, 'Unexpected evidence package'],
      ['dup-package', (_k, m) => { m[1] = structuredClone(m[0]); }, 'Duplicate evidence package'],
      ['lock-version-drift', (_k, _m, l) => { l.packages['node_modules/@noble/hashes'].version = '2.4.1'; }, 'Lock differs from signed package'],
      ['lock-integrity-drift', (_k, _m, l) => { l.packages['node_modules/@noble/hashes'].integrity = 'sha512-tampered'; }, 'Lock differs from signed package'],
      ['empty-signatures', (_k, m) => { m[0].signatures = []; }, 'Unexpected signature set'],
      ['multiple-signatures', (_k, m) => { m[0].signatures = [m[0].signatures[0], m[0].signatures[0]]; }, 'Unexpected signature set'],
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
    const validCandJson = JSON.stringify(validCandidate);
    const validRecJson = JSON.stringify([makeRecord('passed', 'pass')]);
    await writeFile(candPath, validCandJson);
    await writeFile(recPath, validRecJson);

    // 1. Valid candidate + passing record MUST stay pending (exitCode 1, never passed/promoted without trusted library verifyReview)!
    const pendingRes = await acceptanceReport(candPath, recPath);
    assert.equal(pendingRes.exitCode, 1, `${tag}: scope-only report returns exitCode 1 (pending)`);
    assert.equal(pendingRes.report.ok, true, `${tag}: scope-only report ok=true`);
    assert.equal(pendingRes.report.value.decision, 'pending', `${tag}: decision remains pending without verifyReview`);
    assert.equal(pendingRes.report.value.scopeOnly, true, `${tag}: scopeOnly=true`);
    assert.equal(pendingRes.report.value.releaseEnabled, false, `${tag}: releaseEnabled=false`);
    assert.equal(pendingRes.report.value.promotionAllowed, false, `${tag}: promotionAllowed=false`);

    // Odd escaped-quote parity (single escaped quote) followed by >16 '[' chars inside a JSON string MUST NOT trip checkJsonStructure depth limit (INVALID_INPUT from schema, NOT LIMIT_EXCEEDED; kills M9.1)!
    const escapedCandPath = join(base, 'candidate-escaped.json');
    const escapedCandidate = {
      ...validCandidate,
      contributors: { designers: ['alice"' + '['.repeat(20)], implementers: ['bob'] },
    };
    await writeFile(escapedCandPath, JSON.stringify(escapedCandidate));
    assert.deepEqual(
      await acceptanceReport(escapedCandPath, recPath),
      { report: { ok: false, error: { code: 'INVALID_INPUT' } }, exitCode: 2 },
      `${tag}: single escaped quote + 20 brackets inside string pass structure check (schema INVALID_INPUT, not LIMIT_EXCEEDED)`,
    );

    // Failing record -> decision='failed', exitCode 1!
    const failRecPath = join(base, 'records-fail.json');
    await writeFile(failRecPath, JSON.stringify([makeRecord('failed', 'fail')]));
    const failedRes = await acceptanceReport(candPath, failRecPath);
    assert.equal(failedRes.exitCode, 1, `${tag}: failed record returns exitCode 1`);
    assert.equal(failedRes.report.value.decision, 'failed', `${tag}: failed record produces decision=failed`);

    // 2. Unshadowed duplicate keys in OTHERWISE 100% VALID candidate & records JSON (kills C2: M9.2 & H8: M9.8)!
    const dupValidCandPath = join(base, 'dup-valid-cand.json');
    await writeFile(dupValidCandPath, '{"format":"p2p-offramp/acceptance-candidate/v1",' + validCandJson.slice(1));
    assert.deepEqual(await acceptanceReport(dupValidCandPath, recPath), { report: { ok: false, error: { code: 'INVALID_INPUT' } }, exitCode: 2 }, `${tag}: literal duplicate key in valid candidate refused with INVALID_INPUT`);

    const escDupValidCandPath = join(base, 'esc-dup-valid-cand.json');
    await writeFile(escDupValidCandPath, '{"\\u0066ormat":"p2p-offramp/acceptance-candidate/v1",' + validCandJson.slice(1));
    assert.deepEqual(await acceptanceReport(escDupValidCandPath, recPath), { report: { ok: false, error: { code: 'INVALID_INPUT' } }, exitCode: 2 }, `${tag}: unicode-escaped duplicate key in valid candidate refused with INVALID_INPUT`);

    const dupValidRecPath = join(base, 'dup-valid-rec.json');
    await writeFile(dupValidRecPath, '[{"id":"REC-1",' + validRecJson.slice(2));
    assert.deepEqual(await acceptanceReport(candPath, dupValidRecPath), { report: { ok: false, error: { code: 'INVALID_INPUT' } }, exitCode: 2 }, `${tag}: duplicate key in valid recordsPath refused via jsonFile`);

    // Unshadowed fatal UTF-8: invalid 0xff byte inside a depth-17 JSON fails fatal TextDecoder with INVALID_INPUT before checkJsonStructure would return LIMIT_EXCEEDED (kills M9.11)!
    const badUtf8Depth17Path = join(base, 'bad-utf8-depth17.json');
    await writeFile(
      badUtf8Depth17Path,
      Buffer.concat([Buffer.from('['.repeat(17) + '"', 'utf8'), Buffer.from([0xff]), Buffer.from('"' + ']'.repeat(17), 'utf8')]),
    );
    assert.deepEqual(await acceptanceReport(badUtf8Depth17Path, recPath), { report: { ok: false, error: { code: 'INVALID_INPUT' } }, exitCode: 2 }, `${tag}: invalid UTF-8 fails fatal TextDecoder with INVALID_INPUT before depth-17 LIMIT_EXCEEDED`);

    const deep17Path = join(base, 'deep17.json');
    await writeFile(deep17Path, '['.repeat(17) + ']'.repeat(17));
    assert.deepEqual(await acceptanceReport(deep17Path, recPath), { report: { ok: false, error: { code: 'LIMIT_EXCEEDED' } }, exitCode: 2 }, `${tag}: depth 17 candidate refused with LIMIT_EXCEEDED`);
    assert.deepEqual(await acceptanceReport(candPath, deep17Path), { report: { ok: false, error: { code: 'LIMIT_EXCEEDED' } }, exitCode: 2 }, `${tag}: depth 17 recordsPath refused via jsonFile with LIMIT_EXCEEDED`);

    const deep16Path = join(base, 'deep16.json');
    await writeFile(deep16Path, '['.repeat(16) + ']'.repeat(16));
    assert.deepEqual(await acceptanceReport(deep16Path, recPath), { report: { ok: false, error: { code: 'INVALID_INPUT' } }, exitCode: 2 }, `${tag}: depth 16 passes depth guard and fails schema as INVALID_INPUT`);

    const over4mPath = join(base, 'over4m.json');
    await writeFile(over4mPath, '');
    await truncate(over4mPath, 4 * 1024 * 1024 + 1);
    assert.deepEqual(await acceptanceReport(over4mPath, recPath), { report: { ok: false, error: { code: 'LIMIT_EXCEEDED' } }, exitCode: 2 }, `${tag}: >4MiB input refused with LIMIT_EXCEEDED`);

    const symCandPath = join(base, 'sym-cand.json');
    const symRecPath = join(base, 'sym-rec.json');
    await symlink(candPath, symCandPath);
    await symlink(recPath, symRecPath);
    assert.deepEqual(await acceptanceReport(symCandPath, recPath), { report: { ok: false, error: { code: 'INVALID_INPUT' } }, exitCode: 2 }, `${tag}: symlinked candidate refused with INVALID_INPUT`);
    assert.deepEqual(await acceptanceReport(candPath, symRecPath), { report: { ok: false, error: { code: 'INVALID_INPUT' } }, exitCode: 2 }, `${tag}: symlinked recordsPath refused via jsonFile with INVALID_INPUT`);
    assert.deepEqual(await acceptanceReport(base, recPath), { report: { ok: false, error: { code: 'INVALID_INPUT' } }, exitCode: 2 }, `${tag}: directory input refused with INVALID_INPUT`);

    // 3. CLI isMain checks (too few AND too many args killing M9.9)!
    const cliAcc = resolve(ROOT, 'scripts/acceptance-report.mjs');
    for (const [label, extraArgs] of [['too-few', [candPath]], ['too-many', [candPath, recPath, recPath]]]) {
      const cBadArgs = spawnSync(process.execPath, ['--import', TSX_IMPORT, cliAcc, ...extraArgs], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
      assert.equal(cBadArgs.status, 2, `${tag} cliArgs=${label}: CLI wrong arg count exits 2`);
      assert.deepEqual(JSON.parse(cBadArgs.stdout), { ok: false, error: { code: 'INVALID_INPUT' } }, `${tag} cliArgs=${label}: CLI wrong arg count prints INVALID_INPUT`);
    }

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

  // 1. extractRelativeSpecifiers strips comments without mangling string literals or backslash-escaped quotes (kills M10.3)!
  const sampleSrc = [
    '// import "./commented-line.ts";',
    '/* import "./commented-block.ts"; */',
    'import { a } from "./real-a.ts";',
    'import "node:crypto";',
    'import "./side-effect.mjs";',
    'export * from "../shared/mod.ts";',
    'const x = "https://example.invalid/*not-a-comment*/";',
    'const q = "a\\" /*"; import "./after-escaped-quote.ts"; const tail = "*/";',
    'const lazy = () => import("./dynamic-chunk.ts");',
  ].join('\n');
  assert.deepEqual(
    extractRelativeSpecifiers(sampleSrc),
    ['./real-a.ts', '../shared/mod.ts', './side-effect.mjs', './after-escaped-quote.ts', './dynamic-chunk.ts'],
    `${tag}: extractRelativeSpecifiers handles escaped quotes and extracts static, re-export, side-effect, and dynamic relative specifiers only`,
  );

  // 2. D8 classifyPathTier & classifyChangesTier exhaustive security-tier matrix (kills M10.1, M10.11)!
  for (const [path, expectedTier] of [
    ['contracts/evm/src/BasicEscrow.sol', 'Tier C'],
    ['./contracts/evm/src/BasicEscrow.sol', 'Tier C'],
    ['packages/escrow-evm/src/index.ts', 'Tier C'],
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
    ['./docs/OPERATOR.md', 'Tier A'],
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
    const outsideSpecDir = join(base, 'outside-specs');
    await writeFile(outsideFile, 'export const outside = 1;\n');
    await writeTree(outsideSpecDir, { 'spec-leak.md': '# Leaked Symlink Spec\n' });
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
    await symlink(join(outsideSpecDir, 'spec-leak.md'), join(ws, '01_protocol/spec-leak.md'));
    await symlink(outsideSpecDir, join(ws, '01_protocol/sym-dir'));
    initGitRepo(ws);
    const c1 = commitAll(ws, 'initial workspace');
    await writeFile(join(ws, 'packages/domain/src/tx-lifecycle.ts'), 'export const TX = 2;\n');
    const c2 = commitAll(ws, 'touch tx-lifecycle', '2027-01-01T00:01:00Z');
    // Commit c3: git mv Tier C file to Tier A docs/ path -> --no-renames preserves Tier C source path (kills M10.15)!
    gitRun(ws, ['mv', 'packages/domain/src/tx-lifecycle.ts', 'docs/moved-tx.md'], '2027-01-01T00:02:00Z');
    const c3 = commitAll(ws, 'move tx-lifecycle to docs', '2027-01-01T00:02:00Z');
    // Commit c4: restore tx-lifecycle AND edit wallet/src/escrow.ts together -> affectedPackages excludes wallet from reverseDependentPackages (kills M10.17)!
    await writeFile(join(ws, 'packages/domain/src/tx-lifecycle.ts'), 'export const TX = 3;\n');
    await writeFile(join(ws, 'packages/wallet/src/escrow.ts'), 'export const E = 2;\n');
    const c4 = commitAll(ws, 'edit domain and wallet together', '2027-01-01T00:03:00Z');
    // Real git refs that pass git rev-parse --verify but MUST be refused by validateGitRefSyntax (kills M10.13)!
    const realLongBranch = 'b'.repeat(129);
    gitRun(ws, ['branch', realLongBranch, c4]);
    gitRun(ws, ['tag', 'tag$bad', c4]);
    await writeFile(join(ws, 'docs/untracked.md'), '# untracked\n');

    // scanWorkspaceDeps & getDeps (including transitiveReverseDeps killing M10.5 & error messages killing M4)!
    const graph = scanWorkspaceDeps(ws);
    assert.deepEqual(graph.packages.get('wallet').directDeps, ['domain'], `${tag}: wallet depends on domain`);
    assert.deepEqual(graph.packages.get('domain').reverseDeps, ['wallet'], `${tag}: domain reverse-dep includes wallet`);
    assert.deepEqual(graph.appDeps, ['wallet'], `${tag}: apps/web depends on wallet`);

    const walletDeps = getDeps(ws, 'packages/wallet/');
    assert.deepEqual(walletDeps.transitiveDeps, ['domain', 'schemas'], `${tag}: wallet transitiveDeps resolves domain + schemas`);
    assert.deepEqual(walletDeps.appConsumers, ['apps/web/src/ui'], `${tag}: wallet appConsumers includes apps/web/src/ui`);
    const schemasDeps = getDeps(ws, 'schemas');
    assert.deepEqual(schemasDeps.transitiveReverseDeps, ['domain', 'wallet'], `${tag}: schemas transitiveReverseDeps resolves domain + wallet (kills M10.5)`);
    const webDeps = getDeps(ws, 'web');
    assert.deepEqual(webDeps.transitiveDeps, ['domain', 'schemas', 'wallet'], `${tag}: web alias transitiveDeps resolves full chain`);
    assert.throws(() => getDeps(ws, ''), err => err.exitCode === 2 && err.message.includes('deps requires'), `${tag}: empty deps target exits 2 with message`);
    assert.throws(() => getDeps(ws, 'nonexistent'), err => err.exitCode === 1 && err.message.includes('Unknown package "nonexistent"'), `${tag}: unknown deps package exits 1 with message`);

    // getSummary & formatSummary (verifies walkFiles skips symlinked specs/dirs killing M10.2)!
    const sum = getSummary(ws);
    assert.equal(sum.counts.packagesTotal, 4, `${tag}: summary counts 4 packages`);
    assert.equal(sum.counts.packagesCore, 3, `${tag}: summary counts 3 core packages`);
    assert.equal(sum.counts.packagesOptionalD7, 1, `${tag}: summary counts 1 D7 optional package`);
    assert.equal(sum.counts.specs, 1, `${tag}: summary counts 1 real spec and excludes symlinked spec file & dir (kills M10.2)`);
    assert.equal(formatSummary(sum).includes('pbt-fixture-repo'), true, `${tag}: formatSummary includes repo name`);

    // findFeature & formatFeature (archive excluded, symlinks skipped, FEATURE_ALIASES active killing M10.6)!
    const feat = findFeature(ws, 'escrow', { limit: 10 });
    assert.equal(feat.specs.some(s => s.path === '01_protocol/spec-escrow.md' && s.title === 'Escrow Protocol Spec'), true, `${tag}: findFeature finds spec and heading`);
    assert.equal(feat.docs.some(d => d.path === 'docs/escrow-guide.md'), true, `${tag}: findFeature finds active doc`);
    assert.equal(feat.docs.some(d => d.path.includes('archive/')), false, `${tag}: findFeature excludes docs/archive/`);
    assert.equal(findFeature(ws, 'leak').specs.length, 0, `${tag}: findFeature ignores symlinked spec outside repo`);
    const d7Feat = findFeature(ws, 'd7', { limit: 10 });
    assert.equal(d7Feat.packages.some(p => p.package === 'stealth'), true, `${tag}: findFeature expands FEATURE_ALIASES ("d7" -> "stealth", kills M10.6)`);
    assert.equal(formatFeature(feat).includes('# Feature lookup: "escrow"'), true, `${tag}: formatFeature renders header`);
    assert.throws(() => findFeature(ws, '   '), err => err.exitCode === 2 && err.message.includes('feature requires a search query'), `${tag}: blank feature query exits 2 with message`);

    // findTests & formatTests + unshadowed path containment / symlink escape / '.' refusals (kills M10.7, M10.9, M4)!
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

    for (const [label, badTarget, expectedExit, expectedMsg] of [
      ['empty', '', 2, 'tests requires a file path or package name'],
      ['absolute-posix', '/etc/passwd', 2, 'Path must be relative to repository root'],
      ['absolute-win', 'C:\\Windows\\win.ini', 2, 'Path must be relative to repository root'],
      ['dot-root', '.', 2, 'Path escapes repository root:'],
      ['parent-escape-existing', '../outside.ts', 2, 'Path escapes repository root:'],
      ['parent-escape-nonexistent', '../nonexistent-outside.ts', 2, 'Path escapes repository root:'],
      ['symlink-escape', 'packages/domain/src/escape.ts', 2, 'Path escapes repository root via symlink:'],
      ['missing-path', 'packages/domain/src/missing.ts', 1, 'Path or package not found:'],
      ['unknown-pkg-prefix', 'packages/nope', 1, 'Unknown package "packages/nope"'],
    ]) {
      assert.throws(
        () => findTests(ws, badTarget),
        err => err.exitCode === expectedExit && err.message.includes(expectedMsg),
        `${tag} findTestsBad=${label}: exits ${expectedExit} with "${expectedMsg}"`,
      );
    }

    // analyzeChanged: single-ref, A..B range, --no-renames Tier C preservation (M10.15), affectedPackages exclusion (M10.17), unshadowed git ref checks (M10.13, M10.14)!
    const headDiff = analyzeChanged(ws, 'HEAD');
    assert.deepEqual(headDiff.changedFiles, ['docs/untracked.md'], `${tag}: single-ref diff includes untracked file`);
    assert.equal(headDiff.d8Tier, 'Tier A', `${tag}: untracked doc classifies Tier A`);

    const rangeDiff = analyzeChanged(ws, `${c1}..${c2}`);
    assert.deepEqual(rangeDiff.changedFiles, ['packages/domain/src/tx-lifecycle.ts'], `${tag}: A..B range excludes untracked files`);
    assert.equal(rangeDiff.d8Tier, 'Tier C', `${tag}: tx-lifecycle range classifies Tier C`);
    assert.deepEqual(rangeDiff.reverseDependentPackages, ['wallet'], `${tag}: range diff reports reverseDependentPackages`);
    assert.equal(formatChanged(rangeDiff).includes('D8 Tier hint: Tier C'), true, `${tag}: formatChanged renders Tier C hint`);

    // git mv Tier C -> Tier A MUST retain Tier C source path via --no-renames (kills M10.15)!
    const renameDiff = analyzeChanged(ws, `${c2}..${c3}`);
    assert.equal(renameDiff.changedFiles.includes('packages/domain/src/tx-lifecycle.ts'), true, `${tag}: --no-renames retains Tier C source path on rename`);
    assert.equal(renameDiff.changedFiles.includes('docs/moved-tx.md'), true, `${tag}: --no-renames also includes destination path`);
    assert.equal(renameDiff.d8Tier, 'Tier C', `${tag}: renaming Tier C file to Tier A docs/ preserves Tier C classification`);

    // Editing domain + wallet together MUST remove wallet from reverseDependentPackages (kills M10.17)!
    const bothPkgDiff = analyzeChanged(ws, `${c3}..${c4}`);
    assert.deepEqual(bothPkgDiff.affectedPackages, ['domain', 'wallet'], `${tag}: both domain and wallet recorded in affectedPackages`);
    assert.deepEqual(bothPkgDiff.reverseDependentPackages, [], `${tag}: affectedPackages excluded from reverseDependentPackages (kills M10.17)`);

    // Real commit refs that fail ONLY validateGitRefSyntax (M10.13) or verifyGitDiffTarget range-parts (M10.14)!
    for (const [label, badRef] of [
      ['empty', ''],
      ['leading-dash', '-exec'],
      ['real-129-char-branch', realLongBranch],
      ['real-dollar-tag', 'tag$bad'],
      ['real-triple-range', `${c1}..${c2}..${c2}`],
      ['real-mixed-range', `${c1}...${c2}..${c2}`],
      ['real-trailing-dots', `${c1}..`],
      ['real-leading-dots', `..${c2}`],
      ['nonexistent-ref', 'nonexistent-ref-xyz'],
    ]) {
      assert.throws(
        () => analyzeChanged(ws, badRef),
        err => err.exitCode === 2 && err.message.includes('Invalid git ref'),
        `${tag} badRef=${label}: exits 2 with "Invalid git ref"`,
      );
    }

    // parseCliArgs, runCli (text AND --json modes killing M10.18, M10.19) & CLI isMain!
    assert.equal(usageText().includes('repo-nav.mjs'), true, `${tag}: usageText includes script name`);
    assert.equal(parseCliArgs(['summary', '--json', '--root', ws]).json, true, `${tag}: parseCliArgs parses --json & --root`);
    assert.equal(parseCliArgs(['--root=' + ws, 'summary']).root, ws, `${tag}: parseCliArgs parses --root=`);
    for (const [badArgv, expectedMsg] of [
      [['--root'], '--root requires a directory path'],
      [['--root='], '--root requires a directory path'],
      [['--unknown-opt'], 'Unknown option: --unknown-opt'],
    ]) {
      assert.throws(
        () => parseCliArgs(badArgv),
        err => err.exitCode === 2 && err.message.includes(expectedMsg),
        `${tag} parseCliBad=${badArgv.join(' ')}: exits 2 with "${expectedMsg}"`,
      );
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
    const rUnknownJson = collectIo();
    assert.equal(runCli(['bogus', '--json', '--root', ws], rUnknownJson.io), 2, `${tag}: runCli --json unknown command exits 2`);
    assert.equal(JSON.parse(rUnknownJson.out.join('')).ok, false, `${tag}: runCli --json error emits JSON ok:false`);

    // Non-JSON text mode stdout (M10.18) and stderr (M10.19)!
    const rTextSummary = collectIo();
    assert.equal(runCli(['summary', '--root', ws], rTextSummary.io), 0, `${tag}: runCli text summary exits 0`);
    assert.equal(rTextSummary.out.join('').startsWith('# pbt-fixture-repo — Compact Repo Summary'), true, `${tag}: runCli text mode outputs formatted text (kills M10.18)`);
    assert.equal(rTextSummary.err.length, 0, `${tag}: runCli text summary writes nothing to stderr`);

    const rTextErr = collectIo();
    assert.equal(runCli(['bogus', '--root', ws], rTextErr.io), 2, `${tag}: runCli text unknown command exits 2`);
    assert.equal(rTextErr.err.join('').startsWith('Error: Unknown command "bogus"'), true, `${tag}: runCli text error writes Error: message to stderr (kills M10.19)`);
    assert.equal(rTextErr.out.length, 0, `${tag}: runCli text error writes nothing to stdout`);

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

  // 2. Self-contained offline node_modules fixture wrapping pinned @noble/hashes + @noble/curves (kills H10: M11.4, M11.7, M11.10)!
  await withTempDir('pbt-g16-vec-', async base => {
    const nm = join(base, 'node_modules');
    const nobleHashes = resolve(ROOT, 'node_modules/@noble/hashes/sha3.js');
    const nobleSecp = resolve(ROOT, 'node_modules/@noble/curves/secp256k1.js');

    const jsSha3Source = [
      `const { keccak_256 } = require(${JSON.stringify(nobleHashes)});`,
      'module.exports = { keccak_256: input => Buffer.from(keccak_256(Buffer.isBuffer(input) ? input : Buffer.from(input))).toString("hex") };',
      '',
    ].join('\n');

    const makeEllipticSource = ({ badRecParam = false, badVerify = false, badRecover = false } = {}) => [
      `const { secp256k1 } = require(${JSON.stringify(nobleSecp)});`,
      'const wrapBn = bi => ({ toString: (radix, pad = 0) => bi.toString(radix).padStart(pad, "0") });',
      'class EC {',
      '  keyFromPrivate(hex) {',
      '    const priv = Buffer.from(hex, "hex");',
      '    const pubHex = Buffer.from(secp256k1.getPublicKey(priv, false)).toString("hex");',
      '    return {',
      '      _pubHex: pubHex,',
      '      getPublic: () => pubHex,',
      '      sign: (msgHex, opts) => {',
      '        if (opts?.canonical !== true) throw new Error("CANONICAL_FLAG_REQUIRED");',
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
      `    if (${badRecover ? 'true' : 'false'}) return { encode: () => "04" + "00".repeat(64) };`,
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
      badRecover = false,
    } = {}) => {
      const ellipticSrc = makeEllipticSource({ badRecParam, badVerify, badRecover });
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
      return ellipticSrc;
    };

    const validEllipticSrc = await writeOracleFixture();
    const okRun = spawnSync(process.execPath, [scriptPath, nm], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    assert.equal(okRun.status, 0, `${tag}: g16_evm_independent exits 0 on valid oracle node_modules: ${okRun.stderr}`);
    const out = JSON.parse(okRun.stdout);
    assert.equal(out.version, 1, `${tag}: emitted version is 1`);
    assert.equal(out.provenance.sourcePackageLockSha256, sha256Hex(await readFile(join(base, 'package-lock.json'))), `${tag}: provenance binds package-lock.json sha256`);
    assert.deepEqual(
      out.provenance.providers,
      [
        {
          name: 'js-sha3',
          version: '0.8.0',
          license: 'MIT',
          sourceFile: 'src/sha3.js',
          sourceSha256: sha256Hex(jsSha3Source),
          lockedIntegrity: 'sha512-pbt-js-sha3',
        },
        {
          name: 'elliptic',
          version: '6.6.1',
          license: 'MIT',
          sourceFile: 'lib/elliptic/ec/index.js',
          sourceSha256: sha256Hex(validEllipticSrc),
          lockedIntegrity: 'sha512-pbt-elliptic',
        },
      ],
      `${tag}: provenance records exact provider metadata, sourceSha256 and lockedIntegrity (kills M11.4)`,
    );
    assert.deepEqual(out.vectors, committedVectors.vectors, `${tag}: all 6 generated EIP-712 + ECDSA vectors match committed g16-evm-independent.json bit-for-bit`);

    // Refusal matrix: wrong version, wrong license, invalid recoveryParam, failed verify & failed recoverPubKey self-check (kills M11.10)!
    for (const [label, opts, expectedMsg] of [
      ['bad-sha3-version', { sha3Version: '0.8.1' }, 'Unexpected offline oracle package.'],
      ['bad-elliptic-license', { ellipticLicense: 'Apache-2.0' }, 'Unexpected offline oracle package.'],
      ['bad-recovery-param', { badRecParam: true }, 'Unexpected recovery identifier.'],
      ['self-check-verify-false', { badVerify: true }, 'Oracle signature self-check failed.'],
      ['self-check-recover-mismatch', { badRecover: true }, 'Oracle signature self-check failed.'],
    ]) {
      await writeOracleFixture(opts);
      const badRun = spawnSync(process.execPath, [scriptPath, nm], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
      assert.notEqual(badRun.status, 0, `${tag} oracleBad=${label}: exits non-zero`);
      assert.equal(badRun.stderr.includes(expectedMsg), true, `${tag} oracleBad=${label}: stderr includes "${expectedMsg}"`);
    }
  });
});
