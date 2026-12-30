/**
 * Evidence-manifest binding for the assurance packet.
 *
 * Rows owned by this tooling (docs/execution, packages/governance, ...) are checked strictly against the
 * working tree. Every other row belongs to another owner and is bound to the bytes at the recorded
 * `sourceCommit`: sha256(git show <sourceCommit>:<path>) must equal the recorded hash. Later edits to such a
 * file are reported as `stale`, never as a failure, and a stale row is never evidence that the bytes are current.
 * `sourceCommit` itself must be on main (see `gitAssertOnMain`): bytes bound to an unmerged commit prove nothing,
 * however well their hashes match.
 * Importing this module needs no git; only the default ports run git, always with an argument array.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants as fsConstants, realpathSync } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { types as utilTypes } from 'node:util';
import { resolveTool } from '../lib/tool-path.mjs';

export const MANIFEST_PATH = 'docs/execution/assurance/evidence-manifest.json';
export const MANIFEST_FORMAT = 'p2p-offramp/assurance-local-evidence/v2';
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_PATH_LENGTH = 1024;
export const MAX_SCOPE_LENGTH = 1024;
export const PATH_PATTERN = /^[A-Za-z0-9_./-]+$/;
export const HASH_PATTERN = /^[0-9a-f]{64}$/;
export const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
/** Paths this tooling owns; they are not necessarily present at sourceCommit. */
export const OWNED_PREFIXES = Object.freeze([
  'docs/execution/', 'docs/governance/', 'docs/wiki-source/', 'packages/governance/', 'packages/claims/',
  'scripts/governance/', 'scripts/docs/', 'scripts/lab/', 'scripts/lib/tool-path.mjs',
]);

function isCanonicalPath(path) {
  if (
    typeof path !== 'string'
    || path.length === 0
    || path.length > MAX_PATH_LENGTH
    || !PATH_PATTERN.test(path)
    || path.startsWith('/')
    || path.endsWith('/')
  ) return false;
  for (const segment of path.split('/')) {
    if (segment.length === 0 || segment === '.' || segment === '..') return false;
  }
  return true;
}

export const isOwned = path => isCanonicalPath(path)
  && OWNED_PREFIXES.some(entry => (entry.endsWith('/') ? path.startsWith(entry) && path.length > entry.length : path === entry));
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export class EvidenceRefusal extends Error {
  constructor(code, detail) { super(`${code}: ${detail}`); this.code = code; }
}
export const refuse = (code, detail) => { throw new EvidenceRefusal(code, detail); };
export const safeDetail = value => (typeof value === 'string' ? value : typeof value);

/**
 * The only ref that counts as main. It is read by its exact full name (`show-ref --verify`, no short-name lookup), so no
 * branch or tag called `origin/main` or `refs/remotes/origin/main` can stand in for it, and a symbolic ref is refused.
 * Locally it is whatever was last fetched; in CI it is the fetched GitHub branch (checkout with fetch-depth 0).
 */
export const MAIN_REF = 'refs/remotes/origin/main';

const sameFile = (left, right) => left.dev === right.dev && left.ino === right.ino;
const unchangedStat = (left, right) => sameFile(left, right)
  && left.size === right.size
  && left.mtimeNs === right.mtimeNs
  && left.ctimeNs === right.ctimeNs;
const rootPrefix = base => (base.endsWith(sep) ? base : base + sep);
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// Read genuine %TypedArray% internal slots so own `.length`/`.buffer` overrides, subclasses, and Proxies fail closed.
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const viewBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, 'buffer').get;
const viewByteOffset = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteOffset').get;
const viewByteLength = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteLength').get;

export function assertGenuineBytes(bytes, maxBytes, unavailableCode, detail, oversizeDetail = detail) {
  let buffer;
  let byteOffset;
  let byteLength;
  try {
    if (!utilTypes.isUint8Array(bytes)) refuse(unavailableCode, detail);
    buffer = viewBuffer.call(bytes);
    byteOffset = viewByteOffset.call(bytes);
    byteLength = viewByteLength.call(bytes);
  } catch (error) {
    if (error instanceof EvidenceRefusal) throw error;
    refuse(unavailableCode, detail);
  }
  if (typeof byteLength !== 'number' || !Number.isSafeInteger(byteLength) || byteLength < 0) {
    refuse(unavailableCode, detail);
  }
  if (byteLength > maxBytes) refuse('FILE_TOO_LARGE', oversizeDetail);
  try {
    if (buffer.detached) refuse(unavailableCode, detail);
    return new Uint8Array(buffer, byteOffset, byteLength);
  } catch (error) {
    if (error instanceof EvidenceRefusal) throw error;
    return refuse(unavailableCode, detail);
  }
}

export function decodeStrictUtf8(bytes, detail = 'utf8') {
  const genuine = assertGenuineBytes(bytes, MAX_FILE_BYTES, 'INVALID_MANIFEST', detail, detail);
  try { return utf8Decoder.decode(genuine); } catch { return refuse('INVALID_MANIFEST', detail); }
}

/**
 * Refuse unless `commit` names a commit object that is `MAIN_REF` or one of its ancestors, in the repository whose top
 * level is `root`. Fail-closed: another repository found above `root`, a shallow history, a missing or symbolic ref, an
 * object that is absent or not a commit, and any other git error are refusals, never a pass.
 */
export function gitAssertOnMain(root, commit) {
  if (typeof commit !== 'string' || !COMMIT_PATTERN.test(commit)) refuse('INVALID_COMMIT', safeDetail(commit));
  const git = args => execFileSync(resolveTool('git'), args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const answer = (args, code, detail) => { try { return git(args); } catch { return refuse(code, detail); } };
  // Git would otherwise answer from any repository found by walking up from a directory without its own .git.
  const top = answer(['rev-parse', '--show-toplevel'], 'MAIN_ANCESTRY_UNAVAILABLE', 'no git repository');
  let topReal;
  let rootReal;
  try { topReal = realpathSync(top); rootReal = realpathSync(root); }
  catch { return refuse('MAIN_ANCESTRY_UNAVAILABLE', 'root unavailable'); }
  if (topReal !== rootReal) refuse('MAIN_ANCESTRY_UNAVAILABLE', 'root is not the repository top level');
  // A shallow history can hide the path from a merged commit to main; refuse it instead of a misleading answer.
  const shallow = answer(['rev-parse', '--is-shallow-repository'], 'MAIN_ANCESTRY_UNAVAILABLE', 'shallow state unknown');
  if (shallow !== 'false') refuse('SHALLOW_HISTORY', 'full history is required (fetch-depth 0)');
  let symbolic = true;
  try { git(['symbolic-ref', '--quiet', MAIN_REF]); } catch { symbolic = false; }
  if (symbolic) refuse('MAIN_REF_UNAVAILABLE', `${MAIN_REF} is a symbolic ref`);
  const main = answer(['show-ref', '--verify', '--hash', MAIN_REF], 'MAIN_REF_UNAVAILABLE', MAIN_REF);
  if (!COMMIT_PATTERN.test(main) || answer(['cat-file', '-t', main], 'MAIN_REF_UNAVAILABLE', MAIN_REF) !== 'commit') refuse('MAIN_REF_UNAVAILABLE', MAIN_REF);
  // The id must be a commit itself: `git show <tree or tag id>:<path>` would read bytes no main commit binds.
  if (answer(['cat-file', '-t', commit], 'MAIN_ANCESTRY_UNAVAILABLE', commit) !== 'commit') refuse('INVALID_COMMIT', commit);
  // Exit status 1 means "not an ancestor". Once both ids are known commits no other failure is expected; any that
  // happens is still not an answer.
  try { git(['merge-base', '--is-ancestor', commit, main]); }
  catch (error) { return refuse(error?.status === 1 ? 'COMMIT_NOT_ON_MAIN' : 'MAIN_ANCESTRY_UNAVAILABLE', commit); }
  return commit;
}

export function validPath(path) {
  if (!isCanonicalPath(path)) refuse('INVALID_PATH', safeDetail(path));
}

/** Regular-file blob bytes of `path` at `commit`, via git plumbing with mode/type and size checks. */
export function gitReadCommitted(root, commit, path) {
  if (typeof commit !== 'string' || !COMMIT_PATTERN.test(commit)) refuse('INVALID_COMMIT', safeDetail(commit));
  validPath(path);
  let treeLine;
  try {
    treeLine = execFileSync(resolveTool('git'), ['--literal-pathspecs', 'ls-tree', '--full-tree', '-z', commit, '--', path], {
      cwd: root, encoding: 'utf8', maxBuffer: 65536, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return refuse('COMMITTED_BYTES_UNAVAILABLE', `${commit}:${path}`);
  }
  const entries = treeLine.split('\0').filter(Boolean);
  if (entries.length !== 1) refuse('COMMITTED_BYTES_UNAVAILABLE', `${commit}:${path}`);
  const parsed = /^([0-7]{6}) (blob|tree|commit) ([0-9a-f]{40})\t(.+)$/.exec(entries[0]);
  if (!parsed || parsed[4] !== path) refuse('COMMITTED_BYTES_UNAVAILABLE', `${commit}:${path}`);
  const [, mode, type, blobSha] = parsed;
  if (mode === '120000') refuse('SYMLINK_FORBIDDEN', path);
  if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) refuse('NOT_A_FILE', path);
  let sizeText;
  try {
    sizeText = execFileSync(resolveTool('git'), ['cat-file', '-s', blobSha], {
      cwd: root, encoding: 'utf8', maxBuffer: 1024, stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return refuse('COMMITTED_BYTES_UNAVAILABLE', `${commit}:${path}`);
  }
  if (!/^(0|[1-9][0-9]*)$/.test(sizeText)) refuse('COMMITTED_BYTES_UNAVAILABLE', `${commit}:${path}`);
  const size = Number(sizeText);
  if (!Number.isSafeInteger(size) || size > MAX_FILE_BYTES) refuse('FILE_TOO_LARGE', path);
  let bytes;
  try {
    bytes = execFileSync(resolveTool('git'), ['cat-file', 'blob', blobSha], {
      cwd: root, maxBuffer: MAX_FILE_BYTES + 1, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    if (error?.code === 'ENOBUFS' || error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') refuse('FILE_TOO_LARGE', path);
    return refuse('COMMITTED_BYTES_UNAVAILABLE', `${commit}:${path}`);
  }
  if (bytes.length > MAX_FILE_BYTES) refuse('FILE_TOO_LARGE', path);
  return bytes;
}

export async function canonicalBase(root, detail = MANIFEST_PATH) {
  if (typeof root !== 'string' || root.length === 0) refuse('MISSING_FILE', detail);
  try { return await realpath(root); } catch { return refuse('MISSING_FILE', detail); }
}

async function refuseSymlink(base, prefix, current, path) {
  let resolved = null;
  try { resolved = await realpath(current); } catch { /* dangling symlink */ }
  if (resolved !== null && resolved !== base && !resolved.startsWith(prefix)) refuse('ESCAPES_REPOSITORY', path);
  refuse('SYMLINK_FORBIDDEN', path);
}

/** Re-walk segments on ENOENT so a symlink swapped in mid-flight is never misclassified as optional-missing. */
async function assertNoSymlinkOnMissing(base, path) {
  const prefix = rootPrefix(base);
  const segments = path.split('/');
  let current = base;
  for (let i = 0; i < segments.length; i++) {
    current = resolve(current, segments[i]);
    let info;
    try { info = await lstat(current); }
    catch (error) {
      if (error?.code === 'ENOENT') return;
      if (error?.code === 'ELOOP') refuse('SYMLINK_FORBIDDEN', path);
      if (error?.code === 'ENOTDIR') refuse('NOT_A_FILE', path);
      refuse('MISSING_FILE', path);
    }
    if (info.isSymbolicLink()) await refuseSymlink(base, prefix, current, path);
    if (i < segments.length - 1 && !info.isDirectory()) refuse('NOT_A_FILE', path);
  }
}

async function resolveNoSymlinkPath(base, path, optional) {
  const prefix = rootPrefix(base);
  const segments = path.split('/');
  let current = base;
  for (let i = 0; i < segments.length; i++) {
    current = resolve(current, segments[i]);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error?.code === 'ENOENT') return optional ? null : refuse('MISSING_FILE', path);
      if (error?.code === 'ELOOP') refuse('SYMLINK_FORBIDDEN', path);
      if (error?.code === 'ENOTDIR') refuse('NOT_A_FILE', path);
      return refuse('MISSING_FILE', path);
    }
    if (info.isSymbolicLink()) await refuseSymlink(base, prefix, current, path);
    if (i < segments.length - 1) {
      if (!info.isDirectory()) refuse('NOT_A_FILE', path);
    } else {
      if (!info.isFile()) refuse('NOT_A_FILE', path);
      if (info.size > MAX_FILE_BYTES) refuse('FILE_TOO_LARGE', path);
    }
  }
  if (!current.startsWith(prefix)) refuse('ESCAPES_REPOSITORY', path);
  let real;
  try { real = await realpath(current); }
  catch (error) {
    if (error?.code === 'ELOOP') refuse('SYMLINK_FORBIDDEN', path);
    if (error?.code === 'ENOTDIR') refuse('NOT_A_FILE', path);
    if (error?.code === 'ENOENT') {
      await assertNoSymlinkOnMissing(base, path);
      return optional ? null : refuse('MISSING_FILE', path);
    }
    return refuse('MISSING_FILE', path);
  }
  if (real !== base && !real.startsWith(prefix)) refuse('ESCAPES_REPOSITORY', path);
  if (real !== current) refuse('SYMLINK_FORBIDDEN', path);
  return current;
}

/** Resolve a row to a contained, symlink-free regular file; returns null only on non-symlink ENOENT when `optional`. */
export async function rowTarget(root, path, optional = false) {
  validPath(path);
  const base = await canonicalBase(root, path);
  return resolveNoSymlinkPath(base, path, optional);
}

/**
 * TOCTOU-hardened bounded read returning `{ target, bytes, stat }` (or `null` on non-symlink ENOENT when `optional`).
 * Refuses symlinks (including dangling symlinks even when `optional`), FIFOs/devices/directories, oversize files, and
 * concurrent swaps during the read.
 */
export async function readContainedFileWithStat(root, path, optional = false) {
  validPath(path);
  const base = await canonicalBase(root, path);
  const target = await resolveNoSymlinkPath(base, path, optional);
  if (target === null) return null;
  const flags = (fsConstants.O_RDONLY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let handle;
  try {
    handle = await open(target, flags);
  } catch (error) {
    if (error?.code === 'ELOOP') refuse('SYMLINK_FORBIDDEN', path);
    if (error?.code === 'EISDIR' || error?.code === 'ENXIO' || error?.code === 'ENOTDIR') refuse('NOT_A_FILE', path);
    if (error?.code === 'ENOENT') {
      await assertNoSymlinkOnMissing(base, path);
      return optional ? null : refuse('MISSING_FILE', path);
    }
    return refuse('MISSING_FILE', path);
  }
  try {
    let before;
    try { before = await handle.stat({ bigint: true }); } catch { return refuse('MISSING_FILE', path); }
    if (!before.isFile()) refuse('NOT_A_FILE', path);
    if (before.size > BigInt(MAX_FILE_BYTES)) refuse('FILE_TOO_LARGE', path);
    const verifyIdentity = async () => {
      let baseNow;
      try { baseNow = await realpath(base); } catch { return refuse('ESCAPES_REPOSITORY', path); }
      if (baseNow !== base) refuse('ESCAPES_REPOSITORY', path);
      const checked = await resolveNoSymlinkPath(base, path, false);
      if (checked !== target) refuse('SYMLINK_FORBIDDEN', path);
      let named;
      try { named = await lstat(target, { bigint: true }); } catch { return refuse('FILE_CHANGED_DURING_READ', path); }
      if (!named.isFile() || !sameFile(named, before)) refuse('FILE_CHANGED_DURING_READ', path);
    };
    await verifyIdentity();
    const chunks = [];
    const scratch = Buffer.alloc(65536);
    let total = 0;
    for (;;) {
      const toRead = Math.min(scratch.length, MAX_FILE_BYTES - total + 1);
      let bytesRead;
      try { ({ bytesRead } = await handle.read(scratch, 0, toRead, null)); }
      catch { return refuse('FILE_CHANGED_DURING_READ', path); }
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_FILE_BYTES) refuse('FILE_TOO_LARGE', path);
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    let after;
    try { after = await handle.stat({ bigint: true }); } catch { return refuse('FILE_CHANGED_DURING_READ', path); }
    await verifyIdentity();
    if (!unchangedStat(before, after) || BigInt(total) !== before.size) refuse('FILE_CHANGED_DURING_READ', path);
    return { target, bytes: Buffer.concat(chunks, total), stat: before };
  } finally {
    await handle.close();
  }
}

export async function readContainedFile(root, path, optional = false) {
  const result = await readContainedFileWithStat(root, path, optional);
  return result === null ? null : result.bytes;
}

/**
 * TOCTOU-hardened overwrite of a contained regular file. Opens with O_WRONLY | O_NOFOLLOW | O_NONBLOCK (no O_TRUNC),
 * verifies regular-file type, symlink-free containment, and unchanged inode/mtime/ctime against `expectedStat` BEFORE
 * truncating or writing any bytes.
 */
export async function writeContainedFile(root, path, content, expectedStat = null) {
  validPath(path);
  const base = await canonicalBase(root, path);
  const target = await resolveNoSymlinkPath(base, path, false);
  const flags = (fsConstants.O_WRONLY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let handle;
  try {
    handle = await open(target, flags);
  } catch (error) {
    if (error?.code === 'ELOOP') refuse('SYMLINK_FORBIDDEN', path);
    if (error?.code === 'EISDIR' || error?.code === 'ENXIO' || error?.code === 'ENOTDIR') refuse('NOT_A_FILE', path);
    if (error?.code === 'ENOENT') {
      await assertNoSymlinkOnMissing(base, path);
      refuse('MISSING_FILE', path);
    }
    return refuse('WRITE_FAILED', path);
  }
  try {
    let opened;
    try { opened = await handle.stat({ bigint: true }); } catch { return refuse('WRITE_FAILED', path); }
    if (!opened.isFile()) refuse('NOT_A_FILE', path);
    let baseNow;
    try { baseNow = await realpath(base); } catch { return refuse('ESCAPES_REPOSITORY', path); }
    if (baseNow !== base) refuse('ESCAPES_REPOSITORY', path);
    const checked = await resolveNoSymlinkPath(base, path, false);
    if (checked !== target) refuse('SYMLINK_FORBIDDEN', path);
    let named;
    try { named = await lstat(target, { bigint: true }); } catch { return refuse('FILE_CHANGED_DURING_READ', path); }
    if (!named.isFile() || !sameFile(named, opened)) refuse('FILE_CHANGED_DURING_READ', path);
    if (expectedStat !== null && !unchangedStat(expectedStat, opened)) refuse('FILE_CHANGED_DURING_READ', path);
    try {
      await handle.truncate(0);
      await handle.writeFile(content, 'utf8');
    } catch (error) {
      if (error instanceof EvidenceRefusal) throw error;
      refuse('WRITE_FAILED', path);
    }
  } finally {
    await handle.close();
  }
}

const NUMBER_STICKY = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;

/** Pure-JS strict RFC 8259 JSON parser: rejects BOM, lone surrogates, duplicate keys, prototype keys, and deep graphs. */
class StrictJsonParser {
  #index = 0;
  #nodes = 0;
  #source;
  constructor(source) { this.#source = source; }
  #ws() {
    while (this.#index < this.#source.length) {
      const code = this.#source.charCodeAt(this.#index);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) this.#index++;
      else break;
    }
  }
  #string() {
    const start = this.#index++;
    for (;;) {
      if (this.#index >= this.#source.length) refuse('INVALID_MANIFEST', 'unterminated string');
      const code = this.#source.charCodeAt(this.#index++);
      if (code < 0x20) refuse('INVALID_MANIFEST', 'control char in string');
      if (code === 0x5c) { // backslash
        if (this.#index >= this.#source.length) refuse('INVALID_MANIFEST', 'unterminated escape');
        this.#index++;
      } else if (code === 0x22) { // quote
        let decoded;
        try { decoded = JSON.parse(this.#source.slice(start, this.#index)); }
        catch { return refuse('INVALID_MANIFEST', 'invalid string'); }
        if (typeof decoded !== 'string' || !decoded.isWellFormed()) refuse('INVALID_MANIFEST', 'invalid utf-16');
        return decoded;
      }
    }
  }
  #literal(word, value) {
    if (this.#source.startsWith(word, this.#index)) { this.#index += word.length; return value; }
    return refuse('INVALID_MANIFEST', 'invalid literal');
  }
  #value(depth) {
    if (depth > 16 || ++this.#nodes > 20_000) refuse('INVALID_MANIFEST', 'nesting limit');
    this.#ws();
    if (this.#index >= this.#source.length) refuse('INVALID_MANIFEST', 'unexpected end');
    const ch = this.#source[this.#index];
    if (ch === '"') return this.#string();
    if (ch === 't') return this.#literal('true', true);
    if (ch === 'f') return this.#literal('false', false);
    if (ch === 'n') return this.#literal('null', null);
    if (ch === '[') {
      this.#index++; this.#ws();
      const items = [];
      if (this.#source[this.#index] === ']') { this.#index++; return items; }
      for (;;) {
        items.push(this.#value(depth + 1)); this.#ws();
        const sepChar = this.#source[this.#index++];
        if (sepChar === ']') return items;
        if (sepChar !== ',' || items.length >= 256) refuse('INVALID_MANIFEST', 'array syntax');
      }
    }
    if (ch === '{') {
      this.#index++; this.#ws();
      const obj = Object.create(null);
      if (this.#source[this.#index] === '}') { this.#index++; return obj; }
      for (let count = 0; ; count++) {
        this.#ws();
        if (this.#source[this.#index] !== '"' || count >= 32) refuse('INVALID_MANIFEST', 'object key');
        const key = this.#string();
        if (Object.hasOwn(obj, key)) refuse('INVALID_MANIFEST', `duplicate key ${key}`);
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') refuse('INVALID_MANIFEST', 'forbidden key');
        this.#ws();
        if (this.#source[this.#index++] !== ':') refuse('INVALID_MANIFEST', 'missing colon');
        obj[key] = this.#value(depth + 1); this.#ws();
        const sepChar = this.#source[this.#index++];
        if (sepChar === '}') return obj;
        if (sepChar !== ',') refuse('INVALID_MANIFEST', 'object syntax');
      }
    }
    NUMBER_STICKY.lastIndex = this.#index;
    const match = NUMBER_STICKY.exec(this.#source);
    if (!match) refuse('INVALID_MANIFEST', 'not JSON');
    const num = Number(match[0]);
    if (!Number.isFinite(num)) refuse('INVALID_MANIFEST', 'invalid number');
    this.#index += match[0].length;
    return num;
  }
  parse() {
    const value = this.#value(0);
    this.#ws();
    if (this.#index !== this.#source.length) refuse('INVALID_MANIFEST', 'trailing input');
    return value;
  }
}

/** Shape check shared by the checker and the refresh tool. Returns the parsed manifest. */
export function parseManifest(original) {
  if (typeof original !== 'string' || original.length === 0 || original.length > MAX_FILE_BYTES) {
    refuse('INVALID_MANIFEST', 'not JSON');
  }
  if (original.charCodeAt(0) === 0xfeff) refuse('INVALID_MANIFEST', 'bom');
  if (!original.isWellFormed()) refuse('INVALID_MANIFEST', 'invalid utf-16');
  const manifest = new StrictJsonParser(original).parse();
  const keys = manifest !== null && typeof manifest === 'object' && !Array.isArray(manifest) ? Object.keys(manifest).sort().join() : '';
  if (keys !== 'files,format,scope,sourceCommit') refuse('INVALID_MANIFEST', 'keys');
  if (manifest.format !== MANIFEST_FORMAT || !Array.isArray(manifest.files)) refuse('INVALID_MANIFEST', 'format');
  if (
    typeof manifest.scope !== 'string'
    || manifest.scope.trim().length === 0
    || manifest.scope.length > MAX_SCOPE_LENGTH
    || /[\u0000-\u001f\u007f]/.test(manifest.scope)
  ) refuse('INVALID_MANIFEST', 'scope');
  if (typeof manifest.sourceCommit !== 'string' || !COMMIT_PATTERN.test(manifest.sourceCommit)) refuse('INVALID_MANIFEST', 'sourceCommit');
  if (manifest.files.length <= 5 || manifest.files.length > 64) refuse('INVALID_MANIFEST', 'row count');
  const listed = new Set();
  for (const row of manifest.files) {
    const rowKeys = row !== null && typeof row === 'object' && !Array.isArray(row) ? Object.keys(row) : [];
    if (rowKeys.length !== 2 || rowKeys[0] !== 'path' || rowKeys[1] !== 'sha256') refuse('INVALID_MANIFEST', 'row shape');
    if (typeof row.sha256 !== 'string' || !HASH_PATTERN.test(row.sha256)) refuse('INVALID_MANIFEST', 'row hash');
    validPath(row.path);
    if (listed.has(row.path)) refuse('DUPLICATE_PATH', row.path);
    listed.add(row.path);
  }
  return manifest;
}

/**
 * Verify the manifest. Throws EvidenceRefusal on a structural problem, a sourceCommit that is not on main, an owned
 * row that no longer matches the working tree, or a recorded hash that does not match the bytes at sourceCommit.
 * Returns the stale rows. Only `allowLocal: true` skips the main-ancestry check; it exists for fixtures, and the
 * maintained entry points never pass it.
 */
export async function checkEvidenceBinding({
  root, allowLocal = false, readCommitted = null,
} = {}) {
  const base = await canonicalBase(root, MANIFEST_PATH);
  const readCommittedBytes = readCommitted ?? ((commit, path) => gitReadCommitted(base, commit, path));
  const manifest = parseManifest(decodeStrictUtf8(await readContainedFile(base, MANIFEST_PATH), MANIFEST_PATH));
  // Ancestry comes before any row: matching hashes at an unmerged commit are not evidence.
  const mainAncestry = allowLocal === true ? 'skipped-allow-local' : (gitAssertOnMain(base, manifest.sourceCommit), 'checked');
  const stale = [];
  let owned = 0, bound = 0;
  for (const row of manifest.files) {
    if (isOwned(row.path)) {
      owned++;
      const bytes = await readContainedFile(base, row.path);
      if (sha256(bytes) !== row.sha256) refuse('OWNED_ROW_MISMATCH', row.path);
      continue;
    }
    bound++;
    const committed = assertGenuineBytes(
      readCommittedBytes(manifest.sourceCommit, row.path),
      MAX_FILE_BYTES,
      'COMMITTED_BYTES_UNAVAILABLE',
      `${manifest.sourceCommit}:${row.path}`,
      row.path,
    );
    if (sha256(committed) !== row.sha256) refuse('RECORDED_HASH_MISMATCH', row.path);
    const local = await readContainedFile(base, row.path, true);
    if (local === null || sha256(local) !== row.sha256) stale.push(row.path);
  }
  return { sourceCommit: manifest.sourceCommit, mainAncestry, rows: manifest.files.length, owned, bound, stale: stale.sort() };
}
