import test from 'node:test';
import assert from 'node:assert/strict';
import {
  POLICY_LIMITS,
  createPolicyRuntime,
  diffPolicy,
  evaluatePolicy,
  parsePolicy,
} from '../index.ts';
import { createExtensionRegistry } from '../../extensions/index.ts';
import { makeBroker } from '../../relay/test/support/harness.mjs';

const SEED = 0x9217a101;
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

function shuffle(next, items) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomInt(next, i);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function randomHash(next) {
  let out = '';
  for (let i = 0; i < 8; i++) out += Math.floor(next() * 0x100000000).toString(16).padStart(8, '0');
  return out;
}

function makeSeededPolicy(next, pool, profilePool, opts = {}) {
  const total = opts.total ?? randomInt(next, Math.min(POLICY_LIMITS.entries, pool.length));
  const chosen = shuffle(next, pool).slice(0, total);
  const required = [];
  const optional = [];
  const disabled = [];
  for (const base of chosen) {
    const ref = {
      name: base.name,
      protocolVersion: opts.protocolVersion ?? (1 + randomInt(next, 65534)),
      schemaHash: randomInt(next, 2) === 0 ? base.schemaHash : randomHash(next),
    };
    const bucket = randomInt(next, 2);
    if (bucket === 0) required.push(ref);
    else if (bucket === 1) optional.push(ref);
    else disabled.push(ref);
  }
  const profileCount = opts.profileCount ?? randomInt(next, Math.min(POLICY_LIMITS.profiles, profilePool.length));
  const profileIds = shuffle(next, profilePool).slice(0, profileCount);
  return {
    format: 'p2p-offramp-feature-policy',
    version: 1,
    policyId: `policy-${randomInt(next, 9999)}`,
    revision: opts.revision ?? randomInt(next, 1_000_000),
    required,
    optional,
    disabled,
    mode: randomInt(next, 1) === 0 ? 'ordinary' : 'strict-private',
    profileIds,
  };
}

function oracleDiff(a, b) {
  const roleMap = policy => {
    const m = new Map();
    for (const role of ['required', 'optional', 'disabled']) {
      for (const ref of policy[role]) {
        m.set(ref.name, `${role}:${ref.protocolVersion}:${ref.schemaHash}`);
      }
    }
    return m;
  };
  const left = roleMap(a);
  const right = roleMap(b);
  const names = [...new Set([...left.keys(), ...right.keys()])]
    .filter(name => left.get(name) !== right.get(name))
    .sort(compareCodeUnits);
  const leftProfiles = [...a.profileIds].sort(compareCodeUnits);
  const rightProfiles = [...b.profileIds].sort(compareCodeUnits);
  const profilesChanged = leftProfiles.length !== rightProfiles.length
    || leftProfiles.some((id, idx) => id !== rightProfiles[idx]);
  return {
    modeChanged: a.mode !== b.mode,
    profilesChanged,
    changedCapabilities: names,
  };
}

test('privacy-policy PBT: parsePolicy canonicalization/idempotence, diffPolicy metric-space laws, and boundary refusals', () => {
  const next = mulberry32(SEED);
  const capPool = Array.from({ length: 40 }, (_, i) => ({
    name: `cap:${String(i).padStart(2, '0')}.feat-${i % 7}`,
    schemaHash: `${i.toString(16).padStart(2, '0')}`.repeat(32),
  }));
  const profilePool = Array.from({ length: 40 }, (_, i) => `profile-${String(i).padStart(2, '0')}`);

  // Pinned boundaries: 0 entries, exact 32 total entries, 32 profiles, protocolVersion 1 & 65535, MAX_SAFE_INTEGER revision, exact 32768-byte buffer
  const pinnedTriples = [
    [
      makeSeededPolicy(next, capPool, profilePool, { total: 0, profileCount: 0, revision: 0 }),
      makeSeededPolicy(next, capPool, profilePool, { total: 32, profileCount: 32, protocolVersion: 1, revision: Number.MAX_SAFE_INTEGER }),
      makeSeededPolicy(next, capPool, profilePool, { total: 32, profileCount: 32, protocolVersion: 65535, revision: 1 }),
    ],
  ];
  for (let i = 0; i < 120; i++) {
    pinnedTriples.push([
      makeSeededPolicy(next, capPool, profilePool),
      makeSeededPolicy(next, capPool, profilePool),
      makeSeededPolicy(next, capPool, profilePool),
    ]);
  }

  let nonEmptyDiffs = 0;
  let modeChanges = 0;
  let profileChanges = 0;

  for (let i = 0; i < pinnedTriples.length; i++) {
    const [rawA, rawB, rawC] = pinnedTriples[i];
    const tag = `seed=${SEED} policy-triple=${i}`;

    // Parse & canonicalize A, B, C
    const bytesA = enc.encode(JSON.stringify(rawA));
    const parsedA = parsePolicy(bytesA);
    assert.equal(parsedA.ok, true, `${tag}: parse A ok`);
    const pA = parsedA.value;
    assert.equal(Object.isFrozen(pA), true, `${tag}: A frozen`);
    assert.equal(Object.isFrozen(pA.required), true, `${tag}: A.required frozen`);
    assert.equal(Object.isFrozen(pA.optional), true, `${tag}: A.optional frozen`);
    assert.equal(Object.isFrozen(pA.disabled), true, `${tag}: A.disabled frozen`);
    assert.equal(Object.isFrozen(pA.profileIds), true, `${tag}: A.profileIds frozen`);
    for (const ref of [...pA.required, ...pA.optional, ...pA.disabled]) {
      assert.equal(Object.isFrozen(ref), true, `${tag}: ref ${ref.name} frozen`);
    }

    // Permutation invariance: shuffling required/optional/disabled/profileIds yields identical canonical FeaturePolicy
    const permutedRawA = {
      ...rawA,
      required: shuffle(next, rawA.required),
      optional: shuffle(next, rawA.optional),
      disabled: shuffle(next, rawA.disabled),
      profileIds: shuffle(next, rawA.profileIds),
    };
    const parsedPermA = parsePolicy(enc.encode(JSON.stringify(permutedRawA)));
    assert.equal(parsedPermA.ok, true, `${tag}: parse permuted A ok`);
    assert.deepEqual(parsedPermA.value, pA, `${tag}: canonical order invariant under permutation`);

    // Idempotent roundtrip
    const roundtripA = parsePolicy(enc.encode(JSON.stringify(pA)));
    assert.equal(roundtripA.ok, true, `${tag}: roundtrip A ok`);
    assert.deepEqual(roundtripA.value, pA, `${tag}: roundtrip A exact`);

    const parsedB = parsePolicy(enc.encode(JSON.stringify(rawB)));
    const parsedC = parsePolicy(enc.encode(JSON.stringify(rawC)));
    assert.equal(parsedB.ok, true, `${tag}: parse B ok`);
    assert.equal(parsedC.ok, true, `${tag}: parse C ok`);
    const pB = parsedB.value;
    const pC = parsedC.value;

    // Metric law 1: Reflexivity diff(A, A) === empty
    const diffAA = diffPolicy(pA, pA);
    assert.equal(diffAA.ok, true, `${tag}: diff(A,A) ok`);
    assert.equal(Object.isFrozen(diffAA.value), true, `${tag}: diff(A,A) frozen`);
    assert.equal(diffAA.value.modeChanged, false, `${tag}: diff(A,A) modeChanged false`);
    assert.equal(diffAA.value.profilesChanged, false, `${tag}: diff(A,A) profilesChanged false`);
    assert.deepEqual(diffAA.value.changedCapabilities, [], `${tag}: diff(A,A) empty`);

    // Metric law 2: Symmetry diff(A, B) === diff(B, A) and exact oracle parity
    const diffAB = diffPolicy(pA, pB);
    const diffBA = diffPolicy(pB, pA);
    assert.equal(diffAB.ok, true, `${tag}: diff(A,B) ok`);
    assert.equal(diffBA.ok, true, `${tag}: diff(B,A) ok`);
    assert.deepEqual(diffAB.value, diffBA.value, `${tag}: diff symmetry`);
    const expectedAB = oracleDiff(rawA, rawB);
    assert.deepEqual(diffAB.value, expectedAB, `${tag}: diff oracle parity`);
    if (diffAB.value.changedCapabilities.length > 0) nonEmptyDiffs++;
    if (diffAB.value.modeChanged) modeChanges++;
    if (diffAB.value.profilesChanged) profileChanges++;

    // Metric law 3: Set-union triangle inequality changed(A, C) ⊆ changed(A, B) ∪ changed(B, C)
    const diffBC = diffPolicy(pB, pC);
    const diffAC = diffPolicy(pA, pC);
    assert.equal(diffBC.ok, true, `${tag}: diff(B,C) ok`);
    assert.equal(diffAC.ok, true, `${tag}: diff(A,C) ok`);
    const unionABBC = new Set([...diffAB.value.changedCapabilities, ...diffBC.value.changedCapabilities]);
    for (const cap of diffAC.value.changedCapabilities) {
      assert.equal(unionABBC.has(cap), true, `${tag}: triangle inequality failed for ${cap}`);
    }
    if (diffAC.value.modeChanged) {
      assert.equal(diffAB.value.modeChanged || diffBC.value.modeChanged, true, `${tag}: modeChanged triangle inequality`);
    }
    if (diffAC.value.profilesChanged) {
      assert.equal(diffAB.value.profilesChanged || diffBC.value.profilesChanged, true, `${tag}: profilesChanged triangle inequality`);
    }
  }
  assert.ok(nonEmptyDiffs > 80 && modeChanges > 20 && profileChanges > 20,
    `seed=${SEED}: non-vacuous diff coverage diffs=${nonEmptyDiffs} mode=${modeChanges} profiles=${profileChanges}`);

  // Exact byte-limit boundary: 32_768 ok vs 32_769 LIMIT_EXCEEDED
  const baseObj = makeSeededPolicy(next, capPool, profilePool, { total: 1, profileCount: 1 });
  const baseRaw = enc.encode(JSON.stringify(baseObj));
  const exactMax = new Uint8Array(POLICY_LIMITS.bytes).fill(0x20);
  exactMax.set(baseRaw);
  assert.equal(parsePolicy(exactMax).ok, true, `seed=${SEED}: exact 32768 bytes ok`);
  const overMax = new Uint8Array(POLICY_LIMITS.bytes + 1).fill(0x20);
  overMax.set(baseRaw);
  const overRes = parsePolicy(overMax);
  assert.equal(overRes.ok, false, `seed=${SEED}: 32769 bytes fails`);
  assert.equal(overRes.error.code, 'LIMIT_EXCEEDED', `seed=${SEED}: 32769 bytes LIMIT_EXCEEDED`);

  // Negative boundary refusals
  const ref33 = Array.from({ length: 33 }, (_, i) => ({ name: `cap:${i}`, protocolVersion: 1, schemaHash: 'a'.repeat(64) }));
  const badPolicies = [
    ['33-entries', { ...baseObj, required: ref33.slice(0, 17), optional: ref33.slice(17) }, 'LIMIT_EXCEEDED'],
    ['33-profiles', { ...baseObj, profileIds: Array.from({ length: 33 }, (_, i) => `p-${i}`) }, 'LIMIT_EXCEEDED'],
    ['dup-across-buckets', { ...baseObj, required: [ref33[0]], disabled: [ref33[0]] }, 'CONFLICT'],
    ['dup-profile', { ...baseObj, profileIds: ['p-1', 'p-1'] }, 'CONFLICT'],
    ['version-2', { ...baseObj, version: 2 }, 'UNSUPPORTED_VERSION'],
    ['proto-ver-0', { ...baseObj, required: [{ ...ref33[0], protocolVersion: 0 }], optional: [], disabled: [] }, 'INVALID_INPUT'],
    ['proto-ver-65536', { ...baseObj, required: [{ ...ref33[0], protocolVersion: 65536 }], optional: [], disabled: [] }, 'INVALID_INPUT'],
    ['upper-hash', { ...baseObj, required: [{ ...ref33[0], schemaHash: 'A'.repeat(64) }], optional: [], disabled: [] }, 'INVALID_INPUT'],
    ['rev-negative', { ...baseObj, revision: -1 }, 'INVALID_INPUT'],
    ['bad-mode', { ...baseObj, mode: 'permissive' }, 'INVALID_INPUT'],
  ];
  for (const [label, obj, code] of badPolicies) {
    const res = parsePolicy(enc.encode(JSON.stringify(obj)));
    assert.equal(res.ok, false, `seed=${SEED} badPolicy=${label}: fails`);
    assert.equal(res.error.code, code, `seed=${SEED} badPolicy=${label}: ${code}`);
  }
});

test('privacy-policy PBT: evaluatePolicy DAG closure, atomic pruning, strict-private unbrokered fail-closed, and cycle refusal', async () => {
  const next = mulberry32(SEED ^ 0x44448888);
  const stats = {
    canPrepareTrue: 0,
    canPrepareFalse: 0,
    strictUnbrokeredBlocked: 0,
    dependencyBlocked: 0,
    conflictBlocked: 0,
    mandatoryDisableRefused: 0,
    prunedUnusedDep: 0,
  };

  for (let i = 0; i < 60; i++) {
    const tag = `seed=${SEED} dag-case=${i}`;
    const nodeCount = 3 + randomInt(next, 7); // 3..10 nodes
    const mode = i % 2 === 0 ? 'strict-private' : 'ordinary';
    const brokerMode = mode === 'strict-private' ? 'strict' : 'ordinary';
    const coverage = mode === 'strict-private' && i % 4 === 0 ? 'verified-private' : 'direct';
    const { broker } = makeBroker({ mode: brokerMode, coverage });

    // Build an acyclic DAG catalog (edges only from higher index -> lower index)
    const nodes = [];
    for (let k = 0; k < nodeCount; k++) {
      const name = `feat:${String(k).padStart(2, '0')}`;
      const schemaHash = `${(i + 1).toString(16).padStart(2, '0')}${k.toString(16).padStart(2, '0')}`.repeat(16);
      const dependencies = [];
      for (let d = 0; d < k; d++) {
        if (randomInt(next, 3) === 0) dependencies.push(`feat:${String(d).padStart(2, '0')}`);
      }
      const conflicts = [];
      if (k > 0 && randomInt(next, 4) === 0) {
        const candidate = `feat:${String(randomInt(next, k - 1)).padStart(2, '0')}`;
        if (!dependencies.includes(candidate)) conflicts.push(candidate);
      }
      const hasChannel = randomInt(next, 2) === 0;
      const profileId = hasChannel ? `prof-${k % 3}` : (randomInt(next, 1) === 0 ? `prof-${k % 3}` : null);
      const channels = hasChannel ? ['relay'] : [];
      const unbrokeredPaths = (mode === 'strict-private' && randomInt(next, 4) === 0) ? ['webrtc'] : [];
      nodes.push({
        name,
        protocolVersion: 1,
        schemaHash,
        moduleId: `mod-${k}`,
        profileId,
        mandatory: k === 0 && randomInt(next, 2) === 0,
        dependencies,
        conflicts,
        channels,
        unbrokeredPaths,
        dataClasses: ['private'],
      });
    }

    // Register a seeded subset of nodes in a real G14 ExtensionRegistry
    const registeredNodes = nodes.filter(() => randomInt(next, 4) !== 0);
    const entries = registeredNodes.map(n => ({
      instance: {
        manifest: {
          format: 'p2p-offramp-extension',
          version: 1,
          id: n.moduleId,
          protocolVersion: n.protocolVersion,
          coreApiVersion: 1,
          capabilities: [n.name],
          schemaHashes: [n.schemaHash],
        },
        initialize: async () => ({ ok: true, value: undefined }),
        dispose: async () => {},
      },
    }));
    const regRes = createExtensionRegistry({
      entries,
      registeredCapabilities: nodes.map(n => n.name),
    });
    assert.equal(regRes.ok, true, `${tag}: createExtensionRegistry ok`);
    const registry = regRes.value;

    try {
      const runtimeUnbrokered = mode === 'strict-private' && i % 6 === 0 ? ['static'] : [];
      const rtRes = createPolicyRuntime({
        broker,
        registry,
        catalog: nodes,
        unbrokeredPaths: runtimeUnbrokered,
      });
      assert.equal(rtRes.ok, true, `${tag}: createPolicyRuntime ok`);
      const runtime = rtRes.value;

      // Partition nodes into required / optional / disabled / omitted (respecting mandatory != disabled)
      const required = [];
      const optional = [];
      const disabled = [];
      for (const n of nodes) {
        const ref = { name: n.name, protocolVersion: n.protocolVersion, schemaHash: n.schemaHash };
        const pick = randomInt(next, 3);
        if (pick === 0) required.push(ref);
        else if (pick === 1) optional.push(ref);
        else if (pick === 2 && !n.mandatory) disabled.push(ref);
      }
      const catalogProfiles = [...new Set(nodes.map(n => n.profileId).filter(p => p !== null))];
      const enabledProfiles = catalogProfiles.filter(() => randomInt(next, 3) !== 0);

      const policyObj = {
        format: 'p2p-offramp-feature-policy',
        version: 1,
        policyId: `dag-pol-${i}`,
        revision: i,
        required,
        optional,
        disabled,
        mode,
        profileIds: enabledProfiles,
      };

      const evalRes = evaluatePolicy(policyObj, runtime);
      assert.equal(evalRes.ok, true, `${tag}: evaluatePolicy ok`);
      const ev = evalRes.value;

      // Immutability & non-authority invariants
      assert.equal(Object.isFrozen(ev), true, `${tag}: evaluation frozen`);
      assert.equal(Object.isFrozen(ev.nodes), true, `${tag}: evaluation.nodes frozen`);
      assert.equal(ev.economicAuthority, false, `${tag}: economicAuthority false`);
      assert.equal(ev.nodes.length, nodes.length, `${tag}: evaluates every catalog node`);
      for (let j = 1; j < ev.nodes.length; j++) {
        assert.ok(ev.nodes[j - 1].name < ev.nodes[j].name, `${tag}: nodes strictly sorted`);
      }

      const byName = new Map(nodes.map(n => [n.name, n]));
      const evalByName = new Map(ev.nodes.map(n => [n.name, n]));
      const disabledSet = new Set(disabled.map(r => r.name));
      const explicitRootSet = new Set([
        ...required.map(r => r.name),
        ...optional.map(r => r.name),
        ...nodes.filter(n => n.mandatory).map(n => n.name),
      ]);

      // Structural DAG & security invariants over evaluated graph
      for (const nEval of ev.nodes) {
        const spec = byName.get(nEval.name);
        if (nEval.state === 'enabled') {
          assert.deepEqual(nEval.reasons, ['ENABLED'], `${tag} ${nEval.name}: enabled reasons`);
          // Every transitive dependency of an enabled node MUST also be enabled
          for (const dep of spec.dependencies) {
            assert.equal(evalByName.get(dep).state, 'enabled', `${tag} ${nEval.name}: dep ${dep} must be enabled`);
          }
          // An enabled node must not be disabled
          assert.equal(disabledSet.has(nEval.name), false, `${tag} ${nEval.name}: enabled cannot be disabled`);
          // Strict-private enabled node must have zero unbrokered paths and all routes verified-private
          if (mode === 'strict-private') {
            assert.equal(spec.unbrokeredPaths.length, 0, `${tag} ${nEval.name}: strict-private has no unbrokered paths`);
            for (const route of nEval.routes) {
              assert.equal(route.coverage, 'verified-private', `${tag} ${nEval.name}: strict-private verified-private route`);
            }
          }
          // Required profile must be enabled
          if (spec.profileId !== null) {
            assert.equal(enabledProfiles.includes(spec.profileId), true, `${tag} ${nEval.name}: profile present`);
          }
        } else if (nEval.state === 'disabled') {
          assert.deepEqual(nEval.reasons, ['DISABLED'], `${tag} ${nEval.name}: disabled reasons`);
          if (disabledSet.has(nEval.name)) {
            assert.deepEqual(nEval.routes, [], `${tag} ${nEval.name}: explicitly disabled has empty routes`);
          } else {
            assert.equal(Object.isFrozen(nEval.routes), true, `${tag} ${nEval.name}: disabled routes frozen`);
          }
        } else {
          assert.equal(nEval.state, 'blocked', `${tag} ${nEval.name}: valid state`);
          assert.ok(nEval.reasons.length > 0 && !nEval.reasons.includes('ENABLED'), `${tag} ${nEval.name}: blocked reasons`);
          if (nEval.reasons.includes('DEPENDENCY_BLOCKED')) stats.dependencyBlocked++;
          if (nEval.reasons.includes('CONFLICT')) stats.conflictBlocked++;
        }
      }

      // Monotonic pruning check: no enabled node may be unreachable from an enabled explicit root (required/mandatory/optional)
      const reachable = new Set();
      const visitEnabled = id => {
        if (reachable.has(id)) return;
        reachable.add(id);
        for (const dep of byName.get(id).dependencies) visitEnabled(dep);
      };
      for (const rootId of explicitRootSet) {
        if (evalByName.get(rootId).state === 'enabled') visitEnabled(rootId);
      }
      for (const nEval of ev.nodes) {
        if (nEval.state === 'enabled') {
          assert.equal(reachable.has(nEval.name), true, `${tag} ${nEval.name}: enabled node must be reachable from enabled root`);
        }
        if (!explicitRootSet.has(nEval.name) && !disabledSet.has(nEval.name) && nEval.state === 'disabled') {
          stats.prunedUnusedDep++;
        }
      }

      // Exact canPrepare specification
      const requiredClosure = new Set([
        ...required.map(r => r.name),
        ...nodes.filter(n => n.mandatory).map(n => n.name),
      ]);
      const expandReq = id => {
        for (const dep of byName.get(id).dependencies) {
          if (!requiredClosure.has(dep)) {
            requiredClosure.add(dep);
            expandReq(dep);
          }
        }
      };
      for (const id of [...requiredClosure]) expandReq(id);

      const expectedBlockedPaths = mode === 'strict-private' ? runtimeUnbrokered : [];
      assert.deepEqual(ev.blockedPaths, expectedBlockedPaths, `${tag}: blockedPaths`);
      const expectedCanPrepare = expectedBlockedPaths.length === 0
        && [...requiredClosure].every(id => evalByName.get(id).state === 'enabled');
      assert.equal(ev.canPrepare, expectedCanPrepare, `${tag}: exact canPrepare`);
      if (ev.canPrepare) stats.canPrepareTrue++;
      else stats.canPrepareFalse++;
      if (mode === 'strict-private' && runtimeUnbrokered.length > 0) {
        assert.equal(ev.canPrepare, false, `${tag}: strict-private unbrokered path forces canPrepare=false`);
        stats.strictUnbrokeredBlocked++;
      }

      // Disabling a mandatory node MUST fail with UNAUTHORIZED
      const mandatoryNode = nodes.find(n => n.mandatory);
      if (mandatoryNode) {
        const badMand = evaluatePolicy({
          ...policyObj,
          required: required.filter(r => r.name !== mandatoryNode.name),
          optional: optional.filter(r => r.name !== mandatoryNode.name),
          disabled: [...disabled, { name: mandatoryNode.name, protocolVersion: mandatoryNode.protocolVersion, schemaHash: mandatoryNode.schemaHash }],
        }, runtime);
        assert.equal(badMand.ok, false, `${tag}: disabling mandatory fails`);
        assert.equal(badMand.error.code, 'UNAUTHORIZED', `${tag}: disabling mandatory UNAUTHORIZED`);
        stats.mandatoryDisableRefused++;
      }

      // Mode mismatch with broker MUST fail with CONFLICT
      const wrongMode = evaluatePolicy({
        ...policyObj,
        mode: mode === 'strict-private' ? 'ordinary' : 'strict-private',
      }, runtime);
      assert.equal(wrongMode.ok, false, `${tag}: broker mode mismatch fails`);
      assert.equal(wrongMode.error.code, 'CONFLICT', `${tag}: broker mode mismatch CONFLICT`);

      // Injecting a 2-node dependency cycle MUST fail createPolicyRuntime with CONFLICT
      if (i < 5) {
        const cyclic = [
          { ...nodes[0], dependencies: [nodes[1].name], conflicts: [] },
          { ...nodes[1], dependencies: [nodes[0].name], conflicts: [] },
        ];
        const cycRes = createPolicyRuntime({ broker, registry, catalog: cyclic, unbrokeredPaths: [] });
        assert.equal(cycRes.ok, false, `${tag}: cycle refused`);
        assert.equal(cycRes.error.code, 'CONFLICT', `${tag}: cycle CONFLICT`);

        const selfConflict = [{ ...nodes[0], dependencies: [], conflicts: [nodes[0].name] }];
        const scRes = createPolicyRuntime({ broker, registry, catalog: selfConflict, unbrokeredPaths: [] });
        assert.equal(scRes.ok, false, `${tag}: self-conflict refused`);
        assert.equal(scRes.error.code, 'CONFLICT', `${tag}: self-conflict CONFLICT`);
      }
    } finally {
      await registry.disposeAll();
      broker.dispose();
    }
  }

  for (const [metric, count] of Object.entries(stats)) {
    assert.ok(count > 0, `seed=${SEED}: non-vacuous DAG coverage ${metric}=${count} must be > 0`);
  }
});
