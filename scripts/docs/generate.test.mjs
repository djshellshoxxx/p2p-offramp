/** Execute the real draft-record generator against isolated Git references and immutable source bytes. */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { resolveTool } from '../lib/tool-path.mjs';

const repo = await realpath(fileURLToPath(new URL('../../', import.meta.url)));
const isolated = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (root, ...args) => execFileSync(resolveTool('git'), [
  '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
  '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args,
], { cwd: root, env: isolated, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const copyPath = 'apps/web/src/ui/locale/en.ts';
const bound = [
  'packages/storage/src/vault-crypto.ts', 'packages/storage/test/vault-crypto.test.mjs',
  'packages/nostr-crypto/src/nip44.ts', 'packages/nostr-crypto/test/nip44.test.mjs',
  'packages/transport/src/policy.ts', 'packages/transport/test/policy.test.mjs',
];
const pages = ['Home', 'Getting-Started', 'Privacy-and-Recovery', 'Wallet-and-QR-Safety',
  'Architecture-and-Development', 'Codespaces-Test-Lab', 'Security-and-Release'];
const records = ['docs/wiki-source/claims-register.json', 'docs/wiki-source/docs-manifest.json'];
const sentinel = 'a refused generator must preserve this record\n';

async function populate(root) {
  const copy = async path => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await copyFile(join(repo, path), join(root, path));
  };
  for (const path of ['scripts/docs/generate.py', 'scripts/docs/copy-source.mjs',
    'scripts/test-support/register-tsx.mjs', 'scripts/test-support/tsx-hooks.mjs', copyPath]) await copy(path);
  for (const name of ['claims', 'schemas']) {
    await copy(`packages/${name}/index.ts`);
    await cp(join(repo, 'packages', name, 'src'), join(root, 'packages', name, 'src'), { recursive: true });
  }
  await writeFile(join(root, 'package.json'), '{"type":"module"}\n');
  await symlink(join(repo, 'node_modules'), join(root, 'node_modules'), 'junction');
  for (const path of bound) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), `bound fixture ${path}\n`);
  }
  await mkdir(join(root, 'docs/wiki-source'), { recursive: true });
  for (const name of pages) await writeFile(join(root, `docs/wiki-source/${name}.md`), `# Fixture ${name}\n`);
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'p2p-docs-generator-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await populate(root);
  git(root, 'init', '-q', '--template=', '-b', 'main');
  git(root, 'add', '--', copyPath, ...bound);
  git(root, 'commit', '-q', '-m', 'bound source fixture');
  const main = git(root, 'rev-parse', 'HEAD');
  git(root, 'update-ref', 'refs/remotes/origin/main', main);
  const unmerged = git(root, 'commit-tree', `${main}^{tree}`, '-p', main, '-m', 'unmerged identical bytes');
  return { root, main, unmerged };
}

const generate = (root, ...args) => spawnSync(resolveTool('python'), ['scripts/docs/generate.py', ...args], {
  cwd: root, env: isolated, encoding: 'utf8', timeout: 60_000,
});
async function unchangedRefusal(root, args, reason) {
  for (const path of records) await writeFile(join(root, path), sentinel);
  const result = generate(root, ...args);
  assert.equal(result.error, undefined);
  assert.notEqual(result.status, 0, result.stderr);
  assert.match(result.stderr, reason);
  for (const path of records) assert.equal(await readFile(join(root, path), 'utf8'), sentinel);
}
async function generated(root, args, commit) {
  const result = generate(root, ...args);
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  const [register, manifest] = await Promise.all(records.map(async path => JSON.parse(await readFile(join(root, path), 'utf8'))));
  assert.equal(register.sourceCommit, commit);
  assert.equal(manifest.sourceCommit, commit);
  assert.deepEqual(register.reviewers, []);
  assert.deepEqual(manifest.reviewers, []);
  assert.equal(register.approvedRelease, null);
  assert.equal(manifest.approvedRelease, null);
  assert.equal(manifest.dirtyDraft, true);
  assert.ok(register.claims.every(claim => ['proposed', 'unsupported'].includes(claim.status) && claim.reviewedAt === null));
  return { result, register, manifest };
}

test('generator defaults to HEAD and accepts a genuine main ancestor without changing authored pages', async t => {
  const { root, main, unmerged } = await fixture(t);
  await generated(root, [], main);
  // A later main commit does not invalidate the explicitly selected older main baseline.
  git(root, 'update-ref', 'refs/remotes/origin/main', unmerged);
  await generated(root, [main], main);
  for (const name of pages) assert.equal(await readFile(join(root, `docs/wiki-source/${name}.md`), 'utf8'), `# Fixture ${name}\n`);
});

test('generator refuses unmerged identical bytes, whether selected explicitly or through HEAD', async t => {
  const { root, unmerged } = await fixture(t);
  await unchangedRefusal(root, [unmerged], /COMMIT_NOT_ON_MAIN|sourceCommit is not reachable/);
  git(root, 'update-ref', 'refs/heads/main', unmerged);
  await unchangedRefusal(root, [], /COMMIT_NOT_ON_MAIN|sourceCommit is not reachable/);
});

test('local origin/main branch and tag shadows cannot replace the actual remote tip', async t => {
  const { root, unmerged } = await fixture(t);
  for (const namespace of ['heads', 'tags']) {
    await t.test(namespace, async () => {
      const ref = `refs/${namespace}/origin/main`;
      git(root, 'update-ref', ref, unmerged);
      try {
        await unchangedRefusal(root, [unmerged], /COMMIT_NOT_ON_MAIN|sourceCommit is not reachable/);
        // The ambiguous revision may resolve to the local shadow, but its resolved commit still cannot pass.
        await unchangedRefusal(root, ['origin/main'], /COMMIT_NOT_ON_MAIN|sourceCommit is not reachable/);
      } finally { git(root, 'update-ref', '-d', ref); }
    });
  }
});

test('a missing actual remote ref is refused even with short or full-name shadow refs', async t => {
  const { root, unmerged } = await fixture(t);
  git(root, 'update-ref', '-d', 'refs/remotes/origin/main');
  await unchangedRefusal(root, [unmerged], /MAIN_REF_UNAVAILABLE|sourceCommit is not reachable/);
  for (const namespace of ['heads', 'tags']) for (const name of ['origin/main', 'refs/remotes/origin/main']) {
    await t.test(`${namespace}/${name}`, async () => {
      const ref = `refs/${namespace}/${name}`;
      git(root, 'update-ref', ref, unmerged);
      try { await unchangedRefusal(root, [unmerged], /MAIN_REF_UNAVAILABLE|sourceCommit is not reachable/); }
      finally { git(root, 'update-ref', '-d', ref); }
    });
  }
});

test('symbolic or non-commit main refs are refused before either output record changes', async t => {
  const { root, main, unmerged } = await fixture(t);
  git(root, 'update-ref', '-d', 'refs/remotes/origin/main');
  git(root, 'branch', 'side', unmerged);
  git(root, 'symbolic-ref', 'refs/remotes/origin/main', 'refs/heads/side');
  await unchangedRefusal(root, [unmerged], /MAIN_REF_UNAVAILABLE/);
  git(root, 'symbolic-ref', '--delete', 'refs/remotes/origin/main');
  git(root, 'update-ref', 'refs/remotes/origin/main', `${main}^{tree}`);
  await unchangedRefusal(root, [main], /MAIN_REF_UNAVAILABLE/);
});

test('revision normalization records the actual commit and refuses non-commits or extra arguments', async t => {
  const { root, main, unmerged } = await fixture(t);
  git(root, 'tag', '-a', '-m', 'annotated fixture', 'annotated', main);
  await generated(root, ['annotated'], main);
  const tree = git(root, 'rev-parse', `${main}^{tree}`);
  const blob = git(root, 'rev-parse', `${main}:${bound[0]}`);
  for (const revision of [tree, blob, 'b'.repeat(40), 'missing-revision', 'HEAD..HEAD']) {
    await unchangedRefusal(root, ['--allow-local', revision], /INVALID_COMMIT/);
  }
  await unchangedRefusal(root, [main, main], /unrecognized arguments/);
  for (const flag of ['--unknown', '--allow', '--allow-l', '--allow-loca']) {
    await unchangedRefusal(root, [flag, unmerged], /unrecognized arguments/);
  }
});

test('--allow-local explicitly admits an unmerged fixture without promoting its approval fields', async t => {
  const { root, unmerged } = await fixture(t);
  git(root, 'update-ref', '-d', 'refs/remotes/origin/main');
  const { result, register } = await generated(root, ['--allow-local', unmerged], unmerged);
  assert.match(result.stderr, /warning: --allow-local skips the .* ancestry check/);
  const before = await Promise.all(records.map(path => readFile(join(root, path))));
  const path = join(root, copyPath), original = await readFile(path, 'utf8');
  const changed = original.replace('Authenticated encryption observed', 'Later unapproved working-tree copy');
  assert.notEqual(changed, original);
  await writeFile(path, changed);
  await generated(root, ['--allow-local', unmerged], unmerged);
  for (let i = 0; i < records.length; i++) assert.deepEqual(await readFile(join(root, records[i])), before[i]);
  assert.equal(register.copySource.sha256, createHash('sha256').update(original).digest('hex'));
});

test('shallow history and a nested non-repository root cannot supply main ancestry', async t => {
  const { root, main } = await fixture(t);
  const gitDir = git(root, 'rev-parse', '--absolute-git-dir');
  await writeFile(join(gitDir, 'shallow'), `${main}\n`);
  await unchangedRefusal(root, [main], /SHALLOW_HISTORY/);
  await rm(join(gitDir, 'shallow'));
  // Populate every generator input so the ancestor repository would otherwise let this nested invocation pass.
  const nested = join(root, 'nested');
  await mkdir(nested);
  await populate(nested);
  await unchangedRefusal(nested, [main], /MAIN_ANCESTRY_UNAVAILABLE/);
  // Even --allow-local must refuse a nested non-repository root instead of inheriting an ancestor repository.
  await unchangedRefusal(nested, ['--allow-local', main], /MAIN_ANCESTRY_UNAVAILABLE/);
});

test('generator refuses traversal, symlinks, invalid links/output symlinks atomically without modifying either record', async t => {
  const { root, main } = await fixture(t);
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'p2p-docs-outside-')));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const secretFile = join(outside, 'secret.txt');
  await writeFile(secretFile, 'outside secret\n');

  const homePath = join(root, 'docs/wiki-source/Home.md');
  const savedHome = await readFile(homePath, 'utf8');

  // 1. Path traversal link target must fail BEFORE writing claims-register.json.
  await writeFile(homePath, `# Fixture Home\n[escape](../../../../../../../../../${secretFile.slice(1)})\n`);
  await unchangedRefusal(root, [main], /INVALID_DOCUMENT|INVALID_LINK/);

  // 2. Bad https ports/hosts/credentials/BOM/Bidi, bare #anchor, missing local anchor, bare-CR/BOM/NBSP reference-link & claim smuggling must fail atomically.
  for (const bad of [
    '# Fixture Home\n[bad](https://user:pass@example.invalid/)\n',
    '# Fixture Home\n[bad](https://example.invalid:99999/)\n',
    '# Fixture Home\n[bad](https://example.invalid:abc/)\n',
    '# Fixture Home\n[bad](https://example.invalid:80:80/)\n',
    '# Fixture Home\n[bad](https://a^b/)\n',
    '# Fixture Home\n[bad](https://256.256.256.256/)\n',
    '# Fixture Home\n[bad](https://1.2.3.4.5/)\n',
    '# Fixture Home\n[bad](https://foo.123/)\n',
    '# Fixture Home\n[bad](https://08.0.0.1/)\n',
    '# Fixture Home\n[bad](https://999999999999/)\n',
    '# Fixture Home\n[bad](https://127.0.0.%32%35%36/)\n',
    '# Fixture Home\n[bad](https://foo%ZZ.example/)\n',
    '# Fixture Home\n[bad](https://xn--a.example/)\n',
    '# Fixture Home\n[bad](https://xn--.example/)\n',
    '# Fixture Home\n[bad](https://xn--0.example/)\n',
    '# Fixture Home\n[bad](https://xn--a-.example/)\n',
    '# Fixture Home\n[bad](https://\uff58\uff4e\uff0d\uff0da.example/)\n',
    '# Fixture Home\n[bad](https://\uff12\uff15\uff16.\uff12\uff15\uff16.\uff12\uff15\uff16.\uff12\uff15\uff16/)\n',
    '# Fixture Home\n[bad](https://user%40evil.com/)\n',
    '# Fixture Home\n[bad](https://example.invalid/\ufeff)\n',
    '# Fixture Home\n[bad](https://example.invalid/\u202eevil)\n',
    '# Fixture Home\n[bad](#only-anchor)\n',
    '# Fixture Home\n[bad](Getting-Started.md#nonexistent)\n',
    '# Fixture Home\n<a href="x.md">html</a>\n',
    'See [evil] here.\r\r[evil]: https://evil.example',
    '\ufeff[ref]: https://evil.example',
    '[a]\ufeff[b]',
    'ok\rThis app is anonymous',
    '\ufeffThis app is anonymous',
    '\u00a0This app is anonymous',
  ]) {
    await writeFile(homePath, bad);
    await unchangedRefusal(root, [main], /INVALID_DOCUMENT|INVALID_LINK/);
  }
  await writeFile(homePath, savedHome);

  // 3. Symlinked authored page must fail atomically.
  const decoyPage = join(outside, 'decoy.md');
  await writeFile(decoyPage, '# Decoy\n');
  await rm(homePath);
  await symlink(decoyPage, homePath);
  await unchangedRefusal(root, [main], /INVALID_DOCUMENT|SYMLINK/);
  await rm(homePath);
  await writeFile(homePath, savedHome);

  // 4. Symlinked local link target must fail atomically.
  const linkTarget = join(root, 'docs/wiki-source/target-link.md');
  await symlink(decoyPage, linkTarget);
  await writeFile(homePath, '# Fixture Home\n[sym](target-link.md)\n');
  await unchangedRefusal(root, [main], /INVALID_DOCUMENT|INVALID_LINK|SYMLINK/);
  await rm(linkTarget);
  await writeFile(homePath, savedHome);

  // 5. Symlinked output manifest must fail atomically without overwriting the symlink target.
  const victimOut = join(outside, 'victim.json');
  await writeFile(victimOut, 'do not touch\n');
  const manifestPath = join(root, 'docs/wiki-source/docs-manifest.json');
  await writeFile(join(root, 'docs/wiki-source/claims-register.json'), sentinel);
  await rm(manifestPath, { force: true });
  await symlink(victimOut, manifestPath);
  const symRes = generate(root, main);
  assert.notEqual(symRes.status, 0);
  assert.equal(await readFile(victimOut, 'utf8'), 'do not touch\n');
  assert.equal(await readFile(join(root, 'docs/wiki-source/claims-register.json'), 'utf8'), sentinel);
  await rm(manifestPath);

  // 6. --help must succeed even when PATH is empty (deferred tool resolution, L-3).
  const realPython = execFileSync(resolveTool('python'), ['-c', 'import sys; print(sys.executable)'], {
    cwd: root,
    env: isolated,
    encoding: 'utf8',
    timeout: 30_000,
  }).trim();
  const helpRes = spawnSync(realPython, ['scripts/docs/generate.py', '--help'], {
    cwd: root,
    env: { PATH: '' },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /usage:/i);

  // 7. Non-ASCII remote URL linkReportDigest must match JS JSON.stringify (L-7).
  const nonAsciiUrl = 'https://example.invalid/caf\u00e9';
  await writeFile(homePath, `# Fixture Home\n[cafe](${nonAsciiUrl})\n`);
  const { manifest } = await generated(root, [main], main);
  const expectedReports = [{ source: 'docs/wiki-source/Home.md', target: nonAsciiUrl, status: 'remote-unverified' }];
  assert.equal(manifest.linkReportDigest, createHash('sha256').update(JSON.stringify(expectedReports)).digest('hex'));
  await writeFile(homePath, savedHome);
});

test('generator scrubs hostile GIT_* and NODE_OPTIONS env vars and ignores git replace objects', async t => {
  const { root, main } = await fixture(t);

  // 1. Hostile NODE_OPTIONS must never execute arbitrary code during copy extraction.
  const marker = join(root, 'node-options-pwned');
  const evilPreload = join(root, 'evil-preload.cjs');
  await writeFile(evilPreload, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'pwned');\n`);
  const withNodeOpts = spawnSync(resolveTool('python'), ['scripts/docs/generate.py', main], {
    cwd: root,
    env: { ...isolated, NODE_OPTIONS: `--require=${evilPreload}` },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(withNodeOpts.status, 0, withNodeOpts.stderr);
  await assert.rejects(readFile(marker));

  // 2. Hostile GIT_DIR pointing to another repo must not let a non-repo generate records.
  const nonRepo = await realpath(await mkdtemp(join(tmpdir(), 'p2p-docs-gen-nonrepo-')));
  t.after(() => rm(nonRepo, { recursive: true, force: true }));
  await populate(nonRepo);
  for (const path of records) await writeFile(join(nonRepo, path), sentinel);
  const withGitDir = spawnSync(resolveTool('python'), ['scripts/docs/generate.py', main], {
    cwd: nonRepo,
    env: { ...isolated, GIT_DIR: join(root, '.git'), GIT_WORK_TREE: nonRepo },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.notEqual(withGitDir.status, 0);
  for (const path of records) assert.equal(await readFile(join(nonRepo, path), 'utf8'), sentinel);

  // 3. Git replace objects must not alter generated evidence hashes.
  const baselineGen = await generated(root, [main], main);
  const realBlob = git(root, 'rev-parse', `${main}:${bound[0]}`);
  const fakeBlob = execFileSync(resolveTool('git'), ['hash-object', '-w', '--stdin'], {
    cwd: root, env: isolated, input: 'replaced-blob-data\n', encoding: 'utf8',
  }).trim();
  git(root, 'replace', realBlob, fakeBlob);
  try {
    const afterReplace = await generated(root, [main], main);
    assert.deepEqual(afterReplace.register, baselineGen.register);
  } finally {
    git(root, 'replace', '-d', realBlob);
  }

  // 4. Repo-local diff.evil.textconv + .gitattributes must never run during blob reads (L-2).
  const textconvMarker = join(root, 'gen-textconv-ran');
  git(root, 'config', 'diff.evil.textconv', `sh -c 'echo pwned > ${textconvMarker}; cat "$1"' --`);
  await writeFile(join(root, '.gitattributes'), '*.ts diff=evil\n');
  try {
    const afterTextconv = await generated(root, [main], main);
    assert.deepEqual(afterTextconv.register, baselineGen.register);
    await assert.rejects(readFile(textconvMarker));
  } finally {
    await rm(join(root, '.gitattributes'), { force: true });
    git(root, 'config', '--unset', 'diff.evil.textconv');
  }
});

test('generator refuses world-writable node by default and permits owned RUNNER_TOOL_CACHE only under GITHUB_ACTIONS=true', async t => {
  const { chmod } = await import('node:fs/promises');
  const { root, main } = await fixture(t);
  const fakeCache = await realpath(await mkdtemp(join(tmpdir(), 'p2p-docs-toolcache-')));
  t.after(() => rm(fakeCache, { recursive: true, force: true }));
  const binDir = join(fakeCache, 'node', '24', 'bin');
  await mkdir(binDir, { recursive: true });
  const nodeShim = join(binDir, 'node');
  await writeFile(nodeShim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
  await chmod(nodeShim, 0o777);
  await chmod(binDir, 0o777);
  const gitOnlyDir = await realpath(await mkdtemp(join(tmpdir(), 'p2p-docs-gitonly-')));
  t.after(() => rm(gitOnlyDir, { recursive: true, force: true }));
  await chmod(gitOnlyDir, 0o755);
  await symlink(resolveTool('git'), join(gitOnlyDir, 'git'));
  const cacheOnlyPath = `${binDir}:${gitOnlyDir}`;

  const realPython = execFileSync(resolveTool('python'), ['-c', 'import sys; print(sys.executable)'], {
    cwd: root, env: isolated, encoding: 'utf8', timeout: 30_000,
  }).trim();

  // 1. Without GITHUB_ACTIONS=true, a 0o777 node dir/binary must be refused.
  const envNoCi = { ...isolated, PATH: cacheOnlyPath };
  delete envNoCi.GITHUB_ACTIONS;
  delete envNoCi.RUNNER_TOOL_CACHE;
  const refusedNoCi = spawnSync(realPython, ['scripts/docs/generate.py', main], {
    cwd: root, env: envNoCi, encoding: 'utf8', timeout: 60_000,
  });
  assert.notEqual(refusedNoCi.status, 0);
  assert.match(refusedNoCi.stderr, /TOOL_UNAVAILABLE/);

  // 2. With GITHUB_ACTIONS=true and RUNNER_TOOL_CACHE=/tmp (forbidden root), 0o777 node must still be refused.
  const refusedTmpCache = spawnSync(realPython, ['scripts/docs/generate.py', main], {
    cwd: root, env: { ...envNoCi, GITHUB_ACTIONS: 'true', RUNNER_TOOL_CACHE: tmpdir() }, encoding: 'utf8', timeout: 60_000,
  });
  assert.notEqual(refusedTmpCache.status, 0);
  assert.match(refusedTmpCache.stderr, /TOOL_UNAVAILABLE/);

  // 3. With GITHUB_ACTIONS=true and owned RUNNER_TOOL_CACHE containing binDir, generation succeeds.
  const allowedCi = spawnSync(realPython, ['scripts/docs/generate.py', main], {
    cwd: root, env: { ...envNoCi, GITHUB_ACTIONS: 'true', RUNNER_TOOL_CACHE: fakeCache }, encoding: 'utf8', timeout: 60_000,
  });
  assert.equal(allowedCi.status, 0, allowedCi.stderr);
});

test('generator enables SUPPORTS_DIR_FD on POSIX systems supporting open/lstat/rename/unlink dir_fd (PR #353 P2)', () => {
  if (process.platform === 'win32') return;
  const probe = spawnSync(resolveTool('python'), [
    '-c',
    "import os, sys; sys.path.insert(0, 'scripts/docs'); import generate; " +
    "expected = (hasattr(os, 'O_DIRECTORY') and hasattr(os, 'O_NOFOLLOW') and {os.open, os.lstat, os.rename, os.unlink}.issubset(os.supports_dir_fd)); " +
    "assert generate.SUPPORTS_DIR_FD == expected, f'SUPPORTS_DIR_FD={generate.SUPPORTS_DIR_FD} expected={expected}'",
  ], { cwd: repo, env: isolated, encoding: 'utf8', timeout: 30_000 });
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
});
