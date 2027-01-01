// Adapted from scripts/lib/tool-path.mjs on branch claude/loving-einstein-xgzvdy (same repository and owner,
// commit 45edcf9), so this harness spawns absolute, non-world-writable tool paths until that module lands on main.
import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * Resolve a developer tool (solana, solana-test-validator, solana-keygen) to an absolute executable path.
 * Only absolute PATH entries are searched, and any world-writable directory, candidate, or symlink target
 * directory is skipped, so a planted binary in a shared directory or a relative "." entry is never selected.
 */
export function resolveTool(name, searchPath = process.env.PATH ?? '') {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) throw new Error('TOOL_NAME_INVALID');
  if (typeof searchPath !== 'string' || searchPath.includes('\x00')) throw new Error('TOOL_PATH_INVALID');
  for (const directory of searchPath.split(delimiter)) {
    if (!directory || !isAbsolute(directory) || worldWritable(directory, true)) continue;
    let realDir;
    try {
      realDir = realpathSync(directory);
    } catch {
      continue;
    }
    if (worldWritable(realDir, true)) continue;
    const candidate = join(directory, name);
    let realCandidate;
    try {
      lstatSync(candidate);
      realCandidate = realpathSync(candidate);
    } catch {
      continue;
    }
    if (worldWritable(realCandidate, false) || worldWritable(dirname(realCandidate), true)) continue;
    try {
      accessSync(realCandidate, constants.X_OK);
      return realCandidate;
    } catch {
      // Not executable here; keep searching the remaining fixed entries.
    }
  }
  throw new Error(`TOOL_NOT_FOUND: ${name}`);
}

/** True when the path is missing, has the wrong kind, or grants write access to every user. */
function worldWritable(path, directory) {
  try {
    const info = statSync(path);
    if (directory ? !info.isDirectory() : !info.isFile()) return true;
    return (info.mode & 0o002) !== 0;
  } catch {
    return true;
  }
}

/**
 * Resolve an operator-supplied path and require that it stays inside one of `roots`. Symlinks (including
 * dangling symlinks) are checked via lstatSync on the nearest existing ancestor so a link inside a root
 * can never point the harness outside it.
 */
export function confinedPath(input, roots = [tmpdir()]) {
  if (typeof input !== 'string' || input.length === 0 || input.includes('\x00')) {
    throw new Error('PATH_INVALID');
  }
  if (!Array.isArray(roots) || roots.length === 0) {
    throw new Error('PATH_INVALID');
  }
  const canonicalRoots = [];
  for (const root of roots) {
    if (typeof root !== 'string' || root.length === 0 || root.includes('\x00')) {
      throw new Error('PATH_INVALID');
    }
    try {
      const realRoot = realpathSync(root);
      if (statSync(realRoot).isDirectory()) canonicalRoots.push(realRoot);
    } catch {
      // Unresolvable root cannot grant confinement.
    }
  }
  if (canonicalRoots.length === 0) throw new Error('PATH_OUTSIDE_ALLOWED_ROOTS');

  const target = resolve(input);
  let ancestor = target;
  for (;;) {
    let info;
    try {
      info = lstatSync(ancestor);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        const parent = dirname(ancestor);
        if (parent === ancestor) throw new Error('PATH_OUTSIDE_ALLOWED_ROOTS');
        ancestor = parent;
        continue;
      }
      throw new Error('PATH_OUTSIDE_ALLOWED_ROOTS');
    }
    let resolvedAncestor;
    try {
      // Fails closed on dangling symlinks (realpathSync throws ENOENT).
      resolvedAncestor = realpathSync(ancestor);
    } catch {
      throw new Error('PATH_OUTSIDE_ALLOWED_ROOTS');
    }
    if (info.isSymbolicLink() && !isInsideAny(resolvedAncestor, canonicalRoots)) {
      throw new Error('PATH_OUTSIDE_ALLOWED_ROOTS');
    }
    const real = join(resolvedAncestor, relative(ancestor, target));
    if (isInsideAny(real, canonicalRoots)) return real;
    throw new Error('PATH_OUTSIDE_ALLOWED_ROOTS');
  }
}

function isInsideAny(candidate, canonicalRoots) {
  for (const root of canonicalRoots) {
    const rel = relative(root, candidate);
    if (rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))) return true;
  }
  return false;
}
