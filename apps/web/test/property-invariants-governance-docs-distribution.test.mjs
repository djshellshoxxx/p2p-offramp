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
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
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

async function copyRepoEntries(destRoot, relPaths) {
  for (const rel of relPaths) {
    const target = join(destRoot, rel);
    await mkdir(dirname(target), { recursive: true });
    await cp(resolve(ROOT, rel), target, { recursive: true });
  }
}

function makeDecisionRecord({
  decisionId = '8fb7f3b3deb9b417c3574ad4b5fe4ef6',
  evidencePaths = ['docs/governance/notes.md'],
  previousArtifactHash = null,
  nextArtifactHash = null,
  status = 'historical',
  supersededBy = status === 'historical' ? 'docs/adr/accepted.md' : null,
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
    ...(supersededBy !== null ? { supersededBy } : {}),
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
    // 1. Standalone checkGovernanceRecord: valid authority-decision & protocol-proposal variants + refusal matrix.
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
    const proposedNullHashDecision = makeDecisionRecord({
      decisionId: randHex(rng, 16),
      evidencePaths: ['docs/governance/prev.txt'],
      previousArtifactHash: null,
      nextArtifactHash: null,
      status: 'proposed',
      supersededBy: null,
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
    const reviewDedupProposal = makeProposalRecord({
      id: 'g16-review-dedup',
      affectedSpecs: ['docs/governance/threat.md'],
      threatImpactPath: 'docs/governance/threat.md',
      testEvidencePaths: ['packages/governance/test/rec.txt'],
      recoveryArtifactHashes: [recHash],
      status: 'review',
      supersededBy: null,
    });
    const acceptedProposal = makeProposalRecord({
      id: 'g16-accepted',
      affectedSpecs: ['docs/specs/spec-a.md'],
      threatImpactPath: 'docs/governance/threat.md',
      testEvidencePaths: ['packages/governance/test/rec.txt'],
      recoveryArtifactHashes: [recHash],
      status: 'accepted',
      supersededBy: null,
    });

    const exactLimitBase = JSON.stringify(proposedNullHashDecision);
    const exactLimitDoc = exactLimitBase + ' '.repeat(GOVERNANCE_LIMITS.documentBytes - Buffer.byteLength(exactLimitBase));
    assert.equal(Buffer.byteLength(exactLimitDoc), GOVERNANCE_LIMITS.documentBytes, `${tag}: exactLimitDoc matches exact documentBytes`);

    await writeTree(repo, {
      'docs/governance/prev.txt': prevBytes,
      'docs/governance/next.txt': nextBytes,
      'docs/governance/threat.md': 'threat model\n',
      'docs/adr/accepted.md': '# Accepted\n',
      'docs/specs/spec-a.md': '# Spec A\n',
      'packages/governance/test/rec.txt': recBytes,
      'docs/governance/hist.decision.json': JSON.stringify(histDecision, null, 2) + '\n',
      'docs/governance/proposed-null.decision.json': JSON.stringify(proposedNullHashDecision, null, 2) + '\n',
      'docs/governance/exact-limit.decision.json': exactLimitDoc,
      'docs/governance/prop.proposal.json': JSON.stringify(pendingProposal, null, 2) + '\n',
      'docs/governance/review-dedup.proposal.json': JSON.stringify(reviewDedupProposal, null, 2) + '\n',
      'docs/governance/accepted.proposal.json': JSON.stringify(acceptedProposal, null, 2) + '\n',
      'docs/governance/bad-prev.decision.json': JSON.stringify({ ...histDecision, previousArtifactHash: randHex(rng, 32) }, null, 2) + '\n',
      'docs/governance/bad-next.decision.json': JSON.stringify({ ...histDecision, nextArtifactHash: randHex(rng, 32) }, null, 2) + '\n',
      'docs/governance/bad-rec.proposal.json': JSON.stringify({ ...pendingProposal, recoveryArtifactHashes: [randHex(rng, 32)] }, null, 2) + '\n',
      'docs/governance/missing-super.decision.json': JSON.stringify({ ...histDecision, supersededBy: 'docs/adr/missing.md' }, null, 2) + '\n',
      'docs/governance/bad-schema.decision.json': JSON.stringify({ ...histDecision, version: 2 }, null, 2) + '\n',
      'docs/governance/dup-key.decision.json': '{"decisionId":"1","decisionId":"2"}\n',
      'docs/governance/huge.decision.json': exactLimitDoc + ' ',
    });

    // External file + escaping symlink.
    const outsideFile = join(base, 'outside-secret.txt');
    await writeFile(outsideFile, 'secret\n');
    await symlink(outsideFile, join(repo, 'docs/governance/escape-link.txt'));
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

    const resProposed = await checkGovernanceRecord(repo, 'docs/governance/proposed-null.decision.json');
    assert.deepEqual(
      resProposed,
      {
        ok: true,
        kind: 'authority-decision',
        status: 'proposed',
        historical: false,
        pending: true,
        evidenceFiles: 1,
        authority: 'inert-record-only',
        economicPreparationAllowed: false,
      },
      `${tag}: proposed authority-decision with nullable hashes verified`,
    );

    const resExactLim = await checkGovernanceRecord(repo, 'docs/governance/exact-limit.decision.json');
    assert.equal(resExactLim.ok, true, `${tag}: document at exact GOVERNANCE_LIMITS.documentBytes accepted`);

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
      `${tag}: valid draft protocol-proposal verified`,
    );

    const resReviewDedup = await checkGovernanceRecord(repo, 'docs/governance/review-dedup.proposal.json');
    assert.deepEqual(
      resReviewDedup,
      {
        ok: true,
        kind: 'protocol-proposal',
        status: 'review',
        historical: false,
        pending: true,
        evidenceFiles: 2,
        authority: 'inert-record-only',
        economicPreparationAllowed: false,
      },
      `${tag}: review proposal deduplicates overlapping evidence path to evidenceFiles=2 and pending=true`,
    );

    const resAccepted = await checkGovernanceRecord(repo, 'docs/governance/accepted.proposal.json');
    assert.deepEqual(
      resAccepted,
      {
        ok: true,
        kind: 'protocol-proposal',
        status: 'accepted',
        historical: false,
        pending: false,
        evidenceFiles: 3,
        authority: 'inert-record-only',
        economicPreparationAllowed: false,
      },
      `${tag}: accepted proposal sets pending=false and historical=false`,
    );

    // Refusals: unmatched artifact hashes, missing supersededBy, schema error, duplicate key, limit exceeded, escaping symlink, traversal.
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
    assert.deepEqual(schemaRes, { ok: false, code: 'UNSUPPORTED_VERSION' }, `${tag}: propagates exact UNSUPPORTED_VERSION code`);

    // Single evidence file > 16 MiB (16 MiB + 1) AND 5 x 13 MiB = 65 MiB aggregate (> 64 MiB)!
    const singleBigPath = 'docs/governance/over-16m.bin';
    const singleBigRec = 'docs/governance/over-16m.decision.json';
    try {
      await writeFile(join(repo, singleBigPath), Buffer.alloc(16 * 1024 * 1024 + 1, 0x41));
      await writeFile(
        join(repo, singleBigRec),
        JSON.stringify(makeDecisionRecord({ decisionId: randHex(rng, 16), evidencePaths: [singleBigPath], status: 'proposed', supersededBy: null })),
      );
      const rBig = await checkGovernanceRecord(repo, singleBigRec);
      assert.deepEqual(rBig, { ok: false, code: 'LIMIT_EXCEEDED' }, `${tag}: single 16MiB+1 evidence file refused with LIMIT_EXCEEDED`);
    } finally {
      await rm(join(repo, singleBigPath), { force: true });
      await rm(join(repo, singleBigRec), { force: true });
    }

    const aggPaths = Array.from({ length: 5 }, (_, i) => `docs/governance/agg-${i}.bin`);
    const aggRec = 'docs/governance/agg-65m.decision.json';
    try {
      const chunk13m = Buffer.alloc(13 * 1024 * 1024, 0x42);
      for (const p of aggPaths) await writeFile(join(repo, p), chunk13m);
      await writeFile(
        join(repo, aggRec),
        JSON.stringify(makeDecisionRecord({ decisionId: randHex(rng, 16), evidencePaths: aggPaths, status: 'proposed', supersededBy: null })),
      );
      const rAgg = await checkGovernanceRecord(repo, aggRec);
      assert.deepEqual(rAgg, { ok: false, code: 'LIMIT_EXCEEDED' }, `${tag}: 5x13MiB (65MiB > 64MiB) aggregate evidence refused with LIMIT_EXCEEDED`);
    } finally {
      for (const p of aggPaths) await rm(join(repo, p), { force: true });
      await rm(join(repo, aggRec), { force: true });
    }

    // Direct governanceCheckMain() across 0, 1, 3, valid-2, and refused-2 arg vectors!
    const runDirectMain = async argv => {
      const origWrite = process.stdout.write;
      let captured = '';
      process.stdout.write = chunk => { captured += String(chunk); return true; };
      try {
        const rc = await governanceCheckMain(argv);
        return { rc, json: JSON.parse(captured) };
      } finally {
        process.stdout.write = origWrite;
      }
    };
    for (const [label, badArgv] of [
      ['zero-args', []],
      ['one-arg', ['only-one']],
      ['three-args', [repo, 'docs/governance/hist.decision.json', 'extra']],
    ]) {
      const r = await runDirectMain(badArgv);
      assert.equal(r.rc, 2, `${tag} main=${label}: returns 2`);
      assert.deepEqual(r.json, { ok: false, code: 'USAGE_ROOT_AND_REPO_RELATIVE_RECORD' }, `${tag} main=${label}: writes usage error JSON`);
    }
    const rMainOk = await runDirectMain([repo, 'docs/governance/hist.decision.json']);
    assert.equal(rMainOk.rc, 0, `${tag} main=valid-2: returns 0`);
    assert.equal(rMainOk.json.ok, true, `${tag} main=valid-2: outputs ok:true`);
    const rMainFail = await runDirectMain([repo, 'docs/governance/bad-prev.decision.json']);
    assert.equal(rMainFail.rc, 1, `${tag} main=refused-2: returns 1`);
    assert.deepEqual(rMainFail.json, { ok: false, code: 'ARTIFACT_HASH_UNMATCHED' }, `${tag} main=refused-2: outputs exact refusal code`);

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

    // Drifted bound file -> checkMaintainedGovernance still passes and forwards exact evidence.stale!
    await writeFile(join(allRepo, 'docs/adr/accepted.md'), '# Accepted (drifted locally)\n');
    const allDrifted = await checkMaintainedGovernance(allRepo);
    assert.deepEqual(allDrifted.evidence.stale, ['docs/adr/accepted.md'], `${tag}: checkMaintainedGovernance forwards stale bound file`);
    await writeFile(join(allRepo, 'docs/adr/accepted.md'), '# Accepted\n');

    // Exact 64 total entries in docs/governance (5 existing + 59 extra .md notes = 64) passes!
    const extraNotes = Array.from({ length: 59 }, (_, i) => join(allRepo, `docs/governance/extra-note-${i}.md`));
    try {
      for (const p of extraNotes) await writeFile(p, 'note\n');
      const allExact64 = await checkMaintainedGovernance(allRepo);
      assert.equal(allExact64.checked, 2, `${tag}: exact 64 entries in docs/governance passes`);
    } finally {
      for (const p of extraNotes) await rm(p, { force: true });
    }

    // Refusals in checkMaintainedGovernance: invalid filename, uppercase/underscore .decision.json, contained symlink .decision.json, directory ending in .json, >32 json files, >64 entries, empty dir, bad record, unmerged commit.
    await writeFile(join(allRepo, 'docs/governance/BAD_NAME.json'), '{}');
    await assert.rejects(() => checkMaintainedGovernance(allRepo), /^Error: GOVERNANCE_PACKET_INVALID$/, `${tag}: invalid json filename refused`);
    await rm(join(allRepo, 'docs/governance/BAD_NAME.json'));

    await writeFile(join(allRepo, 'docs/governance/Bad_Name.decision.json'), JSON.stringify(histDecision));
    await assert.rejects(() => checkMaintainedGovernance(allRepo), /^Error: GOVERNANCE_PACKET_INVALID$/, `${tag}: uppercase/underscore .decision.json filename refused`);
    await rm(join(allRepo, 'docs/governance/Bad_Name.decision.json'));

    await symlink(join(allRepo, 'docs/governance/a-hist.decision.json'), join(allRepo, 'docs/governance/sym.decision.json'));
    await assert.rejects(() => checkMaintainedGovernance(allRepo), /^Error: GOVERNANCE_PACKET_INVALID$/, `${tag}: contained symlink .decision.json refused`);
    await rm(join(allRepo, 'docs/governance/sym.decision.json'));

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

    // CLI scripts/governance/check-all.mjs against self-contained full-history fixture (never depends on live checkout depth)!
    await copyRepoEntries(allRepo, [
      'scripts/governance/check-all.mjs',
      'scripts/governance/check.mjs',
      'scripts/governance/evidence.mjs',
      'scripts/lib/is-main.mjs',
      'scripts/lib/tool-path.mjs',
      'packages/governance',
      'packages/schemas',
      'packages/domain',
    ]);
    const cliAll = join(allRepo, 'scripts/governance/check-all.mjs');
    const cAllFail = spawnSync(process.execPath, ['--import', resolve(ROOT, 'scripts/test-support/register-tsx.mjs'), cliAll], { cwd: allRepo, env: FIXED_GIT_ENV, encoding: 'utf8', timeout: 30000 });
    assert.equal(cAllFail.status, 1, `${tag}: check-all CLI exits 1 on unmerged sourceCommit`);
    assert.deepEqual(
      JSON.parse(cAllFail.stdout),
      { ok: false, code: 'GOVERNANCE_PACKET_CHECK_FAILED', reason: 'COMMIT_NOT_ON_MAIN' },
      `${tag}: check-all CLI prints fixed refusal JSON without leaking paths or commits`,
    );

    await writeTree(allRepo, {
      'docs/adr/accepted.md': '# Accepted\n',
      [MANIFEST_PATH]: JSON.stringify(buildEvidenceManifestObject(baseCommit, [...ownedRows, ...boundRows]), null, 2) + '\n',
    });
    const cAll = spawnSync(process.execPath, ['--import', resolve(ROOT, 'scripts/test-support/register-tsx.mjs'), cliAll], { cwd: allRepo, env: FIXED_GIT_ENV, encoding: 'utf8', timeout: 30000 });
    assert.equal(cAll.status, 0, `${tag}: check-all CLI exits 0 on full-history fixture repo: ${cAll.stderr}`);
    const allCliJson = JSON.parse(cAll.stdout);
    assert.equal(allCliJson.checked, 2, `${tag}: check-all CLI reports checked=2`);
    assert.equal(allCliJson.evidence.sourceCommit, baseCommit, `${tag}: check-all CLI reports fixture sourceCommit`);
    assert.equal(allCliJson.authority, 'inert-record-only', `${tag}: check-all CLI reports inert-record-only`);
    assert.equal(allCliJson.economicPreparationAllowed, false, `${tag}: check-all CLI reports economicPreparationAllowed=false`);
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
    ['non-array-files', JSON.stringify({ ...validObj, files: {} }), 'INVALID_MANIFEST'],
    ['bad-commit', JSON.stringify({ ...validObj, sourceCommit: 'A'.repeat(40) }), 'INVALID_MANIFEST'],
    ['five-rows', JSON.stringify({ ...validObj, files: sixRows.slice(0, 5) }), 'INVALID_MANIFEST'],
    ['sixty-five-rows', JSON.stringify({ ...validObj, files: [...sixtyFourRows, { path: 'docs/execution/r-65.txt', sha256: randHex(rng, 32) }] }), 'INVALID_MANIFEST'],
    ['reversed-row-keys', JSON.stringify({ ...validObj, files: sixRows.map((r, i) => (i === 0 ? { sha256: r.sha256, path: r.path } : r)) }), 'INVALID_MANIFEST'],
    ['extra-row-key', JSON.stringify({ ...validObj, files: sixRows.map((r, i) => (i === 0 ? { ...r, extra: 1 } : r)) }), 'INVALID_MANIFEST'],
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

  // 4. rowTarget, gitAssertOnMain (incl. shallow, symbolic ref, tree MAIN_REF, non-commit tree, subdir, unmerged branch), gitReadCommitted, checkEvidenceBinding!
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

    // rowTarget checks: contained file, missing optional vs required, escaping symlink, sibling-prefix symlink, directory, exact MAX_FILE_BYTES & oversized file.
    const realRepo = await realpath(repo);
    assert.equal(await rowTarget(realRepo, 'docs/execution/a.txt'), join(realRepo, 'docs/execution/a.txt'), `${tag}: rowTarget returns canonical contained path`);
    assert.equal(await rowTarget(realRepo, 'docs/execution/nope.txt', true), null, `${tag}: rowTarget optional missing returns null`);
    await assert.rejects(() => rowTarget(realRepo, 'docs/execution/nope.txt', false), err => err instanceof EvidenceRefusal && err.code === 'MISSING_FILE', `${tag}: rowTarget required missing throws MISSING_FILE`);
    const outFile = join(base, 'outside.txt');
    await writeFile(outFile, 'out');
    await symlink(outFile, join(repo, 'docs/execution/sym-out.txt'));
    await assert.rejects(() => rowTarget(realRepo, 'docs/execution/sym-out.txt'), err => err instanceof EvidenceRefusal && err.code === 'ESCAPES_REPOSITORY', `${tag}: rowTarget escaping symlink throws ESCAPES_REPOSITORY`);
    await rm(join(repo, 'docs/execution/sym-out.txt'));

    // Sibling-prefix directory (`${realRepo}-evil/secret.txt`) kills `target.startsWith(root)` missing `+ sep`!
    const siblingDir = `${realRepo}-evil`;
    await mkdir(siblingDir, { recursive: true });
    const siblingSecret = join(siblingDir, 'secret.txt');
    await writeFile(siblingSecret, 'sibling-secret');
    await symlink(siblingSecret, join(repo, 'docs/execution/sym-sibling.txt'));
    await assert.rejects(() => rowTarget(realRepo, 'docs/execution/sym-sibling.txt'), err => err instanceof EvidenceRefusal && err.code === 'ESCAPES_REPOSITORY', `${tag}: rowTarget sibling-prefix symlink throws ESCAPES_REPOSITORY`);
    await rm(join(repo, 'docs/execution/sym-sibling.txt'));

    await mkdir(join(repo, 'docs/execution/sub'), { recursive: true });
    await assert.rejects(() => rowTarget(realRepo, 'docs/execution/sub'), err => err instanceof EvidenceRefusal && err.code === 'NOT_A_FILE', `${tag}: rowTarget directory throws NOT_A_FILE`);

    const exactBuf = Buffer.alloc(MAX_FILE_BYTES, 0x41);
    await writeFile(join(repo, 'docs/execution/exact-max.bin'), exactBuf);
    assert.equal(await rowTarget(realRepo, 'docs/execution/exact-max.bin'), join(realRepo, 'docs/execution/exact-max.bin'), `${tag}: rowTarget exact MAX_FILE_BYTES passes`);
    await rm(join(repo, 'docs/execution/exact-max.bin'));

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
    // MAIN_REF pointing directly to a git tree object -> MAIN_REF_UNAVAILABLE!
    gitRun(repo, ['update-ref', '--no-deref', MAIN_REF, treeHash]);
    try {
      assert.throws(() => gitAssertOnMain(repo, c1), err => err instanceof EvidenceRefusal && err.code === 'MAIN_REF_UNAVAILABLE', `${tag}: MAIN_REF pointing to tree object throws MAIN_REF_UNAVAILABLE`);
    } finally {
      gitRun(repo, ['update-ref', '--no-deref', MAIN_REF, c2]);
    }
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

    // gitReadCommitted checks (both bad commit and bad path with valid commit!).
    assert.equal(gitReadCommitted(repo, c1, 'packages/domain/a.txt').toString('utf8'), 'bound-a\n', `${tag}: gitReadCommitted reads exact committed bytes at c1`);
    assert.throws(() => gitReadCommitted(repo, 'bad', 'packages/domain/a.txt'), err => err instanceof EvidenceRefusal && err.code === 'INVALID_PATH', `${tag}: bad commit in gitReadCommitted throws INVALID_PATH`);
    assert.throws(() => gitReadCommitted(repo, c1, 'packages/domain/a b.txt'), err => err instanceof EvidenceRefusal && err.code === 'INVALID_PATH', `${tag}: bad path with valid commit in gitReadCommitted throws INVALID_PATH`);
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

    // Non-owned row committed bytes > MAX_FILE_BYTES whose SHA-256 MATCHES row.sha256 -> kills length check without hash check shadowing!
    const oversizedCommitted = Buffer.alloc(MAX_FILE_BYTES + 1, 0x42);
    const oversizedManifest = buildEvidenceManifestObject(c1, [
      ...ownedFiles,
      ['packages/domain/a.txt', oversizedCommitted],
      ...boundFiles.slice(1),
    ]);
    await writeTree(repo, { [MANIFEST_PATH]: JSON.stringify(oversizedManifest, null, 2) + '\n' });
    await assert.rejects(
      () => checkEvidenceBinding({
        root: repo,
        readCommitted: (commit, path) => (path === 'packages/domain/a.txt' ? oversizedCommitted : gitReadCommitted(repo, commit, path)),
      }),
      err => err instanceof EvidenceRefusal && err.code === 'RECORDED_HASH_MISMATCH',
      `${tag}: oversized committed bytes matching row.sha256 still throws RECORDED_HASH_MISMATCH`,
    );
    await writeTree(repo, {
      [MANIFEST_PATH]: JSON.stringify(buildEvidenceManifestObject(c1, [...ownedFiles, ...boundFiles]), null, 2) + '\n',
    });

    // Non-owned row hash mismatch at sourceCommit -> RECORDED_HASH_MISMATCH!
    await assert.rejects(
      () => checkEvidenceBinding({ root: repo, readCommitted: () => Buffer.from('wrong-bytes') }),
      err => err instanceof EvidenceRefusal && err.code === 'RECORDED_HASH_MISMATCH',
      `${tag}: mismatched committed hash throws RECORDED_HASH_MISMATCH`,
    );

    // allowLocal === true skips ancestry check on off-main commit, whereas false & truthy non-booleans enforce COMMIT_NOT_ON_MAIN!
    const sideManifest = buildEvidenceManifestObject(cSide, [...ownedFiles, ['packages/domain/a.txt', 'side-branch\n'], ...boundFiles.slice(1)]);
    await writeTree(repo, { [MANIFEST_PATH]: JSON.stringify(sideManifest, null, 2) + '\n' });
    for (const [label, opt] of [
      ['default', {}],
      ['string-yes', { allowLocal: 'yes' }],
      ['number-1', { allowLocal: 1 }],
    ]) {
      await assert.rejects(
        () => checkEvidenceBinding({ root: repo, ...opt }),
        err => err instanceof EvidenceRefusal && err.code === 'COMMIT_NOT_ON_MAIN',
        `${tag} allowLocal=${label}: off-main commit rejected with COMMIT_NOT_ON_MAIN`,
      );
    }
    const localOk = await checkEvidenceBinding({ root: repo, allowLocal: true });
    assert.equal(localOk.mainAncestry, 'skipped-allow-local', `${tag}: allowLocal=true skips main ancestry check`);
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

    // 1b. Deleted non-owned working-tree file MUST still pass refreshEvidenceManifest (`optional = !owned`)!
    await rm(join(repo, boundC));
    try {
      const rMissingBound = await refreshEvidenceManifest({ root: repo, check: true });
      assert.deepEqual(rMissingBound.changed, [], `${tag}: deleted non-owned working-tree file allowed during refresh`);
    } finally {
      await writeFile(join(repo, boundC), initialFiles[boundC]);
    }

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

    // 6. Invalid commit revisions (incl. 130-char valid git rev!) -> INVALID_COMMIT; unmerged commit -> COMMIT_NOT_ON_MAIN!
    const over128ValidRev = 'HEAD' + '^0'.repeat(63);
    assert.equal(over128ValidRev.length, 130, `${tag}: over128ValidRev is 130 chars (>128)`);
    for (const badRev of ['', '-bad', 'does-not-exist-rev', 'a b', over128ValidRev]) {
      await assert.rejects(() => refreshEvidenceManifest({ root: repo, commit: badRev }), err => err instanceof EvidenceRefusal && err.code === 'INVALID_COMMIT', `${tag} rev=${JSON.stringify(badRev)}: throws INVALID_COMMIT`);
    }
    gitRun(repo, ['checkout', '-b', 'feat']);
    await writeFile(join(repo, boundB), 'bound-b-feat\n');
    const cFeat = commitAll(repo, 'feat', '2027-01-01T00:02:00Z');
    await assert.rejects(() => refreshEvidenceManifest({ root: repo, commit: cFeat }), err => err instanceof EvidenceRefusal && err.code === 'COMMIT_NOT_ON_MAIN', `${tag}: unmerged --commit throws COMMIT_NOT_ON_MAIN`);
    const rFeatLocal = await refreshEvidenceManifest({ root: repo, commit: cFeat, allowLocal: true, check: true });
    assert.deepEqual(rFeatLocal.changed.map(c => c.path), ['sourceCommit', boundB], `${tag}: allowLocal=true permits fixture refresh to unmerged commit`);

    // Recorded off-main sourceCommit with commit=null MUST still be refused (including truthy non-boolean allowLocal)!
    const savedOnMainManifest = await readFile(join(repo, MANIFEST_PATH), 'utf8');
    await writeFile(join(repo, MANIFEST_PATH), rFeatLocal.text);
    try {
      for (const [label, opt] of [
        ['default', {}],
        ['string-yes', { allowLocal: 'yes' }],
        ['number-1', { allowLocal: 1 }],
      ]) {
        await assert.rejects(
          () => refreshEvidenceManifest({ root: repo, check: true, ...opt }),
          err => err instanceof EvidenceRefusal && err.code === 'COMMIT_NOT_ON_MAIN',
          `${tag} recordedOffMain allowLocal=${label}: commit=null enforces origin/main ancestry`,
        );
      }
    } finally {
      await writeFile(join(repo, MANIFEST_PATH), savedOnMainManifest);
    }

    // 7. Unlocatable row regex via JSON unicode escape `\u0064ocs/...` -> INVALID_MANIFEST!
    const escapedManifest = savedOnMainManifest.split(`"${ownedA}"`).join('"\\u0064ocs/execution/a.txt"');
    await writeFile(join(repo, MANIFEST_PATH), escapedManifest);
    await writeFile(join(repo, ownedA), 'owned-a-v3\n');
    try {
      await assert.rejects(() => refreshEvidenceManifest({ root: repo, check: true }), err => err instanceof EvidenceRefusal && err.code === 'INVALID_MANIFEST', `${tag}: unicode-escaped unlocatable row throws INVALID_MANIFEST`);
    } finally {
      await writeFile(join(repo, ownedA), 'owned-a-v2\n');
      await writeFile(join(repo, MANIFEST_PATH), savedOnMainManifest);
    }

    // 8. Compact JSON without `"sourceCommit": "<sha>"` spacing -> INVALID_MANIFEST when moving commit!
    const compactManifest = JSON.stringify(JSON.parse(savedOnMainManifest));
    await writeFile(join(repo, MANIFEST_PATH), compactManifest);
    await assert.rejects(() => refreshEvidenceManifest({ root: repo, commit: c1 }), err => err instanceof EvidenceRefusal && err.code === 'INVALID_MANIFEST', `${tag}: unlocatable sourceCommit spacing throws INVALID_MANIFEST`);

    // 9. CLI smoke on self-contained full-history fixture repo (--check exits 0/1; bad --commit exits 2; never depends on live checkout depth).
    await writeFile(join(repo, MANIFEST_PATH), savedOnMainManifest);
    await copyRepoEntries(repo, [
      'scripts/governance/refresh-evidence-manifest.mjs',
      'scripts/governance/evidence.mjs',
      'scripts/lib/is-main.mjs',
      'scripts/lib/tool-path.mjs',
    ]);
    await refreshEvidenceManifest({ root: repo, paths: [ownedC], check: false });
    const cliRefresh = join(repo, 'scripts/governance/refresh-evidence-manifest.mjs');
    const cliOk = spawnSync(process.execPath, [cliRefresh, '--check'], { cwd: repo, env: FIXED_GIT_ENV, encoding: 'utf8', timeout: 30000 });
    assert.equal(cliOk.status, 0, `${tag}: fixture repo --check exits 0: ${cliOk.stdout} ${cliOk.stderr}`);
    assert.equal(cliOk.stdout.includes('evidence manifest current'), true, `${tag}: fixture repo prints current`);
    await writeFile(join(repo, ownedA), 'owned-a-cli-stale\n');
    try {
      const cliStale = spawnSync(process.execPath, [cliRefresh, '--check'], { cwd: repo, env: FIXED_GIT_ENV, encoding: 'utf8', timeout: 30000 });
      assert.equal(cliStale.status, 1, `${tag}: fixture repo --check exits 1 when owned file drifts`);
      assert.equal(cliStale.stdout.includes(`stale ${ownedA}`), true, `${tag}: fixture repo --check prints stale owned path`);
    } finally {
      await writeFile(join(repo, ownedA), 'owned-a-v2\n');
    }
    const cliBad = spawnSync(process.execPath, [cliRefresh, '--check', '--commit', '-invalid'], { cwd: repo, env: FIXED_GIT_ENV, encoding: 'utf8', timeout: 30000 });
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
    'apps/web/src/.hidden.ts',
    'apps/web/src/.hidden/foo.ts',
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

  // parseManifest strict JSON guards: duplicate key & >1 MiB padded valid JSON!
  assert.throws(
    () => parseDistManifest(new TextEncoder().encode('{"format":"a","format":"b"}')),
    err => err && err.code === 'INVALID_INPUT',
    `${tag}: parseManifest rejects duplicate JSON key`,
  );
  const paddedOver1MiB = Buffer.concat([serialized, Buffer.alloc(1024 * 1024 - serialized.length + 1, 0x20)]);
  assert.equal(paddedOver1MiB.length, 1024 * 1024 + 1, `${tag}: paddedOver1MiB is exactly 1MiB+1`);
  assert.throws(
    () => parseDistManifest(new Uint8Array(paddedOver1MiB)),
    err => err && err.code === 'LIMIT_EXCEEDED',
    `${tag}: parseManifest rejects >1 MiB padded JSON`,
  );

  // Exact MAX_FILES = 256 inputs passes, whereas 257 inputs is refused!
  const m256 = makeValidManifest();
  const neededFor256 = 256 - m256.source.inputs.length;
  for (let i = 0; i < neededFor256; i++) {
    m256.source.inputs.push({ path: `apps/web/src/pbt-pad-${String(i).padStart(3, '0')}.ts`, bytes: 16, sha256: randHex(rng, 32) });
  }
  m256.source.inputs.sort((a, b) => distCompare(a.path, b.path));
  assert.equal(validateDistManifest(m256).source.inputs.length, 256, `${tag}: exact 256 inputs passes validateManifest`);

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

  class CustomManifestObj {}
  const customProtoManifest = Object.assign(new CustomManifestObj(), makeValidManifest());
  assert.throws(() => validateDistManifest(customProtoManifest), /^Error: DISTRIBUTION_MANIFEST_INVALID$/, `${tag}: custom class instance refused in exact()`);

  class SubArray extends Array {}
  mutateAndCheck('array-subclass-assets', m => {
    const sub = SubArray.from(m.assets);
    m.assets = sub;
  });

  mutateAndCheck('wrong-format', m => { m.format = 'other/v1'; });
  mutateAndCheck('selfHashIncluded-true', m => { m.selfHashIncluded = true; });
  mutateAndCheck('extra-top-key', m => { m.extra = 1; });
  mutateAndCheck('bad-commit-upper', m => { m.source.commit = 'A'.repeat(40); });
  mutateAndCheck('non-bool-dirty', m => { m.source.dirty = 'false'; });
  mutateAndCheck('bad-statusSha256', m => { m.source.statusSha256 = 'short'; });
  mutateAndCheck('missing-recipe-input', m => { m.source.inputs = m.source.inputs.filter(r => r.path !== RECIPE_INPUTS[0]); });
  mutateAndCheck('disallowed-source-input', m => {
    m.source.inputs = [...m.source.inputs, { path: 'secrets/key.pem', bytes: 10, sha256: randHex(rng, 32) }].sort((a, b) => distCompare(a.path, b.path));
  });
  mutateAndCheck('inputs-over-256', m => {
    const extraCount = 257 - m.source.inputs.length;
    for (let i = 0; i < extraCount; i++) {
      m.source.inputs.push({ path: `apps/web/src/pbt-over-${String(i).padStart(3, '0')}.ts`, bytes: 16, sha256: randHex(rng, 32) });
    }
    m.source.inputs.sort((a, b) => distCompare(a.path, b.path));
  });
  const publicSrcSet = new Set(PUBLIC_COPIES.map(([s]) => s));
  const nonPublicInput = m => m.source.inputs.find(r => r.path === 'package.json');
  assert.equal(publicSrcSet.has('package.json'), false, `${tag}: package.json is not a PUBLIC_COPIES source`);

  mutateAndCheck('bad-input-row-sha256', m => { nonPublicInput(m).sha256 = 'not-a-hash'; });
  mutateAndCheck('unsorted-inputs', m => { [m.source.inputs[0], m.source.inputs[1]] = [m.source.inputs[1], m.source.inputs[0]]; });
  mutateAndCheck('case-insensitive-dup-input', m => {
    const extra = { path: 'apps/web/src/Main.tsx', bytes: 10, sha256: randHex(rng, 32) };
    const extra2 = { path: 'apps/web/src/main.tsx', bytes: 10, sha256: randHex(rng, 32) };
    m.source.inputs = [...m.source.inputs, extra, extra2].sort((a, b) => distCompare(a.path, b.path));
  });
  mutateAndCheck('zero-byte-input', m => { nonPublicInput(m).bytes = 0; });
  mutateAndCheck('float-bytes-input', m => { nonPublicInput(m).bytes = 12.5; });
  mutateAndCheck('string-bytes-input', m => { nonPublicInput(m).bytes = '12'; });
  mutateAndCheck('oversized-input', m => { nonPublicInput(m).bytes = DIST_MAX_FILE_BYTES + 1; });
  mutateAndCheck('total-bytes-overflow', m => {
    const nonPubRows = m.source.inputs.filter(r => !publicSrcSet.has(r.path));
    assert.equal(nonPubRows.length >= 10, true, `${tag}: at least 10 non-PUBLIC_COPIES inputs available`);
    for (let i = 0; i < 10; i++) nonPubRows[i].bytes = DIST_MAX_FILE_BYTES;
    assert.equal(10 * DIST_MAX_FILE_BYTES > DIST_MAX_TOTAL_BYTES, true, `${tag}: overflow fixture exceeds MAX_TOTAL_BYTES`);
  });
  mutateAndCheck('wrong-build-profile', m => { m.build.profile = 'prod'; });
  mutateAndCheck('bad-nodeExecutableSha256', m => { m.build.nodeExecutableSha256 = 'short'; });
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
  mutateAndCheck('disallowed-asset-path', m => {
    m.assets = [...m.assets, { path: 'portal/app.js', bytes: 12, sha256: randHex(rng, 32) }].sort((a, b) => distCompare(a.path, b.path));
    m.assetSetSha256 = distSha256(JSON.stringify(m.assets));
  });
  mutateAndCheck('bad-asset-row-sha256', m => {
    m.assets[0].sha256 = 'not-a-hash';
    m.assetSetSha256 = distSha256(JSON.stringify(m.assets));
  });
  // Every one of the 5 hashed client bundle patterns tested individually for both missing (0) and duplicated (2)!
  for (const [bundleLabel, prefix, dupPath] of [
    ['index-js', 'client/assets/index-aa11.js', 'client/assets/index-bb22.js'],
    ['index-css', 'client/assets/index-aa11.css', 'client/assets/index-bb22.css'],
    ['offline-root-js', 'client/assets/OfflineRoot-aa11.js', 'client/assets/OfflineRoot-bb22.js'],
    ['vault-worker-js', 'client/assets/vault.worker-aa11.js', 'client/assets/vault.worker-bb22.js'],
    ['decode-worker-js', 'client/assets/decode.worker-aa11.js', 'client/assets/decode.worker-bb22.js'],
  ]) {
    mutateAndCheck(`missing-${bundleLabel}`, m => {
      m.assets = m.assets.filter(a => a.path !== prefix);
      m.assetSetSha256 = distSha256(JSON.stringify(m.assets));
    });
    mutateAndCheck(`duplicate-${bundleLabel}`, m => {
      m.assets = [...m.assets, { path: dupPath, bytes: 12, sha256: randHex(rng, 32) }].sort((a, b) => distCompare(a.path, b.path));
      m.assetSetSha256 = distSha256(JSON.stringify(m.assets));
    });
  }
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
  mutateAndCheck('non-enumerable-exact-property', m => {
    Object.defineProperty(m, 'format', { value: DIST_FORMAT, enumerable: false, configurable: true, writable: true });
  });
  mutateAndCheck('extra-symbol-property', m => {
    m[Symbol('extra')] = 1;
  });
  mutateAndCheck('non-enumerable-list-element', m => {
    Object.defineProperty(m.assets, '0', { value: m.assets[0], enumerable: false, configurable: true, writable: true });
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
    for (const [srcPath, dstPath] of PUBLIC_COPIES) {
      publicFiles[dstPath] = Buffer.from(`public-fixture:${srcPath}\n`);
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
      const inputPaths = [...new Set([...RECIPE_INPUTS, ...PUBLIC_COPIES.map(([s]) => s)])].sort(distCompare);
      const inputs = inputPaths.map(path => {
        const dst = PUBLIC_COPIES.find(([s]) => s === path)?.[1];
        if (dst) {
          const a = assets.find(x => x.path === dst);
          return { path, bytes: a.bytes, sha256: a.sha256 };
        }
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
    const origManifestBuf = await readFile(join(stageDir, 'distribution-manifest.json'));

    // 4a. Symlinked staged directory root & regular file root -> DISTRIBUTION_DIRECTORY (realDirectory guard in inventory).
    const symStage = join(base, 'sym-staged');
    await symlink(stageDir, symStage);
    await assert.rejects(() => verifyDistribution(symStage, validManifest), /^Error: DISTRIBUTION_DIRECTORY$/, `${tag}: symlinked stage root refused with DISTRIBUTION_DIRECTORY`);
    await rm(symStage);
    await assert.rejects(() => verifyDistribution(join(stageDir, 'review-packet.json'), validManifest), /^Error: DISTRIBUTION_DIRECTORY$/, `${tag}: regular file passed as stage root refused with DISTRIBUTION_DIRECTORY`);

    // 4b. Deleted or modified distribution-manifest.json -> DISTRIBUTION_MANIFEST_MISMATCH.
    await rm(join(stageDir, 'distribution-manifest.json'));
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_MANIFEST_MISMATCH$/, `${tag}: missing distribution-manifest.json refused`);
    await writeFile(join(stageDir, 'distribution-manifest.json'), Buffer.concat([origManifestBuf, Buffer.from(' ')]));
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_MANIFEST_MISMATCH$/, `${tag}: tampered manifest bytes refused`);
    await writeFile(join(stageDir, 'distribution-manifest.json'), origManifestBuf);

    // 4c. Extra unlisted file, unexpected rogue directory, and extra allowed asset (files.size !== manifest.assets.length)!
    await writeFile(join(stageDir, 'extra.txt'), 'unlisted\n');
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_ASSET_SET$/, `${tag}: unlisted file refused`);
    await rm(join(stageDir, 'extra.txt'));

    await mkdir(join(stageDir, 'rogue-dir'));
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_ASSET_SET$/, `${tag}: unexpected directory rogue-dir refused`);
    await rm(join(stageDir, 'rogue-dir'), { recursive: true });

    await writeFile(join(clientOut, 'assets/index-extra99.js'), 'export const extra = 1;\n');
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_MANIFEST_MISMATCH$/, `${tag}: extra allowed asset triggers files.size mismatch`);
    await rm(join(clientOut, 'assets/index-extra99.js'));

    // 4d. Symlink inside staged dir -> DISTRIBUTION_ARTIFACT_SYMLINK.
    await symlink(join(stageDir, 'review-packet.json'), join(stageDir, 'sym-link.json'));
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_ARTIFACT_SYMLINK$/, `${tag}: symlink inside staged dir refused`);
    await rm(join(stageDir, 'sym-link.json'));

    // 4e. Executable bit, 0-byte staged file, & >8 MiB staged file -> DISTRIBUTION_FILE!
    await chmod(join(stageDir, 'review-packet.json'), 0o755);
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_FILE$/, `${tag}: executable file mode refused`);
    await chmod(join(stageDir, 'review-packet.json'), 0o644);

    const origPublicReadme = await readFile(join(stageDir, PUBLIC_COPIES[0][1]));
    await writeFile(join(stageDir, PUBLIC_COPIES[0][1]), '');
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_FILE$/, `${tag}: 0-byte staged file refused`);
    try {
      await writeFile(join(stageDir, PUBLIC_COPIES[0][1]), Buffer.alloc(DIST_MAX_FILE_BYTES + 1, 0x61));
      await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_FILE$/, `${tag}: >8 MiB staged file refused with DISTRIBUTION_FILE`);
    } finally {
      await writeFile(join(stageDir, PUBLIC_COPIES[0][1]), origPublicReadme);
    }

    // 4f. Non-public PEM secret, valid UTF-8 with NUL byte, invalid UTF-8, and credentialed URL -> DISTRIBUTION_NON_TEXT!
    await writeFile(join(stageDir, PUBLIC_COPIES[0][1]), '-----BEGIN PRIVATE KEY-----\n');
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_NON_TEXT$/, `${tag}: PEM private key inside staged file refused`);
    await writeFile(join(stageDir, PUBLIC_COPIES[0][1]), 'clean\0null');
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_NON_TEXT$/, `${tag}: valid UTF-8 containing NUL byte refused`);
    await writeFile(join(stageDir, PUBLIC_COPIES[0][1]), 'https://alice:secret@example.invalid/rpc\n');
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_NON_TEXT$/, `${tag}: credentialed URL inside staged file refused`);
    await writeFile(join(stageDir, PUBLIC_COPIES[0][1]), Buffer.from([0xff, 0xfe, 0xfd]));
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_NON_TEXT$/, `${tag}: invalid UTF-8 bytes refused`);
    await writeFile(join(stageDir, PUBLIC_COPIES[0][1]), origPublicReadme);

    // 4g. Payload asset mismatch: same-length 1-byte SHA-256 flip, length-changed byte, and swapped allowed path (!bytes)!
    const flippedSameLen = Buffer.from(origPublicReadme);
    flippedSameLen[0] = flippedSameLen[0] === 0x70 ? 0x71 : 0x70;
    assert.equal(flippedSameLen.length, origPublicReadme.length, `${tag}: flippedSameLen preserves exact byte length`);
    await writeFile(join(stageDir, PUBLIC_COPIES[0][1]), flippedSameLen);
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_ASSET_MISMATCH$/, `${tag}: same-length 1-byte SHA-256 flip refused`);
    await writeFile(join(stageDir, PUBLIC_COPIES[0][1]), Buffer.concat([origPublicReadme, Buffer.from('x')]));
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_ASSET_MISMATCH$/, `${tag}: length-changed payload asset refused`);
    await writeFile(join(stageDir, PUBLIC_COPIES[0][1]), origPublicReadme);

    const origClientJs = await readFile(join(clientOut, 'assets/index-aa11.js'));
    await rm(join(clientOut, 'assets/index-aa11.js'));
    await writeFile(join(clientOut, 'assets/index-bb22.js'), origClientJs);
    await assert.rejects(() => verifyDistribution(stageDir, validManifest), /^Error: DISTRIBUTION_ASSET_MISMATCH$/, `${tag}: swapped allowed asset path triggers missing-bytes mismatch`);
    await rm(join(clientOut, 'assets/index-bb22.js'));
    await writeFile(join(clientOut, 'assets/index-aa11.js'), origClientJs);

    // 4h. Tampered portal/portal-build.json WITH manifest updated -> verifyPortalDirectory rejects with PORTAL_REPORT_MISMATCH!
    const origPortalBuild = await readFile(join(portalOut, 'portal-build.json'));
    const badPortalReport = { ...JSON.parse(origPortalBuild.toString('utf8')), releaseEnabled: true };
    await writeFile(join(portalOut, 'portal-build.json'), JSON.stringify(badPortalReport, null, 2) + '\n');
    const portalTamperManifest = await buildManifestForDir(stageDir);
    await writeFile(join(stageDir, 'distribution-manifest.json'), distManifestBytes(portalTamperManifest));
    await assert.rejects(() => verifyDistribution(stageDir, portalTamperManifest), /^Error: PORTAL_REPORT_MISMATCH$/, `${tag}: verifyDistribution enforces verifyPortalDirectory`);
    await writeFile(join(portalOut, 'portal-build.json'), origPortalBuild);

    // 4i. Tampered review-packet.json WITH manifest updated -> DISTRIBUTION_REVIEW_PACKET!
    const origPkt = await readFile(join(stageDir, 'review-packet.json'));
    await writeFile(join(stageDir, 'review-packet.json'), JSON.stringify({ ...reviewPacket(docsConsistency), signingHandoff: 'tampered' }, null, 2) + '\n');
    const pktTamperManifest = await buildManifestForDir(stageDir);
    await writeFile(join(stageDir, 'distribution-manifest.json'), distManifestBytes(pktTamperManifest));
    await assert.rejects(() => verifyDistribution(stageDir, pktTamperManifest), /^Error: DISTRIBUTION_REVIEW_PACKET$/, `${tag}: tampered review-packet refused even with matching manifest`);
    await writeFile(join(stageDir, 'review-packet.json'), origPkt);

    // 4j. Client localnet contamination (ws:// in client/assets/index-aa11.js WITH manifest updated!) -> LOCALNET_DATA_IN_NON_LOCALNET_BUILD!
    await writeFile(join(clientOut, 'assets/index-aa11.js'), 'export const ws = "ws://127.0.0.1:7777";\n');
    const wsTamperManifest = await buildManifestForDir(stageDir);
    await writeFile(join(stageDir, 'distribution-manifest.json'), distManifestBytes(wsTamperManifest));
    await assert.rejects(() => verifyDistribution(stageDir, wsTamperManifest), /^Error: LOCALNET_DATA_IN_NON_LOCALNET_BUILD$/, `${tag}: verifyDistribution enforces client scanBuild`);
    await writeFile(join(clientOut, 'assets/index-aa11.js'), origClientJs);
    await writeFile(join(stageDir, 'distribution-manifest.json'), origManifestBuf);
    assert.equal(await verifyDistribution(stageDir, validManifest), true, `${tag}: restored staged directory passes again`);

    // 5. stageUnsignedDistribution pre-build outputPath guards (zero build executed!) + CLI refusal.
    const over4096Out = join(base, 'a'.repeat(4100));
    assert.equal(over4096Out.length > 4096, true, `${tag}: over4096Out exceeds 4096 chars`);
    for (const badOut of [undefined, '', 'a/../b', 'a\0b', over4096Out, resolve(ROOT, 'not-artifacts-pbt-out')]) {
      await assert.rejects(() => stageUnsignedDistribution({ outDir: badOut }), /^Error: DISTRIBUTION_OUTPUT$/, `${tag} outDirLen=${String(badOut).length}: refused pre-build`);
    }
    const realParent = join(base, 'real-parent');
    const symParent = join(base, 'sym-parent');
    await mkdir(join(realParent, 'existing'), { recursive: true });
    await symlink(realParent, symParent);
    // Child 'existing' already exists, so dropping realDirectory(dirname(directory)) at line 104 immediately throws DISTRIBUTION_OUTPUT_EXISTS instead of DISTRIBUTION_DIRECTORY!
    await assert.rejects(() => stageUnsignedDistribution({ outDir: join(symParent, 'existing') }), /^Error: DISTRIBUTION_DIRECTORY$/, `${tag}: symlinked parent dir in outputPath refused pre-build with DISTRIBUTION_DIRECTORY`);
    await rm(symParent);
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
  const buildSyntheticEnTs = (overrides = {}, { declKeyword = 'const', suffix = ' as const;', useSourceObj = false, extraProps = '' } = {}) => {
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
    return `/* header comment */\n${declKeyword} definitions = {\n${body}\n${extraProps}}${suffix}\n`;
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
  expectStale('scanner-steps-over-65536', new TextEncoder().encode(';'.repeat(66000) + synthSrc));
  expectStale('missing-definitions', new TextEncoder().encode('const other = {} as const;\n'));
  expectStale('let-definitions', new TextEncoder().encode(buildSyntheticEnTs(expectedVals, { declKeyword: 'let' })));
  expectStale('missing-as-const', new TextEncoder().encode(buildSyntheticEnTs(expectedVals, { suffix: ';' })));
  expectStale('as-any-instead-of-const', new TextEncoder().encode(buildSyntheticEnTs(expectedVals, { suffix: ' as any;' })));
  expectStale('missing-trailing-semicolon', new TextEncoder().encode(buildSyntheticEnTs(expectedVals, { suffix: ' as const' })));
  expectStale('unterminated-string', new TextEncoder().encode('const definitions = { a: "unterminated\n} as const;\n'));
  expectStale('octal-escape', new TextEncoder().encode(buildSyntheticEnTs(expectedVals, { extraProps: '  extra: { oct: "\\07" },\n' })));
  expectStale('depth-exceeds-4', new TextEncoder().encode(buildSyntheticEnTs(expectedVals, { extraProps: '  d1: { d2: { d3: { d4: { d5: "too-deep" } } } },\n' })));
  expectStale('monitored-string-over-8192', new TextEncoder().encode(buildSyntheticEnTs({ [boundKeys[0]]: 'x'.repeat(8193) })));
  expectStale('unmonitored-string-over-8192', new TextEncoder().encode(buildSyntheticEnTs(expectedVals, { extraProps: `  unmon: { long: "${'a'.repeat(8193)}" },\n` })));
  expectStale('empty-monitored-value', new TextEncoder().encode(buildSyntheticEnTs({ [boundKeys[0]]: '' })));
  // Without OpenBraceToken guard at copy-source.mjs:16, literal(1) consumes 42, exits on }, and outer parse continues cleanly!
  expectStale('non-object-numeric-value', new TextEncoder().encode(buildSyntheticEnTs(expectedVals, { extraProps: '  bad: 42 },\n' })));
  // Without CloseBraceToken guard at copy-source.mjs:22, inner loop breaks on x, consumes x as }, and outer parse sees comma cleanly!
  expectStale('missing-comma-between-props', new TextEncoder().encode(buildSyntheticEnTs(expectedVals, { extraProps: '  bad: { a: "1" x,\n' })));
  expectStale('duplicate-key', new TextEncoder().encode(buildSyntheticEnTs(expectedVals, { extraProps: '  dup: { a: "1", a: "2" },\n' })));
  expectStale('duplicate-proto-key', new TextEncoder().encode(buildSyntheticEnTs(expectedVals, { extraProps: '  proto: { "__proto__": "1", "__proto__": "2" },\n' })));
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
    const boundClaimIds = [...new Set(Object.values(CLAIM_COPY_BINDINGS))].sort();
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

    // Create every unique evidencePath referenced by CLAIM_CATALOG + apps/web/src/ui/locale/en.ts + alt-en.ts + unrelated evidence files + a local target doc.
    const uniqueEvidencePaths = [...new Set(CLAIM_CATALOG.flatMap(c => c.evidencePaths))];
    const totalEvidenceRows = CLAIM_CATALOG.reduce((n, c) => n + c.evidencePaths.length, 0);
    const unrelatedEvPaths = Array.from({ length: totalEvidenceRows }, (_, i) => `docs/unrelated-ev-${i}.txt`);
    const enTsText = renderEnTs(copyValues);
    const repoFiles = {
      'apps/web/src/ui/locale/en.ts': enTsText,
      'apps/web/src/ui/locale/alt-en.ts': enTsText,
      'docs/target-guide.md': '# Target Guide\n\n## Safe Section\n\nScoped note.\n',
    };
    for (const evPath of [...uniqueEvidencePaths, ...unrelatedEvPaths]) {
      if (!Object.hasOwn(repoFiles, evPath)) {
        repoFiles[evPath] = `// deterministic evidence fixture for ${evPath} (${randHex(rng, 4)})\n`;
      }
    }
    await writeTree(repo, repoFiles);
    const sourceCommit = commitAll(repo, 'initial evidence baseline');
    await writeFile(join(repo, 'docs/other-commit.md'), '# Unrelated second commit\n');
    const secondCommit = commitAll(repo, 'second commit for mismatch check', '2027-01-01T00:01:00Z');
    const sourceTreeHash = gitRun(repo, ['rev-parse', `${sourceCommit}^{tree}`]);

    // Construct wiki pages (incl. valid local anchor link + valid remote https link) and compute exact manifests.
    const wikiContents = Object.fromEntries(topics.map((topic, idx) => {
      const content = idx === 0
        ? `# ${topic}\n\nSee [guide](../target-guide.md#safe-section) and [spec](https://example.invalid/spec).\n`
        : `# ${topic}\n\nSee [home](./Home.md#home).\n`;
      return [`docs/wiki-source/${topic}.md`, content];
    }));

    const sortReports = reports => [...reports].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0));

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
      return sortReports(reports);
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

    const makeManifest = (pages, overrides = {}, customReports = null) => {
      const reports = customReports ? sortReports(customReports) : buildLinkReports(pages);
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

    // 2b. Evidence drift: inspectDocs marks exact staleClaims + evidenceCurrent=false on stale and true on clean; preflight blocks locally, advisory on PR, includes generate.py!
    const driftedEv = uniqueEvidencePaths[0];
    const expectedDriftedClaims = CLAIM_CATALOG.filter(c => c.evidencePaths.includes(driftedEv)).map(c => c.id).sort();
    await writeFile(join(repo, driftedEv), repoFiles[driftedEv] + '// drifted\n');
    const driftReport = await inspectDocs(repo);
    assert.deepEqual(driftReport.stale, [driftedEv], `${tag}: drifted evidence path reported stale`);
    assert.deepEqual(driftReport.staleClaims, expectedDriftedClaims, `${tag}: exact affected claim IDs marked stale`);
    const staleClaimEntries = driftReport.claimsRegister.filter(c => expectedDriftedClaims.includes(c.claimId));
    const cleanClaimEntries = driftReport.claimsRegister.filter(c => !expectedDriftedClaims.includes(c.claimId));
    assert.equal(staleClaimEntries.length > 0 && cleanClaimEntries.length > 0, true, `${tag}: both stale and clean claim subsets non-empty`);
    assert.equal(staleClaimEntries.every(c => c.evidenceCurrent === false), true, `${tag}: stale claims report evidenceCurrent=false`);
    assert.equal(cleanClaimEntries.every(c => c.evidenceCurrent === true), true, `${tag}: unaffected claims keep evidenceCurrent=true`);
    const pfBlock = await docsPreflight(repo, { pullRequest: false });
    assert.equal(pfBlock.exitCode, 1, `${tag}: evidence drift blocks when pullRequest=false`);
    assert.equal(pfBlock.message.startsWith('::warning::'), false, `${tag}: non-PR drift has no ::warning:: prefix`);
    assert.equal(pfBlock.message.includes('generate.py'), true, `${tag}: valid non-PR drift prints generate.py guidance`);
    const pfAdv = await docsPreflight(repo, { pullRequest: true });
    assert.equal(pfAdv.exitCode, 0, `${tag}: valid evidence drift is advisory when pullRequest=true`);
    assert.equal(pfAdv.message.startsWith('::warning::'), true, `${tag}: PR advisory prefixes ::warning::`);
    assert.equal(pfAdv.message.includes('generate.py'), true, `${tag}: valid PR drift prints generate.py guidance`);
    await writeFile(join(repo, driftedEv), repoFiles[driftedEv]);

    // 2c. Non-monitored en.ts drift: changedCopyKeys=[], yet ALL copy-bound claims become stale & evidenceCurrent=false!
    await writeFile(join(repo, 'apps/web/src/ui/locale/en.ts'), renderEnTs(copyValues, 'extra-v2'));
    const unmonReport = await inspectDocs(repo);
    assert.deepEqual(unmonReport.bindingDrift.changedCopyKeys, [], `${tag}: non-monitored en.ts edit leaves changedCopyKeys empty`);
    assert.equal(unmonReport.stale.includes('apps/web/src/ui/locale/en.ts'), true, `${tag}: whole-file en.ts staleness still reported`);
    assert.equal(boundClaimIds.every(id => unmonReport.staleClaims.includes(id)), true, `${tag}: en.ts drift marks every copy-bound claim stale`);
    const boundClaimEntries = unmonReport.claimsRegister.filter(c => boundClaimIds.includes(c.claimId));
    assert.equal(boundClaimEntries.length, boundClaimIds.length, `${tag}: every copy-bound claim appears in claimsRegister`);
    assert.equal(
      boundClaimEntries.every(c => c.evidenceCurrent === false),
      true,
      `${tag}: en.ts drift sets evidenceCurrent=false on copy-bound claims`,
    );
    const pfUnmon = await docsPreflight(repo, { pullRequest: false });
    assert.equal(pfUnmon.exitCode, 1, `${tag}: non-monitored en.ts drift exits 1 locally`);
    assert.equal(pfUnmon.message.includes('All monitored strings match their bound text.'), true, `${tag}: reports monitored strings intact`);
    assert.equal(pfUnmon.message.includes('generate.py'), true, `${tag}: non-monitored drift includes generate.py guidance`);
    assert.equal((await docsPreflight(repo, { pullRequest: true })).exitCode, 0, `${tag}: non-monitored en.ts drift advisory on PR`);

    // 2d. Monitored en.ts drift: changedCopyKeys lists exact key & staleClaims includes bound claim!
    const changedKey = boundKeys[0];
    await writeFile(join(repo, 'apps/web/src/ui/locale/en.ts'), renderEnTs({ ...copyValues, [changedKey]: 'Mutated monitored string!' }));
    const monReport = await inspectDocs(repo);
    assert.deepEqual(monReport.bindingDrift.changedCopyKeys, [changedKey], `${tag}: monitored edit names exact changedCopyKey`);
    assert.equal(monReport.staleClaims.includes(CLAIM_COPY_BINDINGS[changedKey]), true, `${tag}: monitored drift marks bound claim stale`);
    const pfMon = await docsPreflight(repo, { pullRequest: false });
    assert.equal(pfMon.exitCode, 1, `${tag}: monitored drift exits 1 locally`);
    assert.equal(pfMon.message.includes(`Review changed wording and evidence: ${changedKey} (${CLAIM_COPY_BINDINGS[changedKey]})`), true, `${tag}: names changed key and claimId`);
    assert.equal(pfMon.message.includes('generate.py'), true, `${tag}: monitored drift includes generate.py guidance`);
    assert.equal((await docsPreflight(repo, { pullRequest: true })).exitCode, 0, `${tag}: valid monitored drift advisory on PR`);

    // 2e. Unparseable en.ts (changedCopyKeys === null) AND missing bound file (unreadable.length > 0) MUST FAIL EVEN ON pullRequest: true and MUST NOT print generate.py!
    await writeFile(join(repo, 'apps/web/src/ui/locale/en.ts'), 'not valid definitions syntax\n');
    const badCopyReport = await inspectDocs(repo);
    assert.equal(badCopyReport.bindingDrift.changedCopyKeys, null, `${tag}: unparseable en.ts sets changedCopyKeys=null`);
    const pfBadCopyPr = await docsPreflight(repo, { pullRequest: true });
    assert.equal(pfBadCopyPr.exitCode, 1, `${tag}: unparseable en.ts fails even when pullRequest=true`);
    assert.equal(pfBadCopyPr.message.includes('Cannot compare monitored wording.'), true, `${tag}: reports unparseable wording message`);
    assert.equal(pfBadCopyPr.message.includes('generate.py'), false, `${tag}: invalid unparseable en.ts omits generate.py guidance`);
    await writeFile(join(repo, 'apps/web/src/ui/locale/en.ts'), repoFiles['apps/web/src/ui/locale/en.ts']);

    await rm(join(repo, driftedEv));
    const pfUnreadablePr = await docsPreflight(repo, { pullRequest: true });
    assert.equal(pfUnreadablePr.exitCode, 1, `${tag}: unreadable bound evidence fails even when pullRequest=true`);
    assert.equal(pfUnreadablePr.message.includes('Restore readable, regular bound files:'), true, `${tag}: reports unreadable bound files`);
    assert.equal(pfUnreadablePr.message.includes('generate.py'), false, `${tag}: invalid unreadable evidence omits generate.py guidance`);
    await writeFile(join(repo, driftedEv), repoFiles[driftedEv]);

    // 2f. Exhaustive inspectDocs structural, cryptographic SHA-256, size-limit, symlink, grammar, and counterfactual-digest link refusals -> DOCS_STALE!
    await assert.rejects(() => inspectDocs(''), /^Error: DOCS_STALE$/, `${tag}: empty root refused`);
    await assert.rejects(() => inspectDocs(`${repo}\0`), /^Error: DOCS_STALE$/, `${tag}: NUL root refused`);
    const nestedDir = join(repo, 'nested');
    await writeTree(nestedDir, {
      'docs/wiki-source/claims-register.json': JSON.stringify(makeRegister(), null, 2) + '\n',
    });
    await assert.rejects(() => inspectDocs(nestedDir), /^Error: DOCS_STALE$/, `${tag}: subdir root refused via top-level git check`);
    await rm(nestedDir, { recursive: true, force: true });

    // Cryptographic SHA-256 binding checks (lines 111, 119, 140, 156)!
    const regBadEvHash = makeRegister();
    regBadEvHash.evidence[0].sha256 = randHex(rng, 32);
    await writeValidDocs(wikiContents, regBadEvHash);
    await assert.rejects(() => inspectDocs(repo), /^Error: DOCS_STALE$/, `${tag}: evidence[0].sha256 mismatch refused`);

    const regBadCopySrcHash = makeRegister();
    regBadCopySrcHash.copySource.sha256 = randHex(rng, 32);
    await writeValidDocs(wikiContents, regBadCopySrcHash);
    await assert.rejects(() => inspectDocs(repo), /^Error: DOCS_STALE$/, `${tag}: copySource.sha256 mismatch refused`);

    const regBadCopyKeyHash = makeRegister();
    regBadCopyKeyHash.copyKeys[0].sourceTextSha256 = randHex(rng, 32);
    await writeValidDocs(wikiContents, regBadCopyKeyHash);
    await assert.rejects(() => inspectDocs(repo), /^Error: DOCS_STALE$/, `${tag}: copyKeys[0].sourceTextSha256 mismatch refused`);

    const manBadDocHash = makeManifest(wikiContents);
    manBadDocHash.documents[0].sha256 = randHex(rng, 32);
    await writeValidDocs(wikiContents, null, manBadDocHash);
    await assert.rejects(() => inspectDocs(repo), /^Error: DOCS_STALE$/, `${tag}: documents[0].sha256 mismatch refused`);

    // Structural, reviewer, status, commit, capability, catalog-binding, uniqueness, and exact-key refusals!
    const supportedIdx = CLAIM_CATALOG.findIndex(c => c.availability !== 'unsupported');
    const unsupportedIdx = CLAIM_CATALOG.findIndex(c => c.availability === 'unsupported');
    assert.equal(supportedIdx >= 0 && unsupportedIdx >= 0, true, `${tag}: catalog contains both supported and unsupported claims`);
    assert.equal(CLAIM_CATALOG[0].evidencePaths.length >= 2, true, `${tag}: CLAIM_CATALOG[0] has >=2 evidencePaths for order-mutation test`);

    const regReviewedAt = makeRegister();
    regReviewedAt.claims[supportedIdx].reviewedAt = '2027-01-01';
    const regTestedScoped = makeRegister();
    regTestedScoped.claims[supportedIdx].status = 'tested-scoped';
    const regUnsupportedProposed = makeRegister();
    regUnsupportedProposed.claims[unsupportedIdx].status = 'proposed';
    const regReorderedEvPaths = makeRegister();
    regReorderedEvPaths.claims[0].evidencePaths = [...CLAIM_CATALOG[0].evidencePaths].reverse();
    const regExtraEvRow = makeRegister();
    regExtraEvRow.evidence.push({ path: unrelatedEvPaths[0], sha256: sha256Hex(repoFiles[unrelatedEvPaths[0]]) });
    const regMissingCopyKey = makeRegister();
    regMissingCopyKey.copyKeys = regMissingCopyKey.copyKeys.slice(1);
    const regUnrelatedEv = makeRegister();
    regUnrelatedEv.evidence = unrelatedEvPaths.map(p => ({ path: p, sha256: sha256Hex(repoFiles[p]) }));
    const regAltCopySource = makeRegister();
    regAltCopySource.copySource = { path: 'apps/web/src/ui/locale/alt-en.ts', sha256: sha256Hex(repoFiles['apps/web/src/ui/locale/alt-en.ts']) };
    const regDupCopyKey = makeRegister();
    regDupCopyKey.copyKeys = Array.from({ length: regDupCopyKey.copyKeys.length }, () => ({ ...regDupCopyKey.copyKeys[0] }));
    const regSwappedCopyClaim = makeRegister();
    const altClaimId = CLAIM_CATALOG.find(c => c.id !== regSwappedCopyClaim.copyKeys[0].claimId).id;
    regSwappedCopyClaim.copyKeys[0].claimId = altClaimId;

    const baseManifestObj = makeManifest(wikiContents);
    const manUnknownCap = makeManifest(wikiContents);
    manUnknownCap.documents[0].implementedCapabilities = ['unknown-capability-xyz'];
    const manDupCap = makeManifest(wikiContents);
    manDupCap.documents[0].implementedCapabilities = [CLAIM_CATALOG[0].capability, CLAIM_CATALOG[0].capability];
    const manLastVerified = makeManifest(wikiContents);
    manLastVerified.documents[0].lastVerifiedRelease = 'v1';
    const manBadLocale = makeManifest(wikiContents);
    manBadLocale.documents[0].locale = 'fr';

    const homeOnlyReports = buildLinkReports({ 'docs/wiki-source/Home.md': wikiContents['docs/wiki-source/Home.md'] });
    const dupDocReports = Array.from({ length: 7 }, () => homeOnlyReports).flat();
    const manDupDoc = makeManifest(
      wikiContents,
      { documents: Array.from({ length: 7 }, () => ({ ...baseManifestObj.documents[0] })) },
      dupDocReports,
    );
    const firstSixPages = Object.fromEntries(topics.slice(0, 6).map(t => [`docs/wiki-source/${t}.md`, wikiContents[`docs/wiki-source/${t}.md`]]));
    const manSixDocs = makeManifest(
      wikiContents,
      { documents: baseManifestObj.documents.slice(0, 6) },
      buildLinkReports(firstSixPages),
    );

    for (const [label, regMut, manMut] of [
      ['register-approvedRelease', { ...makeRegister(), approvedRelease: 'v1' }, null],
      ['register-reviewers-nonempty', { ...makeRegister(), reviewers: ['alice'] }, null],
      ['register-extra-key', { ...makeRegister(), unexpected: true }, null],
      ['register-reviewedAt-nonnull', regReviewedAt, null],
      ['register-status-tested-scoped', regTestedScoped, null],
      ['register-unsupported-proposed', regUnsupportedProposed, null],
      ['register-claim-evidencePaths-reordered', regReorderedEvPaths, null],
      ['register-extra-evidence-row', regExtraEvRow, null],
      ['register-missing-copyKey', regMissingCopyKey, null],
      ['register-unrelated-evidence-set', regUnrelatedEv, null],
      ['register-alt-copySource-path', regAltCopySource, null],
      ['register-duplicate-copyKey', regDupCopyKey, null],
      ['register-swapped-copyKey-claimId', regSwappedCopyClaim, null],
      ['sourceCommit-git-tree-hash', { ...makeRegister(), sourceCommit: sourceTreeHash }, makeManifest(wikiContents, { sourceCommit: sourceTreeHash })],
      ['manifest-dirtyDraft-false', null, makeManifest(wikiContents, { dirtyDraft: false })],
      ['manifest-reviewers-nonempty', null, makeManifest(wikiContents, { reviewers: ['alice'] })],
      ['manifest-approvedRelease-nonnull', null, makeManifest(wikiContents, { approvedRelease: 'v1' })],
      ['manifest-releaseId-non-draft', null, makeManifest(wikiContents, { releaseId: 'v1.0.0' })],
      ['manifest-sourceCommit-mismatch', null, makeManifest(wikiContents, { sourceCommit: secondCommit })],
      ['manifest-extra-key', null, { ...makeManifest(wikiContents), unexpected: true }],
      ['manifest-doc-lastVerifiedRelease', null, manLastVerified],
      ['manifest-doc-bad-locale', null, manBadLocale],
      ['manifest-doc-duplicate-topic', null, manDupDoc],
      ['manifest-doc-count-6', null, manSixDocs],
      ['manifest-doc-unknown-capability', null, manUnknownCap],
      ['manifest-doc-dup-capability', null, manDupCap],
      ['manifest-tampered-linkReportDigest', null, makeManifest(wikiContents, { linkReportDigest: '0'.repeat(64) })],
    ]) {
      await writeValidDocs(wikiContents, regMut, manMut);
      await assert.rejects(() => inspectDocs(repo), /^Error: DOCS_STALE$/, `${tag} structMut=${label}: refused`);
    }

    // Compute counterfactual link reports for all 6 sibling pages (using mutated Home.md bytes!) + custom Home.md reports.
    const buildCounterfactualReports = (pages, homeReports) => {
      const reports = [...homeReports];
      for (const [sourcePath, text] of Object.entries(pages)) {
        if (sourcePath === 'docs/wiki-source/Home.md') continue;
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
      return sortReports(reports);
    };

    // Final-component symlink AND intermediate-directory symlink (which O_NOFOLLOW/isFile cannot catch — only file() line 52 catches it!).
    await writeValidDocs();
    const homeTarget = join(repo, 'docs/wiki-source/Home-target.md');
    await writeFile(homeTarget, wikiContents['docs/wiki-source/Home.md']);
    await rm(join(repo, 'docs/wiki-source/Home.md'));
    await symlink(homeTarget, join(repo, 'docs/wiki-source/Home.md'));
    try {
      await assert.rejects(() => inspectDocs(repo), /^Error: DOCS_STALE$/, `${tag}: final-component symlinked Home.md refused`);
    } finally {
      await rm(join(repo, 'docs/wiki-source/Home.md'));
      await rm(homeTarget);
      await writeFile(join(repo, 'docs/wiki-source/Home.md'), wikiContents['docs/wiki-source/Home.md']);
    }

    const realSubDir = join(repo, 'docs/real-dir');
    const symSubDir = join(repo, 'docs/sym-dir');
    const subTargetText = '# Real Target\n';
    await mkdir(realSubDir, { recursive: true });
    await writeFile(join(realSubDir, 'target.md'), subTargetText);
    await symlink(realSubDir, symSubDir);
    try {
      const symDirHome = '# Home\n\nSee [sym](../sym-dir/target.md).\n';
      const symDirPages = { ...wikiContents, 'docs/wiki-source/Home.md': symDirHome };
      const symDirReports = buildCounterfactualReports(symDirPages, [
        { source: 'docs/wiki-source/Home.md', target: '../sym-dir/target.md', status: 'local-valid', sha256: sha256Hex(subTargetText) },
      ]);
      await writeValidDocs(symDirPages, null, makeManifest(symDirPages, {}, symDirReports));
      await assert.rejects(() => inspectDocs(repo), /^Error: DOCS_STALE$/, `${tag}: intermediate-directory symlink in link target refused by file() lstat loop`);
    } finally {
      await rm(symSubDir, { force: true });
      await rm(realSubDir, { recursive: true, force: true });
    }

    // Exact 65536-byte Home.md passes; 65537-byte Home.md refused; AND unshadowed file() size guards (1 MiB linked target & 65537-byte docs-manifest.json)!
    const baseHome = wikiContents['docs/wiki-source/Home.md'];
    const exact65536Home = baseHome + 'x'.repeat(65536 - Buffer.byteLength(baseHome));
    assert.equal(Buffer.byteLength(exact65536Home), 65536, `${tag}: exact65536Home is exactly 65536 bytes`);
    const exact65536Pages = { ...wikiContents, 'docs/wiki-source/Home.md': exact65536Home };
    await writeValidDocs(exact65536Pages);
    assert.equal((await inspectDocs(repo)).engineeringConsistency, true, `${tag}: exact 65536-byte wiki page passes`);

    const over65536Home = exact65536Home + 'x';
    assert.equal(Buffer.byteLength(over65536Home), 65537, `${tag}: over65536Home is 65537 bytes`);
    const over65536Pages = { ...wikiContents, 'docs/wiki-source/Home.md': over65536Home };
    const over65536Reports = buildCounterfactualReports(over65536Pages, [
      { source: 'docs/wiki-source/Home.md', target: '../target-guide.md#safe-section', status: 'local-valid', sha256: sha256Hex(repoFiles['docs/target-guide.md']) },
      { source: 'docs/wiki-source/Home.md', target: 'https://example.invalid/spec', status: 'remote-unverified' },
    ]);
    await writeValidDocs(over65536Pages, null, makeManifest(over65536Pages, {}, over65536Reports));
    await assert.rejects(() => inspectDocs(repo), /^Error: DOCS_STALE$/, `${tag}: 65537-byte Home.md with matching hash/digest refused`);

    // Unshadowed file() 1 MiB limit via linked target (never passed to docLinkTargets!): 1048576 PASS vs 1048577 REFUSE!
    const exact1mPath = join(repo, 'docs/exact-1m-target.md');
    const over1mPath = join(repo, 'docs/over-1m-target.md');
    try {
      const exact1mBuf = Buffer.alloc(1048576, 0x61);
      await writeFile(exact1mPath, exact1mBuf);
      const exact1mHome = '# Home\n\nSee [exact1m](../exact-1m-target.md).\n';
      const exact1mPages = { ...wikiContents, 'docs/wiki-source/Home.md': exact1mHome };
      const exact1mReports = buildCounterfactualReports(exact1mPages, [
        { source: 'docs/wiki-source/Home.md', target: '../exact-1m-target.md', status: 'local-valid', sha256: sha256Hex(exact1mBuf) },
      ]);
      await writeValidDocs(exact1mPages, null, makeManifest(exact1mPages, {}, exact1mReports));
      assert.equal((await inspectDocs(repo)).engineeringConsistency, true, `${tag}: exact 1048576-byte linked target passes file() size check`);

      const over1mBuf = Buffer.alloc(1048577, 0x61);
      await writeFile(over1mPath, over1mBuf);
      const over1mHome = '# Home\n\nSee [over1m](../over-1m-target.md).\n';
      const over1mPages = { ...wikiContents, 'docs/wiki-source/Home.md': over1mHome };
      const over1mReports = buildCounterfactualReports(over1mPages, [
        { source: 'docs/wiki-source/Home.md', target: '../over-1m-target.md', status: 'local-valid', sha256: sha256Hex(over1mBuf) },
      ]);
      await writeValidDocs(over1mPages, null, makeManifest(over1mPages, {}, over1mReports));
      await assert.rejects(() => inspectDocs(repo), /^Error: DOCS_STALE$/, `${tag}: 1048577-byte linked target refused directly by file() size check`);
    } finally {
      await rm(exact1mPath, { force: true });
      await rm(over1mPath, { force: true });
    }

    // 65537-byte padded valid docs-manifest.json throws DOCS_STALE at file() (whereas parseStrictJsonBytes would throw LIMIT_EXCEEDED)!
    await writeValidDocs();
    const rawManJson = JSON.stringify(makeManifest(wikiContents), null, 2);
    const paddedOver64kMan = rawManJson + ' '.repeat(65537 - Buffer.byteLength(rawManJson));
    assert.equal(Buffer.byteLength(paddedOver64kMan), 65537, `${tag}: paddedOver64kMan is 65537 bytes`);
    await writeFile(join(repo, 'docs/wiki-source/docs-manifest.json'), paddedOver64kMan);
    await assert.rejects(() => inspectDocs(repo), /^Error: DOCS_STALE$/, `${tag}: 65537-byte docs-manifest.json refused with DOCS_STALE by file()`);

    // Authored grammar & forbidden-claim refusals: keep valid links in Home.md so sha256 AND linkReportDigest match 100%!
    for (const [label, extraLine] of [
      ['fenced-backticks', '\n```\ncode\n```\n'],
      ['fenced-tildes', '\n~~~\ncode\n~~~\n'],
      ['html-tag', '\n<b>bold</b>\n'],
      ['ref-link-def', '\n[a]: ./Getting-Started.md\n'],
      ['ref-link-use', '\n[a][b]\n'],
      ['forbidden-claim-anonymous', '\nThis app is anonymous.\n'],
      ['forbidden-claim-audited', '\nWe provide audited custody.\n'],
      ['forbidden-claim-recovery', '\nGuaranteed guaranteed recovery.\n'],
    ]) {
      const badPages = { ...wikiContents, 'docs/wiki-source/Home.md': baseHome + extraLine };
      await writeValidDocs(badPages);
      await assert.rejects(() => inspectDocs(repo), /^Error: DOCS_STALE$/, `${tag} grammarCase=${label}: refused without digest shadowing`);
    }

    // Link target refusals: compute EXACT counterfactual linkReportDigest that validate.mjs would produce if each specific guard were deleted!
    const outsideDocPath = join(base, 'outside.md');
    const outsideDocText = '# Outside\n';
    await writeFile(outsideDocPath, outsideDocText);
    const inRepoAbsTarget = resolve(repo, 'docs/target-guide.md');
    assert.equal(inRepoAbsTarget.length <= 240, true, `${tag}: inRepoAbsTarget within 240-char link target bound`);

    for (const [label, badTarget, cfBuilder] of [
      ['https-space', 'https://example.invalid/bad url', () => ({ source: 'docs/wiki-source/Home.md', target: 'https://example.invalid/bad url', status: 'remote-unverified' })],
      ['https-ctrl', 'https://example.invalid/bad\u0007url', () => ({ source: 'docs/wiki-source/Home.md', target: 'https://example.invalid/bad\u0007url', status: 'remote-unverified' })],
      ['double-hash', './Home.md#home#extra', homeText => ({ source: 'docs/wiki-source/Home.md', target: './Home.md#home#extra', status: 'local-valid', sha256: sha256Hex(homeText) })],
      ['abs-in-repo', inRepoAbsTarget, () => ({ source: 'docs/wiki-source/Home.md', target: inRepoAbsTarget, status: 'local-valid', sha256: sha256Hex(repoFiles['docs/target-guide.md']) })],
      ['empty-anchor', './Home.md#', homeText => ({ source: 'docs/wiki-source/Home.md', target: './Home.md#', status: 'local-valid', sha256: sha256Hex(homeText) })],
      ['missing-anchor', '../target-guide.md#does-not-exist', () => ({ source: 'docs/wiki-source/Home.md', target: '../target-guide.md#does-not-exist', status: 'local-valid', sha256: sha256Hex(repoFiles['docs/target-guide.md']) })],
      ['http-link', 'http://example.invalid/', () => ({ source: 'docs/wiki-source/Home.md', target: 'http://example.invalid/', status: 'remote-unverified' })],
      ['percent-link', './Getting%20Started.md', homeText => ({ source: 'docs/wiki-source/Home.md', target: './Getting%20Started.md', status: 'local-valid', sha256: sha256Hex(homeText) })],
      ['backslash-link', '.\\Home.md', homeText => ({ source: 'docs/wiki-source/Home.md', target: '.\\Home.md', status: 'local-valid', sha256: sha256Hex(homeText) })],
      ['escape-root', '../../../outside.md', () => ({ source: 'docs/wiki-source/Home.md', target: '../../../outside.md', status: 'local-valid', sha256: sha256Hex(outsideDocText) })],
    ]) {
      const badHome = `# Home\n\nSee [x](${badTarget}).\n`;
      const badPages = { ...wikiContents, 'docs/wiki-source/Home.md': badHome };
      const cfReports = buildCounterfactualReports(badPages, [cfBuilder(badHome)]);
      await writeValidDocs(badPages, null, makeManifest(badPages, {}, cfReports));
      await assert.rejects(() => inspectDocs(repo), /^Error: DOCS_STALE$/, `${tag} linkCase=${label}: refused without digest shadowing`);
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

    // 3. CLI checks on self-contained full-history fixture repo & shallowDocs (never depends on live checkout depth)!
    const docsCliEntries = [
      'scripts/docs/validate.mjs',
      'scripts/docs/preflight.mjs',
      'scripts/docs/copy-source.mjs',
      'scripts/lib/is-main.mjs',
      'scripts/lib/tool-path.mjs',
      'packages/claims',
      'packages/schemas',
    ];
    await copyRepoEntries(repo, docsCliEntries);
    await symlink(resolve(ROOT, 'node_modules'), join(repo, 'node_modules'));
    await copyRepoEntries(shallowDocs, docsCliEntries);
    await symlink(resolve(ROOT, 'node_modules'), join(shallowDocs, 'node_modules'));

    const tsxImport = resolve(ROOT, 'scripts/test-support/register-tsx.mjs');
    const cliVal = spawnSync(process.execPath, ['--import', tsxImport, join(repo, 'scripts/docs/validate.mjs')], { cwd: repo, env: FIXED_GIT_ENV, encoding: 'utf8', timeout: 30000 });
    assert.equal(cliVal.status, 0, `${tag}: fixture docs/validate.mjs exits 0: ${cliVal.stderr}`);
    assert.equal(JSON.parse(cliVal.stdout).engineeringConsistency, true, `${tag}: fixture docs/validate.mjs reports engineeringConsistency true`);

    const cliValShallow = spawnSync(process.execPath, ['--import', tsxImport, join(shallowDocs, 'scripts/docs/validate.mjs')], { cwd: shallowDocs, env: FIXED_GIT_ENV, encoding: 'utf8', timeout: 30000 });
    assert.equal(cliValShallow.status, 1, `${tag}: shallowDocs docs/validate.mjs exits 1`);
    assert.deepEqual(
      JSON.parse(cliValShallow.stdout),
      { engineeringConsistency: false, code: 'DOCS_STALE', semanticApproval: false, published: false },
      `${tag}: shallowDocs docs/validate.mjs outputs fixed DOCS_STALE JSON`,
    );

    const cliPfOk = spawnSync(process.execPath, ['--import', tsxImport, join(repo, 'scripts/docs/preflight.mjs')], { cwd: repo, env: FIXED_GIT_ENV, encoding: 'utf8', timeout: 30000 });
    assert.equal(cliPfOk.status, 0, `${tag}: fixture docs/preflight.mjs exits 0: ${cliPfOk.stderr}`);
    assert.match(cliPfOk.stdout, /^Unsigned staging documentation bindings match /, `${tag}: fixture docs/preflight.mjs prints clean match message`);

    const cliPfBad = spawnSync(process.execPath, ['--import', tsxImport, join(repo, 'scripts/docs/preflight.mjs'), '--unknown-flag'], { cwd: repo, env: FIXED_GIT_ENV, encoding: 'utf8', timeout: 30000 });
    assert.equal(cliPfBad.status, 1, `${tag}: docs/preflight.mjs unknown flag exits 1`);
  });
});
