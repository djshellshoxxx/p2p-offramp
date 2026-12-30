#!/usr/bin/env node
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rename, unlink } from 'node:fs/promises';
import { isAbsolute, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { types } from 'node:util';
import { cleanLabEnvironment, createLabRecipe, LabError, sha256 } from './recipe.mjs';
import { isMain } from '../lib/is-main.mjs';
import { runLabCommand } from './command.mjs';

const freezeCmd = (cmd, args) => Object.freeze([cmd, Object.freeze([...args])]);

export const LAB_COMMANDS = Object.freeze({
  foundation: Object.freeze([
    freezeCmd('npm', ['run', 'typecheck']), freezeCmd('npm', ['test']), freezeCmd('npm', ['run', 'check:boundaries']),
    freezeCmd('npm', ['run', 'test:build-policy']), freezeCmd('npm', ['run', 'build']),
  ]),
  journey: Object.freeze([
    freezeCmd('npm', ['run', 'test:evm']), freezeCmd('npm', ['run', 'test:exchange:evm']),
    freezeCmd('npm', ['run', 'test:payment:preflight']), freezeCmd('npm', ['run', 'test:recovery:evm']),
  ]),
});

function isPlainNonProxy(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || types.isProxy(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readOptionalOwn(obj, key, fallback) {
  if (!Object.hasOwn(obj, key)) return fallback;
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc || !desc.enumerable || !Object.hasOwn(desc, 'value')) throw new LabError('LAB_UNSUPPORTED');
  return desc.value === undefined ? fallback : desc.value;
}

async function assertRealDir(path) {
  let info;
  try { info = await lstat(path, { bigint: true }); } catch { throw new LabError('LAB_PATH_INVALID'); }
  if (!info.isDirectory() || info.isSymbolicLink()) throw new LabError('LAB_PATH_INVALID');
  return info;
}

async function assertSameDir(dir, expectedStat) {
  let current;
  try { current = await lstat(dir, { bigint: true }); } catch { throw new LabError('LAB_PATH_INVALID'); }
  if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== expectedStat.dev || current.ino !== expectedStat.ino) {
    throw new LabError('LAB_PATH_INVALID');
  }
}

async function walkAndCreateDir(base, parts) {
  let cur = base;
  let lastStat = await assertRealDir(cur);
  for (const part of parts) {
    if (!part || part === '.' || part === '..') throw new LabError('LAB_PATH_INVALID');
    cur = resolve(cur, part);
    let existing;
    try { existing = await lstat(cur, { bigint: true }); }
    catch (err) { if (err?.code !== 'ENOENT') throw new LabError('LAB_PATH_INVALID'); }
    if (!existing) {
      try { await mkdir(cur, { mode: 0o700 }); }
      catch (err) { if (err?.code !== 'EEXIST') throw new LabError('LAB_PATH_INVALID'); }
    }
    lastStat = await assertRealDir(cur);
  }
  return lastStat;
}

async function ensureSafeOutputDir(resolvedRoot, resolvedOutput) {
  const rel = relative(resolvedRoot, resolvedOutput);
  if (rel === '') return assertRealDir(resolvedOutput);
  const isOutside = rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  if (!isOutside) {
    return walkAndCreateDir(resolvedRoot, rel.split(sep));
  }
  const parsed = parse(resolvedOutput);
  const fsRoot = parsed.root;
  const tail = relative(fsRoot, resolvedOutput);
  if (tail === '') return assertRealDir(fsRoot);
  return walkAndCreateDir(fsRoot, tail.split(sep));
}

async function writeExclusiveFile(dir, dirStat, filename, content) {
  await assertSameDir(dir, dirStat);
  const target = resolve(dir, filename);
  const handle = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(content);
  } catch (error) {
    try { await handle.close(); } catch { /* ignore */ }
    try { await assertSameDir(dir, dirStat); await unlink(target); } catch { /* best-effort cleanup */ }
    throw error;
  }
  await handle.close();
}

async function writeAtomicJson(dir, dirStat, filename, step, content) {
  const tmpName = `${filename}.tmp-${step}`;
  await writeExclusiveFile(dir, dirStat, tmpName, content);
  try {
    await assertSameDir(dir, dirStat);
    await rename(resolve(dir, tmpName), resolve(dir, filename));
  } catch (error) {
    try { await assertSameDir(dir, dirStat); await unlink(resolve(dir, tmpName)); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

export async function runLab(options) {
  if (!isPlainNonProxy(options)) throw new LabError('LAB_UNSUPPORTED');
  const mode = readOptionalOwn(options, 'mode', undefined);
  // Use the table's own key from here on, never the caller's string, so CLI input cannot select a command.
  const selected = typeof mode === 'string' ? Object.keys(LAB_COMMANDS).find(name => name === mode) : undefined;
  if (selected === undefined) throw new LabError('LAB_UNSUPPORTED');
  const root = readOptionalOwn(options, 'root', undefined);
  const output = readOptionalOwn(options, 'output', typeof root === 'string' ? resolve(root, 'dist-lab') : undefined);
  const env = readOptionalOwn(options, 'env', process.env);
  const signal = readOptionalOwn(options, 'signal', undefined);
  // Test seams only: the CLI never passes these, and commands still come solely from LAB_COMMANDS.
  const createRecipe = readOptionalOwn(options, 'createRecipe', createLabRecipe);
  const runCommand = readOptionalOwn(options, 'runCommand', runLabCommand);
  if (typeof createRecipe !== 'function' || typeof runCommand !== 'function') throw new LabError('LAB_UNSUPPORTED');
  if (typeof root !== 'string' || root.length === 0 || root.includes('\0') ||
      typeof output !== 'string' || output.length === 0 || output.includes('\0')) {
    throw new LabError('LAB_PATH_INVALID');
  }
  const resolvedRoot = resolve(root), resolvedOutput = resolve(output);
  const rootStat = await assertRealDir(resolvedRoot);
  const outputStat = await ensureSafeOutputDir(resolvedRoot, resolvedOutput);
  const recipe = await createRecipe(resolvedRoot, env);
  // Re-verify output directory chain & identity immediately before and after mkdtemp to close the createRecipe TOCTOU window.
  await ensureSafeOutputDir(resolvedRoot, resolvedOutput);
  await assertSameDir(resolvedOutput, outputStat);
  // Each invocation owns a new, exclusively created 0700 directory, so no run can replace another run's evidence.
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const runDir = await mkdtemp(resolve(resolvedOutput, `${selected}-${stamp}-`));
  await assertSameDir(resolvedOutput, outputStat);
  const runDirStat = await assertRealDir(runDir);
  if ((runDirStat.mode & 0o777n) !== 0o700n) throw new LabError('LAB_PATH_INVALID');
  await writeExclusiveFile(runDir, runDirStat, 'recipe.json', JSON.stringify(recipe, null, 2) + '\n');
  const results = [];
  for (const [command, args] of LAB_COMMANDS[selected]) {
    await assertSameDir(resolvedRoot, rootStat);
    const result = await runCommand(command, args, { root: resolvedRoot, env: cleanLabEnvironment(env), signal });
    const { log, ...record } = result;
    const step = results.length + 1;
    const name = `command-${step}.log`;
    await writeExclusiveFile(runDir, runDirStat, name, log);
    results.push({ ...record, report: name });
    const run = { version: 1, mode: selected, recipeSha256: sha256(JSON.stringify(recipe)), sourceCommit: recipe.sourceCommit, sourceDirty: recipe.sourceDirty, chainIds: recipe.chainIds, fixtureDigest: recipe.fixturesDigest, toolVersions: recipe.toolVersions, results, qualification: 'local-fake-funds-only' };
    await writeAtomicJson(runDir, runDirStat, 'run.json', step, JSON.stringify(run, null, 2) + '\n');
    if (result.exitCode !== 0 || !result.bounded || result.timedOut || result.cancelled) throw new LabError('LAB_COMMAND_FAILED');
  }
  return {
    passed: results.length, output: runDir, sourceCommit: recipe.sourceCommit, sourceDirty: recipe.sourceDirty,
    qualification: 'local-fake-funds-only',
  };
}

if (isMain(import.meta.url)) {
  if (process.argv.length !== 3) {
    process.stderr.write('LAB_UNSUPPORTED\n');
    process.exitCode = 1;
  } else {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const controller = new AbortController();
    const cancel = () => controller.abort(); process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
    runLab({ root, mode: process.argv[2], signal: controller.signal }).then(value => process.stdout.write(JSON.stringify(value) + '\n')).catch(error => {
      process.stderr.write((error instanceof LabError ? error.code : 'LAB_FAILED') + '\n'); process.exitCode = 1;
    }).finally(() => { process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel); });
  }
}
