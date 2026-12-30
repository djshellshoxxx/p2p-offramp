import { accessSync, constants, lstatSync, readlinkSync } from 'node:fs';
import { delimiter, sep } from 'node:path';

const nativeCreate = Object.create;
const nativeDefineProperty = Object.defineProperty;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeHasOwn = Object.hasOwn;
const nativeApply = Reflect.apply;
const nativeCharCodeAt = String.prototype.charCodeAt;
const nativeIndexOf = String.prototype.indexOf;
const nativeSlice = String.prototype.slice;
const NativeError = Error;

const X_OK = constants.X_OK;
const S_IFMT = constants.S_IFMT;
const S_IFDIR = constants.S_IFDIR;
const S_IFREG = constants.S_IFREG;
const S_IFLNK = constants.S_IFLNK;
const IS_WIN_SEP = sep === '\\';
const MAX_SYMLINKS = 40;
const MAX_PATH_STEPS = 512;

function defineIndex(arr, index, value) {
  const desc = nativeCreate(null);
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  nativeDefineProperty(arr, index, desc);
}

const isDigit = c => c >= 48 && c <= 57;
const isUpper = c => c >= 65 && c <= 90;
const isLower = c => c >= 97 && c <= 122;
const isAlpha = c => isUpper(c) || isLower(c);
const isAlphaNum = c => isAlpha(c) || isDigit(c);
const isSepCode = c => c === 47 || (IS_WIN_SEP && c === 92);

function isValidToolName(name) {
  if (typeof name !== 'string' || name.length < 1 || name.length > 64) return false;
  if (!isAlphaNum(nativeApply(nativeCharCodeAt, name, [0]))) return false;
  for (let i = 1; i < name.length; i++) {
    const c = nativeApply(nativeCharCodeAt, name, [i]);
    if (!isAlphaNum(c) && c !== 46 && c !== 95 && c !== 45) return false;
  }
  return true;
}

const hasNul = value => nativeApply(nativeIndexOf, value, ['\0']) !== -1;

function extractRoot(rawPath) {
  const len = rawPath.length;
  if (len === 0) return '';
  const c0 = nativeApply(nativeCharCodeAt, rawPath, [0]);
  if (!IS_WIN_SEP) return c0 === 47 ? '/' : '';
  if (len >= 3 && isAlpha(c0) && nativeApply(nativeCharCodeAt, rawPath, [1]) === 58 && isSepCode(nativeApply(nativeCharCodeAt, rawPath, [2]))) {
    return `${nativeApply(nativeSlice, rawPath, [0, 2])}${sep}`;
  }
  if (isSepCode(c0)) return sep;
  return '';
}

function readStatMode(stat) {
  if (typeof stat !== 'object' || stat === null) return -1;
  const desc = nativeGetOwnPropertyDescriptor(stat, 'mode');
  if (!desc || !nativeHasOwn(desc, 'value') || typeof desc.value !== 'number') return -1;
  return desc.value;
}

const isDirMode = mode => mode >= 0 && (mode & S_IFMT) === S_IFDIR;
const isRegMode = mode => mode >= 0 && (mode & S_IFMT) === S_IFREG;
const isLinkMode = mode => mode >= 0 && (mode & S_IFMT) === S_IFLNK;
const isWorldWritable = mode => (mode & 0o002) !== 0;
const isSticky = mode => (mode & 0o1000) !== 0;
const isNonStickyWorldWritable = mode => isWorldWritable(mode) && !isSticky(mode);

function parentOf(current, root) {
  if (current.length <= root.length) return root;
  for (let i = current.length - 1; i >= root.length; i--) {
    if (isSepCode(nativeApply(nativeCharCodeAt, current, [i]))) {
      return i <= root.length ? root : nativeApply(nativeSlice, current, [0, i]);
    }
  }
  return root;
}

function appendSegment(dir, segment) {
  if (dir.length === 0) return segment;
  const last = nativeApply(nativeCharCodeAt, dir, [dir.length - 1]);
  return isSepCode(last) ? `${dir}${segment}` : `${dir}${sep}${segment}`;
}

function normalizeDirWithoutDotDot(rawDir, root) {
  let out = root;
  let start = root.length;
  const len = rawDir.length;
  for (let i = root.length; i <= len; i++) {
    if (i < len && !isSepCode(nativeApply(nativeCharCodeAt, rawDir, [i]))) continue;
    if (i > start) {
      const seg = nativeApply(nativeSlice, rawDir, [start, i]);
      if (seg !== '.') out = appendSegment(out, seg);
    }
    start = i + 1;
  }
  return out;
}

function hasDotDotSegment(rawPath) {
  let start = 0;
  const len = rawPath.length;
  for (let i = 0; i <= len; i++) {
    if (i < len && !isSepCode(nativeApply(nativeCharCodeAt, rawPath, [i]))) continue;
    if (i - start === 2 && nativeApply(nativeCharCodeAt, rawPath, [start]) === 46 && nativeApply(nativeCharCodeAt, rawPath, [start + 1]) === 46) {
      return true;
    }
    start = i + 1;
  }
  return false;
}

function pushSegmentsReversed(stack, stackLen, relativePart) {
  const parts = [];
  let partsLen = 0;
  let start = 0;
  let lastSeg = '';
  const len = relativePart.length;
  const endsWithSep = len > 0 && isSepCode(nativeApply(nativeCharCodeAt, relativePart, [len - 1]));
  for (let i = 0; i <= len; i++) {
    if (i < len && !isSepCode(nativeApply(nativeCharCodeAt, relativePart, [i]))) continue;
    if (i > start) {
      const seg = nativeApply(nativeSlice, relativePart, [start, i]);
      lastSeg = seg;
      if (seg !== '.') {
        if (stackLen + partsLen >= MAX_PATH_STEPS) return -1;
        defineIndex(parts, partsLen++, seg);
      }
    }
    start = i + 1;
  }
  // Preserve POSIX trailing '/' or '/.' directory requirement when no further components follow.
  if (stackLen === 0 && (endsWithSep || lastSeg === '.')) {
    if (stackLen + partsLen >= MAX_PATH_STEPS) return -1;
    defineIndex(parts, partsLen++, '.');
  }
  for (let i = partsLen - 1; i >= 0; i--) {
    defineIndex(stack, stackLen++, parts[i]);
  }
  return stackLen;
}

function lstatMode(path) {
  try {
    return readStatMode(lstatSync(path));
  } catch {
    return -1;
  }
}

/**
 * Continue kernel-style namei resolution from `state` across `stack[0..stackLen-1]`, rejecting:
 * - world-writable target directories/files (even if sticky)
 * - world-writable immediate parent directories of symlinks or final files (even if sticky)
 * - non-sticky world-writable ancestor directories (sticky ancestors such as /tmp remain allowed)
 * - symlink targets ending with '/' or '/.' that resolve to non-directories (ENOTDIR)
 * - symlink chains > MAX_SYMLINKS or steps > MAX_PATH_STEPS across the combined walk
 */
function walkStack(state, stack, stackLen, expectDirectory) {
  while (stackLen > 0) {
    if (++state.steps > MAX_PATH_STEPS) return false;
    const part = stack[--stackLen];
    if (part === '.') {
      if (!isDirMode(state.currentMode)) return false;
      continue;
    }
    if (part === '..') {
      state.current = parentOf(state.current, state.root);
      state.currentMode = lstatMode(state.current);
      if (!isDirMode(state.currentMode) || isNonStickyWorldWritable(state.currentMode)) return false;
      continue;
    }

    const next = appendSegment(state.current, part);
    const nextMode = lstatMode(next);
    if (nextMode < 0) return false;

    if (isLinkMode(nextMode)) {
      // A symlink residing in any world-writable directory (even sticky /tmp) cannot be trusted.
      if (isWorldWritable(state.currentMode)) return false;
      if (++state.symlinks > MAX_SYMLINKS) return false;
      let linkTarget;
      try {
        linkTarget = readlinkSync(next);
      } catch {
        return false;
      }
      if (typeof linkTarget !== 'string' || linkTarget.length === 0 || hasNul(linkTarget)) return false;
      const linkRoot = extractRoot(linkTarget);
      if (linkRoot.length > 0) {
        const rootMode = lstatMode(linkRoot);
        if (!isDirMode(rootMode) || isNonStickyWorldWritable(rootMode)) return false;
        state.root = linkRoot;
        state.current = linkRoot;
        state.currentMode = rootMode;
        stackLen = pushSegmentsReversed(stack, stackLen, nativeApply(nativeSlice, linkTarget, [linkRoot.length]));
      } else {
        stackLen = pushSegmentsReversed(stack, stackLen, linkTarget);
      }
      if (stackLen < 0) return false;
      continue;
    }

    if (stackLen > 0) {
      if (!isDirMode(nextMode) || isNonStickyWorldWritable(nextMode)) return false;
      state.current = next;
      state.currentMode = nextMode;
      continue;
    }

    // Final component reached (confirmed non-symlink).
    if (expectDirectory) {
      if (!isDirMode(nextMode) || isWorldWritable(nextMode)) return false;
      state.current = next;
      state.currentMode = nextMode;
      return true;
    }
    // For a final executable file, its immediate parent directory must not be world-writable (even if sticky).
    if (isWorldWritable(state.currentMode)) return false;
    if (!isRegMode(nextMode) || isWorldWritable(nextMode)) return false;
    state.current = next;
    state.currentMode = nextMode;
    return true;
  }

  // Reached when the path resolved directly to root, or ended with '.' / '..' landing on a directory.
  if (!expectDirectory) return false;
  return isDirMode(state.currentMode) && !isWorldWritable(state.currentMode);
}

/**
 * Resolve a developer tool (git, openssl, anvil) to an absolute executable path for child_process calls.
 * Only absolute PATH entries are searched, and entries or resolved targets/symlinks in world-writable
 * directories or under non-sticky world-writable ancestors are skipped, so a planted binary in /tmp or
 * a relative "." entry is never selected.
 * Throws TOOL_NAME_INVALID for anything but a plain file name and TOOL_NOT_FOUND when no entry qualifies.
 */
export function resolveTool(name, searchPath = process.env.PATH ?? '') {
  if (!isValidToolName(name)) throw new NativeError('TOOL_NAME_INVALID');
  if (typeof searchPath !== 'string') throw new NativeError('TOOL_NOT_FOUND');

  let start = 0;
  const len = searchPath.length;
  for (let i = 0; i <= len; i++) {
    const atEnd = i === len;
    if (!atEnd && nativeApply(nativeSlice, searchPath, [i, i + delimiter.length]) !== delimiter) continue;
    const directory = nativeApply(nativeSlice, searchPath, [start, i]);
    start = i + delimiter.length;
    if (!atEnd && delimiter.length > 1) i += delimiter.length - 1;

    if (directory.length === 0 || hasNul(directory)) continue;
    const root = extractRoot(directory);
    if (root.length === 0) continue;
    const rootMode = lstatMode(root);
    if (!isDirMode(rootMode) || isNonStickyWorldWritable(rootMode)) continue;

    const state = { root, current: root, currentMode: rootMode, symlinks: 0, steps: 0 };
    const dirStack = [];
    const dirStackLen = pushSegmentsReversed(dirStack, 0, nativeApply(nativeSlice, directory, [root.length]));
    if (dirStackLen < 0 || !walkStack(state, dirStack, dirStackLen, true)) continue;
    const resolvedDir = state.current;

    const fileStack = [];
    defineIndex(fileStack, 0, name);
    if (!walkStack(state, fileStack, 1, false)) continue;
    const resolvedCandidate = state.current;
    const returnPath = hasDotDotSegment(directory)
      ? appendSegment(resolvedDir, name)
      : appendSegment(normalizeDirWithoutDotDot(directory, root), name);

    try {
      accessSync(resolvedCandidate, X_OK);
      if (returnPath !== resolvedCandidate) accessSync(returnPath, X_OK);
      return returnPath;
    } catch {
      // Not executable here (or ELOOP/ENAMETOOLONG on returnPath); keep searching remaining fixed entries.
    }
  }
  throw new NativeError('TOOL_NOT_FOUND');
}
