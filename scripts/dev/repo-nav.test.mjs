import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ROOT,
  analyzeChanged,
  classifyChangesTier,
  classifyPathTier,
  extractRelativeSpecifiers,
  findFeature,
  findTests,
  formatSummary,
  getDeps,
  getSummary,
  parseCliArgs,
  runCli,
  scanWorkspaceDeps,
} from './repo-nav.mjs';
import { resolveTool } from '../lib/tool-path.mjs';

const CLI_PATH = fileURLToPath(new URL('./repo-nav.mjs', import.meta.url));

function writeFixtureFile(root, relPath, content) {
  const full = resolve(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function runCaptured(argv) {
  const out = [];
  const err = [];
  const code = runCli(argv, {
    stdout: line => out.push(line),
    stderr: line => err.push(line),
  });
  return { code, stdout: out.join('\n'), stderr: err.join('\n') };
}

test('summary returns compact <1,500-token orientation with exact repository inventory', () => {
  const data = getSummary(DEFAULT_ROOT);
  assert.equal(data.counts.packagesOptionalD7, 9);
  assert.equal(data.counts.packagesCore + data.counts.packagesOptionalD7, data.counts.packagesTotal);
  assert.ok(data.counts.packagesTotal >= 29);
  assert.ok(data.counts.specs >= 173, `expected >=173 specs, got ${data.counts.specs}`);
  assert.ok(data.apps.includes('web'));
  assert.ok(data.contracts.includes('evm'));
  assert.ok(data.contracts.includes('solana'));
  assert.ok(data.authoritativeDocs.includes('agents.md'));
  assert.ok(data.authoritativeDocs.includes('docs/ENGINEERING_MAP.md'));

  const text = formatSummary(data);
  const estTokens = Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
  assert.ok(estTokens < 1500, `expected <1500 est tokens, got ${estTokens}`);
  assert.ok(estTokens < 500, `expected <500 est tokens, got ${estTokens}`);
  assert.match(text, /ReleaseEnabled=0/);
  assert.match(text, /D8 merge policy/);

  const d8Invariant = data.invariants.find(line => line.startsWith('D8 merge policy:'));
  assert.ok(d8Invariant, 'expected D8 merge policy invariant in summary data');
  assert.match(d8Invariant, /Tier A\b/);
  assert.match(d8Invariant, /Tier B\b/);
  assert.match(d8Invariant, /CodeRabbit or Qodo/);
  assert.match(d8Invariant, /findings answered in the PR/);
  assert.match(d8Invariant, /Tier C\b.*written owner approval/);
  assert.doesNotMatch(d8Invariant, /Tier A\/B = CI \+ review/);
  assert.match(text, /CodeRabbit or Qodo/);
  assert.match(text, /findings answered in the PR/);
});

test('feature lookup matches specs, packages, contracts, tests, and active docs without archive noise', () => {
  const res = findFeature(DEFAULT_ROOT, 'escrow');
  assert.ok(res.packages.some(p => p.package === 'wallet' || p.package === 'escrow-evm' || p.package === 'chain-solana'));
  assert.ok(res.specs.some(s => s.path.includes('feature_1.1_multichain_escrow')));
  assert.ok(res.appAndContracts.some(a => a.path.includes('BasicEscrow.sol')));
  assert.ok(res.tests.length > 0);
  assert.ok(res.docs.every(d => !d.path.startsWith('docs/archive/')));

  const d9 = findFeature(DEFAULT_ROOT, 'd9');
  assert.ok(d9.matchedTokens.includes('intent-journal'));
  assert.ok(d9.packages.some(p => p.package === 'domain'));
});

test('tests maps source files, packages, escrow-evm nested tests, apps, contracts, and dev scripts', () => {
  const tx = findTests(DEFAULT_ROOT, 'packages/domain/src/tx-lifecycle.ts');
  assert.equal(tx.package, 'domain');
  assert.ok(tx.directTests.includes('packages/domain/test/tx-lifecycle.test.mjs'));
  assert.ok(tx.packageTests.length >= 10);
  assert.ok(tx.recommendedCommands.some(c => c.includes('tx-lifecycle.test.mjs')));
  assert.ok(tx.recommendedCommands.includes('npm run typecheck'));
  assert.ok(tx.recommendedCommands.includes('npm run check:boundaries'));

  const pkgOnly = findTests(DEFAULT_ROOT, 'exchange');
  assert.equal(pkgOnly.targetKind, 'package');
  assert.equal(pkgOnly.package, 'exchange');
  assert.ok(pkgOnly.packageTests.length > 0);
  assert.ok(pkgOnly.npmScripts.some(s => s.name === 'test' || s.name === 'test:exchange:evm'));

  // L1: nested escrow-evm test discovery & npm run test:escrow recommendation
  const escrowEvm = findTests(DEFAULT_ROOT, 'escrow-evm');
  assert.equal(escrowEvm.package, 'escrow-evm');
  assert.ok(escrowEvm.packageTests.includes('packages/escrow-evm/test/integration/escrow.test.mjs'));
  assert.ok(escrowEvm.recommendedCommands.includes('npm run test:escrow'));

  const navSelf = findTests(DEFAULT_ROOT, 'scripts/dev/repo-nav.mjs');
  assert.ok(navSelf.directTests.includes('scripts/dev/repo-nav.test.mjs'));
  assert.ok(navSelf.recommendedCommands.includes('node --test scripts/dev/repo-nav.test.mjs'));

  const enCopy = findTests(DEFAULT_ROOT, 'apps/web/src/ui/locale/en.ts');
  assert.ok(enCopy.recommendedCommands.some(c => c.includes('check:docs:bindings')));
});

test('M2: findTests rejects absolute paths, traversal escapes, outside symlinks, and canonicalizes internal .. paths', t => {
  assert.throws(() => findTests(DEFAULT_ROOT, '/etc/passwd'), err => err.exitCode === 2 && /relative/i.test(err.message));
  assert.throws(() => findTests(DEFAULT_ROOT, '../../../../etc/passwd'), err => err.exitCode === 2 && /escapes/i.test(err.message));

  // Canonicalizes packages/domain/../../package.json -> package.json (never assigned to domain!)
  const canonical = findTests(DEFAULT_ROOT, 'packages/domain/../../package.json');
  assert.equal(canonical.sourcePath, 'package.json');
  assert.equal(canonical.package, null);

  // Symlink pointing outside repository root must be refused
  const outer = mkdtempSync(join(tmpdir(), 'repo-nav-outer-'));
  const repo = mkdtempSync(join(tmpdir(), 'repo-nav-repo-'));
  t.after(() => {
    rmSync(outer, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  const outsideFile = join(outer, 'secret.txt');
  writeFileSync(outsideFile, 'secret\n', 'utf8');
  mkdirSync(join(repo, 'packages/domain/src'), { recursive: true });
  symlinkSync(outsideFile, join(repo, 'packages/domain/src/escape.ts'));
  assert.throws(
    () => findTests(repo, 'packages/domain/src/escape.ts'),
    err => err.exitCode === 2 && /symlink/i.test(err.message)
  );
});

test('deps resolves direct, reverse, transitive, and app consumers accurately', () => {
  const ex = getDeps(DEFAULT_ROOT, 'exchange');
  assert.equal(ex.target, 'exchange');
  assert.equal(ex.optional, false);
  assert.deepEqual(ex.directDeps, ['domain', 'nostr-crypto', 'relay']);
  assert.ok(ex.reverseDeps.includes('wallet'));
  assert.ok(ex.appConsumers.includes('apps/web/src/localnet'));
  assert.ok(ex.transitiveDeps.includes('schemas'));
  assert.ok(ex.transitiveDeps.includes('transport'));

  const schemas = getDeps(DEFAULT_ROOT, 'packages/schemas');
  assert.deepEqual(schemas.directDeps, []);
  assert.ok(schemas.reverseDeps.includes('domain'));
  assert.equal(schemas.kind, 'core-pure');

  const meetup = getDeps(DEFAULT_ROOT, 'meetup');
  assert.equal(meetup.optional, true);
  assert.equal(meetup.kind, 'optional-d7');

  const web = getDeps(DEFAULT_ROOT, 'apps/web');
  assert.equal(web.kind, 'app');
  assert.ok(web.directDeps.includes('domain'));
  assert.ok(web.directDeps.includes('schemas'));
  assert.ok(!web.directDeps.includes('meetup'));
});

test('M1: extractRelativeSpecifiers runs in linear time on adversarial ReDoS inputs and ignores comments', t => {
  const adversarial = 'import' + ' '.repeat(2000) + 'from' + ' '.repeat(2000) + 'x';
  const start = performance.now();
  assert.deepEqual(extractRelativeSpecifiers(adversarial), []);
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 50, `expected <50 ms on adversarial input, took ${elapsedMs.toFixed(2)} ms`);

  // Also test unclosed block-comment storm
  const unclosed = '/* '.repeat(4000);
  const start2 = performance.now();
  assert.deepEqual(extractRelativeSpecifiers(unclosed), []);
  const elapsed2 = performance.now() - start2;
  assert.ok(elapsed2 < 50, `expected <50 ms on unclosed comment input, took ${elapsed2.toFixed(2)} ms`);

  // Positive extraction across from, side-effect, and dynamic imports
  const sample = [
    '// import { ghost } from "../gamma/index.ts";',
    '/* export * from "../delta/index.ts"; */',
    'import { a } from "../alpha/index.ts";',
    'import "./side-effect.ts";',
    'export * from "../beta/index.ts";',
    'const lazy = () => import("../epsilon/index.ts");',
  ].join('\n');
  assert.deepEqual(extractRelativeSpecifiers(sample), [
    '../alpha/index.ts',
    '../beta/index.ts',
    './side-effect.ts',
    '../epsilon/index.ts',
  ]);

  const dir = mkdtempSync(join(tmpdir(), 'repo-nav-deps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFixtureFile(dir, 'packages/alpha/index.ts', 'export const a = 1;\n');
  writeFixtureFile(dir, 'packages/beta/index.ts', [
    '// import { ghost } from "../gamma/index.ts";',
    '/* export * from "../gamma/index.ts"; */',
    'import { a } from "../alpha/index.ts";',
    'export const b = a + 1;',
  ].join('\n'));
  writeFixtureFile(dir, 'packages/gamma/index.ts', 'export const ghost = 0;\n');
  writeFixtureFile(dir, 'apps/web/src/ui/Main.tsx', 'import { b } from "../../../../packages/beta/index.ts";\nconsole.log(b);\n');

  const graph = scanWorkspaceDeps(dir);
  assert.deepEqual(graph.packages.get('beta').directDeps, ['alpha']);
  assert.deepEqual(graph.packages.get('gamma').reverseDeps, []);
  assert.deepEqual(graph.packages.get('alpha').reverseDeps, ['beta']);
  assert.deepEqual(graph.packages.get('beta').appConsumers, ['apps/web/src/ui']);
});

test('H1: normative D8 Tier C rules, fail-closed Tier B default, and binding warnings', () => {
  // Explicit Tier A allowlist
  assert.equal(classifyPathTier('agents.md').tier, 'Tier A');
  assert.equal(classifyPathTier('docs/ENGINEERING_MAP.md').tier, 'Tier A');
  assert.equal(classifyPathTier('scripts/dev/repo-nav.mjs').tier, 'Tier A');
  assert.equal(classifyPathTier('packages/domain/test/tx-lifecycle.test.mjs').tier, 'Tier A');

  // Tier B product code + fail-closed default for non-allowlisted paths
  assert.equal(classifyPathTier('packages/qr/src/codec.ts').tier, 'Tier B');
  assert.equal(classifyPathTier('apps/web/src/ui/App.tsx').tier, 'Tier B');
  assert.equal(classifyPathTier('apps/web/src/ui/locale/en.ts').tier, 'Tier B');
  assert.equal(classifyPathTier('package.json').tier, 'Tier B');
  assert.equal(classifyPathTier('package-lock.json').tier, 'Tier B');
  assert.equal(classifyPathTier('tsconfig.json').tier, 'Tier B');
  assert.equal(classifyPathTier('scripts/distribution/stage.mjs').tier, 'Tier B');
  assert.equal(classifyPathTier('scripts/portal/build.mjs').tier, 'Tier B');
  assert.equal(classifyPathTier('unknown-top-level.cfg').tier, 'Tier B');

  // Normative D8 Tier C paths (aligned with D8-merge-policy-and-branch-protection.md:31)
  const tierCPaths = [
    'contracts/evm/src/BasicEscrow.sol',
    'contracts/solana/programs/basic-escrow/src/lib.rs',
    'packages/escrow-evm/package.json',
    'packages/escrow-evm/test/integration/escrow.test.mjs',
    'packages/wallet/src/evm-terms.ts',
    'packages/wallet/localnet.ts',
    'packages/chain-evm/src/reader.ts',
    'packages/chain-solana/src/submit.ts',
    'packages/nostr-crypto/src/nip44.ts',
    'packages/identity/src/service.ts',
    'packages/identity/index.ts',
    'packages/security/index.ts',
    'packages/security/release-context.ts',
    'packages/security/update-view.ts',
    'packages/security/src/release-manifest.ts',
    'packages/security/src/content-policy.ts',
    'packages/storage/index.ts',
    'packages/storage/src/vault-crypto.ts',
    'packages/domain/index.ts',
    'packages/domain/localnet.ts',
    'packages/domain/src/tx-lifecycle.ts',
    'packages/exchange/src/messages.ts',
    'packages/exchange/src/peer-acceptance.ts',
    'docs/governance/README.md',
    'docs/governance/qr-profile.decision.json',
    'docs/wiki-source/claims-register.json',
    'scripts/recovery/evm-cli.mjs',
    'scripts/sepolia/deploy.mjs',
    'security/testnet-trust/sepolia-release-key.pub.json',
  ];
  for (const p of tierCPaths) {
    assert.equal(classifyPathTier(p).tier, 'Tier C', `expected Tier C for ${p}`);
  }

  const mixed = classifyChangesTier(['docs/ENGINEERING_MAP.md', 'apps/web/src/ui/locale/en.ts', 'packages/meetup/src/zone.ts']);
  assert.equal(mixed.tier, 'Tier B');
  assert.ok(mixed.warnings.some(w => w.includes('claims-register.json')));
  assert.ok(mixed.warnings.some(w => w.includes('D7 optional package')));

  const escalated = classifyChangesTier(['agents.md', 'contracts/evm/src/BasicEscrow.sol']);
  assert.equal(escalated.tier, 'Tier C');
  assert.match(escalated.approvalHint, /Written owner approval/);
});

test('H1/M3/L1: analyzeChanged preserves Tier C on renames, rejects pathspecs as refs, handles UTF-8 & untracked files, and maps tooling cleanly', t => {
  // M3: repo file/dir names must be rejected as invalid refs (never silently treated as git pathspecs)
  assert.throws(() => analyzeChanged(DEFAULT_ROOT, 'agents.md'), err => err.exitCode === 2 && /Invalid git ref/.test(err.message));
  assert.throws(() => analyzeChanged(DEFAULT_ROOT, 'docs'), err => err.exitCode === 2 && /Invalid git ref/.test(err.message));

  // L1: tooling area mapping & non-duplicated dev direct tests
  const toolingRes = analyzeChanged(DEFAULT_ROOT, 'HEAD', {
    files: ['scripts/distribution/stage.mjs', 'scripts/tests/tool-path.test.mjs', 'scripts/lib/tool-path.mjs'],
  });
  assert.ok(toolingRes.affectedAreas.includes('tooling'));
  assert.ok(toolingRes.verificationCommands.includes('npm run test:tooling'));

  const devPlusPkg = analyzeChanged(DEFAULT_ROOT, 'HEAD', {
    files: ['scripts/dev/repo-nav.mjs', 'packages/domain/src/tx-lifecycle.ts'],
  });
  const navCmds = devPlusPkg.verificationCommands.filter(c => c.includes('repo-nav.test.mjs'));
  assert.equal(navCmds.length, 1, `expected repo-nav.test.mjs once, got: ${JSON.stringify(navCmds)}`);

  // Real git repo: clean, dirty, untracked on non-HEAD ref, UTF-8 path, and Tier C rename (--no-renames)
  const dir = mkdtempSync(join(tmpdir(), 'repo-nav-git-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = resolveTool('git');
  const runGit = args => execFileSync(git, args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  writeFixtureFile(dir, 'package.json', JSON.stringify({ name: 'fixture', scripts: { test: 'node --test' } }));
  writeFixtureFile(dir, 'packages/schemas/index.ts', 'export const v = 1;\n');
  writeFixtureFile(dir, 'packages/domain/index.ts', 'import { v } from "../schemas/index.ts";\nexport const d = v;\n');
  writeFixtureFile(dir, 'packages/domain/src/tx-lifecycle.ts', 'export const step = 1;\n');
  writeFixtureFile(dir, 'packages/domain/test/tx-lifecycle.test.mjs', 'import "../src/tx-lifecycle.ts";\n');
  writeFixtureFile(dir, 'packages/wallet/src/evm-terms.ts', 'export const terms = 1;\n');

  runGit(['init', '-q']);
  runGit(['config', 'user.email', 'test@example.invalid']);
  runGit(['config', 'user.name', 'Test']);
  runGit(['add', '.']);
  runGit(['commit', '-q', '-m', 'init']);

  // Clean tree vs HEAD
  const clean = analyzeChanged(dir, 'HEAD');
  assert.equal(clean.changedCount, 0);
  assert.equal(clean.d8Tier, 'Tier A');

  // H1: renaming a Tier C file into docs/ must still classify as Tier C via --no-renames!
  mkdirSync(join(dir, 'docs'), { recursive: true });
  runGit(['mv', 'packages/wallet/src/evm-terms.ts', 'docs/moved-terms.md']);
  runGit(['commit', '-q', '-m', 'move tier c file to docs']);
  const renamed = analyzeChanged(dir, 'HEAD~1');
  assert.ok(renamed.changedFiles.includes('packages/wallet/src/evm-terms.ts'));
  assert.equal(renamed.d8Tier, 'Tier C');

  // M3: untracked working-tree file + non-ASCII UTF-8 filename included on non-HEAD single ref (HEAD~1)
  writeFixtureFile(dir, 'docs/café-notes.md', '# Café\n');
  const withUntracked = analyzeChanged(dir, 'HEAD~1');
  assert.ok(withUntracked.changedFiles.includes('docs/café-notes.md'));

  // Committed range HEAD~1..HEAD must NOT include untracked working-tree files
  const rangeOnly = analyzeChanged(dir, 'HEAD~1..HEAD');
  assert.ok(!rangeOnly.changedFiles.includes('docs/café-notes.md'));
  assert.equal(rangeOnly.d8Tier, 'Tier C');
});

test('CLI handles --json, --help, argument errors, and rejects git option injection', () => {
  assert.deepEqual(parseCliArgs(['--json', 'deps', 'exchange']), {
    command: 'deps',
    args: ['exchange'],
    json: true,
    help: false,
    root: DEFAULT_ROOT,
  });

  const helpRes = runCaptured(['--help']);
  assert.equal(helpRes.code, 0);
  assert.match(helpRes.stdout, /Usage: node scripts\/dev\/repo-nav\.mjs/);

  const missingCmd = runCaptured([]);
  assert.equal(missingCmd.code, 2);

  const badCmd = runCaptured(['nonexistent', '--json']);
  assert.equal(badCmd.code, 2);
  assert.equal(JSON.parse(badCmd.stdout).ok, false);

  const unknownPkg = runCaptured(['deps', 'does-not-exist', '--json']);
  assert.equal(unknownPkg.code, 1);
  assert.equal(JSON.parse(unknownPkg.stdout).ok, false);

  const injection = runCaptured(['changed', '--exec=evil', '--json']);
  assert.equal(injection.code, 2);

  const refDash = runCaptured(['changed', 'bad ref with spaces', '--json']);
  assert.equal(refDash.code, 2);
  assert.match(JSON.parse(refDash.stdout).error, /Invalid git ref/);

  const pathspecRef = runCaptured(['changed', 'agents.md', '--json']);
  assert.equal(pathspecRef.code, 2);
  assert.match(JSON.parse(pathspecRef.stdout).error, /Invalid git ref/);
});

test('subprocess CLI emits valid JSON for all five subcommands quickly', () => {
  const cases = [
    ['summary', '--json'],
    ['feature', 'escrow', '--json'],
    ['tests', 'packages/domain/src/tx-lifecycle.ts', '--json'],
    ['deps', 'exchange', '--json'],
    ['changed', 'HEAD', '--json'],
  ];
  for (const args of cases) {
    const start = performance.now();
    const raw = execFileSync(process.execPath, [CLI_PATH, ...args], { cwd: DEFAULT_ROOT, encoding: 'utf8' });
    const elapsedMs = performance.now() - start;
    const parsed = JSON.parse(raw);
    assert.equal(typeof parsed, 'object');
    assert.ok(parsed !== null);
    assert.ok(elapsedMs < 1000, `command "${args.join(' ')}" took ${elapsedMs.toFixed(1)} ms`);
  }
});

test('registry schema implementation requires Tier C written approval without broadening unrelated schemas', () => {
  const path = 'packages/schemas/src/registry.ts';
  assert.equal(classifyPathTier(path).tier, 'Tier C');
  const result = classifyChangesTier([path]);
  assert.equal(result.tier, 'Tier C');
  assert.match(result.approvalHint, /Written owner approval/);
  assert.equal(classifyPathTier('packages/schemas/src/unrelated.ts').tier, 'Tier B');
  assert.equal(classifyPathTier('packages/schemas/test/registry.test.mjs').tier, 'Tier A');
});

test('analyzeChanged retains per-file behavioral fallbacks alongside direct tests without duplicate commands', t => {
  const dir = mkdtempSync(join(tmpdir(), 'repo-nav-fallback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFixtureFile(dir, 'package.json', JSON.stringify({ name: 'fixture', scripts: { test: 'node --test' } }));
  const utf8 = 'packages/qr/src/utf8.ts';
  const bytes = 'packages/qr/src/bytes.ts';
  const direct = 'packages/domain/src/tx-lifecycle.ts';
  writeFixtureFile(dir, utf8, 'export const utf8 = 1;\n');
  writeFixtureFile(dir, bytes, 'export const bytes = 1;\n');
  writeFixtureFile(dir, 'packages/qr/src/codec.ts', 'export const codec = 1;\n');
  writeFixtureFile(dir, 'packages/qr/test/codec.test.mjs', 'import "../src/codec.ts";\n');
  writeFixtureFile(dir, direct, 'export const step = 1;\n');
  writeFixtureFile(dir, 'packages/domain/test/tx-lifecycle.test.mjs', 'import "../src/tx-lifecycle.ts";\n');

  const fallback = 'node --import ./scripts/test-support/register-tsx.mjs --test packages/qr/test/*.test.mjs';
  const directCommand = 'node --import ./scripts/test-support/register-tsx.mjs --test packages/domain/test/tx-lifecycle.test.mjs';
  for (const file of [utf8, bytes]) {
    const mapped = findTests(dir, file);
    assert.deepEqual(mapped.directTests, []);
    assert.ok(mapped.recommendedCommands.includes(fallback));
  }

  const single = analyzeChanged(dir, 'HEAD', { files: [utf8] });
  assert.ok(single.verificationCommands.includes(fallback));
  const mixed = analyzeChanged(dir, 'HEAD', { files: [utf8, direct, bytes, utf8] });
  assert.deepEqual(mixed.directTests, ['packages/domain/test/tx-lifecycle.test.mjs']);
  assert.ok(mixed.verificationCommands.includes(directCommand));
  assert.equal(mixed.verificationCommands.filter(command => command === fallback).length, 1);
  assert.equal(mixed.verificationCommands.filter(command => command === 'npm run typecheck').length, 1);
  assert.equal(mixed.verificationCommands.filter(command => command === 'npm run check:boundaries').length, 1);
});

test('D8 Tier B guidance retains named automated review and answered findings', () => {
  const result = classifyChangesTier(['apps/web/src/ui/App.tsx']);
  assert.equal(result.tier, 'Tier B');
  assert.match(result.approvalHint, /CodeRabbit or Qodo/);
  assert.match(result.approvalHint, /findings answered in the PR/);
  assert.match(result.approvalHint, /independent review with 0 open High\/Medium/);
  const mixed = classifyChangesTier(['agents.md', 'apps/web/src/ui/App.tsx']);
  assert.equal(mixed.tier, 'Tier B');
  assert.equal(mixed.approvalHint, result.approvalHint);
  const escalated = classifyChangesTier(['packages/schemas/src/registry.ts', 'apps/web/src/ui/App.tsx']);
  assert.equal(escalated.tier, 'Tier C');
  assert.match(escalated.approvalHint, /Written owner approval/);
  assert.equal(classifyChangesTier(['agents.md']).tier, 'Tier A');
});

test('apps/web unmapped files recommend web behavioral fallbacks in findTests and analyzeChanged without duplicates', t => {
  const dir = mkdtempSync(join(tmpdir(), 'repo-nav-web-fallback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  writeFixtureFile(
    dir,
    'package.json',
    JSON.stringify({
      name: 'fixture',
      scripts: {
        test: 'node --test',
        'test:build-policy': 'node --test apps/web/scripts/artifact-policy.test.mjs',
        'test:web:browser': 'node scripts/test-web-build-browser.mjs',
        'test:localnet:browser': 'node scripts/test-localnet-browser.mjs',
        'test:solana:browser': 'node scripts/test-solana-localnet-browser.mjs',
        'test:qr:browser': 'node scripts/test-qr-browser.mjs',
        'test:browser': 'node scripts/test-vault-browser.mjs',
      },
    })
  );

  const unmappedUi = 'apps/web/src/ui/UnmappedPanel.tsx';
  const secondUnmappedUi = 'apps/web/src/ui/SecondUnmappedPanel.tsx';
  const mappedUi = 'apps/web/src/ui/MappedPanel.tsx';
  const unmappedLocalnet = 'apps/web/src/localnet/UnmappedReceipt.tsx';
  const unmappedSolana = 'apps/web/src/solana-localnet/UnmappedSolana.ts';
  const unmappedQr = 'apps/web/src/qr/UnmappedScanner.ts';
  const unmappedWorker = 'apps/web/src/workers/unmapped.worker.ts';
  const unmappedPkg = 'packages/qr/src/unmapped.ts';
  const directPkg = 'packages/domain/src/tx-lifecycle.ts';

  writeFixtureFile(dir, unmappedUi, 'export const UnmappedPanel = () => null;\n');
  writeFixtureFile(dir, secondUnmappedUi, 'export const SecondUnmappedPanel = () => null;\n');
  writeFixtureFile(dir, mappedUi, 'export const MappedPanel = () => null;\n');
  writeFixtureFile(dir, unmappedLocalnet, 'export const UnmappedReceipt = () => null;\n');
  writeFixtureFile(dir, unmappedSolana, 'export const solanaHelper = 1;\n');
  writeFixtureFile(dir, unmappedQr, 'export const scanner = 1;\n');
  writeFixtureFile(dir, unmappedWorker, 'export const worker = 1;\n');
  writeFixtureFile(dir, 'apps/web/test/other.test.mjs', 'export const ok = true;\n');
  writeFixtureFile(dir, 'apps/web/test/mapped-panel.test.mjs', 'import "../src/ui/MappedPanel.tsx";\n');
  writeFixtureFile(dir, unmappedPkg, 'export const unmapped = 1;\n');
  writeFixtureFile(dir, 'packages/qr/src/codec.ts', 'export const codec = 1;\n');
  writeFixtureFile(dir, 'packages/qr/test/codec.test.mjs', 'import "../src/codec.ts";\n');
  writeFixtureFile(dir, directPkg, 'export const step = 1;\n');
  writeFixtureFile(dir, 'packages/domain/test/tx-lifecycle.test.mjs', 'import "../src/tx-lifecycle.ts";\n');

  const webFallback = 'node --import ./scripts/test-support/register-tsx.mjs --test apps/web/test/*.test.mjs';
  const qrFallback = 'node --import ./scripts/test-support/register-tsx.mjs --test packages/qr/test/*.test.mjs';
  const directPkgCmd = 'node --import ./scripts/test-support/register-tsx.mjs --test packages/domain/test/tx-lifecycle.test.mjs';
  const directWebCmd = 'node --import ./scripts/test-support/register-tsx.mjs --test apps/web/test/mapped-panel.test.mjs';

  // Unmapped web UI file recommends web Node suite + build-policy + UI browser gate + typecheck/boundaries
  const uiRes = findTests(dir, unmappedUi);
  assert.deepEqual(uiRes.directTests, []);
  assert.ok(uiRes.packageTests.includes('apps/web/test/other.test.mjs'));
  assert.ok(uiRes.recommendedCommands.includes(webFallback));
  assert.ok(uiRes.recommendedCommands.includes('npm run test:build-policy'));
  assert.ok(uiRes.recommendedCommands.includes('npm run test:web:browser'));
  assert.ok(uiRes.recommendedCommands.includes('npm run typecheck'));
  assert.ok(uiRes.recommendedCommands.includes('npm run check:boundaries'));

  // Area-specific browser gates for localnet, solana-localnet, qr, and workers
  const localnetRes = findTests(dir, unmappedLocalnet);
  assert.deepEqual(localnetRes.directTests, []);
  assert.ok(localnetRes.recommendedCommands.includes(webFallback));
  assert.ok(localnetRes.recommendedCommands.includes('npm run test:localnet:browser'));
  assert.ok(!localnetRes.recommendedCommands.includes('npm run test:web:browser'));

  const solanaRes = findTests(dir, unmappedSolana);
  assert.deepEqual(solanaRes.directTests, []);
  assert.ok(solanaRes.recommendedCommands.includes(webFallback));
  assert.ok(solanaRes.recommendedCommands.includes('npm run test:solana:browser'));
  assert.ok(!solanaRes.recommendedCommands.includes('npm run test:localnet:browser'));

  const qrRes = findTests(dir, unmappedQr);
  assert.deepEqual(qrRes.directTests, []);
  assert.ok(qrRes.recommendedCommands.includes(webFallback));
  assert.ok(qrRes.recommendedCommands.includes('npm run test:qr:browser'));

  const workerRes = findTests(dir, unmappedWorker);
  assert.deepEqual(workerRes.directTests, []);
  assert.ok(workerRes.recommendedCommands.includes(webFallback));
  assert.ok(workerRes.recommendedCommands.includes('npm run test:browser'));

  // Direct-match minimality preserved when a direct web test exists
  const mappedRes = findTests(dir, mappedUi);
  assert.deepEqual(mappedRes.directTests, ['apps/web/test/mapped-panel.test.mjs']);
  assert.ok(mappedRes.recommendedCommands.includes(directWebCmd));
  assert.ok(!mappedRes.recommendedCommands.includes(webFallback));
  assert.ok(!mappedRes.recommendedCommands.includes('npm run test:web:browser'));

  // analyzeChanged with unmapped web alone
  const webOnly = analyzeChanged(dir, 'HEAD', { files: [unmappedUi] });
  assert.deepEqual(webOnly.directTests, []);
  assert.equal(webOnly.verificationCommands.filter(c => c === webFallback).length, 1);
  assert.equal(webOnly.verificationCommands.filter(c => c === 'npm run test:build-policy').length, 1);
  assert.equal(webOnly.verificationCommands.filter(c => c === 'npm run test:web:browser').length, 1);
  assert.equal(webOnly.verificationCommands.filter(c => c === 'npm run typecheck').length, 1);
  assert.equal(webOnly.verificationCommands.filter(c => c === 'npm run check:boundaries').length, 1);

  // analyzeChanged mixed: multiple unmapped web + direct package + unmapped package, deduplicated
  const mixed = analyzeChanged(dir, 'HEAD', {
    files: [unmappedUi, directPkg, secondUnmappedUi, unmappedPkg, unmappedUi],
  });
  assert.deepEqual(mixed.directTests, ['packages/domain/test/tx-lifecycle.test.mjs']);
  assert.equal(mixed.verificationCommands.filter(c => c === directPkgCmd).length, 1);
  assert.equal(mixed.verificationCommands.filter(c => c === qrFallback).length, 1);
  assert.equal(mixed.verificationCommands.filter(c => c === webFallback).length, 1);
  assert.equal(mixed.verificationCommands.filter(c => c === 'npm run test:build-policy').length, 1);
  assert.equal(mixed.verificationCommands.filter(c => c === 'npm run test:web:browser').length, 1);
  assert.equal(mixed.verificationCommands.filter(c => c === 'npm run typecheck').length, 1);
  assert.equal(mixed.verificationCommands.filter(c => c === 'npm run check:boundaries').length, 1);

  // Real repository app-level target covers discovered apps/web/test suite and build policy
  const realWeb = findTests(DEFAULT_ROOT, 'apps/web');
  assert.ok(realWeb.recommendedCommands.includes(webFallback));
  assert.ok(realWeb.recommendedCommands.includes('npm run test:build-policy'));
});

test('apps/web fallback avoids nonexistent test globs when web suite is absent or nested-only', t => {
  const absentDir = mkdtempSync(join(tmpdir(), 'repo-nav-web-absent-'));
  const nestedDir = mkdtempSync(join(tmpdir(), 'repo-nav-web-nested-'));
  t.after(() => {
    rmSync(absentDir, { recursive: true, force: true });
    rmSync(nestedDir, { recursive: true, force: true });
  });

  // Absent web test suite + minimal package.json
  writeFixtureFile(absentDir, 'package.json', JSON.stringify({ name: 'fixture', scripts: { test: 'node --test' } }));
  writeFixtureFile(absentDir, 'apps/web/src/ui/UnmappedPanel.tsx', 'export const x = 1;\n');

  const absentRes = findTests(absentDir, 'apps/web/src/ui/UnmappedPanel.tsx');
  assert.deepEqual(absentRes.directTests, []);
  assert.deepEqual(absentRes.packageTests, []);
  assert.deepEqual(absentRes.recommendedCommands, ['npm run typecheck', 'npm run check:boundaries']);

  const absentChanged = analyzeChanged(absentDir, 'HEAD', { files: ['apps/web/src/ui/UnmappedPanel.tsx'] });
  assert.ok(!absentChanged.verificationCommands.some(c => c.includes('apps/web/test/')));
  assert.ok(!absentChanged.verificationCommands.includes('npm run test:web:browser'));
  assert.ok(absentChanged.verificationCommands.includes('npm run typecheck'));
  assert.ok(absentChanged.verificationCommands.includes('npm run check:boundaries'));
  assert.ok(absentChanged.verificationCommands.includes('npm run test:build-policy'));

  // Nested-only web test suite avoids unmatched top-level glob and targets discovered nested test
  writeFixtureFile(nestedDir, 'package.json', JSON.stringify({ name: 'fixture', scripts: { test: 'node --test' } }));
  writeFixtureFile(nestedDir, 'apps/web/src/ui/UnmappedPanel.tsx', 'export const x = 1;\n');
  writeFixtureFile(nestedDir, 'apps/web/test/nested/panel.test.mjs', 'export const ok = true;\n');

  const nestedRes = findTests(nestedDir, 'apps/web/src/ui/UnmappedPanel.tsx');
  assert.deepEqual(nestedRes.directTests, []);
  assert.ok(
    nestedRes.recommendedCommands.includes(
      'node --import ./scripts/test-support/register-tsx.mjs --test apps/web/test/nested/panel.test.mjs'
    )
  );
  assert.ok(!nestedRes.recommendedCommands.some(c => c.includes('apps/web/test/*.test.mjs')));

  // Unmapped apps/web/scripts/* file falls back to discovered apps/web/scripts/*.test.mjs
  writeFixtureFile(nestedDir, 'apps/web/scripts/unmapped-helper.mjs', 'export const h = 1;\n');
  writeFixtureFile(nestedDir, 'apps/web/scripts/artifact-policy.test.mjs', 'export const ok = true;\n');
  const scriptRes = findTests(nestedDir, 'apps/web/scripts/unmapped-helper.mjs');
  assert.deepEqual(scriptRes.directTests, []);
  assert.ok(scriptRes.recommendedCommands.includes('node --test apps/web/scripts/*.test.mjs'));
});

test('hardening: H1/H2/M1-M6/L1-L5 prototype-key queries, Tier C canonicalization & case-insensitivity, options.files isolation, control/UNC/drive paths, sanitized scripts, negated refs, NUL-safe git paths, and CLI guards', t => {
  // 1. Prototype property names in findFeature must not crash on Object.prototype lookup; null options tolerated.
  for (const protoQuery of ['constructor', 'toString', 'valueOf', '__proto__', 'hasOwnProperty']) {
    const res = findFeature(DEFAULT_ROOT, protoQuery, null);
    assert.equal(res.query, protoQuery);
    assert.ok(Array.isArray(res.packages));
  }

  // 2. Invalid/negative limit must never behave like Array.prototype.slice(0, -1).
  assert.throws(() => findFeature(DEFAULT_ROOT, 'escrow', { limit: -1 }), err => err.exitCode === 2);
  assert.throws(() => findFeature(DEFAULT_ROOT, 'escrow', { limit: 0 }), err => err.exitCode === 2);
  assert.throws(() => findFeature(DEFAULT_ROOT, 'escrow', { limit: Number.NaN }), err => err.exitCode === 2);

  // 3. H1 & H2: Tier C classification cannot be bypassed via .., backslashes, duplicate/leading/trailing slashes, directory-dot, or mixed case.
  const bypassesToTierC = [
    'docs/../contracts/evm/src/BasicEscrow.sol',
    'contracts\\evm\\src\\BasicEscrow.sol',
    'contracts//evm/src/BasicEscrow.sol',
    '././contracts/evm/src/BasicEscrow.sol',
    '/contracts/evm/src/BasicEscrow.sol',
    'docs/archive/../../packages/wallet/src/evm-terms.ts',
    'packages/domain/test/../src/tx-lifecycle.ts',
    // H1 trailing slashes & directory-dot
    'docs/wiki-source/claims-register.json/',
    'docs/wiki-source/docs-manifest.json/',
    'docs/governance/.',
    'docs/governance',
    'packages/domain/src/tx-lifecycle.ts/',
    'packages/schemas/src/registry.ts/',
    'packages/storage/src/vault-crypto.ts/',
    'packages/exchange/src/messages.ts/',
    'apps/web/src/workers/vault.worker.ts/',
    'apps/web/scripts/testnet-trust.mjs/',
    // H2 uppercase / mixed-case variants
    'docs/wiki-source/Claims-Register.json',
    'docs/Governance/qr-profile.decision.json',
    'packages/ESCROW-EVM/test/integration/escrow.test.mjs',
    'packages/Identity/test/foo.test.mjs',
    'Contracts/evm/test/foo.test.mjs',
    'scripts/Recovery/cli.test.mjs',
    'Contracts/evm/src/BasicEscrow.sol',
    'packages/Wallet/src/evm-terms.ts',
    'packages/Domain/src/tx-lifecycle.ts',
  ];
  for (const p of bypassesToTierC) {
    assert.equal(classifyPathTier(p).tier, 'Tier C', `expected Tier C for "${p}"`);
  }

  // M1 & M2: Traversal, empty, control chars, UNC, drive-relative, external absolute .test.mjs, null-proto, and non-strings fail closed to Tier B (never Tier A).
  const nullProtoObj = Object.create(null);
  const failClosedInputs = [
    'docs/../../etc/passwd',
    '',
    'docs/file\0.md',
    'docs/wiki-source/claims-register.json\n',
    'docs/wiki-source/claims-register.json\r',
    '\\\\server\\share\\foo.test.mjs',
    '//server/share/foo.test.mjs',
    'C:foo.test.mjs',
    '/etc/evil.test.mjs',
    null,
    123,
    ['agents.md'],
    nullProtoObj,
  ];
  for (const badPath of failClosedInputs) {
    assert.equal(classifyPathTier(badPath).tier, 'Tier B', `expected fail-closed Tier B for ${typeof badPath === 'string' ? JSON.stringify(badPath) : typeof badPath}`);
  }
  assert.equal(classifyChangesTier([nullProtoObj]).tier, 'Tier B');
  assert.equal(classifyChangesTier('not-an-array').tier, 'Tier B');

  // H1 & H2 warnings on trailing-slash and mixed-case paths.
  for (const enPath of ['docs/../apps/web/src/ui/locale/en.ts', 'apps/web/src/ui/locale/en.ts/', 'apps/web/src/ui/locale/EN.ts']) {
    const res = classifyChangesTier([enPath]);
    assert.equal(res.tier, 'Tier B');
    assert.ok(res.warnings.some(w => w.includes('claims-register.json')), `expected claims warning for ${enPath}`);
  }
  assert.ok(classifyChangesTier(['packages/Meetup/src/zone.ts']).warnings.some(w => w.includes('D7 optional package')));
  assert.ok(classifyChangesTier(['docs/Wiki-Source/foo.md']).warnings.some(w => w.includes('docs-manifest.json')));
  assert.ok(classifyChangesTier(['docs/Execution/assurance/foo.md']).warnings.some(w => w.includes('check:governance')));

  // M1: analyzeChanged must not coerce non-strings to Tier A, crash on null-proto, or leak traversal paths into affected packages/areas.
  assert.equal(analyzeChanged(DEFAULT_ROOT, 'HEAD', { files: [['agents.md']] }).d8Tier, 'Tier B');
  assert.equal(analyzeChanged(DEFAULT_ROOT, 'HEAD', { files: [nullProtoObj] }).d8Tier, 'Tier B');
  const travDomain = analyzeChanged(DEFAULT_ROOT, 'HEAD', { files: ['packages/domain/../../../etc/passwd'] });
  assert.equal(travDomain.d8Tier, 'Tier B');
  assert.deepEqual(travDomain.affectedPackages, []);
  assert.deepEqual(travDomain.reverseDependentPackages, []);
  const travDocs = analyzeChanged(DEFAULT_ROOT, 'HEAD', { files: ['docs/../../etc/passwd'] });
  assert.equal(travDocs.d8Tier, 'Tier B');
  assert.deepEqual(travDocs.affectedAreas, []);
  const enChanged = analyzeChanged(DEFAULT_ROOT, 'HEAD', { files: ['apps/web/src/ui/locale/EN.ts/'] });
  assert.ok(enChanged.verificationCommands.includes('npm run check:docs && npm run check:docs:bindings'));

  // 4. M2, M4, M5, L3, L4: findTests rejects backslash/control/drive/leading-backslash/dangling-symlink paths, normalizes directory variants, and analyzeChanged rejects negated refs & missing root.
  assert.throws(() => findTests(DEFAULT_ROOT, '..\\..\\etc\\passwd'), err => err.exitCode === 2);
  assert.throws(() => findTests(DEFAULT_ROOT, 'agents.md\0'), err => err.exitCode === 2);
  assert.throws(() => findTests(DEFAULT_ROOT, 'agents.md\n'), err => err.exitCode === 2);
  assert.throws(() => findTests(DEFAULT_ROOT, 'C:agents.md'), err => err.exitCode === 2);
  assert.throws(() => findTests(DEFAULT_ROOT, '\\' + DEFAULT_ROOT.slice(1) + '/agents.md'), err => err.exitCode === 2);
  assert.throws(() => findTests(join(tmpdir(), 'repo-nav-definitely-missing-root-xyz'), 'agents.md'), err => err.exitCode === 2);

  // M5: normalized directory targets map to package/app/contract instead of returning empty.
  assert.equal(findTests(DEFAULT_ROOT, 'packages/domain/.').package, 'domain');
  assert.ok(findTests(DEFAULT_ROOT, 'packages//domain').packageTests.length >= 10);
  assert.equal(findTests(DEFAULT_ROOT, 'apps/web/.').package, 'apps/web');
  assert.equal(findTests(DEFAULT_ROOT, 'contracts/evm/.').package, 'contracts/evm');

  // M4 & L3: negated refs rejected with exitCode 2; missing root reports root not found (exitCode 2).
  assert.throws(() => analyzeChanged(DEFAULT_ROOT, '^HEAD'), err => err.exitCode === 2 && /Invalid git ref/.test(err.message));
  assert.throws(() => analyzeChanged(DEFAULT_ROOT, '^HEAD..HEAD'), err => err.exitCode === 2 && /Invalid git ref/.test(err.message));
  assert.throws(() => analyzeChanged(DEFAULT_ROOT, 'HEAD..^HEAD'), err => err.exitCode === 2 && /Invalid git ref/.test(err.message));
  assert.throws(
    () => analyzeChanged(join(tmpdir(), 'repo-nav-definitely-missing-root-xyz'), 'HEAD'),
    err => err.exitCode === 2 && /Repository root not found/.test(err.message)
  );

  // 5. M3: Non-object package.json (null/array) and non-string script values must not crash getSummary or findTests.
  const nullPkgDir = mkdtempSync(join(tmpdir(), 'repo-nav-nullpkg-'));
  t.after(() => rmSync(nullPkgDir, { recursive: true, force: true }));
  writeFixtureFile(nullPkgDir, 'package.json', 'null\n');
  writeFixtureFile(nullPkgDir, 'apps/web/src/ui/App.tsx', 'export const App = () => null;\n');
  const nullSummary = getSummary(nullPkgDir);
  assert.equal(nullSummary.repo, 'p2p-offramp');
  assert.equal(nullSummary.counts.npmScripts, 0);
  assert.ok(Array.isArray(findTests(nullPkgDir, 'apps/web/src/ui/App.tsx').recommendedCommands));

  writeFixtureFile(nullPkgDir, 'package.json', JSON.stringify({ name: 'bad-scripts', scripts: { test: null, check: 123, ok: 'echo hi' } }));
  assert.equal(getSummary(nullPkgDir).counts.npmScripts, 1);
  assert.ok(Array.isArray(findTests(nullPkgDir, 'apps/web/src/ui/App.tsx').recommendedCommands));

  // L4: dangling symlink rejected cleanly with exitCode 2.
  symlinkSync(join(nullPkgDir, 'nonexistent-target.ts'), join(nullPkgDir, 'apps/web/src/ui/dangling.ts'));
  assert.throws(() => findTests(nullPkgDir, 'apps/web/src/ui/dangling.ts'), err => err.exitCode === 2 && /symlink/i.test(err.message));

  // 6. L1: Unmatched quotes in regex literals AND CRLF string line-continuations handled cleanly by stripComments.
  const withRegexQuote = [
    "const quoteRe = /'/;",
    "import { alpha } from '../alpha/index.ts';",
    'const dblRe = /"/;',
    'export * from "../beta/index.ts";',
  ].join('\n');
  assert.deepEqual(extractRelativeSpecifiers(withRegexQuote), ['../alpha/index.ts', '../beta/index.ts']);
  const crlfContinuation = 'const s = "a\\\r\n"; // import x from "../ghost/index.ts"\nimport y from "../real/index.ts";';
  assert.deepEqual(extractRelativeSpecifiers(crlfContinuation), ['../real/index.ts']);

  // 7. M6: Discriminating NUL-delimited git diff/status tests: true leading-space, trailing-space, and staged rename orig_path starting with "?? ".
  const gitDir = mkdtempSync(join(tmpdir(), 'repo-nav-git-nul-'));
  t.after(() => rmSync(gitDir, { recursive: true, force: true }));
  const git = resolveTool('git');
  const runGit = args => execFileSync(git, args, { cwd: gitDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  writeFixtureFile(gitDir, 'package.json', JSON.stringify({ name: 'fixture', scripts: {} }));
  writeFixtureFile(gitDir, '?? spoof-old.md', '# old\n');
  runGit(['init', '-q']);
  runGit(['config', 'user.email', 'test@example.invalid']);
  runGit(['config', 'user.name', 'Test']);
  runGit(['add', '.']);
  runGit(['commit', '-q', '-m', 'init']);

  // Staged rename from "?? spoof-old.md" -> "docs/renamed.md" + truly leading/trailing-spaced untracked files.
  mkdirSync(join(gitDir, 'docs'), { recursive: true });
  runGit(['mv', '?? spoof-old.md', 'docs/renamed.md']);
  writeFixtureFile(gitDir, ' leading-space.md', '# lead\n');
  writeFixtureFile(gitDir, 'docs/trailing-space.md ', '# trail\n');
  const nulRes = analyzeChanged(gitDir, 'HEAD');
  assert.ok(nulRes.changedFiles.includes(' leading-space.md'), `expected leading-space filename, got: ${JSON.stringify(nulRes.changedFiles)}`);
  assert.ok(nulRes.changedFiles.includes('docs/trailing-space.md '), `expected trailing-space filename, got: ${JSON.stringify(nulRes.changedFiles)}`);
  assert.ok(nulRes.changedFiles.includes('docs/renamed.md'));
  // Ensure the orig_path token from git status -z rename did NOT get misparsed as a bogus untracked "spoof-old.md" entry!
  assert.ok(!nulRes.changedFiles.includes('spoof-old.md'), `rename orig_path leaked into untracked files: ${JSON.stringify(nulRes.changedFiles)}`);

  const traversalTierC = analyzeChanged(gitDir, 'HEAD', {
    files: ['docs/../contracts/evm/src/BasicEscrow.sol'],
  });
  assert.equal(traversalTierC.d8Tier, 'Tier C');
  assert.ok(traversalTierC.changedFiles.includes('contracts/evm/src/BasicEscrow.sol'));

  // 8. L3 & L5: parseCliArgs guards and runCli --json parse-error consistency.
  assert.throws(() => parseCliArgs('not-array'), err => err.exitCode === 2);
  assert.throws(() => parseCliArgs([123]), err => err.exitCode === 2);
  assert.throws(() => parseCliArgs(['summary', '--root', '--json']), err => err.exitCode === 2);
  assert.throws(() => parseCliArgs(['summary', '--root=foo\0bar']), err => err.exitCode === 2);
  const badFlagJson = runCaptured(['changed', '--exec=evil', '--json']);
  assert.equal(badFlagJson.code, 2);
  assert.equal(JSON.parse(badFlagJson.stdout).ok, false);

  // 9. R2-M1, R2-M2, R2-L1, R2-L2: capitalized Packages/ D7 warning, leaf/parent-dir/escaping/dangling symlink tier checks, null-proto error safety, and multi-byte UTF-8/symlinked README head reads.
  for (const d7Case of ['Packages/meetup/src/zone.ts', 'PACKAGES/MEETUP/src/zone.ts']) {
    assert.ok(
      classifyChangesTier([d7Case]).warnings.some(w => w.includes('packages/meetup is a D7 optional package')),
      `expected D7 warning for ${d7Case}`
    );
  }
  assert.throws(() => findFeature(DEFAULT_ROOT, 'escrow', { limit: nullProtoObj }), err => err.exitCode === 2);
  assert.throws(() => findTests(nullProtoObj, 'agents.md'), err => err.exitCode === 2);

  const symRepo = mkdtempSync(join(tmpdir(), 'repo-nav-sym-tier-'));
  const symOuter = mkdtempSync(join(tmpdir(), 'repo-nav-sym-outer-'));
  t.after(() => {
    rmSync(symRepo, { recursive: true, force: true });
    rmSync(symOuter, { recursive: true, force: true });
  });
  writeFixtureFile(symOuter, 'outside.md', '# secret-keyword-outside\n');
  writeFixtureFile(symRepo, 'contracts/evm/src/BasicEscrow.sol', '// escrow\n');
  writeFixtureFile(symRepo, 'packages/domain/src/tx-lifecycle.ts', 'export const tx = 1;\n');
  mkdirSync(join(symRepo, 'docs'), { recursive: true });
  mkdirSync(join(symRepo, 'packages/domain/test'), { recursive: true });
  // Internal leaf symlink under Tier A -> Tier C target
  symlinkSync(join(symRepo, 'packages/domain/src/tx-lifecycle.ts'), join(symRepo, 'packages/domain/test/link.ts'));
  // Ancestor directory symlink under Tier A -> Tier C directory
  symlinkSync(join(symRepo, 'contracts/evm/src'), join(symRepo, 'docs/linkdir'));
  // Escaping symlink & dangling symlink under Tier A
  symlinkSync(join(symOuter, 'outside.md'), join(symRepo, 'docs/escape.md'));
  symlinkSync(join(symRepo, 'does-not-exist.md'), join(symRepo, 'docs/dangling.md'));

  assert.equal(analyzeChanged(symRepo, 'HEAD', { files: ['packages/domain/test/link.ts'] }).d8Tier, 'Tier C');
  assert.equal(analyzeChanged(symRepo, 'HEAD', { files: ['docs/linkdir/BasicEscrow.sol'] }).d8Tier, 'Tier C');
  assert.equal(analyzeChanged(symRepo, 'HEAD', { files: ['docs/escape.md'] }).d8Tier, 'Tier B');
  assert.equal(analyzeChanged(symRepo, 'HEAD', { files: ['docs/dangling.md'] }).d8Tier, 'Tier B');

  // R2-L2: safeReadHead skips symlinked package README.md and cleanly decodes multi-byte UTF-8 straddling byte boundary (no \uFFFD).
  mkdirSync(join(symRepo, 'packages/alpha'), { recursive: true });
  symlinkSync(join(symOuter, 'outside.md'), join(symRepo, 'packages/alpha/README.md'));
  const symFeature = findFeature(symRepo, 'secret-keyword-outside');
  assert.deepEqual(symFeature.packages, [], 'symlinked package README.md must not be read by safeReadHead');

  // Spec heading with 4-byte emoji straddling the 200-byte safeReadHead window must not emit replacement char U+FFFD.
  const multiByteHeading = '# ' + 'a'.repeat(196) + '😀😀😀\n';
  writeFixtureFile(symRepo, '01_specs/spec-utf8-head.md', multiByteHeading);
  const utf8Feature = findFeature(symRepo, 'utf8-head');
  assert.equal(utf8Feature.specs.length, 1);
  assert.ok(!utf8Feature.specs[0].title.includes('\uFFFD'), `unexpected U+FFFD in truncated heading: ${JSON.stringify(utf8Feature.specs[0].title)}`);
});

