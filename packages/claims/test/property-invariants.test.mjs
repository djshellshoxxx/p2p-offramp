import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLAIM_CATALOG,
  CLAIM_COPY_BINDINGS,
  claimCopyText,
  projectClaimsRegister,
  parsePrivacyClaim,
  parseClaimsBytes,
  safeClaimPath,
  claimFor,
  canDisplayTestedClaim,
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

const ID_FIRST = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const ID_REST = `${ID_FIRST}._-`;
const HEX = '0123456789abcdef';
const STATUSES = ['proposed', 'tested-scoped', 'unsupported', 'withdrawn'];
const utf8 = new TextEncoder();

function randId(rng, minLen = 1, maxLen = 18) {
  const len = randInt(rng, minLen, maxLen);
  let out = ID_FIRST[Math.floor(rng() * ID_FIRST.length)];
  for (let i = 1; i < len; i++) out += ID_REST[Math.floor(rng() * ID_REST.length)];
  return out;
}

function randHex(rng, length) {
  let out = '';
  for (let i = 0; i < length; i++) out += HEX[Math.floor(rng() * 16)];
  return out;
}

function randSafePath(rng, segments = randInt(rng, 1, 4)) {
  const parts = [];
  for (let i = 0; i < segments; i++) parts.push(randId(rng, 2, 14));
  return parts.join('/');
}

function randDate(rng) {
  const year = randInt(rng, 2020, 2030);
  const month = randInt(rng, 1, 12);
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const day = randInt(rng, 1, maxDay);
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function randSafeText(rng, minLen = 1, maxLen = 80) {
  const alphabet = ['a', 'Z', '0', ' ', '-', '_', '.', '\t', '\n', '\r', 'é', '€', '😀'];
  const len = randInt(rng, minLen, maxLen);
  let out = '';
  for (let i = 0; i < len; i++) {
    const ch = pick(rng, alphabet);
    if (utf8.encode(out + ch).length > 512) break;
    out += ch;
  }
  return out.length ? out : 'ok';
}

function randUniqueList(rng, count, gen) {
  const set = new Set();
  let attempts = 0;
  while (set.size < count && attempts < count * 20 + 20) {
    attempts++;
    set.add(gen());
  }
  return [...set];
}

function makeClaim(rng, overrides = {}) {
  const status = overrides.status ?? pick(rng, STATUSES);
  const reviewedAt = Object.hasOwn(overrides, 'reviewedAt')
    ? overrides.reviewedAt
    : status === 'tested-scoped'
      ? randDate(rng)
      : rng() < 0.5
        ? null
        : randDate(rng);
  return {
    version: 1,
    id: overrides.id ?? randId(rng, 3, 20),
    capability: overrides.capability ?? randId(rng, 3, 20),
    exactCopy: overrides.exactCopy ?? randSafeText(rng, 1, 64),
    preconditions: overrides.preconditions ?? randUniqueList(rng, randInt(rng, 0, 4), () => randSafeText(rng, 1, 32)),
    exclusions: overrides.exclusions ?? randUniqueList(rng, randInt(rng, 0, 4), () => randSafeText(rng, 1, 32)),
    evidencePaths: overrides.evidencePaths ?? randUniqueList(rng, randInt(rng, 0, 4), () => randSafePath(rng)),
    status,
    reviewedAt,
  };
}

function assertDeepFrozen(value, ctx) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), true, `expected frozen object (${ctx})`);
  for (const key of Reflect.ownKeys(value)) {
    assertDeepFrozen(value[key], `${ctx}.${String(key)}`);
  }
}

function assertThrowsClaimUnsupported(fn, ctx) {
  assert.throws(
    fn,
    err => err instanceof Error && err.message === 'CLAIM_UNSUPPORTED',
    `expected CLAIM_UNSUPPORTED (${ctx})`,
  );
}

test('PBT: safeClaimPath, parsePrivacyClaim, parseClaimsBytes, and projectClaimsRegister enforce exact bounds, calendar dates, UTF-8 byte caps, and hostile reflection guards', () => {
  const seeds = [0x4c1a0001, 0x4c1a0002, 0x4c1a0003, 0x4c1a0004];

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    for (let i = 0; i < 40; i++) {
      const ctx = `seed=0x${seed.toString(16)} tag=claims-roundtrip iter=${i}`;
      const path = randSafePath(rng);
      assert.equal(safeClaimPath(path), path, ctx);

      const input = makeClaim(rng);
      const originalSnapshot = structuredClone(input);
      const parsed = parsePrivacyClaim(input);
      assert.deepEqual(parsed, originalSnapshot, ctx);
      assertDeepFrozen(parsed, ctx);

      // Caller mutation detachment: mutating input arrays cannot affect parsed output.
      input.preconditions.push('mutated');
      input.exclusions.push('mutated');
      input.evidencePaths.push('mutated/path');
      assert.deepEqual(parsed, originalSnapshot, `${ctx} detached`);

      // Idempotency.
      assert.deepEqual(parsePrivacyClaim(parsed), parsed, `${ctx} idempotent`);

      // Null-prototype object accepted equally.
      const nullProto = Object.assign(Object.create(null), originalSnapshot);
      assert.deepEqual(parsePrivacyClaim(nullProto), parsed, `${ctx} null-proto`);

      // projectClaimsRegister preserves exact editorial view without reviewer/release authority.
      const digest = randHex(rng, 64);
      const projected = projectClaimsRegister(parsed, digest);
      assertDeepFrozen(projected, `${ctx} projected`);
      assert.deepEqual(
        projected,
        {
          claimId: parsed.id,
          text: parsed.exactCopy,
          scope: parsed.preconditions,
          evidenceDigest: digest,
          limitations: parsed.exclusions,
          reviewer: null,
          approvedRelease: null,
        },
        `${ctx} projection`,
      );
    }

    // parseClaimsBytes multi-claim randomized round-trip.
    for (let b = 0; b < 10; b++) {
      const ctx = `seed=0x${seed.toString(16)} tag=claims-bytes iter=${b}`;
      const count = randInt(rng, 0, 12);
      const claims = [];
      for (let j = 0; j < count; j++) {
        claims.push(makeClaim(rng, { id: `claim-${b}-${j}`, capability: `cap-${b}-${j}` }));
      }
      const bytes = utf8.encode(JSON.stringify({ version: 1, claims }));
      const decoded = parseClaimsBytes(bytes);
      assertDeepFrozen(decoded, ctx);
      assert.deepEqual(decoded, claims, ctx);
    }
  }

  // Exact safeClaimPath length & segment boundaries (240 vs 241; segment 64 vs 65).
  const ctxPath = 'seed=0x4c1a00ff tag=claims-path-bounds';
  const seg64 = 'a'.repeat(64);
  const seg65 = 'a'.repeat(65);
  assert.equal(safeClaimPath(seg64), seg64, `${ctxPath} seg64`);
  assertThrowsClaimUnsupported(() => safeClaimPath(seg65), `${ctxPath} seg65`);

  const path240 = `${'a'.repeat(60)}/${'b'.repeat(60)}/${'c'.repeat(60)}/${'d'.repeat(57)}`;
  assert.equal(path240.length, 240, ctxPath);
  assert.equal(safeClaimPath(path240), path240, `${ctxPath} len240`);
  const path241 = `${path240}e`;
  assert.equal(path241.length, 241, ctxPath);
  assertThrowsClaimUnsupported(() => safeClaimPath(path241), `${ctxPath} len241`);

  for (const badPath of [
    '',
    '.',
    '..',
    'a/./b',
    'a/../b',
    '/a/b',
    'a/b/',
    'a//b',
    'a\\b',
    '-leading/ok',
    '.hidden/ok',
    '_under/ok',
    'a/b c',
    'a/b\u0000c',
    123,
    null,
    undefined,
  ]) {
    assertThrowsClaimUnsupported(() => safeClaimPath(badPath), `${ctxPath} bad=${JSON.stringify(badPath)}`);
  }

  // Exact UTF-8 byte cap (512 vs 513), control chars, lone surrogates, calendar dates, list caps (32 vs 33).
  const baseClaim = {
    version: 1,
    id: 'vault-claim',
    capability: 'vault-cap',
    exactCopy: 'valid copy',
    preconditions: [],
    exclusions: [],
    evidencePaths: [],
    status: 'proposed',
    reviewedAt: null,
  };
  const ctxBounds = 'seed=0x4c1a00ff tag=claims-field-bounds';

  // ASCII 512 vs 513 and UTF-8 multi-byte 512 (256 * 2-byte 'é') vs 514 (257 * 'é', JS length 257 <= 512!).
  assert.equal(parsePrivacyClaim({ ...baseClaim, exactCopy: 'x'.repeat(512) }).exactCopy.length, 512, `${ctxBounds} ascii512`);
  assertThrowsClaimUnsupported(() => parsePrivacyClaim({ ...baseClaim, exactCopy: 'x'.repeat(513) }), `${ctxBounds} ascii513`);
  const utf8Exact512 = 'é'.repeat(256);
  assert.equal(utf8.encode(utf8Exact512).length, 512, ctxBounds);
  assert.equal(parsePrivacyClaim({ ...baseClaim, exactCopy: utf8Exact512 }).exactCopy, utf8Exact512, `${ctxBounds} utf8-512`);
  const utf8Exact513 = `${utf8Exact512}a`;
  assert.equal(utf8Exact513.length, 257, ctxBounds);
  assert.equal(utf8.encode(utf8Exact513).length, 513, ctxBounds);
  assertThrowsClaimUnsupported(() => parsePrivacyClaim({ ...baseClaim, exactCopy: utf8Exact513 }), `${ctxBounds} utf8-513`);

  // Allowed whitespace controls (\t, \n, \r) vs refused controls & lone surrogates.
  assert.equal(parsePrivacyClaim({ ...baseClaim, exactCopy: 'a\tb\nc\rd😀' }).exactCopy, 'a\tb\nc\rd😀', `${ctxBounds} safe-ws-emoji`);
  for (const badCopy of ['', 'a\u0000b', 'a\u0008b', 'a\u000bb', 'a\u000cb', 'a\u000eb', 'a\u001fb', 'a\uD800b', 'a\uDC00b']) {
    assertThrowsClaimUnsupported(() => parsePrivacyClaim({ ...baseClaim, exactCopy: badCopy }), `${ctxBounds} badCopy`);
  }

  // Exact calendar date boundaries (leap year accepted; non-leap/overflow refused).
  assert.equal(parsePrivacyClaim({ ...baseClaim, reviewedAt: '2024-02-29' }).reviewedAt, '2024-02-29', `${ctxBounds} leap-ok`);
  for (const badDate of ['2023-02-29', '2026-02-30', '2026-04-31', '2026-13-01', '2026-00-10', '2026-1-01', '2026-01-01T00:00:00Z', '']) {
    assertThrowsClaimUnsupported(() => parsePrivacyClaim({ ...baseClaim, reviewedAt: badDate }), `${ctxBounds} badDate=${badDate}`);
  }

  // Exact list bounds: 32 unique vs 33 vs duplicate vs sparse vs extra own prop vs subclassed array.
  const list32 = Array.from({ length: 32 }, (_, i) => `item-${i}`);
  const list33 = Array.from({ length: 33 }, (_, i) => `item-${i}`);
  assert.equal(parsePrivacyClaim({ ...baseClaim, preconditions: list32 }).preconditions.length, 32, `${ctxBounds} list32`);
  assertThrowsClaimUnsupported(() => parsePrivacyClaim({ ...baseClaim, preconditions: list33 }), `${ctxBounds} list33`);
  assertThrowsClaimUnsupported(() => parsePrivacyClaim({ ...baseClaim, preconditions: ['dup', 'dup'] }), `${ctxBounds} list-dup`);

  const sparse = new Array(2);
  sparse[0] = 'only-zero';
  assertThrowsClaimUnsupported(() => parsePrivacyClaim({ ...baseClaim, preconditions: sparse }), `${ctxBounds} list-sparse`);

  const taggedArr = ['ok'];
  taggedArr.extra = 'bad';
  assertThrowsClaimUnsupported(() => parsePrivacyClaim({ ...baseClaim, preconditions: taggedArr }), `${ctxBounds} list-extra-prop`);

  class SubArray extends Array {}
  const subArr = new SubArray('ok');
  assertThrowsClaimUnsupported(() => parsePrivacyClaim({ ...baseClaim, preconditions: subArr }), `${ctxBounds} list-subclass`);

  // Hostile reflection on parsePrivacyClaim: getters never invoked, symbols/extra/proto/proxies refused.
  let getterHits = 0;
  const getterClaim = { ...baseClaim };
  Object.defineProperty(getterClaim, 'exactCopy', {
    enumerable: true,
    get() {
      getterHits++;
      return 'trapped';
    },
  });
  assertThrowsClaimUnsupported(() => parsePrivacyClaim(getterClaim), `${ctxBounds} getter-field`);

  const getterArr = [];
  Object.defineProperty(getterArr, '0', {
    enumerable: true,
    get() {
      getterHits++;
      return 'trapped';
    },
  });
  getterArr.length = 1;
  assertThrowsClaimUnsupported(() => parsePrivacyClaim({ ...baseClaim, preconditions: getterArr }), `${ctxBounds} getter-array-elem`);
  assert.equal(getterHits, 0, `${ctxBounds} zero getter invocations`);

  class ClaimClass {
    constructor() {
      Object.assign(this, baseClaim);
    }
  }
  assertThrowsClaimUnsupported(() => parsePrivacyClaim(new ClaimClass()), `${ctxBounds} custom-proto`);
  assertThrowsClaimUnsupported(() => parsePrivacyClaim({ ...baseClaim, [Symbol('s')]: 1 }), `${ctxBounds} symbol-key`);
  assertThrowsClaimUnsupported(() => parsePrivacyClaim({ ...baseClaim, extra: true }), `${ctxBounds} extra-key`);
  assertThrowsClaimUnsupported(() => parsePrivacyClaim({ ...baseClaim, version: 2 }), `${ctxBounds} version-2`);
  const throwingProxy = new Proxy({}, { getPrototypeOf() { throw new Error('SECRET_PROXY'); } });
  assertThrowsClaimUnsupported(() => parsePrivacyClaim(throwingProxy), `${ctxBounds} throwing-proxy`);

  // parseClaimsBytes exact 64 vs 65 claims, duplicate id/capability, and exact 65536 vs 65537 byte boundary.
  const claims64 = Array.from({ length: 64 }, (_, i) => ({ ...baseClaim, id: `c-${i}`, capability: `cap-${i}` }));
  const claims65 = Array.from({ length: 65 }, (_, i) => ({ ...baseClaim, id: `c-${i}`, capability: `cap-${i}` }));
  assert.equal(parseClaimsBytes(utf8.encode(JSON.stringify({ version: 1, claims: claims64 }))).length, 64, `${ctxBounds} claims64`);
  assertThrowsClaimUnsupported(() => parseClaimsBytes(utf8.encode(JSON.stringify({ version: 1, claims: claims65 }))), `${ctxBounds} claims65`);

  const dupIdClaims = [{ ...baseClaim, id: 'same', capability: 'cap-a' }, { ...baseClaim, id: 'same', capability: 'cap-b' }];
  const dupCapClaims = [{ ...baseClaim, id: 'id-a', capability: 'same' }, { ...baseClaim, id: 'id-b', capability: 'same' }];
  assertThrowsClaimUnsupported(() => parseClaimsBytes(utf8.encode(JSON.stringify({ version: 1, claims: dupIdClaims }))), `${ctxBounds} dup-id`);
  assertThrowsClaimUnsupported(() => parseClaimsBytes(utf8.encode(JSON.stringify({ version: 1, claims: dupCapClaims }))), `${ctxBounds} dup-cap`);

  // Exact 65536 vs 65537 bytes via whitespace padding around valid JSON.
  const compactJson = JSON.stringify({ version: 1, claims: [baseClaim] });
  const exact65536 = utf8.encode(compactJson + ' '.repeat(65536 - utf8.encode(compactJson).length));
  const over65537 = utf8.encode(compactJson + ' '.repeat(65537 - utf8.encode(compactJson).length));
  assert.equal(exact65536.length, 65536, ctxBounds);
  assert.equal(over65537.length, 65537, ctxBounds);
  assert.equal(parseClaimsBytes(exact65536).length, 1, `${ctxBounds} bytes65536`);
  assertThrowsClaimUnsupported(() => parseClaimsBytes(over65537), `${ctxBounds} bytes65537`);

  // Duplicate JSON key refused via strict JSON bytes parser.
  const dupJsonKey = utf8.encode('{"version":1,"version":1,"claims":[]}');
  assertThrowsClaimUnsupported(() => parseClaimsBytes(dupJsonKey), `${ctxBounds} dup-json-key`);

  // projectClaimsRegister digest bounds.
  for (const badDigest of ['a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), '', null, 123]) {
    assertThrowsClaimUnsupported(() => projectClaimsRegister(baseClaim, badDigest), `${ctxBounds} badDigest=${String(badDigest)}`);
  }
});

test('PBT: canDisplayTestedClaim and claimFor fail closed across randomized trust, freshness, scope, and TOCTOU revocation matrices', () => {
  const seeds = [0x4c1b0001, 0x4c1b0002, 0x4c1b0003, 0x4c1b0004];
  let allowedHits = 0;
  let downgradedHits = 0;
  let nonTestedPassThroughHits = 0;
  let toctouRevokeHits = 0;
  let stalePathBlockHits = 0;
  let staleClaimBlockHits = 0;

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    for (let iter = 0; iter < 60; iter++) {
      const ctx = `seed=0x${seed.toString(16)} tag=claims-trust-matrix iter=${iter}`;
      const status = rng() < 0.72 ? 'tested-scoped' : pick(rng, ['proposed', 'unsupported', 'withdrawn']);
      const reviewedAt = status === 'tested-scoped'
        ? (rng() < 0.85 ? randDate(rng) : null)
        : (rng() < 0.5 ? null : randDate(rng));
      const evidenceCount = status === 'tested-scoped' ? (rng() < 0.85 ? randInt(rng, 1, 3) : 0) : randInt(rng, 0, 2);
      const evidencePaths = randUniqueList(rng, evidenceCount, () => randSafePath(rng, 2));
      const claim = makeClaim(rng, {
        id: `claim-${iter}`,
        capability: `cap-${iter}`,
        status,
        reviewedAt,
        evidencePaths,
      });

      const coverage = rng() < 0.85 ? 'matched' : 'unknown';
      const commitValid = rng() < 0.9;
      const digestValid = rng() < 0.9;
      const profileValid = rng() < 0.9;
      const scope = {
        sourceCommit: commitValid ? randHex(rng, 40) : randHex(rng, 39),
        evidenceDigest: digestValid ? randHex(rng, 64) : 'Z'.repeat(64),
        runtimeProfile: profileValid ? randId(rng, 2, 12) : '-invalid',
        coverage,
      };

      const stalePathHit = evidencePaths.length > 0 && rng() < 0.18;
      const staleClaimHit = rng() < 0.18;
      const staleEvidencePaths = stalePathHit
        ? [pick(rng, evidencePaths), 'other/unrelated.ts']
        : ['other/unrelated.ts'];
      const staleClaims = staleClaimHit ? [claim.id, 'other-claim'] : ['other-claim'];

      // Trust variants: valid, undefined, current-false, verify-false, truthy-non-bool, toctou-revoke, throw.
      const trustMode = pick(rng, [
        'ok', 'ok', 'ok', 'ok',
        'undefined', 'current-false', 'verify-false',
        'verify-truthy-string', 'current-truthy-num', 'toctou-revoke', 'throw-verify', 'throw-current',
      ]);

      let currentCalls = 0;
      let verifyMutated = false;
      let verifyCalled = false;
      let observedClaimFrozen = false;
      let observedScopeFrozen = false;
      let trust;
      if (trustMode === 'undefined') {
        trust = undefined;
      } else {
        trust = {
          current() {
            currentCalls++;
            if (trustMode === 'throw-current') throw new Error('SECRET_CURRENT');
            if (trustMode === 'current-false') return false;
            if (trustMode === 'current-truthy-num') return 1;
            if (trustMode === 'toctou-revoke') return currentCalls === 1;
            return true;
          },
          verify(receivedClaim, receivedScope) {
            verifyCalled = true;
            // Record freeze status without asserting inside canDisplayTestedClaim's try/catch.
            observedClaimFrozen =
              Object.isFrozen(receivedClaim) &&
              Object.isFrozen(receivedClaim.preconditions) &&
              Object.isFrozen(receivedClaim.exclusions) &&
              Object.isFrozen(receivedClaim.evidencePaths);
            observedScopeFrozen = Object.isFrozen(receivedScope);
            try {
              receivedClaim.status = 'proposed';
              verifyMutated = true;
            } catch { /* frozen as required */ }
            try {
              receivedScope.coverage = 'unknown';
              verifyMutated = true;
            } catch { /* frozen as required */ }
            if (trustMode === 'throw-verify') throw new Error('SECRET_VERIFY');
            if (trustMode === 'verify-false') return false;
            if (trustMode === 'verify-truthy-string') return 'yes';
            return true;
          },
        };
      }

      // Independent reference oracle computed purely from case inputs.
      const expectedAllowed =
        status === 'tested-scoped' &&
        reviewedAt !== null &&
        evidencePaths.length > 0 &&
        !stalePathHit &&
        !staleClaimHit &&
        coverage === 'matched' &&
        commitValid &&
        digestValid &&
        profileValid &&
        trustMode === 'ok';

      const actualAllowed = canDisplayTestedClaim(claim, scope, trust, staleEvidencePaths, staleClaims);
      assert.equal(actualAllowed, expectedAllowed, `${ctx} canDisplayTestedClaim trustMode=${trustMode}`);
      assert.equal(verifyMutated, false, `${ctx} verifyMutated`);
      if (verifyCalled) {
        assert.equal(observedClaimFrozen, true, `${ctx} trust.verify claim deeply frozen`);
        assert.equal(observedScopeFrozen, true, `${ctx} trust.verify scope frozen`);
      }

      if (expectedAllowed) allowedHits++;
      if (status === 'tested-scoped' && !expectedAllowed) downgradedHits++;
      if (status !== 'tested-scoped') nonTestedPassThroughHits++;
      // Count ONLY genuine 2nd-call TOCTOU revocations that reached verify() and failed on post-verify current().
      if (trustMode === 'toctou-revoke' && verifyCalled && currentCalls === 2) toctouRevokeHits++;
      if (stalePathHit) stalePathBlockHits++;
      if (staleClaimHit) staleClaimBlockHits++;

      // Reset counters for claimFor call.
      currentCalls = 0;
      verifyCalled = false;
      const sibling = makeClaim(rng, { id: `sibling-${iter}`, capability: `sibling-cap-${iter}` });
      const resolved = claimFor([sibling, claim], claim.capability, scope, trust, staleEvidencePaths, staleClaims);
      assert.notEqual(resolved, null, `${ctx} claimFor found`);
      assertDeepFrozen(resolved, `${ctx} claimFor frozen`);
      if (verifyCalled) {
        assert.equal(observedClaimFrozen, true, `${ctx} claimFor trust.verify claim deeply frozen`);
        assert.equal(observedScopeFrozen, true, `${ctx} claimFor trust.verify scope frozen`);
      }

      if (status === 'tested-scoped' && !expectedAllowed) {
        assert.deepEqual(
          resolved,
          { ...claim, status: 'proposed', reviewedAt: null },
          `${ctx} tested-scoped downgraded to proposed`,
        );
      } else {
        assert.deepEqual(resolved, claim, `${ctx} unchanged claim`);
      }
    }
  }

  assert.ok(allowedHits >= 20, `tag=claims-coverage allowedHits=${allowedHits}`);
  assert.ok(downgradedHits >= 50, `tag=claims-coverage downgradedHits=${downgradedHits}`);
  assert.ok(nonTestedPassThroughHits >= 30, `tag=claims-coverage nonTested=${nonTestedPassThroughHits}`);
  assert.ok(toctouRevokeHits >= 2, `tag=claims-coverage toctou=${toctouRevokeHits}`);
  assert.ok(stalePathBlockHits >= 10, `tag=claims-coverage stalePath=${stalePathBlockHits}`);
  assert.ok(staleClaimBlockHits >= 10, `tag=claims-coverage staleClaim=${staleClaimBlockHits}`);

  // Exact bounds, isolated 2nd-call TOCTOU revocation, & hostile reflection on canDisplayTestedClaim and claimFor.
  const ctxEdge = 'seed=0x4c1b00ff tag=claims-edge-caps';
  const validScope = {
    sourceCommit: 'a'.repeat(40),
    evidenceDigest: 'b'.repeat(64),
    runtimeProfile: 'offline-default',
    coverage: 'matched',
  };
  const validTrust = { current: () => true, verify: () => true };
  const validTested = {
    version: 1,
    id: 'tested-1',
    capability: 'cap-1',
    exactCopy: 'Scoped tested claim',
    preconditions: ['p1'],
    exclusions: ['e1'],
    evidencePaths: ['docs/e.md'],
    status: 'tested-scoped',
    reviewedAt: '2026-06-01',
  };

  // Deterministic isolated TOCTOU check: current() returns true pre-verify, verify() returns true, current() returns false post-verify.
  let isoCurrentCalls = 0;
  let isoVerifyCalls = 0;
  const isoToctouTrust = {
    current() {
      isoCurrentCalls++;
      return isoCurrentCalls === 1;
    },
    verify() {
      isoVerifyCalls++;
      return true;
    },
  };
  assert.equal(canDisplayTestedClaim(validTested, validScope, isoToctouTrust, [], []), false, `${ctxEdge} isolated TOCTOU refused`);
  assert.equal(isoVerifyCalls, 1, `${ctxEdge} isolated TOCTOU verify invoked once`);
  assert.equal(isoCurrentCalls, 2, `${ctxEdge} isolated TOCTOU current checked pre & post verify`);
  isoCurrentCalls = 0;
  isoVerifyCalls = 0;
  const isoDowngraded = claimFor([validTested], 'cap-1', validScope, isoToctouTrust, [], []);
  assert.deepEqual(isoDowngraded, { ...validTested, status: 'proposed', reviewedAt: null }, `${ctxEdge} isolated TOCTOU downgrades claimFor`);
  assert.equal(isoCurrentCalls, 2, `${ctxEdge} isolated TOCTOU claimFor checked post-verify`);

  // Exact 129 vs 130 staleEvidencePaths and 64 vs 65 staleClaims.
  const stalePaths129 = Array.from({ length: 129 }, (_, i) => `other/p-${i}.md`);
  const stalePaths130 = Array.from({ length: 130 }, (_, i) => `other/p-${i}.md`);
  const staleIds64 = Array.from({ length: 64 }, (_, i) => `other-id-${i}`);
  const staleIds65 = Array.from({ length: 65 }, (_, i) => `other-id-${i}`);
  assert.equal(canDisplayTestedClaim(validTested, validScope, validTrust, stalePaths129, staleIds64), true, `${ctxEdge} 129/64 ok`);
  assert.equal(canDisplayTestedClaim(validTested, validScope, validTrust, stalePaths130, []), false, `${ctxEdge} 130 refused`);
  assert.equal(canDisplayTestedClaim(validTested, validScope, validTrust, [], staleIds65), false, `${ctxEdge} 65 refused`);
  assert.equal(canDisplayTestedClaim(validTested, validScope, validTrust, ['dup/a.md', 'dup/a.md'], []), false, `${ctxEdge} dup stalePath`);
  assert.equal(canDisplayTestedClaim(validTested, validScope, validTrust, [], ['-invalid-id']), false, `${ctxEdge} invalid staleClaim id`);

  // Hostile getters on scope, staleEvidencePaths, staleClaims, and claims array trigger 0 invocations.
  let edgeGetterHits = 0;
  const hostileScope = { ...validScope };
  Object.defineProperty(hostileScope, 'coverage', {
    enumerable: true,
    get() {
      edgeGetterHits++;
      return 'matched';
    },
  });
  assert.equal(canDisplayTestedClaim(validTested, hostileScope, validTrust, [], []), false, `${ctxEdge} hostile-scope`);

  const hostileStale = [];
  Object.defineProperty(hostileStale, '0', {
    enumerable: true,
    get() {
      edgeGetterHits++;
      return 'other/p.md';
    },
  });
  hostileStale.length = 1;
  assert.equal(canDisplayTestedClaim(validTested, validScope, validTrust, hostileStale, []), false, `${ctxEdge} hostile-stalePaths`);
  assert.equal(canDisplayTestedClaim(validTested, validScope, validTrust, [], hostileStale), false, `${ctxEdge} hostile-staleClaims`);

  const hostileClaims = [];
  Object.defineProperty(hostileClaims, '0', {
    enumerable: true,
    get() {
      edgeGetterHits++;
      return validTested;
    },
  });
  hostileClaims.length = 1;
  assert.equal(claimFor(hostileClaims, 'cap-1', validScope, validTrust, [], []), null, `${ctxEdge} hostile-claims-array`);
  assert.equal(edgeGetterHits, 0, `${ctxEdge} zero getter invocations`);

  // claimFor exact 64 vs 65 claims, duplicate sibling id/capability, and invalid/missing capability.
  const claims64 = Array.from({ length: 64 }, (_, i) => ({ ...validTested, id: `id-${i}`, capability: `cap-${i}` }));
  const claims65 = Array.from({ length: 65 }, (_, i) => ({ ...validTested, id: `id-${i}`, capability: `cap-${i}` }));
  assert.equal(claimFor(claims64, 'cap-63', validScope, validTrust, [], [])?.status, 'tested-scoped', `${ctxEdge} claimFor 64 ok`);
  assert.equal(claimFor(claims65, 'cap-63', validScope, validTrust, [], []), null, `${ctxEdge} claimFor 65 refused`);
  assert.equal(claimFor(claims64, 'missing-cap', validScope, validTrust, [], []), null, `${ctxEdge} claimFor missing`);
  assert.equal(claimFor(claims64, '-bad-cap', validScope, validTrust, [], []), null, `${ctxEdge} claimFor bad-cap`);
  assert.equal(
    claimFor([validTested, { ...validTested, id: 'other-id', capability: 'cap-1' }], 'cap-1', validScope, validTrust, [], []),
    null,
    `${ctxEdge} claimFor dup-capability`,
  );
  assert.equal(
    claimFor([validTested, { ...validTested, id: 'tested-1', capability: 'cap-2' }], 'cap-2', validScope, validTrust, [], []),
    null,
    `${ctxEdge} claimFor dup-id`,
  );
});

test('PBT: CLAIM_CATALOG, CLAIM_COPY_BINDINGS, and claimCopyText enforce immutability, exact 160/8192 limits, and zero-accessor reads', () => {
  const ctxCat = 'seed=0x4c1c0001 tag=claims-catalog-bindings';
  assertDeepFrozen(CLAIM_CATALOG, `${ctxCat} catalog`);
  assertDeepFrozen(CLAIM_COPY_BINDINGS, `${ctxCat} bindings`);

  const catalogIds = new Set(CLAIM_CATALOG.map(entry => entry.id));
  assert.equal(catalogIds.size, CLAIM_CATALOG.length, `${ctxCat} unique catalog ids`);
  for (const entry of CLAIM_CATALOG) {
    for (const ep of entry.evidencePaths) {
      assert.equal(safeClaimPath(ep), ep, `${ctxCat} evidencePath=${ep}`);
    }
  }
  for (const [uiKey, claimId] of Object.entries(CLAIM_COPY_BINDINGS)) {
    assert.equal(catalogIds.has(claimId), true, `${ctxCat} binding ${uiKey} -> ${claimId}`);
    assert.match(uiKey, /^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/, `${ctxCat} key format ${uiKey}`);
  }

  const rng = mulberry32(0x4c1c0002);
  for (let i = 0; i < 60; i++) {
    const ctx = `seed=0x4c1c0002 tag=claims-copy-text iter=${i}`;
    const segCount = randInt(rng, 2, 4);
    const keyParts = [];
    for (let s = 0; s < segCount; s++) {
      const first = ID_FIRST[randInt(rng, 0, 51)]; // [A-Za-z]
      const tailLen = randInt(rng, 0, 12);
      let seg = first;
      const tailChars = s === 0 ? ID_FIRST : `${ID_FIRST}_`;
      for (let t = 0; t < tailLen; t++) seg += tailChars[randInt(rng, 0, tailChars.length - 1)];
      keyParts.push(seg);
    }
    const key = keyParts.join('.');
    const source = randSafeText(rng, 1, 120);
    const entry = {
      key,
      source,
      context: 'ui',
      severity: 'info',
      variables: [],
      reviewRequired: true,
      docsAnchor: 'anchor',
    };
    const catalog = i % 2 === 0 ? { [key]: entry } : Object.assign(Object.create(null), { [key]: entry });
    assert.equal(claimCopyText(catalog, key), source, ctx);

    // Mismatched entry.key refused.
    const mismatch = { [key]: { ...entry, key: `${key}.other` } };
    assertThrowsClaimUnsupported(() => claimCopyText(mismatch, key), `${ctx} key-mismatch`);
  }

  // Exact key length (160 vs 161) and source UTF-8 byte cap (8192 vs exact 8193).
  const ctxCap = 'seed=0x4c1c00ff tag=claims-copy-caps';
  const makeEntry = (key, source) => ({
    key,
    source,
    context: 'ctx',
    severity: 'info',
    variables: [],
    reviewRequired: false,
    docsAnchor: null,
  });

  const key160 = `a.${'b'.repeat(158)}`;
  const key161 = `a.${'b'.repeat(159)}`;
  assert.equal(key160.length, 160, ctxCap);
  assert.equal(key161.length, 161, ctxCap);
  assert.equal(claimCopyText({ [key160]: makeEntry(key160, 'ok') }, key160), 'ok', `${ctxCap} key160`);
  assertThrowsClaimUnsupported(() => claimCopyText({ [key161]: makeEntry(key161, 'ok') }, key161), `${ctxCap} key161`);

  const src8192 = 'é'.repeat(4096); // 4096 chars, 8192 UTF-8 bytes
  const src8193 = `${src8192}a`; // 4097 chars, exact 8193 UTF-8 bytes
  assert.equal(utf8.encode(src8192).length, 8192, ctxCap);
  assert.equal(utf8.encode(src8193).length, 8193, ctxCap);
  assert.equal(claimCopyText({ 'a.b': makeEntry('a.b', src8192) }, 'a.b'), src8192, `${ctxCap} src8192`);
  assertThrowsClaimUnsupported(() => claimCopyText({ 'a.b': makeEntry('a.b', src8193) }, 'a.b'), `${ctxCap} src8193-utf8`);
  assertThrowsClaimUnsupported(() => claimCopyText({ 'a.b': makeEntry('a.b', 'x'.repeat(8193)) }, 'a.b'), `${ctxCap} ascii8193`);

  // Valid-prototype missing key, custom-prototype catalog, malformed entry shapes (extra/missing keys), and accessor getters.
  assertThrowsClaimUnsupported(() => claimCopyText({}, 'a.b'), `${ctxCap} missing-key-plain`);
  assertThrowsClaimUnsupported(() => claimCopyText(Object.create(null), 'a.b'), `${ctxCap} missing-key-null-proto`);
  assertThrowsClaimUnsupported(
    () => claimCopyText({ 'a.b': { ...makeEntry('a.b', 'ok'), extra: true } }, 'a.b'),
    `${ctxCap} entry-extra-key`,
  );
  const missingFieldEntry = makeEntry('a.b', 'ok');
  delete missingFieldEntry.docsAnchor;
  assertThrowsClaimUnsupported(() => claimCopyText({ 'a.b': missingFieldEntry }, 'a.b'), `${ctxCap} entry-missing-key`);

  const customProtoCatalog = Object.create({ 'a.b': makeEntry('a.b', 'inherited') });
  assertThrowsClaimUnsupported(() => claimCopyText(customProtoCatalog, 'a.b'), `${ctxCap} custom-proto`);

  let copyGetterHits = 0;
  const getterCatalog = {};
  Object.defineProperty(getterCatalog, 'a.b', {
    enumerable: true,
    get() {
      copyGetterHits++;
      return makeEntry('a.b', 'trapped');
    },
  });
  assertThrowsClaimUnsupported(() => claimCopyText(getterCatalog, 'a.b'), `${ctxCap} getter-catalog`);

  const getterEntry = makeEntry('a.b', 'ok');
  Object.defineProperty(getterEntry, 'source', {
    enumerable: true,
    get() {
      copyGetterHits++;
      return 'trapped';
    },
  });
  assertThrowsClaimUnsupported(() => claimCopyText({ 'a.b': getterEntry }, 'a.b'), `${ctxCap} getter-entry`);
  assert.equal(copyGetterHits, 0, `${ctxCap} zero getter invocations`);

  for (const badKey of ['single', '1a.b', 'a.1b', 'a._b', 'a.b-c', 'a..b', 'a.b.', '.a.b', '', null]) {
    assertThrowsClaimUnsupported(() => claimCopyText({ [String(badKey)]: makeEntry(String(badKey), 'ok') }, badKey), `${ctxCap} badKey=${String(badKey)}`);
  }
});
