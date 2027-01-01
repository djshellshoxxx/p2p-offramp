import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_TRANSPORT_OBSERVERS,
  MAX_TRANSPORT_PERMITS,
  SessionTransportPolicy,
} from '../index.ts';

const MODES = ['ordinary', 'strict'];
const COVERAGES = ['direct', 'verified-private', 'unknown', 'unsupported'];
const CHANNELS = ['rpc', 'relay', 'map', 'proof', 'update', 'wallet'];
const APP_CHANNELS = ['rpc', 'relay', 'map', 'proof', 'update'];
const METHODS = ['read', 'publish'];

function createPrng(seed) {
  let state = seed >>> 0;
  const nextU32 = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  const nextInt = (min, max) => min + (nextU32() % (max - min + 1));
  const pick = list => list[nextU32() % list.length];
  return { nextU32, nextInt, pick };
}

function createFixtureRegistry() {
  let epoch = 0;
  const rootListeners = new Set();
  const activeGrants = new Set();
  const channelConfig = new Map(CHANNELS.map(ch => [ch, {
    coverage: 'direct',
    adapterId: `adapter-${ch}`,
    url: ch === 'relay' ? 'wss://relay.example.invalid/ws' : `https://${ch}.example.invalid/api`,
    expiresAt: 100_000,
    directConsent: true,
    methods: ['read', 'publish'],
  }]));

  const registry = {
    configFor(ch) { return channelConfig.get(ch); },
    inspect(ch) {
      const cfg = channelConfig.get(ch);
      if (!cfg) return null;
      return {
        channel: ch,
        coverage: cfg.coverage,
        adapterId: cfg.adapterId,
        expiresAt: cfg.coverage === 'unknown' || cfg.coverage === 'unsupported' ? null : cfg.expiresAt,
      };
    },
    capture(request, owner) {
      const cfg = channelConfig.get(request.channel);
      if (!cfg || request.endpointId !== `${request.channel}-ep`) return null;
      const myEpoch = epoch;
      const grantListeners = new Set();
      let live = true;
      const snapshotData = {
        version: 1,
        request: { ...request },
        endpoint: {
          id: request.endpointId,
          channel: request.channel,
          url: cfg.url,
          adapterId: cfg.adapterId,
          methods: [...cfg.methods],
        },
        evidence: this.inspect(request.channel),
        directConsent: cfg.directConsent,
      };
      const grant = {
        owner,
        snapshot: () => structuredClone(snapshotData),
        current: who => live && who === owner && myEpoch === epoch,
        subscribeInvalidation: fn => {
          grantListeners.add(fn);
          return () => grantListeners.delete(fn);
        },
        dispose: () => {
          live = false;
          activeGrants.delete(grant);
        },
        invalidate: () => {
          for (const fn of [...grantListeners]) fn();
        },
      };
      activeGrants.add(grant);
      return grant;
    },
    subscribeInvalidation(fn) {
      rootListeners.add(fn);
      return () => rootListeners.delete(fn);
    },
    triggerRegistryChange() {
      epoch++;
      for (const fn of [...rootListeners]) fn();
      for (const grant of [...activeGrants]) grant.invalidate();
    },
  };
  return registry;
}

test('PBT: SessionTransportPolicy exhaustive mode x coverage x consent x channel x method matrix and expectedURL canonicalization/binding', async () => {
  const seed = 0x70500001;
  let allowedHits = 0;
  let blockedHits = 0;
  let unavailableHits = 0;
  let walletRefusedHits = 0;
  let urlPassHits = 0;
  let urlRefuseHits = 0;
  let getterHits = 0;

  // 1. Exhaustive 2 x 4 x 2 x 6 x 2 = 192 combination policy matrix
  for (const mode of MODES) {
    for (const coverage of COVERAGES) {
      for (const directConsent of [true, false]) {
        for (const channel of CHANNELS) {
          for (const method of METHODS) {
            const tag = `seed=0x${seed.toString(16)} tag=matrix-${mode}-${coverage}-${directConsent}-${channel}-${method}`;
            const reg = createFixtureRegistry();
            const cfg = reg.configFor(channel);
            cfg.coverage = coverage;
            cfg.directConsent = directConsent;
            cfg.expiresAt = 50_000;
            let now = 1_000;
            const broker = new SessionTransportPolicy({ trustedRegistry: reg, now: () => now });
            try {
              if (mode === 'strict') assert.equal(broker.setMode('strict'), undefined, `${tag}: setMode strict`);
              const req = { channel, endpointId: `${channel}-ep`, method };
              const res = broker.authorize(req);

              if (channel === 'wallet') {
                assert.equal(res, 'INVALID_ENDPOINT', `${tag}: wallet channel never authorized`);
                walletRefusedHits++;
              } else if (coverage === 'unsupported') {
                assert.equal(res, 'ROUTE_UNAVAILABLE', `${tag}: unsupported -> ROUTE_UNAVAILABLE`);
                unavailableHits++;
              } else if (coverage === 'unknown' || (mode === 'strict' && coverage !== 'verified-private') || (coverage === 'direct' && !directConsent)) {
                assert.equal(res, 'POLICY_BLOCKED', `${tag}: blocked policy combination`);
                blockedHits++;
              } else {
                assert.equal(typeof res, 'object', `${tag}: authorized permit object`);
                assert.equal(Object.isFrozen(res), true, `${tag}: permit frozen`);
                assert.equal(broker.isCurrent(res), true, `${tag}: permit current`);
                // Cloned permit object must NOT satisfy identity-keyed Weak/Map lookup
                assert.equal(broker.isCurrent({ ...res }), false, `${tag}: cloned permit rejected`);
                assert.equal(broker.capture({ ...res }), 'CANCELLED', `${tag}: cloned permit capture rejected`);

                // Capture with case-normalized matching expectedURL succeeds!
                const upperScheme = cfg.url.replace(/^https:/, 'HTTPS:').replace(/^wss:/, 'WSS:');
                const captured = broker.capture(res, { expectedURL: upperScheme });
                assert.equal(typeof captured, 'object', `${tag}: matching canonical expectedURL captures`);
                assert.equal(Object.isFrozen(captured), true, `${tag}: scope frozen`);
                // Second capture of same permit MUST fail CANCELLED (single-use permit)
                assert.equal(broker.capture(res), 'CANCELLED', `${tag}: second capture refused`);
                const runRes = await captured.run(async () => 'ok-payload');
                assert.deepEqual(runRes, { ok: true, value: 'ok-payload' }, `${tag}: scope.run succeeds`);
                // Second run on same scope MUST fail CANCELLED (single-shot scope)
                assert.deepEqual(await captured.run(async () => 'second'), { ok: false, error: 'CANCELLED' }, `${tag}: second run refused`);
                captured.dispose();
                allowedHits++;
                urlPassHits++;
              }
            } finally {
              broker.dispose();
            }
          }
        }
      }
    }
  }

  assert.equal(walletRefusedHits, 32, `seed=0x${seed.toString(16)} tag=cov-matrix-wallet`);
  assert.equal(unavailableHits, 40, `seed=0x${seed.toString(16)} tag=cov-matrix-unavail`);
  assert.equal(blockedHits, 70, `seed=0x${seed.toString(16)} tag=cov-matrix-blocked`);
  assert.equal(allowedHits, 50, `seed=0x${seed.toString(16)} tag=cov-matrix-allowed`);
  assert.equal(urlPassHits, 50, `seed=0x${seed.toString(16)} tag=cov-url-pass`);

  // 2. Hostile expectedURL variations on capture(): mismatch, http/ws, creds, bare '@', fragment, control char, inherited, getter
  const badUrlOptions = [
    ['mismatch-host', { expectedURL: 'https://other.example.invalid/api' }],
    ['plain-http', { expectedURL: 'http://rpc.example.invalid/api' }],
    ['plain-ws', { expectedURL: 'ws://rpc.example.invalid/api' }],
    ['creds', { expectedURL: 'https://u:p@rpc.example.invalid/api' }],
    ['empty-creds-at', { expectedURL: 'https://@rpc.example.invalid/api' }],
    ['fragment', { expectedURL: 'https://rpc.example.invalid/api#frag' }],
    ['control-char', { expectedURL: 'https://rpc.example.invalid/api\n' }],
    ['inherited', Object.create({ expectedURL: 'https://rpc.example.invalid/api' })],
    ['getter', Object.defineProperty({}, 'expectedURL', { enumerable: true, get() { getterHits++; return 'https://rpc.example.invalid/api'; } })],
  ];
  for (const [label, opts] of badUrlOptions) {
    const reg = createFixtureRegistry();
    const broker = new SessionTransportPolicy({ trustedRegistry: reg, now: () => 1_000 });
    try {
      const p = broker.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' });
      assert.equal(typeof p, 'object', `seed=0x${seed.toString(16)} tag=badurl-auth-${label}`);
      assert.equal(broker.capture(p, opts), 'INVALID_ENDPOINT', `seed=0x${seed.toString(16)} tag=badurl-cap-${label}`);
      // Failed capture MUST drop the permit immediately!
      assert.equal(broker.isCurrent(p), false, `seed=0x${seed.toString(16)} tag=badurl-dropped-${label}`);
      urlRefuseHits++;
    } finally {
      broker.dispose();
    }
  }
  assert.equal(urlRefuseHits, badUrlOptions.length, `seed=0x${seed.toString(16)} tag=cov-bad-url`);
  assert.equal(getterHits, 0, `seed=0x${seed.toString(16)} tag=cov-bad-url-getter-hits`);
});

test('PBT: SessionTransportPolicy multi-seed PRNG stateful lifecycle campaign (generations, expiry, revoke, limits, observers, rollback)', async () => {
  const seeds = [0x70500002, 0x70500003, 0x70500004];
  let authOkHits = 0;
  let authBlockedAdapterHits = 0;
  let authExpiredHits = 0;
  let modeSwitchHits = 0;
  let invalidateHits = 0;
  let revokeAdapterHits = 0;
  let regChangeResetHits = 0;
  let expiryBoundaryRevokedHits = 0;
  let runOkHits = 0;
  let runFailBlocksAdapterHits = 0;
  let permitLimitHits = 0;
  let observerLimitHits = 0;
  let clockRollbackDisposedHits = 0;

  for (const seed of seeds) {
    const rng = createPrng(seed);
    const reg = createFixtureRegistry();
    let now = 1_000;
    const broker = new SessionTransportPolicy({ trustedRegistry: reg, now: () => now });

    // Independent reference model
    let modelMode = 'ordinary';
    let modelGen = 0;
    const blockedAdapters = new Set();
    const livePermits = []; // { permit, scope, channel, adapterId, expiresAt, captured, used }
    let observerCount = 0;
    const unsub = broker.subscribeInvalidation(() => { observerCount++; });

    const retireAllModel = () => {
      modelGen++;
      livePermits.length = 0;
    };

    try {
      for (let step = 0; step < 65; step++) {
        const tag = `seed=0x${seed.toString(16)} tag=tp-step-${step}`;
        const roll = rng.nextInt(0, 99);
        const ch = rng.pick(APP_CHANNELS);
        const cfg = reg.configFor(ch);

        if (roll < 34) {
          // Authorize on randomized channel with randomized coverage/consent/expiry
          cfg.coverage = rng.pick(['verified-private', 'verified-private', 'direct', 'unknown', 'unsupported']);
          cfg.directConsent = rng.nextInt(0, 3) > 0;
          cfg.expiresAt = now + rng.pick([0, 500, 2000, 10_000, 10_000]);
          const res = broker.authorize({ channel: ch, endpointId: `${ch}-ep`, method: rng.pick(METHODS) });

          // Check if any previously live permit expired at `now` (expire() runs inside authorize)
          if (livePermits.some(lp => now >= lp.expiresAt)) {
            retireAllModel();
            expiryBoundaryRevokedHits++;
          }

          if (blockedAdapters.has(cfg.adapterId)) {
            assert.equal(res, 'ROUTE_UNAVAILABLE', `${tag}: blocked adapter -> ROUTE_UNAVAILABLE`);
            authBlockedAdapterHits++;
          } else if (cfg.coverage === 'unsupported') {
            assert.equal(res, 'ROUTE_UNAVAILABLE', `${tag}: unsupported -> ROUTE_UNAVAILABLE`);
          } else if (cfg.coverage === 'unknown' || (modelMode === 'strict' && cfg.coverage !== 'verified-private') || (cfg.coverage === 'direct' && !cfg.directConsent)) {
            assert.equal(res, 'POLICY_BLOCKED', `${tag}: policy blocked`);
          } else if (now >= cfg.expiresAt) {
            assert.equal(res, 'ROUTE_UNAVAILABLE', `${tag}: already-expired evidence -> ROUTE_UNAVAILABLE`);
            authExpiredHits++;
          } else {
            assert.equal(typeof res, 'object', `${tag}: authorize succeeds`);
            assert.equal(res.generation, modelGen, `${tag}: permit generation matches model`);
            livePermits.push({ permit: res, scope: null, channel: ch, adapterId: cfg.adapterId, expiresAt: cfg.expiresAt, captured: false, used: false });
            authOkHits++;
          }
        } else if (roll < 62 && livePermits.some(lp => !lp.captured)) {
          // Capture & run a live uncaptured permit (either succeeding or failing to verify fail-closed adapter block!)
          const uncaptured = livePermits.filter(lp => !lp.captured);
          const item = rng.pick(uncaptured);
          const cap = broker.capture(item.permit);
          if (livePermits.some(lp => now >= lp.expiresAt)) {
            assert.equal(cap, 'CANCELLED', `${tag}: expired permit capture cancelled`);
            retireAllModel();
            expiryBoundaryRevokedHits++;
          } else {
            assert.equal(typeof cap, 'object', `${tag}: capture succeeds`);
            item.captured = true;
            item.scope = cap;
            const shouldThrow = rng.nextInt(0, 3) === 0;
            if (shouldThrow) {
              const runRes = await cap.run(async () => { throw new Error('SECRET_IO_FAIL'); });
              assert.deepEqual(runRes, { ok: false, error: 'ROUTE_UNAVAILABLE' }, `${tag}: failing op sanitized`);
              blockedAdapters.add(item.adapterId);
              retireAllModel();
              runFailBlocksAdapterHits++;
            } else {
              const runRes = await cap.run(async () => step);
              assert.deepEqual(runRes, { ok: true, value: step }, `${tag}: op succeeds`);
              item.used = true;
              runOkHits++;
            }
          }
        } else if (roll < 70) {
          // Toggle mode: changing mode bumps generation and revokes all live permits; same mode is a no-op!
          const targetMode = rng.pick(MODES);
          const prevGen = modelGen;
          assert.equal(broker.setMode(targetMode), undefined, `${tag}: setMode succeeds`);
          if (targetMode !== modelMode) {
            modelMode = targetMode;
            retireAllModel();
            modeSwitchHits++;
          }
          assert.equal(broker.mode, modelMode, `${tag}: mode matches`);
          assert.equal(broker.generation, modelGen, `${tag}: generation after setMode`);
          if (targetMode === modelMode && prevGen === modelGen) {
            assert.equal(broker.generation, prevGen, `${tag}: no-op setMode keeps generation`);
          }
        } else if (roll < 78) {
          // Explicit invalidate() bumps generation and revokes all permits
          assert.equal(broker.invalidate(), undefined, `${tag}: invalidate succeeds`);
          retireAllModel();
          invalidateHits++;
        } else if (roll < 85) {
          // Revoke an adapter: blocks future auths on that adapter AND revokes all live permits
          const adapter = `adapter-${ch}`;
          assert.equal(broker.revoke(adapter), undefined, `${tag}: revoke succeeds`);
          blockedAdapters.add(adapter);
          retireAllModel();
          revokeAdapterHits++;
        } else if (roll < 92) {
          // Registry invalidation event clears blockedAdapters & bumps generation
          reg.triggerRegistryChange();
          blockedAdapters.clear();
          retireAllModel();
          regChangeResetHits++;
        } else {
          // Advance clock (sometimes past earliest live permit expiry!)
          const earliest = livePermits.reduce((min, lp) => Math.min(min, lp.expiresAt), Infinity);
          if (earliest !== Infinity && rng.nextInt(0, 1) === 0) {
            now = earliest;
            // Verify permit at exact expiry is no longer current
            assert.equal(broker.isCurrent(livePermits[0].permit), false, `${tag}: permit expired at exact expiresAt`);
            retireAllModel();
            expiryBoundaryRevokedHits++;
          } else {
            now += rng.nextInt(1, 200);
          }
        }

        // Invariants after every step
        assert.equal(broker.generation, modelGen, `${tag}: generation parity`);
        assert.equal(broker.mode, modelMode, `${tag}: mode parity`);
        const ev = broker.inspect(ch);
        assert.equal(ev.generation, broker.generation, `${tag}: inspect generation matches`);
        if (blockedAdapters.has(cfg.adapterId) && cfg.coverage !== 'unsupported') {
          assert.equal(ev.coverage, 'unknown', `${tag}: blocked adapter reports coverage=unknown`);
        }
      }

      // Microtask batch observer notification check
      await Promise.resolve();
      assert.ok(observerCount > 0, `seed=0x${seed.toString(16)} tag=tp-observer-notified`);
      unsub();

      // Exact MAX_TRANSPORT_PERMITS (64 pass vs 65th LIMIT_EXCEEDED)
      reg.triggerRegistryChange();
      blockedAdapters.clear();
      const cfgRpc = reg.configFor('rpc');
      cfgRpc.coverage = 'verified-private';
      cfgRpc.expiresAt = now + 100_000;
      const issuedPermits = [];
      for (let k = 0; k < MAX_TRANSPORT_PERMITS; k++) {
        const p = broker.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' });
        assert.equal(typeof p, 'object', `seed=0x${seed.toString(16)} tag=tp-permit-${k}`);
        issuedPermits.push(p);
      }
      assert.equal(broker.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' }), 'LIMIT_EXCEEDED', `seed=0x${seed.toString(16)} tag=tp-permit-65`);
      permitLimitHits++;

      // Exact MAX_TRANSPORT_OBSERVERS (64 pass vs 65th RangeError)
      const unsubs = [];
      for (let k = 0; k < MAX_TRANSPORT_OBSERVERS; k++) {
        unsubs.push(broker.subscribeInvalidation(() => {}));
      }
      assert.throws(() => broker.subscribeInvalidation(() => {}), RangeError, `seed=0x${seed.toString(16)} tag=tp-obs-65`);
      for (const fn of unsubs) fn();
      observerLimitHits++;

      // Non-monotonic (backwards) clock permanently disposes the broker -> POLICY_BLOCKED
      now -= 1;
      assert.equal(broker.isCurrent(issuedPermits[0]), false, `seed=0x${seed.toString(16)} tag=tp-rollback-revokes`);
      assert.equal(broker.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' }), 'POLICY_BLOCKED', `seed=0x${seed.toString(16)} tag=tp-rollback-disposed`);
      assert.equal(broker.inspect('rpc').coverage, 'unsupported', `seed=0x${seed.toString(16)} tag=tp-disposed-inspect-unsupported`);
      clockRollbackDisposedHits++;
    } finally {
      broker.dispose();
    }
  }

  assert.ok(authOkHits >= 15, `seed=0x70500002 tag=cov-tp-auth-ok`);
  assert.ok(authBlockedAdapterHits >= 1, `seed=0x70500002 tag=cov-tp-auth-blocked`);
  assert.ok(authExpiredHits >= 1, `seed=0x70500002 tag=cov-tp-auth-expired`);
  assert.ok(modeSwitchHits >= 3, `seed=0x70500002 tag=cov-tp-mode-switch`);
  assert.ok(invalidateHits >= 3, `seed=0x70500002 tag=cov-tp-invalidate`);
  assert.ok(revokeAdapterHits >= 3, `seed=0x70500002 tag=cov-tp-revoke`);
  assert.ok(regChangeResetHits >= 3, `seed=0x70500002 tag=cov-tp-reg-change`);
  assert.ok(expiryBoundaryRevokedHits >= 2, `seed=0x70500002 tag=cov-tp-expiry-revoke`);
  assert.ok(runOkHits >= 3, `seed=0x70500002 tag=cov-tp-run-ok`);
  assert.ok(runFailBlocksAdapterHits >= 1, `seed=0x70500002 tag=cov-tp-run-fail`);
  assert.equal(permitLimitHits, 3, `seed=0x70500002 tag=cov-tp-permit-limit`);
  assert.equal(observerLimitHits, 3, `seed=0x70500002 tag=cov-tp-observer-limit`);
  assert.equal(clockRollbackDisposedHits, 3, `seed=0x70500002 tag=cov-tp-clock-rollback`);
});
