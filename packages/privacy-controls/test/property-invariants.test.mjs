import test from 'node:test';
import assert from 'node:assert/strict';
import { createSweepReminders, validateLocalSweepPlan } from '../index.ts';
import { FOREIGN, clock as createClock, consent, scope, setup } from './support/native-vault.mjs';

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

test('privacy-controls PBT: validateLocalSweepPlan full u256 bounds, strict asset ordering, idempotence, and negative refusals', () => {
  const next = mulberry32(SEED);

  const pinnedPlans = [
    {
      format: 'p2p-offramp-local-sweep-plan',
      version: 1,
      chain: 'evm',
      networkId: 'local-31337',
      account: '0x' + '11'.repeat(20),
      accountGeneration: 0,
      destination: '0x' + '22'.repeat(20),
      assets: [{ id: 'asset-00', amountCap: '1' }],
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

  let swappedRefused = 0;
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

    // Out-of-order and duplicate asset IDs MUST be refused with INVALID_INPUT
    if (raw.assets.length >= 2) {
      const swapped = [...raw.assets];
      [swapped[0], swapped[1]] = [swapped[1], swapped[0]];
      const swapRes = validateLocalSweepPlan({ ...raw, assets: swapped });
      assert.equal(swapRes.ok, false, `${tag}: swapped asset order fails`);
      assert.equal(swapRes.error.code, 'INVALID_INPUT', `${tag}: swapped asset order INVALID_INPUT`);
      swappedRefused++;

      const duped = [raw.assets[0], raw.assets[0]];
      const dupRes = validateLocalSweepPlan({ ...raw, assets: duped });
      assert.equal(dupRes.ok, false, `${tag}: duplicate asset id fails`);
      assert.equal(dupRes.error.code, 'INVALID_INPUT', `${tag}: duplicate asset id INVALID_INPUT`);
    }
  }
  assert.ok(swappedRefused > 100, `seed=${SEED}: exercised strict asset ordering refusals=${swappedRefused}`);

  // Negative boundary refusals
  const base = pinnedPlans[0];
  const assets17 = Array.from({ length: 17 }, (_, idx) => ({ id: `a-${String(idx).padStart(2, '0')}`, amountCap: '1' }));
  const badPlans = [
    ['empty-assets', { ...base, assets: [] }, 'INVALID_INPUT'],
    ['17-assets', { ...base, assets: assets17 }, 'INVALID_INPUT'],
    ['zero-amountCap', { ...base, assets: [{ id: 'a', amountCap: '0' }] }, 'INVALID_INPUT'],
    ['u256+1-amountCap', { ...base, assets: [{ id: 'a', amountCap: (MAX_U256 + 1n).toString() }] }, 'INVALID_INPUT'],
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
  ];
  for (const [label, bad, code] of badPlans) {
    const res = validateLocalSweepPlan(bad);
    assert.equal(res.ok, false, `seed=${SEED} badPlan=${label}: fails`);
    assert.equal(res.error.code, code, `seed=${SEED} badPlan=${label}: ${code}`);
  }
});

test('privacy-controls PBT: createSweepReminders stateful G02 campaign projection, handle fencing, clock uncertainty, and foreign-record preservation', async t => {
  const next = mulberry32(SEED ^ 0x13572468);
  const stats = {
    created: 0,
    scheduled: 0,
    readyPrepared: 0,
    notReadyRefused: 0,
    expiredObserved: 0,
    cancelled: 0,
    staleHandleRefused: 0,
    clockUncertainBlocked: 0,
  };

  for (let campaign = 0; campaign < 6; campaign++) {
    const { vault, session } = await setup(t);
    // Plant a foreign preference record and verify it survives every encrypted sweep commit untouched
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

    // Independent shadow state machine
    let shadowState = null; // null | { generation, state: 'draft'|'scheduled'|'cancelled', notBefore, expiry, planExpiry }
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
      const expState = expectedProjectedState();
      assert.equal(v.state, expState, `${tag}: projected state`);
      if (expState === 'expired') stats.expiredObserved++;
    };

    const createFreshPlan = async tag => {
      const ttl = 8_000 + randomInt(next, 12_000);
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
      shadowState = { generation: nextGen, state: 'draft', notBefore: null, expiry: planExpiry, planExpiry };
      stats.created++;
    };

    try {
      // Initial load on empty vault returns null
      const emptyLoad = await reminders.load();
      assert.equal(emptyLoad.ok, true, `seed=${SEED} campaign=${campaign}: initial load ok`);
      assert.equal(emptyLoad.value, null, `seed=${SEED} campaign=${campaign}: initial load null`);

      await createFreshPlan(`seed=${SEED} campaign=${campaign} init`);
      await verifyInspect(`seed=${SEED} campaign=${campaign} init`);

      for (let step = 0; step < 24; step++) {
        const tag = `seed=${SEED} campaign=${campaign} step=${step}`;
        clk.advance(500 + randomInt(next, 2_000));
        const op = step === 0 ? 0 : randomInt(next, 6);

        if (op === 0) {
          // Schedule (step 0 always schedules a valid reachable ready window; later steps also probe invalid/expired)
          const remaining = shadowState.planExpiry - clk.state.wall;
          if (step > 0 && step % 5 === 0) {
            const badOrder = await reminders.schedule(currentHandle, clk.state.wall + 500, clk.state.wall + 500);
            assert.equal(badOrder.ok, false, `${tag}: notBefore >= expiry refused`);
            assert.equal(badOrder.error.code, 'INVALID_INPUT', `${tag}: notBefore >= expiry INVALID_INPUT`);
          } else if (shadowState.state === 'cancelled' || clk.state.wall >= shadowState.expiry) {
            const badSched = await reminders.schedule(currentHandle, clk.state.wall + 100, clk.state.wall + 500);
            assert.equal(badSched.ok, false, `${tag}: schedule on expired/cancelled refused`);
            assert.equal(badSched.error.code, 'EXPIRED', `${tag}: schedule EXPIRED`);
          } else if (remaining < 1000) {
            const pastPlan = await reminders.schedule(currentHandle, clk.state.wall + 100, shadowState.planExpiry + 1);
            assert.equal(pastPlan.ok, false, `${tag}: schedule past planExpiry refused`);
            assert.equal(pastPlan.error.code, 'EXPIRED', `${tag}: schedule past planExpiry EXPIRED`);
          } else {
            const notBefore = clk.state.wall + Math.min(800, Math.floor(remaining / 4));
            const expiry = Math.min(shadowState.planExpiry, notBefore + Math.max(3_000, Math.floor(remaining / 2)));
            const res = await reminders.schedule(currentHandle, notBefore, expiry);
            assert.equal(res.ok, true, `${tag}: valid schedule ok`);
            staleHandles.push(currentHandle);
            currentHandle = res.value.handle;
            shadowState = { ...shadowState, generation: shadowState.generation + 1, state: 'scheduled', notBefore, expiry };
            stats.scheduled++;
          }
        } else if (op === 1 || op === 2) {
          // prepareReady: succeeds ONLY when projected state === 'ready' && !shadowUncertain
          const proj = expectedProjectedState();
          const prep = await reminders.prepareReady(currentHandle);
          if (proj === 'ready' && !shadowUncertain) {
            assert.equal(prep.ok, true, `${tag}: prepareReady ok`);
            assert.equal(Object.isFrozen(prep.value), true, `${tag}: prepareReady frozen`);
            assert.equal(prep.value.requiresFreshWalletConsent, true, `${tag}: requiresFreshWalletConsent`);
            assert.equal(prep.value.executionSupported, false, `${tag}: executionSupported false`);
            stats.readyPrepared++;
          } else {
            assert.equal(prep.ok, false, `${tag}: prepareReady refused in state=${proj}`);
            assert.equal(prep.error.code, 'EXPIRED', `${tag}: prepareReady EXPIRED`);
            stats.notReadyRefused++;
          }
        } else if (op === 3) {
          // Cancel (idempotent when already cancelled, advances generation when transitioning)
          const wasCancelled = shadowState.state === 'cancelled';
          const res = await reminders.cancel(currentHandle);
          assert.equal(res.ok, true, `${tag}: cancel ok`);
          if (!wasCancelled) {
            staleHandles.push(currentHandle);
            shadowState = { ...shadowState, generation: shadowState.generation + 1, state: 'cancelled' };
            stats.cancelled++;
          }
          currentHandle = res.value.handle;
        } else if (op === 4) {
          // Create a fresh replacement plan (always allowed while clock is certain)
          await createFreshPlan(tag);
        } else if (op === 5 && staleHandles.length > 0) {
          // Stale handle fencing: older-generation handles MUST fail with CONFLICT
          const stale = staleHandles[randomInt(next, staleHandles.length - 1)];
          const sInsp = await reminders.inspect(stale);
          assert.equal(sInsp.ok, false, `${tag}: stale handle inspect refused`);
          assert.equal(sInsp.error.code, 'CONFLICT', `${tag}: stale handle CONFLICT`);
          const sPrep = await reminders.prepareReady(stale);
          assert.equal(sPrep.ok, false, `${tag}: stale handle prepareReady refused`);
          assert.equal(sPrep.error.code, 'CONFLICT', `${tag}: stale handle prepareReady CONFLICT`);
          stats.staleHandleRefused++;
        } else {
          // Load returns a fresh valid handle for the current generation
          const loaded = await reminders.load();
          assert.equal(loaded.ok, true, `${tag}: load ok`);
          assert.notEqual(loaded.value, null, `${tag}: load non-null`);
          currentHandle = loaded.value;
        }

        await verifyInspect(`${tag} post`);
      }

      // Inject >1000ms wall-vs-monotonic clock drift and verify permanent fail-closed clockUncertain latch
      await createFreshPlan(`seed=${SEED} campaign=${campaign} pre-drift`);
      const schedBeforeDrift = await reminders.schedule(currentHandle, clk.state.wall + 100, clk.state.wall + 4_000);
      assert.equal(schedBeforeDrift.ok, true, `seed=${SEED} campaign=${campaign}: schedule pre-drift ok`);
      currentHandle = schedBeforeDrift.value.handle;
      shadowState = { ...shadowState, generation: shadowState.generation + 1, state: 'scheduled', notBefore: clk.state.wall + 100, expiry: clk.state.wall + 4_000 };

      clk.state.wall += 2_000; // wall jumps 2000ms while mono jumps 0ms -> |delta| = 2000 > 1000
      shadowUncertain = true;
      await verifyInspect(`seed=${SEED} campaign=${campaign} post-drift`);
      const blockedPrep = await reminders.prepareReady(currentHandle);
      assert.equal(blockedPrep.ok, false, `seed=${SEED} campaign=${campaign}: prepareReady blocked on clock drift`);
      assert.equal(blockedPrep.error.code, 'EXPIRED', `seed=${SEED} campaign=${campaign}: clock drift EXPIRED`);
      stats.clockUncertainBlocked++;

      // Foreign preference record survived untouched across all encrypted commits
      const listed = await vault.list(session.sessionId);
      assert.equal(listed.ok, true, `seed=${SEED} campaign=${campaign}: vault.list ok`);
      const foreignRow = listed.value.find(r => r.id === FOREIGN.id);
      assert.deepEqual(foreignRow, FOREIGN, `seed=${SEED} campaign=${campaign}: foreign preference preserved intact`);
    } finally {
      reminders.dispose();
    }
  }

  for (const [metric, count] of Object.entries(stats)) {
    assert.ok(count > 0, `seed=${SEED}: non-vacuous sweep coverage ${metric}=${count} must be > 0`);
  }
});
