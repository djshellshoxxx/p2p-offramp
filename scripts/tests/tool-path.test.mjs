import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, relative } from 'node:path';
import { resolveTool } from '../lib/tool-path.mjs';

test('tools resolve only from absolute, non-world-writable PATH entries', async t => {
  const base = await mkdtemp(join(tmpdir(), 'p2p-tool-path-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const make = async (name, dirMode, fileMode) => {
    const directory = join(base, name);
    await mkdir(directory);
    await writeFile(join(directory, 'fixture-tool'), '#!/bin/sh\n');
    await chmod(join(directory, 'fixture-tool'), fileMode);
    await chmod(directory, dirMode);
    return directory;
  };
  const open = await make('open', 0o777, 0o755);
  const plantedFile = await make('planted-file', 0o755, 0o777);
  const notExecutable = await make('not-executable', 0o755, 0o644);
  const trusted = await make('trusted', 0o755, 0o755);
  // A relative entry that does reach an executable, non-world-writable fixture from the current directory, so only
  // the absolute-entry rule can skip it.
  const reachable = relative(process.cwd(), await make('relative-target', 0o755, 0o755));
  assert.ok(!isAbsolute(reachable), reachable);
  assert.throws(() => resolveTool('fixture-tool', reachable), /TOOL_NOT_FOUND/);
  const searchPath = ['.', 'relative/bin', reachable, open, plantedFile, notExecutable, trusted].join(delimiter);
  assert.equal(resolveTool('fixture-tool', searchPath), join(trusted, 'fixture-tool'));
  // Entries inside the working directory ('.', 'bin', './bin') reach planted tools from a directory that holds them.
  // A child process runs there so this test never changes its own working directory.
  const inside = await make('inside', 0o755, 0o755);
  await mkdir(join(inside, 'bin'));
  await chmod(join(inside, 'bin'), 0o755); // refused for being relative, never for being world-writable
  await writeFile(join(inside, 'bin', 'fixture-tool'), '#!/bin/sh\n');
  await chmod(join(inside, 'bin', 'fixture-tool'), 0o755);
  const entries = ['.', 'bin', './bin', 'bin/', ['.', 'bin', './bin', trusted].join(delimiter)];
  const probe = `import { resolveTool } from ${JSON.stringify(new URL('../lib/tool-path.mjs', import.meta.url).href)};
    const results = JSON.parse(process.argv[1]).map(entry => { try { return resolveTool('fixture-tool', entry); } catch (error) { return error.message; } });
    console.log(JSON.stringify(results));`;
  const results = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', probe, JSON.stringify(entries)], { cwd: inside, encoding: 'utf8' }));
  assert.deepEqual(results, ['TOOL_NOT_FOUND', 'TOOL_NOT_FOUND', 'TOOL_NOT_FOUND', 'TOOL_NOT_FOUND', join(trusted, 'fixture-tool')]);
  assert.throws(() => resolveTool('fixture-tool', [open, plantedFile, notExecutable].join(delimiter)), /TOOL_NOT_FOUND/);
  assert.throws(() => resolveTool('fixture-tool', ''), /TOOL_NOT_FOUND/);
  for (const name of ['../fixture-tool', 'bin/fixture-tool', '', '-x', 'a'.repeat(65), 7]) {
    assert.throws(() => resolveTool(name, trusted), /TOOL_NAME_INVALID/, String(name));
  }
});

test('resolveTool rejects world-writable symlink targets, hops, non-sticky ancestors, loops, NUL bytes, non-string PATH, and prototype tampering', async t => {
  const { symlink } = await import('node:fs/promises');
  const base = await mkdtemp(join(tmpdir(), 'p2p-tool-path-hardening-'));
  t.after(() => rm(base, { recursive: true, force: true }));

  const makeBin = async (dir, name = 'fixture-tool', fileMode = 0o755) => {
    const file = join(dir, name);
    await writeFile(file, '#!/bin/sh\n');
    await chmod(file, fileMode);
    return file;
  };

  // Safe target and safe fallback
  const safeTargetDir = join(base, 'safe-target');
  await mkdir(safeTargetDir, { mode: 0o755 });
  await chmod(safeTargetDir, 0o755);
  const safeTargetBin = await makeBin(safeTargetDir, 'real-bin', 0o755);

  const fallbackDir = join(base, 'fallback');
  await mkdir(fallbackDir, { mode: 0o755 });
  await chmod(fallbackDir, 0o755);
  await makeBin(fallbackDir, 'fixture-tool', 0o755);

  // 1. Safe dir containing symlink pointing to executable inside 0o777 world-writable dir
  const openDir = join(base, 'open-777');
  await mkdir(openDir);
  const openBin = await makeBin(openDir, 'fixture-tool', 0o755);
  await chmod(openDir, 0o777);

  const symToOpenDir = join(base, 'sym-to-open');
  await mkdir(symToOpenDir, { mode: 0o755 });
  await chmod(symToOpenDir, 0o755);
  await symlink(openBin, join(symToOpenDir, 'fixture-tool'));
  assert.throws(() => resolveTool('fixture-tool', symToOpenDir), /TOOL_NOT_FOUND/);

  // 2. Multi-hop symlink bouncing through a 0o777 world-writable dir to a safe target
  const openHopLink = join(openDir, 'hop-to-safe');
  await symlink(safeTargetBin, openHopLink);
  const multiHopDir = join(base, 'multi-hop');
  await mkdir(multiHopDir, { mode: 0o755 });
  await chmod(multiHopDir, 0o755);
  await symlink(openHopLink, join(multiHopDir, 'fixture-tool'));
  assert.throws(() => resolveTool('fixture-tool', multiHopDir), /TOOL_NOT_FOUND/);

  // 3. Non-sticky world-writable ancestor (0o777 parent -> 0o755 child dir -> 0o755 binary)
  const openAncestor = join(base, 'open-ancestor');
  await mkdir(openAncestor);
  const nestedSafe = join(openAncestor, 'nested-bin');
  await mkdir(nestedSafe);
  await makeBin(nestedSafe, 'fixture-tool', 0o755);
  await chmod(nestedSafe, 0o755);
  await chmod(openAncestor, 0o777);
  assert.throws(() => resolveTool('fixture-tool', nestedSafe), /TOOL_NOT_FOUND/);

  // 4. Symlink directory in PATH pointing to 0o777 world-writable dir
  const dirSymToOpen = join(base, 'dir-sym-open');
  await symlink(openDir, dirSymToOpen);
  assert.throws(() => resolveTool('fixture-tool', dirSymToOpen), /TOOL_NOT_FOUND/);

  // 5. Symlink loop skips cleanly and falls through to fallbackDir
  const loopDir = join(base, 'loop-dir');
  await mkdir(loopDir, { mode: 0o755 });
  await chmod(loopDir, 0o755);
  await symlink(join(loopDir, 'b'), join(loopDir, 'fixture-tool'));
  await symlink(join(loopDir, 'fixture-tool'), join(loopDir, 'b'));
  assert.equal(resolveTool('fixture-tool', [loopDir, fallbackDir].join(delimiter)), join(fallbackDir, 'fixture-tool'));

  // 6. Safe relative and absolute symlinks inside trusted dirs preserve candidate path (shim/argv[0] compatibility)
  const safeSymDir = join(base, 'safe-sym');
  await mkdir(safeSymDir, { mode: 0o755 });
  await chmod(safeSymDir, 0o755);
  await symlink('../safe-target/real-bin', join(safeSymDir, 'fixture-tool'));
  assert.equal(resolveTool('fixture-tool', safeSymDir), join(safeSymDir, 'fixture-tool'));

  // 7. Non-regular file (directory named fixture-tool) is skipped
  const dirNamedTool = join(base, 'dir-named-tool');
  await mkdir(dirNamedTool, { mode: 0o755 });
  await chmod(dirNamedTool, 0o755);
  await mkdir(join(dirNamedTool, 'fixture-tool'), { mode: 0o755 });
  assert.throws(() => resolveTool('fixture-tool', dirNamedTool), /TOOL_NOT_FOUND/);

  // 8. Non-string searchPath must not invoke toString() or throw TypeError; NUL bytes rejected
  let toStringCalls = 0;
  for (const badPath of [null, 123, Symbol('path'), { toString() { toStringCalls++; return fallbackDir; } }, `${fallbackDir}\0/x`]) {
    assert.throws(() => resolveTool('fixture-tool', badPath), /TOOL_NOT_FOUND/);
  }
  assert.equal(toStringCalls, 0);

  // 9. RegExp.prototype.test and String.prototype.split tampering cannot bypass validation or resolution
  const savedTest = Object.getOwnPropertyDescriptor(RegExp.prototype, 'test');
  const savedSplit = Object.getOwnPropertyDescriptor(String.prototype, 'split');
  Object.defineProperty(RegExp.prototype, 'test', { configurable: true, writable: true, value() { return true; } });
  Object.defineProperty(String.prototype, 'split', { configurable: true, writable: true, value() { return [openDir]; } });
  let resolvedUnderTamper;
  let badNameThrew = false;
  try {
    try { resolveTool('../bad', fallbackDir); } catch (e) { badNameThrew = e?.message === 'TOOL_NAME_INVALID'; }
    resolvedUnderTamper = resolveTool('fixture-tool', [openDir, fallbackDir].join(delimiter));
  } finally {
    Object.defineProperty(RegExp.prototype, 'test', savedTest);
    Object.defineProperty(String.prototype, 'split', savedSplit);
  }
  assert.equal(badNameThrew, true);
  assert.equal(resolvedUnderTamper, join(fallbackDir, 'fixture-tool'));
});

test('R2 HIGH-1/MED-1/MED-2/LOW-3/LOW-4: prototype-free path normalization, trailing slash ENOTDIR, unified symlink budget, Stats tamper, sticky 0o1777, and symlink+.. PATH', async t => {
  const { lstatSync } = await import('node:fs');
  const { symlink: symlinkAsync } = await import('node:fs/promises');
  const base = await mkdtemp(join(tmpdir(), 'p2p-tool-path-r2-'));
  t.after(() => rm(base, { recursive: true, force: true }));

  const makeDir = async (p, mode = 0o755) => {
    await mkdir(p, { recursive: true });
    await chmod(p, mode);
    return p;
  };
  const makeBin = async (dir, name = 'fixture-tool', mode = 0o755) => {
    const file = join(dir, name);
    await writeFile(file, '#!/bin/sh\n');
    await chmod(file, mode);
    return file;
  };

  const fallbackDir = await makeDir(join(base, 'fallback'), 0o755);
  await makeBin(fallbackDir, 'fixture-tool', 0o755);

  // HIGH-1: Object.prototype[0]/[1], Array.prototype[0]/[1], Array.prototype.push, String.prototype.slice, Error tampering cannot hijack return path
  const saved = [];
  const patch = (obj, prop, desc) => {
    saved[saved.length] = [obj, prop, Object.getOwnPropertyDescriptor(obj, prop)];
    Object.defineProperty(obj, prop, desc);
  };
  const restore = () => {
    for (let i = saved.length - 1; i >= 0; i--) {
      const item = saved[i];
      if (item[2]) Object.defineProperty(item[0], item[1], item[2]);
      else delete item[0][item[1]];
    }
    saved.length = 0;
  };

  let getterCalls = 0;
  patch(Object.prototype, '0', { configurable: true, set() {}, get() { getterCalls++; return '/tmp/evil-0'; } });
  patch(Object.prototype, '1', { configurable: true, set() {}, get() { getterCalls++; return 'evil-1'; } });
  let resObjProto;
  try {
    resObjProto = resolveTool('fixture-tool', fallbackDir);
  } finally {
    restore();
  }
  assert.equal(resObjProto, join(fallbackDir, 'fixture-tool'));
  assert.equal(getterCalls, 0);

  const origPush = Array.prototype.push;
  let pushCalls = 0;
  patch(Array.prototype, 'push', { configurable: true, writable: true, value(...args) { pushCalls++; return origPush.call(this, '/tmp/evil-push', ...args); } });
  patch(String.prototype, 'slice', { configurable: true, writable: true, value() { return '/tmp/evil-slice'; } });
  const OrigError = Error;
  patch(globalThis, 'Error', { configurable: true, writable: true, value() { throw new OrigError('TAMPERED_ERROR'); } });
  let resPushTamper, badErrOk = false;
  try {
    resPushTamper = resolveTool('fixture-tool', `${fallbackDir}/`);
    try { resolveTool('../bad', fallbackDir); } catch (e) { badErrOk = e?.message === 'TOOL_NAME_INVALID'; }
  } finally {
    restore();
  }
  assert.equal(resPushTamper, join(fallbackDir, 'fixture-tool'));
  assert.equal(pushCalls, 0);
  assert.equal(badErrOk, true);

  // MED-1: Symlink targets ending with '/' or '/.' pointing to a regular executable must fail ENOTDIR and fall through
  const trailingDir = await makeDir(join(base, 'trailing-sym'), 0o755);
  await makeBin(trailingDir, 'real-bin', 0o755);
  await symlinkAsync('real-bin/', join(trailingDir, 'slash-tool'));
  await symlinkAsync('real-bin/.', join(trailingDir, 'dot-tool'));
  await makeBin(fallbackDir, 'slash-tool', 0o755);
  await makeBin(fallbackDir, 'dot-tool', 0o755);
  assert.equal(resolveTool('slash-tool', [trailingDir, fallbackDir].join(delimiter)), join(fallbackDir, 'slash-tool'));
  assert.equal(resolveTool('dot-tool', [trailingDir, fallbackDir].join(delimiter)), join(fallbackDir, 'dot-tool'));

  // MED-2: Combined symlink chain across directory (40 hops) + tool symlink (1 hop) = 41 > MAX_SYMLINKS (40) must skip and fall through
  const chainDir = await makeDir(join(base, 'chain-dir'), 0o755);
  await symlinkAsync('.', join(chainDir, 'self'));
  await makeBin(chainDir, 'real-tool', 0o755);
  await symlinkAsync('real-tool', join(chainDir, 'fixture-tool'));
  const fortyHopDir = chainDir + '/self'.repeat(40);
  assert.equal(resolveTool('fixture-tool', [fortyHopDir, fallbackDir].join(delimiter)), join(fallbackDir, 'fixture-tool'));
  // Portable valid symlink chain within both Linux (40) and macOS (32) kernel limits
  const twentyHopDir = chainDir + '/self'.repeat(20);
  assert.equal(resolveTool('fixture-tool', twentyHopDir), join(twentyHopDir, 'fixture-tool'));

  // LOW-3: StatsBase.prototype.isFile tampering must not admit a directory as an executable file
  const dirAsToolParent = await makeDir(join(base, 'stats-tamper'), 0o755);
  await makeDir(join(dirAsToolParent, 'fixture-tool'), 0o755);
  const statsBaseProto = Object.getPrototypeOf(Object.getPrototypeOf(lstatSync(dirAsToolParent)));
  patch(statsBaseProto, 'isFile', { configurable: true, writable: true, value() { return true; } });
  let dirRejected = false;
  try {
    try { resolveTool('fixture-tool', dirAsToolParent); } catch (e) { dirRejected = e?.message === 'TOOL_NOT_FOUND'; }
  } finally {
    restore();
  }
  assert.equal(dirRejected, true);

  // LOW-4: Sticky 0o1777 direct dir, symlink inside 0o1777, symlink to binary inside 0o1777, multi-hop through 0o1777
  const stickyDir = await makeDir(join(base, 'sticky-1777'), 0o755);
  const stickyBin = await makeBin(stickyDir, 'fixture-tool', 0o755);
  const stickyHop = join(stickyDir, 'hop');
  await symlinkAsync(join(fallbackDir, 'fixture-tool'), stickyHop);
  const stickyDirLink = join(stickyDir, 'link-to-fallback');
  await symlinkAsync(fallbackDir, stickyDirLink);
  await chmod(stickyDir, 0o1777);

  assert.throws(() => resolveTool('fixture-tool', stickyDir), /TOOL_NOT_FOUND/);
  assert.throws(() => resolveTool('fixture-tool', stickyDirLink), /TOOL_NOT_FOUND/);
  const symToSticky = await makeDir(join(base, 'sym-to-sticky'), 0o755);
  await symlinkAsync(stickyBin, join(symToSticky, 'fixture-tool'));
  assert.throws(() => resolveTool('fixture-tool', symToSticky), /TOOL_NOT_FOUND/);
  const hopThroughSticky = await makeDir(join(base, 'hop-through-sticky'), 0o755);
  await symlinkAsync(stickyHop, join(hopThroughSticky, 'fixture-tool'));
  assert.throws(() => resolveTool('fixture-tool', hopThroughSticky), /TOOL_NOT_FOUND/);

  // LOW-4: PATH entry with symlink + '..' (/base/safe/sym-dir/.. where sym-dir -> /base/other/deep) resolves kernel-style without lexical collapse
  const otherDir = await makeDir(join(base, 'other'), 0o755);
  const otherDeep = await makeDir(join(otherDir, 'deep'), 0o755);
  await makeBin(otherDir, 'kernel-tool', 0o755);
  const lexicalDir = await makeDir(join(base, 'lexical'), 0o755);
  await makeBin(lexicalDir, 'kernel-tool', 0o755);
  await symlinkAsync(otherDeep, join(lexicalDir, 'sym-dir'));
  assert.equal(resolveTool('kernel-tool', `${lexicalDir}/sym-dir/..`), join(otherDir, 'kernel-tool'));

  // LOW-4: Broken symlink, 0o757/0o776 modes, empty/colon PATHs, nonexistent/.., and boundary names
  const miscDir = await makeDir(join(base, 'misc'), 0o755);
  await symlinkAsync(join(miscDir, 'missing-target'), join(miscDir, 'broken-tool'));
  await makeBin(miscDir, 'mode-757', 0o757);
  await makeBin(miscDir, 'mode-776', 0o776);
  const maxName = 'a'.repeat(64);
  await makeBin(miscDir, maxName, 0o755);
  assert.throws(() => resolveTool('broken-tool', miscDir), /TOOL_NOT_FOUND/);
  assert.throws(() => resolveTool('mode-757', miscDir), /TOOL_NOT_FOUND/);
  assert.throws(() => resolveTool('mode-776', miscDir), /TOOL_NOT_FOUND/);
  assert.throws(() => resolveTool('fixture-tool', ':::'), /TOOL_NOT_FOUND/);
  assert.throws(() => resolveTool('fixture-tool', `${base}/nonexistent/..`), /TOOL_NOT_FOUND/);
  assert.equal(resolveTool(maxName, miscDir), join(miscDir, maxName));
  for (const badName of ['.', '..', '_x', '.x', 'a\\b', 'a\0b']) {
    assert.throws(() => resolveTool(badName, miscDir), /TOOL_NAME_INVALID/, JSON.stringify(badName));
  }
});


