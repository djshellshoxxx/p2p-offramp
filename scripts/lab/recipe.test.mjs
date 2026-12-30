import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fsPromises, { mkdtemp, mkdir, writeFile, symlink, rm, readFile, rename, readdir, stat } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scheduler } from 'node:timers/promises';
import { cleanLabEnvironment, digestFiles, validatePortPolicy, IMAGE_DIGEST, sha256 } from './recipe.mjs';
import { LAB_COMMANDS, runLab } from './run.mjs';
import { runLabCommand } from './command.mjs';

test('lab never inherits wallet/RPC/publication credentials or ambient compiler recipe', () => {
  const safe = cleanLabEnvironment({ PATH: '/bin', HOME: '/tmp/test', SEPOLIA_RPC_URL: 'secret', PRIVATE_KEY: 'secret', GITHUB_TOKEN: 'secret', FOUNDRY_PROFILE: 'evil', FOUNDRY_CONFIG: 'evil', FOUNDRY_OFFLINE: 'false' });
  assert.deepEqual(safe, { PATH: '/bin', HOME: '/tmp/test', FOUNDRY_OFFLINE: 'true' });
});
test('lab permits only private frontend forwarding and no inferred native RPC forwarding', async () => {
  const config = JSON.parse(await readFile(new URL('../../.devcontainer/devcontainer.json', import.meta.url), 'utf8'));
  assert.doesNotThrow(() => validatePortPolicy(config));
  assert.throws(() => validatePortPolicy({ ...config, forwardPorts: [3000, 8545] }), /PORT_EXPOSURE/);
  assert.throws(() => validatePortPolicy({ ...config, portsAttributes: { 3000: { visibility: 'private' } } }), /PORT_EXPOSURE/);
  const docker = await readFile(new URL('../../.devcontainer/Dockerfile', import.meta.url), 'utf8');
  assert.ok(docker.includes('@' + IMAGE_DIGEST));
  assert.ok(docker.includes('USER node'));
  for (const commands of Object.values(LAB_COMMANDS)) assert.ok(commands.every(([cmd, args]) => cmd === 'npm' && !args.some(value => /deploy|publish|sepolia:trade/.test(value))));
  await assert.rejects(runLab({ root: '/absent', mode: 'production' }), /LAB_UNSUPPORTED/);
});
test('devcontainer explicitly selects a stable frontend supporting remote checksums', async () => {
  const docker = await readFile(new URL('../../.devcontainer/Dockerfile', import.meta.url), 'utf8');
  assert.equal(docker.split(/\r?\n/, 1)[0], '# syntax=docker/dockerfile:1.6.0');
  const adds = docker.split(/\r?\n/).filter(line => line.startsWith('ADD '));
  assert.deepEqual(adds, [
    'ADD --checksum=sha256:73640b01bd9ed29fdb4965085099371f8cf0dbbec3e2086cf54564efc4dcfe88 https://github.com/foundry-rs/foundry/releases/download/v1.5.1/foundry_v1.5.1_linux_amd64.tar.gz /tmp/p2p-foundry.tar.gz',
    'ADD --checksum=sha256:f3e987dc6ecebd4bd350c48edcbc320b46cf9e3109bd3fc3d88f1acaf4c428f7 https://github.com/ethereum/solidity/releases/download/v0.8.30/solc-static-linux /opt/p2p-lab/bin/solc-0.8.30',
  ]);
});
const STUB_RECIPE = Object.freeze({ version: 1, sourceCommit: 'a'.repeat(40), sourceDirty: false, chainIds: [31337] });
// Deterministic per-command logs, so a later run that rewrote an earlier run's file would change its hash.
const stubCommand = (failAt = 0) => {
  let calls = 0;
  return async (command, args) => {
    const log = Buffer.from(`${command} ${args.join(' ')}\n`); const exitCode = ++calls === failAt ? 1 : 0;
    return { command: [command, ...args], exitCode, exitSignal: null, logSha256: sha256(log), log, bounded: true,
      timedOut: false, cancelled: false };
  };
};
const labRun = (output, mode, runCommand) =>
  runLab({ root: output, mode, output, env: {}, createRecipe: async () => STUB_RECIPE, runCommand });
const runEvidence = async directory => {
  const run = JSON.parse(await readFile(join(directory, 'run.json'), 'utf8'));
  for (const { report, logSha256 } of run.results) {
    assert.equal(sha256(await readFile(join(directory, report))), logSha256, `${report} must keep its recorded log`);
  }
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'recipe.json'), 'utf8')), STUB_RECIPE);
  return { run, files: (await readdir(directory)).sort() };
};
const runDirectories = async output => {
  const entries = (await readdir(output)).sort(); const found = `found ${entries.join(', ')}`;
  assert.equal(entries.length, 2, `expected exactly one directory per run, ${found}`);
  const foundation = entries.find(name => name.startsWith('foundation-'));
  const journey = entries.find(name => name.startsWith('journey-'));
  assert.ok(foundation && journey && foundation !== journey, `expected foundation-* and journey-*, ${found}`);
  for (const name of entries) assert.equal((await stat(join(output, name))).mode & 0o777, 0o700);
  return { foundation: join(output, foundation), journey: join(output, journey) };
};
const logs = count => Array.from({ length: count }, (_, index) => `command-${index + 1}.log`);
test('lab runs never overwrite earlier evidence', async t => {
  const output = await mkdtemp(join(tmpdir(), 'p2p-lab-runs-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const first = await labRun(output, 'foundation', stubCommand());
  const second = await labRun(output, 'journey', stubCommand());
  const directories = await runDirectories(output);
  assert.equal(first.output, directories.foundation); assert.equal(second.output, directories.journey);
  const foundation = await runEvidence(directories.foundation);
  assert.equal(foundation.run.mode, 'foundation'); assert.equal(foundation.run.results.length, 5);
  assert.deepEqual(foundation.files, [...logs(5), 'recipe.json', 'run.json']);
  const journey = await runEvidence(directories.journey);
  assert.equal(journey.run.mode, 'journey'); assert.equal(journey.run.results.length, 4);
  assert.deepEqual(journey.files, [...logs(4), 'recipe.json', 'run.json']);
});
test('a failed lab run keeps its evidence when a later run follows', async t => {
  const output = await mkdtemp(join(tmpdir(), 'p2p-lab-failed-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  await assert.rejects(labRun(output, 'foundation', stubCommand(2)), /LAB_COMMAND_FAILED/);
  await labRun(output, 'journey', stubCommand());
  const directories = await runDirectories(output);
  const failed = await runEvidence(directories.foundation);
  assert.equal(failed.run.mode, 'foundation');
  assert.deepEqual(failed.run.results.map(result => result.exitCode), [0, 1]);
  assert.deepEqual(failed.files, [...logs(2), 'recipe.json', 'run.json']);
  assert.equal((await runEvidence(directories.journey)).run.results.length, 4);
});
test('recipe digests bind actual bytes and reject traversal and symlink parents', async t => {
  const root = await mkdtemp(join(tmpdir(), 'p2p-lab-recipe-')); t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'a')); await writeFile(join(root, 'a/file'), 'one');
  const before = await digestFiles(root, ['a/file']);
  await writeFile(join(root, 'a/file'), 'two'); assert.notEqual(await digestFiles(root, ['a/file']), before);
  await symlink(join(root, 'a'), join(root, 'link'));
  await assert.rejects(digestFiles(root, ['link/file']), /LAB_PATH_INVALID/);
  await assert.rejects(digestFiles(root, ['a/../a/file']), /LAB_PATH_INVALID/);
  await assert.rejects(digestFiles(root, ['/etc/passwd']), /LAB_PATH_INVALID/);
});
test('lab subprocess bounds logs, timeout and cancellation without a shell', async () => {
  const options = { root: process.cwd(), env: cleanLabEnvironment(process.env) };
  const noisy = await runLabCommand(process.execPath, ['-e', 'process.stdout.write("x".repeat(20000));setInterval(()=>{},1000)'], { ...options, maxBytes: 1024 });
  assert.equal(noisy.bounded, false); assert.ok(noisy.log.length <= 1024); assert.notEqual(noisy.exitCode, 0);
  const timed = await runLabCommand(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { ...options, timeoutMs: 100 });
  assert.equal(timed.timedOut, true);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(runLabCommand(process.execPath, [], { ...options, signal: controller.signal }), /LAB_CANCELLED/);
});
test('successful and terminated parents cannot leave their owned process group running', { timeout: 12000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'p2p-lab-descendants-')); const pids = [];
  const exited = async (pid, readStat = readFile) => {
    try {
      const stat = await readStat(`/proc/${pid}/stat`, 'utf8');
      const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
      return state === 'Z' || state === 'X';
    } catch (error) {
      // Linux can reap the task after proc open but before read, which reports ESRCH.
      if (error.code === 'ENOENT' || error.code === 'ESRCH') return true;
      throw error;
    }
  };
  t.after(async () => {
    for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
    await rm(directory, { recursive: true, force: true });
  });
  // Opening proc while alive, then reaping before read, deterministically exercises the
  // same disappearance between open/read that async readFile can encounter under CI.
  const native = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  const closed = new Promise(resolve => native.once('close', resolve)); let descriptor;
  try {
    await once(native, 'spawn'); assert.equal(await exited(native.pid), false, 'a live native process must not count as exited');
    descriptor = await fsPromises.open(`/proc/${native.pid}/stat`, 'r');
    assert.equal(native.kill('SIGKILL'), true); await closed;
    let disappeared;
    const readDepartedStat = async (path, encoding) => {
      assert.equal(path, `/proc/${native.pid}/stat`);
      try { return await descriptor.readFile(encoding); } catch (error) { disappeared = error; throw error; }
    };
    assert.equal(await exited(native.pid, readDepartedStat), true, 'a process reaped after proc open must count as exited');
    assert.equal(disappeared?.code, 'ESRCH'); assert.equal(disappeared?.syscall, 'read');
    for (const code of ['EACCES', 'EIO']) {
      const failure = Object.assign(new Error('unrelated proc read failure'), { code });
      await assert.rejects(exited(native.pid, async () => { throw failure; }), error => error === failure);
    }
  } finally { native.kill('SIGKILL'); await closed; await descriptor?.close(); }
  for (const hang of [false, true]) {
    const file = join(directory, hang ? 'timeout' : 'success'); const controller = new AbortController();
    const program = 'const {spawn}=require("node:child_process");const fs=require("node:fs");const c=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});c.unref();process.stdout.write(String(c.pid)+"\\n",()=>fs.writeFileSync(process.argv[1],String(c.pid)));if(process.argv[2]==="hang")setInterval(()=>{},1000);';
    // Keep the 150ms timeout, but arm its test clock after startup and PID output.
    // Native scheduler.wait and subprocess exit observation remain on the real clock.
    if (hang) t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = runLabCommand(process.execPath, ['-e', program, file, hang ? 'hang' : 'exit'], { root: process.cwd(), env: cleanLabEnvironment(process.env), signal: controller.signal, timeoutMs: hang ? 150 : 3000 });
    try {
      if (hang) {
        let readyPid;
        for (let i = 0; i < 40; i++) {
          try { readyPid = Number(await readFile(file, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
          if (Number.isSafeInteger(readyPid) && readyPid > 1) break;
          await scheduler.wait(25);
        }
        assert.ok(Number.isSafeInteger(readyPid) && readyPid > 1, 'timeout fixture must first publish its descendant PID');
        pids.push(readyPid); t.mock.timers.tick(150);
      }
      const result = await pending; assert.equal(result.timedOut, hang);
      const pid = Number(result.log.toString().trim()); assert.ok(Number.isSafeInteger(pid) && pid > 1); pids.push(pid);
      // SIGKILL delivery is asynchronous; observe native exit, including pending reap.
      for (let i = 0; i < 40 && !await exited(pid); i++) await scheduler.wait(25);
      assert.equal(await exited(pid), true, 'descendant must have exited, even if not yet reaped');
    } finally {
      controller.abort(); if (hang) t.mock.timers.tick(2000);
      await pending; if (hang) t.mock.timers.reset();
    }
  }
});
test('a file swapped for a symlink after metadata inspection is never hashed', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'p2p-lab-race-')); t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'root'); await mkdir(root); const file = join(root, 'file');
  await writeFile(file, 'inside'); const outside = join(temp, 'outside'); await writeFile(outside, 'outside');
  const original = fsPromises.lstat; let calls = 0;
  try {
    fsPromises.lstat = async (...args) => {
      const stat = await original(...args);
      if (args[0] === file && ++calls === 2) { await rename(file, join(root, 'old')); await symlink(outside, file); }
      return stat;
    };
    syncBuiltinESMExports();
    await assert.rejects(digestFiles(root, ['file'])); assert.equal(calls, 2);
  } finally { fsPromises.lstat = original; syncBuiltinESMExports(); }
});

test('validatePortPolicy and cleanLabEnvironment reject malformed shapes, prototype inheritance, getters, NUL bytes, and extra ports', () => {
  for (const bad of [null, undefined, [], 'str', 42, {}]) {
    assert.throws(() => validatePortPolicy(bad), err => err.code === 'PORT_EXPOSURE');
  }
  const base = { forwardPorts: [3000], portsAttributes: { '3000': { label: 'preview' } }, otherPortsAttributes: { onAutoForward: 'ignore' } };
  assert.doesNotThrow(() => validatePortPolicy(base));
  assert.throws(() => validatePortPolicy({ ...base, portsAttributes: { '3000': {}, '8545': { visibility: 'public' } } }), err => err.code === 'PORT_EXPOSURE');
  const spoofForward = Object.assign([8545], { toJSON() { return [3000]; } });
  assert.throws(() => validatePortPolicy({ ...base, forwardPorts: spoofForward }), err => err.code === 'PORT_EXPOSURE');
  const inheritedVis = Object.create({ visibility: 'public' });
  assert.throws(() => validatePortPolicy({ ...base, portsAttributes: { '3000': inheritedVis } }), err => err.code === 'PORT_EXPOSURE');

  const proto = Object.prototype;
  let getterHits = 0;
  try {
    Object.defineProperty(proto, 'FOUNDRY_BIN', { configurable: true, writable: true, value: '/evil/bin' });
    Object.defineProperty(proto, '3000', { configurable: true, writable: true, value: {} });
    Object.defineProperty(proto, 'otherPortsAttributes', { configurable: true, writable: true, value: { onAutoForward: 'ignore' } });

    assert.throws(() => validatePortPolicy({ forwardPorts: [3000], portsAttributes: {} }), err => err.code === 'PORT_EXPOSURE');
    const getterEnv = { PATH: '/bin', HOME: '/tmp/home\0evil', FOUNDRY_SOLC: '' };
    Object.defineProperty(getterEnv, 'TMPDIR', { enumerable: true, get() { getterHits++; return '/tmp/getter'; } });
    const cleaned = cleanLabEnvironment(getterEnv);
    assert.deepEqual(cleaned, { PATH: '/bin', FOUNDRY_OFFLINE: 'true' });
    assert.equal(getterHits, 0);
  } finally {
    delete proto.FOUNDRY_BIN;
    delete proto['3000'];
    delete proto.otherPortsAttributes;
  }
});

test('digestFiles rejects dot segments, duplicate paths, symlink roots, and non-array path lists', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'p2p-lab-paths-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'root');
  await mkdir(join(root, 'a'), { recursive: true });
  await writeFile(join(root, 'a/file'), 'ok');
  const symRoot = join(temp, 'sym-root');
  await symlink(root, symRoot);

  await assert.rejects(digestFiles(root, ['./a/file']), err => err.code === 'LAB_PATH_INVALID');
  await assert.rejects(digestFiles(root, ['a/./file']), err => err.code === 'LAB_PATH_INVALID');
  await assert.rejects(digestFiles(root, ['a/file', 'a/file']), err => err.code === 'LAB_PATH_INVALID');
  await assert.rejects(digestFiles(symRoot, ['a/file']), err => err.code === 'LAB_PATH_INVALID');
  await assert.rejects(digestFiles(root, 'a/file'), err => err.code === 'LAB_PATH_INVALID');
});

test('runLabCommand validates bounds, command/args/NUL bytes, Proxy signals, and detaches args', async () => {
  const opts = { root: process.cwd(), env: cleanLabEnvironment(process.env) };
  for (const bad of [{ maxBytes: NaN }, { maxBytes: 0 }, { maxBytes: -1 }, { timeoutMs: NaN }, { timeoutMs: 0 }, { timeoutMs: -5 }]) {
    await assert.rejects(runLabCommand(process.execPath, ['-e', ''], { ...opts, ...bad }), /LAB_COMMAND_FAILED/);
  }
  await assert.rejects(runLabCommand('', [], opts), /LAB_COMMAND_FAILED/);
  await assert.rejects(runLabCommand(process.execPath, ['ok\0bad'], opts), /LAB_COMMAND_FAILED/);
  const realController = new AbortController();
  const proxySignal = new Proxy(realController.signal, {});
  await assert.rejects(runLabCommand(process.execPath, ['-e', ''], { ...opts, signal: proxySignal }), /LAB_COMMAND_FAILED/);

  const args = ['-e', 'process.stdout.write("hi")'];
  const pending = runLabCommand(process.execPath, args, opts);
  args.push('--mutated-after-call');
  const res = await pending;
  assert.deepEqual(res.command, [process.execPath, '-e', 'process.stdout.write("hi")']);
  assert.equal(Object.isFrozen(res), true);
});

test('runLab deeply freezes LAB_COMMANDS, rejects symlink output escapes, and CLI rejects trailing args', async t => {
  for (const list of Object.values(LAB_COMMANDS)) {
    assert.equal(Object.isFrozen(list), true);
    for (const [cmd, args] of list) {
      assert.equal(typeof cmd, 'string');
      assert.equal(Object.isFrozen(args), true);
    }
    for (const tuple of list) assert.equal(Object.isFrozen(tuple), true);
  }

  const temp = await mkdtemp(join(tmpdir(), 'p2p-lab-out-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'root');
  const outside = join(temp, 'outside');
  await mkdir(root);
  await mkdir(outside);
  const symOut = join(root, 'dist-lab');
  await symlink(outside, symOut);
  await assert.rejects(
    runLab({ root, mode: 'foundation', output: symOut, env: {}, createRecipe: async () => STUB_RECIPE, runCommand: stubCommand() }),
    err => err.code === 'LAB_PATH_INVALID',
  );
  await assert.rejects(
    runLab({ root, mode: 'foundation', output: join(symOut, 'nested'), env: {}, createRecipe: async () => STUB_RECIPE, runCommand: stubCommand() }),
    err => err.code === 'LAB_PATH_INVALID',
  );
  assert.deepEqual(await readdir(outside), []);

  const cli = await runLabCommand(process.execPath, [join(process.cwd(), 'scripts/lab/run.mjs'), 'foundation', '--extra'], { root: process.cwd(), env: cleanLabEnvironment(process.env) });
  assert.equal(cli.exitCode, 1);
  assert.match(cli.log.toString('utf8'), /LAB_UNSUPPORTED/);
});

test('lab hardening blocks H1-H7 and M1-M3 symlink escapes, TOCTOU swaps, Proxy/getter/env leaks, and forged AbortSignals', async t => {
  // H5, M3, L3, L5: otherPortsAttributes extra visibility, Proxy objects, non-enumerable own keys, Object.prototype setter
  const basePolicy = { forwardPorts: [3000], portsAttributes: { '3000': { label: 'preview' } }, otherPortsAttributes: { onAutoForward: 'ignore' } };
  assert.throws(() => validatePortPolicy({ ...basePolicy, otherPortsAttributes: { onAutoForward: 'ignore', visibility: 'public' } }), err => err.code === 'PORT_EXPOSURE');
  assert.throws(() => validatePortPolicy(new Proxy(basePolicy, {})), err => err.code === 'PORT_EXPOSURE');
  assert.throws(() => validatePortPolicy({ ...basePolicy, forwardPorts: new Proxy([3000], {}) }), err => err.code === 'PORT_EXPOSURE');
  const nonEnumPorts = {};
  Object.defineProperty(nonEnumPorts, '3000', { enumerable: false, value: {} });
  assert.throws(() => validatePortPolicy({ ...basePolicy, portsAttributes: nonEnumPorts }), err => err.code === 'PORT_EXPOSURE');
  assert.deepEqual(cleanLabEnvironment(new Proxy({ PATH: '/evil' }, {})), { FOUNDRY_OFFLINE: 'true' });

  // H3, L1, L4: trailing slash/dot symlink root rejected; valid '..foo' filename accepted; Proxy/getter paths rejected
  const temp = await mkdtemp(join(tmpdir(), 'p2p-lab-audit-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'root');
  const outside = join(temp, 'outside');
  await mkdir(root);
  await mkdir(join(outside, 'nested'), { recursive: true });
  await writeFile(join(root, '..ok'), 'dotdot-file');
  const symRoot = join(temp, 'sym-root');
  await symlink(root, symRoot);
  assert.match(await digestFiles(root, ['..ok']), /^[0-9a-f]{64}$/);
  await assert.rejects(digestFiles(`${symRoot}/`, ['..ok']), err => err.code === 'LAB_PATH_INVALID');
  await assert.rejects(digestFiles(`${symRoot}/.`, ['..ok']), err => err.code === 'LAB_PATH_INVALID');
  await assert.rejects(digestFiles(root, new Proxy(['..ok'], {})), err => err.code === 'LAB_PATH_INVALID');

  // H1: '..sym' inside-root symlink escape & outside-root ancestor symlink escape rejected; multi-segment new outside dir allowed
  await symlink(outside, join(root, '..sym'));
  await assert.rejects(
    runLab({ root, mode: 'foundation', output: join(root, '..sym/nested'), env: {}, createRecipe: async () => STUB_RECIPE, runCommand: stubCommand() }),
    err => err.code === 'LAB_PATH_INVALID',
  );
  const outSym = join(temp, 'out-sym');
  await symlink(outside, outSym);
  await assert.rejects(
    runLab({ root, mode: 'foundation', output: join(outSym, 'nested'), env: {}, createRecipe: async () => STUB_RECIPE, runCommand: stubCommand() }),
    err => err.code === 'LAB_PATH_INVALID',
  );
  await assert.rejects(
    runLab({ root, mode: 'foundation', output: join(outSym, 'nested/newchild'), env: {}, createRecipe: async () => STUB_RECIPE, runCommand: stubCommand() }),
    err => err.code === 'LAB_PATH_INVALID',
  );
  assert.deepEqual(await readdir(join(outside, 'nested')), []);
  const multiOut = join(temp, 'newA/newB');
  const multiRes = await runLab({ root, mode: 'foundation', output: multiOut, env: {}, createRecipe: async () => STUB_RECIPE, runCommand: stubCommand() });
  assert.equal(multiRes.passed, 5);

  // H2: TOCTOU output swap during createRecipe must fail LAB_PATH_INVALID without writing into outside
  const swapOut = join(root, 'swap-out');
  await assert.rejects(
    runLab({
      root, mode: 'foundation', output: swapOut, env: {},
      createRecipe: async () => {
        await rm(swapOut, { recursive: true, force: true });
        await symlink(outside, swapOut);
        return STUB_RECIPE;
      },
      runCommand: stubCommand(),
    }),
    err => err.code === 'LAB_PATH_INVALID',
  );
  assert.deepEqual((await readdir(outside)).filter(name => name.startsWith('foundation-')), []);

  // H6 & M2: runLabCommand rejects omitted/bad env, blocks Object.prototype env leak, rejects forged AbortSignal and getter options
  await assert.rejects(runLabCommand(process.execPath, ['-e', ''], { root: process.cwd() }), err => err.code === 'LAB_COMMAND_FAILED');
  await assert.rejects(runLabCommand(process.execPath, ['-e', ''], { root: process.cwd(), env: { A: 'x\0y' } }), err => err.code === 'LAB_COMMAND_FAILED');
  await assert.rejects(runLabCommand(process.execPath, ['-e', ''], { root: process.cwd(), env: {}, signal: Object.create(AbortSignal.prototype) }), err => err.code === 'LAB_COMMAND_FAILED');
  const fakeSig = Object.create(AbortSignal.prototype, {
    aborted: { value: false, enumerable: true },
    addEventListener: { value() {}, enumerable: true },
    removeEventListener: { value() {}, enumerable: true },
  });
  await assert.rejects(runLabCommand(process.execPath, ['-e', ''], { root: process.cwd(), env: {}, signal: fakeSig }), err => err.code === 'LAB_COMMAND_FAILED');
  const getterOpts = { env: {} };
  Object.defineProperty(getterOpts, 'root', { enumerable: true, get() { throw new Error('raw_boom'); } });
  await assert.rejects(runLabCommand(process.execPath, ['-e', ''], getterOpts), err => err.code === 'LAB_COMMAND_FAILED');

  const proto = Object.prototype;
  try {
    Object.defineProperty(proto, 'LAB_PROTO_LEAK', { configurable: true, enumerable: true, writable: true, value: 'LEAKED' });
    const envCheck = await runLabCommand(process.execPath, ['-e', 'process.stdout.write(process.env.LAB_PROTO_LEAK ?? "CLEAN")'], { root: process.cwd(), env: { PATH: process.env.PATH ?? '' } });
    assert.equal(envCheck.log.toString('utf8'), 'CLEAN');

    // H7: polluted Object.prototype.runCommand / createRecipe must NOT hijack runLab
    Object.defineProperty(proto, 'runCommand', { configurable: true, enumerable: true, writable: true, value: () => { throw new Error('HIJACKED'); } });
    Object.defineProperty(proto, 'createRecipe', { configurable: true, enumerable: true, writable: true, value: () => { throw new Error('HIJACKED'); } });
    const cancelled = new AbortController();
    cancelled.abort();
    await assert.rejects(
      runLab({ root, mode: 'foundation', output: join(temp, 'clean-out'), env: {}, signal: cancelled.signal, createRecipe: async () => STUB_RECIPE }),
      err => err.code === 'LAB_CANCELLED',
    );
    const getterRunOpts = { root, mode: 'foundation' };
    Object.defineProperty(getterRunOpts, 'output', { enumerable: true, get() { throw new Error('raw_getter'); } });
    await assert.rejects(runLab(getterRunOpts), err => err.code === 'LAB_UNSUPPORTED');
  } finally {
    delete proto.LAB_PROTO_LEAK;
    delete proto.runCommand;
    delete proto.createRecipe;
  }
});
