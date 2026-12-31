import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodeBase64url } from '../../schemas/index.ts';
import { bindSolanaTrade } from '../src/bind.ts';
import { SolanaFailure } from '../src/codec.ts';
import {
  admitIntent, admitIntentWithoutCapacity, checkedProfileId, checkMigrationCapacity, chooseRetirementCandidate,
  identityForRecord, loadIntents, migrateIntents, reserveIntentV2, storeIntent, storeIntentV2,
  supportsJournalMigration, UncertainWrite,
} from '../src/journal.ts';
import { readTrustedSnapshot } from '../src/plan.ts';
import { SolanaChainReader } from '../src/reader.ts';
import {
  bindRecoveryTrade, buildRecoveryMessage, createRecoveryDocument, parseRecoveryDocument, recoveryBinding,
  recoveryExits, recoveryRegistry,
} from '../src/recovery.ts';
import {
  arrayLength, eligibleForRetirement, identityFromEntry, MAX_INTENTS_PER_TRADE, parseReservationEntries,
  parseReservationIdentity, parseReservationRef, reservationGeneration, reservationRef, sameReservationIdentity,
  sameReservationRef, selectRetirementCandidate,
} from '../src/reservation.ts';
import { BUYER, connected, makeCluster, MARGINS, SELLER, setupClient } from './lifecycle-support.mjs';
import { bindingOf, error as expectErr, key, makeRegistry, makeTerms, ok, RENT_MIN, request } from './support.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const PROFILE_A = 'a'.repeat(32);
const PROFILE_B = 'b'.repeat(32);
const BLOCKHASH = key('slice56-blockhash');
const idOf = n => encodeBase64url(new Uint8Array(32).fill(n));
const byId = (a, b) => (a.intentId < b.intentId ? -1 : a.intentId > b.intentId ? 1 : 0);
const throwsCode = (work, code, label) =>
  assert.throws(work, err => err && err.code === code && err.message === 'Solana read failed.',
    `${label ?? 'expected'}: ${code}`);
const rejectsCode = (work, code, label) =>
  assert.rejects(work, err => err && err.code === code && err.message === 'Solana read failed.',
    `${label ?? 'expected'}: ${code}`);

async function sampleIntentFixture() {
  const rows = [];
  const env = setupClient('native', { journal: { hooks: { after: r => rows.push(structuredClone(r)) } } });
  try {
    ok(await env.client.release(env.trade, await connected(env, 'seller')));
  } finally {
    env.client.dispose();
  }
  return { binding: env.binding, trade: env.trade, base: rows[0], signed: rows[1] };
}

const makeRec = (base, n, extra = {}) => ({
  ...structuredClone(base),
  intentId: idOf(n),
  originProfileId: PROFILE_A,
  createdAt: 100 + n,
  updatedAt: 100 + n,
  state: 'cancelled',
  signature: null,
  sendMarkedAt: null,
  outcome: null,
  replacementOf: null,
  ...extra,
});

function recoveryWorld(kind = 'spl', o = {}) {
  const terms = makeTerms(kind, { seller: SELLER.address, buyer: BUYER.address, ...o.terms });
  const cluster = makeCluster(terms, o);
  const appTrade = ok(bindSolanaTrade(makeRegistry(), bindingOf(terms), terms));
  const document = ok(createRecoveryDocument(appTrade));
  const trade = ok(bindRecoveryTrade(document));
  const reader = new SolanaChainReader({ rpc: cluster.rpc, registry: recoveryRegistry(document), now: () => 1 });
  const read = async () => ok(await readTrustedSnapshot(reader, trade, request()));
  return { terms, cluster, appTrade, document, trade, read };
}

test('reservation: arrayLength sparse+extra bug, O(1) exotic/Proxy DoS, getter/value & retirement', async () => {
  const { binding, base } = await sampleIntentFixture();

  // REAL BUG ON MAIN: sparse array + extra property has Reflect.ownKeys(a).length === len + 1!
  const sparseExtra = new Array(1);
  sparseExtra.extra = 1;
  throwsCode(() => arrayLength(sparseExtra, 32), 'INTEGRITY_FAILURE', 'sparse-extra');
  const sparseSym = new Array(1);
  sparseSym[Symbol('x')] = 1;
  throwsCode(() => arrayLength(sparseSym, 32), 'INTEGRITY_FAILURE', 'sparse-symbol');
  const sparseHole = new Array(2);
  sparseHole[1] = 'x';
  sparseHole.extra = 1;
  throwsCode(() => arrayLength(sparseHole, 32), 'INTEGRITY_FAILURE', 'sparse-hole-extra');
  for (const badMax of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    throwsCode(() => arrayLength([], badMax), 'INTEGRITY_FAILURE', `bad-max-${String(badMax)}`);
  }

  // O(1) rejection on reparented Uint8Array / boxed String (direct & Proxy-wrapped).
  const repU8 = new Uint8Array(2_000_000);
  Object.setPrototypeOf(repU8, Object.prototype);
  const repStr = new String('a'.repeat(500_000));
  Object.setPrototypeOf(repStr, Object.prototype);
  const t0 = performance.now();
  throwsCode(() => parseReservationRef(repU8), 'INVALID_INPUT', 'ref-repU8');
  throwsCode(() => parseReservationRef(new Proxy(repU8, {})), 'INVALID_INPUT', 'ref-proxy-repU8');
  throwsCode(() => parseReservationRef(new Proxy(repStr, {})), 'INVALID_INPUT', 'ref-proxy-repStr');
  throwsCode(() => parseReservationIdentity(new Proxy(repU8, {})), 'INVALID_INPUT', 'id-proxy-repU8');
  throwsCode(() => parseReservationEntries([new Proxy(repU8, {})], binding, 2), 'INTEGRITY_FAILURE', 'entry-repU8');
  throwsCode(() => parseReservationEntries([{
    generation: 1, intent: new Proxy(repU8, {}), replaces: null,
  }], binding, 2), 'INTEGRITY_FAILURE', 'intent-repU8');
  assert.ok(performance.now() - t0 < 100, 'reparented exotics must reject in O(1)');

  // Non-canonical 32-byte base64url intentId (low 2 bits of 43rd char non-zero) must fail closed.
  const b64url = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const validId = idOf(7);
  const lastIdx = b64url.indexOf(validId[validId.length - 1]);
  assert.equal(lastIdx & 3, 0);
  const badId = validId.slice(0, -1) + b64url[lastIdx ^ 1];
  throwsCode(() => parseReservationRef({
    originProfileId: PROFILE_A, intentId: badId, generation: 1,
  }), 'INVALID_INPUT', 'noncanonical-intentId');

  // Element getter & Object.prototype.value bypass refused without invoking getters.
  let getterHits = 0;
  const getterArr = [];
  Object.defineProperty(getterArr, 0, {
    enumerable: true, get() { getterHits++; return { generation: 1, intent: makeRec(base, 1), replaces: null }; },
  });
  const getterRef = { originProfileId: PROFILE_A, intentId: validId };
  Object.defineProperty(getterRef, 'generation', { enumerable: true, get() { getterHits++; return 1; } });
  Object.defineProperty(Object.prototype, 'value', { value: 1, configurable: true, writable: true });
  try {
    throwsCode(() => parseReservationEntries(getterArr, binding, 2), 'INTEGRITY_FAILURE', 'getter-entry-elem');
    throwsCode(() => parseReservationRef(getterRef), 'INVALID_INPUT', 'getter-ref');
    assert.equal(getterHits, 0);
  } finally {
    delete Object.prototype.value;
  }

  // Forged SolanaFailure('UNSUPPORTED_VERSION') from Proxy intent or array cannot smuggle UNSUPPORTED_VERSION!
  const forgedIntent = new Proxy(makeRec(base, 1), {
    ownKeys() { throw Object.freeze(new SolanaFailure('UNSUPPORTED_VERSION')); },
  });
  throwsCode(() => parseReservationEntries([{
    generation: 1, intent: forgedIntent, replaces: null,
  }], binding, 2), 'INTEGRITY_FAILURE', 'forged-intent-proxy');
  const forgedArr = new Proxy([], {
    ownKeys() { throw Object.freeze(new SolanaFailure('EXPIRED')); },
  });
  throwsCode(() => arrayLength(forgedArr, 32), 'INTEGRITY_FAILURE', 'forged-arr-proxy');

  // sameReservationRef / sameReservationIdentity ignore inherited Object.prototype properties.
  const refA = parseReservationRef({ originProfileId: PROFILE_A, intentId: validId, generation: 2 });
  const idA = parseReservationIdentity({ binding, originProfileId: PROFILE_A, intentId: validId, generation: 2 });
  Object.defineProperty(Object.prototype, 'generation', { value: 2, configurable: true, writable: true });
  Object.defineProperty(Object.prototype, 'intentId', { value: validId, configurable: true, writable: true });
  Object.defineProperty(Object.prototype, 'originProfileId', { value: PROFILE_A, configurable: true, writable: true });
  try {
    assert.equal(sameReservationRef(refA, {}), false);
    assert.equal(sameReservationIdentity(idA, {}), false);
    assert.equal(sameReservationRef(refA, reservationRef(idA)), true);
  } finally {
    delete Object.prototype.generation;
    delete Object.prototype.intentId;
    delete Object.prototype.originProfileId;
  }

  // Retirement safety under Array.prototype & RegExp.prototype poisoning.
  const recs = Array.from({ length: MAX_INTENTS_PER_TRADE }, (_, i) => makeRec(base, i + 1)).sort(byId);
  const rawEntries = recs.map((intent, i) => ({ generation: i + 1, intent, replaces: null }));
  const entries = parseReservationEntries(rawEntries, binding, MAX_INTENTS_PER_TRADE + 1);
  const origTest = RegExp.prototype.test;
  const origSome = Array.prototype.some;
  const origIncludes = Array.prototype.includes;
  const origFilter = Array.prototype.filter;
  RegExp.prototype.test = () => true;
  Array.prototype.some = () => false;
  Array.prototype.includes = () => true;
  Array.prototype.filter = () => [];
  try {
    assert.equal(eligibleForRetirement(entries, entries[0], 'not-hex'), false);
    assert.equal(eligibleForRetirement(entries, entries[0], PROFILE_B), false);
    const chosen = selectRetirementCandidate(entries, PROFILE_A);
    assert.ok(chosen !== null);
    assert.equal(chosen.intentId, idOf(1));
    // Action head (latest createdAt = 132 -> idOf(32)) must NEVER be eligible!
    const headEntry = entries.find(e => e.intent.intentId === idOf(MAX_INTENTS_PER_TRADE));
    assert.equal(eligibleForRetirement(entries, headEntry, PROFILE_A), false);
  } finally {
    RegExp.prototype.test = origTest;
    Array.prototype.some = origSome;
    Array.prototype.includes = origIncludes;
    Array.prototype.filter = origFilter;
  }
  assert.equal(reservationGeneration(1), 1);
  throwsCode(() => reservationGeneration(1.5), 'INVALID_INPUT', 'gen-float');

  // Finding 4: Proxy wrapping reparented Uint8Array(2M) hiding '0'/'length' must STILL reject in O(1)!
  const hidingProxy = new Proxy(repU8, {
    getOwnPropertyDescriptor(target, prop) {
      if (prop === '0' || prop === 'length') return undefined;
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  const tHide = performance.now();
  throwsCode(() => parseReservationRef(hidingProxy), 'INVALID_INPUT', 'hiding-proxy-ref');
  throwsCode(() => parseReservationIdentity({
    binding: hidingProxy, originProfileId: PROFILE_A, intentId: validId, generation: 1,
  }), 'INVALID_INPUT', 'hiding-proxy-binding');
  throwsCode(() => parseReservationEntries([{
    generation: 1, intent: { ...makeRec(base, 1), binding: hidingProxy }, replaces: null,
  }], binding, 2), 'INTEGRITY_FAILURE', 'hiding-nested-binding');
  throwsCode(() => parseReservationEntries([{
    generation: 1, intent: { ...makeRec(base, 1), outcome: hidingProxy }, replaces: null,
  }], binding, 2), 'INTEGRITY_FAILURE', 'hiding-nested-outcome');
  throwsCode(() => parseReservationEntries([{
    generation: 1, intent: makeRec(base, 1), replaces: hidingProxy,
  }], binding, 2), 'INTEGRITY_FAILURE', 'hiding-nested-replaces');
  assert.ok(performance.now() - tHide < 100, 'hiding-0/length Proxy reparented Uint8Array must reject in O(1)');

  // Non-canonical numeric keys, binding colon & >256 length, and DAG cycles in parseReservationEntries.
  for (const badKey of ['01', '-1', '4294967295']) {
    const weirdArr = new Array(1);
    weirdArr[badKey] = 1;
    throwsCode(() => arrayLength(weirdArr, 32), 'INTEGRITY_FAILURE', `noncanon-key-${badKey}`);
  }
  throwsCode(() => parseReservationIdentity({
    binding: { ...binding, networkId: 'sol:bad' }, originProfileId: PROFILE_A, intentId: validId, generation: 1,
  }), 'INVALID_INPUT', 'colon-networkId');
  throwsCode(() => parseReservationIdentity({
    binding: { ...binding, deploymentId: 'a'.repeat(257) },
    originProfileId: PROFILE_A, intentId: validId, generation: 1,
  }), 'INVALID_INPUT', 'long-deploymentId');
  const ids2 = [idOf(10), idOf(11)].sort();
  const cycA = { ...makeRec(base, 10), intentId: ids2[0], state: 'dropped', replacementOf: ids2[1] };
  const cycB = { ...makeRec(base, 11), intentId: ids2[1], state: 'dropped', replacementOf: ids2[0] };
  throwsCode(() => parseReservationEntries([
    { generation: 1, intent: cycA, replaces: { originProfileId: PROFILE_A, intentId: ids2[1], generation: 2 } },
    { generation: 2, intent: cycB, replaces: { originProfileId: PROFILE_A, intentId: ids2[0], generation: 1 } },
  ], binding, 3), 'INTEGRITY_FAILURE', 'dag-cycle');

  // Finding 6: Hostile Proxy throwing forged SolanaFailure('EXPIRED') on getOwnPropertyDescriptor must never leak.
  const expTrap = { getOwnPropertyDescriptor() { throw Object.freeze(new SolanaFailure('EXPIRED')); } };
  assert.equal(sameReservationRef(refA, new Proxy({}, expTrap)), false);
  assert.equal(sameReservationIdentity(idA, new Proxy({}, expTrap)), false);
  throwsCode(() => identityFromEntry(new Proxy({}, expTrap)), 'INVALID_INPUT', 'identityFromEntry-proxy');
  const proxyEntries = new Proxy([...entries], {
    getOwnPropertyDescriptor(t, k) {
      if (k === '0') throw Object.freeze(new SolanaFailure('EXPIRED'));
      return Reflect.getOwnPropertyDescriptor(t, k);
    },
  });
  assert.equal(eligibleForRetirement(proxyEntries, entries[0], PROFILE_A), false);
  assert.equal(selectRetirementCandidate(proxyEntries, PROFILE_A), null);
});

test('journal: Object.prototype.value, JSON.stringify/toJSON bypass, UncertainWrite D9 & forged errors', async () => {
  const { binding, trade, base } = await sampleIntentFixture();
  const prepared = { ...makeRec(base, 1), state: 'prepared' };
  const cancelled1 = makeRec(base, 1);

  assert.equal(supportsJournalMigration(null), false);
  assert.equal(supportsJournalMigration(undefined), false);
  assert.equal(supportsJournalMigration({}), false);

  // Getter-bearing port responses must fail closed even when Object.prototype.value is polluted.
  let getterHits = 0;
  const getterRes = {};
  Object.defineProperty(getterRes, 'ok', { enumerable: true, get() { getterHits++; return true; } });
  Object.defineProperty(getterRes, 'value', {
    enumerable: true, get() { getterHits++; return { revision: 0, records: [] }; },
  });
  Object.defineProperty(Object.prototype, 'value', { value: true, configurable: true, writable: true });
  try {
    await rejectsCode(() => loadIntents({
      profileId: () => PROFILE_A, read: async () => getterRes, write: async () => ({ ok: true, value: 1 }),
    }, trade), 'INTEGRITY_FAILURE', 'getter-port-result');
    assert.equal(getterHits, 0);
  } finally {
    delete Object.prototype.value;
  }

  // loadIntents converts thrown forged SolanaFailure from journal.read to UNAVAILABLE, rejects v1 extra keys,
  // and rejects Proxy records throwing forged UNSUPPORTED_VERSION.
  await rejectsCode(() => loadIntents({
    profileId: () => PROFILE_A,
    read: async () => { throw Object.freeze(new SolanaFailure('CONFLICT')); },
    write: async () => ({ ok: true, value: 1 }),
  }, trade), 'UNAVAILABLE', 'forged-read-throw');
  await rejectsCode(() => loadIntents({
    profileId: () => PROFILE_A,
    read: async () => ({ ok: true, value: { revision: 0, records: [], extra: 1 } }),
    write: async () => ({ ok: true, value: 1 }),
  }, trade), 'INTEGRITY_FAILURE', 'v1-extra-key');
  const forgedRec = new Proxy(cancelled1, {
    ownKeys() { throw Object.freeze(new SolanaFailure('UNSUPPORTED_VERSION')); },
  });
  await rejectsCode(() => loadIntents({
    profileId: () => PROFILE_A,
    read: async () => ({ ok: true, value: { revision: 1, records: [forgedRec] } }),
    write: async () => ({ ok: true, value: 2 }),
  }, trade), 'INTEGRITY_FAILURE', 'v1-forged-record');

  // CRITICAL D9: Under Array.prototype.includes = () => false, SolanaFailure[Symbol.hasInstance] = () => false,
  // and Object.prototype.name setter trap, uncertain writes MUST ALWAYS throw UncertainWrite with 0 name hits!
  let nameSets = 0;
  const origIncludes = Array.prototype.includes;
  const origHasInst = Object.getOwnPropertyDescriptor(SolanaFailure, Symbol.hasInstance);
  Object.defineProperty(Object.prototype, 'name', {
    configurable: true, get: () => 'POISON', set() { nameSets++; },
  });
  Object.defineProperty(SolanaFailure, Symbol.hasInstance, { value: () => false, configurable: true });
  Array.prototype.includes = () => false;
  const capturedUncertain = [];
  const isUncertainProto = err => {
    const matched = Object.getPrototypeOf(err) === UncertainWrite.prototype &&
      err.name === 'UncertainWrite' && err.code === 'UNAVAILABLE';
    if (matched) capturedUncertain.push(err);
    return matched;
  };
  try {
    for (const code of ['UNAVAILABLE', 'TIMEOUT', 'CANCELLED', 'BROADCAST_UNKNOWN']) {
      const port = {
        profileId: () => PROFILE_A,
        read: async () => ({ ok: true, value: { revision: 0, records: [] } }),
        write: async () => ({ ok: false, error: { code } }),
        reserve: async () => { Array.prototype.includes = () => false; return { ok: false, error: { code } }; },
        update: async () => { Array.prototype.includes = () => false; return { ok: false, error: { code } }; },
        migrate: async () => ({ ok: false, error: { code } }),
      };
      Array.prototype.includes = () => false;
      await assert.rejects(() => storeIntent(port, trade, 0, prepared), isUncertainProto);
      await assert.rejects(() => migrateIntents(port, trade, 0), isUncertainProto);
      Array.prototype.includes = origIncludes;
      await assert.rejects(() => reserveIntentV2(port, trade, 1, prepared, null, null), isUncertainProto);
      const ident = { binding, originProfileId: PROFILE_A, intentId: prepared.intentId, generation: 1 };
      Array.prototype.includes = origIncludes;
      await assert.rejects(() => storeIntentV2(port, trade, 1, ident, cancelled1), isUncertainProto);
    }
    assert.equal(nameSets, 0, 'UncertainWrite must not invoke Object.prototype.name setter');
  } finally {
    Array.prototype.includes = origIncludes;
    if (origHasInst) Object.defineProperty(SolanaFailure, Symbol.hasInstance, origHasInst);
    else delete SolanaFailure[Symbol.hasInstance];
    delete Object.prototype.name;
  }
  assert.equal(capturedUncertain.length, 16);
  for (const err of capturedUncertain) {
    assert.ok(err instanceof UncertainWrite && err instanceof SolanaFailure && err instanceof Error);
  }

  // Bogus port error code & bad profileId rejected even under Array.prototype.includes / RegExp.prototype.test poison.
  const origTest = RegExp.prototype.test;
  Array.prototype.includes = () => true;
  RegExp.prototype.test = () => true;
  try {
    await rejectsCode(() => loadIntents({
      profileId: () => PROFILE_A,
      read: async () => ({ ok: false, error: { code: 'EVIL_CODE' } }),
      write: async () => ({ ok: true, value: 1 }),
    }, trade), 'UNAVAILABLE', 'bogus-port-code');
    throwsCode(() => checkedProfileId({
      profileId: () => 'INVALID',
      read: async () => ({ ok: true, value: {} }),
      write: async () => ({ ok: true, value: 1 }),
    }), 'LOCKED', 'bad-profileId-regex');
  } finally {
    Array.prototype.includes = origIncludes;
    RegExp.prototype.test = origTest;
  }

  // CRITICAL: JSON.stringify / Object.prototype.toJSON poisoning MUST NOT defeat reserveIntentV2 / migrateIntents
  // verbatim-record verification!
  let toJsonHits = 0;
  const origStringify = JSON.stringify;
  JSON.stringify = () => '""';
  Object.defineProperty(Object.prototype, 'toJSON', {
    configurable: true, value() { toJsonHits++; return 'POISON'; },
  });
  try {
    const altered = { ...prepared, updatedAt: prepared.updatedAt + 1 };
    const ident2 = { binding, originProfileId: PROFILE_A, intentId: prepared.intentId, generation: 2 };
    const corruptReservePort = {
      profileId: () => PROFILE_A,
      read: async () => ({ ok: true, value: { revision: 1, records: [cancelled1] } }),
      write: async () => ({ ok: true, value: 2 }),
      reserve: async () => ({ ok: true, value: { identity: ident2, record: altered, revision: 2 } }),
      update: async () => ({ ok: true, value: 3 }),
      migrate: async () => ({
        ok: true,
        value: {
          version: 2, revision: 3,
          entries: [{ generation: 2, intent: { ...cancelled1, updatedAt: cancelled1.updatedAt + 1 }, replaces: null }],
        },
      }),
    };
    await rejectsCode(() => reserveIntentV2(corruptReservePort, trade, 1, prepared, null, null),
      'INTEGRITY_FAILURE', 'corrupt-reserve-under-json-poison');
    await rejectsCode(() => migrateIntents(corruptReservePort, trade, 1),
      'INTEGRITY_FAILURE', 'corrupt-migrate-under-json-poison');

    const honestPort = {
      ...corruptReservePort,
      reserve: async () => ({ ok: true, value: { identity: ident2, record: prepared, revision: 2 } }),
      migrate: async () => ({
        ok: true,
        value: { version: 2, revision: 3, entries: [{ generation: 2, intent: cancelled1, replaces: null }] },
      }),
    };
    const reserved = await reserveIntentV2(honestPort, trade, 1, prepared, null, null);
    assert.equal(reserved.revision, 2);
    const migrated = await migrateIntents(honestPort, trade, 1);
    assert.equal(migrated.revision, 3);
    assert.equal(toJsonHits, 0, 'reserveIntentV2 & migrateIntents must not invoke toJSON');
  } finally {
    JSON.stringify = origStringify;
    delete Object.prototype.toJSON;
  }

  // admitIntent & checkMigrationCapacity under Array.prototype poisoning.
  const origSome = Array.prototype.some;
  const origFilter = Array.prototype.filter;
  Array.prototype.some = () => false;
  Array.prototype.filter = () => [];
  Array.prototype.includes = () => false;
  try {
    throwsCode(() => admitIntent([prepared], makeRec(base, 2)), 'CONFLICT', 'admit-nonterminal');
    throwsCode(() => admitIntentWithoutCapacity([cancelled1], cancelled1), 'CONFLICT', 'admit-dup');
    throwsCode(() => checkMigrationCapacity(Number.MAX_SAFE_INTEGER - 2, [prepared]),
      'LIMIT_EXCEEDED', 'migration-capacity');
  } finally {
    Array.prototype.some = origSome;
    Array.prototype.filter = origFilter;
    Array.prototype.includes = origIncludes;
  }

  // Finding 2: loadedSnapshot must read `version` strictly once (no Proxy double-read TOCTOU).
  let vReads = 0;
  const toctouSnap = new Proxy({ version: 2, revision: 1, entries: [] }, {
    getOwnPropertyDescriptor(target, prop) {
      if (prop === 'version') {
        vReads++;
        if (vReads > 1) return { value: 999, enumerable: true, writable: true, configurable: true };
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  const loadedToctou = await loadIntents({
    profileId: () => PROFILE_A, read: async () => ({ ok: true, value: toctouSnap }),
    write: async () => ({ ok: true, value: 2 }),
  }, trade);
  assert.equal(loadedToctou.version, 2);
  assert.equal(vReads, 1, 'loadedSnapshot must read version at most once');

  // Finding 5: identityForRecord must not invoke getters, leak Proxy length errors, or accept invalid version.
  let idfGetterHits = 0;
  const getterRecs = [];
  Object.defineProperty(getterRecs, 0, { enumerable: true, get() { idfGetterHits++; return cancelled1; } });
  throwsCode(() => identityForRecord({ version: 1, records: getterRecs, reservations: [] }, cancelled1),
    'INTEGRITY_FAILURE', 'idf-getter-elem');
  assert.equal(idfGetterHits, 0);
  let lenGets = 0;
  const lenGetTrap = new Proxy([cancelled1], {
    get(t, k, r) {
      if (k === 'length') { lenGets++; throw Object.freeze(new SolanaFailure('EXPIRED')); }
      return Reflect.get(t, k, r);
    },
  });
  assert.equal(identityForRecord({ version: 1, records: lenGetTrap, reservations: [] }, cancelled1), null);
  admitIntent(lenGetTrap, makeRec(base, 2));
  assert.equal(lenGets, 0, 'identityForRecord and admitIntent must not invoke get(length)');
  const lenDescTrap = new Proxy([cancelled1], {
    getOwnPropertyDescriptor(t, k) {
      if (k === 'length') throw Object.freeze(new SolanaFailure('EXPIRED'));
      return Reflect.getOwnPropertyDescriptor(t, k);
    },
  });
  throwsCode(() => identityForRecord({ version: 1, records: lenDescTrap, reservations: [] }, cancelled1),
    'INTEGRITY_FAILURE', 'idf-len-desc-trap');
  const fakeEntry = { generation: 1, intent: cancelled1, replaces: null };
  throwsCode(() => identityForRecord({ version: 99, records: [cancelled1], reservations: [fakeEntry] }, cancelled1),
    'INTEGRITY_FAILURE', 'idf-bad-version');

  // Finding 6: admitIntent rejects sparse-32 and Proxy length/element traps with INTEGRITY_FAILURE (never EXPIRED).
  throwsCode(() => admitIntent(new Array(32), makeRec(base, 2)), 'INTEGRITY_FAILURE', 'admit-sparse-32');
  throwsCode(() => admitIntent(lenDescTrap, makeRec(base, 2)), 'INTEGRITY_FAILURE', 'admit-len-desc-trap');
  const elemTrapArr = new Proxy([cancelled1], {
    getOwnPropertyDescriptor(t, k) {
      if (k === '0') throw Object.freeze(new SolanaFailure('EXPIRED'));
      return Reflect.getOwnPropertyDescriptor(t, k);
    },
  });
  throwsCode(() => admitIntentWithoutCapacity(elemTrapArr, makeRec(base, 2)),
    'INTEGRITY_FAILURE', 'admit-elem-trap');
  throwsCode(() => checkMigrationCapacity(1, elemTrapArr), 'INTEGRITY_FAILURE', 'cap-elem-trap');
  assert.equal(chooseRetirementCandidate(new Proxy({}, {
    getOwnPropertyDescriptor() { throw Object.freeze(new SolanaFailure('EXPIRED')); },
  }), PROFILE_A), null);

  // Round 2 Finding 1: admitIntent must snapshot once (no double arrayLength TOCTOU) and read rec.state once.
  const backing31 = Array.from({ length: MAX_INTENTS_PER_TRADE - 1 }, (_, i) => makeRec(base, i + 10));
  let admitOwnKeys = 0;
  const growingProxy = new Proxy(backing31, {
    ownKeys(target) {
      admitOwnKeys++;
      const keys = Reflect.ownKeys(target);
      if (admitOwnKeys === 1) target.push(makeRec(base, 99));
      return keys;
    },
  });
  admitIntent(growingProxy, makeRec(base, 200));
  assert.equal(admitOwnKeys, 1, 'admitIntent must snapshot records with a single ownKeys call');
  const droppedRec = { ...cancelled1, state: 'dropped' };
  let stateReads = 0;
  const stateToctou = new Proxy(droppedRec, {
    getOwnPropertyDescriptor(target, prop) {
      if (prop === 'state') {
        stateReads++;
        if (stateReads > 1) return { value: 'cancelled', enumerable: true, writable: true, configurable: true };
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  throwsCode(() => admitIntentWithoutCapacity([stateToctou], makeRec(base, 2)), 'CONFLICT', 'admit-state-toctou');
  assert.equal(stateReads, 1, 'admitIntentWithoutCapacity must read rec.state strictly once');

  // Finding 7: storeIntent rejects NaN/invalid expectedRevision; reserveIntentV2/storeIntentV2 preserve
  // INTEGRITY_FAILURE on bad Ed25519 signature verification.
  await rejectsCode(() => storeIntent({
    profileId: () => PROFILE_A, read: async () => ({ ok: true, value: { revision: 0, records: [] } }),
    write: async () => ({ ok: true, value: 1 }),
  }, trade, Number.NaN, prepared), 'INTEGRITY_FAILURE', 'store-nan-expected');
  const { signed } = await sampleIntentFixture();
  const lastCh = signed.signature[signed.signature.length - 1];
  const badSig = signed.signature.slice(0, -1) + (lastCh === '1' ? '2' : '1');
  const badSigned = { ...structuredClone(signed), intentId: idOf(77), originProfileId: PROFILE_A, signature: badSig };
  const sigIdent = { binding, originProfileId: PROFILE_A, intentId: badSigned.intentId, generation: 1 };
  const v2Port = {
    profileId: () => PROFILE_A,
    read: async () => ({ ok: true, value: { revision: 0, records: [] } }),
    write: async () => ({ ok: true, value: 1 }),
    reserve: async () => ({ ok: true, value: { identity: sigIdent, record: badSigned, revision: 2 } }),
    update: async () => ({ ok: true, value: 2 }),
  };
  await rejectsCode(() => reserveIntentV2(v2Port, trade, 1, badSigned, null, null),
    'INTEGRITY_FAILURE', 'reserve-bad-ed25519-sig');
  await rejectsCode(() => storeIntentV2(v2Port, trade, 1, sigIdent, badSigned),
    'INTEGRITY_FAILURE', 'storev2-bad-ed25519-sig');
});

test('recovery: Object.prototype[0] blocker forgery, recoveryBinding validation, O(1) exotics & pad bits', async () => {
  const env = recoveryWorld('native');
  env.cluster.setEscrow({ state: 2 });
  const terminalSnap = await env.read();

  // CRITICAL: Object.prototype[0] / Array.prototype[0] MUST NOT forge a payout blocker on recoveryExits!
  Object.defineProperty(Object.prototype, 0, { value: 'vault-frozen', configurable: true, writable: true });
  try {
    const res = ok(recoveryExits(env.document, env.trade, terminalSnap, MARGINS));
    assert.equal(res.exits[2].exit, 'payout');
    assert.equal(res.exits[2].open, true);
    assert.equal(res.exits[2].reason, 'open');
  } finally {
    delete Object.prototype[0];
  }
  Object.defineProperty(Array.prototype, 0, { value: 'rent-shortfall', configurable: true, writable: true });
  try {
    const res = ok(recoveryExits(env.document, env.trade, terminalSnap, MARGINS));
    assert.equal(res.exits[2].open, true);
    assert.equal(res.exits[2].reason, 'open');
  } finally {
    delete Array.prototype[0];
  }

  // recoveryBinding MUST validate the document (tampered/malformed document refused!).
  const tampered = structuredClone(env.document);
  tampered.termsHash = 'ab'.repeat(32);
  throwsCode(() => recoveryBinding(tampered), 'INTEGRITY_FAILURE', 'recoveryBinding-tampered');
  throwsCode(() => recoveryBinding(null), 'INVALID_INPUT', 'recoveryBinding-null');

  // O(1) exotic/Proxy/string rejection across parseRecoveryDocument & recoveryExits.
  const repU8 = new Uint8Array(2_000_000);
  Object.setPrototypeOf(repU8, Object.prototype);
  const repStr = new String('a'.repeat(500_000));
  Object.setPrototypeOf(repStr, Object.prototype);
  const t0 = performance.now();
  throwsCode(() => parseRecoveryDocument(repU8), 'INVALID_INPUT', 'doc-repU8');
  throwsCode(() => parseRecoveryDocument(new Proxy(repU8, {})), 'INVALID_INPUT', 'doc-proxy-repU8');
  throwsCode(() => parseRecoveryDocument(new Proxy(repStr, {})), 'INVALID_INPUT', 'doc-proxy-repStr');
  throwsCode(() => parseRecoveryDocument({ ...env.document, termsBytesBase64: 'A'.repeat(20_000_000) }),
    'INVALID_INPUT', 'doc-huge-b64');
  throwsCode(() => parseRecoveryDocument({
    ...env.document, network: { ...env.document.network, networkId: 'a'.repeat(20_000_000) },
  }), 'INVALID_INPUT', 'doc-huge-netId');
  expectErr(recoveryExits(env.document, env.trade, terminalSnap, new Proxy(repU8, {})), 'INVALID_INPUT');
  assert.ok(performance.now() - t0 < 100, 'reparented exotics and huge strings must reject in O(1)');

  // Malformed base64 (non-zero trailing pad bits, empty, bad padding) & bad bump/decimals fail closed.
  for (const badB64 of ['====', 'AB==', 'AAB=', 'AA==AAAA', '']) {
    throwsCode(() => parseRecoveryDocument({ ...env.document, termsBytesBase64: badB64 }),
      'INVALID_INPUT', `bad-b64-${badB64}`);
  }
  for (const badBump of [1.5, -1, 256, Number.NaN]) {
    throwsCode(() => parseRecoveryDocument({
      ...env.document, escrow: { ...env.document.escrow, bump: badBump },
    }), 'INVALID_INPUT', `bad-bump-${String(badBump)}`);
  }
  for (const badDec of [1.5, -1, 19, Number.NaN]) {
    throwsCode(() => parseRecoveryDocument({
      ...env.document, asset: { ...env.document.asset, decimals: badDec },
    }), 'INTEGRITY_FAILURE', `bad-dec-${String(badDec)}`);
  }

  // Getter document / margins & Object.prototype.value bypass refused with 0 getter hits.
  let docHits = 0;
  const getterDoc = structuredClone(env.document);
  Object.defineProperty(getterDoc, 'format', {
    enumerable: true, get() { docHits++; return env.document.format; },
  });
  const getterMargins = { submitMarginSeconds: '1' };
  Object.defineProperty(getterMargins, 'releaseMarginSeconds', {
    enumerable: true, get() { docHits++; return '60'; },
  });
  Object.defineProperty(Object.prototype, 'value', { value: '60', configurable: true, writable: true });
  try {
    throwsCode(() => parseRecoveryDocument(getterDoc), 'INVALID_INPUT', 'getter-doc');
    expectErr(recoveryExits(env.document, env.trade, terminalSnap, getterMargins), 'INVALID_INPUT');
    assert.equal(docHits, 0);
  } finally {
    delete Object.prototype.value;
  }

  // Forged SolanaFailure('EXPIRED') from Proxy document -> strictly INVALID_INPUT under Symbol.hasInstance poison,
  // while recovery.ts own internal error codes (UNSUPPORTED_VERSION, INTEGRITY_FAILURE) survive intact.
  const origHasInst = Object.getOwnPropertyDescriptor(SolanaFailure, Symbol.hasInstance);
  Object.defineProperty(SolanaFailure, Symbol.hasInstance, { value: () => false, configurable: true });
  try {
    const forgedDoc = new Proxy(env.document, {
      ownKeys() { throw Object.freeze(new SolanaFailure('EXPIRED')); },
    });
    expectErr(bindRecoveryTrade(forgedDoc), 'INVALID_INPUT');
    expectErr(recoveryExits(forgedDoc, env.trade, terminalSnap, MARGINS), 'INVALID_INPUT');
    expectErr(buildRecoveryMessage(forgedDoc, env.trade, terminalSnap, 'payout', 'buyer', MARGINS, BLOCKHASH),
      'INVALID_INPUT');
    const badVer = { ...env.document, format: 'v99' };
    expectErr(bindRecoveryTrade(badVer), 'UNSUPPORTED_VERSION');
    expectErr(recoveryExits(badVer, env.trade, terminalSnap, MARGINS), 'UNSUPPORTED_VERSION');
    expectErr(buildRecoveryMessage(badVer, env.trade, terminalSnap, 'payout', 'buyer', MARGINS, BLOCKHASH),
      'UNSUPPORTED_VERSION');
    expectErr(bindRecoveryTrade(tampered), 'INTEGRITY_FAILURE');
    expectErr(recoveryExits(tampered, env.trade, terminalSnap, MARGINS), 'INTEGRITY_FAILURE');
  } finally {
    if (origHasInst) Object.defineProperty(SolanaFailure, Symbol.hasInstance, origHasInst);
    else delete SolanaFailure[Symbol.hasInstance];
  }
  const fundedEnv = recoveryWorld('native');
  const fundedSnap = await fundedEnv.read();
  expectErr(buildRecoveryMessage(
    fundedEnv.document, fundedEnv.trade, fundedSnap, 'payout', 'buyer', MARGINS, BLOCKHASH,
  ), 'CONFLICT');
  expectErr(buildRecoveryMessage(
    fundedEnv.document, fundedEnv.trade, fundedSnap, 'refund', 'seller', MARGINS, BLOCKHASH,
  ), 'EXPIRED');
  expectErr(buildRecoveryMessage(
    fundedEnv.document, fundedEnv.trade, fundedSnap, 'release', 'buyer', MARGINS, BLOCKHASH,
  ), 'UNAUTHORIZED');

  // Finding 1: Object.prototype.{maxRentTopUpLamports,createAta} must NEVER authorize rent top-up spend or drop ATA,
  // hostile options getters must never smuggle forged SolanaFailure, and Array.prototype.includes must not bypass role!
  const shortEnv = recoveryWorld('native');
  shortEnv.cluster.setEscrow({ state: 1 }, Number(shortEnv.terms.amountBaseUnits) + RENT_MIN - 1000);
  const shortSnap = await shortEnv.read();
  const splEnv = recoveryWorld('spl');
  splEnv.cluster.setEscrow({ state: 1 });
  const splSnap = await splEnv.read();
  Object.defineProperty(Object.prototype, 'maxRentTopUpLamports', {
    value: '100000000', configurable: true, writable: true,
  });
  Object.defineProperty(Object.prototype, 'createAta', { value: false, configurable: true, writable: true });
  try {
    expectErr(buildRecoveryMessage(
      shortEnv.document, shortEnv.trade, shortSnap, 'payout', 'buyer', MARGINS, BLOCKHASH,
    ), 'LIMIT_EXCEEDED');
    expectErr(buildRecoveryMessage(
      shortEnv.document, shortEnv.trade, shortSnap, 'payout', 'buyer', MARGINS, BLOCKHASH, {},
    ), 'LIMIT_EXCEEDED');
    const splMsg = ok(buildRecoveryMessage(
      splEnv.document, splEnv.trade, splSnap, 'payout', 'buyer', MARGINS, BLOCKHASH,
    ));
    assert.equal(splMsg.plan.shape.createAta, true, 'Object.prototype.createAta=false must not suppress ATA');
    // Round 2 Finding 2: explicit undefined optional PayoutOptions keys must keep defaults (never inherit proto!).
    const splUndef = ok(buildRecoveryMessage(
      splEnv.document, splEnv.trade, splSnap, 'payout', 'buyer', MARGINS, BLOCKHASH,
      { createAta: undefined, maxRentTopUpLamports: undefined },
    ));
    assert.equal(splUndef.plan.shape.createAta, true);
    expectErr(buildRecoveryMessage(
      shortEnv.document, shortEnv.trade, shortSnap, 'payout', 'buyer', MARGINS, BLOCKHASH,
      { createAta: undefined, maxRentTopUpLamports: undefined },
    ), 'LIMIT_EXCEEDED');
  } finally {
    delete Object.prototype.maxRentTopUpLamports;
    delete Object.prototype.createAta;
  }

  let optHits = 0;
  const smuggleOpts = {};
  Object.defineProperty(smuggleOpts, 'createAta', {
    enumerable: true, get() { optHits++; throw Object.freeze(new SolanaFailure('EXPIRED')); },
  });
  expectErr(buildRecoveryMessage(
    splEnv.document, splEnv.trade, splSnap, 'payout', 'buyer', MARGINS, BLOCKHASH, smuggleOpts,
  ), 'INVALID_INPUT');
  expectErr(buildRecoveryMessage(
    splEnv.document, splEnv.trade, splSnap, 'payout', 'buyer', MARGINS, BLOCKHASH, { extra: true },
  ), 'INVALID_INPUT');
  expectErr(buildRecoveryMessage(
    splEnv.document, splEnv.trade, splSnap, 'payout', 'buyer', MARGINS, BLOCKHASH, { createAta: 'yes' },
  ), 'INVALID_INPUT');
  expectErr(buildRecoveryMessage(
    splEnv.document, splEnv.trade, splSnap, 'payout', 'buyer', MARGINS, BLOCKHASH, { maxRentTopUpLamports: 'bad' },
  ), 'INVALID_INPUT');
  assert.equal(optHits, 0, 'hostile options getter must not be invoked');

  const origInc = Array.prototype.includes;
  Array.prototype.includes = () => true;
  try {
    expectErr(buildRecoveryMessage(
      fundedEnv.document, fundedEnv.trade, fundedSnap, 'release', 'buyer', MARGINS, BLOCKHASH,
    ), 'UNAUTHORIZED');
    expectErr(buildRecoveryMessage(
      fundedEnv.document, fundedEnv.trade, fundedSnap, 'refund', 'buyer', MARGINS, BLOCKHASH,
    ), 'UNAUTHORIZED');
    expectErr(buildRecoveryMessage(
      fundedEnv.document, fundedEnv.trade, fundedSnap, 'payout', 'attacker', MARGINS, BLOCKHASH,
    ), 'INVALID_INPUT');
  } finally {
    Array.prototype.includes = origInc;
  }

  // Finding 3: Math.ceil poisoning must neither break nor throw raw foreign errors out of parseRecoveryDocument.
  const origCeil = Math.ceil;
  Math.ceil = () => { throw new Error('CEIL_POISON'); };
  try {
    assert.equal(parseRecoveryDocument(env.document).termsHash, env.document.termsHash);
  } finally {
    Math.ceil = origCeil;
  }

  // Finding 4: hiding-0/length Proxy over reparented Uint8Array(2M) must reject in O(1) in recovery.ts too.
  const hidingDoc = new Proxy(repU8, {
    getOwnPropertyDescriptor(target, prop) {
      if (prop === '0' || prop === 'length') return undefined;
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  const tHideRec = performance.now();
  throwsCode(() => parseRecoveryDocument(hidingDoc), 'INVALID_INPUT', 'hiding-doc');
  expectErr(recoveryExits(env.document, env.trade, terminalSnap, hidingDoc), 'INVALID_INPUT');
  assert.ok(performance.now() - tHideRec < 100, 'hiding Proxy must reject in O(1) in recovery.ts');
});

test('subprocess: full prototype pollution immunity across reservation, journal, and recovery', () => {
  const script = `
import assert from 'node:assert/strict';
import { encodeBase64url } from './packages/schemas/index.ts';
import { bindSolanaTrade } from './packages/chain-solana/src/bind.ts';
import { SolanaFailure } from './packages/chain-solana/src/codec.ts';
import {
  admitIntent, checkedProfileId, checkMigrationCapacity, chooseRetirementCandidate, identityForRecord,
  loadIntents, migrateIntents, reserveIntentV2, storeIntent, storeIntentV2, supportsJournalMigration, UncertainWrite,
} from './packages/chain-solana/src/journal.ts';
import { readTrustedSnapshot } from './packages/chain-solana/src/plan.ts';
import { SolanaChainReader } from './packages/chain-solana/src/reader.ts';
import {
  bindRecoveryTrade, buildRecoveryMessage, createRecoveryDocument, parseRecoveryDocument, recoveryBinding,
  recoveryExits, recoveryRegistry,
} from './packages/chain-solana/src/recovery.ts';
import {
  arrayLength, eligibleForRetirement, identityFromEntry, MAX_INTENTS_PER_TRADE, parseReservationEntries,
  parseReservationIdentity, parseReservationRef, reservationGeneration, reservationRef, sameReservationIdentity,
  sameReservationRef, selectRetirementCandidate,
} from './packages/chain-solana/src/reservation.ts';
import { BUYER, connected, makeCluster, MARGINS, SELLER, setupClient } from
  './packages/chain-solana/test/lifecycle-support.mjs';
import { bindingOf, key, makeRegistry, makeTerms, ok, request } from './packages/chain-solana/test/support.mjs';

const PROFILE_A = 'a'.repeat(32);
const BLOCKHASH = key('sub-blockhash');
const idOf = n => encodeBase64url(new Uint8Array(32).fill(n));
const byId = (a, b) => (a.intentId < b.intentId ? -1 : a.intentId > b.intentId ? 1 : 0);

const rows = [];
const env = setupClient('native', { journal: { hooks: { after: r => rows.push(structuredClone(r)) } } });
ok(await env.client.release(env.trade, await connected(env, 'seller')));
env.client.dispose();
const base = rows[0];
const makeRec = n => ({
  ...structuredClone(base), intentId: idOf(n), originProfileId: PROFILE_A, createdAt: 100 + n, updatedAt: 100 + n,
  state: 'cancelled', signature: null, sendMarkedAt: null, outcome: null, replacementOf: null,
});
const recs32 = Array.from({ length: MAX_INTENTS_PER_TRADE }, (_, i) => makeRec(i + 1)).sort(byId);
const entries32 = parseReservationEntries(
  recs32.map((intent, i) => ({ generation: i + 1, intent, replaces: null })),
  env.binding,
  MAX_INTENTS_PER_TRADE + 1,
);
const rec1 = makeRec(1);
const prepared1 = { ...rec1, state: 'prepared' };
const prepared2 = { ...makeRec(200), state: 'prepared' };
const terms = makeTerms('native', { seller: SELLER.address, buyer: BUYER.address });
const cluster = makeCluster(terms);
const appTrade = ok(bindSolanaTrade(makeRegistry(), bindingOf(terms), terms));
const doc = ok(createRecoveryDocument(appTrade));
const recTrade = ok(bindRecoveryTrade(doc));
cluster.setEscrow({ state: 2 });
const reader = new SolanaChainReader({ rpc: cluster.rpc, registry: recoveryRegistry(doc), now: () => 1 });
const snap = ok(await readTrustedSnapshot(reader, recTrade, request()));

// Phase 1: Install Object.prototype property traps + toJSON + Symbol.hasInstance + JSON.stringify
// (descriptor keys get/set/enumerable/writable/configurable are installed in Phase 2 because unhardened
// domain/trade-terms.ts & intent.ts on main pass object-literal descriptors to Object.defineProperty).
let setterHits = 0;
let getterHits = 0;
let toJsonHits = 0;
const trapProps = [
  'value', 'name', 'code', 'ok', 'error', 'version', 'revision', 'records', 'reservations', 'entries', 'generation',
  'intent', 'replaces', 'binding', 'originProfileId', 'intentId', 'identity', 'record', 'format', 'network', 'terms',
  'termsBytesBase64', 'termsHash', 'escrow', 'vault', 'roles', 'asset', 'address', 'bump', 'seller', 'buyer', 'id',
  'kind', 'mint', 'decimals', 'networkId', 'environment', 'genesisHash', 'deploymentId', 'programId',
  'programDataAddress', 'programDataSha256', 'artifactSha256', 'state', 'paidOut', 'chainTimeSeconds',
  'deadlineSeconds', 'exits', 'exit', 'open', 'reason', 'plan', 'message', 'unsignedTransaction', 'retryable',
  'action', 'correlationId', 'messageKey', 'chain', 'tradeId', 'submitMarginSeconds', 'releaseMarginSeconds',
  'createAta', 'maxRentTopUpLamports',
];
const descProps = ['get', 'set', 'enumerable', 'writable', 'configurable'];
for (let i = 0; i < trapProps.length; i++) {
  const d = Object.create(null);
  d.configurable = true;
  d.get = () => { getterHits++; return 'POISON'; };
  d.set = () => { setterHits++; };
  Object.defineProperty(Object.prototype, trapProps[i], d);
}
const toJsonDesc = Object.create(null);
toJsonDesc.configurable = true;
toJsonDesc.value = () => { toJsonHits++; return 'POISON_JSON'; };
Object.defineProperty(Object.prototype, 'toJSON', toJsonDesc);
const falseDesc = Object.create(null);
falseDesc.value = () => false;
falseDesc.configurable = true;
Object.defineProperty(SolanaFailure, Symbol.hasInstance, falseDesc);
const origStringify = JSON.stringify;
JSON.stringify = () => '""';

// Phase 1 calls (cross-module into unhardened domain/intent/bind/plan on main):
const parsedDoc = parseRecoveryDocument(doc);
assert.equal(parsedDoc.termsHash, doc.termsHash);
assert.equal(recoveryBinding(doc).tradeId, doc.termsHash);
assert.equal(recoveryRegistry(doc).network(doc.network.networkId).id, doc.network.networkId);
const msgRes = buildRecoveryMessage(doc, recTrade, snap, 'payout', 'buyer', MARGINS, BLOCKHASH);
assert.equal(msgRes.ok, true);
assert.equal(msgRes.value.plan.shape.action, 'payout');

const ident2 = { binding: env.binding, originProfileId: PROFILE_A, intentId: prepared1.intentId, generation: 2 };
const port = {
  profileId: () => PROFILE_A,
  read: async () => ({ ok: true, value: { revision: 1, records: [rec1] } }),
  write: async () => ({ ok: true, value: 2 }),
  reserve: async () => ({ ok: true, value: { identity: ident2, record: prepared1, revision: 2 } }),
  update: async () => ({ ok: true, value: 3 }),
  migrate: async () => ({
    ok: true, value: { version: 2, revision: 3, entries: [{ generation: 2, intent: rec1, replaces: null }] },
  }),
};
const loadedV1 = await loadIntents(port, env.trade);
assert.equal(loadedV1.version, 1);
assert.equal(await storeIntent(port, env.trade, 1, prepared1), 2);
const reserved = await reserveIntentV2(port, env.trade, 1, prepared1, null, null);
assert.equal(reserved.revision, 2);
assert.equal(await storeIntentV2(port, env.trade, 2, reserved.identity, rec1), 3);
const migrated = await migrateIntents(port, env.trade, 1);
assert.equal(migrated.version, 2);
assert.equal(migrated.revision, 3);
assert.equal(identityForRecord(migrated, migrated.records[0]).generation, 2);

const ID_1 = idOf(1);
const ID_5 = idOf(5);
const exits = recoveryExits(doc, recTrade, snap, MARGINS);
assert.equal(exits.ok, true);
assert.equal(exits.value.exits[2].open, true);
assert.equal(exits.value.exits[2].reason, 'open');
const badExits = recoveryExits(doc, recTrade, snap, { submitMarginSeconds: 'bad', releaseMarginSeconds: '60' });
assert.equal(badExits.ok, false);
assert.equal(badExits.error.code, 'INVALID_INPUT');

// Phase 2: TOTAL prototype pollution (numeric indices, descriptor keys, Array, String, RegExp, BigInt, Set, Map,
// Uint8Array, Math.ceil, JSON) for all self-contained hardened paths!
const idxProps = ['0', '1'];
for (let i = 0; i < idxProps.length; i++) {
  const d = Object.create(null);
  d.configurable = true;
  d.get = () => { getterHits++; return 'POISON'; };
  d.set = () => { setterHits++; };
  Object.defineProperty(Object.prototype, idxProps[i], d);
}
const arr0Desc = Object.create(null);
arr0Desc.configurable = true;
arr0Desc.get = () => { getterHits++; return 'POISON_ARR0'; };
arr0Desc.set = () => { setterHits++; };
Object.defineProperty(Array.prototype, '0', arr0Desc);
for (let i = 0; i < descProps.length; i++) {
  const d = Object.create(null);
  d.configurable = true;
  d.get = () => { getterHits++; return 'POISON_DESC'; };
  d.set = () => { setterHits++; };
  Object.defineProperty(Object.prototype, descProps[i], d);
}
const boom = () => { throw new Error('POISONED_PROTO'); };
const arrMethods = ['map', 'filter', 'some', 'every', 'find', 'includes', 'sort', 'join', 'slice', 'push',
  'forEach', 'reduce', 'unshift', 'at'];
for (let i = 0; i < arrMethods.length; i++) Array.prototype[arrMethods[i]] = boom;
Array.prototype[Symbol.iterator] = boom;
const strMethods = ['slice', 'split', 'startsWith', 'endsWith', 'includes', 'indexOf', 'replace',
  'replaceAll', 'match', 'padStart', 'charCodeAt', 'repeat', 'toLowerCase'];
for (let i = 0; i < strMethods.length; i++) String.prototype[strMethods[i]] = boom;
String.prototype[Symbol.iterator] = boom;
RegExp.prototype.test = boom;
RegExp.prototype.exec = boom;
BigInt.prototype.toString = boom;
Set.prototype.has = boom;
Set.prototype.add = boom;
Map.prototype.get = boom;
Map.prototype.set = boom;
Uint8Array.prototype.every = boom;
Uint8Array.prototype.fill = boom;
Uint8Array.prototype.subarray = boom;
Uint8Array.prototype.slice = boom;
Uint8Array.prototype.set = boom;
Uint8Array.prototype[Symbol.iterator] = boom;
Uint8Array.from = boom;
Uint8Array.of = boom;
Object.defineProperty(Uint8Array, Symbol.hasInstance, falseDesc);
const zeroLenDesc = Object.create(null);
zeroLenDesc.get = () => 0;
zeroLenDesc.configurable = true;
Object.defineProperty(Uint8Array.prototype, 'length', zeroLenDesc);
Math.ceil = boom;
JSON.parse = boom;

// Phase 2 self-contained calls across all 3 modules!
assert.equal(arrayLength([1, 2], 32), 2);
assert.equal(reservationGeneration(3), 3);
const ref = parseReservationRef({ originProfileId: PROFILE_A, intentId: ID_5, generation: 3 });
assert.equal(ref.generation, 3);
const entryId = identityFromEntry(entries32[0]);
assert.equal(sameReservationRef(reservationRef(entryId), {
  originProfileId: entryId.originProfileId, intentId: entryId.intentId, generation: entryId.generation,
}), true);
assert.equal(sameReservationIdentity(entryId, entryId), true);
assert.equal(eligibleForRetirement(entries32, entries32[0], PROFILE_A), true);
const ret = selectRetirementCandidate(entries32, PROFILE_A);
assert.equal(ret.intentId, ID_1);
assert.equal(chooseRetirementCandidate({ version: 2, reservations: entries32 }, PROFILE_A).intentId, ID_1);
assert.equal(checkedProfileId(port), PROFILE_A);
assert.equal(supportsJournalMigration(port), true);
assert.equal(identityForRecord(migrated, migrated.records[0]).generation, 2);
checkMigrationCapacity(10, [rec1]);
admitIntent([rec1], prepared2);
const uncertainPort = { ...port, write: async () => ({ ok: false, error: { code: 'TIMEOUT' } }) };
let gotUncertain = false;
try { await storeIntent(uncertainPort, env.trade, 1, prepared1); } catch (e) {
  gotUncertain = Object.getPrototypeOf(e) === UncertainWrite.prototype && e.name === 'UncertainWrite';
}
assert.equal(gotUncertain, true);
const badDocRes = bindRecoveryTrade({ ...doc, format: 'v99' });
assert.equal(badDocRes.ok, false);
assert.equal(badDocRes.error.code, 'UNSUPPORTED_VERSION');
const badTradeRes = createRecoveryDocument({});
assert.equal(badTradeRes.ok, false);
assert.equal(badTradeRes.error.code, 'INVALID_INPUT');

JSON.stringify = origStringify;
delete Uint8Array.prototype.length;
delete Array.prototype['0'];
for (let i = 0; i < descProps.length; i++) delete Object.prototype[descProps[i]];
for (let i = 0; i < idxProps.length; i++) delete Object.prototype[idxProps[i]];
for (let i = 0; i < trapProps.length; i++) delete Object.prototype[trapProps[i]];
delete Object.prototype.toJSON;
assert.equal(setterHits, 0, 'Object.prototype/Array.prototype setter hits must be 0');
assert.equal(getterHits, 0, 'Object.prototype/Array.prototype getter hits must be 0');
assert.equal(toJsonHits, 0, 'Object.prototype.toJSON hits must be 0');
console.log('PROTO_POLLUTION_OK');
`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 20_000,
  });
  assert.equal(run.status, 0, `subprocess failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
  assert.match(run.stdout, /PROTO_POLLUTION_OK/);
});
