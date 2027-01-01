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

function createFakeTimers() {
  let nextHandle = 1;
  const active = new Map();
  return {
    active,
    port: {
      set(callback, delay) {
        const id = nextHandle++;
        active.set(id, { callback, delay });
        return id;
      },
      clear(handle) {
        active.delete(handle);
      },
    },
    fireAll() {
      for (const [id, entry] of [...active.entries()]) {
        active.delete(id);
        entry.callback();
      }
    },
  };
}

test('proof-jobs PBT: parseBudget exact preservation & clamping, command/reply roundtrips, defensive byte isolation, and hostile reflection', async () => {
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

  // parseBudget defaults with explicit variant labels
  for (const [label, input] of [['undefined', undefined], ['empty-object', {}]]) {
    const def = parseBudget(input);
    assert.equal(def.ok, true, `seed=${SEED} default=${label}: budget ok`);
    assert.equal(Object.isFrozen(def.value), true, `seed=${SEED} default=${label}: budget frozen`);
    assert.deepEqual(def.value, {
      maxWitnessBytes: G29_BUDGET.maxWitnessBytes,
      maxProofBytes: G29_BUDGET.maxProofBytes,
      wallTimeMs: G29_BUDGET.wallTimeMs,
      heartbeatMs: G29_BUDGET.heartbeatMs,
      maxMessages: G29_BUDGET.maxMessages,
    }, `seed=${SEED} default=${label}: exact defaults`);
  }

  // parseBudget full budgets (asserting exact value preservation!) + partial budgets (asserting heartbeatMs clamping!)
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
    assert.deepEqual(b, spec, `${tag}: exact budget value preservation`);
    const rt = parseBudget(b);
    assert.equal(rt.ok, true, `${tag}: roundtrip ok`);
    assert.deepEqual(rt.value, b, `${tag}: roundtrip exact`);

    if (b.wallTimeMs < G29_BUDGET.heartbeatMs) {
      const inv = parseBudget({ ...b, heartbeatMs: b.wallTimeMs + 1 });
      assert.equal(inv.ok, false, `${tag}: heartbeat > wallTime fails`);
      assert.equal(inv.error.code, 'INVALID_INPUT', `${tag}: heartbeat > wallTime INVALID_INPUT`);
    }
  }

  // Partial budget clamping: omitting heartbeatMs clamps default to Math.min(wallTimeMs, G29_BUDGET.heartbeatMs)
  for (let i = 0; i < 40; i++) {
    const wallTimeMs = i === 0 ? 1 : i === 1 ? G29_BUDGET.heartbeatMs - 1 : i === 2 ? G29_BUDGET.heartbeatMs + 1 : 1 + randomInt(next, G29_BUDGET.wallTimeMs - 1);
    const tag = `seed=${SEED} partial-budget=${i} wall=${wallTimeMs}`;
    const res = parseBudget({ wallTimeMs });
    assert.equal(res.ok, true, `${tag}: ok`);
    assert.equal(res.value.wallTimeMs, wallTimeMs, `${tag}: wallTimeMs preserved`);
    assert.equal(res.value.heartbeatMs, Math.min(wallTimeMs, G29_BUDGET.heartbeatMs), `${tag}: heartbeatMs clamped`);
  }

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

  // parseWorkerCommand & parseWorkerReply: 150 seeded cases covering ALL 7 variants with freeze, preservation, roundtrip, and buffer cleanup
  for (let i = 0; i < 150; i++) {
    const tag = `seed=${SEED} proto-case=${i}`;
    const jobId = randomJobId(next);
    const generation = i === 0 ? 0 : i === 1 ? Number.MAX_SAFE_INTEGER : randomInt(next, 1_000_000);
    const id = { v: 1, jobId, generation };

    // init
    const initObj = { ...id, kind: 'init', profileId: PUBLIC_RESOURCE_PROFILE };
    const initCmd = parseWorkerCommand(initObj);
    assert.equal(initCmd.ok, true, `${tag}: init cmd ok`);
    assert.equal(Object.isFrozen(initCmd.value), true, `${tag}: init cmd frozen`);
    assert.deepEqual(initCmd.value, initObj, `${tag}: init field preservation`);
    const initRt = parseWorkerCommand(initCmd.value);
    assert.equal(initRt.ok, true, `${tag}: init roundtrip ok`);
    assert.deepEqual(initRt.value, initCmd.value, `${tag}: init roundtrip exact`);

    // cancel
    const cancelObj = { ...id, kind: 'cancel' };
    const cancelCmd = parseWorkerCommand(cancelObj);
    assert.equal(cancelCmd.ok, true, `${tag}: cancel cmd ok`);
    assert.equal(Object.isFrozen(cancelCmd.value), true, `${tag}: cancel cmd frozen`);
    assert.deepEqual(cancelCmd.value, cancelObj, `${tag}: cancel field preservation`);
    const cancelRt = parseWorkerCommand(cancelCmd.value);
    assert.equal(cancelRt.ok, true, `${tag}: cancel roundtrip ok`);
    assert.deepEqual(cancelRt.value, cancelCmd.value, `${tag}: cancel roundtrip exact`);

    // prove (subarray offset + defensive copy + exact ceiling + roundtrip + wipe)
    const backing = randomBytes(next, 128);
    const sliceOffset = randomInt(next, 32);
    const sliceLen = i === 0 ? 0 : 1 + randomInt(next, 64);
    const sub = backing.subarray(sliceOffset, sliceOffset + sliceLen);
    const expectedSub = sub.slice();
    let proveCmd, proveRt;
    try {
      proveCmd = parseWorkerCommand({ ...id, kind: 'prove', input: sub }, sliceLen);
      assert.equal(proveCmd.ok, true, `${tag}: prove cmd at exact max ok`);
      assert.equal(Object.isFrozen(proveCmd.value), true, `${tag}: prove cmd frozen`);
      assert.equal(proveCmd.value.v, 1, `${tag}: prove v`);
      assert.equal(proveCmd.value.jobId, jobId, `${tag}: prove jobId`);
      assert.equal(proveCmd.value.generation, generation, `${tag}: prove generation`);
      assert.equal(proveCmd.value.kind, 'prove', `${tag}: prove kind`);
      backing.fill(0x55);
      assert.deepEqual([...proveCmd.value.input], [...expectedSub], `${tag}: prove input defensively copied`);
      proveRt = parseWorkerCommand(proveCmd.value, sliceLen);
      assert.equal(proveRt.ok, true, `${tag}: prove roundtrip ok`);
      assert.deepEqual([...proveRt.value.input], [...expectedSub], `${tag}: prove roundtrip bytes`);
      if (sliceLen > 0) {
        const overProve = parseWorkerCommand({ ...id, kind: 'prove', input: expectedSub }, sliceLen - 1);
        assert.equal(overProve.ok, false, `${tag}: prove input > max fails`);
        assert.equal(overProve.error.code, 'LIMIT_EXCEEDED', `${tag}: prove LIMIT_EXCEEDED`);
      }
    } finally {
      backing.fill(0);
      expectedSub.fill(0);
      proveCmd?.value?.input?.fill(0);
      proveRt?.value?.input?.fill(0);
    }

    // ready
    const readyObj = { ...id, kind: 'ready' };
    const readyRep = parseWorkerReply(readyObj);
    assert.equal(readyRep.ok, true, `${tag}: ready reply ok`);
    assert.equal(Object.isFrozen(readyRep.value), true, `${tag}: ready reply frozen`);
    assert.deepEqual(readyRep.value, readyObj, `${tag}: ready field preservation`);
    const readyRt = parseWorkerReply(readyRep.value);
    assert.equal(readyRt.ok, true, `${tag}: ready roundtrip ok`);
    assert.deepEqual(readyRt.value, readyRep.value, `${tag}: ready roundtrip exact`);

    // progress
    const progress = i === 0 ? 0 : i === 1 ? 100 : randomInt(next, 100);
    const progObj = { ...id, kind: 'progress', progress };
    const progRep = parseWorkerReply(progObj);
    assert.equal(progRep.ok, true, `${tag}: progress reply ok`);
    assert.equal(Object.isFrozen(progRep.value), true, `${tag}: progress reply frozen`);
    assert.deepEqual(progRep.value, progObj, `${tag}: progress field preservation`);
    const progRt = parseWorkerReply(progRep.value);
    assert.equal(progRt.ok, true, `${tag}: progress roundtrip ok`);
    assert.deepEqual(progRt.value, progRep.value, `${tag}: progress roundtrip exact`);

    // result (subarray offset + defensive copy + exact ceiling + roundtrip + wipe)
    const outBacking = randomBytes(next, 128);
    const outSub = outBacking.subarray(sliceOffset, sliceOffset + sliceLen);
    const outSnap = outSub.slice();
    let resRep, resRt;
    try {
      resRep = parseWorkerReply({ ...id, kind: 'result', result: outSub }, sliceLen);
      assert.equal(resRep.ok, true, `${tag}: result reply ok`);
      assert.equal(Object.isFrozen(resRep.value), true, `${tag}: result reply frozen`);
      assert.equal(resRep.value.v, 1, `${tag}: result v`);
      assert.equal(resRep.value.jobId, jobId, `${tag}: result jobId`);
      assert.equal(resRep.value.generation, generation, `${tag}: result generation`);
      assert.equal(resRep.value.kind, 'result', `${tag}: result kind`);
      outBacking.fill(0xaa);
      assert.deepEqual([...resRep.value.result], [...outSnap], `${tag}: result defensively copied`);
      resRt = parseWorkerReply(resRep.value, sliceLen);
      assert.equal(resRt.ok, true, `${tag}: result roundtrip ok`);
      assert.deepEqual([...resRt.value.result], [...outSnap], `${tag}: result roundtrip bytes`);
      if (sliceLen > 0) {
        const overRes = parseWorkerReply({ ...id, kind: 'result', result: outSnap }, sliceLen - 1);
        assert.equal(overRes.ok, false, `${tag}: result > max fails`);
        assert.equal(overRes.error.code, 'LIMIT_EXCEEDED', `${tag}: result LIMIT_EXCEEDED`);
      }
    } finally {
      outBacking.fill(0);
      outSnap.fill(0);
      resRep?.value?.result?.fill(0);
      resRt?.value?.result?.fill(0);
    }

    // failed
    const code = CORE_ERROR_CODES[i % CORE_ERROR_CODES.length];
    const failObj = { ...id, kind: 'failed', code };
    const failRep = parseWorkerReply(failObj);
    assert.equal(failRep.ok, true, `${tag}: failed reply (${code}) ok`);
    assert.equal(Object.isFrozen(failRep.value), true, `${tag}: failed reply frozen`);
    assert.deepEqual(failRep.value, failObj, `${tag}: failed field preservation`);
    const failRt = parseWorkerReply(failRep.value);
    assert.equal(failRt.ok, true, `${tag}: failed roundtrip ok`);
    assert.deepEqual(failRt.value, failRep.value, `${tag}: failed roundtrip exact`);
  }

  // Comprehensive negative & hostile-reflection protocol boundaries
  const validId = randomJobId(next);
  const toDetach = new Uint8Array([1, 2, 3]);
  structuredClone(toDetach.buffer, { transfer: [toDetach.buffer] });
  const shared = new Uint8Array(new SharedArrayBuffer(4));
  class SubBytes extends Uint8Array {}
  let getterHits = 0;
  const hostileCmd = Object.defineProperty({ v: 1, jobId: validId, generation: 0 }, 'kind', {
    enumerable: true, get() { getterHits++; return 'cancel'; },
  });

  const negCases = [
    ['cmd-v2', () => parseWorkerCommand({ v: 2, jobId: validId, generation: 0, kind: 'cancel' }), 'UNSUPPORTED_VERSION'],
    ['rep-v2', () => parseWorkerReply({ v: 2, jobId: validId, generation: 0, kind: 'ready' }), 'UNSUPPORTED_VERSION'],
    ['detached', () => copyJobBytes(toDetach, 16), 'INVALID_INPUT'],
    ['shared', () => copyJobBytes(shared, 16), 'INVALID_INPUT'],
    ['subclass', () => copyJobBytes(new SubBytes([1, 2, 3]), 16), 'INVALID_INPUT'],
    ['non-canonical-jobId', () => parseWorkerCommand({ v: 1, jobId: validId.slice(0, -1) + 'B', generation: 0, kind: 'cancel' }), 'INVALID_INPUT'],
    ['bad-profileId', () => parseWorkerCommand({ v: 1, jobId: validId, generation: 0, kind: 'init', profileId: 'BAD_PROFILE!' }), 'INVALID_INPUT'],
    ['bad-cmd-kind', () => parseWorkerCommand({ v: 1, jobId: validId, generation: 0, kind: 'unknown' }), 'INVALID_INPUT'],
    ['cmd-extra-key', () => parseWorkerCommand({ v: 1, jobId: validId, generation: 0, kind: 'cancel', extra: 1 }), 'INVALID_INPUT'],
    ['cmd-max-over', () => parseWorkerCommand({ v: 1, jobId: validId, generation: 0, kind: 'cancel' }, G29_BUDGET.maxWitnessBytes + 1), 'INVALID_INPUT'],
    ['rep-max-over', () => parseWorkerReply({ v: 1, jobId: validId, generation: 0, kind: 'ready' }, G29_BUDGET.maxProofBytes + 1), 'INVALID_INPUT'],
    ['prog-101', () => parseWorkerReply({ v: 1, jobId: validId, generation: 0, kind: 'progress', progress: 101 }), 'INVALID_INPUT'],
    ['prog-neg1', () => parseWorkerReply({ v: 1, jobId: validId, generation: 0, kind: 'progress', progress: -1 }), 'INVALID_INPUT'],
    ['gen-neg1', () => parseWorkerReply({ v: 1, jobId: validId, generation: -1, kind: 'ready' }), 'INVALID_INPUT'],
    ['bad-fail-code', () => parseWorkerReply({ v: 1, jobId: validId, generation: 0, kind: 'failed', code: 'UNKNOWN_CODE' }), 'INVALID_INPUT'],
    ['bad-rep-kind', () => parseWorkerReply({ v: 1, jobId: validId, generation: 0, kind: 'unknown' }), 'INVALID_INPUT'],
    ['hostile-getter', () => parseWorkerCommand(hostileCmd), 'INVALID_INPUT'],
  ];
  for (const [label, fn, code] of negCases) {
    const res = fn();
    assert.equal(res.ok, false, `seed=${SEED} negProto=${label}: fails`);
    assert.equal(res.error.code, code, `seed=${SEED} negProto=${label}: ${code}`);
  }
  assert.equal(getterHits, 0, `seed=${SEED}: zero hostile getter hits`);
});

test('proof-jobs PBT: createPublicResourceRunner deterministic fake timers, live consent replay, spoofed jobId/gen, timeouts, phase checks, and cross-facade lease', async () => {
  const next = mulberry32(SEED ^ 0x24681357);
  const stats = {
    succeeded: 0,
    workerFailed: 0,
    budgetExceeded: 0,
    spoofedJobIdRejected: 0,
    spoofedGenerationRejected: 0,
    phaseViolationRejected: 0,
    workerErrorRejected: 0,
    oversizedWitnessRejected: 0,
    oversizedResultRejected: 0,
    wallTimeoutCancelled: 0,
    heartbeatTimeoutCancelled: 0,
    clockRollbackCancelled: 0,
    externalAbortCancelled: 0,
    cancelled: 0,
    revoked: 0,
    liveConsentReplayRefused: 0,
    crossFacadeBlocked: 0,
    pendingTerminateBlocked: 0,
  };

  const scenarioCount = 14;
  for (let campaign = 0; campaign < scenarioCount * 2; campaign++) {
    const tag = `seed=${SEED} runner-campaign=${campaign}`;
    let ownerActive = true;
    let revokeListener = () => {};
    let nowMs = 1_000;
    const maxMessages = 6 + randomInt(next, 4); // 6..10 (room for periodic heartbeats in Scenario 8)
    let workerTerminated = false;
    let workerSpawned = false;
    let holdTerminate = campaign === 0;
    let releaseTerminate = null;
    let workerHandlers = null;
    const sentCommands = [];
    const timers = createFakeTimers();

    const runnerRes = createPublicResourceRunner({
      createWorker: () => {
        workerSpawned = true;
        workerTerminated = false;
        return {
          postMessage(cmd, transfer) {
            sentCommands.push({
              cmd,
              inputCopy: cmd.kind === 'prove' ? cmd.input.slice() : null,
              transfer: [...transfer],
            });
          },
          subscribe(h) {
            workerHandlers = h;
            return () => { workerHandlers = null; };
          },
          terminate() {
            if (holdTerminate) {
              return new Promise(done => {
                releaseTerminate = () => { workerTerminated = true; done(); };
              });
            }
            workerTerminated = true;
            return Promise.resolve();
          },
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
      timers: timers.port,
      entropy: len => randomBytes(next, len),
      limits: { maxMessages, wallTimeMs: 10_000, heartbeatMs: 4_000, maxWitnessBytes: 128, maxProofBytes: 128 },
    });
    assert.equal(runnerRes.ok, true, `${tag}: createPublicResourceRunner ok`);
    const runner = runnerRes.value;

    // Second independent runner to verify shared tabLease mutual exclusion
    const runner2Res = createPublicResourceRunner({
      createWorker: () => { throw new Error('runner2 must never spawn worker while leased'); },
      owner: { current: () => true, subscribeRevocation: () => () => {} },
      clock: () => nowMs,
      timers: createFakeTimers().port,
      entropy: len => randomBytes(next, len),
    });
    assert.equal(runner2Res.ok, true, `${tag}: runner2 ok`);
    const runner2 = runner2Res.value;

    const scope = {
      binding: { chain: 'evm', networkId: '31337', deploymentId: 'escrow-v1', tradeId: `${campaign.toString(16).padStart(2, '0')}`.repeat(32) },
      termsHash: '11'.repeat(32),
      policyHash: '22'.repeat(32),
      generation: campaign,
    };

    const scenario = campaign % scenarioCount;
    const isOversizedWitness = scenario === 7 && campaign < scenarioCount;
    const inputPayload = randomBytes(next, isOversizedWitness ? 129 : 1 + randomInt(next, 64));
    const inputSnap = inputPayload.slice();

    try {
      const consentRes = runner.consent(scope);
      assert.equal(consentRes.ok, true, `${tag}: consent ok`);
      const token = consentRes.value;

      const externalAc = new AbortController();
      let resolveCollect;
      const collectPromise = new Promise(done => { resolveCollect = done; });
      const runPromise = runner.run(token, () => collectPromise, externalAc.signal);

      // Cross-facade tabLease mutual exclusion on runner2 while runner is active -> LIMIT_EXCEEDED
      const r2Consent = runner2.consent(scope);
      assert.equal(r2Consent.ok, true, `${tag}: runner2 consent ok`);
      const crossBlocked = await runner2.run(r2Consent.value, async () => new Uint8Array([1]));
      assert.equal(crossBlocked.ok, false, `${tag}: cross-facade run refused`);
      assert.equal(crossBlocked.error.code, 'LIMIT_EXCEEDED', `${tag}: cross-facade LIMIT_EXCEEDED`);
      stats.crossFacadeBlocked++;

      // Deliver input
      resolveCollect(inputPayload);
      await new Promise(done => setImmediate(done));

      if (isOversizedWitness) {
        // Oversized collector witness (> maxWitnessBytes 128) fails LIMIT_EXCEEDED before worker creation
        const res = await runPromise;
        assert.equal(res.ok, false, `${tag}: oversized witness fails`);
        assert.equal(res.error.code, 'LIMIT_EXCEEDED', `${tag}: oversized witness LIMIT_EXCEEDED`);
        assert.equal(workerSpawned, false, `${tag}: worker not spawned on oversized witness`);
        stats.oversizedWitnessRejected++;
      } else {
        assert.equal(sentCommands.length, 1, `${tag}: sent init command`);
        assert.equal(sentCommands[0].cmd.kind, 'init', `${tag}: first command is init`);
        assert.equal(sentCommands[0].cmd.profileId, PUBLIC_RESOURCE_PROFILE, `${tag}: init profileId exact`);
        const activeJobId = sentCommands[0].cmd.jobId;
        assert.equal(sentCommands[0].cmd.generation, campaign, `${tag}: init generation matches scope`);
        assert.equal(inputPayload.every(b => b === 0), true, `${tag}: collector input buffer wiped`);

        if (scenario === 0) {
          workerHandlers.message({ v: 1, kind: 'ready', jobId: activeJobId, generation: campaign });
          assert.equal(sentCommands.length, 2, `${tag}: sent prove command`);
          assert.equal(sentCommands[1].cmd.kind, 'prove', `${tag}: second command is prove`);
          assert.deepEqual([...sentCommands[1].inputCopy], [...inputSnap], `${tag}: prove payload exact match`);
          assert.equal(sentCommands[1].transfer.length, 1, `${tag}: prove transfer list length 1`);
          assert.equal(sentCommands[1].transfer[0], sentCommands[1].cmd.input.buffer, `${tag}: prove transfers input buffer`);
          assert.equal(sentCommands[1].cmd.input.every(b => b === 0), true, `${tag}: prove buffer wiped in finally`);
          sentCommands[1].inputCopy.fill(0);

          const progressCount = randomInt(next, maxMessages - 2);
          for (let p = 0; p < progressCount; p++) {
            nowMs += 100;
            assert.notEqual(workerHandlers, null, `${tag}: worker active at progress ${p}`);
            workerHandlers.message({ v: 1, kind: 'progress', jobId: activeJobId, generation: campaign, progress: Math.min(100, (p + 1) * 10) });
          }
          const expectedOut = randomBytes(next, 1 + randomInt(next, 64));
          const expectedOutSnap = expectedOut.slice();
          workerHandlers.message({ v: 1, kind: 'result', jobId: activeJobId, generation: campaign, result: expectedOut });

          const res = await runPromise;
          assert.equal(res.ok, true, `${tag}: success run ok`);
          const out = res.value;
          try {
            assert.equal(Object.isFrozen(out), true, `${tag}: output frozen`);
            assert.equal(out.kind, 'unverified-resource-output', `${tag}: output kind`);
            assert.equal(out.jobId, activeJobId, `${tag}: output jobId`);
            assert.equal(out.generation, campaign, `${tag}: output generation`);
            assert.equal(out.proofVerified, false, `${tag}: proofVerified false`);
            assert.equal(out.receiptAuthority, false, `${tag}: receiptAuthority false`);
            assert.equal(out.economicPreparationAllowed, false, `${tag}: economicPreparationAllowed false`);
            assert.deepEqual([...out.bytes], [...expectedOutSnap], `${tag}: output bytes exact`);
            assert.equal(expectedOut.every(b => b === 0), true, `${tag}: source result buffer wiped`);
          } finally {
            out.bytes.fill(0);
            expectedOutSnap.fill(0);
          }
          if (holdTerminate) {
            const r2c2 = runner2.consent(scope);
            assert.equal(r2c2.ok, true, `${tag}: runner2 consent during pending terminate ok`);
            const pendingBlocked = await runner2.run(r2c2.value, async () => new Uint8Array([1]));
            assert.equal(pendingBlocked.ok, false, `${tag}: pending terminate blocks runner2`);
            assert.equal(pendingBlocked.error.code, 'LIMIT_EXCEEDED', `${tag}: pending terminate LIMIT_EXCEEDED`);
            stats.pendingTerminateBlocked++;
            releaseTerminate();
            await new Promise(done => setImmediate(done));
          }
          stats.succeeded++;
        } else if (scenario === 1) {
          const code = CORE_ERROR_CODES[campaign % CORE_ERROR_CODES.length];
          workerHandlers.message({ v: 1, kind: 'failed', jobId: activeJobId, generation: campaign, code });
          const res = await runPromise;
          assert.equal(res.ok, false, `${tag}: worker failure fails`);
          assert.equal(res.error.code, code, `${tag}: worker failure preserves code ${code}`);
          stats.workerFailed++;
        } else if (scenario === 2) {
          workerHandlers.message({ v: 1, kind: 'ready', jobId: activeJobId, generation: campaign });
          for (let m = 2; m <= maxMessages; m++) {
            nowMs += 50;
            assert.notEqual(workerHandlers, null, `${tag}: still subscribed at message ${m}/${maxMessages}`);
            workerHandlers.message({ v: 1, kind: 'progress', jobId: activeJobId, generation: campaign, progress: 50 });
          }
          assert.notEqual(workerHandlers, null, `${tag}: still subscribed right before message ${maxMessages + 1}`);
          workerHandlers.message({ v: 1, kind: 'progress', jobId: activeJobId, generation: campaign, progress: 60 });
          assert.equal(workerHandlers, null, `${tag}: unsubscribed immediately on message ${maxMessages + 1}`);
          const res = await runPromise;
          assert.equal(res.ok, false, `${tag}: message budget exhaustion fails`);
          assert.equal(res.error.code, 'LIMIT_EXCEEDED', `${tag}: budget exhaustion LIMIT_EXCEEDED`);
          stats.budgetExceeded++;
        } else if (scenario === 3) {
          let fakeJobId = randomJobId(next);
          while (fakeJobId === activeJobId) fakeJobId = randomJobId(next);
          workerHandlers.message({ v: 1, kind: 'ready', jobId: fakeJobId, generation: campaign });
          const res = await runPromise;
          assert.equal(res.ok, false, `${tag}: spoofed jobId fails`);
          assert.equal(res.error.code, 'INTEGRITY_FAILURE', `${tag}: spoofed jobId INTEGRITY_FAILURE`);
          stats.spoofedJobIdRejected++;
        } else if (scenario === 4) {
          workerHandlers.message({ v: 1, kind: 'ready', jobId: activeJobId, generation: campaign + 1 });
          const res = await runPromise;
          assert.equal(res.ok, false, `${tag}: spoofed generation fails`);
          assert.equal(res.error.code, 'INTEGRITY_FAILURE', `${tag}: spoofed generation INTEGRITY_FAILURE`);
          stats.spoofedGenerationRejected++;
        } else if (scenario === 5) {
          if (campaign < scenarioCount) {
            workerHandlers.message({ v: 1, kind: 'progress', jobId: activeJobId, generation: campaign, progress: 10 });
          } else {
            workerHandlers.message({ v: 1, kind: 'ready', jobId: activeJobId, generation: campaign });
            workerHandlers.message({ v: 1, kind: 'ready', jobId: activeJobId, generation: campaign });
          }
          const res = await runPromise;
          assert.equal(res.ok, false, `${tag}: phase violation fails`);
          assert.equal(res.error.code, 'INTEGRITY_FAILURE', `${tag}: phase violation INTEGRITY_FAILURE`);
          stats.phaseViolationRejected++;
        } else if (scenario === 6) {
          if (campaign < scenarioCount) {
            workerHandlers.error();
            const res = await runPromise;
            assert.equal(res.ok, false, `${tag}: worker error fails`);
            assert.equal(res.error.code, 'UNAVAILABLE', `${tag}: worker error UNAVAILABLE`);
          } else {
            workerHandlers.messageError();
            const res = await runPromise;
            assert.equal(res.ok, false, `${tag}: worker messageError fails`);
            assert.equal(res.error.code, 'INTEGRITY_FAILURE', `${tag}: worker messageError INTEGRITY_FAILURE`);
          }
          stats.workerErrorRejected++;
        } else if (scenario === 7) {
          // Oversized worker result (> maxProofBytes 128) -> LIMIT_EXCEEDED
          workerHandlers.message({ v: 1, kind: 'ready', jobId: activeJobId, generation: campaign });
          const oversized = randomBytes(next, 129);
          workerHandlers.message({ v: 1, kind: 'result', jobId: activeJobId, generation: campaign, result: oversized });
          const res = await runPromise;
          assert.equal(res.ok, false, `${tag}: oversized result fails`);
          assert.equal(res.error.code, 'LIMIT_EXCEEDED', `${tag}: oversized result LIMIT_EXCEEDED`);
          stats.oversizedResultRejected++;
        } else if (scenario === 8) {
          // Unmasked wall timeout: send periodic heartbeats so (nowMs - lastHeartbeat) < heartbeatMs (4000) when (nowMs - started) === wallTimeMs (10000)!
          const startedAt = nowMs;
          workerHandlers.message({ v: 1, kind: 'ready', jobId: activeJobId, generation: campaign });
          let lastHeartbeat = nowMs;
          for (const pct of [25, 50, 75]) {
            nowMs += 3_000;
            lastHeartbeat = nowMs;
            workerHandlers.message({ v: 1, kind: 'progress', jobId: activeJobId, generation: campaign, progress: pct });
          }
          nowMs += 1_000; // elapsed wall = 10_000 >= wallTimeMs, elapsed since lastHeartbeat = 1_000 < heartbeatMs (4_000)
          assert.equal(nowMs - startedAt, 10_000, `${tag}: exact wallTimeMs elapsed`);
          assert.ok(nowMs - lastHeartbeat < 4_000, `${tag}: heartbeat strictly fresh (< 4000ms)`);
          timers.fireAll();
          const res = await runPromise;
          assert.equal(res.ok, false, `${tag}: unmasked wall timeout fails`);
          assert.equal(res.error.code, 'CANCELLED', `${tag}: unmasked wall timeout CANCELLED`);
          stats.wallTimeoutCancelled++;
        } else if (scenario === 9) {
          // Unmasked heartbeat timeout: elapsed = 4_000 >= heartbeatMs while elapsed < wallTimeMs (10_000)
          nowMs += 4_000;
          timers.fireAll();
          const res = await runPromise;
          assert.equal(res.ok, false, `${tag}: unmasked heartbeat timeout fails`);
          assert.equal(res.error.code, 'CANCELLED', `${tag}: unmasked heartbeat timeout CANCELLED`);
          stats.heartbeatTimeoutCancelled++;
        } else if (scenario === 10) {
          nowMs -= 1;
          workerHandlers.message({ v: 1, kind: 'ready', jobId: activeJobId, generation: campaign });
          const res = await runPromise;
          assert.equal(res.ok, false, `${tag}: backward clock fails`);
          assert.equal(res.error.code, 'CANCELLED', `${tag}: backward clock CANCELLED`);
          stats.clockRollbackCancelled++;
        } else if (scenario === 11) {
          externalAc.abort();
          const res = await runPromise;
          assert.equal(res.ok, false, `${tag}: external abort fails`);
          assert.equal(res.error.code, 'CANCELLED', `${tag}: external abort CANCELLED`);
          stats.externalAbortCancelled++;
        } else if (scenario === 12) {
          if (campaign < scenarioCount) runner.cancel();
          else runner.resume();
          const res = await runPromise;
          assert.equal(res.ok, false, `${tag}: cancel/resume fails`);
          assert.equal(res.error.code, 'CANCELLED', `${tag}: cancel/resume CANCELLED`);
          stats.cancelled++;
        } else {
          ownerActive = false;
          revokeListener();
          const res = await runPromise;
          assert.equal(res.ok, false, `${tag}: revocation fails`);
          assert.equal(res.error.code, 'LOCKED', `${tag}: revocation LOCKED`);
          stats.revoked++;
        }
        assert.equal(workerTerminated, true, `${tag}: worker terminated`);
      }

      await new Promise(done => setImmediate(done));
      assert.equal(timers.active.size, 0, `${tag}: all fake timers cleared after retirement`);

      // Live single-use consent replay BEFORE dispose() MUST fail with INVALID_INPUT (not LOCKED!)
      const liveReplay = await runner.run(token, async () => new Uint8Array([1]));
      assert.equal(liveReplay.ok, false, `${tag}: live replay of consumed consent token fails`);
      assert.equal(liveReplay.error.code, 'INVALID_INPUT', `${tag}: live consent replay INVALID_INPUT`);
      stats.liveConsentReplayRefused++;

      // Dispose locks permanently
      await runner.dispose();
      const afterDispose = await runner.run(token, async () => new Uint8Array([1]));
      assert.equal(afterDispose.ok, false, `${tag}: post-dispose run fails`);
      assert.equal(afterDispose.error.code, 'LOCKED', `${tag}: post-dispose LOCKED`);
    } finally {
      inputPayload.fill(0);
      inputSnap.fill(0);
      if (releaseTerminate) releaseTerminate();
      await runner.dispose();
      await runner2.dispose();
    }
  }

  for (const [metric, count] of Object.entries(stats)) {
    assert.ok(count > 0, `seed=${SEED}: non-vacuous runner coverage ${metric}=${count} must be > 0`);
  }
});
