/** Test-only historical client + current tooling. Never changes maintained source or evidence records. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, cp, readFile, rm, lstat, realpath } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, resolve, dirname, join, isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { resolveTool } from '../lib/tool-path.mjs';

const ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const REAL_ROOT = realpathSync(ROOT);
const run = promisify(execFile);
const objCreate = Object.create;
const objDefineProperty = Object.defineProperty;
const objFreeze = Object.freeze;
const objGetOwnPropDesc = Object.getOwnPropertyDescriptor;
const objHasOwn = Object.prototype.hasOwnProperty;
const jsonParse = JSON.parse;

export const BOUND_CLIENT_COMMIT = '2b23ee614ff2dd05bd3a6e79f1278658c30a3909';
export const BOUND_CLIENT_TREE = 'a3701267756596e833247f50614c5ddc32f2cce0';
const TOOLING = objFreeze([
  'scripts/distribution/stage.mjs',
  'scripts/distribution/manifest.mjs',
  'scripts/docs/validate.mjs',
  'scripts/docs/copy-source.mjs',
  'scripts/docs/generate.py',
]);

function isStrictlyOutside(baseDir, candidatePath) {
  const rel = relative(baseDir, candidatePath);
  return rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel);
}

function assertContained(baseDir, candidatePath, label) {
  const rel = relative(baseDir, candidatePath);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new Error(label);
  }
}

function resolveThroughExistingAncestor(targetPath) {
  let cursor = targetPath;
  const suffix = [];
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    suffix.unshift(basename(cursor));
    cursor = parent;
  }
  const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return suffix.length > 0 ? join(realBase, ...suffix) : realBase;
}

export function validateFixtureStageOutDir(outDir, fixtureRoot) {
  if (typeof outDir !== 'string' || outDir.length === 0 || outDir.length > 4096 || outDir.includes('\0')) {
    throw new Error('INVALID_STAGE_OUTPUT');
  }
  if (!isAbsolute(outDir) || outDir.endsWith('/') || outDir.endsWith(sep)) {
    throw new Error('INVALID_STAGE_OUTPUT');
  }
  const resolved = resolve(outDir);
  if (!isStrictlyOutside(ROOT, resolved) || !isStrictlyOutside(REAL_ROOT, resolved)) {
    throw new Error('INVALID_STAGE_OUTPUT');
  }
  const resolvedViaAncestors = resolveThroughExistingAncestor(resolved);
  if (!isStrictlyOutside(REAL_ROOT, resolvedViaAncestors)) {
    throw new Error('INVALID_STAGE_OUTPUT');
  }
  if (typeof fixtureRoot === 'string' && fixtureRoot.length > 0) {
    const resolvedFixtureRoot = resolve(fixtureRoot);
    if (!isStrictlyOutside(resolvedFixtureRoot, resolved)) {
      throw new Error('INVALID_STAGE_OUTPUT');
    }
    try {
      const realFixtureRoot = realpathSync(resolvedFixtureRoot);
      if (!isStrictlyOutside(realFixtureRoot, resolved) || !isStrictlyOutside(realFixtureRoot, resolvedViaAncestors)) {
        throw new Error('INVALID_STAGE_OUTPUT');
      }
    } catch (error) {
      if (error instanceof Error && error.message === 'INVALID_STAGE_OUTPUT') throw error;
    }
  }
  return resolved;
}

function readOwnData(obj, key) {
  if (typeof obj !== 'object' || obj === null) return undefined;
  const desc = objGetOwnPropDesc(obj, key);
  if (!desc || !objHasOwn.call(desc, 'value')) return undefined;
  return desc.value;
}

export async function createBoundDistributionFixture() {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'p2p-bound-stage-'));
  const root = resolve(parent, 'source');
  let added = false;
  let disposed = false;
  let disposePromise = null;

  const git = (...args) => run(resolveTool('git'), args, { cwd: ROOT, maxBuffer: 1024 * 1024, timeout: 60000 });

  const dispose = () => {
    disposed = true;
    if (disposePromise) return disposePromise;
    disposePromise = (async () => {
      try {
        if (added) {
          added = false;
          try {
            await git('worktree', 'remove', '--force', root);
          } catch {
            try { await git('worktree', 'prune'); } catch { /* Best-effort worktree metadata cleanup. */ }
          }
        }
      } finally {
        await rm(parent, { recursive: true, force: true });
      }
    })();
    return disposePromise;
  };

  try {
    assert.equal((await git('rev-parse', `${BOUND_CLIENT_COMMIT}^{tree}`)).stdout.trim(), BOUND_CLIENT_TREE);
    await git('worktree', 'add', '--detach', root, BOUND_CLIENT_COMMIT);
    added = true;
    const realFixtureRoot = await realpath(root);
    const rootNodeModules = resolve(ROOT, 'node_modules');
    const nmStat = await lstat(rootNodeModules);
    assert.equal(nmStat.isSymbolicLink(), false);
    assert.equal(nmStat.isDirectory(), true);
    await cp(rootNodeModules, resolve(realFixtureRoot, 'node_modules'), { recursive: true, verbatimSymlinks: true });
    assert.equal((await lstat(resolve(realFixtureRoot, 'node_modules'))).isSymbolicLink(), false);

    const toolingHashes = objCreate(Object.prototype);
    for (let i = 0; i < TOOLING.length; i++) {
      const relPath = TOOLING[i];
      const srcPath = resolve(REAL_ROOT, relPath);
      const dstPath = resolve(realFixtureRoot, relPath);
      assertContained(REAL_ROOT, srcPath, 'INVALID_TOOLING_SOURCE');
      assertContained(realFixtureRoot, dstPath, 'INVALID_TOOLING_DEST');
      const srcStat = await lstat(srcPath);
      assert.equal(srcStat.isSymbolicLink(), false);
      assert.equal(srcStat.isFile(), true);
      await mkdir(dirname(dstPath), { recursive: true });
      await copyFile(srcPath, dstPath);
      const digest = createHash('sha256').update(await readFile(dstPath)).digest('hex');
      const desc = objCreate(null);
      desc.value = digest;
      desc.enumerable = true;
      desc.writable = false;
      desc.configurable = false;
      objDefineProperty(toolingHashes, relPath, desc);
    }
    objFreeze(toolingHashes);

    const stage = async (outDir) => {
      if (disposed) throw new Error('FIXTURE_DISPOSED');
      const safeOutDir = validateFixtureStageOutDir(outDir, realFixtureRoot);
      const script = "import{stageUnsignedDistribution}from'./scripts/distribution/stage.mjs';console.log(JSON.stringify(await stageUnsignedDistribution({outDir:process.argv[1]})))";
      const result = await run(
        process.execPath,
        ['--disable-warning=ExperimentalWarning', '--import', './scripts/test-support/register-tsx.mjs', '--input-type=module', '-e', script, safeOutDir],
        { cwd: realFixtureRoot, maxBuffer: 8 * 1024 * 1024, timeout: 120000 },
      );
      if (disposed) throw new Error('FIXTURE_DISPOSED');
      const answer = jsonParse(result.stdout);
      const manifest = readOwnData(answer, 'manifest');
      const source = readOwnData(manifest, 'source');
      assert.equal(readOwnData(source, 'commit'), BOUND_CLIENT_COMMIT);
      assert.equal(readOwnData(source, 'dirty'), true, 'the copied current tooling is explicitly a dirty historical fixture');
      return answer;
    };

    return objFreeze({
      root: realFixtureRoot,
      sourceCommit: BOUND_CLIENT_COMMIT,
      sourceTree: BOUND_CLIENT_TREE,
      toolingHashes,
      stage,
      dispose,
    });
  } catch (error) {
    await dispose();
    throw error;
  }
}
