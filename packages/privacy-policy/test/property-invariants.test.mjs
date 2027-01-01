import test from 'node:test';
import assert from 'node:assert/strict';
import {
  POLICY_LIMITS,
  createModeController,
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
    mode: opts.mode ?? (randomInt(next, 1) === 0 ? 'ordinary' : 'strict-private'),
    profileIds,
  };
}

// Independent field-by-field diff oracle (does not mirror SUT string-key construction)
function oracleDiff(a, b) {
  const indexOf = policy => {
    const m = new Map();
    for (const bucket of ['required', 'optional', 'disabled']) {
      for (const ref of policy[bucket]) {
        m.set(ref.name, { bucket, protocolVersion: ref.protocolVersion, schemaHash: ref.schemaHash });
      }
    }
    return m;
  };
  const left = indexOf(a);
  const right = indexOf(b);
  const changed = [];
  for (const name of new Set([...left.keys(), ...right.keys()])) {
    const l = left.get(name);
    const r = right.get(name);
    if (!l || !r || l.bucket !== r.bucket || l.protocolVersion !== r.protocolVersion || l.schemaHash !== r.schemaHash) {
      changed.push(name);
    }
  }
  changed.sort(compareCodeUnits);
  const lp = [...a.profileIds].sort(compareCodeUnits);
  const rp = [...b.profileIds].sort(compareCodeUnits);
  const profilesChanged = lp.length !== rp.length || lp.some((id, idx) => id !== rp[idx]);
  return {
    modeChanged: a.mode !== b.mode,
    profilesChanged,
    changedCapabilities: changed,
  };
}

// Independent full-graph fixed-point evaluation oracle (never reads SUT output)
function oracleEvaluate({ nodes, registeredManifests, enabledProfiles, policy, mode, coverage, runtimeUnbrokered }) {
  const byName = new Map(nodes.map(n => [n.name, n]));
  const disabledSet = new Set(policy.disabled.map(r => r.name));
  const requiredRoots = new Set([
    ...policy.required.map(r => r.name),
    ...nodes.filter(n => n.mandatory).map(n => n.name),
  ]);
  const optionalRoots = new Set(policy.optional.map(r => r.name));

  // Initial active dependency closure
  const active = new Set([...requiredRoots, ...optionalRoots]);
  const expand = set => {
    let added = true;
    while (added) {
      added = false;
      for (const id of [...set]) {
        for (const dep of byName.get(id).dependencies) {
          if (!set.has(dep)) { set.add(dep); added = true; }
        }
      }
    }
  };
  expand(active);

  const requiredClosure = new Set(requiredRoots);
  expand(requiredClosure);

  // Initial per-node evaluation in topological order (edges only point to lower indices)
  const states = new Map();
  const reasonsMap = new Map();
  for (const n of nodes) {
    if (!active.has(n.name) || disabledSet.has(n.name)) {
      states.set(n.name, 'disabled');
      reasonsMap.set(n.name, ['DISABLED']);
      continue;
    }
    const reasons = [];
    const manifest = registeredManifests.get(`${n.moduleId}:${n.protocolVersion}`);
    if (!manifest || manifest.id !== n.moduleId || manifest.protocolVersion !== n.protocolVersion
      || !manifest.capabilities.includes(n.name) || !manifest.schemaHashes.includes(n.schemaHash)) {
      reasons.push('UNSUPPORTED_PROVIDER');
    }
    if ((n.profileId !== null && !enabledProfiles.includes(n.profileId)) || (n.channels.length > 0 && n.profileId === null)) {
      reasons.push('MISSING_PROFILE');
    }
    for (const dep of n.dependencies) {
      if (states.get(dep) !== 'enabled') reasons.push('DEPENDENCY_BLOCKED');
    }
    if (n.conflicts.some(c => active.has(c) && !disabledSet.has(c))) {
      reasons.push('CONFLICT');
    }
    if (mode === 'strict-private' && n.unbrokeredPaths.length > 0) {
      reasons.push('UNBROKERED_PATH');
    }
    if (n.channels.length > 0) {
      const routeOk = mode === 'strict-private'
        ? coverage === 'verified-private'
        : (coverage === 'verified-private' || coverage === 'direct');
      if (!routeOk) reasons.push('ROUTE_UNAVAILABLE');
    }
    states.set(n.name, reasons.length > 0 ? 'blocked' : 'enabled');
    reasonsMap.set(n.name, reasons.length > 0 ? [...new Set(reasons)] : ['ENABLED']);
  }

  // Atomic multi-capability manifest groups
  const groups = new Map();
  for (const n of nodes) {
    if (!active.has(n.name) || disabledSet.has(n.name)) continue;
    const key = `${n.moduleId}:${n.protocolVersion}`;
    if (groups.has(key)) continue;
    const manifest = registeredManifests.get(key);
    if (!manifest) continue;
    const names = manifest.capabilities;
    const complete = names.every(id => {
      const member = byName.get(id);
      return member && member.moduleId === n.moduleId && member.protocolVersion === n.protocolVersion
        && active.has(id) && !disabledSet.has(id);
    });
    const hashes = new Set(names.map(id => byName.get(id)?.schemaHash));
    const exactHashes = !hashes.has(undefined) && manifest.schemaHashes.length === hashes.size
      && manifest.schemaHashes.every(h => hashes.has(h));
    groups.set(key, { names, invalid: !complete ? 'CONFLICT' : !exactHashes ? 'UNSUPPORTED_PROVIDER' : null });
  }

  // Monotonic fixed-point closure (atomic group blocking + dep propagation + orphan pruning)
  let changed;
  const prunedActive = new Set();
  do {
    changed = false;
    for (const g of groups.values()) {
      const reason = g.invalid ?? (g.names.some(id => states.get(id) !== 'enabled') ? 'DEPENDENCY_BLOCKED' : null);
      if (reason) {
        for (const id of g.names) {
          if (states.get(id) === 'enabled') {
            states.set(id, 'blocked');
            reasonsMap.set(id, [reason]);
            changed = true;
          }
        }
      }
    }
    for (const n of nodes) {
      if (states.get(n.name) === 'enabled' && n.dependencies.some(dep => states.get(dep) !== 'enabled')) {
        states.set(n.name, 'blocked');
        reasonsMap.set(n.name, ['DEPENDENCY_BLOCKED']);
        changed = true;
      }
    }
    const retained = new Set();
    const retain = id => {
      if (retained.has(id)) return;
      retained.add(id);
      for (const dep of byName.get(id).dependencies) retain(dep);
    };
    for (const id of [...requiredRoots, ...optionalRoots]) {
      if (states.get(id) === 'enabled') retain(id);
    }
    for (const [id, st] of states) {
      if (st === 'enabled' && !retained.has(id)) {
        states.set(id, 'disabled');
        reasonsMap.set(id, ['DISABLED']);
        prunedActive.add(id);
        changed = true;
      }
    }
  } while (changed);

  const blockedPaths = mode === 'strict-private' ? [...runtimeUnbrokered].sort(compareCodeUnits) : [];
  const canPrepare = blockedPaths.length === 0 && [...requiredClosure].every(id => states.get(id) === 'enabled');
  return { states, reasons: reasonsMap, active, requiredClosure, blockedPaths, canPrepare, prunedActive, groups };
}

test('privacy-policy PBT: parsePolicy ascending code-unit sort, diffPolicy metric-space & raw-input laws, and hostile reflection', () => {
  const next = mulberry32(SEED);
  // Mix ASCII punctuation (-, ., 0, :, _, a) to assert exact UTF-16 code-unit order vs locale order
  const separators = ['-', '.', '0', ':', '_', 'a'];
  const capPool = Array.from({ length: 40 }, (_, i) => ({
    name: `cap${separators[i % separators.length]}${String(i).padStart(2, '0')}`,
    schemaHash: `${i.toString(16).padStart(2, '0')}`.repeat(32),
  }));
  const profilePool = Array.from({ length: 40 }, (_, i) => `p${['-', '.', '0', '_', 'a'][i % 5]}${String(i).padStart(2, '0')}`);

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
  let singleFieldDiffs = 0;

  for (let i = 0; i < pinnedTriples.length; i++) {
    const [rawA, rawB, rawC] = pinnedTriples[i];
    const tag = `seed=${SEED} policy-triple=${i}`;

    const parsedA = parsePolicy(enc.encode(JSON.stringify(rawA)));
    assert.equal(parsedA.ok, true, `${tag}: parse A ok`);
    const pA = parsedA.value;
    assert.equal(Object.isFrozen(pA), true, `${tag}: A frozen`);
    for (const bucket of ['required', 'optional', 'disabled']) {
      assert.equal(Object.isFrozen(pA[bucket]), true, `${tag}: A.${bucket} frozen`);
      for (let j = 0; j < pA[bucket].length; j++) {
        assert.equal(Object.isFrozen(pA[bucket][j]), true, `${tag}: A.${bucket}[${j}] frozen`);
        // Strict ascending UTF-16 code-unit sort direction check
        if (j > 0) {
          assert.ok(compareCodeUnits(pA[bucket][j - 1].name, pA[bucket][j].name) < 0,
            `${tag}: A.${bucket} strictly ascending code-unit order`);
        }
      }
    }
    assert.equal(Object.isFrozen(pA.profileIds), true, `${tag}: A.profileIds frozen`);
    for (let j = 1; j < pA.profileIds.length; j++) {
      assert.ok(compareCodeUnits(pA.profileIds[j - 1], pA.profileIds[j]) < 0,
        `${tag}: A.profileIds strictly ascending code-unit order`);
    }

    // Permutation invariance & raw/uncanonicalized diffPolicy canonicalization check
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

    const rawPermDiff = diffPolicy(rawA, permutedRawA);
    assert.equal(rawPermDiff.ok, true, `${tag}: raw/permuted diff ok`);
    assert.equal(Object.isFrozen(rawPermDiff.value), true, `${tag}: raw/permuted diff frozen`);
    assert.equal(Object.isFrozen(rawPermDiff.value.changedCapabilities), true, `${tag}: raw/permuted changedCapabilities frozen`);
    assert.deepEqual(rawPermDiff.value, { modeChanged: false, profilesChanged: false, changedCapabilities: [] },
      `${tag}: raw uncanonicalized diff equals empty`);

    // Metadata-only changes (policyId, revision) yield an empty diff
    const metaOnlyDiff = diffPolicy(rawA, { ...rawA, policyId: `${rawA.policyId}-alt`, revision: (rawA.revision + 1) % Number.MAX_SAFE_INTEGER });
    assert.equal(metaOnlyDiff.ok, true, `${tag}: metadata-only diff ok`);
    assert.deepEqual(metaOnlyDiff.value, { modeChanged: false, profilesChanged: false, changedCapabilities: [] },
      `${tag}: policyId/revision-only change yields empty diff`);

    // Targeted single-field diff perturbations (protocolVersion, schemaHash, bucket move)
    if (rawA.required.length > 0 && i < 20) {
      const target = rawA.required[0];
      const vChange = diffPolicy(rawA, {
        ...rawA,
        required: [{ ...target, protocolVersion: target.protocolVersion === 65535 ? 1 : target.protocolVersion + 1 }, ...rawA.required.slice(1)],
      });
      assert.equal(vChange.ok, true, `${tag}: version change diff ok`);
      assert.deepEqual(vChange.value.changedCapabilities, [target.name], `${tag}: version change detected`);

      const hChange = diffPolicy(rawA, {
        ...rawA,
        required: [{ ...target, schemaHash: (target.schemaHash[0] === '0' ? '1' : '0') + target.schemaHash.slice(1) }, ...rawA.required.slice(1)],
      });
      assert.equal(hChange.ok, true, `${tag}: schemaHash change diff ok`);
      assert.deepEqual(hChange.value.changedCapabilities, [target.name], `${tag}: schemaHash change detected`);

      const roleMove = diffPolicy(rawA, {
        ...rawA,
        required: rawA.required.slice(1),
        optional: [...rawA.optional, target],
      });
      assert.equal(roleMove.ok, true, `${tag}: bucket move diff ok`);
      assert.deepEqual(roleMove.value.changedCapabilities, [target.name], `${tag}: bucket move detected`);
      singleFieldDiffs++;
    }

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
    assert.deepEqual(diffAA.value, { modeChanged: false, profilesChanged: false, changedCapabilities: [] }, `${tag}: diff(A,A) empty`);

    // Metric law 2: Symmetry diff(A, B) === diff(B, A), deep frozen, and independent oracle parity
    const diffAB = diffPolicy(pA, pB);
    const diffBA = diffPolicy(pB, pA);
    assert.equal(diffAB.ok, true, `${tag}: diff(A,B) ok`);
    assert.equal(diffBA.ok, true, `${tag}: diff(B,A) ok`);
    assert.equal(Object.isFrozen(diffAB.value), true, `${tag}: diff(A,B) frozen`);
    assert.equal(Object.isFrozen(diffAB.value.changedCapabilities), true, `${tag}: diff(A,B) changedCapabilities frozen`);
    assert.deepEqual(diffAB.value, diffBA.value, `${tag}: diff symmetry`);
    assert.deepEqual(diffAB.value, oracleDiff(rawA, rawB), `${tag}: diff independent oracle parity`);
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
  assert.ok(nonEmptyDiffs > 80 && modeChanges > 20 && profileChanges > 20 && singleFieldDiffs > 5,
    `seed=${SEED}: non-vacuous diff coverage diffs=${nonEmptyDiffs} mode=${modeChanges} profiles=${profileChanges} single=${singleFieldDiffs}`);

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

  // Negative & hostile reflection boundaries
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
    ['extra-key', { ...baseObj, extra: 1 }, 'INVALID_INPUT'],
  ];
  for (const [label, obj, code] of badPolicies) {
    const res = parsePolicy(enc.encode(JSON.stringify(obj)));
    assert.equal(res.ok, false, `seed=${SEED} badPolicy=${label}: fails`);
    assert.equal(res.error.code, code, `seed=${SEED} badPolicy=${label}: ${code}`);
  }

  // Hostile reflection on diffPolicy & parsePolicy (0 getter hits)
  let getterHits = 0;
  const hostileGetter = Object.defineProperty({ ...baseObj }, 'mode', { enumerable: true, get() { getterHits++; return 'ordinary'; } });
  const getterRes = diffPolicy(hostileGetter, baseObj);
  assert.equal(getterRes.ok, false, `seed=${SEED}: hostile getter diff fails`);
  assert.equal(getterRes.error.code, 'INVALID_INPUT', `seed=${SEED}: hostile getter INVALID_INPUT`);
  assert.equal(getterHits, 0, `seed=${SEED}: zero getter hits`);

  const badDiffInputs = [
    ['non-plain-proto', Object.assign(Object.create({ inherited: 1 }), baseObj)],
    ['symbol-key', { ...baseObj, [Symbol('s')]: 1 }],
    ['sparse-array', { ...baseObj, profileIds: new Array(2) }],
  ];
  for (const [label, bad] of badDiffInputs) {
    const res = diffPolicy(bad, baseObj);
    assert.equal(res.ok, false, `seed=${SEED} hostileDiff=${label}: fails`);
    assert.equal(res.error.code, 'INVALID_INPUT', `seed=${SEED} hostileDiff=${label}: INVALID_INPUT`);
  }
  const dupKeyJson = parsePolicy(enc.encode('{"format":"p2p-offramp-feature-policy","format":"dup"}'));
  assert.equal(dupKeyJson.ok, false, `seed=${SEED}: dup JSON key fails`);
  assert.equal(dupKeyJson.error.code, 'INVALID_INPUT', `seed=${SEED}: dup JSON key INVALID_INPUT`);
  const nonBytes = parsePolicy('not-uint8array');
  assert.equal(nonBytes.ok, false, `seed=${SEED}: non-Uint8Array fails`);
  assert.equal(nonBytes.error.code, 'INVALID_INPUT', `seed=${SEED}: non-Uint8Array INVALID_INPUT`);
});

test('privacy-policy PBT: evaluatePolicy independent full-graph oracle, multi-capability atomic manifests, and mode/coverage scoping', async () => {
  const next = mulberry32(SEED ^ 0x44448888);
  const coverages = ['verified-private', 'direct', 'unknown', 'unsupported'];
  const stats = {
    enabledNodes: 0,
    canPrepareTrueWithNonEmptyRequired: 0,
    canPrepareFalse: 0,
    unsupportedProviderBlocked: 0,
    atomicPartialConflict: 0,
    atomicHashMismatch: 0,
    strictUnbrokeredBlocked: 0,
    strictDefaultStaticBlocked: 0,
    ordinaryUnbrokeredAllowed: 0,
    ordinaryUnknownRouteBlocked: 0,
    missingProfileChannelBlocked: 0,
    dependencyBlocked: 0,
    conflictBlocked: 0,
    mandatoryDisableRefused: 0,
    prunedActiveDep: 0,
  };

  for (let i = 0; i < 80; i++) {
    const tag = `seed=${SEED} dag-case=${i}`;
    const nodeCount = 4 + randomInt(next, 6); // 4..10 nodes
    const mode = i % 2 === 0 ? 'strict-private' : 'ordinary';
    const brokerMode = mode === 'strict-private' ? 'strict' : 'ordinary';
    // Ensure strong coverage of verified-private, direct, unknown, and unsupported across BOTH modes
    const coverage = i < 16
      ? (mode === 'strict-private' ? 'verified-private' : 'direct')
      : coverages[i % coverages.length];
    const { broker } = makeBroker({ mode: brokerMode, coverage });

    // Build acyclic DAG catalog WITH multi-capability atomic manifest pairs (nodes 0 & 1 share mod-atomic on even cases)
    const pairAtomic = i % 2 === 0;
    const nodes = [];
    for (let k = 0; k < nodeCount; k++) {
      const name = `feat:${String(k).padStart(2, '0')}`;
      const schemaHash = `${(i + 1).toString(16).padStart(2, '0')}${k.toString(16).padStart(2, '0')}`.repeat(16);
      const dependencies = [];
      for (let d = 0; d < k; d++) {
        if (randomInt(next, 3) === 0) dependencies.push(`feat:${String(d).padStart(2, '0')}`);
      }
      const conflicts = [];
      if (k > 1 && randomInt(next, 4) === 0) {
        const candidate = `feat:${String(randomInt(next, k - 1)).padStart(2, '0')}`;
        if (!dependencies.includes(candidate)) conflicts.push(candidate);
      }
      const hasChannel = (i >= 12 && i < 16 && k === 2) ? true : randomInt(next, 2) === 0;
      // Explicitly generate clean sole-cause channel-bearing nodes with profileId: null (valid route, registered, no deps/conflicts)
      const missingChannelProfile = (i >= 12 && i < 16 && k === 2) || (hasChannel && i >= 16 && k === 2 && i % 5 === 0);
      const profileId = missingChannelProfile
        ? null
        : hasChannel
          ? `prof-${k % 3}`
          : (randomInt(next, 1) === 0 ? `prof-${k % 3}` : null);
      const channels = hasChannel ? ['relay'] : [];
      // Generate unbrokeredPaths on nodes in BOTH ordinary and strict-private modes
      const unbrokeredPaths = (i >= 16 && randomInt(next, 5) === 0) ? ['webrtc'] : [];
      const moduleId = pairAtomic && (k === 0 || k === 1) ? 'mod-atomic' : `mod-${k}`;
      nodes.push({
        name,
        protocolVersion: 1,
        schemaHash,
        moduleId,
        profileId,
        mandatory: k === 0 && i % 3 === 0,
        dependencies: (i >= 12 && i < 16 && k === 2) ? [] : dependencies,
        conflicts: (i >= 12 && i < 16 && k === 2) ? [] : conflicts,
        channels,
        unbrokeredPaths,
        dataClasses: ['private'],
      });
    }

    // Build G14 manifests (grouping shared moduleIds into atomic multi-capability manifests)
    const byModule = new Map();
    for (const n of nodes) {
      const list = byModule.get(n.moduleId) ?? [];
      list.push(n);
      byModule.set(n.moduleId, list);
    }
    const registeredManifests = new Map();
    const entries = [];
    for (const [modId, members] of byModule) {
      // Register most modules; deliberately omit some after case 16 to trigger UNSUPPORTED_PROVIDER
      if (i >= 16 && modId !== 'mod-atomic' && randomInt(next, 4) === 0) continue;
      // Occasionally add an extra schemaHash to atomic manifest to trigger !exactHashes -> UNSUPPORTED_PROVIDER
      const extraHash = modId === 'mod-atomic' && i >= 20 && i % 10 === 0 ? ['f'.repeat(64)] : [];
      const manifest = {
        format: 'p2p-offramp-extension',
        version: 1,
        id: modId,
        protocolVersion: 1,
        coreApiVersion: 1,
        capabilities: members.map(m => m.name),
        schemaHashes: [...members.map(m => m.schemaHash), ...extraHash],
      };
      registeredManifests.set(`${modId}:1`, manifest);
      entries.push({
        instance: {
          manifest,
          initialize: async () => ({ ok: true, value: undefined }),
          dispose: async () => {},
        },
      });
    }

    const regRes = createExtensionRegistry({
      entries,
      registeredCapabilities: nodes.map(n => n.name),
    });
    assert.equal(regRes.ok, true, `${tag}: createExtensionRegistry ok`);
    const registry = regRes.value;

    try {
      // Omit unbrokeredPaths on some cases to test fail-closed default ['static'], pass ['static'] in BOTH modes on others
      const omitUnbrokered = i >= 16 && i % 8 === 0;
      const runtimeUnbrokered = omitUnbrokered ? ['static'] : (i >= 16 && i % 4 === 1 ? ['static'] : []);
      const rtRes = createPolicyRuntime({
        broker,
        registry,
        catalog: nodes,
        ...(omitUnbrokered ? {} : { unbrokeredPaths: runtimeUnbrokered }),
      });
      assert.equal(rtRes.ok, true, `${tag}: createPolicyRuntime ok`);
      const runtime = rtRes.value;

      const required = [];
      const optional = [];
      const disabled = [];
      for (let k = 0; k < nodes.length; k++) {
        const n = nodes[k];
        const ref = { name: n.name, protocolVersion: n.protocolVersion, schemaHash: n.schemaHash };
        if (i < 16) {
          // Ensure clean positive required-enabled cases (both atomic pair enabled) + sole-cause missing-profile optional node on 12..15
          if (k <= 1) required.push(ref);
          else if (k === 2) optional.push(ref);
        } else {
          const pick = randomInt(next, 3);
          if (pick === 0) required.push(ref);
          else if (pick === 1) optional.push(ref);
          else if (pick === 2 && !n.mandatory) disabled.push(ref);
        }
      }
      const catalogProfiles = [...new Set(nodes.map(n => n.profileId).filter(p => p !== null))];
      const enabledProfiles = i < 16 ? catalogProfiles : catalogProfiles.filter(() => randomInt(next, 3) !== 0);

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

      const oracle = oracleEvaluate({
        nodes,
        registeredManifests,
        enabledProfiles,
        policy: policyObj,
        mode,
        coverage,
        runtimeUnbrokered,
      });

      const evalRes = evaluatePolicy(policyObj, runtime);
      assert.equal(evalRes.ok, true, `${tag}: evaluatePolicy ok`);
      const ev = evalRes.value;

      // Deep immutability & non-authority invariants
      assert.equal(Object.isFrozen(ev), true, `${tag}: evaluation frozen`);
      assert.equal(Object.isFrozen(ev.nodes), true, `${tag}: evaluation.nodes frozen`);
      assert.equal(Object.isFrozen(ev.blockedPaths), true, `${tag}: blockedPaths frozen`);
      assert.equal(ev.economicAuthority, false, `${tag}: economicAuthority false`);
      assert.equal(ev.nodes.length, nodes.length, `${tag}: evaluates every catalog node`);
      assert.deepEqual(ev.blockedPaths, oracle.blockedPaths, `${tag}: blockedPaths oracle parity`);
      assert.equal(ev.canPrepare, oracle.canPrepare, `${tag}: canPrepare independent oracle parity`);

      // Exact per-node state AND exact reasons parity against independent oracle
      const specByName = new Map(nodes.map(n => [n.name, n]));
      const evalByName = new Map(ev.nodes.map(n => [n.name, n]));
      for (let j = 0; j < ev.nodes.length; j++) {
        const nEval = ev.nodes[j];
        const spec = specByName.get(nEval.name);
        if (j > 0) assert.ok(compareCodeUnits(ev.nodes[j - 1].name, nEval.name) < 0, `${tag}: nodes strictly ascending`);
        assert.equal(Object.isFrozen(nEval), true, `${tag} ${nEval.name}: node eval frozen`);
        assert.equal(Object.isFrozen(nEval.reasons), true, `${tag} ${nEval.name}: reasons frozen`);
        assert.equal(Object.isFrozen(nEval.routes), true, `${tag} ${nEval.name}: routes frozen`);

        assert.equal(nEval.state, oracle.states.get(nEval.name), `${tag} ${nEval.name}: exact state matches independent oracle`);
        assert.deepEqual(nEval.reasons, oracle.reasons.get(nEval.name), `${tag} ${nEval.name}: exact reasons match independent oracle`);
        if (nEval.state === 'enabled') {
          stats.enabledNodes++;
        } else if (nEval.state === 'blocked') {
          if (nEval.reasons.includes('UNSUPPORTED_PROVIDER')) stats.unsupportedProviderBlocked++;
          if (nEval.reasons.includes('DEPENDENCY_BLOCKED')) stats.dependencyBlocked++;
          if (nEval.reasons.includes('CONFLICT')) stats.conflictBlocked++;
          if (spec.channels.length > 0 && spec.profileId === null && nEval.reasons.length === 1 && nEval.reasons[0] === 'MISSING_PROFILE') {
            stats.missingProfileChannelBlocked++;
          }
        }
      }

      // Atomic multi-capability group invariant: all members of a shared manifest are either ALL enabled or NONE enabled
      if (pairAtomic) {
        const s0 = evalByName.get('feat:00').state;
        const s1 = evalByName.get('feat:01').state;
        assert.equal(s0 === 'enabled', s1 === 'enabled', `${tag}: atomic pair all-or-nothing activation`);
        const grp = oracle.groups.get('mod-atomic:1');
        if (grp?.invalid === 'CONFLICT') stats.atomicPartialConflict++;
        if (grp?.invalid === 'UNSUPPORTED_PROVIDER') stats.atomicHashMismatch++;
      }

      // Non-vacuity tracking
      if (ev.canPrepare && oracle.requiredClosure.size > 0) stats.canPrepareTrueWithNonEmptyRequired++;
      if (!ev.canPrepare) stats.canPrepareFalse++;
      if (mode === 'strict-private' && runtimeUnbrokered.length > 0) {
        assert.equal(ev.canPrepare, false, `${tag}: strict-private unbrokered path forces canPrepare=false`);
        stats.strictUnbrokeredBlocked++;
        if (omitUnbrokered) stats.strictDefaultStaticBlocked++;
      }
      if (mode === 'ordinary' && runtimeUnbrokered.length > 0) {
        assert.deepEqual(ev.blockedPaths, [], `${tag}: ordinary mode does not block unbrokered runtime paths`);
        stats.ordinaryUnbrokeredAllowed++;
      }
      if (mode === 'ordinary' && (coverage === 'unknown' || coverage === 'unsupported')) {
        for (const n of nodes) {
          if (n.channels.length > 0 && oracle.active.has(n.name) && !disabled.some(d => d.name === n.name)) {
            assert.equal(evalByName.get(n.name).state, 'blocked', `${tag} ${n.name}: unknown/unsupported route blocks in ordinary`);
            stats.ordinaryUnknownRouteBlocked++;
          }
        }
      }
      stats.prunedActiveDep += oracle.prunedActive.size;

      // Mandatory disable -> UNAUTHORIZED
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

      // Mode mismatch with broker -> CONFLICT
      const wrongMode = evaluatePolicy({ ...policyObj, mode: mode === 'strict-private' ? 'ordinary' : 'strict-private' }, runtime);
      assert.equal(wrongMode.ok, false, `${tag}: broker mode mismatch fails`);
      assert.equal(wrongMode.error.code, 'CONFLICT', `${tag}: broker mode mismatch CONFLICT`);
    } finally {
      await registry.disposeAll();
      broker.dispose();
    }
  }

  // Targeted active-dependency orphan pruning case + catalog/runtime refusal boundaries
  const { broker } = makeBroker({ mode: 'ordinary', coverage: 'direct' });
  const depA = { name: 'dep:a', protocolVersion: 1, schemaHash: 'a'.repeat(64), moduleId: 'mod-a', profileId: null, mandatory: false, dependencies: [], conflicts: [], channels: [], unbrokeredPaths: [], dataClasses: ['private'] };
  const rootB = { name: 'root:b', protocolVersion: 1, schemaHash: 'b'.repeat(64), moduleId: 'mod-b', profileId: 'missing-prof', mandatory: false, dependencies: ['dep:a'], conflicts: [], channels: [], unbrokeredPaths: [], dataClasses: ['private'] };
  const regRes = createExtensionRegistry({
    registeredCapabilities: ['dep:a', 'root:b'],
    entries: [depA, rootB].map(n => ({
      instance: {
        manifest: { format: 'p2p-offramp-extension', version: 1, id: n.moduleId, protocolVersion: 1, coreApiVersion: 1, capabilities: [n.name], schemaHashes: [n.schemaHash] },
        initialize: async () => ({ ok: true, value: undefined }),
        dispose: async () => {},
      },
    })),
  });
  assert.equal(regRes.ok, true, `seed=${SEED}: boundary registry ok`);
  const reg = regRes.value;
  try {
    const rt = createPolicyRuntime({ broker, registry: reg, catalog: [depA, rootB], unbrokeredPaths: [] });
    assert.equal(rt.ok, true, `seed=${SEED}: prune runtime ok`);
    const prunedEval = evaluatePolicy({
      format: 'p2p-offramp-feature-policy', version: 1, policyId: 'prune', revision: 1,
      required: [], optional: [{ name: 'root:b', protocolVersion: 1, schemaHash: rootB.schemaHash }],
      disabled: [], mode: 'ordinary', profileIds: [],
    }, rt.value);
    assert.equal(prunedEval.ok, true, `seed=${SEED}: prune eval ok`);
    assert.equal(prunedEval.value.nodes.find(n => n.name === 'dep:a').state, 'disabled', `seed=${SEED}: orphaned active dep pruned to disabled`);
    stats.prunedActiveDep++;

    // Forged runtime, unknown policy ref, 64 ok vs 65 LIMIT_EXCEEDED, 1/2/3-node cycles, missing dep/conflict targets
    const forged = evaluatePolicy({
      format: 'p2p-offramp-feature-policy', version: 1, policyId: 'f', revision: 0,
      required: [], optional: [], disabled: [], mode: 'ordinary', profileIds: [],
    }, { kind: 'native-policy-runtime' });
    assert.equal(forged.ok, false, `seed=${SEED}: forged runtime fails`);
    assert.equal(forged.error.code, 'INVALID_INPUT', `seed=${SEED}: forged runtime INVALID_INPUT`);

    const unknownRef = evaluatePolicy({
      format: 'p2p-offramp-feature-policy', version: 1, policyId: 'u', revision: 0,
      required: [{ name: 'dep:a', protocolVersion: 1, schemaHash: 'c'.repeat(64) }], optional: [], disabled: [], mode: 'ordinary', profileIds: [],
    }, rt.value);
    assert.equal(unknownRef.ok, false, `seed=${SEED}: unknown hash fails`);
    assert.equal(unknownRef.error.code, 'UNSUPPORTED_PROVIDER', `seed=${SEED}: unknown hash UNSUPPORTED_PROVIDER`);

    const cat64 = Array.from({ length: 64 }, (_, k) => ({ ...depA, name: `n:${k}`, moduleId: `m-${k}` }));
    assert.equal(createPolicyRuntime({ broker, registry: reg, catalog: cat64, unbrokeredPaths: [] }).ok, true, `seed=${SEED}: 64 catalog nodes ok`);
    const cat65 = createPolicyRuntime({ broker, registry: reg, catalog: [...cat64, { ...depA, name: 'n:64', moduleId: 'm-64' }], unbrokeredPaths: [] });
    assert.equal(cat65.ok, false, `seed=${SEED}: 65 catalog nodes fails`);
    assert.equal(cat65.error.code, 'LIMIT_EXCEEDED', `seed=${SEED}: 65 catalog nodes LIMIT_EXCEEDED`);

    const selfCycle = createPolicyRuntime({ broker, registry: reg, catalog: [{ ...depA, dependencies: ['dep:a'] }], unbrokeredPaths: [] });
    assert.equal(selfCycle.ok, false, `seed=${SEED}: 1-node cycle fails`);
    assert.equal(selfCycle.error.code, 'CONFLICT', `seed=${SEED}: 1-node cycle CONFLICT`);

    const cyc3 = createPolicyRuntime({
      broker, registry: reg, unbrokeredPaths: [],
      catalog: [
        { ...depA, name: 'c:0', dependencies: ['c:1'] },
        { ...depA, name: 'c:1', dependencies: ['c:2'] },
        { ...depA, name: 'c:2', dependencies: ['c:0'] },
      ],
    });
    assert.equal(cyc3.ok, false, `seed=${SEED}: 3-node cycle fails`);
    assert.equal(cyc3.error.code, 'CONFLICT', `seed=${SEED}: 3-node cycle CONFLICT`);

    const missingDep = createPolicyRuntime({ broker, registry: reg, catalog: [{ ...depA, dependencies: ['ghost'] }], unbrokeredPaths: [] });
    assert.equal(missingDep.ok, false, `seed=${SEED}: missing dep fails`);
    assert.equal(missingDep.error.code, 'UNSUPPORTED_PROVIDER', `seed=${SEED}: missing dep UNSUPPORTED_PROVIDER`);

    const missingConflict = createPolicyRuntime({ broker, registry: reg, catalog: [{ ...depA, conflicts: ['ghost'] }], unbrokeredPaths: [] });
    assert.equal(missingConflict.ok, false, `seed=${SEED}: missing conflict target fails`);
    assert.equal(missingConflict.error.code, 'CONFLICT', `seed=${SEED}: missing conflict CONFLICT`);

    const selfConflict = createPolicyRuntime({ broker, registry: reg, catalog: [{ ...depA, conflicts: ['dep:a'] }], unbrokeredPaths: [] });
    assert.equal(selfConflict.ok, false, `seed=${SEED}: self-conflict fails`);
    assert.equal(selfConflict.error.code, 'CONFLICT', `seed=${SEED}: self-conflict CONFLICT`);

    // Disposed registry -> LOCKED
    await reg.disposeAll();
    const lockedEval = evaluatePolicy({
      format: 'p2p-offramp-feature-policy', version: 1, policyId: 'l', revision: 0,
      required: [], optional: [], disabled: [], mode: 'ordinary', profileIds: [],
    }, rt.value);
    assert.equal(lockedEval.ok, false, `seed=${SEED}: disposed registry fails`);
    assert.equal(lockedEval.error.code, 'LOCKED', `seed=${SEED}: disposed registry LOCKED`);
  } finally {
    await reg.disposeAll();
    broker.dispose();
  }

  for (const [metric, count] of Object.entries(stats)) {
    assert.ok(count > 0, `seed=${SEED}: non-vacuous DAG coverage ${metric}=${count} must be > 0`);
  }
});

test('privacy-policy PBT: createModeController stateful transitions, strict downgrade guard, evidence retirement, and disposal', async () => {
  const next = mulberry32(SEED ^ 0xabcdef12);
  const hash = 'a'.repeat(64);
  const capRef = { name: 'local:display', protocolVersion: 1, schemaHash: hash };
  const capNode = {
    ...capRef, moduleId: 'local-display', profileId: 'local-p', mandatory: false,
    dependencies: [], conflicts: [], channels: ['relay'], unbrokeredPaths: [], dataClasses: ['private'],
  };
  const stats = {
    ordinaryActivated: 0,
    strictActivated: 0,
    downgradeBlocked: 0,
    downgradeConsented: 0,
    evidenceRetired: 0,
    ordinaryDegraded: 0,
    drainBusyRefused: 0,
    cancelTransitionCancelled: 0,
    initFailureBlocked: 0,
  };

  for (let campaign = 0; campaign < 8; campaign++) {
    const tag = `seed=${SEED} mode-campaign=${campaign}`;
    let routeCoverage = 'verified-private';
    let failInit = false;
    let holdInit = false;
    let releaseInit = null;
    let enteredInit = null;
    const { broker, registry: issuer } = makeBroker({ mode: 'ordinary', coverage: 'verified-private' });
    const origInspect = issuer.inspect.bind(issuer);
    issuer.inspect = channel => ({ ...origInspect(channel), coverage: routeCoverage });

    const ctrl = createModeController({
      broker,
      catalog: [capNode],
      unbrokeredPaths: [],
      createRegistry: (generation, isCurrent) => createExtensionRegistry({
        generation,
        isCurrent,
        registeredCapabilities: [capRef.name],
        entries: [{
          instance: {
            manifest: { format: 'p2p-offramp-extension', version: 1, id: 'local-display', protocolVersion: 1, coreApiVersion: 1, capabilities: [capRef.name], schemaHashes: [hash] },
            initialize: async () => {
              if (holdInit) {
                enteredInit?.();
                await new Promise(done => { releaseInit = done; });
              }
              return failInit
                ? { ok: false, error: { code: 'UNAVAILABLE', message: 'fail', operationId: '', readOnly: true } }
                : { ok: true, value: undefined };
            },
            dispose: async () => {},
          },
        }],
      }),
    });

    const mkPolicy = (mode, rev) => ({
      format: 'p2p-offramp-feature-policy', version: 1, policyId: `mode-${campaign}`, revision: rev,
      required: [capRef], optional: [], disabled: [], mode, profileIds: ['local-p'],
    });

    const checkSnap = (snap, label) => {
      assert.equal(Object.isFrozen(snap), true, `${tag} ${label}: snapshot frozen`);
      assert.equal(snap.preparationFrozen, snap.state !== 'active' || snap.evaluation?.canPrepare !== true, `${tag} ${label}: preparationFrozen invariant`);
    };

    try {
      let prevGen = ctrl.inspectMode().policyGeneration;
      checkSnap(ctrl.inspectMode(), 'init');
      assert.equal(ctrl.inspectMode().state, 'inactive', `${tag}: initial inactive`);

      // Step 1: Activate ordinary or strict-private
      const startStrict = campaign % 2 === 0;
      const r1 = await ctrl.requestMode(mkPolicy(startStrict ? 'strict-private' : 'ordinary', 1));
      assert.equal(r1.ok, true, `${tag}: initial activation ok`);
      checkSnap(r1.value, 'r1');
      assert.equal(r1.value.state, 'active', `${tag}: r1 active`);
      assert.ok(r1.value.policyGeneration > prevGen, `${tag}: generation strictly increased`);
      prevGen = r1.value.policyGeneration;
      if (startStrict) stats.strictActivated++;
      else stats.ordinaryActivated++;

      // Step 2: Move to strict-private if started ordinary
      if (!startStrict) {
        const rStrict = await ctrl.requestMode(mkPolicy('strict-private', 2));
        assert.equal(rStrict.ok, true, `${tag}: upgrade to strict ok`);
        checkSnap(rStrict.value, 'rStrict');
        assert.ok(rStrict.value.policyGeneration > prevGen, `${tag}: upgrade gen increased`);
        prevGen = rStrict.value.policyGeneration;
        stats.strictActivated++;
      }

      // Step 3: Downgrade strict-private -> ordinary WITHOUT consent, with false, or with hostile getter MUST fail UNAUTHORIZED (0 getter hits)
      let consentGetterHits = 0;
      const hostileConsent = Object.defineProperty({}, 'ordinaryConsent', {
        enumerable: true, get() { consentGetterHits++; return true; },
      });
      for (const [cLabel, cVal] of [['omitted', undefined], ['false', { ordinaryConsent: false }], ['hostile-getter', hostileConsent]]) {
        const unconsented = await ctrl.requestMode(mkPolicy('ordinary', 3), cVal);
        assert.equal(unconsented.ok, false, `${tag}: downgrade (${cLabel}) refused`);
        assert.equal(unconsented.error.code, 'UNAUTHORIZED', `${tag}: downgrade (${cLabel}) UNAUTHORIZED`);
        assert.equal(ctrl.inspectMode().state, 'active', `${tag}: remains active after (${cLabel})`);
      }
      assert.equal(consentGetterHits, 0, `${tag}: zero hostile ordinaryConsent getter hits`);
      stats.downgradeBlocked++;

      // Step 4: Trigger evidence retirement in strict-private -> 'blocked', verify busy refusal during drain, await drain
      if (randomInt(next, 1) === 0 || campaign < 4) {
        routeCoverage = 'unknown';
        ctrl.onEvidenceChanged();
        const retiredSnap = ctrl.inspectMode();
        checkSnap(retiredSnap, 'retired');
        assert.equal(retiredSnap.state, 'blocked', `${tag}: strict-private evidence loss blocks`);
        assert.equal(retiredSnap.preparationFrozen, true, `${tag}: frozen on retirement`);
        stats.evidenceRetired++;
        const duringDrain = await ctrl.requestMode(mkPolicy('ordinary', 4), { ordinaryConsent: true });
        assert.equal(duringDrain.ok, false, `${tag}: requestMode during retirement drain refused`);
        assert.equal(duringDrain.error.code, 'LIMIT_EXCEEDED', `${tag}: drain refusal LIMIT_EXCEEDED`);
        stats.drainBusyRefused++;
        await new Promise(done => setImmediate(done));
        routeCoverage = 'verified-private';
      }

      // Step 5: Consented downgrade strict -> ordinary succeeds after drain, then exercise ordinary-mode 'degraded' retirement
      const consented = await ctrl.requestMode(mkPolicy('ordinary', 4), { ordinaryConsent: true });
      assert.equal(consented.ok, true, `${tag}: consented downgrade ok`);
      checkSnap(consented.value, 'consented');
      assert.equal(consented.value.state, 'active', `${tag}: active in ordinary`);
      assert.equal(consented.value.requestedMode, 'ordinary', `${tag}: requestedMode ordinary`);
      stats.downgradeConsented++;

      if (campaign < 4) {
        routeCoverage = 'unknown';
        ctrl.onEvidenceChanged();
        const degSnap = ctrl.inspectMode();
        checkSnap(degSnap, 'ordinary-degraded');
        assert.equal(degSnap.state, 'degraded', `${tag}: ordinary-mode evidence loss transitions to degraded`);
        assert.equal(degSnap.preparationFrozen, true, `${tag}: degraded freezes preparation`);
        await new Promise(done => setImmediate(done));
        routeCoverage = 'verified-private';
        stats.ordinaryDegraded++;
      }

      // Step 6: cancelTransition ignores wrong generation and cancels active generation
      if (campaign < 4) {
        holdInit = true;
        const initEntered = new Promise(done => { enteredInit = done; });
        const pendingReq = ctrl.requestMode(mkPolicy('ordinary', 5));
        await initEntered;
        const activeGen = ctrl.inspectMode().policyGeneration;
        ctrl.cancelTransition(activeGen - 1); // wrong generation -> no-op
        assert.equal(ctrl.inspectMode().state, 'validating', `${tag}: wrong-gen cancelTransition is no-op`);
        ctrl.cancelTransition(activeGen);
        assert.equal(ctrl.inspectMode().state, 'blocked', `${tag}: matching-gen cancelTransition blocks`);
        releaseInit();
        const cancelledRes = await pendingReq;
        assert.equal(cancelledRes.ok, false, `${tag}: cancelled transition fails`);
        assert.equal(cancelledRes.error.code, 'CANCELLED', `${tag}: cancelled transition CANCELLED`);
        holdInit = false;
        stats.cancelTransitionCancelled++;
      }

      // Step 7: Initializer failure transitions to blocked & preparationFrozen: true
      failInit = true;
      const failedInit = await ctrl.requestMode(mkPolicy('ordinary', 6));
      assert.equal(failedInit.ok, false, `${tag}: failing init fails`);
      assert.equal(failedInit.error.code, 'UNAVAILABLE', `${tag}: failing init UNAVAILABLE`);
      const blockedSnap = ctrl.inspectMode();
      checkSnap(blockedSnap, 'blockedInit');
      assert.equal(blockedSnap.state, 'blocked', `${tag}: blocked after init failure`);
      stats.initFailureBlocked++;

      // Step 8: Dispose transitions to inactive/frozen and locks permanently
      await ctrl.dispose();
      const disposedSnap = ctrl.inspectMode();
      checkSnap(disposedSnap, 'disposed');
      assert.equal(disposedSnap.state, 'inactive', `${tag}: post-dispose state inactive`);
      assert.equal(disposedSnap.preparationFrozen, true, `${tag}: post-dispose preparationFrozen true`);
      const afterDispose = await ctrl.requestMode(mkPolicy('ordinary', 7));
      assert.equal(afterDispose.ok, false, `${tag}: post-dispose fails`);
      assert.equal(afterDispose.error.code, 'LOCKED', `${tag}: post-dispose LOCKED`);
    } finally {
      if (releaseInit) releaseInit();
      await ctrl.dispose();
      broker.dispose();
    }
  }

  for (const [metric, count] of Object.entries(stats)) {
    assert.ok(count > 0, `seed=${SEED}: non-vacuous mode controller coverage ${metric}=${count} must be > 0`);
  }
});
