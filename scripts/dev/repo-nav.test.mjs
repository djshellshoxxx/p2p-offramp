import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ROOT,
  analyzeChanged,
  classifyChangesTier,
  classifyPathTier,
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
  assert.equal(data.counts.specs, 173);
  assert.ok(data.apps.includes('web'));
  assert.ok(data.contracts.includes('evm'));
  assert.ok(data.contracts.includes('solana'));
  assert.ok(data.authoritativeDocs.includes('agents.md'));
  assert.ok(data.authoritativeDocs.includes('docs/ENGINEERING_MAP.md'));

  const text = formatSummary(data);
  const estTokens = Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
  assert.ok(estTokens < 1500, `expected <1500 est tokens, got ${estTokens}`);
  assert.match(text, /ReleaseEnabled=0/);
  assert.match(text, /D8 merge policy/);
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

test('tests maps source files, packages, apps, contracts, and dev scripts to concrete tests', () => {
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

  const navSelf = findTests(DEFAULT_ROOT, 'scripts/dev/repo-nav.mjs');
  assert.ok(navSelf.directTests.includes('scripts/dev/repo-nav.test.mjs'));
  assert.ok(navSelf.recommendedCommands.includes('node --test scripts/dev/repo-nav.test.mjs'));

  const enCopy = findTests(DEFAULT_ROOT, 'apps/web/src/ui/locale/en.ts');
  assert.ok(enCopy.recommendedCommands.some(c => c.includes('check:docs:bindings')));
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

test('scanWorkspaceDeps ignores commented-out imports in synthetic workspace fixture', t => {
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

test('D8 tier classification accurately distinguishes Tier A, Tier B, Tier C, and binding warnings', () => {
  assert.equal(classifyPathTier('agents.md').tier, 'Tier A');
  assert.equal(classifyPathTier('docs/ENGINEERING_MAP.md').tier, 'Tier A');
  assert.equal(classifyPathTier('scripts/dev/repo-nav.mjs').tier, 'Tier A');
  assert.equal(classifyPathTier('packages/domain/test/tx-lifecycle.test.mjs').tier, 'Tier A');

  assert.equal(classifyPathTier('packages/qr/src/codec.ts').tier, 'Tier B');
  assert.equal(classifyPathTier('apps/web/src/ui/App.tsx').tier, 'Tier B');
  assert.equal(classifyPathTier('apps/web/src/ui/locale/en.ts').tier, 'Tier B');

  assert.equal(classifyPathTier('contracts/evm/src/BasicEscrow.sol').tier, 'Tier C');
  assert.equal(classifyPathTier('packages/wallet/src/evm-terms.ts').tier, 'Tier C');
  assert.equal(classifyPathTier('packages/storage/src/vault-crypto.ts').tier, 'Tier C');
  assert.equal(classifyPathTier('packages/domain/src/tx-lifecycle.ts').tier, 'Tier C');
  assert.equal(classifyPathTier('packages/security/src/release-manifest.ts').tier, 'Tier C');
  assert.equal(classifyPathTier('packages/chain-solana/src/submit.ts').tier, 'Tier C');
  assert.equal(classifyPathTier('docs/wiki-source/claims-register.json').tier, 'Tier C');

  const mixed = classifyChangesTier(['docs/ENGINEERING_MAP.md', 'apps/web/src/ui/locale/en.ts', 'packages/meetup/src/zone.ts']);
  assert.equal(mixed.tier, 'Tier B');
  assert.ok(mixed.warnings.some(w => w.includes('claims-register.json')));
  assert.ok(mixed.warnings.some(w => w.includes('D7 optional package')));

  const escalated = classifyChangesTier(['agents.md', 'contracts/evm/src/BasicEscrow.sol']);
  assert.equal(escalated.tier, 'Tier C');
  assert.match(escalated.approvalHint, /Written owner approval/);
});

test('analyzeChanged inspects a real git repository for committed, modified, and untracked changes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'repo-nav-git-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = resolveTool('git');
  const runGit = args => execFileSync(git, args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  writeFixtureFile(dir, 'package.json', JSON.stringify({ name: 'fixture', scripts: { test: 'node --test' } }));
  writeFixtureFile(dir, 'packages/schemas/index.ts', 'export const v = 1;\n');
  writeFixtureFile(dir, 'packages/domain/index.ts', 'import { v } from "../schemas/index.ts";\nexport const d = v;\n');
  writeFixtureFile(dir, 'packages/domain/src/tx-lifecycle.ts', 'export const step = 1;\n');
  writeFixtureFile(dir, 'packages/domain/test/tx-lifecycle.test.mjs', 'import "../src/tx-lifecycle.ts";\n');

  runGit(['init', '-q']);
  runGit(['config', 'user.email', 'test@example.invalid']);
  runGit(['config', 'user.name', 'Test']);
  runGit(['add', '.']);
  runGit(['commit', '-q', '-m', 'init']);

  // Clean tree vs HEAD
  const clean = analyzeChanged(dir, 'HEAD');
  assert.equal(clean.changedCount, 0);
  assert.equal(clean.d8Tier, 'Tier A');

  // Modify a Tier C file + add an untracked Tier A doc
  writeFixtureFile(dir, 'packages/domain/src/tx-lifecycle.ts', 'export const step = 2;\n');
  writeFixtureFile(dir, 'docs/notes.md', '# Notes\n');
  const dirty = analyzeChanged(dir, 'HEAD');
  assert.equal(dirty.changedCount, 2);
  assert.equal(dirty.d8Tier, 'Tier C');
  assert.deepEqual(dirty.affectedPackages, ['domain']);
  assert.ok(dirty.directTests.includes('packages/domain/test/tx-lifecycle.test.mjs'));
  assert.ok(dirty.verificationCommands.some(c => c.includes('tx-lifecycle.test.mjs')));
  assert.ok(dirty.verificationCommands.includes('npm run typecheck'));
  assert.ok(dirty.verificationCommands.includes('npm run check:boundaries'));

  // Commit and compare against HEAD~1 with reverse-dependent detection on schemas change
  writeFixtureFile(dir, 'packages/schemas/index.ts', 'export const v = 2;\n');
  runGit(['add', '.']);
  runGit(['commit', '-q', '-m', 'change schemas and domain']);
  const committed = analyzeChanged(dir, 'HEAD~1');
  assert.ok(committed.affectedPackages.includes('schemas'));
  assert.ok(committed.affectedPackages.includes('domain'));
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
