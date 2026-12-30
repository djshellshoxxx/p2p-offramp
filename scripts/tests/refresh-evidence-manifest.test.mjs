import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { MANIFEST_PATH, parseCliArgs, refreshEvidenceManifest } from '../governance/refresh-evidence-manifest.mjs';
import {
  MAX_FILE_BYTES, checkEvidenceBinding, gitReadCommitted, isOwned, parseManifest, readContainedFile, rowTarget, validPath,
} from '../governance/evidence.mjs';
import { resolveTool } from '../lib/tool-path.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
// Owned paths bind the working tree; the non-owned (sourceCommit) behaviour is covered below.
const names = Array.from({ length: 7 }, (_, i) => `docs/execution/fixture/file-${i}.txt`);
const COMMIT = 'a'.repeat(40);
/** Injected committed-bytes port: the fixture's files as first written. */
const committed = (_commit, path) => Buffer.from(`bytes of ${path}\n`);

/** A temporary repository with seven bound files and a manifest in the repository's own layout. */
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'p2p-evidence-manifest-')));
  const files = [];
  for (const name of names) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), `bytes of ${name}\n`);
    files.push({ path: name, sha256: sha(`bytes of ${name}\n`) });
  }
  const manifest = { format: 'p2p-offramp/assurance-local-evidence/v2', scope: 'fixture', sourceCommit: COMMIT, files };
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  await mkdir(dirname(join(root, MANIFEST_PATH)), { recursive: true });
  await writeFile(join(root, MANIFEST_PATH), text);
  return { root, text, cleanup: () => rm(root, { recursive: true, force: true }) };
}
const manifestText = root => readFile(join(root, MANIFEST_PATH), 'utf8');

test('a no-op run on a temp copy of the real manifest and its files is byte-identical', async () => {
  const repo = await realpath(new URL('../../', import.meta.url));
  const real = await readFile(join(repo, MANIFEST_PATH), 'utf8');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'p2p-evidence-copy-')));
  try {
    for (const path of [MANIFEST_PATH, ...JSON.parse(real).files.map(row => row.path)]) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      try { await copyFile(join(repo, path), join(root, path)); } catch { /* a non-owned file may be gone; its row binds sourceCommit */ }
    }
    // The copy has no git history, so its ancestry check is explicitly skipped; check:governance covers the real
    // sourceCommit. A first run settles any row made stale by uncommitted work; it may change hash strings only.
    const first = await refreshEvidenceManifest({ root, allowLocal: true, readCommitted: (commit, path) => gitReadCommitted(repo, commit, path) });
    let expected = real;
    // Anchor each expected replacement on its path: several rows can share a hash (for example of "[]").
    const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const change of first.changed) {
      const row = new RegExp(`("path":\\s*"${escape(change.path)}",\\s*"sha256":\\s*")${change.old}(")`, 'g');
      assert.equal((expected.match(row) ?? []).length, 1, `exactly one row for ${change.path}`);
      expected = expected.replace(row, (_match, head, tail) => `${head}${change.new}${tail}`);
    }
    assert.equal(await manifestText(root), expected);
    const settled = await manifestText(root);
    const second = await refreshEvidenceManifest({ root, allowLocal: true, readCommitted: (commit, path) => gitReadCommitted(repo, commit, path) });
    assert.deepEqual(second.changed, []);
    assert.equal(second.written, false);
    assert.equal(second.text, settled);
    assert.equal(await manifestText(root), settled, 'byte-identical after a no-op run');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a changed file updates only its row; --check reports it without writing', async () => {
  const { root, text, cleanup } = await fixture();
  try {
    await writeFile(join(root, names[3]), 'changed bytes\n');
    // No git repository: the main-ancestry check refuses unless a fixture opts out explicitly.
    await assert.rejects(refreshEvidenceManifest({ root, check: true }), { code: 'MAIN_ANCESTRY_UNAVAILABLE' });
    const checked = await refreshEvidenceManifest({ root, check: true, allowLocal: true });
    const row = { path: names[3], old: sha(`bytes of ${names[3]}\n`), new: sha('changed bytes\n') };
    assert.deepEqual(checked.changed, [row]);
    assert.equal(checked.written, false);
    assert.equal(await manifestText(root), text, 'check mode never writes');
    const result = await refreshEvidenceManifest({ root, allowLocal: true });
    assert.equal(result.written, true);
    const after = await manifestText(root);
    assert.equal(after, text.replace(row.old, row.new), 'only that hash changed');
    assert.deepEqual((await refreshEvidenceManifest({ root, check: true, allowLocal: true })).changed, []);
  } finally { await cleanup(); }
});

test('adding or removing a path is refused and leaves the manifest unchanged', async () => {
  const { root, text, cleanup } = await fixture();
  try {
    await mkdir(join(root, 'evidence'), { recursive: true }).then(() => writeFile(join(root, 'evidence/new.txt'), 'new\n'));
    await assert.rejects(refreshEvidenceManifest({ root, paths: ['evidence/new.txt'], allowLocal: true }), { code: 'NOT_IN_MANIFEST' });
    await unlink(join(root, names[2]));
    await assert.rejects(refreshEvidenceManifest({ root, allowLocal: true }), { code: 'MISSING_FILE' });
    assert.equal(await manifestText(root), text);
  } finally { await cleanup(); }
});

test('a path or symlink escaping the repository is refused', async () => {
  const { root, text, cleanup } = await fixture();
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'p2p-evidence-outside-')));
  try {
    const escaping = text.replace(`"${names[1]}"`, '"evidence/../../outside.txt"');
    await writeFile(join(root, MANIFEST_PATH), escaping);
    await assert.rejects(refreshEvidenceManifest({ root, allowLocal: true }), { code: 'INVALID_PATH' });
    await writeFile(join(root, MANIFEST_PATH), text);
    await writeFile(join(outside, 'secret.txt'), 'outside\n');
    await unlink(join(root, names[5]));
    await symlink(join(outside, 'secret.txt'), join(root, names[5]));
    await assert.rejects(refreshEvidenceManifest({ root, allowLocal: true }), { code: 'ESCAPES_REPOSITORY' });
    assert.equal(await manifestText(root), text);
  } finally {
    await cleanup();
    await rm(outside, { recursive: true, force: true });
  }
});

// The developer's own git configuration (signing, hooks, templates) must not change what the fixtures build.
const git = (cwd, ...args) => execFileSync(resolveTool('git'), ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
const BOUND = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts'];

/**
 * Own temporary git repository: non-owned sources committed first, then an owned manifest binds that commit.
 * refs/remotes/origin/main points at the sources commit, as if it were merged.
 */
async function gitFixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'p2p-evidence-git-')));
  git(root, 'init', '-q');
  for (const name of [...BOUND]) { await mkdir(dirname(join(root, name)), { recursive: true }); await writeFile(join(root, name), `source ${name}\n`); }
  git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'sources');
  const commit = git(root, 'rev-parse', 'HEAD');
  git(root, 'update-ref', 'refs/remotes/origin/main', commit);
  const owned = 'docs/execution/fixture/owned.txt';
  await mkdir(dirname(join(root, owned)), { recursive: true }); await writeFile(join(root, owned), 'owned\n');
  const files = [...BOUND, owned].map(path => ({ path, sha256: sha(path === owned ? 'owned\n' : `source ${path}\n`) }));
  await mkdir(dirname(join(root, MANIFEST_PATH)), { recursive: true });
  await writeFile(join(root, MANIFEST_PATH), `${JSON.stringify({ format: 'p2p-offramp/assurance-local-evidence/v2', scope: 'fixture', sourceCommit: commit, files }, null, 2)}\n`);
  return { root, commit, cleanup: () => rm(root, { recursive: true, force: true }) };
}
const rewriteHash = async (root, path, hash) => {
  const text = await manifestText(root); const manifest = JSON.parse(text);
  manifest.files.find(row => row.path === path).sha256 = hash;
  await writeFile(join(root, MANIFEST_PATH), `${JSON.stringify(manifest, null, 2)}\n`);
};

test('a later edit to a bound non-owned file is stale, not a failure; a wrong recorded hash or owned drift fails', async () => {
  const { root, commit, cleanup } = await gitFixture();
  try {
    const clean = await checkEvidenceBinding({ root });
    assert.deepEqual(clean.stale, []); assert.equal(clean.sourceCommit, commit); assert.equal(clean.owned, 1); assert.equal(clean.bound, 6);
    assert.equal(clean.mainAncestry, 'checked');
    // Another owner edits a bound file in a later commit: still passes, listed stale, never current.
    await writeFile(join(root, BOUND[2]), 'edited later\n'); git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'later edit');
    const drifted = await checkEvidenceBinding({ root });
    assert.deepEqual(drifted.stale, [BOUND[2]]);
    // A deleted bound file is also stale rather than a failure.
    await rm(join(root, BOUND[4]));
    assert.deepEqual((await checkEvidenceBinding({ root })).stale, [BOUND[2], BOUND[4]].sort());
    // Refresh without --commit never rewrites a non-owned row to match drifted bytes.
    const before = await manifestText(root);
    assert.equal((await refreshEvidenceManifest({ root })).changed.length, 0);
    assert.equal(await manifestText(root), before);
    // Tampered record: the hash no longer matches the bytes at sourceCommit.
    await rewriteHash(root, BOUND[0], sha('something else\n'));
    await assert.rejects(checkEvidenceBinding({ root }), { code: 'RECORDED_HASH_MISMATCH' });
    await assert.rejects(refreshEvidenceManifest({ root }), { code: 'RECORDED_HASH_MISMATCH' });
    await rewriteHash(root, BOUND[0], sha(`source ${BOUND[0]}\n`));
    // Owned rows stay strict against the working tree.
    await writeFile(join(root, 'docs/execution/fixture/owned.txt'), 'changed\n');
    await assert.rejects(checkEvidenceBinding({ root }), { code: 'OWNED_ROW_MISMATCH' });
  } finally { await cleanup(); }
});

test('moving to a new commit rewrites bound rows to its bytes; a commit not on origin/main is refused', async () => {
  const { root, commit, cleanup } = await gitFixture();
  try {
    await writeFile(join(root, BOUND[1]), 'edited later\n'); git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'later edit');
    const next = git(root, 'rev-parse', 'HEAD');
    await assert.rejects(refreshEvidenceManifest({ root, commit: next }), { code: 'COMMIT_NOT_ON_MAIN' });
    await assert.rejects(refreshEvidenceManifest({ root, commit: '--output=x', allowLocal: true }), { code: 'INVALID_COMMIT' });
    const result = await refreshEvidenceManifest({ root, commit: next, allowLocal: true });
    assert.deepEqual(result.changed.map(change => change.path), ['sourceCommit', BOUND[1]]);
    // A manifest moved to an unmerged commit is refused by the checker and by --check until that commit is merged.
    await assert.rejects(checkEvidenceBinding({ root }), { code: 'COMMIT_NOT_ON_MAIN' });
    await assert.rejects(refreshEvidenceManifest({ root, check: true }), { code: 'COMMIT_NOT_ON_MAIN' });
    git(root, 'update-ref', 'refs/remotes/origin/main', next);
    const checked = await checkEvidenceBinding({ root });
    assert.equal(checked.sourceCommit, next); assert.notEqual(next, commit); assert.deepEqual(checked.stale, []);
    assert.deepEqual((await refreshEvidenceManifest({ root, check: true })).changed, []);
  } finally { await cleanup(); }
});

test('validPath refuses dot segments, duplicate slashes, and trailing slashes; isOwned enforces exact file entries', () => {
  for (const bad of [
    './docs/execution/foo.txt',
    'docs/execution/./foo.txt',
    'docs/execution//foo.txt',
    'docs/execution/',
    '.',
    '..',
    'docs/../secret.txt',
    '/etc/passwd',
    '',
  ]) {
    assert.throws(() => validPath(bad), { code: 'INVALID_PATH' }, `validPath must refuse ${JSON.stringify(bad)}`);
  }
  assert.equal(isOwned('scripts/lib/tool-path.mjs'), true);
  assert.equal(isOwned('scripts/lib/tool-path.mjs.evil'), false);
  assert.equal(isOwned('scripts/lib/tool-path.mjs/evil'), false);
  assert.equal(isOwned('docs/execution/foo.txt'), true);
  assert.equal(isOwned('docs/execution/'), false);
  assert.equal(isOwned('./docs/execution/foo.txt'), false);
});

test('parseManifest rejects duplicate JSON keys, unicode-escaped duplicates, prototype keys, BOM, lone surrogates, and invalid scope', async () => {
  const rows = names.map(path => `{"path":"${path}","sha256":"${sha(`bytes of ${path}\n`)}"}`).join(',');
  const valid = `{"format":"p2p-offramp/assurance-local-evidence/v2","scope":"ok","sourceCommit":"${COMMIT}","files":[${rows}]}`;
  assert.equal(parseManifest(valid).scope, 'ok');

  const dupRowKey = valid.replace(
    `"sha256":"${sha(`bytes of ${names[0]}\n`)}"`,
    `"sha256":"${'0'.repeat(64)}","sha256":"${sha(`bytes of ${names[0]}\n`)}"`,
  );
  assert.throws(() => parseManifest(dupRowKey), { code: 'INVALID_MANIFEST' });

  const unicodeDupRowKey = valid.replace(
    `"sha256":"${sha(`bytes of ${names[0]}\n`)}"`,
    `"\\u0073ha256":"${'0'.repeat(64)}","sha256":"${sha(`bytes of ${names[0]}\n`)}"`,
  );
  assert.throws(() => parseManifest(unicodeDupRowKey), { code: 'INVALID_MANIFEST' });

  const dupTopKey = valid.replace(
    `"sourceCommit":"${COMMIT}"`,
    `"sourceCommit":"${'b'.repeat(40)}","sourceCommit":"${COMMIT}"`,
  );
  assert.throws(() => parseManifest(dupTopKey), { code: 'INVALID_MANIFEST' });

  for (const protoKey of ['__proto__', 'constructor', 'prototype']) {
    const injected = valid.replace('"scope":"ok"', `"${protoKey}":1,"scope":"ok"`);
    assert.throws(() => parseManifest(injected), { code: 'INVALID_MANIFEST' }, `must reject ${protoKey}`);
  }

  assert.throws(() => parseManifest(`\uFEFF${valid}`), { code: 'INVALID_MANIFEST' });
  assert.throws(() => parseManifest(valid.replace('"scope":"ok"', '"scope":"\\uD800"')), { code: 'INVALID_MANIFEST' });

  for (const badScope of ['{"evil":true}', '123', '""', '"   "', 'null', '"bad\\u0000scope"']) {
    assert.throws(
      () => parseManifest(valid.replace('"scope":"ok"', `"scope":${badScope}`)),
      { code: 'INVALID_MANIFEST' },
      `must reject scope ${badScope}`,
    );
  }

  const { root, cleanup } = await fixture();
  try {
    await writeFile(join(root, MANIFEST_PATH), Buffer.from([0xff, 0xfe, 0x7b, 0x7d]));
    await assert.rejects(checkEvidenceBinding({ root, allowLocal: true }), { code: 'INVALID_MANIFEST' });
  } finally { await cleanup(); }
});

test('rowTarget and readContainedFile refuse in-repo symlinks, intermediate symlinks, dangling symlinks (even when optional), and support trailing-slash roots', async () => {
  const { root, cleanup } = await fixture();
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'p2p-evidence-outside2-')));
  try {
    const validWithSlash = await rowTarget(`${root}${sep}`, names[0]);
    assert.equal(validWithSlash, join(root, names[0]));
    const bytes = await readContainedFile(`${root}${sep}`, names[0]);
    assert.equal(bytes.toString('utf8'), `bytes of ${names[0]}\n`);

    // In-repo leaf symlink refused in both required and optional modes.
    await unlink(join(root, names[1]));
    await symlink(join(root, names[0]), join(root, names[1]));
    await assert.rejects(() => rowTarget(root, names[1], false), { code: 'SYMLINK_FORBIDDEN' });
    await assert.rejects(() => rowTarget(root, names[1], true), { code: 'SYMLINK_FORBIDDEN' });
    await assert.rejects(() => readContainedFile(root, names[1], true), { code: 'SYMLINK_FORBIDDEN' });

    // Dangling symlink pointing outside repo refused even when optional=true.
    await unlink(join(root, names[2]));
    await symlink(join(outside, 'does-not-exist.txt'), join(root, names[2]));
    await assert.rejects(() => rowTarget(root, names[2], true), { code: 'SYMLINK_FORBIDDEN' });
    await assert.rejects(() => readContainedFile(root, names[2], true), { code: 'SYMLINK_FORBIDDEN' });

    // Intermediate directory symlink inside repo refused even when optional=true.
    await mkdir(join(root, 'docs/other'), { recursive: true });
    await writeFile(join(root, 'docs/other/leaf.txt'), 'other\n');
    await symlink(join(root, 'docs/other'), join(root, 'docs/linkdir'));
    await assert.rejects(() => rowTarget(root, 'docs/linkdir/leaf.txt', false), { code: 'SYMLINK_FORBIDDEN' });
    await assert.rejects(() => rowTarget(root, 'docs/linkdir/leaf.txt', true), { code: 'SYMLINK_FORBIDDEN' });

    // Intermediate directory symlink escaping repo refused with ESCAPES_REPOSITORY.
    await writeFile(join(outside, 'leaf.txt'), 'outside\n');
    await symlink(outside, join(root, 'docs/outlink'));
    await assert.rejects(() => rowTarget(root, 'docs/outlink/leaf.txt', true), { code: 'ESCAPES_REPOSITORY' });

    // Directory target refused with NOT_A_FILE.
    await assert.rejects(() => readContainedFile(root, 'docs/other', false), { code: 'NOT_A_FILE' });

    // Genuine missing non-symlink file returns null when optional=true and MISSING_FILE when optional=false.
    await unlink(join(root, names[3]));
    assert.equal(await rowTarget(root, names[3], true), null);
    assert.equal(await readContainedFile(root, names[3], true), null);
    await assert.rejects(() => rowTarget(root, names[3], false), { code: 'MISSING_FILE' });
  } finally {
    await cleanup();
    await rm(outside, { recursive: true, force: true });
  }
});

test('gitReadCommitted validates paths before git and enforces MAX_FILE_BYTES consistently in check and refresh', async () => {
  const repo = await realpath(fileURLToPath(new URL('../../', import.meta.url)));
  assert.throws(() => gitReadCommitted(repo, COMMIT, '../package.json'), { code: 'INVALID_PATH' });
  assert.throws(() => gitReadCommitted(repo, COMMIT, './package.json'), { code: 'INVALID_PATH' });
  assert.throws(() => gitReadCommitted(repo, 'not-a-commit', 'package.json'), { code: 'INVALID_COMMIT' });

  const { root, cleanup } = await gitFixture();
  try {
    const huge = Buffer.alloc(MAX_FILE_BYTES + 1, 0x61);
    await assert.rejects(
      refreshEvidenceManifest({
        root,
        allowLocal: true,
        readCommitted: (_commit, path) => (path === BOUND[0] ? huge : Buffer.from(`source ${path}\n`)),
      }),
      { code: 'FILE_TOO_LARGE' },
    );
    await assert.rejects(
      checkEvidenceBinding({
        root,
        allowLocal: true,
        readCommitted: (_commit, path) => (path === BOUND[0] ? huge : Buffer.from(`source ${path}\n`)),
      }),
      { code: 'FILE_TOO_LARGE' },
    );
    // Real git committed blob exceeding MAX_FILE_BYTES is also refused with FILE_TOO_LARGE.
    await writeFile(join(root, BOUND[0]), huge);
    git(root, 'add', BOUND[0]);
    git(root, 'commit', '-q', '-m', 'oversize blob');
    const oversizeCommit = git(root, 'rev-parse', 'HEAD');
    assert.throws(() => gitReadCommitted(root, oversizeCommit, BOUND[0]), { code: 'FILE_TOO_LARGE' });
  } finally { await cleanup(); }
});

test('refreshEvidenceManifest rewrites compact JSON sourceCommit and CLI strictly rejects malformed, duplicate, or unknown flags', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'p2p-evidence-compact-')));
  const repo = await realpath(fileURLToPath(new URL('../../', import.meta.url)));
  try {
    const files = [];
    for (const name of names) {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), `bytes of ${name}\n`);
      files.push({ path: name, sha256: sha(`bytes of ${name}\n`) });
    }
    await mkdir(dirname(join(root, MANIFEST_PATH)), { recursive: true });
    await writeFile(
      join(root, MANIFEST_PATH),
      `${JSON.stringify({ format: 'p2p-offramp/assurance-local-evidence/v2', scope: 'compact', sourceCommit: COMMIT, files })}\n`,
    );
    git(root, 'init', '-q');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'init');
    const head = git(root, 'rev-parse', 'HEAD');
    const res = await refreshEvidenceManifest({ root, commit: head, allowLocal: true });
    assert.equal(res.written, true);
    assert.deepEqual(res.changed, [{ path: 'sourceCommit', old: COMMIT, new: head }]);
    assert.equal(parseManifest(await manifestText(root)).sourceCommit, head);
  } finally { await rm(root, { recursive: true, force: true }); }

  // Direct unit checks on parseCliArgs.
  assert.deepEqual(parseCliArgs(['--check', 'docs/a.md']), { check: true, allowLocal: false, commit: null, paths: ['docs/a.md'] });
  assert.deepEqual(parseCliArgs(['--', 'docs/a.md']), { check: false, allowLocal: false, commit: null, paths: ['docs/a.md'] });
  for (const bad of [
    ['--commit', '--check'],
    ['--commit'],
    ['--commit', COMMIT, '--commit', 'b'.repeat(40)],
    ['--check', '--check'],
    ['--allow-local', '--allow-local'],
    ['--commit=HEAD'],
    ['--bogus-flag'],
    ['-h'],
    [''],
  ]) {
    assert.throws(() => parseCliArgs(bad), { code: 'INVALID_ARGUMENTS' }, `parseCliArgs must reject ${JSON.stringify(bad)}`);
  }

  // End-to-end CLI process checks (pure node, no tsx loader).
  const cli = fileURLToPath(new URL('../governance/refresh-evidence-manifest.mjs', import.meta.url));
  for (const args of [
    ['--commit', '--check'],
    ['--commit'],
    ['--commit', COMMIT, '--commit', 'b'.repeat(40)],
    ['--bogus-flag'],
  ]) {
    const run = spawnSync(process.execPath, [cli, ...args], { cwd: repo, encoding: 'utf8', timeout: 15_000 });
    assert.equal(run.status, 2, `CLI must exit 2 for ${args.join(' ')}`);
    assert.match(run.stderr, /^refused INVALID_ARGUMENTS: /m);
  }
});

test('audit H1-H3, M1-M2, M4, L1-L3 regressions: strict types, hostile buffers, git trees/symlinks, partial commit move, UTF-8 BOM, FIFO, and safe writes', async () => {
  const repo = await realpath(fileURLToPath(new URL('../../', import.meta.url)));

  // H2: non-string path inside strict null-proto parsed manifest must throw EvidenceRefusal, never TypeError.
  const rows = names.map(path => `{"path":"${path}","sha256":"${sha(`bytes of ${path}\n`)}"}`).join(',');
  const valid = `{"format":"p2p-offramp/assurance-local-evidence/v2","scope":"ok","sourceCommit":"${COMMIT}","files":[${rows}]}`;
  for (const badPath of ['{}', '[{}]']) {
    const mutated = valid.replace(`"${names[0]}"`, badPath);
    assert.throws(() => parseManifest(mutated), err => err.code === 'INVALID_PATH' && !(err instanceof TypeError));
  }
  assert.throws(() => validPath(Object.create(null)), { code: 'INVALID_PATH' });
  assert.throws(() => gitReadCommitted(repo, Object.create(null), 'package.json'), { code: 'INVALID_COMMIT' });

  // L2: isOwned refuses traversal/non-canonical paths even on direct calls; parseCliArgs refuses non-array.
  assert.equal(isOwned('docs/execution/../src/a.ts'), false);
  assert.equal(isOwned('docs/execution//foo.txt'), false);
  assert.equal(isOwned('docs/execution/.'), false);
  assert.throws(() => parseCliArgs(null), { code: 'INVALID_ARGUMENTS' });

  // L3: StrictJsonParser RFC 8259 edge cases & valid surrogate pairs.
  for (const badJson of [
    valid.replace('"scope":"ok"', '"scope":01'),
    valid.replace('"scope":"ok"', '"scope":1e309'),
    `${valid}x`,
    valid.replace('"scope":"ok"', '"\\u005f_proto__":1,"scope":"ok"'),
    valid.replace('"scope":"ok"', '"scope":"\\uDC00"'),
    valid.replace('"scope":"ok"', '"scope":"\\uDC00\\uD800"'),
    `{"a":${'['.repeat(18)}${']'.repeat(18)}}`,
  ]) {
    assert.throws(() => parseManifest(badJson), { code: 'INVALID_MANIFEST' });
  }
  assert.equal(parseManifest(valid.replace('"scope":"ok"', '"scope":"ok \\uD83D\\uDE00"')).scope, 'ok 😀');

  // H3: hostile readCommitted values (spoofed .length, Proxy, fake Uint8Array, string, null) must fail closed with EvidenceRefusal.
  const { root, commit, cleanup } = await gitFixture();
  try {
    const spoofedLen = Buffer.alloc(MAX_FILE_BYTES + 1, 0x61);
    Object.defineProperty(spoofedLen, 'length', { value: 1 });
    const spoofedNaN = Buffer.alloc(MAX_FILE_BYTES + 1, 0x61);
    Object.defineProperty(spoofedNaN, 'length', { value: Number.NaN });
    const proxied = new Proxy(Buffer.from('ok'), { get(t, p) { return p === 'length' ? 1 : Reflect.get(t, p, t); } });
    const forged = Object.defineProperty(Object.create(Uint8Array.prototype), 'length', { value: 1 });
    const detachedBacking = new ArrayBuffer(16);
    const detachedView = new Uint8Array(detachedBacking);
    detachedBacking.transfer();
    for (const [hostile, expectedCode] of [
      [spoofedLen, 'FILE_TOO_LARGE'],
      [spoofedNaN, 'FILE_TOO_LARGE'],
      [proxied, 'COMMITTED_BYTES_UNAVAILABLE'],
      [forged, 'COMMITTED_BYTES_UNAVAILABLE'],
      [detachedView, 'COMMITTED_BYTES_UNAVAILABLE'],
      ['plain-string', 'COMMITTED_BYTES_UNAVAILABLE'],
      [null, 'COMMITTED_BYTES_UNAVAILABLE'],
    ]) {
      const port = (_c, path) => (path === BOUND[0] ? hostile : Buffer.from(`source ${path}\n`));
      await assert.rejects(checkEvidenceBinding({ root, allowLocal: true, readCommitted: port }), { code: expectedCode });
      await assert.rejects(refreshEvidenceManifest({ root, allowLocal: true, readCommitted: port }), { code: expectedCode });
    }

    // M1: gitReadCommitted refuses committed directories (tree 040000) and committed git symlinks (120000).
    assert.throws(() => gitReadCommitted(root, commit, 'src'), { code: 'NOT_A_FILE' });
    await symlink('a.ts', join(root, 'src/link.ts'));
    git(root, 'add', 'src/link.ts');
    git(root, 'commit', '-q', '-m', 'add symlink');
    const symCommit = git(root, 'rev-parse', 'HEAD');
    assert.throws(() => gitReadCommitted(root, symCommit, 'src/link.ts'), { code: 'SYMLINK_FORBIDDEN' });

    // M2: combining a sourceCommit move with a partial paths subset is refused cleanly without mutating the manifest.
    await writeFile(join(root, BOUND[1]), 'modified\n');
    git(root, 'add', BOUND[1]);
    git(root, 'commit', '-q', '-m', 'edit bound');
    const next = git(root, 'rev-parse', 'HEAD');
    const beforeManifest = await manifestText(root);
    await assert.rejects(
      refreshEvidenceManifest({ root, commit: next, paths: ['docs/execution/fixture/owned.txt'], allowLocal: true }),
      { code: 'INVALID_ARGUMENTS' },
    );
    assert.equal(await manifestText(root), beforeManifest);

    // M4: symlink pointing to base itself is SYMLINK_FORBIDDEN (not ESCAPES_REPOSITORY); missing root throws EvidenceRefusal.
    await symlink('..', join(root, 'src/self'));
    await assert.rejects(() => rowTarget(root, 'src/self/a.ts', true), { code: 'SYMLINK_FORBIDDEN' });
    await assert.rejects(checkEvidenceBinding({ root: join(root, 'nonexistent-root'), allowLocal: true }), { code: 'MISSING_FILE' });
    await assert.rejects(refreshEvidenceManifest({ root: join(root, 'nonexistent-root'), allowLocal: true }), { code: 'MISSING_FILE' });

    // L3: raw UTF-8 BOM bytes [0xef, 0xbb, 0xbf] at start of manifest file rejected end-to-end.
    const goodBytes = await readFile(join(root, MANIFEST_PATH));
    await writeFile(join(root, MANIFEST_PATH), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), goodBytes]));
    await assert.rejects(checkEvidenceBinding({ root, allowLocal: true }), { code: 'INVALID_MANIFEST' });
    await writeFile(join(root, MANIFEST_PATH), goodBytes);

    // L1: a repo-root file literally named "sourceCommit" refreshes cleanly alongside a sourceCommit move.
    const scRoot = await realpath(await mkdtemp(join(tmpdir(), 'p2p-evidence-scname-')));
    try {
      git(scRoot, 'init', '-q');
      const scFiles = ['sourceCommit', ...BOUND.slice(0, 5)];
      for (const p of scFiles) {
        await mkdir(dirname(join(scRoot, p)), { recursive: true });
        await writeFile(join(scRoot, p), `v1 ${p}\n`);
      }
      git(scRoot, 'add', '-A'); git(scRoot, 'commit', '-q', '-m', 'v1');
      const c1 = git(scRoot, 'rev-parse', 'HEAD');
      await mkdir(dirname(join(scRoot, MANIFEST_PATH)), { recursive: true });
      await writeFile(
        join(scRoot, MANIFEST_PATH),
        `${JSON.stringify({
          format: 'p2p-offramp/assurance-local-evidence/v2',
          scope: 'sc-file',
          sourceCommit: c1,
          files: scFiles.map(path => ({ path, sha256: sha(`v1 ${path}\n`) })),
        }, null, 2)}\n`,
      );
      await writeFile(join(scRoot, 'sourceCommit'), 'v2 sourceCommit\n');
      git(scRoot, 'add', 'sourceCommit'); git(scRoot, 'commit', '-q', '-m', 'v2');
      const c2 = git(scRoot, 'rev-parse', 'HEAD');
      const moved = await refreshEvidenceManifest({ root: scRoot, commit: c2, allowLocal: true });
      assert.equal(moved.written, true);
      assert.equal(parseManifest(await manifestText(scRoot)).sourceCommit, c2);
      assert.equal((await checkEvidenceBinding({ root: scRoot, allowLocal: true })).stale.length, 0);
    } finally { await rm(scRoot, { recursive: true, force: true }); }

    // H1 & L3: FIFO refused non-blockingly by readContainedFile, and manifest modified mid-refresh refuses without truncating.
    const fifoPath = join(root, 'docs/execution/fixture/pipe');
    const mkfifo = spawnSync('mkfifo', [fifoPath], { encoding: 'utf8' });
    if (mkfifo.status === 0) {
      await assert.rejects(() => readContainedFile(root, 'docs/execution/fixture/pipe', false), { code: 'NOT_A_FILE' });
      await unlink(fifoPath);
    }
    const ownedPath = 'docs/execution/fixture/owned.txt';
    await writeFile(join(root, ownedPath), 'changed-for-swap\n');
    let swapped = false;
    await assert.rejects(
      refreshEvidenceManifest({
        root,
        allowLocal: true,
        readCommitted: (_c, path) => {
          if (!swapped) {
            swapped = true;
            // Mutate the manifest file on disk while refresh is in flight; write must refuse without overwriting.
            execFileSync(process.execPath, ['-e', `require('node:fs').writeFileSync(${JSON.stringify(join(root, MANIFEST_PATH))}, 'concurrent-edit\\n')`]);
          }
          return Buffer.from(`source ${path}\n`);
        },
      }),
      { code: 'FILE_CHANGED_DURING_READ' },
    );
    assert.equal(await manifestText(root), 'concurrent-edit\n');
  } finally { await cleanup(); }
});
