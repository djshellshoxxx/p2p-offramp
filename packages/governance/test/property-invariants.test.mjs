import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GOVERNANCE_LIMITS,
  governancePath,
  validateAuthorityDecision,
  validateProposal,
  evaluateCompatibility,
  ASSURANCE_LIMITS,
  validateRoleFacts,
  validateJurisdictionAssessment,
  validateJurisdictionMatrix,
  validateAttackCase,
  validateIncidentRecord,
  diffRoleFacts,
  buildAssuranceReviewPacket,
} from '../index.ts';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));
const utf8 = new TextEncoder();

const HEX = '0123456789abcdef';
const ID_FIRST = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const ID_TAIL = `${ID_FIRST}._:-`;

const DECISION_SCOPES = ['source', 'release', 'registry', 'incident'];
const DECISION_STATUSES = ['proposed', 'accepted', 'rejected', 'withdrawn', 'historical'];
const PROPOSAL_KINDS = ['wire', 'storage', 'escrow', 'crypto-profile', 'ui-only'];
const PROPOSAL_STATUSES = ['draft', 'review', 'accepted', 'rejected', 'implemented', 'retired', 'historical'];
const ROLES = ['publisher', 'host', 'relay-operator', 'matcher', 'liquidity-provider', 'payment-processor', 'courier', 'arbiter'];
const FACT_FIELDS = [
  'controlsSpendingKeys',
  'canRedirectEscrow',
  'canChangeExistingTerms',
  'handlesFiat',
  'holdsPhysicalCash',
  'receivesFees',
  'setsCounterpartyTerms',
  'selectsCounterparties',
];
const ACTIVITIES = ['software-publication', 'matching', 'liquidity', 'fiat-processing', 'custody', 'courier', 'arbitration'];
const REQ_CLASSES = ['financial-services', 'sanctions', 'consumer', 'privacy', 'cash-handling', 'tax-records'];
const ASSESS_STATUSES = ['unassessed', 'needs-review', 'approved-profile', 'unsupported'];
const ATTACK_STATUSES = ['specified', 'reproduced', 'mitigated', 'verified', 'not-applicable'];
const SEVERITIES = ['critical', 'high', 'medium', 'low'];
const INCIDENT_STATUSES = ['detected', 'triaged', 'contained', 'recovering', 'reviewed', 'closed'];

function randHex(rng, length) {
  let out = '';
  for (let i = 0; i < length; i++) out += HEX[Math.floor(rng() * 16)];
  return out;
}

function randId(rng, minLen = 2, maxLen = 18) {
  const len = randInt(rng, minLen, maxLen);
  let out = ID_FIRST[Math.floor(rng() * ID_FIRST.length)];
  for (let i = 1; i < len; i++) {
    let ch = ID_TAIL[Math.floor(rng() * ID_TAIL.length)];
    if (ch === '.' && out.endsWith('.')) ch = 'a';
    out += ch;
  }
  return out;
}

function randGovPath(rng, segs = randInt(rng, 1, 4)) {
  const parts = [];
  for (let i = 0; i < segs; i++) parts.push(`p${randHex(rng, randInt(rng, 2, 8))}`);
  return `${parts.join('/')}.md`;
}

function randUnique(rng, count, gen) {
  const set = new Set();
  let tries = 0;
  while (set.size < count && tries < count * 20 + 20) {
    tries++;
    set.add(gen());
  }
  return [...set];
}

function randIsoTimestamp(rng, baseMs = Date.UTC(2026, 0, 1)) {
  const offset = randInt(rng, 0, 365 * 86400) * 1000 + randInt(rng, 0, 999);
  const d = new Date(baseMs + offset);
  const form = randInt(rng, 0, 2);
  if (form === 0) return d.toISOString().slice(0, 10);
  if (form === 1) return `${d.toISOString().slice(0, 19)}Z`;
  return d.toISOString();
}

function randCleanText(rng, minLen = 2, maxLen = 48) {
  const chars = ['a', 'Z', '0', ' ', '-', '_', '.', 'é', '€'];
  const len = randInt(rng, minLen, maxLen);
  let out = 't';
  for (let i = 1; i < len; i++) out += pick(rng, chars);
  return out;
}

function assertDeepFrozen(value, ctx) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), true, `expected frozen (${ctx})`);
  for (const key of Reflect.ownKeys(value)) {
    assertDeepFrozen(value[key], `${ctx}.${String(key)}`);
  }
}

function assertCoreError(res, code, ctx) {
  assert.equal(res.ok, false, `expected failure ${code} (${ctx})`);
  assert.equal(res.error.code, code, `expected error.code=${code} (${ctx})`);
  assert.equal(Object.isFrozen(res.error), true, `expected frozen error (${ctx})`);
  assert.equal(res.error.retryable, false, `expected retryable=false (${ctx})`);
  assert.match(res.error.correlationId, /^[0-9a-f]{32}$/, `expected 32-hex correlationId (${ctx})`);
  assert.equal(res.error.messageKey, `core.error.${code.toLowerCase()}`, `expected messageKey (${ctx})`);
}

function makeDecision(rng, overrides = {}) {
  const status = overrides.status ?? pick(rng, DECISION_STATUSES);
  const base = {
    version: 1,
    decisionId: overrides.decisionId ?? randHex(rng, 32),
    scope: overrides.scope ?? pick(rng, DECISION_SCOPES),
    affectedCapability: overrides.affectedCapability ?? randId(rng),
    previousArtifactHash: Object.hasOwn(overrides, 'previousArtifactHash')
      ? overrides.previousArtifactHash
      : rng() < 0.4
        ? null
        : randHex(rng, 64),
    nextArtifactHash: Object.hasOwn(overrides, 'nextArtifactHash')
      ? overrides.nextArtifactHash
      : rng() < 0.4
        ? null
        : randHex(rng, 64),
    reviewers: overrides.reviewers ?? randUnique(rng, randInt(rng, 0, 4), () => randId(rng, 3, 12)),
    evidencePaths: overrides.evidencePaths ?? randUnique(rng, randInt(rng, 0, 4), () => randGovPath(rng)),
    status,
  };
  if (status === 'historical') base.supersededBy = overrides.supersededBy ?? randGovPath(rng);
  return base;
}

function makeProposal(rng, overrides = {}) {
  const status = overrides.status ?? pick(rng, PROPOSAL_STATUSES);
  const base = {
    version: 1,
    id: overrides.id ?? randId(rng),
    kind: overrides.kind ?? pick(rng, PROPOSAL_KINDS),
    priorVersion: overrides.priorVersion ?? randId(rng, 2, 10),
    proposedVersion: overrides.proposedVersion ?? randId(rng, 2, 10),
    affectedSpecs: overrides.affectedSpecs ?? randUnique(rng, randInt(rng, 0, 4), () => randGovPath(rng)),
    compatibleReaders: overrides.compatibleReaders ?? randUnique(rng, randInt(rng, 0, 4), () => randId(rng, 2, 10)),
    compatibleWriters: overrides.compatibleWriters ?? randUnique(rng, randInt(rng, 0, 4), () => randId(rng, 2, 10)),
    migrationId: Object.hasOwn(overrides, 'migrationId') ? overrides.migrationId : rng() < 0.5 ? null : randId(rng),
    recoveryArtifactHashes: overrides.recoveryArtifactHashes ?? randUnique(rng, randInt(rng, 0, 3), () => randHex(rng, 64)),
    threatImpactPath: overrides.threatImpactPath ?? randGovPath(rng),
    testEvidencePaths: overrides.testEvidencePaths ?? randUnique(rng, randInt(rng, 0, 3), () => randGovPath(rng)),
    status,
  };
  if (status === 'historical') base.supersededBy = overrides.supersededBy ?? randGovPath(rng);
  return base;
}

function makeRoleFacts(rng, overrides = {}) {
  const facts = {};
  for (const field of FACT_FIELDS) facts[field] = Object.hasOwn(overrides, field) ? overrides[field] : rng() < 0.5;
  return {
    version: 1,
    id: overrides.id ?? randId(rng, 3, 16),
    role: overrides.role ?? pick(rng, ROLES),
    ...facts,
    deploymentIds: overrides.deploymentIds ?? randUnique(rng, randInt(rng, 0, 3), () => randId(rng, 3, 12)),
    jurisdictionsClaimed: overrides.jurisdictionsClaimed ?? randUnique(rng, randInt(rng, 0, 3), () => randId(rng, 2, 8)),
    evidencePaths: overrides.evidencePaths ?? randUnique(rng, randInt(rng, 1, 4), () => randGovPath(rng)),
    revision: overrides.revision ?? randInt(rng, 0, 20),
  };
}

function makeSource(rng, idx = 0) {
  return {
    url: `https://authority.example/doc/${idx}/${randHex(rng, 8)}`,
    title: randCleanText(rng, 3, 30),
    retrievedAt: randIsoTimestamp(rng),
    effectiveDate: rng() < 0.5 ? null : randIsoTimestamp(rng),
    sourceDigest: randHex(rng, 64),
  };
}

function makeAssessment(rng, overrides = {}) {
  const status = overrides.status ?? pick(rng, ASSESS_STATUSES);
  const reviewedMs = Date.UTC(2026, 0, 1) + randInt(rng, 0, 180) * 86400_000;
  const deltaMs = randInt(rng, 1, 90 * 86400_000);
  const hasReview = status === 'approved-profile' || rng() < 0.65;
  const reviewedAt = Object.hasOwn(overrides, 'reviewedAt')
    ? overrides.reviewedAt
    : hasReview
      ? new Date(reviewedMs).toISOString()
      : null;
  const nextReviewAt = Object.hasOwn(overrides, 'nextReviewAt')
    ? overrides.nextReviewAt
    : status === 'approved-profile' || (hasReview && rng() < 0.75)
      ? new Date(reviewedMs + deltaMs).toISOString()
      : null;
  const sourceCount = status === 'approved-profile' ? randInt(rng, 1, 3) : randInt(rng, 0, 3);
  return {
    version: 1,
    jurisdiction: overrides.jurisdiction ?? randId(rng, 2, 8),
    roleAssessmentId: overrides.roleAssessmentId ?? randId(rng, 3, 14),
    activity: overrides.activity ?? pick(rng, ACTIVITIES),
    operationProfile: overrides.operationProfile ?? randId(rng, 3, 12),
    requirementClass: overrides.requirementClass ?? pick(rng, REQ_CLASSES),
    sources: overrides.sources ?? Array.from({ length: sourceCount }, (_, i) => makeSource(rng, i)),
    status,
    reviewer: Object.hasOwn(overrides, 'reviewer')
      ? overrides.reviewer
      : status === 'approved-profile' || rng() < 0.5
        ? randCleanText(rng, 3, 24)
        : null,
    rationalePath: Object.hasOwn(overrides, 'rationalePath')
      ? overrides.rationalePath
      : status === 'approved-profile' || rng() < 0.5
        ? randGovPath(rng)
        : null,
    reviewedAt,
    nextReviewAt,
  };
}

function makeAttack(rng, overrides = {}) {
  const status = overrides.status ?? pick(rng, ATTACK_STATUSES);
  const needsPaths = status === 'mitigated' || status === 'verified';
  return {
    id: overrides.id ?? randId(rng, 3, 16),
    capability: overrides.capability ?? randId(rng, 3, 12),
    preconditions: overrides.preconditions ?? randUnique(rng, randInt(rng, 0, 3), () => randCleanText(rng, 3, 30)),
    invariant: overrides.invariant ?? randCleanText(rng, 4, 40),
    fixturePaths: overrides.fixturePaths ?? randUnique(rng, needsPaths ? randInt(rng, 1, 3) : randInt(rng, 0, 3), () => randGovPath(rng)),
    evidencePaths: overrides.evidencePaths ?? randUnique(rng, needsPaths ? randInt(rng, 1, 3) : randInt(rng, 0, 3), () => randGovPath(rng)),
    status,
    rationale: overrides.rationale ?? randCleanText(rng, 4, 40),
  };
}

function makeIncident(rng, overrides = {}) {
  return {
    incidentId: overrides.incidentId ?? randHex(rng, 32),
    severity: overrides.severity ?? pick(rng, SEVERITIES),
    reportedAt: overrides.reportedAt ?? randIsoTimestamp(rng),
    affectedManifestDigests: overrides.affectedManifestDigests ?? randUnique(rng, randInt(rng, 0, 3), () => randHex(rng, 64)),
    affectedDeploymentIds: overrides.affectedDeploymentIds ?? randUnique(rng, randInt(rng, 0, 3), () => randId(rng, 3, 10)),
    impact: overrides.impact ?? randCleanText(rng, 4, 32),
    hypothesis: overrides.hypothesis ?? randCleanText(rng, 4, 32),
    containment: overrides.containment ?? randCleanText(rng, 4, 32),
    recovery: overrides.recovery ?? randCleanText(rng, 4, 32),
    reviewer: Object.hasOwn(overrides, 'reviewer') ? overrides.reviewer : rng() < 0.5 ? null : randCleanText(rng, 3, 24),
    status: overrides.status ?? pick(rng, INCIDENT_STATUSES),
    advisoryDigest: Object.hasOwn(overrides, 'advisoryDigest') ? overrides.advisoryDigest : rng() < 0.5 ? null : randHex(rng, 64),
  };
}

test('PBT: governancePath, validateAuthorityDecision, validateProposal, and evaluateCompatibility preserve exact bounds, historical biconditional, and compatibility oracle', () => {
  const seeds = [0x60710001, 0x60710002, 0x60710003, 0x60710004];
  const rationaleCounts = {
    EXACT_MATCH: 0,
    WRITER_UNSUPPORTED: 0,
    READER_UNSUPPORTED: 0,
    PROPOSAL_INACTIVE: 0,
  };

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    for (let i = 0; i < 60; i++) {
      const ctx = `seed=0x${seed.toString(16)} tag=gov-records iter=${i}`;

      // AuthorityDecision valid round-trip, deep freeze, idempotency, caller detachment.
      const decision = makeDecision(rng);
      const decSnap = structuredClone(decision);
      const decRes = validateAuthorityDecision(decision);
      assert.equal(decRes.ok, true, ctx);
      assertDeepFrozen(decRes, `${ctx} decision frozen`);
      assert.deepEqual(decRes.value, decSnap, `${ctx} decision parity`);
      decision.reviewers.push('mutated');
      assert.deepEqual(decRes.value, decSnap, `${ctx} decision detached`);
      const decIdem = validateAuthorityDecision(decRes.value);
      assert.equal(decIdem.ok, true, `${ctx} decision idem`);
      assert.deepEqual(decIdem.value, decRes.value, `${ctx} decision idem eq`);

      // Historical <-> supersededBy biconditional refusal.
      if (decSnap.status === 'historical') {
        const missingPtr = { ...decSnap };
        delete missingPtr.supersededBy;
        assertCoreError(validateAuthorityDecision(missingPtr), 'INVALID_INPUT', `${ctx} historical missing supersededBy`);
      } else {
        assertCoreError(
          validateAuthorityDecision({ ...decSnap, supersededBy: 'docs/index.md' }),
          'INVALID_INPUT',
          `${ctx} non-historical with supersededBy`,
        );
        assertCoreError(
          validateAuthorityDecision({ ...decSnap, supersededBy: undefined }),
          'INVALID_INPUT',
          `${ctx} non-historical own undefined supersededBy`,
        );
      }

      // ProtocolProposal & evaluateCompatibility oracle.
      const readers = ['r1', 'r2', 'r3'].filter(() => rng() < 0.55);
      const writers = ['w1', 'w2', 'w3'].filter(() => rng() < 0.55);
      const proposal = makeProposal(rng, { compatibleReaders: readers, compatibleWriters: writers });
      const propSnap = structuredClone(proposal);
      const propRes = validateProposal(proposal);
      assert.equal(propRes.ok, true, `${ctx} proposal`);
      assertDeepFrozen(propRes, `${ctx} proposal frozen`);
      assert.deepEqual(propRes.value, propSnap, `${ctx} proposal parity`);

      const reader = pick(rng, ['r1', 'r2', 'r3', 'r-other']);
      const writer = pick(rng, ['w1', 'w2', 'w3', 'w-other']);
      const compat = evaluateCompatibility(reader, writer, propSnap);
      assert.equal(compat.ok, true, `${ctx} compat`);
      assertDeepFrozen(compat, `${ctx} compat frozen`);

      // Independent reference compatibility oracle.
      const inactive = ['rejected', 'retired', 'historical'].includes(propSnap.status);
      const expectedRationale = inactive
        ? 'PROPOSAL_INACTIVE'
        : !readers.includes(reader)
          ? 'READER_UNSUPPORTED'
          : !writers.includes(writer)
            ? 'WRITER_UNSUPPORTED'
            : 'EXACT_MATCH';
      const expectedKind = expectedRationale === 'EXACT_MATCH'
        ? 'compatible'
        : expectedRationale === 'WRITER_UNSUPPORTED'
          ? 'read-only'
          : 'unsupported';

      assert.deepEqual(
        compat.value,
        {
          kind: expectedKind,
          rationale: expectedRationale,
          economicPreparationAllowed: false,
          authority: 'inert-record-only',
        },
        `${ctx} compat oracle`,
      );
      rationaleCounts[expectedRationale]++;
    }
  }

  for (const [k, count] of Object.entries(rationaleCounts)) {
    assert.ok(count >= 15, `tag=gov-compat-coverage ${k}=${count}`);
  }

  // Exact governancePath (512 vs 513), GOVERNANCE_LIMITS.entries (128 vs 129), version, id, and hostile getters.
  const ctxCap = 'seed=0x607100ff tag=gov-records-caps';
  assert.equal(Object.isFrozen(GOVERNANCE_LIMITS), true, `${ctxCap} limits frozen`);
  const path512 = `${'a'.repeat(255)}/${'b'.repeat(256)}`;
  const path513 = `${'a'.repeat(256)}/${'b'.repeat(256)}`;
  assert.equal(path512.length, 512, ctxCap);
  assert.equal(path513.length, 513, ctxCap);
  assert.equal(governancePath(path512), path512, `${ctxCap} path512`);
  assert.throws(() => governancePath(path513), err => err?.code === 'INVALID_INPUT', `${ctxCap} path513`);
  for (const badPath of ['', '/a', 'a/', 'a//b', '.', '..', 'a/./b', 'a/../b', 'a\\b', 'a b', 'é.md', null, 42]) {
    assert.throws(() => governancePath(badPath), err => err?.code === 'INVALID_INPUT', `${ctxCap} badPath=${String(badPath)}`);
  }

  const rngCap = mulberry32(0x607100ff);
  const baseDec = makeDecision(rngCap, { status: 'accepted' });
  assertCoreError(validateAuthorityDecision({ ...baseDec, version: 2 }), 'UNSUPPORTED_VERSION', `${ctxCap} dec version`);
  assertCoreError(validateAuthorityDecision({ ...baseDec, decisionId: 'A'.repeat(32) }), 'INVALID_INPUT', `${ctxCap} dec upper hex`);
  assertCoreError(validateAuthorityDecision({ ...baseDec, decisionId: 'a'.repeat(31) }), 'INVALID_INPUT', `${ctxCap} dec short hex`);
  assertCoreError(validateAuthorityDecision({ ...baseDec, affectedCapability: 'a..b' }), 'INVALID_INPUT', `${ctxCap} dec dotdot id`);
  assertCoreError(validateAuthorityDecision({ ...baseDec, affectedCapability: 'a'.repeat(65) }), 'INVALID_INPUT', `${ctxCap} dec id 65`);
  assert.equal(validateAuthorityDecision({ ...baseDec, affectedCapability: 'a'.repeat(64) }).ok, true, `${ctxCap} dec id 64`);

  const ids128 = Array.from({ length: 128 }, (_, i) => `rev-${i}`);
  const ids129 = Array.from({ length: 129 }, (_, i) => `rev-${i}`);
  assert.equal(validateAuthorityDecision({ ...baseDec, reviewers: ids128 }).ok, true, `${ctxCap} dec 128 ok`);
  assertCoreError(validateAuthorityDecision({ ...baseDec, reviewers: ids129 }), 'LIMIT_EXCEEDED', `${ctxCap} dec 129 limit`);
  assertCoreError(validateAuthorityDecision({ ...baseDec, reviewers: ['dup', 'dup'] }), 'INVALID_INPUT', `${ctxCap} dec dup`);

  const baseProp = makeProposal(rngCap, { status: 'accepted' });
  assertCoreError(validateProposal({ ...baseProp, version: 2 }), 'UNSUPPORTED_VERSION', `${ctxCap} prop version`);
  assertCoreError(validateProposal({ ...baseProp, compatibleReaders: ids129 }), 'LIMIT_EXCEEDED', `${ctxCap} prop 129 limit`);
  assertCoreError(validateProposal({ ...baseProp, status: 'historical' }), 'INVALID_INPUT', `${ctxCap} prop historical missing supersededBy`);
  assertCoreError(
    validateProposal({ ...baseProp, supersededBy: 'docs/index.md' }),
    'INVALID_INPUT',
    `${ctxCap} prop non-historical with supersededBy`,
  );
  assertCoreError(evaluateCompatibility('r1', 'w1', { ...baseProp, version: 2 }), 'UNSUPPORTED_VERSION', `${ctxCap} compat forwards version err`);
  assertCoreError(evaluateCompatibility('bad..id', 'w1', baseProp), 'INVALID_INPUT', `${ctxCap} compat bad reader`);
  assertCoreError(evaluateCompatibility('r1', 'bad..id', baseProp), 'INVALID_INPUT', `${ctxCap} compat bad writer`);

  // Hostile getters on decision & proposal trigger 0 invocations.
  let getterHits = 0;
  const hostileDec = { ...baseDec };
  Object.defineProperty(hostileDec, 'status', {
    enumerable: true,
    get() {
      getterHits++;
      return 'accepted';
    },
  });
  assertCoreError(validateAuthorityDecision(hostileDec), 'INVALID_INPUT', `${ctxCap} hostile decision status getter`);

  const hostileRevArr = [];
  Object.defineProperty(hostileRevArr, '0', {
    enumerable: true,
    get() {
      getterHits++;
      return 'rev-0';
    },
  });
  hostileRevArr.length = 1;
  assertCoreError(validateAuthorityDecision({ ...baseDec, reviewers: hostileRevArr }), 'INVALID_INPUT', `${ctxCap} hostile array getter`);
  assert.equal(getterHits, 0, `${ctxCap} zero getter invocations`);
});

test('PBT: assurance validators enforce exact ASSURANCE_LIMITS, canonical UTC dates, 90-day review window, https URLs, bidi/UTF-8 text caps, and hostile reflection', () => {
  const seeds = [0x60720001, 0x60720002, 0x60720003, 0x60720004];
  assert.equal(Object.isFrozen(ASSURANCE_LIMITS), true, 'tag=gov-assure-limits frozen');

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    for (let i = 0; i < 30; i++) {
      const ctx = `seed=0x${seed.toString(16)} tag=gov-assure-roundtrip iter=${i}`;

      const rf = makeRoleFacts(rng);
      const rfRes = validateRoleFacts(rf);
      assert.equal(rfRes.ok, true, `${ctx} roleFacts`);
      assertDeepFrozen(rfRes, `${ctx} roleFacts frozen`);
      assert.deepEqual(rfRes.value, rf, `${ctx} roleFacts eq`);

      const ja = makeAssessment(rng);
      const jaRes = validateJurisdictionAssessment(ja);
      assert.equal(jaRes.ok, true, `${ctx} assessment`);
      assertDeepFrozen(jaRes, `${ctx} assessment frozen`);
      assert.deepEqual(jaRes.value, ja, `${ctx} assessment eq`);

      const atk = makeAttack(rng);
      const atkRes = validateAttackCase(atk);
      assert.equal(atkRes.ok, true, `${ctx} attack`);
      assertDeepFrozen(atkRes, `${ctx} attack frozen`);
      assert.deepEqual(atkRes.value, atk, `${ctx} attack eq`);

      const inc = makeIncident(rng);
      const incRes = validateIncidentRecord(inc);
      assert.equal(incRes.ok, true, `${ctx} incident`);
      assertDeepFrozen(incRes, `${ctx} incident frozen`);
      assert.deepEqual(incRes.value, inc, `${ctx} incident eq`);
    }
  }

  // Exact boundaries across all assurance validators.
  const rng = mulberry32(0x607200ff);
  const ctx = 'seed=0x607200ff tag=gov-assure-bounds';

  // RoleFacts: empty evidencePaths refused, 64 ok vs 65 LIMIT_EXCEEDED, deploymentIds 32 vs 33, version 2 UNSUPPORTED_VERSION, negative revision.
  const baseRf = makeRoleFacts(rng);
  assertCoreError(validateRoleFacts({ ...baseRf, version: 2 }), 'UNSUPPORTED_VERSION', `${ctx} rf version`);
  assertCoreError(validateRoleFacts({ ...baseRf, evidencePaths: [] }), 'INVALID_INPUT', `${ctx} rf empty evidence`);
  assert.equal(
    validateRoleFacts({ ...baseRf, evidencePaths: Array.from({ length: 64 }, (_, i) => `e/${i}.md`) }).ok,
    true,
    `${ctx} rf 64 evidence`,
  );
  assertCoreError(
    validateRoleFacts({ ...baseRf, evidencePaths: Array.from({ length: 65 }, (_, i) => `e/${i}.md`) }),
    'LIMIT_EXCEEDED',
    `${ctx} rf 65 evidence`,
  );
  assert.equal(
    validateRoleFacts({ ...baseRf, deploymentIds: Array.from({ length: 32 }, (_, i) => `dep-${i}`) }).ok,
    true,
    `${ctx} rf 32 deps`,
  );
  assertCoreError(
    validateRoleFacts({ ...baseRf, deploymentIds: Array.from({ length: 33 }, (_, i) => `dep-${i}`) }),
    'LIMIT_EXCEEDED',
    `${ctx} rf 33 deps`,
  );
  assertCoreError(validateRoleFacts({ ...baseRf, revision: -1 }), 'INVALID_INPUT', `${ctx} rf neg rev`);
  assertCoreError(validateRoleFacts({ ...baseRf, revision: 1.5 }), 'INVALID_INPUT', `${ctx} rf float rev`);

  // JurisdictionAssessment: exact 90-day window (0ms refused, 1ms ok, 90d ok, 90d+1ms refused), approved-profile 5 required fields, canonical dates, https URLs, 32 vs 33 sources.
  const rev0 = '2026-01-01T00:00:00.000Z';
  const rev0Ms = Date.parse(rev0);
  const baseJa = makeAssessment(rng, {
    status: 'approved-profile',
    sources: [makeSource(rng, 1)],
    reviewer: 'Reviewer One',
    rationalePath: 'docs/rationale.md',
    reviewedAt: rev0,
    nextReviewAt: new Date(rev0Ms + 90 * 86400_000).toISOString(),
  });
  assert.equal(validateJurisdictionAssessment(baseJa).ok, true, `${ctx} ja exact 90d ok`);
  assert.equal(
    validateJurisdictionAssessment({ ...baseJa, nextReviewAt: new Date(rev0Ms + 1).toISOString() }).ok,
    true,
    `${ctx} ja +1ms ok`,
  );
  assertCoreError(
    validateJurisdictionAssessment({ ...baseJa, nextReviewAt: rev0 }),
    'INVALID_INPUT',
    `${ctx} ja 0ms delta refused`,
  );
  assertCoreError(
    validateJurisdictionAssessment({ ...baseJa, nextReviewAt: new Date(rev0Ms + 90 * 86400_000 + 1).toISOString() }),
    'INVALID_INPUT',
    `${ctx} ja 90d+1ms refused`,
  );
  assertCoreError(
    validateJurisdictionAssessment({ ...baseJa, status: 'needs-review', reviewedAt: null, nextReviewAt: '2026-02-01' }),
    'INVALID_INPUT',
    `${ctx} ja nextReviewAt without reviewedAt`,
  );

  // approved-profile requires all 5 fields.
  for (const drop of [
    { sources: [] },
    { reviewer: null },
    { rationalePath: null },
    { reviewedAt: null, nextReviewAt: null },
    { nextReviewAt: null },
  ]) {
    assertCoreError(
      validateJurisdictionAssessment({ ...baseJa, ...drop }),
      'INVALID_INPUT',
      `${ctx} approved-profile missing ${Object.keys(drop).join(',')}`,
    );
  }

  // Date canonicalization (leap day ok; non-leap/non-canonical refused).
  assert.equal(
    validateJurisdictionAssessment({ ...baseJa, reviewedAt: '2024-02-29', nextReviewAt: '2024-03-01' }).ok,
    true,
    `${ctx} leap date ok`,
  );
  for (const badDate of ['2023-02-29', '2026-04-31', '2026-01-01T00:00:00+00:00', '2026-01-01T00:00:00.0Z', '2026-1-01']) {
    assertCoreError(
      validateJurisdictionAssessment({ ...baseJa, status: 'unassessed', reviewedAt: badDate, nextReviewAt: null }),
      'INVALID_INPUT',
      `${ctx} badDate=${badDate}`,
    );
  }

  // Source URL hygiene: only https:, no credentials, no fragment, no duplicate URLs, exact 32 vs 33.
  for (const badUrl of [
    'http://authority.example/doc',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'https://user:pass@authority.example/doc',
    'https://authority.example/doc#frag',
    'not-a-url',
  ]) {
    assertCoreError(
      validateJurisdictionAssessment({ ...baseJa, sources: [{ ...makeSource(rng, 1), url: badUrl }] }),
      'INVALID_INPUT',
      `${ctx} badUrl=${badUrl}`,
    );
  }
  const sDup = makeSource(rng, 99);
  assertCoreError(
    validateJurisdictionAssessment({ ...baseJa, sources: [sDup, { ...sDup, title: 'Different title' }] }),
    'INVALID_INPUT',
    `${ctx} dup source url`,
  );
  assert.equal(
    validateJurisdictionAssessment({ ...baseJa, sources: Array.from({ length: 32 }, (_, i) => makeSource(rng, i)) }).ok,
    true,
    `${ctx} 32 sources ok`,
  );
  assertCoreError(
    validateJurisdictionAssessment({ ...baseJa, sources: Array.from({ length: 33 }, (_, i) => makeSource(rng, i)) }),
    'LIMIT_EXCEEDED',
    `${ctx} 33 sources limit`,
  );

  // Matrix exact 256 vs 257 and duplicate composite key.
  const mat256 = Array.from({ length: 256 }, (_, i) => ({
    ...baseJa,
    roleAssessmentId: `role-${i}`,
  }));
  const mat257 = [...mat256, { ...baseJa, roleAssessmentId: 'role-256' }];
  assert.equal(validateJurisdictionMatrix(mat256).ok, true, `${ctx} matrix 256 ok`);
  assertCoreError(validateJurisdictionMatrix(mat257), 'LIMIT_EXCEEDED', `${ctx} matrix 257 limit`);
  assertCoreError(validateJurisdictionMatrix([baseJa, { ...baseJa, status: 'needs-review' }]), 'INVALID_INPUT', `${ctx} matrix dup composite key`);

  // AttackCase mitigated/verified require non-empty fixturePaths AND evidencePaths; UTF-8 & bidi text hygiene.
  const baseAtk = makeAttack(rng, { status: 'verified', fixturePaths: ['f/1.mjs'], evidencePaths: ['e/1.md'] });
  assertCoreError(validateAttackCase({ ...baseAtk, fixturePaths: [] }), 'INVALID_INPUT', `${ctx} verified no fixtures`);
  assertCoreError(validateAttackCase({ ...baseAtk, evidencePaths: [] }), 'INVALID_INPUT', `${ctx} verified no evidence`);
  assertCoreError(validateAttackCase({ ...baseAtk, status: 'mitigated', fixturePaths: [] }), 'INVALID_INPUT', `${ctx} mitigated no fixtures`);
  assert.equal(validateAttackCase({ ...baseAtk, status: 'specified', fixturePaths: [], evidencePaths: [] }).ok, true, `${ctx} specified empty ok`);

  // Exact UTF-8 & ASCII N vs N+1 text byte caps (2048/2049, 512/513, 128/129), bidi override, control chars, whitespace-only.
  const text2048Utf8 = 'é'.repeat(1024); // 1024 chars, 2048 UTF-8 bytes
  const text2049Utf8 = `${text2048Utf8}a`; // 1025 chars, exact 2049 UTF-8 bytes
  assert.equal(utf8.encode(text2048Utf8).length, 2048, ctx);
  assert.equal(utf8.encode(text2049Utf8).length, 2049, ctx);
  assert.equal(validateAttackCase({ ...baseAtk, invariant: text2048Utf8 }).ok, true, `${ctx} utf8 2048 ok`);
  assertCoreError(validateAttackCase({ ...baseAtk, invariant: text2049Utf8 }), 'INVALID_INPUT', `${ctx} utf8 2049 refused`);
  assertCoreError(validateAttackCase({ ...baseAtk, invariant: 'a'.repeat(2049) }), 'INVALID_INPUT', `${ctx} ascii 2049 refused`);

  const title512Utf8 = 'é'.repeat(256); // 512 UTF-8 bytes
  const title513Utf8 = `${title512Utf8}a`; // exact 513 UTF-8 bytes
  const rev128Utf8 = 'é'.repeat(64); // 128 UTF-8 bytes
  const rev129Utf8 = `${rev128Utf8}a`; // exact 129 UTF-8 bytes
  assertCoreError(validateJurisdictionAssessment({ ...baseJa, version: 2 }), 'UNSUPPORTED_VERSION', `${ctx} ja version 2`);
  assert.equal(
    validateJurisdictionAssessment({ ...baseJa, sources: [{ ...makeSource(rng, 1), title: title512Utf8 }], reviewer: rev128Utf8 }).ok,
    true,
    `${ctx} title512 & reviewer128 ok`,
  );
  assertCoreError(
    validateJurisdictionAssessment({ ...baseJa, sources: [{ ...makeSource(rng, 1), title: title513Utf8 }] }),
    'INVALID_INPUT',
    `${ctx} title513 utf8 refused`,
  );
  assertCoreError(
    validateJurisdictionAssessment({ ...baseJa, reviewer: rev129Utf8 }),
    'INVALID_INPUT',
    `${ctx} reviewer129 utf8 refused`,
  );

  for (const badText of ['   ', 'has\u202ebidi', 'has\u2066isolate', 'has\u0007bell', 'has\u0085c1', 'lone\uD800surrogate']) {
    assertCoreError(validateAttackCase({ ...baseAtk, rationale: badText }), 'INVALID_INPUT', `${ctx} badText`);
  }

  // IncidentRecord exact 128 vs 129 digests, 32 vs 33 deployments, 32-hex incidentId.
  const baseInc = makeIncident(rng);
  assertCoreError(validateIncidentRecord({ ...baseInc, incidentId: 'a'.repeat(31) }), 'INVALID_INPUT', `${ctx} inc short id`);
  assert.equal(
    validateIncidentRecord({
      ...baseInc,
      affectedManifestDigests: Array.from({ length: 128 }, (_, i) => i.toString(16).padStart(64, '0')),
    }).ok,
    true,
    `${ctx} inc 128 digests`,
  );
  assertCoreError(
    validateIncidentRecord({
      ...baseInc,
      affectedManifestDigests: Array.from({ length: 129 }, (_, i) => i.toString(16).padStart(64, '0')),
    }),
    'LIMIT_EXCEEDED',
    `${ctx} inc 129 digests`,
  );
  assert.equal(
    validateIncidentRecord({
      ...baseInc,
      affectedDeploymentIds: Array.from({ length: 32 }, (_, i) => `dep-${i}`),
    }).ok,
    true,
    `${ctx} inc 32 deployments`,
  );
  assertCoreError(
    validateIncidentRecord({
      ...baseInc,
      affectedDeploymentIds: Array.from({ length: 33 }, (_, i) => `dep-${i}`),
    }),
    'LIMIT_EXCEEDED',
    `${ctx} inc 33 deployments`,
  );

  // Hostile getters & non-enumerable array elements across assurance validators: 0 getter calls!
  let getterHits = 0;
  const getterObj = { ...baseRf };
  Object.defineProperty(getterObj, 'role', {
    enumerable: true,
    get() {
      getterHits++;
      return 'publisher';
    },
  });
  assertCoreError(validateRoleFacts(getterObj), 'INVALID_INPUT', `${ctx} hostile roleFacts getter`);
  const nonEnumArr = [];
  Object.defineProperty(nonEnumArr, '0', { value: 'e/0.md', enumerable: false });
  nonEnumArr.length = 1;
  assertCoreError(validateRoleFacts({ ...baseRf, evidencePaths: nonEnumArr }), 'INVALID_INPUT', `${ctx} non-enumerable elem`);
  assert.equal(getterHits, 0, `${ctx} zero getter invocations`);
});

test('PBT: diffRoleFacts and buildAssuranceReviewPacket preserve field-diff parity, freshness windows, referential integrity, and non-authority flags', () => {
  const seeds = [0x60730001, 0x60730002, 0x60730003, 0x60730004];
  const diffFields = ['role', ...FACT_FIELDS, 'deploymentIds', 'jurisdictionsClaimed', 'evidencePaths'];
  let freshnessCounts = { missing: 0, stale: 0, 'within-claimed-window': 0 };
  let unassessedPacketHits = 0;
  let factsRecordedPacketHits = 0;

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    for (let i = 0; i < 30; i++) {
      const ctx = `seed=0x${seed.toString(16)} tag=gov-diff-packet iter=${i}`;

      // diffRoleFacts exact changedFields oracle.
      const prev = makeRoleFacts(rng, { id: `role-${i}`, revision: randInt(rng, 0, 10) });
      const next = makeRoleFacts(rng, { id: prev.id, revision: prev.revision + randInt(rng, 1, 5) });
      const diffRes = diffRoleFacts(prev, next);
      assert.equal(diffRes.ok, true, `${ctx} diff ok`);
      assertDeepFrozen(diffRes, `${ctx} diff frozen`);
      const expectedChanged = diffFields.filter(k => JSON.stringify(prev[k]) !== JSON.stringify(next[k]));
      assert.deepEqual(
        diffRes.value,
        {
          id: prev.id,
          previousRevision: prev.revision,
          nextRevision: next.revision,
          changedFields: expectedChanged,
          requiresAssessmentReview: true,
          invalidatesAssessmentBindings: true,
          legalAuthorization: false,
        },
        `${ctx} diff oracle`,
      );

      // Equal/lower revision or mismatched id refused.
      assertCoreError(diffRoleFacts(prev, { ...next, revision: prev.revision }), 'INVALID_INPUT', `${ctx} diff equal rev`);
      assertCoreError(diffRoleFacts(prev, { ...next, id: `${prev.id}-other` }), 'INVALID_INPUT', `${ctx} diff id mismatch`);

      // buildAssuranceReviewPacket randomized projection.
      const roleCount = i % 10 === 0 ? 0 : randInt(rng, 1, 6);
      const roles = Array.from({ length: roleCount }, (_, ri) => makeRoleFacts(rng, { id: `r-${i}-${ri}` }));
      const assessments = [];
      const seenKeys = new Set();
      const targetAssess = roleCount === 0 ? 0 : randInt(rng, 0, 10);
      for (let ai = 0; ai < targetAssess; ai++) {
        const chosenRole = pick(rng, roles);
        const a = makeAssessment(rng, { roleAssessmentId: chosenRole.id });
        const key = JSON.stringify([a.roleAssessmentId, a.jurisdiction, a.activity, a.operationProfile, a.requirementClass]);
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          assessments.push(a);
        }
      }
      const attacks = Array.from({ length: randInt(rng, 0, 4) }, (_, k) => makeAttack(rng, { id: `atk-${i}-${k}` }));
      const incidents = Array.from({ length: randInt(rng, 0, 4) }, (_, k) =>
        makeIncident(rng, { incidentId: (i * 100 + k).toString(16).padStart(32, '0') }),
      );
      const asOf = randIsoTimestamp(rng, Date.UTC(2025, 11, 1));
      const packetRes = buildAssuranceReviewPacket({ roles, assessments, attacks, incidents, asOf });
      assert.equal(packetRes.ok, true, `${ctx} packet ok`);
      assertDeepFrozen(packetRes, `${ctx} packet frozen`);

      const p = packetRes.value;
      assert.equal(p.recordOnly, true, `${ctx} recordOnly`);
      assert.equal(p.legalAuthorization, false, `${ctx} legalAuthorization`);
      assert.equal(p.releaseAuthorization, false, `${ctx} releaseAuthorization`);
      assert.equal(p.custodyAuthorization, false, `${ctx} custodyAuthorization`);
      assert.equal(p.evidenceIntegrityVerified, false, `${ctx} evidenceIntegrityVerified`);
      assert.equal(p.intakeState, roleCount === 0 ? 'unassessed' : 'facts-recorded', `${ctx} intakeState`);
      assert.equal(p.asOf, asOf, `${ctx} asOf`);
      assert.equal(p.roleCount, roles.length, `${ctx} roleCount`);
      assert.equal(p.attackCount, attacks.length, `${ctx} attackCount`);
      assert.equal(p.incidentCount, incidents.length, `${ctx} incidentCount`);

      if (roleCount === 0) unassessedPacketHits++;
      else factsRecordedPacketHits++;

      assert.deepEqual(
        p.jurisdictions,
        roles.map(role => ({
          roleAssessmentId: role.id,
          roleRevision: role.revision,
          state: assessments.some(a => a.roleAssessmentId === role.id) ? 'claims-only' : 'unassessed',
        })),
        `${ctx} jurisdictions projection`,
      );

      const asOfMs = Date.parse(asOf);
      const expectedClaims = assessments.map(a => {
        const freshness =
          a.reviewedAt === null || a.nextReviewAt === null
            ? 'missing'
            : asOfMs < Date.parse(a.reviewedAt) || asOfMs >= Date.parse(a.nextReviewAt)
              ? 'stale'
              : 'within-claimed-window';
        freshnessCounts[freshness]++;
        return {
          roleAssessmentId: a.roleAssessmentId,
          jurisdiction: a.jurisdiction,
          activity: a.activity,
          operationProfile: a.operationProfile,
          requirementClass: a.requirementClass,
          statusClaim: a.status,
          reviewFreshness: freshness,
        };
      });
      assert.deepEqual(p.assessmentClaims, expectedClaims, `${ctx} assessmentClaims`);
    }
  }

  assert.ok(unassessedPacketHits >= 8, `tag=gov-packet-cov unassessed=${unassessedPacketHits}`);
  assert.ok(factsRecordedPacketHits >= 80, `tag=gov-packet-cov recorded=${factsRecordedPacketHits}`);
  assert.ok(freshnessCounts.missing >= 20, `tag=gov-packet-cov missing=${freshnessCounts.missing}`);
  assert.ok(freshnessCounts.stale >= 20, `tag=gov-packet-cov stale=${freshnessCounts.stale}`);
  assert.ok(freshnessCounts['within-claimed-window'] >= 15, `tag=gov-packet-cov fresh=${freshnessCounts['within-claimed-window']}`);

  // Exact freshness boundaries (reviewedAt - 1ms -> stale, reviewedAt -> fresh, nextReviewAt - 1ms -> fresh, nextReviewAt -> stale)
  // plus orphan roleAssessmentId refusal and 128 vs 129 cap enforcement.
  const ctxEdge = 'seed=0x607300ff tag=gov-packet-edges';
  const rngEdge = mulberry32(0x607300ff);
  const role = makeRoleFacts(rngEdge, { id: 'role-edge' });
  const rStart = Date.UTC(2026, 3, 1, 12, 0, 0, 0);
  const rEnd = rStart + 30 * 86400_000;
  const assess = makeAssessment(rngEdge, {
    roleAssessmentId: 'role-edge',
    status: 'approved-profile',
    sources: [makeSource(rngEdge, 0)],
    reviewer: 'Alice',
    rationalePath: 'docs/r.md',
    reviewedAt: new Date(rStart).toISOString(),
    nextReviewAt: new Date(rEnd).toISOString(),
  });
  for (const [ts, expected] of [
    [rStart - 1, 'stale'],
    [rStart, 'within-claimed-window'],
    [rEnd - 1, 'within-claimed-window'],
    [rEnd, 'stale'],
  ]) {
    const res = buildAssuranceReviewPacket({
      roles: [role],
      assessments: [assess],
      attacks: [],
      incidents: [],
      asOf: new Date(ts).toISOString(),
    });
    assert.equal(res.ok, true, `${ctxEdge} ts=${ts}`);
    assert.equal(res.value.assessmentClaims[0].reviewFreshness, expected, `${ctxEdge} boundary ts=${ts}`);
  }

  // Referential integrity: orphan roleAssessmentId refused.
  assertCoreError(
    buildAssuranceReviewPacket({
      roles: [role],
      assessments: [{ ...assess, roleAssessmentId: 'unknown-role' }],
      attacks: [],
      incidents: [],
      asOf: '2026-04-10',
    }),
    'INVALID_INPUT',
    `${ctxEdge} orphan assessment`,
  );

  // Exact 128 vs 129 roles cap.
  const roles128 = Array.from({ length: 128 }, (_, i) => makeRoleFacts(rngEdge, { id: `cap-role-${i}` }));
  const roles129 = [...roles128, makeRoleFacts(rngEdge, { id: 'cap-role-128' })];
  assert.equal(
    buildAssuranceReviewPacket({ roles: roles128, assessments: [], attacks: [], incidents: [], asOf: '2026-04-10' }).ok,
    true,
    `${ctxEdge} 128 roles ok`,
  );
  assertCoreError(
    buildAssuranceReviewPacket({ roles: roles129, assessments: [], attacks: [], incidents: [], asOf: '2026-04-10' }),
    'LIMIT_EXCEEDED',
    `${ctxEdge} 129 roles limit`,
  );
});
