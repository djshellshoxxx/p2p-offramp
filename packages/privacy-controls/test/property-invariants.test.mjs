import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDecoyProfile,
  createDuressController,
  createSweepReminders,
  validateLocalSweepPlan,
} from '../index.ts';
import { DECOY_PASS, FOREIGN, REAL_PASS, clock as createClock, consent, scope, setup } from './support/native-vault.mjs';

const SEED = 0x59ee9001;
const MAX_U256 = (1n << 256n) - 1n;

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
  return value > MAX_U256 ? MAX_U256 : value;
}

function randomHex(next, bytes) {
  let out = '';
  for (let i = 0; i < bytes; i++) out += Math.floor(next() * 256).toString(16).padStart(2, '0');
  return out;
}

function randomNonZeroAddress(next) {
  while (true) {
    const h = randomHex(next, 20);
    if (!/^0{40}$/.test(h)) return '0x' + h;
  }
}

test('privacy-controls PBT: validateLocalSweepPlan full u256 bounds, deep asset ordering, text ceilings, and hostile reflection', () => {
  const next = mulberry32(SEED);

  const pinnedPlans = [
    {
      format: 'p2p-offramp-local-sweep-plan',
      version: 1,
      chain: 'evm',
      networkId: 'a'.repeat(256), // exact max text length 256
      account: '0x' + '11'.repeat(20),
      accountGeneration: 0,
      destination: '0x' + '22'.repeat(20),
      assets: [{ id: 'a'.repeat(64), amountCap: '1' }], // exact max asset.id length 64
      feeCap: '0',
      expiresAt: 1,
      nonce: '0'.repeat(64),
      policyRevision: 1,
    },
    {
      format: 'p2p-offramp-local-sweep-plan',
      version: 1,
      chain: 'evm',
      networkId: 'local-31337',
      account: '0x' + 'ff'.repeat(20),
      accountGeneration: Number.MAX_SAFE_INTEGER,
      destination: '0x' + 'ee'.repeat(20),
      assets: Array.from({ length: 16 }, (_, idx) => ({
        id: `asset-${String(idx).padStart(2, '0')}`,
        amountCap: MAX_U256.toString(),
      })),
      feeCap: MAX_U256.toString(),
      expiresAt: Number.MAX_SAFE_INTEGER,
      nonce: 'f'.repeat(64),
      policyRevision: Number.MAX_SAFE_INTEGER,
    },
  ];

  const plans = [...pinnedPlans];
  for (let i = 0; i < 150; i++) {
    const assetCount = 1 + randomInt(next, 15);
    const idSet = new Set();
    while (idSet.size < assetCount) {
      idSet.add(`tok:${String(randomInt(next, 999)).padStart(3, '0')}`);
    }
    const sortedIds = [...idSet].sort();
    const assets = sortedIds.map(id => {
      const cap = randomBigIntBits(next, 256);
      return { id, amountCap: (cap === 0n ? 1n : cap).toString() };
    });
    plans.push({
      format: 'p2p-offramp-local-sweep-plan',
      version: 1,
      chain: 'evm',
      networkId: `evm:${1 + randomInt(next, 99999)}`,
      account: randomNonZeroAddress(next),
      accountGeneration: randomInt(next, 1_000_000),
      destination: randomNonZeroAddress(next),
      assets,
      feeCap: randomBigIntBits(next, 256).toString(),
      expiresAt: 1 + randomInt(next, 10_000_000),
      nonce: randomHex(next, 32),
      policyRevision: 1 + randomInt(next, 1_000_000),
    });
  }

  let deepSwappedRefused = 0;
  for (let i = 0; i < plans.length; i++) {
    const raw = plans[i];
    const tag = `seed=${SEED} plan-case=${i}`;
    const res = validateLocalSweepPlan(raw);
    assert.equal(res.ok, true, `${tag}: valid plan ok`);
    const plan = res.value;
    assert.equal(Object.isFrozen(plan), true, `${tag}: plan frozen`);
    assert.equal(Object.isFrozen(plan.assets), true, `${tag}: assets frozen`);
    for (const a of plan.assets) assert.equal(Object.isFrozen(a), true, `${tag}: asset ${a.id} frozen`);
    assert.deepEqual(plan, raw, `${tag}: exact field preservation`);

    // Idempotent roundtrip
    const rt = validateLocalSweepPlan(plan);
    assert.equal(rt.ok, true, `${tag}: roundtrip ok`);
    assert.deepEqual(rt.value, plan, `${tag}: roundtrip exact`);

    // Swap a seeded adjacent pair (j-1, j) across full array length to catch i===1-only ordering checks
    if (raw.assets.length >= 2) {
      const swapIdx = 1 + randomInt(next, raw.assets.length - 2);
      const swapped = [...raw.assets];
      [swapped[swapIdx - 1], swapped[swapIdx]] = [swapped[swapIdx], swapped[swapIdx - 1]];
      const swapRes = validateLocalSweepPlan({ ...raw, assets: swapped });
      assert.equal(swapRes.ok, false, `${tag}: swapped adjacent [${swapIdx - 1},${swapIdx}] fails`);
      assert.equal(swapRes.error.code, 'INVALID_INPUT', `${tag}: swapped adjacent INVALID_INPUT`);
      if (swapIdx > 1) deepSwappedRefused++;

      const duped = [...raw.assets];
      duped[swapIdx] = duped[swapIdx - 1];
      const dupRes = validateLocalSweepPlan({ ...raw, assets: duped });
      assert.equal(dupRes.ok, false, `${tag}: duplicate asset id at ${swapIdx} fails`);
      assert.equal(dupRes.error.code, 'INVALID_INPUT', `${tag}: duplicate asset id INVALID_INPUT`);
    }
  }
  assert.ok(deepSwappedRefused > 50, `seed=${SEED}: exercised deep adjacent asset swaps=${deepSwappedRefused}`);

  // Negative & text ceiling & hostile reflection boundaries
  const base = pinnedPlans[0];
  const assets17 = Array.from({ length: 17 }, (_, idx) => ({ id: `a-${String(idx).padStart(2, '0')}`, amountCap: '1' }));
  const badPlans = [
    ['empty-assets', { ...base, assets: [] }, 'INVALID_INPUT'],
    ['17-assets', { ...base, assets: assets17 }, 'INVALID_INPUT'],
    ['asset-id-65', { ...base, assets: [{ id: 'a'.repeat(65), amountCap: '1' }] }, 'LIMIT_EXCEEDED'],
    ['networkId-257', { ...base, networkId: 'n'.repeat(257) }, 'LIMIT_EXCEEDED'],
    ['zero-amountCap', { ...base, assets: [{ id: 'a', amountCap: '0' }] }, 'INVALID_INPUT'],
    ['u256+1-amountCap', { ...base, assets: [{ id: 'a', amountCap: (MAX_U256 + 1n).toString() }] }, 'INVALID_INPUT'],
    ['u256+1-feeCap', { ...base, feeCap: (MAX_U256 + 1n).toString() }, 'INVALID_INPUT'],
    ['79-digits-feeCap', { ...base, feeCap: '1' + '0'.repeat(78) }, 'INVALID_INPUT'],
    ['leading-zero-fee', { ...base, feeCap: '01' }, 'INVALID_INPUT'],
    ['negative-fee', { ...base, feeCap: '-1' }, 'INVALID_INPUT'],
    ['zero-account', { ...base, account: '0x' + '0'.repeat(40) }, 'INVALID_INPUT'],
    ['zero-destination', { ...base, destination: '0x' + '0'.repeat(40) }, 'INVALID_INPUT'],
    ['upper-address', { ...base, destination: '0x' + 'AA'.repeat(20) }, 'INVALID_INPUT'],
    ['upper-nonce', { ...base, nonce: 'A'.repeat(64) }, 'INVALID_INPUT'],
    ['expiresAt-0', { ...base, expiresAt: 0 }, 'INVALID_INPUT'],
    ['policyRevision-0', { ...base, policyRevision: 0 }, 'INVALID_INPUT'],
    ['neg0-gen', { ...base, accountGeneration: -0 }, 'INVALID_INPUT'],
    ['version-2', { ...base, version: 2 }, 'UNSUPPORTED_VERSION'],
    ['chain-solana', { ...base, chain: 'solana' }, 'UNSUPPORTED_PROVIDER'],
    ['extra-key', { ...base, extra: 1 }, 'INVALID_INPUT'],
    ['non-plain-proto', Object.assign(Object.create({ p: 1 }), base), 'INVALID_INPUT'],
    ['symbol-key', { ...base, [Symbol('s')]: 1 }, 'INVALID_INPUT'],
    ['sparse-assets', { ...base, assets: new Array(1) }, 'INVALID_INPUT'],
  ];
  for (const [label, bad, code] of badPlans) {
    const res = validateLocalSweepPlan(bad);
    assert.equal(res.ok, false, `seed=${SEED} badPlan=${label}: fails`);
    assert.equal(res.error.code, code, `seed=${SEED} badPlan=${label}: ${code}`);
  }

  let getterHits = 0;
  const getterPlan = Object.defineProperty({ ...base }, 'feeCap', { enumerable: true, get() { getterHits++; return '0'; } });
  const gRes = validateLocalSweepPlan(getterPlan);
  assert.equal(gRes.ok, false, `seed=${SEED}: hostile getter plan fails`);
  assert.equal(gRes.error.code, 'INVALID_INPUT', `seed=${SEED}: hostile getter plan INVALID_INPUT`);
  assert.equal(getterHits, 0, `seed=${SEED}: zero getter hits`);
});

test('privacy-controls PBT: createSweepReminders stateful G02 campaign exact boundaries, handle fencing, clock thresholds, and foreign-record preservation', async t => {
  const next = mulberry32(SEED ^ 0x13572468);
  const stats = {
    created: 0,
    scheduled: 0,
    readyPrepared: 0,
    notReadyScheduledRefused: 0,
    pastPlanRefused: 0,
    beforeAtRefused: 0,
    badOrderRefused: 0,
    exactNotBeforeReady: 0,
    exactExpiryRefused: 0,
    cancelled: 0,
    idempotentCancelChecked: 0,
    staleHandleRefused: 0,
    forgedHandleRefused: 0,
    clockDriftExact1000Certain: 0,
    clockUncertainBlocked: 0,
    clockBackwardBlocked: 0,
  };

  for (let campaign = 0; campaign < 5; campaign++) {
    const { vault, session } = await setup(t);
    const plantRes = await vault.commit(session.sessionId, session.revision, [{ op: 'put', record: FOREIGN }]);
    assert.equal(plantRes.ok, true, `seed=${SEED} campaign=${campaign}: plant foreign record`);

    const clk = createClock();
    const remRes = createSweepReminders({
      vault,
      session: { ...session, revision: plantRes.value },
      scope,
      isCurrent: () => true,
      clock: clk.port,
    });
    assert.equal(remRes.ok, true, `seed=${SEED} campaign=${campaign}: createSweepReminders ok`);
    const reminders = remRes.value;

    let shadowState = null; // { generation, state, notBefore, expiry, planExpiry, planInput, lastVaultRev }
    let currentHandle = null;
    const staleHandles = [];
    let shadowUncertain = false;

    const expectedProjectedState = () => {
      if (shadowState.state === 'cancelled') return 'cancelled';
      if (clk.state.wall >= shadowState.expiry) return 'expired';
      if (shadowState.state === 'scheduled' && !shadowUncertain && clk.state.wall >= shadowState.notBefore) return 'ready';
      return shadowState.state;
    };

    const verifyInspect = async tag => {
      if (!currentHandle) return;
      const insp = await reminders.inspect(currentHandle);
      assert.equal(insp.ok, true, `${tag}: inspect ok`);
      const v = insp.value;
      assert.equal(Object.isFrozen(v), true, `${tag}: view frozen`);
      assert.equal(v.requiresFreshReview, true, `${tag}: requiresFreshReview`);
      assert.equal(v.executionSupported, false, `${tag}: executionSupported false`);
      assert.equal(v.generation, shadowState.generation, `${tag}: generation`);
      assert.equal(v.notBefore, shadowState.notBefore, `${tag}: notBefore`);
      assert.equal(v.expiry, shadowState.expiry, `${tag}: expiry`);
      assert.equal(v.clockUncertain, shadowUncertain, `${tag}: clockUncertain`);
      assert.equal(v.state, expectedProjectedState(), `${tag}: projected state`);
    };

    const verifyReadyPlan = (prepValue, tag) => {
      assert.equal(Object.isFrozen(prepValue), true, `${tag}: prepareReady frozen`);
      assert.equal(prepValue.requiresFreshWalletConsent, true, `${tag}: requiresFreshWalletConsent`);
      assert.equal(prepValue.executionSupported, false, `${tag}: executionSupported false`);
      const p = prepValue.plan;
      assert.equal(Object.isFrozen(p), true, `${tag}: plan frozen`);
      assert.equal(Object.isFrozen(p.assets), true, `${tag}: plan.assets frozen`);
      assert.match(p.nonce, /^[0-9a-f]{64}$/, `${tag}: plan.nonce 64-hex`);
      assert.equal(p.destination, shadowState.planInput.destination, `${tag}: plan.destination matches`);
      assert.deepEqual(p.assets, shadowState.planInput.assets, `${tag}: plan.assets matches`);
      assert.equal(p.feeCap, shadowState.planInput.feeCap, `${tag}: plan.feeCap matches`);
      assert.equal(p.expiresAt, shadowState.planInput.expiresAt, `${tag}: plan.expiresAt matches`);
    };

    const createFreshPlan = async tag => {
      const ttl = 10_000 + randomInt(next, 10_000);
      const planExpiry = clk.state.wall + ttl;
      const planInput = {
        ...scope,
        destination: randomNonZeroAddress(next),
        assets: [{ id: 'ETH', amountCap: (1n + randomBigIntBits(next, 64)).toString() }],
        feeCap: randomBigIntBits(next, 32).toString(),
        expiresAt: planExpiry,
      };
      const res = await reminders.createPlan(planInput, consent);
      assert.equal(res.ok, true, `${tag}: createPlan ok`);
      assert.equal(res.value.persisted, true, `${tag}: persisted`);
      if (currentHandle) staleHandles.push(currentHandle);
      currentHandle = res.value.handle;
      const nextGen = shadowState ? shadowState.generation + 1 : 0;
      shadowState = {
        generation: nextGen,
        state: 'draft',
        notBefore: null,
        expiry: planExpiry,
        planExpiry,
        planInput,
        lastVaultRev: res.value.revision,
      };
      stats.created++;
    };

    try {
      const emptyLoad = await reminders.load();
      assert.equal(emptyLoad.ok, true, `seed=${SEED} campaign=${campaign}: initial load ok`);
      assert.equal(emptyLoad.value, null, `seed=${SEED} campaign=${campaign}: initial load null`);

      await createFreshPlan(`seed=${SEED} campaign=${campaign} init`);
      await verifyInspect(`seed=${SEED} campaign=${campaign} init`);

      // Deterministic exact-boundary phase probe per campaign:
      // 1. schedule negative bounds (notBefore >= expiry, before < at, end > plan.expiresAt)
      const bTag = `seed=${SEED} campaign=${campaign} boundaries`;
      const badOrder = await reminders.schedule(currentHandle, clk.state.wall + 500, clk.state.wall + 500);
      assert.equal(badOrder.ok, false, `${bTag}: notBefore === expiry refused`);
      assert.equal(badOrder.error.code, 'INVALID_INPUT', `${bTag}: notBefore === expiry INVALID_INPUT`);
      stats.badOrderRefused++;

      const beforeAt = await reminders.schedule(currentHandle, clk.state.wall - 1, clk.state.wall + 2_000);
      assert.equal(beforeAt.ok, false, `${bTag}: notBefore < at refused`);
      assert.equal(beforeAt.error.code, 'EXPIRED', `${bTag}: notBefore < at EXPIRED`);
      stats.beforeAtRefused++;

      const pastPlan = await reminders.schedule(currentHandle, clk.state.wall + 100, shadowState.planExpiry + 1);
      assert.equal(pastPlan.ok, false, `${bTag}: end > plan.expiresAt refused`);
      assert.equal(pastPlan.error.code, 'EXPIRED', `${bTag}: end > plan.expiresAt EXPIRED`);
      stats.pastPlanRefused++;

      // 2. Schedule [notBefore, expiry) and probe exact [notBefore - 1, notBefore, expiry - 1, expiry]
      const notBefore = clk.state.wall + 2_000;
      const expiry = clk.state.wall + 5_000;
      const schedRes = await reminders.schedule(currentHandle, notBefore, expiry);
      assert.equal(schedRes.ok, true, `${bTag}: schedule ok`);
      staleHandles.push(currentHandle);
      currentHandle = schedRes.value.handle;
      shadowState = { ...shadowState, generation: shadowState.generation + 1, state: 'scheduled', notBefore, expiry, lastVaultRev: schedRes.value.revision };
      stats.scheduled++;

      // Premature prepareReady while state === 'scheduled' at wall === notBefore - 1
      clk.advance(1_999);
      await verifyInspect(`${bTag} notBefore-1`);
      const earlyPrep = await reminders.prepareReady(currentHandle);
      assert.equal(earlyPrep.ok, false, `${bTag}: prepareReady at notBefore-1 refused`);
      assert.equal(earlyPrep.error.code, 'EXPIRED', `${bTag}: prepareReady at notBefore-1 EXPIRED`);
      stats.notReadyScheduledRefused++;

      // Exact wall === notBefore transitions to 'ready' and returns verified frozen plan
      clk.advance(1);
      await verifyInspect(`${bTag} exact-notBefore`);
      const exactReady = await reminders.prepareReady(currentHandle);
      assert.equal(exactReady.ok, true, `${bTag}: prepareReady at exact notBefore ok`);
      verifyReadyPlan(exactReady.value, `${bTag} exact-notBefore`);
      stats.readyPrepared++;
      stats.exactNotBeforeReady++;

      // Exact wall === expiry - 1 stays ready, then +1 -> exact expiry transitions to expired
      clk.advance(2_999);
      await verifyInspect(`${bTag} expiry-1`);
      const lastReady = await reminders.prepareReady(currentHandle);
      assert.equal(lastReady.ok, true, `${bTag}: prepareReady at expiry-1 ok`);
      verifyReadyPlan(lastReady.value, `${bTag} expiry-1`);

      clk.advance(1);
      await verifyInspect(`${bTag} exact-expiry`);
      const exactExp = await reminders.prepareReady(currentHandle);
      assert.equal(exactExp.ok, false, `${bTag}: prepareReady at exact expiry refused`);
      assert.equal(exactExp.error.code, 'EXPIRED', `${bTag}: prepareReady at exact expiry EXPIRED`);
      stats.exactExpiryRefused++;

      // 3. Seeded randomized stateful operations
      await createFreshPlan(`seed=${SEED} campaign=${campaign} fuzz-start`);
      for (let step = 0; step < 16; step++) {
        const tag = `seed=${SEED} campaign=${campaign} step=${step}`;
        clk.advance(200 + randomInt(next, 1_500));
        const op = randomInt(next, 5);

        if (op === 0) {
          const remaining = shadowState.planExpiry - clk.state.wall;
          if (shadowState.state === 'cancelled' || clk.state.wall >= shadowState.expiry || remaining < 500) {
            const bad = await reminders.schedule(
              currentHandle,
              clk.state.wall + 100,
              Math.max(shadowState.planExpiry + 1, clk.state.wall + 500),
            );
            assert.equal(bad.ok, false, `${tag}: invalid schedule refused`);
            assert.equal(bad.error.code, 'EXPIRED', `${tag}: invalid schedule EXPIRED`);
          } else {
            const nb = clk.state.wall + Math.floor(remaining / 4);
            const ex = Math.min(shadowState.planExpiry, nb + Math.max(200, Math.floor(remaining / 2)));
            const res = await reminders.schedule(currentHandle, nb, ex);
            assert.equal(res.ok, true, `${tag}: seeded schedule ok`);
            staleHandles.push(currentHandle);
            currentHandle = res.value.handle;
            shadowState = { ...shadowState, generation: shadowState.generation + 1, state: 'scheduled', notBefore: nb, expiry: ex, lastVaultRev: res.value.revision };
            stats.scheduled++;
          }
        } else if (op === 1) {
          const proj = expectedProjectedState();
          const prep = await reminders.prepareReady(currentHandle);
          if (proj === 'ready' && !shadowUncertain) {
            assert.equal(prep.ok, true, `${tag}: seeded prepareReady ok`);
            verifyReadyPlan(prep.value, tag);
            stats.readyPrepared++;
          } else {
            assert.equal(prep.ok, false, `${tag}: seeded prepareReady refused (${proj})`);
            assert.equal(prep.error.code, 'EXPIRED', `${tag}: seeded prepareReady EXPIRED`);
            if (proj === 'scheduled') stats.notReadyScheduledRefused++;
          }
        } else if (op === 2) {
          // Cancel + immediate idempotent second cancel check (revision unchanged, handle valid)
          const wasCancelled = shadowState.state === 'cancelled';
          const res = await reminders.cancel(currentHandle);
          assert.equal(res.ok, true, `${tag}: cancel ok`);
          if (!wasCancelled) {
            staleHandles.push(currentHandle);
            shadowState = { ...shadowState, generation: shadowState.generation + 1, state: 'cancelled', lastVaultRev: res.value.revision };
            stats.cancelled++;
          } else {
            assert.equal(res.value.revision, shadowState.lastVaultRev, `${tag}: idempotent cancel keeps revision unchanged`);
            stats.idempotentCancelChecked++;
          }
          currentHandle = res.value.handle;
          const idem = await reminders.cancel(currentHandle);
          assert.equal(idem.ok, true, `${tag}: immediate idempotent cancel ok`);
          assert.equal(idem.value.revision, shadowState.lastVaultRev, `${tag}: immediate idempotent cancel keeps revision`);
          currentHandle = idem.value.handle;
          stats.idempotentCancelChecked++;
        } else if (op === 3) {
          await createFreshPlan(tag);
        } else if (op === 4 && staleHandles.length > 0) {
          // Stale-handle fencing across ALL FOUR handle-taking methods + forged handle
          const stale = staleHandles[randomInt(next, staleHandles.length - 1)];
          for (const [mName, res] of [
            ['inspect', await reminders.inspect(stale)],
            ['prepareReady', await reminders.prepareReady(stale)],
            ['schedule', await reminders.schedule(stale, clk.state.wall + 100, clk.state.wall + 500)],
            ['cancel', await reminders.cancel(stale)],
          ]) {
            assert.equal(res.ok, false, `${tag}: stale handle ${mName} refused`);
            assert.equal(res.error.code, 'CONFLICT', `${tag}: stale handle ${mName} CONFLICT`);
          }
          stats.staleHandleRefused++;

          const forged = Object.freeze({ kind: 'local-sweep-reminder' });
          const fRes = await reminders.inspect(forged);
          assert.equal(fRes.ok, false, `${tag}: forged handle refused`);
          assert.equal(fRes.error.code, 'CONFLICT', `${tag}: forged handle CONFLICT`);
          stats.forgedHandleRefused++;
        } else {
          const loaded = await reminders.load();
          assert.equal(loaded.ok, true, `${tag}: load ok`);
          assert.notEqual(loaded.value, null, `${tag}: load non-null`);
          currentHandle = loaded.value;
        }
        await verifyInspect(`${tag} post`);
      }

      // 4. Exact clock-uncertainty thresholds: +1000ms certain vs +1001ms / backward wall / backward mono uncertain
      await createFreshPlan(`seed=${SEED} campaign=${campaign} drift-plan`);
      const dSched = await reminders.schedule(currentHandle, clk.state.wall + 500, clk.state.wall + 8_000);
      assert.equal(dSched.ok, true, `seed=${SEED} campaign=${campaign}: drift schedule ok`);
      currentHandle = dSched.value.handle;
      shadowState = { ...shadowState, generation: shadowState.generation + 1, state: 'scheduled', notBefore: clk.state.wall + 500, expiry: clk.state.wall + 8_000, lastVaultRev: dSched.value.revision };

      // Exact 1000ms drift is still within tolerance (clockUncertain === false)
      clk.state.wall += 1_000;
      await verifyInspect(`seed=${SEED} campaign=${campaign} drift-1000`);
      stats.clockDriftExact1000Certain++;

      if (campaign % 3 === 0) {
        // +1001ms drift (> 1000ms) latches clockUncertain permanently
        clk.state.wall += 1_001;
      } else if (campaign % 3 === 1) {
        // Backward wall clock (w < previousWall) latches clockUncertain permanently
        clk.state.wall -= 1;
        stats.clockBackwardBlocked++;
      } else {
        // Backward monotonic clock (m < previousMono) latches clockUncertain permanently
        clk.state.mono -= 1;
        stats.clockBackwardBlocked++;
      }
      shadowUncertain = true;
      await verifyInspect(`seed=${SEED} campaign=${campaign} post-drift`);

      // Post-drift prepareReady, schedule, and createPlan ALL fail EXPIRED
      const postPrep = await reminders.prepareReady(currentHandle);
      assert.equal(postPrep.ok, false, `seed=${SEED} campaign=${campaign}: post-drift prepareReady fails`);
      assert.equal(postPrep.error.code, 'EXPIRED', `seed=${SEED} campaign=${campaign}: post-drift prepareReady EXPIRED`);
      const postSched = await reminders.schedule(currentHandle, clk.state.wall + 100, clk.state.wall + 1_000);
      assert.equal(postSched.ok, false, `seed=${SEED} campaign=${campaign}: post-drift schedule fails`);
      assert.equal(postSched.error.code, 'EXPIRED', `seed=${SEED} campaign=${campaign}: post-drift schedule EXPIRED`);
      const postCreate = await reminders.createPlan({
        ...scope, destination: randomNonZeroAddress(next), assets: [{ id: 'ETH', amountCap: '1' }], feeCap: '0', expiresAt: clk.state.wall + 5_000,
      }, consent);
      assert.equal(postCreate.ok, false, `seed=${SEED} campaign=${campaign}: post-drift createPlan fails`);
      assert.equal(postCreate.error.code, 'EXPIRED', `seed=${SEED} campaign=${campaign}: post-drift createPlan EXPIRED`);
      stats.clockUncertainBlocked++;

      // Foreign preference record survived untouched across all encrypted commits
      const listed = await vault.list(session.sessionId);
      assert.equal(listed.ok, true, `seed=${SEED} campaign=${campaign}: vault.list ok`);
      assert.deepEqual(listed.value.find(r => r.id === FOREIGN.id), FOREIGN, `seed=${SEED} campaign=${campaign}: foreign preference intact`);
    } finally {
      reminders.dispose();
    }
  }

  for (const [metric, count] of Object.entries(stats)) {
    assert.ok(count > 0, `seed=${SEED}: non-vacuous sweep coverage ${metric}=${count} must be > 0`);
  }
});

test('privacy-controls PBT: createDecoyProfile & createDuressController enrollment, DecoyView non-authority, rate limit, and clock rollback', async t => {
  const next = mulberry32(SEED ^ 0xdec01100);
  const stats = {
    enrolled: 0,
    disabled: 0,
    disabledEnterRefused: 0,
    crossVaultDecoyRefused: 0,
    proxySignalRefused: 0,
    decoyOpened: 0,
    rateLimited: 0,
    clockRollbackClosed: 0,
  };

  for (let campaign = 0; campaign < 3; campaign++) {
    const tag = `seed=${SEED} duress-campaign=${campaign}`;
    const { vault, session } = await setup(t);
    const decoyPass = `${DECOY_PASS}-${campaign}-${randomInt(next, 9999)}`;
    const created = await createDecoyProfile(vault, decoyPass);
    assert.equal(created.ok, true, `${tag}: createDecoyProfile ok`);
    assert.equal(created.value.initialized, true, `${tag}: decoy initialized`);
    assert.equal(Object.isFrozen(created.value.decoy), true, `${tag}: decoy frozen`);
    assert.equal(created.value.decoy.readOnly, true, `${tag}: decoy readOnly`);

    let nowMs = 10_000;
    const ctrlRes = createDuressController({
      vault,
      normalSession: session,
      isCurrent: () => true,
      now: () => nowMs,
    });
    assert.equal(ctrlRes.ok, true, `${tag}: createDuressController ok`);
    const ctrl = ctrlRes.value;

    try {
      const initial = await ctrl.load();
      assert.equal(initial.ok, true, `${tag}: initial load ok`);
      assert.deepEqual(initial.value, { enabled: false, policyRevision: 0 }, `${tag}: initial unenrolled`);

      // Proxy(AbortSignal) hostile-reflection refusal with 0 trap hits
      let proxyHits = 0;
      const proxySignal = new Proxy(new AbortController().signal, {
        get() { proxyHits++; throw new Error('PROXY_SIGNAL'); },
      });
      const proxyRes = await ctrl.load(proxySignal);
      assert.equal(proxyRes.ok, false, `${tag}: Proxy(AbortSignal) fails`);
      assert.equal(proxyRes.error.code, 'INVALID_INPUT', `${tag}: Proxy(AbortSignal) INVALID_INPUT`);
      assert.equal(proxyHits, 0, `${tag}: Proxy(AbortSignal) zero trap hits`);
      stats.proxySignalRefused++;

      // Forged decoy descriptor, cross-vault real DecoyProfile, and missing consent MUST fail UNAUTHORIZED
      const forgedDecoy = Object.freeze({ kind: 'independent-local-decoy', profileId: created.value.profileId, readOnly: true });
      const badForged = await ctrl.enrollDuress(forgedDecoy, consent);
      assert.equal(badForged.ok, false, `${tag}: forged decoy refused`);
      assert.equal(badForged.error.code, 'UNAUTHORIZED', `${tag}: forged decoy UNAUTHORIZED`);

      if (campaign === 0) {
        const other = await setup(t);
        const otherDecoy = await createDecoyProfile(other.vault, `${DECOY_PASS}-foreign`);
        assert.equal(otherDecoy.ok, true, `${tag}: foreign vault decoy created`);
        const crossVault = await ctrl.enrollDuress(otherDecoy.value.decoy, consent);
        assert.equal(crossVault.ok, false, `${tag}: cross-vault decoy refused`);
        assert.equal(crossVault.error.code, 'UNAUTHORIZED', `${tag}: cross-vault decoy UNAUTHORIZED`);
        stats.crossVaultDecoyRefused++;
      }

      const badConsent = await ctrl.enrollDuress(created.value.decoy, { explainedLimits: true, explicit: false });
      assert.equal(badConsent.ok, false, `${tag}: missing consent refused`);
      assert.equal(badConsent.error.code, 'UNAUTHORIZED', `${tag}: missing consent UNAUTHORIZED`);

      // Enroll -> Disable -> verify enterCredential fails while disabled with MATCHING revision (2) -> Re-enroll (3)
      const e1 = await ctrl.enrollDuress(created.value.decoy, consent);
      assert.equal(e1.ok, true, `${tag}: enroll 1 ok`);
      assert.equal(e1.value.policyRevision, 1, `${tag}: enroll 1 rev=1`);
      stats.enrolled++;

      const d1 = await ctrl.disableDuress(consent);
      assert.equal(d1.ok, true, `${tag}: disable ok`);
      assert.equal(d1.value.policyRevision, 2, `${tag}: disable rev=2`);
      stats.disabled++;

      const disabledEnter = await ctrl.enterCredential({ purpose: 'decoy', passphrase: decoyPass }, 2);
      assert.equal(disabledEnter.ok, false, `${tag}: enterCredential while disabled fails`);
      assert.equal(disabledEnter.error.code, 'CONFLICT', `${tag}: enterCredential while disabled CONFLICT`);
      stats.disabledEnterRefused++;

      nowMs += 1_000;
      const e2 = await ctrl.enrollDuress(created.value.decoy, consent);
      assert.equal(e2.ok, true, `${tag}: re-enroll ok`);
      assert.equal(e2.value.policyRevision, 3, `${tag}: re-enroll rev=3`);

      // Wrong policyRevision -> CONFLICT; wrong purpose -> UNSUPPORTED_PROVIDER
      const wrongRev = await ctrl.enterCredential({ purpose: 'decoy', passphrase: decoyPass }, 2);
      assert.equal(wrongRev.ok, false, `${tag}: wrong policyRevision refused`);
      assert.equal(wrongRev.error.code, 'CONFLICT', `${tag}: wrong policyRevision CONFLICT`);

      const wrongPurpose = await ctrl.enterCredential({ purpose: 'normal', passphrase: decoyPass }, 3);
      assert.equal(wrongPurpose.ok, false, `${tag}: wrong purpose refused`);
      assert.equal(wrongPurpose.error.code, 'UNSUPPORTED_PROVIDER', `${tag}: wrong purpose UNSUPPORTED_PROVIDER`);

      if (campaign === 0) {
        const viewRes = await ctrl.enterCredential({ purpose: 'decoy', passphrase: decoyPass }, 3);
        assert.equal(viewRes.ok, true, `${tag}: valid decoy credential ok`);
        assert.equal(Object.isFrozen(viewRes.value), true, `${tag}: DecoyView frozen`);
        assert.deepEqual(viewRes.value, {
          mode: 'decoy-session',
          profileId: created.value.profileId,
          readOnly: true,
          demo: true,
          walletAuthority: false,
          notificationsHidden: true,
        }, `${tag}: exact DecoyView non-authority flags`);
        assert.equal(ctrl.inspect().phase, 'decoy-session', `${tag}: phase decoy-session`);
        assert.equal(ctrl.inspect().notificationsHidden, true, `${tag}: notifications hidden`);
        stats.decoyOpened++;
      } else if (campaign === 1) {
        nowMs -= 1;
        const rolled = await ctrl.enrollDuress(created.value.decoy, consent);
        assert.equal(rolled.ok, false, `${tag}: clock rollback fails`);
        assert.equal(rolled.error.code, 'EXPIRED', `${tag}: clock rollback EXPIRED`);
        assert.equal(ctrl.inspect().phase, 'closed', `${tag}: closed after rollback`);
        stats.clockRollbackClosed++;
      } else {
        for (let attempt = 0; attempt < 6; attempt++) {
          const unlocked = await vault.unlock(session.profileId, REAL_PASS);
          assert.equal(unlocked.ok, true, `${tag} attempt=${attempt}: re-unlock normal ok`);
          const c = createDuressController({ vault, normalSession: unlocked.value, isCurrent: () => true, now: () => nowMs });
          assert.equal(c.ok, true, `${tag} attempt=${attempt}: fresh controller ok`);
          try {
            const res = await c.value.enterCredential({ purpose: 'decoy', passphrase: 'wrong-decoy-passphrase-12345' }, 3);
            assert.equal(res.ok, false, `${tag} attempt=${attempt}: fails`);
            if (attempt < 5) {
              assert.equal(res.error.code, 'UNAUTHORIZED', `${tag} attempt=${attempt}: UNAUTHORIZED`);
            } else {
              assert.equal(res.error.code, 'LIMIT_EXCEEDED', `${tag} attempt=${attempt}: 6th attempt LIMIT_EXCEEDED`);
              stats.rateLimited++;
            }
          } finally {
            c.value.dispose();
          }
        }
      }
    } finally {
      ctrl.dispose();
    }
  }

  for (const [metric, count] of Object.entries(stats)) {
    assert.ok(count > 0, `seed=${SEED}: non-vacuous duress coverage ${metric}=${count} must be > 0`);
  }
});
