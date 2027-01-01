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
    const realDir = resolveSafePath(directory, 'dir');
    if (realDir === null) continue;
    const candidate = resolveSafePath(join(realDir, name), 'exec');
    if (candidate !== null) return candidate;
  }
  throw new Error(`TOOL_NOT_FOUND: ${name}`);
}

/**
 * Resolves an absolute path component-by-component from root (bounded to MAX_SYMLINK_HOPS total symlink
 * expansions), enforcing at every step:
 * - No traversed directory may be world-writable without the sticky bit.
 * - No symlink may reside directly in any world-writable directory (sticky or not).
 * - The final target must be a non-world-writable directory (`kind === 'dir'`) or a non-world-writable
 *   executable regular file inside a non-world-writable parent directory (`kind === 'exec'`).
 */
function resolveSafePath(absPath, kind) {
  let queue = splitPathComponents(resolve(absPath));
  if (queue === null) return null;
  let current = queue.root;
  let remaining = queue.parts;
  let hops = 0;

  try {
    const rootInfo = lstatSync(current);
    if (!rootInfo.isDirectory() || isNonStickyWorldWritable(rootInfo.mode)) return null;
  } catch {
    return null;
  }

  while (remaining.length > 0) {
    const part = remaining.shift();
    let parentInfo;
    try {
      parentInfo = lstatSync(current);
    } catch {
      return null;
    }
    if (!parentInfo.isDirectory() || isNonStickyWorldWritable(parentInfo.mode)) return null;

    const next = join(current, part);
    let info;
    try {
      info = lstatSync(next);
    } catch {
      return null;
    }

    if (info.isSymbolicLink()) {
      if ((parentInfo.mode & 0o002) !== 0) return null;
      if (++hops > MAX_SYMLINK_HOPS) return null;
      let linkTarget;
      try {
        linkTarget = readlinkSync(next);
      } catch {
        return null;
      }
      const targetAbs = isAbsolute(linkTarget) ? resolve(linkTarget) : resolve(current, linkTarget);
      const nextQueue = splitPathComponents(targetAbs);
      if (nextQueue === null) return null;
      current = nextQueue.root;
      remaining = [...nextQueue.parts, ...remaining];
      continue;
    }

    if (remaining.length > 0) {
      if (!info.isDirectory() || isNonStickyWorldWritable(info.mode)) return null;
      current = next;
      continue;
    }

    // Final component reached (canonical, all preceding symlinks already expanded).
    if (kind === 'dir') {
      if (!info.isDirectory() || (info.mode & 0o002) !== 0) return null;
      return next;
    }
    if ((parentInfo.mode & 0o002) !== 0) return null;
    if (!info.isFile() || (info.mode & 0o002) !== 0) return null;
    try {
      accessSync(next, constants.X_OK);
      return next;
    } catch {
      return null;
    }
  }

  // Empty parts means root directory itself.
  if (kind !== 'dir') return null;
  try {
    const info = lstatSync(current);
    return info.isDirectory() && (info.mode & 0o002) === 0 ? current : null;
  } catch {
    return null;
  }
}

function isNonStickyWorldWritable(mode) {
  return (mode & 0o002) !== 0 && (mode & 0o1000) === 0;
}

function splitPathComponents(absPath) {
  if (!isAbsolute(absPath)) return null;
  const parts = [];
  let cursor = absPath;
  for (;;) {
    const parent = dirname(cursor);
    if (parent === cursor) {
      parts.reverse();
      return { root: cursor, parts };
    }
    const seg = cursor.slice(parent.endsWith(sep) ? parent.length : parent.length + 1);
    if (seg.length > 0) parts.push(seg);
    cursor = parent;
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
