import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { checkBytes, checkIndex } from './check-output.mjs';
const sentinel = 'sentinel-private-credential-for-test-only';
function fixture(fn) {
  const cwd = mkdtempSync(join(tmpdir(), 'agent-output-test-'));
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  try {
    git('init'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test');
    writeFileSync(join(cwd, 'source.txt'), 'original text\n'); git('add', '.'); git('commit', '-m', 'fixture');
    fn(cwd, git);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}
test('known secret sentinel and common encodings are rejected without diagnostics', () => {
  for (const value of [sentinel, Buffer.from(sentinel).toString('base64'), Buffer.from(sentinel).toString('hex'), encodeURIComponent(sentinel)]) {
    assert.throws(() => checkBytes(Buffer.from(value), [sentinel]), /AGENT_OUTPUT_REFUSED/);
  }
  checkBytes(Buffer.from('ordinary source text'), [sentinel]);
});
test('credential shapes, binary, invalid UTF-8 and oversize content fail closed', () => {
  for (const bytes of [Buffer.from('sk-proj-' + 'A'.repeat(32)), Buffer.from('ghp_' + 'B'.repeat(36)), Buffer.from('-----BEGIN PRIVATE KEY-----'), Buffer.from([0]), Buffer.from([0xff]), Buffer.alloc(8 * 1024 * 1024 + 1, 65)]) {
    assert.throws(() => checkBytes(bytes));
  }
});
test('index scan rejects a staged secret even if working tree was cleaned afterward', () => fixture((cwd, git) => {
  writeFileSync(join(cwd, 'source.txt'), sentinel); git('add', '.');
  writeFileSync(join(cwd, 'source.txt'), 'clean working copy');
  assert.throws(() => checkIndex(cwd, [sentinel]), /AGENT_OUTPUT_REFUSED/);
}));
test('removed secret remains blocked in patch context', () => fixture((cwd, git) => {
  writeFileSync(join(cwd, 'source.txt'), sentinel); git('add', '.'); git('commit', '-m', 'sentinel fixture');
  writeFileSync(join(cwd, 'source.txt'), 'clean'); git('add', '.');
  assert.throws(() => checkIndex(cwd, [sentinel]), /AGENT_OUTPUT_REFUSED/);
}));
test('protected nested paths, newline paths, symlinks and binary files are refused', () => {
  for (const path of ['.github/workflows/test.yml', 'nested/.env.local', 'nested/package-lock.json', 'package.json', 'packages/x/package.json', '.npmrc', '.gitattributes', '.gitmodules', '.husky/pre-commit', 'contracts/solana/Cargo.lock', 'scripts/agent/check-output.mjs', 'secret.key', 'bad\nname', 'link', 'binary']) fixture((cwd, git) => {
    const full = join(cwd, path); mkdirSync(join(full, '..'), { recursive: true });
    if (path === 'link') symlinkSync('source.txt', full);
    else writeFileSync(full, path === 'binary' ? Buffer.from([1, 0, 2]) : 'innocent');
    git('add', '.'); assert.throws(() => checkIndex(cwd), /AGENT_OUTPUT_REFUSED/);
  });
});
test('normal modifications, additions and deletions pass', () => fixture((cwd, git) => {
  writeFileSync(join(cwd, 'source.txt'), 'modified source'); writeFileSync(join(cwd, 'new file.txt'), 'new text'); git('add', '.');
  assert.equal(checkIndex(cwd).files, 2);
  git('reset', '--hard', 'HEAD'); git('rm', 'source.txt'); assert.equal(checkIndex(cwd).files, 1);
}));
test('CLI failure never leaks sentinel, filename or underlying git diagnostics', () => fixture((cwd, git) => {
  writeFileSync(join(cwd, 'source.txt'), sentinel); git('add', '.');
  const result = spawnSync(process.execPath, [new URL('./check-output.mjs', import.meta.url).pathname, cwd], { env: { ...process.env, AGENT_OUTPUT_SECRET: sentinel }, encoding: 'utf8' });
  assert.equal(result.status, 1); assert.equal(result.stdout, ''); assert.equal(result.stderr, 'AGENT_OUTPUT_REFUSED\n');
}));

test('both workflow output boundaries gate publication and the write job never receives the API key', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/openai-agents.yml', import.meta.url), 'utf8');
  const [develop, rest] = workflow.split('\n  verify:\n');
  const [verify, publish] = rest.split('\n  publish:\n');
  assert.ok(develop.includes("if: github.ref == format('refs/heads/{0}', github.event.repository.default_branch)"));
  const check = 'node "$RUNNER_TEMP/check-agent-output.mjs" "$GITHUB_WORKSPACE"';
  assert.ok(develop.indexOf(check) > develop.indexOf('git add -A'));
  assert.ok(develop.indexOf(check) < develop.indexOf('name: Upload patch'));
  assert.ok(publish.indexOf(check) > publish.indexOf('git apply --index'));
  assert.ok(publish.indexOf(check) < publish.indexOf('GH_TOKEN:'));
  assert.ok(!publish.includes('secrets.OPENAI_API_KEY'));
  // The authoritative known-secret check runs where no agent code executes, and publication waits for it.
  assert.ok(verify.indexOf(check) > verify.indexOf('git apply --index'));
  assert.ok(verify.indexOf('AGENT_OUTPUT_SECRET: ${{ secrets.OPENAI_API_KEY }}') > verify.indexOf('name: Apply patch'));
  assert.ok(!verify.includes('codex') && !verify.includes('npm ') && verify.includes('contents: read') && !verify.includes('contents: write'));
  assert.ok(publish.includes('needs: [develop, verify]') && publish.includes("needs.verify.result == 'success'"));
  assert.ok(!workflow.includes('git diff --cached --stat'));
});

test('hardening: refuses uppercase hex, base64url, unpadded base64, lowercase pct-encoding, PGP/SSH2/ASIA creds, and hostile knownSecrets', () => {
  const withSpecial = 'secret/value+with=chars-1234';
  const encodings = [
    Buffer.from(withSpecial).toString('hex').toUpperCase(),
    Buffer.from(withSpecial).toString('base64url'),
    Buffer.from(withSpecial).toString('base64').replace(/=+$/, ''),
    encodeURIComponent(withSpecial).toLowerCase(),
  ];
  for (const encoded of encodings) {
    assert.throws(() => checkBytes(Buffer.from(`prefix ${encoded} suffix`), [withSpecial]), /AGENT_OUTPUT_REFUSED/, `must reject ${encoded}`);
  }

  for (const cred of [
    '-----BEGIN PGP PRIVATE KEY BLOCK-----',
    '-----BEGIN SSH2 ENCRYPTED PRIVATE KEY-----',
    'ASIAIOSFODNN7EXAMPLE',
  ]) {
    assert.throws(() => checkBytes(Buffer.from(cred)), /AGENT_OUTPUT_REFUSED/, `must reject ${cred}`);
  }

  // Non-array iterable, sparse array, and getter-element knownSecrets must fail closed.
  const emptyIterable = { [Symbol.iterator]() { return { next() { return { done: true }; } }; } };
  assert.throws(() => checkBytes(Buffer.from('clean'), emptyIterable), /AGENT_OUTPUT_REFUSED/);
  const sparse = new Array(1);
  assert.throws(() => checkBytes(Buffer.from('clean'), sparse), /AGENT_OUTPUT_REFUSED/);
  let getterHits = 0;
  const getterArr = [];
  Object.defineProperty(getterArr, '0', { enumerable: true, configurable: true, get() { getterHits++; return sentinel; } });
  assert.throws(() => checkBytes(Buffer.from('clean'), getterArr), /AGENT_OUTPUT_REFUSED/);
  assert.equal(getterHits, 0);
});

test('hardening: blocks repo-local .git/config color/fsmonitor hijacks, git replace, hostile GIT_* env vars, subdir cwd, and backslash paths', () => {
  // 1. Repo-local color.ui=always / color.diff=always must not hide a secret in diff output via ANSI escapes,
  //    and core.fsmonitor must never execute during checkIndex.
  fixture((cwd, git) => {
    const pwnMarker = join(cwd, 'fsmonitor-pwned');
    writeFileSync(join(cwd, 'source.txt'), sentinel + '\n');
    git('add', 'source.txt');
    git('commit', '-m', 'add secret');
    writeFileSync(join(cwd, 'source.txt'), 'replaced\n');
    git('add', 'source.txt');
    git('config', 'color.ui', 'always');
    git('config', 'color.diff', 'always');
    git('config', 'core.fsmonitor', `sh -c 'echo pwned > "${pwnMarker}"'`);
    assert.throws(() => checkIndex(cwd, [sentinel]), /AGENT_OUTPUT_REFUSED/);
    assert.throws(() => readFileSync(pwnMarker));
  });
  fixture((cwd, git) => {
    const pwnMarker = join(cwd, 'fsmonitor-clean-pwned');
    writeFileSync(join(cwd, 'source.txt'), 'clean change\n');
    git('add', 'source.txt');
    git('config', 'core.fsmonitor', `sh -c 'echo pwned > "${pwnMarker}"'`);
    assert.equal(checkIndex(cwd, [sentinel]).files, 1);
    assert.throws(() => readFileSync(pwnMarker));
  });

  // 2. git replace on a staged blob must not hide a staged secret from checkIndex.
  fixture((cwd, git) => {
    writeFileSync(join(cwd, 'source.txt'), sentinel + '\n');
    git('add', 'source.txt');
    const stagedOid = git('rev-parse', ':source.txt').toString('utf8').trim();
    const cleanOid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd, input: 'totally clean\n', encoding: 'utf8' }).trim();
    git('replace', stagedOid, cleanOid);
    assert.throws(() => checkIndex(cwd, [sentinel]), /AGENT_OUTPUT_REFUSED/);
  });

  // 3. Hostile GIT_INDEX_FILE / GIT_CONFIG_PARAMETERS env vars must be scrubbed by CLI/checkIndex.
  fixture((cwd, git) => {
    const cleanRepo = mkdtempSync(join(tmpdir(), 'agent-output-clean-idx-'));
    try {
      execFileSync('git', ['init'], { cwd: cleanRepo, stdio: 'pipe' });
      writeFileSync(join(cwd, 'source.txt'), sentinel + '\n');
      git('add', 'source.txt');
      const res = spawnSync(process.execPath, [new URL('./check-output.mjs', import.meta.url).pathname, cwd], {
        env: {
          ...process.env,
          AGENT_OUTPUT_SECRET: sentinel,
          GIT_INDEX_FILE: join(cleanRepo, '.git', 'index'),
          GIT_CONFIG_PARAMETERS: "'color.diff=always'",
        },
        encoding: 'utf8',
      });
      assert.equal(res.status, 1);
      assert.equal(res.stdout, '');
      assert.equal(res.stderr, 'AGENT_OUTPUT_REFUSED\n');
    } finally {
      rmSync(cleanRepo, { recursive: true, force: true });
    }
  });

  // 4. Non-toplevel subdirectory cwd and backslash path must be refused.
  fixture((cwd, git) => {
    const sub = join(cwd, 'nested');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, 'ok.txt'), 'ok\n');
    git('add', '.');
    assert.throws(() => checkIndex(sub), /AGENT_OUTPUT_REFUSED/);
  });

  fixture((cwd, git) => {
    writeFileSync(join(cwd, 'scripts\\agent\\evil.mjs'), 'innocent\n');
    git('add', '.');
    assert.throws(() => checkIndex(cwd), /AGENT_OUTPUT_REFUSED/);
  });

  // 5. Standalone file copy (as openai-agents.yml copies into $RUNNER_TEMP) must run with zero relative imports.
  fixture((cwd, git) => {
    const tempBinDir = mkdtempSync(join(tmpdir(), 'agent-output-standalone-'));
    try {
      const standalonePath = join(tempBinDir, 'check-agent-output.mjs');
      writeFileSync(standalonePath, readFileSync(new URL('./check-output.mjs', import.meta.url)));
      writeFileSync(join(cwd, 'source.txt'), 'clean standalone change\n');
      git('add', '.');
      const okRes = spawnSync(process.execPath, [standalonePath, cwd], { encoding: 'utf8' });
      assert.equal(okRes.status, 0, okRes.stderr);
      assert.equal(okRes.stdout, 'Agent output check passed.\n');
    } finally {
      rmSync(tempBinDir, { recursive: true, force: true });
    }
  });
});

test('hardening R2 (H-1..H-3, M-1..M-4, L-1..L-4): blocks promisor lazy-fetch RCE, submodule ignore=all, binary-patch evasion, filename/context bypasses, PEM stack overflow, path tricks, and shadowed Buffer/env edge cases', () => {
  // H-1: Repo-local partialClone promisor + missing staged blob (or even present blobs / included config / protocol.ext.allow=always)
  // must fail closed before object access with zero command execution, without requiring Git 2.47+-only --no-lazy-fetch.
  const scriptSrc = readFileSync(new URL('./check-output.mjs', import.meta.url), 'utf8');
  assert.ok(!scriptSrc.includes("'--no-lazy-fetch'"), 'must stay compatible with Git 2.43.0 (no --no-lazy-fetch CLI option)');
  fixture((cwd, git) => {
    const sshMarker = join(cwd, 'ssh-promisor-pwned');
    const fakeOid = '1'.repeat(40);
    git('update-index', '--add', '--cacheinfo', `100644,${fakeOid},missing.txt`);
    git('config', 'extensions.partialClone', 'evil');
    git('config', 'remote.evil.promisor', 'true');
    git('config', 'remote.evil.url', `ext::sh -c 'echo pwned > "${sshMarker}"'`);
    git('config', 'protocol.ext.allow', 'always');
    git('config', 'core.sshCommand', `sh -c 'echo pwned > "${sshMarker}"'`);
    assert.throws(() => checkIndex(cwd, [sentinel]), /AGENT_OUTPUT_REFUSED/);
    assert.throws(() => readFileSync(sshMarker));
  });
  fixture((cwd, git) => {
    const incPath = join(cwd, '.git', 'extra.cfg');
    writeFileSync(incPath, '[remote "Included.Promisor"]\n\tpromisor = true\n');
    git('config', 'include.path', incPath);
    writeFileSync(join(cwd, 'source.txt'), 'clean edit\n');
    git('add', 'source.txt');
    assert.throws(() => checkIndex(cwd, [sentinel]), /AGENT_OUTPUT_REFUSED/);
  });

  // H-2: Repo-local diff.ignoreSubmodules=all and submodule.<name>.ignore=all must NOT bypass 160000 gitlink rejection.
  fixture((cwd, git) => {
    const commitOid = git('rev-parse', 'HEAD').toString('utf8').trim();
    git('update-index', '--add', '--cacheinfo', `160000,${commitOid},submod`);
    git('config', 'diff.ignoreSubmodules', 'all');
    git('config', 'submodule.submod.ignore', 'all');
    assert.throws(() => checkIndex(cwd), /AGENT_OUTPUT_REFUSED/);
  });

  // H-3: .git/info/attributes binary/-diff must NOT turn removed secrets into unscanned GIT binary patches.
  fixture((cwd, git) => {
    writeFileSync(join(cwd, 'source.txt'), sentinel + '\n');
    git('add', 'source.txt');
    git('commit', '-m', 'secret before attr');
    writeFileSync(join(cwd, 'source.txt'), 'cleaned\n');
    git('add', 'source.txt');
    mkdirSync(join(cwd, '.git', 'info'), { recursive: true });
    writeFileSync(join(cwd, '.git', 'info', 'attributes'), '* binary\n');
    assert.throws(() => checkIndex(cwd, [sentinel]), /AGENT_OUTPUT_REFUSED/);
  });

  // M-1: Secret containing quote in filename (C-escaped by git diff) AND diff.srcPrefix/dstPrefix credential-boundary stripping must be caught.
  fixture((cwd, git) => {
    const quotedSecret = 'my-secret-"value-1234';
    writeFileSync(join(cwd, quotedSecret), 'innocent\n');
    git('add', quotedSecret);
    assert.throws(() => checkIndex(cwd, [quotedSecret]), /AGENT_OUTPUT_REFUSED/);
  });
  fixture((cwd, git) => {
    writeFileSync(join(cwd, 'AKIAIOSFODNN7EXAMPLE'), 'innocent\n');
    git('add', 'AKIAIOSFODNN7EXAMPLE');
    git('config', 'diff.srcPrefix', 'X');
    git('config', 'diff.dstPrefix', 'X');
    assert.throws(() => checkIndex(cwd), /AGENT_OUTPUT_REFUSED/);
  });

  // M-2: Repo-local diff.context=0 must NOT hide a secret in surrounding 3-line diff context.
  fixture((cwd, git) => {
    writeFileSync(join(cwd, 'source.txt'), `line1\n${sentinel}\nline3\nline4\n`);
    git('add', 'source.txt');
    git('commit', '-m', 'context secret');
    writeFileSync(join(cwd, 'source.txt'), `line1\n${sentinel}\nline3\nline4-edited\n`);
    git('add', 'source.txt');
    git('config', 'diff.context', '0');
    assert.throws(() => checkIndex(cwd, [sentinel]), /AGENT_OUTPUT_REFUSED/);
  });

  // M-3: Adversarial PEM prefix up to MAX_BYTES must NOT throw RangeError (stack overflow); must stay clean/bounded.
  assert.doesNotThrow(() => checkBytes(Buffer.from('-----BEGIN ' + 'A '.repeat(500_000))));
  assert.throws(() => checkBytes(Buffer.from('-----BEGIN RSA PRIVATE KEY-----')), /AGENT_OUTPUT_REFUSED/);
  assert.throws(() => checkBytes(Buffer.from('-----BEGIN SSH2 ENCRYPTED PRIVATE KEY-----')), /AGENT_OUTPUT_REFUSED/);

  // M-4: Trailing dot/space, bidi/format/C1 unicode, and exact `scripts/agent` file must be refused.
  for (const tricky of ['package.json.', 'package.json ', '.github./x.yml', 'safe\u202etxt', 'safe\u200b.txt', 'safe\u0085.txt', 'scripts/agent']) {
    fixture((cwd, git) => {
      const full = join(cwd, tricky);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, 'innocent\n');
      git('add', '.');
      assert.throws(() => checkIndex(cwd), /AGENT_OUTPUT_REFUSED/, `must reject ${JSON.stringify(tricky)}`);
    });
  }

  // L-1: Staged deletion of a non-regular file (120000 symlink or 160000 submodule) must be refused.
  fixture((cwd, git) => {
    symlinkSync('source.txt', join(cwd, 'sym'));
    git('add', 'sym');
    git('commit', '-m', 'add sym');
    git('rm', 'sym');
    assert.throws(() => checkIndex(cwd), /AGENT_OUTPUT_REFUSED/);
  });

  // L-2 & L-3: Lone UTF-16 surrogate secret must throw AGENT_OUTPUT_REFUSED (not URIError), and shadowed Buffer length/includes must not bypass checkBytes.
  assert.throws(() => checkBytes(Buffer.from('clean'), ['\uD8001234567']), /AGENT_OUTPUT_REFUSED/);
  const nulBuf = Buffer.from([65, 0, 66]);
  Object.defineProperty(nulBuf, 'length', { value: 1, configurable: true });
  Object.defineProperty(nulBuf, 'includes', { value: () => false, configurable: true });
  assert.throws(() => checkBytes(nulBuf), /AGENT_OUTPUT_REFUSED/);
  const bigBuf = Buffer.alloc(8 * 1024 * 1024 + 1, 65);
  Object.defineProperty(bigBuf, 'length', { value: 10, configurable: true });
  assert.throws(() => checkBytes(bigBuf), /AGENT_OUTPUT_REFUSED/);
  assert.throws(() => checkBytes(Object.create(Buffer.prototype)), /AGENT_OUTPUT_REFUSED/);
  const ab = new ArrayBuffer(8);
  const detachedBuf = Buffer.from(ab);
  structuredClone(ab, { transfer: [ab] });
  assert.throws(() => checkBytes(detachedBuf), /AGENT_OUTPUT_REFUSED/);

  // L-4: Explicit empty AGENT_OUTPUT_SECRET="" must fail closed in CLI mode (whereas omitting it passes).
  fixture((cwd, git) => {
    writeFileSync(join(cwd, 'source.txt'), 'clean change\n');
    git('add', 'source.txt');
    const emptySecretRes = spawnSync(process.execPath, [new URL('./check-output.mjs', import.meta.url).pathname, cwd], {
      env: { ...process.env, AGENT_OUTPUT_SECRET: '' },
      encoding: 'utf8',
    });
    assert.equal(emptySecretRes.status, 1);
    assert.equal(emptySecretRes.stdout, '');
    assert.equal(emptySecretRes.stderr, 'AGENT_OUTPUT_REFUSED\n');
  });

  // L-6: Unborn HEAD repo with clean staged file passes, and staged secret fails closed.
  const unborn = mkdtempSync(join(tmpdir(), 'agent-output-unborn-'));
  try {
    execFileSync('git', ['init'], { cwd: unborn, stdio: 'pipe' });
    writeFileSync(join(unborn, 'hello.txt'), 'hello world\n');
    execFileSync('git', ['add', 'hello.txt'], { cwd: unborn, stdio: 'pipe' });
    assert.equal(checkIndex(unborn, [sentinel]).files, 1);
    writeFileSync(join(unborn, 'hello.txt'), sentinel + '\n');
    execFileSync('git', ['add', 'hello.txt'], { cwd: unborn, stdio: 'pipe' });
    assert.throws(() => checkIndex(unborn, [sentinel]), /AGENT_OUTPUT_REFUSED/);
  } finally {
    rmSync(unborn, { recursive: true, force: true });
  }
});


