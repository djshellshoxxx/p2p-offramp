import test from 'node:test';
import assert from 'node:assert/strict';
import { G29_BUDGET, createProofJobs } from '../index.ts';
import { parseBudget } from '../src/budget.ts';
import { PUBLIC_RESOURCE_PROFILE, copyJobBytes, parseWorkerCommand, parseWorkerReply } from '../src/protocol.ts';
import { createPublicResourceRunner } from '../src/supervisor.ts';
import { encodeBase64url } from '../../schemas/index.ts';

const SEED = 0x9200f90b;
const CORE_ERROR_CODES = [
  'INVALID_INPUT', 'UNSUPPORTED_VERSION', 'UNSUPPORTED_PROVIDER', 'WRONG_CHAIN',
  'UNAUTHORIZED', 'USER_REJECTED', 'LOCKED', 'CONFLICT', 'UNAVAILABLE', 'TIMEOUT',
  'CANCELLED', 'LIMIT_EXCEEDED', 'INTEGRITY_FAILURE', 'BROADCAST_UNKNOWN', 'EXPIRED',
];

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

function randomBytes(next, length) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = Math.floor(next() * 256);
  return out;
}

function randomJobId(next) {
  const raw = randomBytes(next, 32);
  try {
    return encodeBase64url(raw);
  } finally {
    raw.fill(0);
  }
}

test('proof-jobs PBT: parseBudget invariants, command/reply roundtrips, defensive byte isolation, and provider-boundary refusal', async () => {
  const next = mulberry32(SEED);

  // Inert provider boundary: empty frozen providers and zero reflection on hostile arguments
  const jobs = createProofJobs();
  assert.equal(Object.isFrozen(jobs), true, `seed=${SEED}: jobs frozen`);
  assert.equal(Object.isFrozen(jobs.providers), true, `seed=${SEED}: providers frozen`);
  assert.deepEqual(jobs.providers, [], `seed=${SEED}: zero providers`);
  let touched = 0;
  const hostile = new Proxy({}, { get() { touched++; throw Error('PRIVATE'); } });
  const providerRes = await jobs.request(hostile, hostile, hostile, hostile);
  assert.equal(providerRes.ok, false, `seed=${SEED}: provider request refused`);
  assert.equal(providerRes.error.code, 'UNSUPPORTED_PROVIDER', `seed=${SEED}: UNSUPPORTED_PROVIDER`);
  assert.equal(touched, 0, `seed=${SEED}: zero reflection`);

  // parseBudget: defaults, pinned extremes, and 150 seeded valid budgets
  for (const input of [undefined, {}]) {
    const def = parseBudget(input);
    assert.equal(def.ok, true, `seed=${SEED}: default budget ok`);
    assert.equal(Object.isFrozen(def.value), true, `seed=${SEED}: default budget frozen`);
    assert.equal(def.value.wallTimeMs, G29_BUDGET.wallTimeMs, `seed=${SEED}: default wallTimeMs`);
    assert.equal(def.value.heartbeatMs, G29_BUDGET.heartbeatMs, `seed=${SEED}: default heartbeatMs`);
    assert.equal(def.value.maxMessages, G29_BUDGET.maxMessages, `seed=${SEED}: default maxMessages`);
    assert.equal(def.value.maxWitnessBytes, G29_BUDGET.maxWitnessBytes, `seed=${SEED}: default maxWitnessBytes`);
    assert.equal(def.value.maxProofBytes, G29_BUDGET.maxProofBytes, `seed=${SEED}: default maxProofBytes`);
  }

  const pinnedBudgets = [
    { wallTimeMs: 1, heartbeatMs: 1, maxMessages: 1, maxWitnessBytes: 0, maxProofBytes: 0 },
    {
      wallTimeMs: G29_BUDGET.wallTimeMs,
      heartbeatMs: G29_BUDGET.heartbeatMs,
      maxMessages: G29_BUDGET.maxMessages,
      maxWitnessBytes: G29_BUDGET.maxWitnessBytes,
      maxProofBytes: G29_BUDGET.maxProofBytes,
    },
  ];
  for (let i = 0; i < 150; i++) {
    const tag = `seed=${SEED} budget-case=${i}`;
    let spec;
    if (i < pinnedBudgets.length) {
      spec = pinnedBudgets[i];
    } else {
      const wallTimeMs = 1 + randomInt(next, G29_BUDGET.wallTimeMs - 1);
      const maxHb = Math.min(wallTimeMs, G29_BUDGET.heartbeatMs);
      const heartbeatMs = 1 + randomInt(next, maxHb - 1);
      spec = {
        wallTimeMs,
        heartbeatMs,
        maxMessages: 1 + randomInt(next, G29_BUDGET.maxMessages - 1),
        maxWitnessBytes: randomInt(next, G29_BUDGET.maxWitnessBytes),
        maxProofBytes: randomInt(next, G29_BUDGET.maxProofBytes),
      };
    }
    const parsed = parseBudget(spec);
    assert.equal(parsed.ok, true, `${tag}: parseBudget ok`);
    const b = parsed.value;
    assert.equal(Object.isFrozen(b), true, `${tag}: frozen`);
    assert.ok(b.heartbeatMs >= 1 && b.heartbeatMs <= b.wallTimeMs && b.wallTimeMs <= G29_BUDGET.wallTimeMs, `${tag}: time bounds`);
    assert.ok(b.maxMessages >= 1 && b.maxMessages <= G29_BUDGET.maxMessages, `${tag}: maxMessages bounds`);
    assert.ok(b.maxWitnessBytes >= 0 && b.maxWitnessBytes <= G29_BUDGET.maxWitnessBytes, `${tag}: maxWitnessBytes bounds`);
    assert.ok(b.maxProofBytes >= 0 && b.maxProofBytes <= G29_BUDGET.maxProofBytes, `${tag}: maxProofBytes bounds`);

    // Idempotent roundtrip
    const rt = parseBudget(b);
    assert.equal(rt.ok, true, `${tag}: roundtrip ok`);
    assert.deepEqual(rt.value, b, `${tag}: roundtrip exact`);

    // heartbeatMs > wallTimeMs refused whenever wallTimeMs < G29_BUDGET.heartbeatMs
    if (b.wallTimeMs < G29_BUDGET.heartbeatMs) {
      const inv = parseBudget({ ...b, heartbeatMs: b.wallTimeMs + 1 });
      assert.equal(inv.ok, false, `${tag}: heartbeat > wallTime fails`);
      assert.equal(inv.error.code, 'INVALID_INPUT', `${tag}: heartbeat > wallTime INVALID_INPUT`);
    }
  }

  // Negative budget ceiling & zero refusals
  const badBudgets = [
    ['wall-0', { wallTimeMs: 0 }],
    ['hb-0', { heartbeatMs: 0 }],
    ['msg-0', { maxMessages: 0 }],
    ['wall-over', { wallTimeMs: G29_BUDGET.wallTimeMs + 1 }],
    ['hb-over', { heartbeatMs: G29_BUDGET.heartbeatMs + 1 }],
    ['msg-over', { maxMessages: G29_BUDGET.maxMessages + 1 }],
    ['witness-over', { maxWitnessBytes: G29_BUDGET.maxWitnessBytes + 1 }],
    ['proof-over', { maxProofBytes: G29_BUDGET.maxProofBytes + 1 }],
    ['unknown-key', { extra: 1 }],
  ];
  for (const [label, spec] of badBudgets) {
    const res = parseBudget(spec);
    assert.equal(res.ok, false, `seed=${SEED} badBudget=${label}: fails`);
    assert.equal(res.error.code, 'INVALID_INPUT', `seed=${SEED} badBudget=${label}: INVALID_INPUT`);
  }

  // parseWorkerCommand & parseWorkerReply: 150 seeded cases covering all kinds, subarray offsets, defensive copies, & boundaries
  for (let i = 0; i < 150; i++) {
    const tag = `seed=${SEED} proto-case=${i}`;
    const jobId = randomJobId(next);
    const generation = i === 0 ? 0 : i === 1 ? Number.MAX_SAFE_INTEGER : randomInt(next, 1_000_000);
    const id = { v: 1, jobId, generation };

    // Command kinds: init, prove (with non-zero subarray byteOffset), cancel
    const initCmd = parseWorkerCommand({ ...id, kind: 'init', profileId: PUBLIC_RESOURCE_PROFILE });
    assert.equal(initCmd.ok, true, `${tag}: init cmd ok`);
    assert.equal(Object.isFrozen(initCmd.value), true, `${tag}: init cmd frozen`);
    assert.deepEqual(parseWorkerCommand(initCmd.value).value, initCmd.value, `${tag}: init roundtrip`);

    const backing = randomBytes(next, 128);
    const sliceOffset = randomInt(next, 32);
    const sliceLen = i === 0 ? 0 : 1 + randomInt(next, 64);
    const sub = backing.subarray(sliceOffset, sliceOffset + sliceLen);
    const expectedSub = sub.slice();
    const proveCmd = parseWorkerCommand({ ...id, kind: 'prove', input: sub }, sliceLen);
    assert.equal(proveCmd.ok, true, `${tag}: prove cmd at exact max ok`);
    assert.equal(Object.isFrozen(proveCmd.value), true, `${tag}: prove cmd frozen`);
    // Defensive copy isolation: mutating backing leaves parsed input unchanged
    backing.fill(0x55);
    assert.deepEqual([...proveCmd.value.input], [...expectedSub], `${tag}: prove input defensively copied`);
    if (sliceLen > 0) {
      const overProve = parseWorkerCommand({ ...id, kind: 'prove', input: expectedSub }, sliceLen - 1);
      assert.equal(overProve.ok, false, `${tag}: prove input > max fails`);
      assert.equal(overProve.error.code, 'LIMIT_EXCEEDED', `${tag}: prove LIMIT_EXCEEDED`);
    }

    const cancelCmd = parseWorkerCommand({ ...id, kind: 'cancel' });
    assert.equal(cancelCmd.ok, true, `${tag}: cancel cmd ok`);

    // Reply kinds: ready, progress (0..100), result (with defensive copy), failed (all 15 CoreErrorCodes)
    const readyRep = parseWorkerReply({ ...id, kind: 'ready' });
    assert.equal(readyRep.ok, true, `${tag}: ready reply ok`);

    const progress = i === 0 ? 0 : i === 1 ? 100 : randomInt(next, 100);
    const progRep = parseWorkerReply({ ...id, kind: 'progress', progress });
    assert.equal(progRep.ok, true, `${tag}: progress reply ok`);
    assert.equal(progRep.value.progress, progress, `${tag}: progress preserved`);

    const outBytes = randomBytes(next, sliceLen);
    const outSnap = outBytes.slice();
    const resRep = parseWorkerReply({ ...id, kind: 'result', result: outBytes }, sliceLen);
    assert.equal(resRep.ok, true, `${tag}: result reply ok`);
    outBytes.fill(0xaa);
    assert.deepEqual([...resRep.value.result], [...outSnap], `${tag}: result defensively copied`);

    const code = CORE_ERROR_CODES[i % CORE_ERROR_CODES.length];
    const failRep = parseWorkerReply({ ...id, kind: 'failed', code });
    assert.equal(failRep.ok, true, `${tag}: failed reply (${code}) ok`);
    assert.equal(failRep.value.code, code, `${tag}: failed code preserved`);
  }

  // Negative protocol boundaries: v=2, detached ArrayBuffer, Uint8Array subclass, non-canonical base64url jobId, progress=101
  const validId = randomJobId(next);
  const v2 = parseWorkerCommand({ v: 2, jobId: validId, generation: 0, kind: 'cancel' });
  assert.equal(v2.ok, false, `seed=${SEED}: v=2 fails`);
  assert.equal(v2.error.code, 'UNSUPPORTED_VERSION', `seed=${SEED}: v=2 UNSUPPORTED_VERSION`);

  const toDetach = new Uint8Array([1, 2, 3]);
  structuredClone(toDetach.buffer, { transfer: [toDetach.buffer] });
  const detachedRes = copyJobBytes(toDetach, 16);
  assert.equal(detachedRes.ok, false, `seed=${SEED}: detached buffer fails`);
  assert.equal(detachedRes.error.code, 'INVALID_INPUT', `seed=${SEED}: detached buffer INVALID_INPUT`);

  class SubBytes extends Uint8Array {}
  const subRes = copyJobBytes(new SubBytes([1, 2, 3]), 16);
  assert.equal(subRes.ok, false, `seed=${SEED}: Uint8Array subclass fails`);
  assert.equal(subRes.error.code, 'INVALID_INPUT', `seed=${SEED}: subclass INVALID_INPUT`);

  const nonCanonicalId = validId.slice(0, -1) + 'B';
  const ncRes = parseWorkerCommand({ v: 1, jobId: nonCanonicalId, generation: 0, kind: 'cancel' });
  assert.equal(ncRes.ok, false, `seed=${SEED}: non-canonical base64url jobId fails`);
  assert.equal(ncRes.error.code, 'INVALID_INPUT', `seed=${SEED}: non-canonical jobId INVALID_INPUT`);

  const overProg = parseWorkerReply({ v: 1, jobId: validId, generation: 0, kind: 'progress', progress: 101 });
  assert.equal(overProg.ok, false, `seed=${SEED}: progress=101 fails`);
  assert.equal(overProg.error.code, 'INVALID_INPUT', `seed=${SEED}: progress=101 INVALID_INPUT`);
});

test('proof-jobs PBT: createPublicResourceRunner stateful lifecycle, single-tab lease, message budget, spoofing, and revocation', async () => {
  const next = mulberry32(SEED ^ 0x24681357);
  const stats = {
    succeeded: 0,
    workerFailed: 0,
    budgetExceeded: 0,
    spoofedIdRejected: 0,
    concurrentRefused: 0,
    cancelled: 0,
    revoked: 0,
  };

  for (let campaign = 0; campaign < 21; campaign++) {
    const tag = `seed=${SEED} runner-campaign=${campaign}`;
    let ownerActive = true;
    let revokeListener = () => {};
    let nowMs = 1_000;
    const maxMessages = 3 + randomInt(next, 5); // 3..8
    let workerTerminated = false;
    let workerHandlers = null;
    const sentCommands = [];

    const runnerRes = createPublicResourceRunner({
      createWorker: () => {
        workerTerminated = false;
        return {
          postMessage(cmd) { sentCommands.push(cmd); },
          subscribe(h) {
            workerHandlers = h;
            return () => { workerHandlers = null; };
          },
          async terminate() { workerTerminated = true; },
        };
      },
      owner: {
        current: () => ownerActive,
        subscribeRevocation: fn => {
          revokeListener = fn;
          return () => { revokeListener = () => {}; };
        },
      },
      clock: () => nowMs,
      entropy: len => randomBytes(next, len),
      limits: { maxMessages, wallTimeMs: 10_000, heartbeatMs: 2_000, maxWitnessBytes: 256, maxProofBytes: 256 },
    });
    assert.equal(runnerRes.ok, true, `${tag}: createPublicResourceRunner ok`);
    const runner = runnerRes.value;

    const scope = {
      binding: { chain: 'evm', networkId: '31337', deploymentId: 'escrow-v1', tradeId: `${campaign.toString(16).padStart(2, '0')}`.repeat(32) },
      termsHash: '11'.repeat(32),
      policyHash: '22'.repeat(32),
      generation: campaign,
    };

    try {
      const consentRes = runner.consent(scope);
      assert.equal(consentRes.ok, true, `${tag}: consent ok`);
      const token = consentRes.value;

      const inputPayload = randomBytes(next, 1 + randomInt(next, 64));
      const inputSnap = inputPayload.slice();
      let resolveCollect;
      const collectPromise = new Promise(done => { resolveCollect = done; });
      const runPromise = runner.run(token, () => collectPromise);

      // Concurrent single-tab lease refusal while job is active -> LIMIT_EXCEEDED
      const secondConsent = runner.consent(scope);
      assert.equal(secondConsent.ok, true, `${tag}: second consent ok`);
      const concurrent = await runner.run(secondConsent.value, async () => new Uint8Array([1]));
      assert.equal(concurrent.ok, false, `${tag}: concurrent run refused`);
      assert.equal(concurrent.error.code, 'LIMIT_EXCEEDED', `${tag}: concurrent run LIMIT_EXCEEDED`);
      stats.concurrentRefused++;

      // Deliver input to start worker init
      resolveCollect(inputPayload);
      await new Promise(done => setImmediate(done));

      // Verify init command and input wipe
      assert.equal(sentCommands.length, 1, `${tag}: sent init command`);
      assert.equal(sentCommands[0].kind, 'init', `${tag}: first command is init`);
      const activeJobId = sentCommands[0].jobId;
      assert.equal(sentCommands[0].generation, campaign, `${tag}: init generation matches scope`);
      assert.equal(inputPayload.every(b => b === 0), true, `${tag}: collector input buffer wiped`);

      const scenario = campaign % 7;
      if (scenario === 0 || scenario === 1) {
        // Success path: ready -> progress updates (within budget) -> result
        workerHandlers.message({ v: 1, kind: 'ready', jobId: activeJobId, generation: campaign });
        assert.equal(sentCommands.length, 2, `${tag}: sent prove command`);
        assert.equal(sentCommands[1].kind, 'prove', `${tag}: second command is prove`);
        const progressCount = randomInt(next, maxMessages - 2);
        for (let p = 0; p < progressCount; p++) {
          nowMs += 100;
          workerHandlers.message({ v: 1, kind: 'progress', jobId: activeJobId, generation: campaign, progress: Math.min(100, (p + 1) * 10) });
        }
        const expectedOut = randomBytes(next, 1 + randomInt(next, 64));
        const expectedOutSnap = expectedOut.slice();
        workerHandlers.message({ v: 1, kind: 'result', jobId: activeJobId, generation: campaign, result: expectedOut });

        const res = await runPromise;
        assert.equal(res.ok, true, `${tag}: success run ok`);
        const out = res.value;
        assert.equal(Object.isFrozen(out), true, `${tag}: output frozen`);
        assert.equal(out.kind, 'unverified-resource-output', `${tag}: output kind`);
        assert.equal(out.jobId, activeJobId, `${tag}: output jobId`);
        assert.equal(out.generation, campaign, `${tag}: output generation`);
        assert.equal(out.proofVerified, false, `${tag}: proofVerified false`);
        assert.equal(out.receiptAuthority, false, `${tag}: receiptAuthority false`);
        assert.equal(out.economicPreparationAllowed, false, `${tag}: economicPreparationAllowed false`);
        assert.deepEqual([...out.bytes], [...expectedOutSnap], `${tag}: output bytes exact`);
        assert.equal(expectedOut.every(b => b === 0), true, `${tag}: source result buffer wiped`);
        assert.equal(inputSnap.length > 0, true, `${tag}: non-empty input snap`);
        stats.succeeded++;
      } else if (scenario === 2) {
        // Worker reports explicit failed code
        const code = CORE_ERROR_CODES[campaign % CORE_ERROR_CODES.length];
        workerHandlers.message({ v: 1, kind: 'failed', jobId: activeJobId, generation: campaign, code });
        const res = await runPromise;
        assert.equal(res.ok, false, `${tag}: worker failure fails`);
        assert.equal(res.error.code, code, `${tag}: worker failure preserves code ${code}`);
        stats.workerFailed++;
      } else if (scenario === 3) {
        // Message budget exhaustion: send ready + maxMessages progress replies -> LIMIT_EXCEEDED
        workerHandlers.message({ v: 1, kind: 'ready', jobId: activeJobId, generation: campaign });
        for (let m = 0; m < maxMessages; m++) {
          nowMs += 50;
          workerHandlers?.message({ v: 1, kind: 'progress', jobId: activeJobId, generation: campaign, progress: 50 });
        }
        const res = await runPromise;
        assert.equal(res.ok, false, `${tag}: message budget exhaustion fails`);
        assert.equal(res.error.code, 'LIMIT_EXCEEDED', `${tag}: budget exhaustion LIMIT_EXCEEDED`);
        stats.budgetExceeded++;
      } else if (scenario === 4) {
        // Spoofed jobId / generation reply -> INTEGRITY_FAILURE
        workerHandlers.message({ v: 1, kind: 'ready', jobId: activeJobId, generation: campaign + 1 });
        const res = await runPromise;
        assert.equal(res.ok, false, `${tag}: spoofed generation fails`);
        assert.equal(res.error.code, 'INTEGRITY_FAILURE', `${tag}: spoofed generation INTEGRITY_FAILURE`);
        stats.spoofedIdRejected++;
      } else if (scenario === 5) {
        // Explicit runner.cancel() -> CANCELLED
        runner.cancel();
        const res = await runPromise;
        assert.equal(res.ok, false, `${tag}: cancel fails`);
        assert.equal(res.error.code, 'CANCELLED', `${tag}: cancel CANCELLED`);
        stats.cancelled++;
      } else {
        // Owner revocation -> LOCKED
        ownerActive = false;
        revokeListener();
        const res = await runPromise;
        assert.equal(res.ok, false, `${tag}: revocation fails`);
        assert.equal(res.error.code, 'LOCKED', `${tag}: revocation LOCKED`);
        stats.revoked++;
      }

      // Single-use consent token cannot be replayed
      await runner.dispose();
      assert.equal(workerTerminated, true, `${tag}: worker terminated after dispose`);
      const afterDispose = await runner.run(token, async () => new Uint8Array([1]));
      assert.equal(afterDispose.ok, false, `${tag}: post-dispose run fails`);
      assert.equal(afterDispose.error.code, 'LOCKED', `${tag}: post-dispose LOCKED`);
    } finally {
      await runner.dispose();
    }
  }

  for (const [metric, count] of Object.entries(stats)) {
    assert.ok(count > 0, `seed=${SEED}: non-vacuous runner coverage ${metric}=${count} must be > 0`);
  }
});
