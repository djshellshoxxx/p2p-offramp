/**
 * Deterministic seeded property-based invariant suite for Governance Packets, Evidence-Manifest
 * Binding & Refresh, Distribution Manifest & Unsigned Staging Verification, and Docs Copy-Source /
 * Validation / Preflight Tooling.
 *
 * Production targets covered (9 modules, zero production edits):
 *   1. scripts/governance/check.mjs
 *   2. scripts/governance/check-all.mjs
 *   3. scripts/governance/evidence.mjs
 *   4. scripts/governance/refresh-evidence-manifest.mjs
 *   5. scripts/distribution/manifest.mjs
 *   6. scripts/distribution/stage.mjs
 *   7. scripts/docs/copy-source.mjs
 *   8. scripts/docs/validate.mjs
 *   9. scripts/docs/preflight.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkGovernanceRecord, main as governanceCheckMain } from '../../../scripts/governance/check.mjs';
import { checkMaintainedGovernance } from '../../../scripts/governance/check-all.mjs';
import {
  COMMIT_PATTERN,
  EvidenceRefusal,
  HASH_PATTERN,
  MAIN_REF,
  MANIFEST_FORMAT,
  MANIFEST_PATH,
  MAX_FILE_BYTES,
  OWNED_PREFIXES,
  PATH_PATTERN,
  checkEvidenceBinding,
  gitAssertOnMain,
  gitReadCommitted,
  isOwned,
  parseManifest as parseEvidenceManifest,
  rowTarget,
  sha256 as evidenceSha256,
  validPath,
} from '../../../scripts/governance/evidence.mjs';
import { refreshEvidenceManifest } from '../../../scripts/governance/refresh-evidence-manifest.mjs';
import {
  APPROVAL,
  FORMAT as DIST_FORMAT,
  MAX_FILE_BYTES as DIST_MAX_FILE_BYTES,
  MAX_TOTAL_BYTES as DIST_MAX_TOTAL_BYTES,
  PUBLIC_COPIES,
  RECIPE_INPUTS,
  WIKI_NAMES,
  allowedAssetPath,
  allowedSourceInputPath,
  compare as distCompare,
  manifestBytes as distManifestBytes,
  parseManifest as parseDistManifest,
  reviewPacket,
  sha256 as distSha256,
  validateManifest as validateDistManifest,
} from '../../../scripts/distribution/manifest.mjs';
import {
  stageUnsignedDistribution,
  verifyDistribution,
} from '../../../scripts/distribution/stage.mjs';
import { claimCopyTextsFromSource } from '../../../scripts/docs/copy-source.mjs';
import { docLinkTargets, inspectDocs } from '../../../scripts/docs/validate.mjs';
import { preflight as docsPreflight } from '../../../scripts/docs/preflight.mjs';
import { CLAIM_CATALOG, CLAIM_COPY_BINDINGS } from '../../../packages/claims/index.ts';
import { GOVERNANCE_LIMITS } from '../../../packages/governance/index.ts';
import { buildPortal } from '../../../scripts/portal/build.mjs';
import { scanBuild } from '../scripts/build.mjs';
import { JSQR_DIST_SHA256, QR_DECODER_ENTRY, QR_DECODER_GRAPH, QR_DECODER_MODULES } from '../scripts/qr-build-policy.mjs';
import { buildOfflineContentPolicy } from '../../../packages/security/src/content-policy.ts';
import { policyMarkup } from '../scripts/static-build-plugin.mjs';

const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const REAL_EN_TS_BYTES = await readFile(resolve(ROOT, 'apps/web/src/ui/locale/en.ts'));
const JSQR_LICENSE_TEXT = await readFile(resolve(ROOT, 'node_modules/jsqr/LICENSE'), 'utf8');

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randHex(rng, bytes) {
  let out = '';
  for (let i = 0; i < bytes; i++) {
    out += Math.floor(rng() * 256).toString(16).padStart(2, '0');
  }
  return out;
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

async function withTempDir(prefix, fn) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = resolve(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
}

const FIXED_GIT_ENV = Object.freeze({
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'PBT Tester',
  GIT_AUTHOR_EMAIL: 'pbt@example.invalid',
  GIT_COMMITTER_NAME: 'PBT Tester',
  GIT_COMMITTER_EMAIL: 'pbt@example.invalid',
  GIT_AUTHOR_DATE: '2027-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2027-01-01T00:00:00Z',
});

function gitRun(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: FIXED_GIT_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initDeterministicRepo(dir) {
  gitRun(dir, ['init', '-b', 'main']);
}

function commitAll(dir, message, dateIso = '2027-01-01T00:00:00Z') {
  execFileSync('git', ['add', '-A'], { cwd: dir, env: FIXED_GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['commit', '--allow-empty', '-m', message], {
    cwd: dir,
    env: { ...FIXED_GIT_ENV, GIT_AUTHOR_DATE: dateIso, GIT_COMMITTER_DATE: dateIso },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return gitRun(dir, ['rev-parse', 'HEAD']);
}

function makeDecisionRecord({
  decisionId = '8fb7f3b3deb9b417c3574ad4b5fe4ef6',
  evidencePaths = ['docs/governance/notes.md'],
  previousArtifactHash = null,
  nextArtifactHash = null,
  status = 'historical',
  supersededBy = 'docs/adr/accepted.md',
} = {}) {
  return {
    version: 1,
    decisionId,
    scope: 'source',
    affectedCapability: 'g14-terms-binding',
    previousArtifactHash,
    nextArtifactHash,
    reviewers: [],
    evidencePaths,
    status,
    supersededBy,
  };
}

function makeProposalRecord({
  id = 'g14-terms-binding',
  affectedSpecs = ['docs/specs/spec-sample.md'],
  threatImpactPath = 'docs/governance/notes.md',
  testEvidencePaths = ['packages/governance/test/sample.test.mjs'],
  recoveryArtifactHashes = [],
  status = 'draft',
  supersededBy = null,
} = {}) {
  return {
    version: 1,
    id,
    kind: 'wire',
    priorVersion: 'unqualified-current',
    proposedVersion: 'pending-selection',
    affectedSpecs,
    compatibleReaders: [],
    compatibleWriters: [],
    migrationId: null,
    recoveryArtifactHashes,
    threatImpactPath,
    testEvidencePaths,
    status,
    ...(supersededBy !== null ? { supersededBy } : {}),
  };
}

function buildEvidenceManifestObject(sourceCommit, fileEntries) {
  return {
    format: MANIFEST_FORMAT,
    scope: 'local-pbt-assurance-fixture',
    sourceCommit,
    files: fileEntries.map(([path, bytes]) => ({ path, sha256: sha256Hex(bytes) })),
  };
}

// ============================================================================
// TEST 1: scripts/governance/check.mjs & scripts/governance/check-all.mjs
// ============================================================================
test('PBT: governance checkGovernanceRecord, checkMaintainedGovernance, artifact-hash matching, limits & CLI codes', async () => {
  const seed = 0x10610001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=governance-check`;

  await withTempDir('pbt-gov-check-', async base => {
    // 1. Standalone checkGovernanceRecord: valid authority-decision & protocol-proposal + refusal matrix.
    const repo = join(base, 'repo');
    const prevBytes = `prev-artifact-${randHex(rng, 8)}\n`;
    const nextBytes = `next-artifact-${randHex(rng, 8)}\n`;
    const recBytes = `recovery-artifact-${randHex(rng, 8)}\n`;
    const prevHash = sha256Hex(prevBytes);
    const nextHash = sha256Hex(nextBytes);
    const recHash = sha256Hex(recBytes);

    const histDecision = makeDecisionRecord({
      decisionId: randHex(rng, 16),
      evidencePaths: ['docs/governance/prev.txt', 'docs/governance/next.txt'],
      previousArtifactHash: prevHash,
      nextArtifactHash: nextHash,
      status: 'historical',
      supersededBy: 'docs/adr/accepted.md',
    });
    const pendingProposal = makeProposalRecord({
      id: 'g16-acceptance',
      affectedSpecs: ['docs/specs/spec-a.md'],
      threatImpactPath: 'docs/governance/threat.md',
      testEvidencePaths: ['packages/governance/test/rec.txt'],
      recoveryArtifactHashes: [recHash],
      status: 'draft',
      supersededBy: null,
    });

    await writeTree(repo, {
      'docs/governance/prev.txt': prevBytes,
      'docs/governance/next.txt': nextBytes,
      'docs/governance/threat.md': 'threat model\n',
      'docs/adr/accepted.md': '# Accepted\n',
      'docs/specs/spec-a.md': '# Spec A\n',
      'packages/governance/test/rec.txt': recBytes,
      'docs/governance/hist.decision.json': JSON.stringify(histDecision, null, 2) + '\n',
      'docs/governance/prop.proposal.json': JSON.stringify(pendingProposal, null, 2) + '\n',
      'docs/governance/bad-prev.decision.json': JSON.stringify({ ...histDecision, previousArtifactHash: randHex(rng, 32) }, null, 2) + '\n',
      'docs/governance/bad-next.decision.json': JSON.stringify({ ...histDecision, nextArtifactHash: randHex(rng, 32) }, null, 2) + '\n',
      'docs/governance/bad-rec.proposal.json': JSON.stringify({ ...pendingProposal, recoveryArtifactHashes: [randHex(rng, 32)] }, null, 2) + '\n',
      'docs/governance/missing-super.decision.json': JSON.stringify({ ...histDecision, supersededBy: 'docs/adr/missing.md' }, null, 2) + '\n',
      'docs/governance/bad-schema.decision.json': JSON.stringify({ ...histDecision, version: 2 }, null, 2) + '\n',
      'docs/governance/dup-key.decision.json': '{"decisionId":"1","decisionId":"2"}\n',
      'docs/governance/huge.decision.json': ' '.repeat(GOVERNANCE_LIMITS.documentBytes + 16),
    });

    // External file + symlinks (escaping symlink & contained final-component symlink).
    const outsideFile = join(base, 'outside-secret.txt');
    await writeFile(outsideFile, 'secret\n');
    await symlink(outsideFile, join(repo, 'docs/governance/escape-link.txt'));
    await symlink(join(repo, 'docs/governance/prev.txt'), join(repo, 'docs/governance/local-link.json'));
    await writeFile(
      join(repo, 'docs/governance/escape-ref.decision.json'),
      JSON.stringify({ ...histDecision, evidencePaths: ['docs/governance/escape-link.txt'], previousArtifactHash: null, nextArtifactHash: null }),
    );

    const resHist = await checkGovernanceRecord(repo, 'docs/governance/hist.decision.json');
    assert.deepEqual(
      resHist,
      {
        ok: true,
        kind: 'authority-decision',
        status: 'historical',
        historical: true,
        pending: false,
        evidenceFiles: 3,
        authority: 'inert-record-only',
        economicPreparationAllowed: false,
      },
      `${tag}: valid historical authority-decision verified`,
    );

    const resProp = await checkGovernanceRecord(repo, 'docs/governance/prop.proposal.json');
    assert.deepEqual(
      resProp,
      {
        ok: true,
        kind: 'protocol-proposal',
        status: 'draft',
        historical: false,
        pending: true,
        evidenceFiles: 3,
        authority: 'inert-record-only',
        economicPreparationAllowed: false,
      },
      `${tag}: valid pending protocol-proposal verified`,
    );

    // Refusals: unmatched artifact hashes, missing supersededBy, schema error, duplicate key, limit exceeded, escaping/local symlink, traversal.
    for (const [label, rel, expectedCode] of [
      ['bad-prev-hash', 'docs/governance/bad-prev.decision.json', 'ARTIFACT_HASH_UNMATCHED'],
      ['bad-next-hash', 'docs/governance/bad-next.decision.json', 'ARTIFACT_HASH_UNMATCHED'],
      ['bad-rec-hash', 'docs/governance/bad-rec.proposal.json', 'ARTIFACT_HASH_UNMATCHED'],
      ['missing-supersededBy', 'docs/governance/missing-super.decision.json', 'EVIDENCE_OR_RECORD_INVALID'],
      ['dup-json-key', 'docs/governance/dup-key.decision.json', 'EVIDENCE_OR_RECORD_INVALID'],
      ['oversized-doc', 'docs/governance/huge.decision.json', 'LIMIT_EXCEEDED'],
      ['escaping-symlink-ev', 'docs/governance/escape-ref.decision.json', 'EVIDENCE_OR_RECORD_INVALID'],
      ['traversal-arg', '../outside-secret.txt', 'EVIDENCE_OR_RECORD_INVALID'],
    ]) {
      const r = await checkGovernanceRecord(repo, rel);
      assert.deepEqual(r, { ok: false, code: expectedCode }, `${tag} case=${label}: refused with ${expectedCode}`);
    }
    const schemaRes = await checkGovernanceRecord(repo, 'docs/governance/bad-schema.decision.json');
    assert.equal(schemaRes.ok, false, `${tag}: invalid decision schema refused`);
    assert.notEqual(schemaRes.code, 'EVIDENCE_OR_RECORD_INVALID', `${tag}: propagates validateAuthorityDecision error code`);

    // CLI exit codes: 0 (pass), 1 (failure), 2 (usage error).
    const cliCheck = resolve(ROOT, 'scripts/governance/check.mjs');
    const cliArgsBase = ['--import', resolve(ROOT, 'scripts/test-support/register-tsx.mjs'), cliCheck];
    const cOk = spawnSync(process.execPath, [...cliArgsBase, repo, 'docs/governance/hist.decision.json'], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(cOk.status, 0, `${tag}: check CLI exits 0 on valid record: ${cOk.stderr}`);
    assert.equal(JSON.parse(cOk.stdout).ok, true, `${tag}: check CLI outputs ok:true`);

    const cFail = spawnSync(process.execPath, [...cliArgsBase, repo, 'docs/governance/bad-prev.decision.json'], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(cFail.status, 1, `${tag}: check CLI exits 1 on refused record`);
    assert.equal(JSON.parse(cFail.stdout).code, 'ARTIFACT_HASH_UNMATCHED', `${tag}: check CLI reports exact refusal code`);

    const cUsage = spawnSync(process.execPath, [...cliArgsBase, repo], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(cUsage.status, 2, `${tag}: check CLI exits 2 on bad arg count`);
    assert.equal(JSON.parse(cUsage.stdout).code, 'USAGE_ROOT_AND_REPO_RELATIVE_RECORD', `${tag}: check CLI usage error code`);

    // Direct main() check with 1 arg (kills argv length mutant without relying only on subprocess).
    const origWrite = process.stdout.write;
    let captured = '';
    process.stdout.write = chunk => { captured += String(chunk); return true; };
    try {
      const rc = await governanceCheckMain(['only-one']);
      assert.equal(rc, 2, `${tag}: main() returns 2 for 1 arg`);
      assert.equal(JSON.parse(captured).code, 'USAGE_ROOT_AND_REPO_RELATIVE_RECORD', `${tag}: main() writes usage code`);
    } finally {
      process.stdout.write = origWrite;
    }

    // 2. checkMaintainedGovernance on real temp git repo with refs/remotes/origin/main!
    const allRepo = join(base, 'all-repo');
    await mkdir(allRepo, { recursive: true });
    initDeterministicRepo(allRepo);
    const ownedRows = [
      ['docs/governance/prev.txt', prevBytes],
      ['docs/governance/next.txt', nextBytes],
      ['docs/governance/threat.md', 'threat model\n'],
      ['packages/governance/test/rec.txt', recBytes],
    ];
    const boundRows = [
      ['docs/adr/accepted.md', '# Accepted\n'],
      ['docs/specs/spec-a.md', '# Spec A\n'],
    ];
    await writeTree(allRepo, {
      ...Object.fromEntries([...ownedRows, ...boundRows]),
      'docs/governance/a-hist.decision.json': JSON.stringify(histDecision, null, 2) + '\n',
      'docs/governance/b-prop.proposal.json': JSON.stringify(pendingProposal, null, 2) + '\n',
    });
    const baseCommit = commitAll(allRepo, 'initial governance packet');
    gitRun(allRepo, ['update-ref', MAIN_REF, baseCommit]);
    await writeTree(allRepo, {
      [MANIFEST_PATH]: JSON.stringify(buildEvidenceManifestObject(baseCommit, [...ownedRows, ...boundRows]), null, 2) + '\n',
    });

    const allRes = await checkMaintainedGovernance(allRepo);
    assert.deepEqual(
      allRes,
      {
        checked: 2,
        historical: 1,
        pending: 1,
        evidence: {
          sourceCommit: baseCommit,
          mainAncestry: 'checked',
          rows: 6,
          owned: 4,
          bound: 2,
          stale: [],
        },
        economicPreparationAllowed: false,
        authority: 'inert-record-only',
      },
      `${tag}: checkMaintainedGovernance passes with exact counts and inert authority`,
    );

    // Refusals in checkMaintainedGovernance: invalid filename, directory ending in .json, >32 json files, >64 entries, empty dir, bad record, unmerged commit.
    await writeFile(join(allRepo, 'docs/governance/BAD_NAME.json'), '{}');
    await assert.rejects(() => checkMaintainedGovernance(allRepo), /^Error: GOVERNANCE_PACKET_INVALID$/, `${tag}: invalid json filename refused`);
    await rm(join(allRepo, 'docs/governance/BAD_NAME.json'));

    await mkdir(join(allRepo, 'docs/governance/dir-fake.decision.json'));
    await assert.rejects(() => checkMaintainedGovernance(allRepo), /^Error: GOVERNANCE_PACKET_INVALID$/, `${tag}: directory named *.decision.json refused`);
    await rm(join(allRepo, 'docs/governance/dir-fake.decision.json'), { recursive: true });

    await writeFile(join(allRepo, 'docs/governance/z-bad.decision.json'), JSON.stringify({ ...histDecision, previousArtifactHash: randHex(rng, 32) }));
    await assert.rejects(() => checkMaintainedGovernance(allRepo), /^Error: GOVERNANCE_PACKET_INVALID$/, `${tag}: failing record inside docs/governance refused`);
    await rm(join(allRepo, 'docs/governance/z-bad.decision.json'));

    // >32 json packets -> GOVERNANCE_PACKET_LIMIT.
    const lim32Repo = join(base, 'lim32');
    await mkdir(join(lim32Repo, 'docs/governance'), { recursive: true });
    for (let i = 0; i < 33; i++) {
      await writeFile(join(lim32Repo, `docs/governance/p-${i}.decision.json`), '{}');
    }
    await assert.rejects(() => checkMaintainedGovernance(lim32Repo), /^Error: GOVERNANCE_PACKET_LIMIT$/, `${tag}: >32 json packets refused`);

    // >64 total entries -> GOVERNANCE_PACKET_LIMIT.
    const lim64Repo = join(base, 'lim64');
    await mkdir(join(lim64Repo, 'docs/governance'), { recursive: true });
    for (let i = 0; i < 65; i++) {
      await writeFile(join(lim64Repo, `docs/governance/note-${i}.md`), 'x');
    }
    await assert.rejects(() => checkMaintainedGovernance(lim64Repo), /^Error: GOVERNANCE_PACKET_LIMIT$/, `${tag}: >64 total entries refused`);

    // Empty docs/governance -> GOVERNANCE_PACKET_MISSING.
    const emptyGov = join(base, 'empty-gov');
    await mkdir(join(emptyGov, 'docs/governance'), { recursive: true });
    await assert.rejects(() => checkMaintainedGovernance(emptyGov), /^Error: GOVERNANCE_PACKET_MISSING$/, `${tag}: empty docs/governance refused`);

    // Off-main commit in manifest -> EvidenceRefusal COMMIT_NOT_ON_MAIN!
    await writeFile(join(allRepo, 'docs/adr/accepted.md'), '# Unmerged change\n');
    const unmergedSha = commitAll(allRepo, 'unmerged commit', '2027-01-01T00:01:00Z');
    await writeTree(allRepo, {
      [MANIFEST_PATH]: JSON.stringify(
        buildEvidenceManifestObject(unmergedSha, [...ownedRows, ['docs/adr/accepted.md', '# Unmerged change\n'], ['docs/specs/spec-a.md', '# Spec A\n']]),
        null,
        2,
      ) + '\n',
    });
    await assert.rejects(
      () => checkMaintainedGovernance(allRepo),
      err => err instanceof EvidenceRefusal && err.code === 'COMMIT_NOT_ON_MAIN',
      `${tag}: unmerged sourceCommit refused with COMMIT_NOT_ON_MAIN`,
    );
  });
});

// ============================================================================
// TEST 2: scripts/governance/evidence.mjs
// ============================================================================
test('PBT: governance evidence.mjs ownership, path/rowTarget guards, parseManifest, gitAssertOnMain, and checkEvidenceBinding', async () => {
  const seed = 0x10620001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=governance-evidence`;

  // 1. Constants & isOwned exact prefix boundaries.
  assert.equal(Object.isFrozen(OWNED_PREFIXES), true, `${tag}: OWNED_PREFIXES frozen`);
  assert.equal(OWNED_PREFIXES.length, 9, `${tag}: exactly 9 owned prefixes`);
  for (const prefix of OWNED_PREFIXES) {
    assert.equal(isOwned(prefix), true, `${tag} ownedExact=${prefix}: true`);
    if (prefix.endsWith('/')) {
      assert.equal(isOwned(`${prefix}child.json`), true, `${tag} ownedChild=${prefix}: true`);
    }
  }
  for (const nonOwned of [
    'scripts/lib/other.mjs',
    'packages/domain/index.ts',
    'apps/web/src/main.tsx',
    'docs/OPERATOR.md',
    'contracts/evm/src/BasicEscrow.sol',
  ]) {
    assert.equal(isOwned(nonOwned), false, `${tag} nonOwned=${nonOwned}: false`);
  }

  // 2. validPath & pattern contracts.
  assert.equal(COMMIT_PATTERN.test('a'.repeat(40)), true, `${tag}: COMMIT_PATTERN accepts 40 lower hex`);
  assert.equal(HASH_PATTERN.test('b'.repeat(64)), true, `${tag}: HASH_PATTERN accepts 64 lower hex`);
  assert.equal(PATH_PATTERN.test('docs/a_b-1.json'), true, `${tag}: PATH_PATTERN accepts safe path`);
  for (let i = 0; i < 16; i++) {
    const p = `docs/dir-${randHex(rng, 2)}/file_${randHex(rng, 3)}.json`;
    assert.doesNotThrow(() => validPath(p), `${tag} validPath=${i}: accepted`);
  }
  for (const [label, bad] of [
    ['non-string', 42],
    ['leading-slash', '/etc/passwd'],
    ['dotdot', 'docs/../secret.txt'],
    ['space', 'docs/a b.txt'],
    ['backslash', 'docs\\a.txt'],
  ]) {
    assert.throws(
      () => validPath(bad),
      err => err instanceof EvidenceRefusal && err.code === 'INVALID_PATH',
      `${tag} badPath=${label}: throws INVALID_PATH`,
    );
  }

  // 3. parseManifest strict schema, 6..64 row bounds, row key ordering, duplicate path.
  const commitA = randHex(rng, 20);
  const sixRows = Array.from({ length: 6 }, (_, i) => ({ path: `docs/execution/f-${i}.txt`, sha256: randHex(rng, 32) }));
  const validObj = { format: MANIFEST_FORMAT, scope: 'test', sourceCommit: commitA, files: sixRows };
  const parsedOk = parseEvidenceManifest(JSON.stringify(validObj));
  assert.equal(parsedOk.files.length, 6, `${tag}: 6-row manifest accepted`);
  const sixtyFourRows = Array.from({ length: 64 }, (_, i) => ({ path: `docs/execution/r-${i}.txt`, sha256: randHex(rng, 32) }));
  assert.equal(parseEvidenceManifest(JSON.stringify({ ...validObj, files: sixtyFourRows })).files.length, 64, `${tag}: 64-row manifest accepted`);

  for (const [label, rawText, expectedCode] of [
    ['not-json', '{broken', 'INVALID_MANIFEST'],
    ['missing-key', JSON.stringify({ format: MANIFEST_FORMAT, scope: 'test', files: sixRows }), 'INVALID_MANIFEST'],
    ['extra-key', JSON.stringify({ ...validObj, extra: 1 }), 'INVALID_MANIFEST'],
    ['wrong-format', JSON.stringify({ ...validObj, format: 'other/v1' }), 'INVALID_MANIFEST'],
    ['bad-commit', JSON.stringify({ ...validObj, sourceCommit: 'A'.repeat(40) }), 'INVALID_MANIFEST'],
    ['five-rows', JSON.stringify({ ...validObj, files: sixRows.slice(0, 5) }), 'INVALID_MANIFEST'],
    ['sixty-five-rows', JSON.stringify({ ...validObj, files: [...sixtyFourRows, { path: 'docs/execution/r-65.txt', sha256: randHex(rng, 32) }] }), 'INVALID_MANIFEST'],
    ['reversed-row-keys', JSON.stringify({ ...validObj, files: sixRows.map((r, i) => (i === 0 ? { sha256: r.sha256, path: r.path } : r)) }), 'INVALID_MANIFEST'],
    ['bad-row-hash', JSON.stringify({ ...validObj, files: sixRows.map((r, i) => (i === 0 ? { ...r, sha256: 'short' } : r)) }), 'INVALID_MANIFEST'],
    ['dup-row-path', JSON.stringify({ ...validObj, files: [sixRows[0], ...sixRows.slice(0, 5)] }), 'DUPLICATE_PATH'],
    ['bad-row-path', JSON.stringify({ ...validObj, files: sixRows.map((r, i) => (i === 0 ? { ...r, path: '../escape' } : r)) }), 'INVALID_PATH'],
  ]) {
    assert.throws(
      () => parseEvidenceManifest(rawText),
      err => err instanceof EvidenceRefusal && err.code === expectedCode,
      `${tag} parseManifest=${label}: throws ${expectedCode}`,
    );
  }

  // 4. rowTarget, gitAssertOnMain (incl. shallow, symbolic ref, non-commit tree, subdir, unmerged branch), gitReadCommitted, checkEvidenceBinding!
  await withTempDir('pbt-gov-ev-', async base => {
    const repo = join(base, 'repo');
    await mkdir(repo, { recursive: true });
    initDeterministicRepo(repo);

    const ownedFiles = [
      ['docs/execution/a.txt', 'owned-a\n'],
      ['docs/governance/b.txt', 'owned-b\n'],
      ['scripts/lib/tool-path.mjs', 'owned-c\n'],
    ];
    const boundFiles = [
      ['packages/domain/a.txt', 'bound-a\n'],
      ['packages/schemas/b.txt', 'bound-b\n'],
      ['apps/web/c.txt', 'bound-c\n'],
    ];
    await writeTree(repo, Object.fromEntries([...ownedFiles, ...boundFiles]));
    const c1 = commitAll(repo, 'commit 1', '2027-01-01T00:00:00Z');
    await writeFile(join(repo, 'packages/domain/a.txt'), 'bound-a-v2\n');
    const c2 = commitAll(repo, 'commit 2', '2027-01-01T00:01:00Z');
    gitRun(repo, ['update-ref', MAIN_REF, c2]);

    // rowTarget checks: contained file, missing optional vs required, escaping symlink, directory, oversized file.
    const realRepo = await realpath(repo);
    assert.equal(await rowTarget(realRepo, 'docs/execution/a.txt'), join(realRepo, 'docs/execution/a.txt'), `${tag}: rowTarget returns canonical contained path`);
    assert.equal(await rowTarget(realRepo, 'docs/execution/nope.txt', true), null, `${tag}: rowTarget optional missing returns null`);
    await assert.rejects(() => rowTarget(realRepo, 'docs/execution/nope.txt', false), err => err instanceof EvidenceRefusal && err.code === 'MISSING_FILE', `${tag}: rowTarget required missing throws MISSING_FILE`);
    const outFile = join(base, 'outside.txt');
    await writeFile(outFile, 'out');
    await symlink(outFile, join(repo, 'docs/execution/sym-out.txt'));
    await assert.rejects(() => rowTarget(realRepo, 'docs/execution/sym-out.txt'), err => err instanceof EvidenceRefusal && err.code === 'ESCAPES_REPOSITORY', `${tag}: rowTarget escaping symlink throws ESCAPES_REPOSITORY`);
    await rm(join(repo, 'docs/execution/sym-out.txt'));
    await mkdir(join(repo, 'docs/execution/sub'), { recursive: true });
    await assert.rejects(() => rowTarget(realRepo, 'docs/execution/sub'), err => err instanceof EvidenceRefusal && err.code === 'NOT_A_FILE', `${tag}: rowTarget directory throws NOT_A_FILE`);
    await writeFile(join(repo, 'docs/execution/big.bin'), Buffer.alloc(MAX_FILE_BYTES + 1, 0x41));
    await assert.rejects(() => rowTarget(realRepo, 'docs/execution/big.bin'), err => err instanceof EvidenceRefusal && err.code === 'FILE_TOO_LARGE', `${tag}: rowTarget >2MiB throws FILE_TOO_LARGE`);
    await rm(join(repo, 'docs/execution/big.bin'));

    // gitAssertOnMain: ancestor c1 and tip c2 both pass!
    assert.equal(gitAssertOnMain(repo, c1), c1, `${tag}: ancestor commit c1 passes gitAssertOnMain`);
    assert.equal(gitAssertOnMain(repo, c2), c2, `${tag}: tip commit c2 passes gitAssertOnMain`);
    assert.throws(() => gitAssertOnMain(repo, 'not-a-sha'), err => err instanceof EvidenceRefusal && err.code === 'INVALID_COMMIT', `${tag}: malformed commit throws INVALID_COMMIT`);
    // Subdirectory of repo -> MAIN_ANCESTRY_UNAVAILABLE.
    assert.throws(() => gitAssertOnMain(join(repo, 'docs'), c1), err => err instanceof EvidenceRefusal && err.code === 'MAIN_ANCESTRY_UNAVAILABLE', `${tag}: subdir root throws MAIN_ANCESTRY_UNAVAILABLE`);
    // Non-git directory -> MAIN_ANCESTRY_UNAVAILABLE.
    const nonGit = join(base, 'non-git');
    await mkdir(nonGit, { recursive: true });
    assert.throws(() => gitAssertOnMain(nonGit, c1), err => err instanceof EvidenceRefusal && err.code === 'MAIN_ANCESTRY_UNAVAILABLE', `${tag}: non-git dir throws MAIN_ANCESTRY_UNAVAILABLE`);
    // Tree object (valid 40-hex git object, NOT a commit!) -> INVALID_COMMIT.
    const treeHash = gitRun(repo, ['rev-parse', `${c1}^{tree}`]);
    assert.throws(() => gitAssertOnMain(repo, treeHash), err => err instanceof EvidenceRefusal && err.code === 'INVALID_COMMIT', `${tag}: git tree hash throws INVALID_COMMIT`);
    // Unmerged side branch commit -> COMMIT_NOT_ON_MAIN.
    gitRun(repo, ['checkout', '-b', 'side']);
    await writeFile(join(repo, 'packages/domain/a.txt'), 'side-branch\n');
    const cSide = commitAll(repo, 'side commit', '2027-01-01T00:02:00Z');
    assert.throws(() => gitAssertOnMain(repo, cSide), err => err instanceof EvidenceRefusal && err.code === 'COMMIT_NOT_ON_MAIN', `${tag}: unmerged side commit throws COMMIT_NOT_ON_MAIN`);
    gitRun(repo, ['checkout', 'main']);

    // Symbolic ref refs/remotes/origin/main -> MAIN_REF_UNAVAILABLE; missing MAIN_REF -> MAIN_REF_UNAVAILABLE.
    const symGitRepo = join(base, 'sym-ref-repo');
    await mkdir(symGitRepo, { recursive: true });
    initDeterministicRepo(symGitRepo);
    await writeFile(join(symGitRepo, 'a.txt'), '1');
    const sc1 = commitAll(symGitRepo, 'init');
    assert.throws(() => gitAssertOnMain(symGitRepo, sc1), err => err instanceof EvidenceRefusal && err.code === 'MAIN_REF_UNAVAILABLE', `${tag}: missing MAIN_REF throws MAIN_REF_UNAVAILABLE`);
    gitRun(symGitRepo, ['symbolic-ref', MAIN_REF, 'refs/heads/main']);
    assert.throws(() => gitAssertOnMain(symGitRepo, sc1), err => err instanceof EvidenceRefusal && err.code === 'MAIN_REF_UNAVAILABLE', `${tag}: symbolic MAIN_REF throws MAIN_REF_UNAVAILABLE`);

    // Shallow clone -> SHALLOW_HISTORY!
    const shallowRepo = join(base, 'shallow-repo');
    execFileSync('git', ['clone', '--depth', '1', `file://${repo}`, shallowRepo], { env: FIXED_GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.throws(() => gitAssertOnMain(shallowRepo, c2), err => err instanceof EvidenceRefusal && err.code === 'SHALLOW_HISTORY', `${tag}: shallow repo throws SHALLOW_HISTORY`);

    // gitReadCommitted checks.
    assert.equal(gitReadCommitted(repo, c1, 'packages/domain/a.txt').toString('utf8'), 'bound-a\n', `${tag}: gitReadCommitted reads exact committed bytes at c1`);
    assert.throws(() => gitReadCommitted(repo, 'bad', 'packages/domain/a.txt'), err => err instanceof EvidenceRefusal && err.code === 'INVALID_PATH', `${tag}: bad commit in gitReadCommitted throws INVALID_PATH`);
    assert.throws(() => gitReadCommitted(repo, c1, 'packages/domain/does-not-exist.txt'), err => err instanceof EvidenceRefusal && err.code === 'COMMITTED_BYTES_UNAVAILABLE', `${tag}: missing committed file throws COMMITTED_BYTES_UNAVAILABLE`);

    // checkEvidenceBinding: clean at c1 with working-tree drift on bound row -> passes with stale!
    await writeTree(repo, {
      [MANIFEST_PATH]: JSON.stringify(buildEvidenceManifestObject(c1, [...ownedFiles, ...boundFiles]), null, 2) + '\n',
    });
    const bindingAtC1 = await checkEvidenceBinding({ root: repo });
    assert.equal(bindingAtC1.sourceCommit, c1, `${tag}: binding sourceCommit == c1`);
    assert.equal(bindingAtC1.mainAncestry, 'checked', `${tag}: binding mainAncestry == checked`);
    assert.equal(bindingAtC1.owned, 3, `${tag}: binding owned == 3`);
    assert.equal(bindingAtC1.bound, 3, `${tag}: binding bound == 3`);
    assert.deepEqual(bindingAtC1.stale, ['packages/domain/a.txt'], `${tag}: drifted non-owned file reported in stale`);

    // Deleting a non-owned working-tree file still passes and adds it to sorted stale!
    await rm(join(repo, 'apps/web/c.txt'));
    const bindingDeleted = await checkEvidenceBinding({ root: repo });
    assert.deepEqual(bindingDeleted.stale, ['apps/web/c.txt', 'packages/domain/a.txt'], `${tag}: deleted non-owned file reported in sorted stale`);
    await writeFile(join(repo, 'apps/web/c.txt'), 'bound-c\n');

    // Owned row working-tree drift -> OWNED_ROW_MISMATCH!
    await writeFile(join(repo, 'docs/execution/a.txt'), 'owned-a-tampered\n');
    await assert.rejects(() => checkEvidenceBinding({ root: repo }), err => err instanceof EvidenceRefusal && err.code === 'OWNED_ROW_MISMATCH', `${tag}: owned working-tree drift throws OWNED_ROW_MISMATCH`);
    await writeFile(join(repo, 'docs/execution/a.txt'), 'owned-a\n');

    // Non-owned row committed bytes > MAX_FILE_BYTES -> RECORDED_HASH_MISMATCH!
    await assert.rejects(
      () => checkEvidenceBinding({ root: repo, readCommitted: () => Buffer.alloc(MAX_FILE_BYTES + 1, 0x42) }),
      err => err instanceof EvidenceRefusal && err.code === 'RECORDED_HASH_MISMATCH',
      `${tag}: oversized committed bytes throws RECORDED_HASH_MISMATCH`,
    );

    // Non-owned row hash mismatch at sourceCommit -> RECORDED_HASH_MISMATCH!
    await assert.rejects(
      () => checkEvidenceBinding({ root: repo, readCommitted: () => Buffer.from('wrong-bytes') }),
      err => err instanceof EvidenceRefusal && err.code === 'RECORDED_HASH_MISMATCH',
      `${tag}: mismatched committed hash throws RECORDED_HASH_MISMATCH`,
    );

    // allowLocal skips ancestry check on off-main commit, whereas default enforces COMMIT_NOT_ON_MAIN before rows!
    const sideManifest = buildEvidenceManifestObject(cSide, [...ownedFiles, ['packages/domain/a.txt', 'side-branch\n'], ...boundFiles.slice(1)]);
    await writeTree(repo, { [MANIFEST_PATH]: JSON.stringify(sideManifest, null, 2) + '\n' });
    await assert.rejects(() => checkEvidenceBinding({ root: repo }), err => err instanceof EvidenceRefusal && err.code === 'COMMIT_NOT_ON_MAIN', `${tag}: off-main commit rejected even when hashes match`);
    const localOk = await checkEvidenceBinding({ root: repo, allowLocal: true });
    assert.equal(localOk.mainAncestry, 'skipped-allow-local', `${tag}: allowLocal skips main ancestry check`);
    assert.equal(evidenceSha256('abc'), sha256Hex('abc'), `${tag}: exported sha256 matches node crypto`);
  });
});

// ============================================================================
// TEST 3: scripts/governance/refresh-evidence-manifest.mjs
// ============================================================================
test('PBT: governance refresh-evidence-manifest in-place refresh, --check, --commit, selective paths & refusals', async () => {
  const seed = 0x10630001;
  const tag = `seed=0x${seed.toString(16)} tag=refresh-evidence-manifest`;

  await withTempDir('pbt-gov-refresh-', async base => {
    const repo = join(base, 'repo');
    await mkdir(repo, { recursive: true });
    initDeterministicRepo(repo);

    const ownedA = 'docs/execution/a.txt';
    const ownedB = 'docs/governance/b.txt';
    const ownedC = 'scripts/lib/tool-path.mjs';
    const boundA = 'packages/domain/a.txt';
    const boundB = 'packages/schemas/b.txt';
    const boundC = 'apps/web/c.txt';

    const initialFiles = {
      [ownedA]: 'owned-a-v1\n',
      [ownedB]: 'owned-b-v1\n',
      [ownedC]: 'owned-c-v1\n',
      [boundA]: 'bound-a-v1\n',
      [boundB]: 'bound-b-v1\n',
      [boundC]: 'bound-c-v1\n',
    };
    await writeTree(repo, initialFiles);
    const c1 = commitAll(repo, 'v1', '2027-01-01T00:00:00Z');
    await writeFile(join(repo, boundA), 'bound-a-v2\n');
    const c2 = commitAll(repo, 'v2', '2027-01-01T00:01:00Z');
    gitRun(repo, ['update-ref', MAIN_REF, c2]);

    const manifestV1 = buildEvidenceManifestObject(c1, Object.entries(initialFiles));
    const manifestV1Text = JSON.stringify(manifestV1, null, 2) + '\n';
    await writeTree(repo, { [MANIFEST_PATH]: manifestV1Text });

    // 1. Current manifest: no changes, not written, exact text preserved.
    const rCurrent = await refreshEvidenceManifest({ root: repo, check: false });
    assert.deepEqual(rCurrent.changed, [], `${tag}: current manifest has 0 changes`);
    assert.equal(rCurrent.written, false, `${tag}: current manifest not written`);
    assert.equal(rCurrent.text, manifestV1Text, `${tag}: current manifest text untouched`);

    // 2. Edit two owned files: check=true reports both without writing; selective paths updates ONLY selected owned row!
    await writeFile(join(repo, ownedA), 'owned-a-v2\n');
    await writeFile(join(repo, ownedB), 'owned-b-v2\n');
    const rCheck = await refreshEvidenceManifest({ root: repo, check: true });
    assert.equal(rCheck.written, false, `${tag}: check=true never writes`);
    assert.deepEqual(rCheck.changed.map(c => c.path), [ownedA, ownedB], `${tag}: check=true reports both stale owned rows`);
    assert.equal(await readFile(join(repo, MANIFEST_PATH), 'utf8'), manifestV1Text, `${tag}: file on disk unchanged after check=true`);

    const rSel = await refreshEvidenceManifest({ root: repo, paths: [ownedA], check: false });
    assert.equal(rSel.written, true, `${tag}: selective owned refresh writes`);
    assert.deepEqual(rSel.changed, [{ path: ownedA, old: sha256Hex('owned-a-v1\n'), new: sha256Hex('owned-a-v2\n') }], `${tag}: only ownedA updated`);

    // Remaining ownedB updated on full refresh, preserving byte layout and row order!
    const rFull = await refreshEvidenceManifest({ root: repo, check: false });
    assert.equal(rFull.written, true, `${tag}: full refresh updates ownedB`);
    assert.deepEqual(rFull.changed.map(c => c.path), [ownedB], `${tag}: only ownedB changed`);
    assert.equal(JSON.parse(rFull.text).files.map(r => r.path).join(','), Object.keys(initialFiles).join(','), `${tag}: exact row order preserved`);

    // 3. Unlisted path -> NOT_IN_MANIFEST; missing unselected owned file -> MISSING_FILE!
    await assert.rejects(() => refreshEvidenceManifest({ root: repo, paths: ['docs/execution/unlisted.txt'] }), err => err instanceof EvidenceRefusal && err.code === 'NOT_IN_MANIFEST', `${tag}: unlisted path throws NOT_IN_MANIFEST`);
    await rm(join(repo, ownedC));
    await assert.rejects(() => refreshEvidenceManifest({ root: repo, paths: [ownedA] }), err => err instanceof EvidenceRefusal && err.code === 'MISSING_FILE', `${tag}: missing unselected row throws MISSING_FILE`);
    await writeFile(join(repo, ownedC), 'owned-c-v1\n');

    // 4. Staying on same sourceCommit with drifted non-owned hash -> RECORDED_HASH_MISMATCH!
    await assert.rejects(
      () => refreshEvidenceManifest({ root: repo, readCommitted: () => Buffer.from('drifted-non-owned') }),
      err => err instanceof EvidenceRefusal && err.code === 'RECORDED_HASH_MISMATCH',
      `${tag}: non-owned mismatch at same commit throws RECORDED_HASH_MISMATCH`,
    );

    // 5. Moving --commit to c2 (on main) updates sourceCommit AND boundA in place!
    const rMove = await refreshEvidenceManifest({ root: repo, commit: c2 });
    assert.equal(rMove.written, true, `${tag}: --commit c2 writes refreshed manifest`);
    assert.deepEqual(rMove.changed.map(c => c.path), ['sourceCommit', boundA], `${tag}: --commit c2 updates sourceCommit and drifted boundA`);
    assert.equal(JSON.parse(rMove.text).sourceCommit, c2, `${tag}: updated sourceCommit equals c2`);
    assert.equal(JSON.parse(rMove.text).files.find(r => r.path === boundA).sha256, sha256Hex('bound-a-v2\n'), `${tag}: boundA hash equals c2 committed bytes`);

    // 6. Invalid commit revisions -> INVALID_COMMIT; unmerged commit -> COMMIT_NOT_ON_MAIN!
    for (const badRev of ['', '-bad', 'does-not-exist-rev', 'a b']) {
      await assert.rejects(() => refreshEvidenceManifest({ root: repo, commit: badRev }), err => err instanceof EvidenceRefusal && err.code === 'INVALID_COMMIT', `${tag} rev=${JSON.stringify(badRev)}: throws INVALID_COMMIT`);
    }
    gitRun(repo, ['checkout', '-b', 'feat']);
    await writeFile(join(repo, boundB), 'bound-b-feat\n');
    const cFeat = commitAll(repo, 'feat', '2027-01-01T00:02:00Z');
    await assert.rejects(() => refreshEvidenceManifest({ root: repo, commit: cFeat }), err => err instanceof EvidenceRefusal && err.code === 'COMMIT_NOT_ON_MAIN', `${tag}: unmerged --commit throws COMMIT_NOT_ON_MAIN`);
    const rFeatLocal = await refreshEvidenceManifest({ root: repo, commit: cFeat, allowLocal: true, check: true });
    assert.deepEqual(rFeatLocal.changed.map(c => c.path), ['sourceCommit', boundB], `${tag}: allowLocal permits fixture refresh to unmerged commit`);

    // 7. Compact JSON without `"sourceCommit": "<sha>"` spacing -> INVALID_MANIFEST when moving commit!
    const compactManifest = JSON.stringify(JSON.parse(await readFile(join(repo, MANIFEST_PATH), 'utf8')));
    await writeFile(join(repo, MANIFEST_PATH), compactManifest);
    await assert.rejects(() => refreshEvidenceManifest({ root: repo, commit: c1 }), err => err instanceof EvidenceRefusal && err.code === 'INVALID_MANIFEST', `${tag}: unlocatable sourceCommit spacing throws INVALID_MANIFEST`);

    // 8. CLI smoke on real repo (--check exits 0; bad --commit exits 2).
    const cliRefresh = resolve(ROOT, 'scripts/governance/refresh-evidence-manifest.mjs');
    const cliOk = spawnSync(process.execPath, [cliRefresh, '--check'], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(cliOk.status, 0, `${tag}: live repo --check exits 0: ${cliOk.stderr}`);
    assert.equal(cliOk.stdout.includes('evidence manifest current'), true, `${tag}: live repo prints current`);
    const cliBad = spawnSync(process.execPath, [cliRefresh, '--check', '--commit', '-invalid'], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(cliBad.status, 2, `${tag}: invalid CLI --commit exits 2`);
    assert.equal(cliBad.stderr.includes('INVALID_COMMIT'), true, `${tag}: invalid CLI --commit prints refusal`);
  });
});

// ============================================================================
// TEST 4: scripts/distribution/manifest.mjs
// ============================================================================
test('PBT: distribution manifest allowlists, validateManifest strict invariants, round-trip & reviewPacket', () => {
  const seed = 0x10640001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=distribution-manifest`;

  // 1. compare strict code-unit order & constants.
  assert.equal(distCompare('A', 'a'), -1, `${tag}: uppercase sorts before lowercase`);
  assert.equal(distCompare('b', 'a'), 1, `${tag}: b > a`);
  assert.equal(distCompare('same', 'same'), 0, `${tag}: equal strings compare 0`);
  assert.equal(Object.isFrozen(APPROVAL), true, `${tag}: APPROVAL frozen`);
  assert.equal(Object.values(APPROVAL).every(v => v === false), true, `${tag}: all approval flags false`);
  assert.equal(WIKI_NAMES.length, 7, `${tag}: 7 wiki names`);

  // 2. allowedSourceInputPath & allowedAssetPath allow/deny matrices.
  for (const okSrc of [
    ...RECIPE_INPUTS.slice(0, 6),
    PUBLIC_COPIES[0][0],
    'packages/personalization/favorites.ts',
    'packages/personalization/src/favorites.ts',
    'packages/personalization/templates.ts',
    'packages/personalization/src/trade-draft-store.ts',
    'apps/web/src/main.tsx',
    'apps/web/scripts/build.mjs',
    'packages/security/release-context.ts',
    'packages/wallet/contract-acceptance.ts',
    'packages/domain/index.ts',
    'packages/domain/src/trade-terms.ts',
    'packages/domain/test/a.test.mjs',
    'node_modules/react/index.js',
    'node_modules/scheduler/index.js',
  ]) {
    assert.equal(allowedSourceInputPath(okSrc), true, `${tag} allowSrc=${okSrc}: allowed`);
  }
  for (const badSrc of [
    '.env',
    'apps/web/.env.local',
    'packages/personalization/index.ts',
    'packages/personalization/src/other.ts',
    'node_modules/evil/index.js',
    'scripts/unknown-tool.mjs',
    'secrets/key.pem',
  ]) {
    assert.equal(allowedSourceInputPath(badSrc), false, `${tag} denySrc=${badSrc}: denied`);
  }
  assert.throws(() => allowedSourceInputPath('../escape.ts'), /^Error: ARTIFACT_PATH$/, `${tag}: unsafe path throws ARTIFACT_PATH`);

  for (const okAsset of [
    'client/index.html',
    'portal/portal-build.json',
    'review-packet.json',
    'wiki/docs-consistency.json',
    'client/assets/index-Abc1.js',
    'client/assets/index-Abc1.css',
    'client/assets/OfflineRoot-Abc1.js',
    'client/assets/vault.worker-Abc1.js',
    'client/assets/decode.worker-Abc1.js',
  ]) {
    assert.equal(allowedAssetPath(okAsset), true, `${tag} allowAsset=${okAsset}: allowed`);
  }
  for (const badAsset of [
    'client/assets/other-Abc1.js',
    'client/assets/localnet.worker-Abc1.js',
    'portal/app.js',
    'distribution-manifest.json',
  ]) {
    assert.equal(allowedAssetPath(badAsset), false, `${tag} denyAsset=${badAsset}: denied`);
  }

  // 3. Build a complete valid synthetic manifest -> validateManifest + manifestBytes + parseManifest round-trip!
  const publicDigestBySource = new Map();
  for (const [srcPath] of PUBLIC_COPIES) {
    const len = 64 + Math.floor(rng() * 128);
    publicDigestBySource.set(srcPath, { bytes: len, sha256: randHex(rng, 32) });
  }
  const inputPaths = [...new Set([...RECIPE_INPUTS, ...PUBLIC_COPIES.map(([src]) => src)])].sort(distCompare);
  const validInputs = inputPaths.map(path => {
    const shared = publicDigestBySource.get(path);
    return shared ? { path, ...shared } : { path, bytes: 128, sha256: randHex(rng, 32) };
  });

  const requiredAssets = [
    ...['index.html', '_headers', 'content-policy.json', 'third-party-licenses.json', 'core-graph-document.json', 'core-graph-worker.json', QR_DECODER_GRAPH, 'local-build-evidence.json'].map(p => `client/${p}`),
    ...['index.html', 'portal.css', '_headers', 'content-policy.json', 'portal-build.json', 'downloads/BasicEscrow.json', 'downloads/BasicEscrow.sol', 'downloads/CANONICAL-EVM.md'].map(p => `portal/${p}`),
    ...PUBLIC_COPIES.map(([, dst]) => dst),
    'wiki/docs-consistency.json',
    'review-packet.json',
    'client/assets/index-aa11.js',
    'client/assets/index-aa11.css',
    'client/assets/OfflineRoot-aa11.js',
    'client/assets/vault.worker-aa11.js',
    'client/assets/decode.worker-aa11.js',
  ].sort(distCompare);

  const pubSrcByDst = new Map(PUBLIC_COPIES.map(([src, dst]) => [dst, src]));
  const validAssets = requiredAssets.map(path => {
    const src = pubSrcByDst.get(path);
    if (src) return { path, ...publicDigestBySource.get(src) };
    return { path, bytes: 256, sha256: randHex(rng, 32) };
  });

  const makeValidManifest = () => ({
    format: DIST_FORMAT,
    source: {
      commit: randHex(rng, 20),
      dirty: false,
      statusSha256: randHex(rng, 32),
      inputs: validInputs.map(r => ({ ...r })),
    },
    build: {
      profile: 'default-meta-client+scriptless-source-portal+unpublished-wiki',
      node: 'v24.24.0',
      npm: '11.17.0',
      vite: '8.3.7',
      typescript: '7.0.0-dev',
      react: '19.3.1',
      reactDom: '19.3.1',
      platform: 'linux',
      arch: 'x64',
      nodeExecutableSha256: randHex(rng, 32),
      passes: 2,
      localBytesEqual: true,
      independentWitnesses: 0,
    },
    approval: { ...APPROVAL },
    assets: validAssets.map(r => ({ ...r })),
    assetSetSha256: distSha256(JSON.stringify(validAssets)),
    selfHashIncluded: false,
  });

  const m0 = makeValidManifest();
  const validated = validateDistManifest(m0);
  assert.equal(Object.isFrozen(validated), true, `${tag}: validated manifest frozen`);
  const serialized = distManifestBytes(m0);
  const reparsed = parseDistManifest(new Uint8Array(serialized));
  assert.deepEqual(reparsed, validated, `${tag}: manifestBytes/parseManifest round-trip exact`);

  // 4. Exhaustive refusal matrix for validateManifest (every invariant tested in isolation!).
  const mutateAndCheck = (label, mutator) => {
    const candidate = makeValidManifest();
    mutator(candidate);
    assert.throws(
      () => validateDistManifest(candidate),
      /^Error: DISTRIBUTION_MANIFEST_INVALID$/,
      `${tag} manifestMut=${label}: refused`,
    );
  };

  mutateAndCheck('wrong-format', m => { m.format = 'other/v1'; });
  mutateAndCheck('selfHashIncluded-true', m => { m.selfHashIncluded = true; });
  mutateAndCheck('extra-top-key', m => { m.extra = 1; });
  mutateAndCheck('bad-commit-upper', m => { m.source.commit = 'A'.repeat(40); });
  mutateAndCheck('non-bool-dirty', m => { m.source.dirty = 'false'; });
  mutateAndCheck('bad-statusSha256', m => { m.source.statusSha256 = 'short'; });
  mutateAndCheck('missing-recipe-input', m => { m.source.inputs = m.source.inputs.filter(r => r.path !== RECIPE_INPUTS[0]); });
  mutateAndCheck('unsorted-inputs', m => { [m.source.inputs[0], m.source.inputs[1]] = [m.source.inputs[1], m.source.inputs[0]]; });
  mutateAndCheck('case-insensitive-dup-input', m => {
    const extra = { path: 'apps/web/src/Main.tsx', bytes: 10, sha256: randHex(rng, 32) };
    const extra2 = { path: 'apps/web/src/main.tsx', bytes: 10, sha256: randHex(rng, 32) };
    m.source.inputs = [...m.source.inputs, extra, extra2].sort((a, b) => distCompare(a.path, b.path));
  });
  mutateAndCheck('zero-byte-input', m => { m.source.inputs[0].bytes = 0; });
  mutateAndCheck('oversized-input', m => { m.source.inputs[0].bytes = DIST_MAX_FILE_BYTES + 1; });
  mutateAndCheck('total-bytes-overflow', m => {
    for (let i = 0; i < 10; i++) m.source.inputs[i].bytes = DIST_MAX_FILE_BYTES;
    assert.equal(10 * DIST_MAX_FILE_BYTES > DIST_MAX_TOTAL_BYTES, true, `${tag}: overflow fixture exceeds MAX_TOTAL_BYTES`);
  });
  mutateAndCheck('wrong-build-profile', m => { m.build.profile = 'prod'; });
  mutateAndCheck('passes-1', m => { m.build.passes = 1; });
  mutateAndCheck('localBytesEqual-false', m => { m.build.localBytesEqual = false; });
  mutateAndCheck('independentWitnesses-1', m => { m.build.independentWitnesses = 1; });
  mutateAndCheck('bad-semver', m => { m.build.vite = 'not-semver'; });
  mutateAndCheck('bad-platform', m => { m.build.platform = 'freebsd'; });
  mutateAndCheck('bad-arch', m => { m.build.arch = 'ia32'; });
  for (const flag of Object.keys(APPROVAL)) {
    mutateAndCheck(`approval-${flag}-true`, m => { m.approval[flag] = true; });
  }
  mutateAndCheck('missing-required-asset', m => {
    m.assets = m.assets.filter(a => a.path !== 'review-packet.json');
    m.assetSetSha256 = distSha256(JSON.stringify(m.assets));
  });
  mutateAndCheck('duplicate-hashed-worker', m => {
    m.assets = [...m.assets, { path: 'client/assets/vault.worker-bb22.js', bytes: 12, sha256: randHex(rng, 32) }].sort((a, b) => distCompare(a.path, b.path));
    m.assetSetSha256 = distSha256(JSON.stringify(m.assets));
  });
  mutateAndCheck('missing-hashed-decode-worker', m => {
    m.assets = m.assets.filter(a => !a.path.startsWith('client/assets/decode.worker-'));
    m.assetSetSha256 = distSha256(JSON.stringify(m.assets));
  });
  mutateAndCheck('assetSetSha256-mismatch', m => { m.assetSetSha256 = randHex(rng, 32); });
  mutateAndCheck('public-copy-sha-mismatch', m => {
    const idx = m.assets.findIndex(a => a.path === PUBLIC_COPIES[0][1]);
    m.assets[idx].sha256 = randHex(rng, 32);
    m.assetSetSha256 = distSha256(JSON.stringify(m.assets));
  });
  mutateAndCheck('public-copy-bytes-mismatch', m => {
    const idx = m.assets.findIndex(a => a.path === PUBLIC_COPIES[0][1]);
    m.assets[idx].bytes += 1;
    m.assetSetSha256 = distSha256(JSON.stringify(m.assets));
  });
  mutateAndCheck('accessor-getter-property', m => {
    Object.defineProperty(m, 'format', { enumerable: true, get: () => DIST_FORMAT });
  });
  mutateAndCheck('sparse-assets-array', m => {
    const sparse = new Array(m.assets.length);
    for (let i = 1; i < m.assets.length; i++) sparse[i] = m.assets[i];
    m.assets = sparse;
  });

  // 5. reviewPacket valid & refusal matrix.
  const validDocs = {
    engineeringConsistency: true,
    semanticApproval: false,
    published: false,
    approvedRelease: null,
    sourceCommit: randHex(rng, 20),
    linkReportDigest: randHex(rng, 32),
  };
  const pkt = reviewPacket(validDocs);
  assert.equal(Object.isFrozen(pkt), true, `${tag}: reviewPacket frozen`);
  assert.equal(pkt.format, 'p2p-offramp/unsigned-distribution-review/v1', `${tag}: reviewPacket format`);
  assert.deepEqual(pkt.approval, APPROVAL, `${tag}: reviewPacket approval matches APPROVAL`);
  assert.equal(pkt.recovery.executableIncluded, false, `${tag}: recovery executable excluded`);
  assert.equal(pkt.recovery.reason, 'KEY_UNPINNED', `${tag}: recovery reason KEY_UNPINNED`);
  assert.equal(pkt.documentation.sourceCommit, validDocs.sourceCommit, `${tag}: reviewPacket binds sourceCommit`);
  assert.equal(pkt.documentation.linkReportDigest, validDocs.linkReportDigest, `${tag}: reviewPacket binds linkReportDigest`);

  for (const [label, badDocs] of [
    ['null', null],
    ['consistency-false', { ...validDocs, engineeringConsistency: false }],
    ['semanticApproval-true', { ...validDocs, semanticApproval: true }],
    ['published-true', { ...validDocs, published: true }],
    ['approvedRelease-nonnull', { ...validDocs, approvedRelease: 'v1' }],
    ['bad-commit', { ...validDocs, sourceCommit: 'short' }],
    ['bad-digest', { ...validDocs, linkReportDigest: 'bad' }],
    ['getter-prop', Object.defineProperty({ ...validDocs }, 'published', { enumerable: true, get: () => false })],
  ]) {
    assert.throws(() => reviewPacket(badDocs), /^Error: DISTRIBUTION_MANIFEST_INVALID$/, `${tag} reviewPacket=${label}: refused`);
  }
});

// ============================================================================
// TEST 5: scripts/distribution/stage.mjs (verifyDistribution + pre-build guards)
// ============================================================================
test('PBT: distribution stage verifyDistribution end-to-end tamper controls, outputPath guards & CLI refusals', async () => {
  const seed = 0x10650001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=distribution-stage`;

  await withTempDir('pbt-dist-stage-', async base => {
    const stageDir = join(base, 'staged');
    const portalOut = join(stageDir, 'portal');
    const clientOut = join(stageDir, 'client');
    await mkdir(stageDir, { recursive: true });
    await mkdir(clientOut, { recursive: true });

    // 1. Build a real valid portal in ~15ms using buildPortal({ outDir })!
    const portalBuilt = await buildPortal({ outDir: portalOut });
    assert.equal(portalBuilt.report.releaseEnabled, false, `${tag}: fixture portal built with releaseEnabled=false`);

    // 2. Build a complete valid offline client/ directory matching scanBuild & allowedAssetPath!
    const offMeta = buildOfflineContentPolicy({ version: 1, releaseId: 'local-development', delivery: 'meta' });
    const offHdr = buildOfflineContentPolicy({ version: 1, releaseId: 'local-development', delivery: 'header' });
    const decodeWorkerCode = 'export const qrReady = true;\n';
    const decodeWorkerAsset = 'assets/decode.worker-abc123.js';
    const qrGraph = {
      version: 1,
      scope: 'public-qr-decoder',
      entry: QR_DECODER_ENTRY,
      asset: { path: decodeWorkerAsset, sha256: sha256Hex(decodeWorkerCode) },
      modules: QR_DECODER_MODULES.map(p => ({ path: p, sha256: p === 'node_modules/jsqr/dist/jsQR.js' ? JSQR_DIST_SHA256 : randHex(rng, 32) })),
      authority: 'none',
      privateRuntime: false,
      network: false,
    };
    const coreLicenses = [
      ...['react', 'react-dom', 'scheduler'].map(name => ({
        name,
        version: '19.3.1',
        identifier: 'MIT',
        text: 'MIT License\nPermission is hereby granted, free of charge.',
      })),
      { name: 'jsqr', version: '1.4.0', identifier: 'Apache-2.0', text: JSQR_LICENSE_TEXT },
    ];
    await writeTree(clientOut, {
      'index.html': `<!doctype html><html><head>${policyMarkup(offMeta)}<link rel="stylesheet" href="./assets/index-aa11.css"></head><body><script type="module" src="./assets/index-aa11.js"></script></body></html>\n`,
      '_headers': '/*\n' + Object.entries(offHdr.headers).map(([k, v]) => `  ${k}: ${v}`).join('\n') + '\n',
      'content-policy.json': JSON.stringify({ ...offMeta, releaseAcceptance: false, ReleaseEnabled: 0 }, null, 2) + '\n',
      'third-party-licenses.json': JSON.stringify(coreLicenses, null, 2) + '\n',
      'core-graph-document.json': JSON.stringify({
        version: 1,
        scope: 'document',
        modules: [
          { path: 'apps/web/src/main.tsx', sha256: randHex(rng, 32) },
          { path: 'apps/web/src/ui/QrPanel.tsx', sha256: randHex(rng, 32) },
        ],
      }, null, 2) + '\n',
      'core-graph-worker.json': JSON.stringify({
        version: 1,
        scope: 'native-worker',
        modules: [{ path: 'apps/web/src/workers/vault.worker.ts', sha256: randHex(rng, 32) }],
      }, null, 2) + '\n',
      [QR_DECODER_GRAPH]: JSON.stringify(qrGraph, null, 2) + '\n',
      'assets/index-aa11.js': 'export const ReleaseEnabled = 0;\n',
      'assets/index-aa11.css': 'body { color: #111; }\n',
      'assets/OfflineRoot-aa11.js': 'export const offline = true;\n',
      'assets/vault.worker-aa11.js': 'export const vault = true;\n',
      [decodeWorkerAsset]: decodeWorkerCode,
    });
    const clientEvidence = await scanBuild(clientOut);
    await writeFile(join(clientOut, 'local-build-evidence.json'), JSON.stringify(clientEvidence, null, 2) + '\n');

    // 3. Write PUBLIC_COPIES, wiki/docs-consistency.json, review-packet.json, and distribution-manifest.json!
    const docsConsistency = {
      engineeringConsistency: true,
      semanticApproval: false,
      published: false,
      approvedRelease: null,
      sourceCommit: randHex(rng, 20),
      linkReportDigest: randHex(rng, 32),
    };
    const publicFiles = {};
    const publicIdentities = new Map();
    for (const [srcPath, dstPath] of PUBLIC_COPIES) {
      const content = Buffer.from(`public-fixture:${srcPath}\n`);
      publicFiles[dstPath] = content;
      publicIdentities.set(srcPath, { path: srcPath, bytes: content.length, sha256: sha256Hex(content) });
    }
    await writeTree(stageDir, {
      ...publicFiles,
      'wiki/docs-consistency.json': JSON.stringify(docsConsistency, null, 2) + '\n',
      'review-packet.json': JSON.stringify(reviewPacket(docsConsistency), null, 2) + '\n',
    });

    // Helper to build manifest matching current staged files on disk.
    const buildManifestForDir = async dir => {
      const collect = async (cur, prefix = '') => {
        const out = [];
        const { readdir } = await import('node:fs/promises');
        for (const entry of await readdir(cur, { withFileTypes: true })) {
          const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
          if (rel === 'distribution-manifest.json') continue;
          const abs = join(cur, entry.name);
          if (entry.isDirectory()) out.push(...await collect(abs, rel));
          else {
            const bytes = await readFile(abs);
            out.push({ path: rel, bytes: bytes.length, sha256: sha256Hex(bytes) });
          }
        }
        return out;
      };
      const assets = (await collect(dir)).sort((a, b) => distCompare(a.path, b.path));
      const pubSrcByDst = new Map(PUBLIC_COPIES.map(([s, d]) => [d, s]));
      const inputPaths = [...new Set([...RECIPE_INPUTS, ...PUBLIC_COPIES.map(([s]) => s)])].sort(distCompare);
      const inputs = inputPaths.map(path => {
        const dst = PUBLIC_COPIES.find(([s]) => s === path)?.[1];
        if (dst) {
          const a = assets.find(x => x.path === dst);
          return { path, bytes: a.bytes, sha256: a.sha256 };
        }
        if (pubSrcByDst.size >= 0 && publicIdentities.has(path)) return publicIdentities.get(path);
        return { path, bytes: 64, sha256: randHex(rng, 32) };
      });
      return validateDistManifest({
        format: DIST_FORMAT,
        source: { commit: docsConsistency.sourceCommit, dirty: false, statusSha256: sha256Hex(''), inputs },
        build: {
          profile: 'default-meta-client+scriptless-source-portal+unpublished-wiki',
          node: 'v24.24.0',
          npm: '11.17.0',
          vite: '8.3.7',
          typescript: '7.0.0-dev',
          react: '19.3.1',
          reactDom: '19.3.1',
          platform: 'linux',
          arch: 'x64',
          nodeExecutableSha256: randHex(rng, 32),
          passes: 2,
          localBytesEqual: true,
          independentWitnesses: 0,
        },
        approval: APPROVAL,
        assets,
        assetSetSha256: distSha256(JSON.stringify(assets)),
        selfHashIncluded: false,
      });
    };

    const validManifest = await buildManifestForDir(stageDir);
    await writeFile(join(stageDir, 'distribution-manifest.json'), distManifestBytes(validManifest));
    assert.equal(await verifyDistribution(stageDir, validManifest), true, `${tag}: valid staged directory verified`);

    // 4. Isolated tamper controls in verifyDistribution!
    // 4a. Modified distribution-manifest.json bytes -> DISTRIBUTION_MANIFEST_MISMATCH.
    const origManifestBuf = await readFile(join(stageDir, 'distribution-manifest.json'));
    await writeFile(join(stageDir, 'distribution-manifest.json'), Buffer.concat([origManifestBuf, Buffer.from(' ')]));
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_MANIFEST_MISMATCH$/, `${tag}: tampered manifest bytes refused`);
    await writeFile(join(stageDir, 'distribution-manifest.json'), origManifestBuf);

    // 4b. Extra unlisted file -> DISTRIBUTION_ASSET_SET.
    await writeFile(join(stageDir, 'extra.txt'), 'unlisted\n');
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_ASSET_SET$/, `${tag}: unlisted file refused`);
    await rm(join(stageDir, 'extra.txt'));

    // 4c. Symlink inside staged dir -> DISTRIBUTION_ARTIFACT_SYMLINK.
    await symlink(join(stageDir, 'review-packet.json'), join(stageDir, 'sym-link.json'));
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_ARTIFACT_SYMLINK$/, `${tag}: symlink inside staged dir refused`);
    await rm(join(stageDir, 'sym-link.json'));

    // 4d. Executable bit on staged file -> DISTRIBUTION_FILE!
    await chmod(join(stageDir, 'review-packet.json'), 0o755);
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_FILE$/, `${tag}: executable file mode refused`);
    await chmod(join(stageDir, 'review-packet.json'), 0o644);

    // 4e. Non-public PEM secret & credentialed URL inside staged text -> DISTRIBUTION_NON_TEXT (caught inside text()).
    const origPublicReadme = await readFile(join(stageDir, PUBLIC_COPIES[0][1]));
    await writeFile(join(stageDir, PUBLIC_COPIES[0][1]), '-----BEGIN PRIVATE KEY-----\n');
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_NON_TEXT$/, `${tag}: PEM private key inside staged file refused`);
    await writeFile(join(stageDir, PUBLIC_COPIES[0][1]), Buffer.from([0xff, 0xfe, 0x00]));
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_NON_TEXT$/, `${tag}: invalid UTF-8 / NUL bytes refused`);
    await writeFile(join(stageDir, PUBLIC_COPIES[0][1]), origPublicReadme);

    // 4f. Tampered payload asset byte (manifest NOT updated) -> DISTRIBUTION_ASSET_MISMATCH!
    await writeFile(join(stageDir, PUBLIC_COPIES[0][1]), Buffer.concat([origPublicReadme, Buffer.from('x')]));
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_ASSET_MISMATCH$/, `${tag}: modified payload asset refused`);
    await writeFile(join(stageDir, PUBLIC_COPIES[0][1]), origPublicReadme);

    // 4g. Tampered review-packet.json WITH manifest updated -> DISTRIBUTION_REVIEW_PACKET!
    const origPkt = await readFile(join(stageDir, 'review-packet.json'));
    await writeFile(join(stageDir, 'review-packet.json'), JSON.stringify({ ...reviewPacket(docsConsistency), signingHandoff: 'tampered' }, null, 2) + '\n');
    const pktTamperManifest = await buildManifestForDir(stageDir);
    await writeFile(join(stageDir, 'distribution-manifest.json'), distManifestBytes(pktTamperManifest));
    await assert.rejects(() => verifyDistribution(stageDir, pktTamperManifest), /^Error: DISTRIBUTION_REVIEW_PACKET$/, `${tag}: tampered review-packet refused even with matching manifest`);
    await writeFile(join(stageDir, 'review-packet.json'), origPkt);

    // 4h. Client localnet contamination (ws:// in client/assets/index-aa11.js WITH manifest updated!) -> LOCALNET_DATA_IN_NON_LOCALNET_BUILD!
    const origClientJs = await readFile(join(clientOut, 'assets/index-aa11.js'));
    await writeFile(join(clientOut, 'assets/index-aa11.js'), 'export const ws = "ws://127.0.0.1:7777";\n');
    const wsTamperManifest = await buildManifestForDir(stageDir);
    await writeFile(join(stageDir, 'distribution-manifest.json'), distManifestBytes(wsTamperManifest));
    await assert.rejects(() => verifyDistribution(stageDir, wsTamperManifest), /^Error: LOCALNET_DATA_IN_NON_LOCALNET_BUILD$/, `${tag}: verifyDistribution enforces client scanBuild`);
    await writeFile(join(clientOut, 'assets/index-aa11.js'), origClientJs);
    await writeFile(join(stageDir, 'distribution-manifest.json'), origManifestBuf);
    assert.equal(await verifyDistribution(stageDir, validManifest), true, `${tag}: restored staged directory passes again`);

    // 5. stageUnsignedDistribution pre-build outputPath guards (zero build executed!) + CLI refusal.
    for (const badOut of [undefined, '', 'a/../b', 'a\0b', resolve(ROOT, 'not-artifacts-pbt-out')]) {
      await assert.rejects(() => stageUnsignedDistribution({ outDir: badOut }), /^Error: DISTRIBUTION_OUTPUT$/, `${tag} outDir=${JSON.stringify(badOut)}: refused pre-build`);
    }
    await assert.rejects(() => stageUnsignedDistribution({ outDir: stageDir }), /^Error: DISTRIBUTION_OUTPUT_EXISTS$/, `${tag}: existing outDir refused pre-build`);

    const cliStage = resolve(ROOT, 'scripts/distribution/stage.mjs');
    const cBad = spawnSync(process.execPath, ['--import', resolve(ROOT, 'scripts/test-support/register-tsx.mjs'), cliStage], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(cBad.status, 1, `${tag}: stage CLI missing --out exits 1`);
    assert.deepEqual(
      JSON.parse(cBad.stdout),
      { ok: false, error: { code: 'DISTRIBUTION_STAGE_REFUSED' }, releaseEnabled: false, published: false },
      `${tag}: stage CLI outputs fixed refusal JSON`,
    );
  });
});

// ============================================================================
// TEST 6: scripts/docs/copy-source.mjs
// ============================================================================
test('PBT: docs copy-source claimCopyTextsFromSource AST literal parsing, shape variants, and resource/grammar refusals', () => {
  const seed = 0x10660001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=docs-copy-source`;
  const boundKeys = Object.keys(CLAIM_COPY_BINDINGS);

  // 1. Real apps/web/src/ui/locale/en.ts parses cleanly and returns exact monitored key set.
  const realTexts = claimCopyTextsFromSource(new Uint8Array(REAL_EN_TS_BYTES));
  assert.equal(Object.isFrozen(realTexts), true, `${tag}: returned copy texts frozen`);
  assert.deepEqual(Object.keys(realTexts).sort(), [...boundKeys].sort(), `${tag}: exact monitored copy keys extracted from real en.ts`);
  for (const key of boundKeys) {
    assert.equal(typeof realTexts[key] === 'string' && realTexts[key].length > 0, true, `${tag} key=${key}: non-empty string`);
  }

  // 2. Synthetic generator supporting both direct string AND `{ source: '...' }` entries, comments, trailing commas, quoted keys.
  const buildSyntheticEnTs = (overrides = {}, { suffix = ' as const;', useSourceObj = false, extraProps = '' } = {}) => {
    const groups = new Map();
    for (const key of boundKeys) {
      const [group, name] = key.split('.');
      if (!groups.has(group)) groups.set(group, []);
      const val = Object.hasOwn(overrides, key) ? overrides[key] : `Copy-${key}-${randHex(rng, 4)}`;
      groups.get(group).push([name, val]);
    }
    const body = [...groups.entries()].map(([g, entries], gi) => {
      const inner = entries.map(([n, v], ei) => {
        const kFmt = (gi + ei) % 2 === 0 ? JSON.stringify(n) : n;
        const vFmt = useSourceObj && ei === 0 ? `{ source: ${JSON.stringify(v)}, note: "ok" }` : JSON.stringify(v);
        return `    ${kFmt}: ${vFmt},`;
      }).join('\n');
      return `  ${g}: {\n${inner}\n  },`;
    }).join('\n');
    return `/* header comment */\nconst definitions = {\n${body}\n${extraProps}}${suffix}\n`;
  };

  const expectedVals = Object.fromEntries(boundKeys.map(k => [k, `Val-${k}-${randHex(rng, 6)}`]));
  const synthSrc = buildSyntheticEnTs(expectedVals, { useSourceObj: true });
  const parsedSynth = claimCopyTextsFromSource(new TextEncoder().encode(synthSrc));
  assert.deepEqual({ ...parsedSynth }, expectedVals, `${tag}: synthetic string & { source } entries parsed identically`);

  // 3. Exhaustive refusal matrix -> DOCS_STALE!
  const expectStale = (label, input) => {
    assert.throws(() => claimCopyTextsFromSource(input), /^Error: DOCS_STALE$/, `${tag} case=${label}: throws DOCS_STALE`);
  };
  expectStale('non-uint8array', 'const definitions = {} as const;');
  expectStale('oversized-1MiB', new Uint8Array(1048577));
  expectStale('invalid-utf8', new Uint8Array([0xff, 0xfe, 0xfd]));
  expectStale('missing-definitions', new TextEncoder().encode('const other = {} as const;\n'));
  expectStale('missing-as-const', new TextEncoder().encode(buildSyntheticEnTs(expectedVals, { suffix: ';' })));
  expectStale('unterminated-string', new TextEncoder().encode('const definitions = { a: "unterminated\n} as const;\n'));
  expectStale('octal-escape', new TextEncoder().encode(buildSyntheticEnTs(expectedVals, { extraProps: '  extra: { oct: "\\07" },\n' })));
  expectStale('depth-exceeds-4', new TextEncoder().encode(buildSyntheticEnTs(expectedVals, { extraProps: '  d1: { d2: { d3: { d4: { d5: "too-deep" } } } },\n' })));
  expectStale('string-over-8192', new TextEncoder().encode(buildSyntheticEnTs({ [boundKeys[0]]: 'x'.repeat(8193) })));
  expectStale('empty-monitored-value', new TextEncoder().encode(buildSyntheticEnTs({ [boundKeys[0]]: '' })));
  expectStale('duplicate-key', new TextEncoder().encode(buildSyntheticEnTs(expectedVals, { extraProps: '  dup: { a: "1", a: "2" },\n' })));
  expectStale('key-over-160', new TextEncoder().encode(buildSyntheticEnTs(expectedVals, { extraProps: `  k: { ${'a'.repeat(161)}: "1" },\n` })));
  expectStale('empty-key', new TextEncoder().encode(buildSyntheticEnTs(expectedVals, { extraProps: '  k: { "": "1" },\n' })));
  // Missing one monitored key.
  const withoutFirst = buildSyntheticEnTs(expectedVals).split('\n').filter(line => !line.includes(boundKeys[0].split('.')[1])).join('\n');
  expectStale('missing-monitored-key', new TextEncoder().encode(withoutFirst));
  // Exceeds 4096 properties bound!
  const manyProps = Array.from({ length: 4100 }, (_, i) => `p${i}: "v"`).join(', ');
  expectStale('over-4096-properties', new TextEncoder().encode(buildSyntheticEnTs(expectedVals, { extraProps: `  bulk: { ${manyProps} },\n` })));
});

// ============================================================================
// TEST 7: scripts/docs/validate.mjs & scripts/docs/preflight.mjs
// ============================================================================
test('PBT: docs validate docLinkTargets, inspectDocs consistency/grammar/link guards, and preflight PR advisory vs blocking', async () => {
  const seed = 0x10670001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=docs-validate-preflight`;

  // 1. docLinkTargets unit & boundary checks.
  assert.deepEqual(
    docLinkTargets('See [a](./x.md) and [b](https://example.invalid/doc) skip [empty]() and [plain] text [unclosed](x'),
    ['./x.md', 'https://example.invalid/doc'],
    `${tag}: docLinkTargets extracts exact closed inline targets`,
  );
  assert.equal(docLinkTargets(`[ok](${'a'.repeat(240)})`).length, 1, `${tag}: 240-char link target accepted`);
  assert.equal(docLinkTargets(Array.from({ length: 128 }, (_, i) => `[l${i}](a)`).join(' ')).length, 128, `${tag}: 128 links per page accepted`);
  for (const [label, badText] of [
    ['non-string', 123],
    ['over-65536-bytes', 'é'.repeat(33000)],
    ['target-241', `[bad](${'a'.repeat(241)})`],
    ['links-129', Array.from({ length: 129 }, (_, i) => `[l${i}](a)`).join(' ')],
  ]) {
    assert.throws(() => docLinkTargets(badText), /^Error: DOCS_STALE$/, `${tag} docLinks=${label}: throws DOCS_STALE`);
  }

  // 2. Full synthetic git repo exercising inspectDocs & preflight across clean, drift, copy-drift, unreadable, and refusal paths!
  await withTempDir('pbt-docs-val-', async base => {
    const repo = join(base, 'repo');
    await mkdir(repo, { recursive: true });
    initDeterministicRepo(repo);

    const topics = [
      'Home',
      'Getting-Started',
      'Privacy-and-Recovery',
      'Wallet-and-QR-Safety',
      'Architecture-and-Development',
      'Codespaces-Test-Lab',
      'Security-and-Release',
    ];
    const boundKeys = Object.keys(CLAIM_COPY_BINDINGS);
    const copyValues = Object.fromEntries(boundKeys.map(k => [k, `Monitored copy for ${k} (${randHex(rng, 4)})`]));

    const renderEnTs = (vals, extraNonMonitored = 'extra-v1') => {
      const groups = new Map();
      for (const k of boundKeys) {
        const [g, n] = k.split('.');
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push([n, vals[k]]);
      }
      const groupLines = [...groups.entries()].map(([g, entries]) => {
        const inner = entries.map(([n, v]) => `    ${n}: ${JSON.stringify(v)},`).join('\n');
        return `  ${g}: {\n${inner}\n  },`;
      }).join('\n');
      return `const definitions = {\n${groupLines}\n  unmonitored: { label: ${JSON.stringify(extraNonMonitored)} },\n} as const;\n`;
    };

    // Create every unique evidencePath referenced by CLAIM_CATALOG + apps/web/src/ui/locale/en.ts + a local target doc.
    const uniqueEvidencePaths = [...new Set(CLAIM_CATALOG.flatMap(c => c.evidencePaths))];
    const repoFiles = {
      'apps/web/src/ui/locale/en.ts': renderEnTs(copyValues),
      'docs/target-guide.md': '# Target Guide\n\n## Safe Section\n\nScoped note.\n',
    };
    for (const evPath of uniqueEvidencePaths) {
      if (!Object.hasOwn(repoFiles, evPath)) {
        repoFiles[evPath] = `// deterministic evidence fixture for ${evPath} (${randHex(rng, 4)})\n`;
      }
    }
    await writeTree(repo, repoFiles);
    const sourceCommit = commitAll(repo, 'initial evidence baseline');

    // Construct wiki pages (incl. valid local anchor link + valid remote https link) and compute exact manifests.
    const wikiContents = Object.fromEntries(topics.map((topic, idx) => {
      const content = idx === 0
        ? `# ${topic}\n\nSee [guide](../target-guide.md#safe-section) and [spec](https://example.invalid/spec).\n`
        : `# ${topic}\n\nSee [home](./Home.md#home).\n`;
      return [`docs/wiki-source/${topic}.md`, content];
    }));

    const buildLinkReports = pages => {
      const reports = [];
      for (const [sourcePath, text] of Object.entries(pages)) {
        for (const target of docLinkTargets(text)) {
          if (target.startsWith('https://')) {
            reports.push({ source: sourcePath, target, status: 'remote-unverified' });
          } else {
            const relPart = target.split('#')[0];
            const absTarget = resolve(repo, dirname(sourcePath), relPart);
            const relFromRepo = absTarget.slice(resolve(repo).length + 1);
            const targetText = pages[relFromRepo] ?? repoFiles[relFromRepo];
            reports.push({ source: sourcePath, target, status: 'local-valid', sha256: sha256Hex(targetText) });
          }
        }
      }
      reports.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0));
      return reports;
    };

    const makeRegister = () => ({
      version: 1,
      sourceCommit,
      reviewers: [],
      approvedRelease: null,
      claims: CLAIM_CATALOG.map(c => ({
        version: 1,
        id: c.id,
        capability: c.capability,
        exactCopy: `Draft claim for ${c.id}`,
        preconditions: ['local-only'],
        exclusions: ['no-fiat-proof'],
        evidencePaths: [...c.evidencePaths],
        status: c.availability === 'unsupported' ? 'unsupported' : 'proposed',
        reviewedAt: null,
      })),
      evidence: CLAIM_CATALOG.flatMap(c => c.evidencePaths).map(p => ({ path: p, sha256: sha256Hex(repoFiles[p]) })),
      copySource: { path: 'apps/web/src/ui/locale/en.ts', sha256: sha256Hex(repoFiles['apps/web/src/ui/locale/en.ts']) },
      copyKeys: boundKeys.map(key => ({ key, claimId: CLAIM_COPY_BINDINGS[key], sourceTextSha256: sha256Hex(copyValues[key]) })),
    });

    const makeManifest = (pages, overrides = {}) => {
      const reports = buildLinkReports(pages);
      return {
        version: 1,
        releaseId: 'local-unapproved-draft',
        sourceCommit,
        dirtyDraft: true,
        reviewers: [],
        approvedRelease: null,
        documents: topics.map(topic => ({
          locale: 'en',
          topic,
          sourcePath: `docs/wiki-source/${topic}.md`,
          sha256: sha256Hex(pages[`docs/wiki-source/${topic}.md`]),
          implementedCapabilities: [CLAIM_CATALOG[0].capability],
          lastVerifiedRelease: null,
        })),
        linkReportDigest: sha256Hex(JSON.stringify(reports)),
        ...overrides,
      };
    };

    const writeValidDocs = async (pages = wikiContents, regOverride = null, manOverride = null) => {
      await writeTree(repo, {
        ...pages,
        'docs/wiki-source/claims-register.json': JSON.stringify(regOverride ?? makeRegister(), null, 2) + '\n',
        'docs/wiki-source/docs-manifest.json': JSON.stringify(manOverride ?? makeManifest(pages), null, 2) + '\n',
      });
    };
    await writeValidDocs();

    // 2a. Clean repo passes inspectDocs and preflight!
    const cleanReport = await inspectDocs(repo);
    assert.equal(cleanReport.engineeringConsistency, true, `${tag}: clean inspectDocs engineeringConsistency true`);
    assert.equal(cleanReport.semanticApproval, false, `${tag}: semanticApproval false`);
    assert.equal(cleanReport.published, false, `${tag}: published false`);
    assert.equal(cleanReport.documents, 7, `${tag}: 7 wiki documents validated`);
    assert.deepEqual(cleanReport.stale, [], `${tag}: clean repo has 0 stale files`);
    assert.deepEqual(cleanReport.staleClaims, [], `${tag}: clean repo has 0 stale claims`);
    assert.equal(cleanReport.claimsRegister.every(c => c.evidenceCurrent === true), true, `${tag}: all claims evidenceCurrent true`);

    const pfClean = await docsPreflight(repo);
    assert.equal(pfClean.exitCode, 0, `${tag}: clean preflight exitCode 0`);
    assert.equal(pfClean.message.includes(sourceCommit), true, `${tag}: clean preflight message names sourceCommit`);

    // Invalid preflight options -> DOCS_STALE!
    for (const badOpt of [null, [], { pullRequest: 'true' }]) {
      await assert.rejects(() => docsPreflight(repo, badOpt), /^Error: DOCS_STALE$/, `${tag}: bad preflight options rejected`);
    }

    // 2b. Evidence drift: inspectDocs marks stale + evidenceCurrent=false; preflight blocks by default, advisory on pullRequest=true!
    const driftedEv = uniqueEvidencePaths[0];
    await writeFile(join(repo, driftedEv), repoFiles[driftedEv] + '// drifted\n');
    const driftReport = await inspectDocs(repo);
    assert.deepEqual(driftReport.stale, [driftedEv], `${tag}: drifted evidence path reported stale`);
    assert.equal(driftReport.staleClaims.length > 0, true, `${tag}: affected claim IDs marked stale`);
    const pfBlock = await docsPreflight(repo, { pullRequest: false });
    assert.equal(pfBlock.exitCode, 1, `${tag}: evidence drift blocks when pullRequest=false`);
    assert.equal(pfBlock.message.startsWith('::warning::'), false, `${tag}: non-PR drift has no ::warning:: prefix`);
    const pfAdv = await docsPreflight(repo, { pullRequest: true });
    assert.equal(pfAdv.exitCode, 0, `${tag}: valid evidence drift is advisory when pullRequest=true`);
    assert.equal(pfAdv.message.startsWith('::warning::'), true, `${tag}: PR advisory prefixes ::warning::`);
    await writeFile(join(repo, driftedEv), repoFiles[driftedEv]);

    // 2c. Non-monitored en.ts drift: changedCopyKeys=[] -> specific catalog message + PR advisory!
    await writeFile(join(repo, 'apps/web/src/ui/locale/en.ts'), renderEnTs(copyValues, 'extra-v2'));
    const unmonReport = await inspectDocs(repo);
    assert.deepEqual(unmonReport.bindingDrift.changedCopyKeys, [], `${tag}: non-monitored en.ts edit leaves changedCopyKeys empty`);
    assert.equal(unmonReport.stale.includes('apps/web/src/ui/locale/en.ts'), true, `${tag}: whole-file en.ts staleness still reported`);
    const pfUnmon = await docsPreflight(repo, { pullRequest: false });
    assert.equal(pfUnmon.exitCode, 1, `${tag}: non-monitored en.ts drift exits 1 locally`);
    assert.equal(pfUnmon.message.includes('All monitored strings match their bound text.'), true, `${tag}: reports monitored strings intact`);
    assert.equal((await docsPreflight(repo, { pullRequest: true })).exitCode, 0, `${tag}: non-monitored en.ts drift advisory on PR`);

    // 2d. Monitored en.ts drift: changedCopyKeys lists exact key!
    const changedKey = boundKeys[0];
    await writeFile(join(repo, 'apps/web/src/ui/locale/en.ts'), renderEnTs({ ...copyValues, [changedKey]: 'Mutated monitored string!' }));
    const monReport = await inspectDocs(repo);
    assert.deepEqual(monReport.bindingDrift.changedCopyKeys, [changedKey], `${tag}: monitored edit names exact changedCopyKey`);
    const pfMon = await docsPreflight(repo, { pullRequest: false });
    assert.equal(pfMon.exitCode, 1, `${tag}: monitored drift exits 1 locally`);
    assert.equal(pfMon.message.includes(`Review changed wording and evidence: ${changedKey} (${CLAIM_COPY_BINDINGS[changedKey]})`), true, `${tag}: names changed key and claimId`);
    assert.equal((await docsPreflight(repo, { pullRequest: true })).exitCode, 0, `${tag}: valid monitored drift advisory on PR`);

    // 2e. Unparseable en.ts (changedCopyKeys === null) AND missing bound file (unreadable.length > 0) MUST FAIL EVEN ON pullRequest: true!
    await writeFile(join(repo, 'apps/web/src/ui/locale/en.ts'), 'not valid definitions syntax\n');
    const badCopyReport = await inspectDocs(repo);
    assert.equal(badCopyReport.bindingDrift.changedCopyKeys, null, `${tag}: unparseable en.ts sets changedCopyKeys=null`);
    const pfBadCopyPr = await docsPreflight(repo, { pullRequest: true });
    assert.equal(pfBadCopyPr.exitCode, 1, `${tag}: unparseable en.ts fails even when pullRequest=true`);
    assert.equal(pfBadCopyPr.message.includes('Cannot compare monitored wording.'), true, `${tag}: reports unparseable wording message`);
    await writeFile(join(repo, 'apps/web/src/ui/locale/en.ts'), repoFiles['apps/web/src/ui/locale/en.ts']);

    await rm(join(repo, driftedEv));
    const pfUnreadablePr = await docsPreflight(repo, { pullRequest: true });
    assert.equal(pfUnreadablePr.exitCode, 1, `${tag}: unreadable bound evidence fails even when pullRequest=true`);
    assert.equal(pfUnreadablePr.message.includes('Restore readable, regular bound files:'), true, `${tag}: reports unreadable bound files`);
    await writeFile(join(repo, driftedEv), repoFiles[driftedEv]);

    // 2f. Exhaustive inspectDocs structural, grammar, and link refusals -> DOCS_STALE!
    await assert.rejects(() => inspectDocs(''), /^Error: DOCS_STALE$/, `${tag}: empty root refused`);
    await assert.rejects(() => inspectDocs(`${repo}\0`), /^Error: DOCS_STALE$/, `${tag}: NUL root refused`);
    const nestedDir = join(repo, 'nested');
    await writeTree(nestedDir, {
      'docs/wiki-source/claims-register.json': JSON.stringify(makeRegister(), null, 2) + '\n',
    });
    await assert.rejects(() => inspectDocs(nestedDir), /^Error: DOCS_STALE$/, `${tag}: subdir root refused via top-level git check`);
    await rm(nestedDir, { recursive: true, force: true });

    await writeValidDocs(wikiContents, { ...makeRegister(), approvedRelease: 'v1' });
    await assert.rejects(() => inspectDocs(repo), /^Error: DOCS_STALE$/, `${tag}: approvedRelease != null refused`);
    await writeValidDocs(wikiContents, null, makeManifest(wikiContents, { dirtyDraft: false }));
    await assert.rejects(() => inspectDocs(repo), /^Error: DOCS_STALE$/, `${tag}: dirtyDraft=false refused`);
    await writeValidDocs(wikiContents, null, makeManifest(wikiContents, { linkReportDigest: '0'.repeat(64) }));
    await assert.rejects(() => inspectDocs(repo), /^Error: DOCS_STALE$/, `${tag}: tampered linkReportDigest refused`);

    // Authored grammar & link target refusals inside Home.md (with valid sha256 & manifest!).
    for (const [label, badHome] of [
      ['fenced-backticks', '# Home\n\n```\ncode\n```\n'],
      ['fenced-tildes', '# Home\n\n~~~\ncode\n~~~\n'],
      ['html-tag', '# Home\n\n<b>bold</b>\n'],
      ['ref-link-def', '# Home\n\n[a]: ./Getting-Started.md\n'],
      ['ref-link-use', '# Home\n\n[a][b]\n'],
      ['forbidden-claim', '# Home\n\nThis app is anonymous.\n'],
      ['http-link', '# Home\n\nSee [x](http://example.invalid/).\n'],
      ['percent-link', '# Home\n\nSee [x](./Getting%20Started.md).\n'],
      ['abs-link', '# Home\n\nSee [x](/etc/passwd).\n'],
      ['backslash-link', '# Home\n\nSee [x](.\\Home.md).\n'],
      ['double-hash', '# Home\n\nSee [x](./Home.md#a#b).\n'],
      ['empty-anchor', '# Home\n\nSee [x](./Home.md#).\n'],
      ['missing-anchor', '# Home\n\nSee [x](../target-guide.md#does-not-exist).\n'],
      ['escape-root', '# Home\n\nSee [x](../../../outside.md).\n'],
    ]) {
      const badPages = { ...wikiContents, 'docs/wiki-source/Home.md': badHome };
      await writeTree(repo, {
        ...badPages,
        'docs/wiki-source/claims-register.json': JSON.stringify(makeRegister(), null, 2) + '\n',
        'docs/wiki-source/docs-manifest.json': JSON.stringify({
          ...makeManifest(wikiContents),
          documents: topics.map(topic => ({
            locale: 'en',
            topic,
            sourcePath: `docs/wiki-source/${topic}.md`,
            sha256: sha256Hex(badPages[`docs/wiki-source/${topic}.md`]),
            implementedCapabilities: [CLAIM_CATALOG[0].capability],
            lastVerifiedRelease: null,
          })),
        }, null, 2) + '\n',
      });
      await assert.rejects(() => inspectDocs(repo), /^Error: DOCS_STALE$/, `${tag} wikiCase=${label}: refused`);
    }

    // Global MAX_LINKS_TOTAL (> 256 links across pages) refused!
    const manyLinkPages = Object.fromEntries(topics.map((topic, idx) => {
      const links = idx < 3 ? Array.from({ length: 90 }, (_, k) => `[l${k}](https://example.invalid/${idx}/${k})`).join(' ') : 'ok';
      return [`docs/wiki-source/${topic}.md`, `# ${topic}\n\n${links}\n`];
    }));
    await writeValidDocs(manyLinkPages);
    await assert.rejects(() => inspectDocs(repo), /^Error: DOCS_STALE$/, `${tag}: >256 global links across wiki pages refused`);

    // Restore valid docs and verify shallow clone is refused by inspectDocs!
    await writeValidDocs();
    commitAll(repo, 'add valid wiki docs', '2027-01-01T00:02:00Z');
    const shallowDocs = join(base, 'shallow-docs');
    execFileSync('git', ['clone', '--depth', '1', `file://${repo}`, shallowDocs], { env: FIXED_GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    await assert.rejects(() => inspectDocs(shallowDocs), /^Error: DOCS_STALE$/, `${tag}: shallow git repo refused by inspectDocs`);

    // 3. CLI checks on live repo (validate.mjs & preflight.mjs) + invalid flag handling!
    const cliVal = spawnSync(process.execPath, ['--import', resolve(ROOT, 'scripts/test-support/register-tsx.mjs'), resolve(ROOT, 'scripts/docs/validate.mjs')], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(cliVal.status, 0, `${tag}: live docs/validate.mjs exits 0: ${cliVal.stderr}`);
    assert.equal(JSON.parse(cliVal.stdout).engineeringConsistency, true, `${tag}: live docs/validate.mjs reports engineeringConsistency true`);

    const cliPfOk = spawnSync(process.execPath, ['--import', resolve(ROOT, 'scripts/test-support/register-tsx.mjs'), resolve(ROOT, 'scripts/docs/preflight.mjs')], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(cliPfOk.status, 0, `${tag}: live docs/preflight.mjs exits 0: ${cliPfOk.stderr}`);

    const cliPfBad = spawnSync(process.execPath, ['--import', resolve(ROOT, 'scripts/test-support/register-tsx.mjs'), resolve(ROOT, 'scripts/docs/preflight.mjs'), '--unknown-flag'], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(cliPfBad.status, 1, `${tag}: docs/preflight.mjs unknown flag exits 1`);
  });
});
