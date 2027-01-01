// Adapted from scripts/lib/tool-path.mjs on branch claude/loving-einstein-xgzvdy (same repository and owner,
// commit 45edcf9), so this harness spawns absolute, non-world-writable tool paths until that module lands on main.
import { accessSync, constants, lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const MAX_SYMLINK_HOPS = 40;

/**
 * Resolve a developer tool (solana, solana-test-validator, solana-keygen) to an absolute executable path.
 * Only absolute PATH entries are searched; world-writable directories, non-sticky world-writable ancestors,
 * intermediate symlink hops through world-writable directories, and world-writable candidates are all skipped.
 */
export function resolveTool(name, searchPath = process.env.PATH ?? '') {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) throw new Error('TOOL_NAME_INVALID');
  if (typeof searchPath !== 'string' || searchPath.includes('\x00')) throw new Error('TOOL_PATH_INVALID');
  for (const directory of searchPath.split(delimiter)) {
    if (!directory || !isAbsolute(directory)) continue;
    const realDir = resolveSafeDirectory(directory);
    if (realDir === null) continue;
    const candidate = resolveSafeExecutable(join(realDir, name));
    if (candidate !== null) return candidate;
  }
  throw new Error(`TOOL_NOT_FOUND: ${name}`);
}

/**
 * Resolves a PATH directory hop-by-hop (bounded to MAX_SYMLINK_HOPS), ensuring every intermediate symlink's
 * parent directory and the final directory are safe (not world-writable, no non-sticky world-writable ancestor).
 */
function resolveSafeDirectory(dirPath) {
  let current = resolve(dirPath);
  for (let hop = 0; hop <= MAX_SYMLINK_HOPS; hop++) {
    if (hasNonStickyWorldWritableAncestor(current)) return null;
    let info;
    try {
      info = lstatSync(current);
    } catch {
      return null;
    }
    if (info.isSymbolicLink()) {
      if (hop === MAX_SYMLINK_HOPS) return null;
      const parent = dirname(current);
      if (unsafeDirectory(parent)) return null;
      let target;
      try {
        target = readlinkSync(current);
      } catch {
        return null;
      }
      current = resolve(parent, target);
      continue;
    }
    if (!info.isDirectory() || (info.mode & 0o002) !== 0) return null;
    try {
      const realDir = realpathSync(current);
      if (unsafeDirectory(realDir)) return null;
      return realDir;
    } catch {
      return null;
    }
  }
  return null;
}

/** True when any strict ancestor above `absPath` is world-writable without the sticky bit. */
function hasNonStickyWorldWritableAncestor(absPath) {
  let cursor = dirname(resolve(absPath));
  for (;;) {
    try {
      const info = statSync(cursor);
      if (!info.isDirectory()) return true;
      if ((info.mode & 0o002) !== 0 && (info.mode & 0o1000) === 0) return true;
    } catch {
      return true;
    }
    const parent = dirname(cursor);
    if (parent === cursor) return false;
    cursor = parent;
  }
}

/** True when `dirPath` is missing, not a directory, world-writable, or under a non-sticky world-writable ancestor. */
function unsafeDirectory(dirPath) {
  try {
    const info = statSync(dirPath);
    if (!info.isDirectory()) return true;
    if ((info.mode & 0o002) !== 0) return true;
    if (hasNonStickyWorldWritableAncestor(dirPath)) return true;
    const realDir = realpathSync(dirPath);
    if (realDir !== dirPath) {
      const realInfo = statSync(realDir);
      if (!realInfo.isDirectory() || (realInfo.mode & 0o002) !== 0) return true;
      if (hasNonStickyWorldWritableAncestor(realDir)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Resolves `candidate` hop-by-hop (bounded to MAX_SYMLINK_HOPS), ensuring every intermediate symlink's
 * parent directory is safe (not world-writable, no non-sticky world-writable ancestor) and the final target
 * is a non-world-writable executable regular file in a safe directory.
 */
function resolveSafeExecutable(candidate) {
  let current = resolve(candidate);
  for (let hop = 0; hop <= MAX_SYMLINK_HOPS; hop++) {
    const parent = dirname(current);
    if (unsafeDirectory(parent)) return null;
    let info;
    try {
      info = lstatSync(current);
    } catch {
      return null;
    }
    if (info.isSymbolicLink()) {
      if (hop === MAX_SYMLINK_HOPS) return null;
      let target;
      try {
        target = readlinkSync(current);
      } catch {
        return null;
      }
      current = resolve(parent, target);
      continue;
    }
    if (!info.isFile() || (info.mode & 0o002) !== 0) return null;
    let realCandidate;
    try {
      realCandidate = realpathSync(current);
      const realInfo = statSync(realCandidate);
      if (!realInfo.isFile() || (realInfo.mode & 0o002) !== 0) return null;
      if (unsafeDirectory(dirname(realCandidate))) return null;
      accessSync(realCandidate, constants.X_OK);
      return realCandidate;
    } catch {
      return null;
    }
  }
  return null;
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
