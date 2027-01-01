import test from 'node:test';
import assert from 'node:assert/strict';
import { LOCAL_DEFAULT_BOUNDS, createProofInputParsers } from '../index.ts';

const SEED = 0x9200f101;
const MAX_U64 = (1n << 64n) - 1n;
const MAX_U128 = (1n << 128n) - 1n;
const enc = new TextEncoder();

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}

function randomInt(next, maxInclusive) {
  return Math.floor(next() * (maxInclusive + 1));
}

function randomBigIntBits(next, maxBits) {
  if (maxBits <= 0) return 0n;
  const bits = randomInt(next, maxBits);
  if (bits === 0) return 0n;
  let value = 0n;
  let remaining = bits;
  while (remaining > 0) {
    const chunk = Math.min(30, remaining);
    const part = BigInt(Math.floor(next() * (1 << chunk)));
    value = (value << BigInt(chunk)) | part;
    remaining -= chunk;
  }
  return value;
}

function randomHex(next, bytes) {
  let out = '';
  for (let i = 0; i < bytes; i++) out += Math.floor(next() * 256).toString(16).padStart(2, '0');
  return out;
}

function assertUnverifiedEnvelope(wrapped, tag) {
  assert.equal(Object.isFrozen(wrapped), true, `${tag}: envelope frozen`);
  assert.equal(Object.isFrozen(wrapped.data), true, `${tag}: data frozen`);
  assert.equal(wrapped.kind, 'unverified-proof-input', `${tag}: kind`);
  assert.equal(wrapped.compatibilityAvailable, false, `${tag}: compatibilityAvailable false`);
  assert.equal(wrapped.sourceAuthenticated, false, `${tag}: sourceAuthenticated false`);
  assert.equal(wrapped.semanticCoverage, false, `${tag}: semanticCoverage false`);
  assert.equal(wrapped.proofVerified, false, `${tag}: proofVerified false`);
  assert.equal(wrapped.receiptAuthority, false, `${tag}: receiptAuthority false`);
  assert.equal(wrapped.economicPreparationAllowed, false, `${tag}: economicPreparationAllowed false`);
}

test('proof-inputs PBT: JSON/object parser parity, u64/u128 boundaries, integrity cross-checks, and negative refusals', () => {
  const next = mulberry32(SEED);
  const created = createProofInputParsers();
  assert.equal(created.ok, true, `seed=${SEED}: createProofInputParsers ok`);
  const parsers = created.value;
  assert.equal(Object.isFrozen(parsers), true, `seed=${SEED}: parsers frozen`);
  assert.deepEqual(parsers.localBounds, LOCAL_DEFAULT_BOUNDS, `seed=${SEED}: default bounds`);
  assert.deepEqual(parsers.catalogs, { sources: [], parsers: [], verifiers: [], rails: [] }, `seed=${SEED}: empty catalogs`);

  const statuses = ['initiated', 'pending', 'posted', 'reversed', 'unknown'];
  const retentions = ['discard-after-session', 'encrypted-user-retained'];
  const currencies = ['USD', 'EUR', 'CAD', 'GBP', 'JPY'];

  for (let i = 0; i < 120; i++) {
    const tag = `seed=${SEED} json-case=${i}`;
    const host = `bank-${i}.sub${i % 5}.example.com`;
    const portSuffix = i === 0 ? ':1' : i === 1 ? ':65535' : i % 3 === 0 ? `:${1000 + randomInt(next, 60000)}` : '';
    const httpsOrigin = `https://${host}${portSuffix}`;
    const policyId = `src:policy.${i}`;
    const binding = {
      chain: i % 2 === 0 ? 'evm' : 'solana',
      networkId: i % 2 === 0 ? '31337' : 'localnet',
      deploymentId: `escrow-v${1 + (i % 4)}`,
      tradeId: randomHex(next, 32),
    };
    const termsHash = `h:${randomHex(next, 16)}`;
    const challenge = `ch_${randomHex(next, 16)}`;
    const disclosureHash = `dh_${randomHex(next, 16)}`;

    const request = {
      v: 1,
      binding,
      termsHash,
      sourcePolicyId: policyId,
      statementVersion: 1,
      challenge,
      disclosureHash,
    };
    const sourcePolicy = {
      id: policyId,
      version: 1,
      httpsOrigin,
      pathPatternId: `path.v${i % 3}`,
      redirects: 'reject',
      notaryKeyId: `notary-${i % 4}`,
      verifierProfileId: `verifier-${i % 3}`,
      maxResponseBytes: 1048576,
      maxAgeSeconds: 300,
    };
    const observedAt = i === 0 ? 0n : i === 1 ? MAX_U64 : randomBigIntBits(next, 64);
    const txTime = i === 0 ? 0n : i === 1 ? MAX_U64 : randomBigIntBits(next, 64);
    const minorUnits = i === 0 ? 1n : i === 1 ? MAX_U128 : (randomBigIntBits(next, 128) || 1n);

    const sourceRecord = {
      policyId,
      hostname: host,
      responseCommitment: `rc_${randomHex(next, 16)}`,
      observedAtSeconds: observedAt.toString(),
      attestationHash: `ah_${randomHex(next, 16)}`,
    };
    const statement = {
      v: 1,
      binding,
      termsHash,
      sourcePolicyId: policyId,
      parserVersion: `parser.v${i % 5}`,
      challenge,
      currency: currencies[i % currencies.length],
      minorUnits: minorUnits.toString(),
      currencyScale: i % 7,
      beneficiaryCommitment: `bc_${randomHex(next, 16)}`,
      referenceCommitment: `ref_${randomHex(next, 16)}`,
      transactionTimeSeconds: txTime.toString(),
      observedAtSeconds: observedAt.toString(),
      status: statuses[i % statuses.length],
      responseCommitment: sourceRecord.responseCommitment,
      verifierProfileId: sourcePolicy.verifierProfileId,
    };
    const policyCount = i === 0 ? 0 : i === 1 ? 16 : randomInt(next, 16);
    const advisoryPolicy = {
      mode: 'advisory',
      termsHash,
      sourcePolicyIds: Array.from({ length: policyCount }, (_, k) => `sp-${i}-${k}`),
      maxAgeSeconds: 300,
      autoRelease: false,
      retention: retentions[i % retentions.length],
    };

    // Object vs JSON byte-stream parity across all 5 kinds
    const pairs = [
      ['request', request, parsers.parseRequest(request)],
      ['source-policy', sourcePolicy, parsers.parseSourcePolicy(sourcePolicy)],
      ['source-record', sourceRecord, parsers.parseSourceRecord(sourceRecord)],
      ['statement', statement, parsers.parseStatement(statement)],
      ['advisory-policy', advisoryPolicy, parsers.parseAdvisoryPolicy(advisoryPolicy)],
    ];
    for (const [kind, obj, directRes] of pairs) {
      assert.equal(directRes.ok, true, `${tag} ${kind}: direct parse ok`);
      assertUnverifiedEnvelope(directRes.value, `${tag} ${kind} direct`);
      const jsonRes = parsers.parseJson(kind, enc.encode(JSON.stringify(obj)));
      assert.equal(jsonRes.ok, true, `${tag} ${kind}: parseJson ok`);
      assertUnverifiedEnvelope(jsonRes.value, `${tag} ${kind} json`);
      assert.deepEqual(jsonRes.value, directRes.value, `${tag} ${kind}: parseJson === direct parse`);
    }

    // Expected-value integrity cross-checks (matching succeeds, single-field drift fails INTEGRITY_FAILURE)
    assert.equal(parsers.parseRequest(request, request).ok, true, `${tag}: request self-match ok`);
    assert.equal(parsers.parseSourceRecord(sourceRecord, sourcePolicy).ok, true, `${tag}: record matches policy ok`);
    assert.equal(parsers.parseStatement(statement, request, statement).ok, true, `${tag}: statement matches request+self ok`);

    if (i < 15) {
      const altReq = { ...request, challenge: challenge + 'x' };
      const reqMismatch = parsers.parseRequest(request, altReq);
      assert.equal(reqMismatch.ok, false, `${tag}: mismatched request fails`);
      assert.equal(reqMismatch.error.code, 'INTEGRITY_FAILURE', `${tag}: request INTEGRITY_FAILURE`);

      const recHostMismatch = parsers.parseSourceRecord({ ...sourceRecord, hostname: 'other.example.com' }, sourcePolicy);
      assert.equal(recHostMismatch.ok, false, `${tag}: mismatched record host fails`);
      assert.equal(recHostMismatch.error.code, 'INTEGRITY_FAILURE', `${tag}: record host INTEGRITY_FAILURE`);

      const stmtReqMismatch = parsers.parseStatement({ ...statement, termsHash: termsHash + 'z' }, request);
      assert.equal(stmtReqMismatch.ok, false, `${tag}: stmt/request mismatch fails`);
      assert.equal(stmtReqMismatch.error.code, 'INTEGRITY_FAILURE', `${tag}: stmt/request INTEGRITY_FAILURE`);

      const stmtSelfMismatch = parsers.parseStatement({ ...statement, status: statuses[(i + 1) % statuses.length] }, request, statement);
      assert.equal(stmtSelfMismatch.ok, false, `${tag}: stmt/expectedStmt mismatch fails`);
      assert.equal(stmtSelfMismatch.error.code, 'INTEGRITY_FAILURE', `${tag}: stmt/expectedStmt INTEGRITY_FAILURE`);
    }
  }

  // Negative boundary refusals
  const baseBinding = { chain: 'evm', networkId: '31337', deploymentId: 'escrow-v1', tradeId: 'aa'.repeat(32) };
  const basePolicy = {
    id: 'src-1', version: 1, httpsOrigin: 'https://bank.example.com', pathPatternId: 'p1',
    redirects: 'reject', notaryKeyId: 'n1', verifierProfileId: 'v1', maxResponseBytes: 1048576, maxAgeSeconds: 300,
  };
  const baseStatement = {
    v: 1, binding: baseBinding, termsHash: 'th', sourcePolicyId: 'src-1', parserVersion: 'p1', challenge: 'ch',
    currency: 'USD', minorUnits: '1', currencyScale: 2, beneficiaryCommitment: 'bc', referenceCommitment: 'rc',
    transactionTimeSeconds: '0', observedAtSeconds: '0', status: 'posted', responseCommitment: 'res', verifierProfileId: 'v1',
  };
  const baseAdvisory = {
    mode: 'advisory', termsHash: 'th', sourcePolicyIds: ['a'], maxAgeSeconds: 300, autoRelease: false, retention: 'discard-after-session',
  };

  const badCases = [
    ['u64-overflow', () => parsers.parseStatement({ ...baseStatement, observedAtSeconds: (MAX_U64 + 1n).toString() }), 'INVALID_INPUT'],
    ['u128-zero', () => parsers.parseStatement({ ...baseStatement, minorUnits: '0' }), 'INVALID_INPUT'],
    ['u128-overflow', () => parsers.parseStatement({ ...baseStatement, minorUnits: (MAX_U128 + 1n).toString() }), 'INVALID_INPUT'],
    ['scale-7', () => parsers.parseStatement({ ...baseStatement, currencyScale: 7 }), 'INVALID_INPUT'],
    ['scale-neg0', () => parsers.parseStatement({ ...baseStatement, currencyScale: -0 }), 'INVALID_INPUT'],
    ['stmt-v2', () => parsers.parseStatement({ ...baseStatement, v: 2 }), 'UNSUPPORTED_VERSION'],
    ['http-origin', () => parsers.parseSourcePolicy({ ...basePolicy, httpsOrigin: 'http://bank.example.com' }), 'INVALID_INPUT'],
    ['punycode-origin', () => parsers.parseSourcePolicy({ ...basePolicy, httpsOrigin: 'https://xn--bcher-kva.example.com' }), 'INVALID_INPUT'],
    ['path-origin', () => parsers.parseSourcePolicy({ ...basePolicy, httpsOrigin: 'https://bank.example.com/api' }), 'INVALID_INPUT'],
    ['port-65536', () => parsers.parseSourcePolicy({ ...basePolicy, httpsOrigin: 'https://bank.example.com:65536' }), 'INVALID_INPUT'],
    ['redirects-follow', () => parsers.parseSourcePolicy({ ...basePolicy, redirects: 'follow' }), 'INVALID_INPUT'],
    ['autoRelease-true', () => parsers.parseAdvisoryPolicy({ ...baseAdvisory, autoRelease: true }), 'INVALID_INPUT'],
    ['dup-policy-ids', () => parsers.parseAdvisoryPolicy({ ...baseAdvisory, sourcePolicyIds: ['a', 'a'] }), 'INVALID_INPUT'],
    ['17-policy-ids', () => parsers.parseAdvisoryPolicy({ ...baseAdvisory, sourcePolicyIds: Array.from({ length: 17 }, (_, k) => `p-${k}`) }), 'INVALID_INPUT'],
    ['proto-id', () => parsers.parseSourcePolicy({ ...basePolicy, id: '__proto__' }), 'INVALID_INPUT'],
    ['constructor-id', () => parsers.parseSourcePolicy({ ...basePolicy, id: 'constructor' }), 'INVALID_INPUT'],
    ['json-over-32k', () => parsers.parseJson('advisory-policy', new Uint8Array(32769).fill(0x20)), 'LIMIT_EXCEEDED'],
  ];
  for (const [label, fn, code] of badCases) {
    const res = fn();
    assert.equal(res.ok, false, `seed=${SEED} bad=${label}: fails`);
    assert.equal(res.error.code, code, `seed=${SEED} bad=${label}: ${code}`);
  }
});

test('proof-inputs PBT: parseWitness UTF-8 multibyte span alignment, defensive copy isolation, and byte limits', () => {
  const next = mulberry32(SEED ^ 0x88776655);
  const created = createProofInputParsers({ maxSaltBytes: 64, maxOwnedWitnessBytes: 4096 });
  assert.equal(created.ok, true, `seed=${SEED}: custom bounds parser ok`);
  const parsers = created.value;

  // Mix of 1-byte, 2-byte, 3-byte, and 4-byte UTF-8 glyphs
  const segments = ['USD', '123.45', 'éèñ', '¥1000', '東京', '🧾✅', 'posted', 'REF-99'];
  let multiByteSplitStartRefused = 0;
  let multiByteSplitEndRefused = 0;

  for (let i = 0; i < 80; i++) {
    const tag = `seed=${SEED} witness-case=${i}`;
    const spanCount = i === 0 ? 0 : i === 1 ? 16 : 1 + randomInt(next, 15);
    const pieces = [];
    const spanBounds = [];
    let offset = 0;
    for (let k = 0; k < spanCount; k++) {
      const sep = enc.encode('|');
      pieces.push(sep);
      offset += sep.byteLength;
      const segText = segments[randomInt(next, segments.length - 1)];
      const segBytes = enc.encode(segText);
      const start = offset;
      const end = offset + segBytes.byteLength;
      pieces.push(segBytes);
      offset = end;
      spanBounds.push({ name: `f_${k}`, start, end, bytes: segBytes });
    }
    if (pieces.length === 0) pieces.push(enc.encode('ok'));

    const totalLen = pieces.reduce((acc, b) => acc + b.byteLength, 0);
    const response = new Uint8Array(totalLen);
    let cursor = 0;
    for (const p of pieces) {
      response.set(p, cursor);
      cursor += p.byteLength;
    }
    const responseSnapshot = response.slice();

    const fieldSpans = Object.create(null);
    for (const s of spanBounds) fieldSpans[s.name] = { start: s.start, end: s.end };

    const saltLenA = 16 + randomInt(next, 48);
    const saltLenB = 16 + randomInt(next, 48);
    const saltA = new Uint8Array(saltLenA);
    const saltB = new Uint8Array(saltLenB);
    for (let j = 0; j < saltLenA; j++) saltA[j] = Math.floor(next() * 256);
    for (let j = 0; j < saltLenB; j++) saltB[j] = Math.floor(next() * 256);
    const saltASnap = saltA.slice();
    const saltBSnap = saltB.slice();

    const witnessInput = {
      v: 1,
      sourcePolicyId: 'src-1',
      parserVersion: 'p-1',
      authenticatedResponse: response,
      fieldSpans,
      rawAmount: '100',
      currency: 'USD',
      rawStatus: 'posted',
      rawTimestamp: '1700000000',
      beneficiary: 'Alice',
      reference: 'REF-1',
      beneficiarySalt: saltA,
      referenceSalt: saltB,
    };

    const res = parsers.parseWitness(witnessInput);
    assert.equal(res.ok, true, `${tag}: parseWitness ok`);
    assertUnverifiedEnvelope(res.value, tag);
    const owned = res.value.data;
    try {
      // Defensive copy isolation: mutating caller buffers must NOT mutate owned witness bytes
      response.fill(0xff);
      saltA.fill(0xee);
      saltB.fill(0xdd);
      assert.deepEqual([...owned.authenticatedResponse], [...responseSnapshot], `${tag}: owned response isolated`);
      assert.deepEqual([...owned.beneficiarySalt], [...saltASnap], `${tag}: owned beneficiarySalt isolated`);
      assert.deepEqual([...owned.referenceSalt], [...saltBSnap], `${tag}: owned referenceSalt isolated`);
    } finally {
      owned.authenticatedResponse.fill(0);
      owned.beneficiarySalt.fill(0);
      owned.referenceSalt.fill(0);
    }

    // UTF-8 continuation-byte span split refusal: splitting a multi-byte glyph MUST fail INVALID_INPUT
    for (const s of spanBounds) {
      let continuationPos = -1;
      for (let pos = s.start + 1; pos < s.end; pos++) {
        if ((responseSnapshot[pos] & 0xc0) === 0x80) {
          continuationPos = pos;
          break;
        }
      }
      if (continuationPos !== -1) {
        const badStart = parsers.parseWitness({
          ...witnessInput,
          authenticatedResponse: responseSnapshot.slice(),
          beneficiarySalt: saltASnap.slice(),
          referenceSalt: saltBSnap.slice(),
          fieldSpans: { [s.name]: { start: continuationPos, end: s.end } },
        });
        assert.equal(badStart.ok, false, `${tag}: split UTF-8 start fails`);
        assert.equal(badStart.error.code, 'INVALID_INPUT', `${tag}: split UTF-8 start INVALID_INPUT`);
        multiByteSplitStartRefused++;

        const badEnd = parsers.parseWitness({
          ...witnessInput,
          authenticatedResponse: responseSnapshot.slice(),
          beneficiarySalt: saltASnap.slice(),
          referenceSalt: saltBSnap.slice(),
          fieldSpans: { [s.name]: { start: s.start, end: continuationPos } },
        });
        assert.equal(badEnd.ok, false, `${tag}: split UTF-8 end fails`);
        assert.equal(badEnd.error.code, 'INVALID_INPUT', `${tag}: split UTF-8 end INVALID_INPUT`);
        multiByteSplitEndRefused++;
        break;
      }
    }
  }
  assert.ok(multiByteSplitStartRefused > 20 && multiByteSplitEndRefused > 20,
    `seed=${SEED}: multibyte UTF-8 split refusals start=${multiByteSplitStartRefused} end=${multiByteSplitEndRefused}`);

  // Negative witness boundaries: overlap, inverted span, BOM, invalid UTF-8, 17 spans, short/long salt, over-limit total
  const baseW = {
    v: 1, sourcePolicyId: 'src-1', parserVersion: 'p-1', authenticatedResponse: enc.encode('abcdefgh'),
    fieldSpans: { a: { start: 0, end: 4 } }, rawAmount: '1', currency: 'USD', rawStatus: 'ok',
    rawTimestamp: '1', beneficiary: 'B', reference: 'R', beneficiarySalt: new Uint8Array(16), referenceSalt: new Uint8Array(16),
  };
  const spans17 = Object.fromEntries(Array.from({ length: 17 }, (_, k) => [`s_${k}`, { start: k, end: k + 1 }]));
  const badWitnesses = [
    ['overlap', { ...baseW, fieldSpans: { a: { start: 0, end: 4 }, b: { start: 3, end: 6 } } }, 'INVALID_INPUT'],
    ['inverted', { ...baseW, fieldSpans: { a: { start: 4, end: 4 } } }, 'INVALID_INPUT'],
    ['past-end', { ...baseW, fieldSpans: { a: { start: 0, end: 9 } } }, 'INVALID_INPUT'],
    ['utf8-bom', { ...baseW, authenticatedResponse: new Uint8Array([0xef, 0xbb, 0xbf, 0x61]), fieldSpans: {} }, 'INVALID_INPUT'],
    ['invalid-utf8', { ...baseW, authenticatedResponse: new Uint8Array([0xff, 0xfe]), fieldSpans: {} }, 'INVALID_INPUT'],
    ['17-spans', { ...baseW, authenticatedResponse: enc.encode('a'.repeat(20)), fieldSpans: spans17 }, 'LIMIT_EXCEEDED'],
    ['short-salt', { ...baseW, beneficiarySalt: new Uint8Array(15) }, 'INVALID_INPUT'],
    ['long-salt', { ...baseW, referenceSalt: new Uint8Array(65) }, 'LIMIT_EXCEEDED'],
    ['total-over-4096', { ...baseW, authenticatedResponse: enc.encode('a'.repeat(4080)), fieldSpans: {} }, 'LIMIT_EXCEEDED'],
  ];
  for (const [label, w, code] of badWitnesses) {
    const res = parsers.parseWitness(w);
    assert.equal(res.ok, false, `seed=${SEED} badWitness=${label}: fails`);
    assert.equal(res.error.code, code, `seed=${SEED} badWitness=${label}: ${code}`);
  }
});
