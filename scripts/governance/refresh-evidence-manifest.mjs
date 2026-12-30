/**
 * Refresh SHA-256 rows of docs/execution/assurance/evidence-manifest.json.
 *
 * Packet integrity only: a refreshed row says the manifest binds specific bytes, never that the file was
 * reviewed, reproduced or verified. Rows are never added, removed or reordered, and a missing or escaping file
 * is refused rather than dropped. Only hash strings (and, with --commit, `sourceCommit`) are rewritten in
 * place, so every other byte of the JSON is preserved.
 *
 *  - Owned rows (see evidence.mjs) bind the current working-tree bytes.
 *  - All other rows bind the bytes at `sourceCommit`. Without --commit they must already match it; with
 *    --commit <rev> the manifest is moved to that commit.
 *  - Either way the target commit must be refs/remotes/origin/main or one of its ancestors, so CI can resolve it
 *    and unmerged bytes are never bound. A shallow history or a missing ref is refused. --allow-local skips only
 *    that ancestry check and is for fixtures; `check:governance` never passes it.
 *
 * Usage: node scripts/governance/refresh-evidence-manifest.mjs [--check] [--commit <rev>] [--allow-local] [path ...]
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/is-main.mjs';
import { resolveTool } from '../lib/tool-path.mjs';
import {
  COMMIT_PATTERN, EvidenceRefusal, MANIFEST_PATH, MAX_FILE_BYTES, assertGenuineBytes, canonicalBase, decodeStrictUtf8,
  gitAssertOnMain, gitReadCommitted, isOwned, parseManifest, readContainedFile, readContainedFileWithStat, refuse,
  rowTarget, safeDetail, sha256, writeContainedFile,
} from './evidence.mjs';

export { MANIFEST_PATH, EvidenceRefusal as ManifestRefusal } from './evidence.mjs';
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const git = (root, ...args) => execFileSync(resolveTool('git'), args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function resolveCommit(root, revision) {
  if (typeof revision !== 'string' || !/^[A-Za-z0-9_./~^-]{1,128}$/.test(revision) || revision.startsWith('-')) refuse('INVALID_COMMIT', safeDetail(revision));
  let commit;
  try { commit = git(root, 'rev-parse', '--verify', `${revision}^{commit}`); } catch { return refuse('INVALID_COMMIT', revision); }
  if (!COMMIT_PATTERN.test(commit)) refuse('INVALID_COMMIT', revision);
  return commit;
}

/** Strict single-pass CLI flag parser; refuses unknown flags, duplicate flags, and missing/flag-like values. */
export function parseCliArgs(argv) {
  if (!Array.isArray(argv)) refuse('INVALID_ARGUMENTS', 'argv');
  let check = false;
  let allowLocal = false;
  let commit = null;
  const paths = [];
  let positionalOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (typeof arg !== 'string' || arg.length === 0) refuse('INVALID_ARGUMENTS', 'empty argument');
    if (!positionalOnly && arg === '--') {
      positionalOnly = true;
      continue;
    }
    if (!positionalOnly && arg.startsWith('-')) {
      if (arg === '--check') {
        if (check) refuse('INVALID_ARGUMENTS', 'duplicate --check');
        check = true;
      } else if (arg === '--allow-local') {
        if (allowLocal) refuse('INVALID_ARGUMENTS', 'duplicate --allow-local');
        allowLocal = true;
      } else if (arg === '--commit') {
        if (commit !== null) refuse('INVALID_ARGUMENTS', 'duplicate --commit');
        if (i + 1 >= argv.length) refuse('INVALID_ARGUMENTS', 'missing --commit value');
        const value = argv[++i];
        if (typeof value !== 'string' || value.length === 0 || value.startsWith('-')) {
          refuse('INVALID_ARGUMENTS', 'invalid --commit value');
        }
        commit = value;
      } else {
        refuse('INVALID_ARGUMENTS', arg);
      }
      continue;
    }
    paths.push(arg);
  }
  return { check, allowLocal, commit, paths: paths.length ? paths : null };
}

/**
 * Computes (and unless `check`, writes) the refreshed manifest.
 * Returns { changed: [{ path, old, new }], text, written }. Throws EvidenceRefusal on any refused input.
 * `readCommitted(commit, path)` is injectable for tests; it defaults to `git show` plumbing.
 */
export async function refreshEvidenceManifest({
  root, paths = null, check = false, commit = null, allowLocal = false,
  readCommitted = null,
} = {}) {
  const canonicalRoot = await canonicalBase(root, MANIFEST_PATH);
  const readCommittedBytes = readCommitted ?? ((sha, path) => gitReadCommitted(canonicalRoot, sha, path));
  const manifestRead = await readContainedFileWithStat(canonicalRoot, MANIFEST_PATH, false);
  const original = decodeStrictUtf8(manifestRead.bytes, MANIFEST_PATH);
  const manifest = parseManifest(original);
  const listed = new Set(manifest.files.map(row => row.path));
  // The tool never adds rows: a requested path must already be listed.
  const selected = paths === null ? null : new Set(paths);
  for (const path of selected ?? []) if (!listed.has(path)) refuse('NOT_IN_MANIFEST', safeDetail(path));

  const target = commit === null ? manifest.sourceCommit : resolveCommit(canonicalRoot, commit);
  // Moving sourceCommit with a partial path subset would leave unselected non-owned rows bound to the old commit.
  if (target !== manifest.sourceCommit && selected !== null) {
    refuse('INVALID_ARGUMENTS', 'cannot combine --commit move with partial path selection');
  }
  // The recorded commit is checked as strictly as a new one: --check must not pass a manifest bound off main.
  if (allowLocal !== true) gitAssertOnMain(canonicalRoot, target);
  const changed = [];
  const rowChanges = [];
  let text = original;
  if (target !== manifest.sourceCommit) {
    const commitPattern = new RegExp(`("sourceCommit"\\s*:\\s*")${manifest.sourceCommit}(")`, 'g');
    const matches = text.match(commitPattern);
    if (matches === null || matches.length !== 1) refuse('INVALID_MANIFEST', 'unlocatable sourceCommit');
    text = text.replace(commitPattern, (_match, head, tail) => `${head}${target}${tail}`);
    changed.push({ path: 'sourceCommit', old: manifest.sourceCommit, new: target });
  }
  for (const row of manifest.files) {
    // Every row is contained and present even when not selected: a missing or symlinked file is refused, never dropped.
    const owned = isOwned(row.path);
    const isSelected = selected === null || selected.has(row.path);
    let bytes;
    if (owned) {
      if (isSelected) {
        bytes = await readContainedFile(canonicalRoot, row.path, false);
      } else {
        await rowTarget(canonicalRoot, row.path, false);
        continue;
      }
    } else {
      await rowTarget(canonicalRoot, row.path, true);
      if (!isSelected) continue;
      // Non-owned rows record the committed bytes; moving to a new commit rewrites them, staying never does.
      bytes = assertGenuineBytes(
        readCommittedBytes(target, row.path),
        MAX_FILE_BYTES,
        'COMMITTED_BYTES_UNAVAILABLE',
        `${target}:${row.path}`,
        row.path,
      );
    }
    const digest = sha256(bytes);
    if (digest === row.sha256) continue;
    if (!owned && target === manifest.sourceCommit) refuse('RECORDED_HASH_MISMATCH', row.path);
    const pattern = new RegExp(`("path"\\s*:\\s*"${escapeRegExp(row.path)}"\\s*,\\s*"sha256"\\s*:\\s*")${row.sha256}(")`, 'g');
    const matches = text.match(pattern);
    if (matches === null || matches.length !== 1) refuse('INVALID_MANIFEST', `unlocatable row ${row.path}`);
    text = text.replace(pattern, (_match, head, tail) => `${head}${digest}${tail}`);
    const change = { path: row.path, old: row.sha256, new: digest };
    changed.push(change);
    rowChanges.push(change);
  }

  // Invariant: the output differs from the input only in sourceCommit and changed hash strings, same rows in order.
  const expected = structuredClone(manifest);
  expected.sourceCommit = target;
  for (const change of rowChanges) {
    expected.files.find(row => row.path === change.path).sha256 = change.new;
  }
  if (JSON.stringify(parseManifest(text)) !== JSON.stringify(expected)) refuse('INTERNAL_INVARIANT', 'unexpected rewrite');
  const written = !check && changed.length > 0;
  if (written) await writeContainedFile(canonicalRoot, MANIFEST_PATH, text, manifestRead.stat);
  return { changed, text, written };
}

if (isMain(import.meta.url)) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  try {
    const { check, allowLocal, commit, paths } = parseCliArgs(process.argv.slice(2));
    if (allowLocal) console.error('warning: --allow-local skips the origin/main ancestry check; use it only for fixtures');
    const result = await refreshEvidenceManifest({ root, paths, check, commit, allowLocal });
    for (const change of result.changed) console.log(`${check ? 'stale' : 'refreshed'} ${change.path} ${change.old} -> ${change.new}`);
    if (result.changed.length === 0) console.log('evidence manifest current');
    if (check && result.changed.length > 0) process.exitCode = 1;
  } catch (error) {
    console.error(`refused ${error instanceof EvidenceRefusal ? error.message : 'REFRESH_FAILED'}`);
    process.exitCode = 2;
  }
}
