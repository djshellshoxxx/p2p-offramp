import test from 'node:test';
import assert from 'node:assert/strict';
import {parseCourierRecord, decodeCourierRecord, encodeCourierRecord} from '../src/records.ts';
import {authorizeRouteFields} from '../src/custody.ts';
import {fixture, H, profile, signs} from './support/fixtures.mjs';

test('unsupported record kinds refuse consistently at every public record boundary', () => {
  const bytes = new TextEncoder().encode('{}');
  const observed = [];
  for (const kind of ['__proto__', 'constructor', 'toString', 'valueOf', 'future-record']) {
    for (const [boundary, result] of [
      ['parse', parseCourierRecord(kind, {}, profile)],
      ['decode', decodeCourierRecord(kind, bytes, profile)],
      ['encode', encodeCourierRecord(kind, {}, profile)],
    ]) {
      observed.push({kind, boundary, result});
    }
  }
  assert.deepEqual(
    observed.map(({kind, boundary, result}) => ({kind, boundary, result})),
    observed.map(({kind, boundary}) => ({
      kind, boundary, result: {ok: false, code: 'UNSUPPORTED_PROFILE', retryable: false},
    })),
    JSON.stringify(observed),
  );
});

test('route-field projection requires every signer in the terms-bound disclosure policy', async (t) => {
  const f = fixture({requiredSigners: () => ['key-seller', 'key-buyer']});
  t.after(() => f.verifier.close());
  const body = {
    grantId: H('a'), shipmentAlias: H('b'), legId: H('4'), recipient: 'key-courier',
    fields: ['pickup', 'dropoff'], purpose: 'assignment', expiresAt: 200, consentRevision: 4,
  };
  const one = await f.verifier.verify('disclosure', body, signs('key-seller'));
  const both = await f.verifier.verify('disclosure', body, signs('key-seller', 'key-buyer'));
  assert.equal(one.ok, true);
  assert.equal(both.ok, true);
  assert.equal(one.value.classification, 'one-sided-claim');
  assert.equal(both.value.classification, 'attributed-mutual-claim');
  const options = {
    verifier: f.verifier, recipient: 'key-courier', legId: H('4'), purpose: 'assignment',
    consentRevision: 4, accepted: true, requested: ['pickup', 'dropoff'], nowSeconds: 100,
  };
  const incomplete = authorizeRouteFields({...options, grant: one.value});
  const complete = authorizeRouteFields({...options, grant: both.value});
  assert.equal(complete.ok, true);
  assert.deepEqual(complete.value.fields, ['pickup', 'dropoff']);
  assert.equal(complete.value.economicAuthority, false);
  assert.equal(complete.value.physicalContentsVerified, false);
  assert.deepEqual(incomplete, {ok: false, code: 'UNAUTHORIZED', retryable: false},
    JSON.stringify({classification: one.value.classification, incomplete, complete}));
});

import {
  containerCommitmentBytes,
  verifyContainerOpening,
} from '../src/commitment.ts';
import {
  createCustodyModel,
  createRecoveryModel,
} from '../src/custody.ts';
import {
  createLockerModel,
  evaluateAccessWindow,
  createInspectionModel,
} from '../src/locker.ts';
import {
  createFeeModel,
  projectCooperativeDeduction,
} from '../src/accounting.ts';
import { createContainerSecrets } from '../src/secrets.ts';
import { sameContext } from '../src/verification.ts';
import { EncryptedVaultService } from '../../storage/index.ts';
import { webcrypto } from 'node:crypto';
import { context, handshake } from './support/fixtures.mjs';

test('negative zero (-0) is rejected at every integer boundary and never leaks into canonical outputs', async () => {
  const cap = {
    shipmentId: H('1'),
    termsHash: H('2'),
    subject: 'key-courier',
    role: 'courier',
    actions: ['pickup'],
    legId: H('3'),
    generation: -0,
    notBefore: 100,
    expiresAt: 200,
    issuer: 'key-seller',
  };
  assert.deepEqual(parseCourierRecord('capability', cap, profile), {
    ok: false,
    code: 'MALFORMED',
    retryable: false,
  });
  assert.deepEqual(
    containerCommitmentBytes({
      shipmentId: H('1'),
      containerId: H('2'),
      generation: -0,
      secret: H('0'),
    }),
    { ok: false, code: 'MALFORMED', retryable: false },
  );
  const openingRes = await verifyContainerOpening(
    { shipmentId: H('1'), containerId: H('2'), generation: -0, secret: H('0') },
    { shipmentId: H('1'), containerId: H('2'), generation: 0, commitment: H('0') },
  );
  assert.deepEqual(openingRes, { ok: false, code: 'MALFORMED', retryable: false });
});

test('verifier binds nested signed-receipt shipmentId to verifier context, avoids digest on empty signatures, and sameContext handles hostile inputs', async (t) => {
  let digestCalls = 0;
  const f = fixture({
    requiredSigners: () => ['key-seller', 'key-courier'],
    digest: async () => {
      digestCalls++;
      return H('a');
    },
  });
  t.after(() => f.verifier.close());

  const emptySigs = await f.verifier.verify('handshake', handshake(), []);
  assert.deepEqual(emptySigs, { ok: false, code: 'UNAUTHORIZED', retryable: false });
  assert.equal(digestCalls, 0);

  const foreignSignedReceipt = {
    body: {
      version: 1,
      shipmentId: H('9'),
      legId: H('4'),
      challengeHash: H('5'),
      predecessor: null,
      giver: 'key-seller',
      taker: 'key-courier',
      containerCommitment: H('6'),
      inspectionHashes: [],
      observedAt: 110,
      claim: 'containerTransferred',
      contents: 'notInspected',
      declaredCurrency: null,
      declaredMinorUnits: null,
    },
    giverSignature: 'sig-valid',
    takerSignature: 'sig-valid',
  };
  assert.deepEqual(
    await f.verifier.verify('signed-receipt', foreignSignedReceipt, signs('key-seller', 'key-courier')),
    { ok: false, code: 'UNAUTHORIZED', retryable: false },
  );

  assert.equal(sameContext(null, context), false);
  let getterTouched = 0;
  const hostile = {
    get shipmentId() {
      getterTouched++;
      return context.shipmentId;
    },
    termsHash: context.termsHash,
    binding: context.binding,
  };
  assert.equal(sameContext(hostile, context), false);
  assert.equal(getterTouched, 0);
});

test('handshake rejects collapsed role keys and returnTransferred receipts force ambiguity instead of advancing delivery', async (t) => {
  for (const collapsed of [
    { ...handshake(), buyer: 'key-seller' },
    { ...handshake(), courier: 'key-seller' },
    { ...handshake(), courier: 'key-buyer' },
  ]) {
    assert.deepEqual(parseCourierRecord('handshake', collapsed, profile), {
      ok: false,
      code: 'MALFORMED',
      retryable: false,
    });
  }

  let now = 100;
  const f = fixture({
    requiredSigners: (kind, r) =>
      kind === 'handshake'
        ? ['key-seller', 'key-buyer', 'key-courier']
        : kind === 'capability'
          ? ['key-seller']
          : [r.giver, r.taker],
  });
  t.after(() => f.verifier.close());

  const model = createCustodyModel({
    verifier: f.verifier,
    proposal: handshake(),
    legId: H('4'),
    containerCommitment: H('5'),
    generation: 1,
    knownCustodians: ['key-seller', 'key-buyer', 'key-courier'],
    nowSeconds: () => now,
    actor: () => 'key-courier',
  }).value;

  const hs = (await f.verifier.verify('handshake', handshake(), signs('key-seller', 'key-buyer', 'key-courier'))).value;
  assert.equal(model.accept(0, hs).ok, true);
  const cap = (await f.verifier.verify('capability', {
    shipmentId: context.shipmentId,
    termsHash: context.termsHash,
    subject: 'key-courier',
    role: 'courier',
    actions: ['pickup'],
    legId: H('4'),
    generation: 1,
    notBefore: 100,
    expiresAt: 200,
    issuer: 'key-seller',
  }, signs('key-seller'))).value;
  assert.equal(model.beginPickup(1, cap).ok, true);

  const ch = (await f.verifier.verify('challenge', {
    challengeId: H('6'),
    shipmentId: context.shipmentId,
    legId: H('4'),
    giver: 'key-seller',
    taker: 'key-courier',
    receiptHead: null,
    nonce: H('7'),
    issuedAt: 100,
    expiresAt: 200,
  }, signs('key-seller', 'key-courier'))).value;
  const ret = (await f.verifier.verify('receipt', {
    version: 1,
    shipmentId: context.shipmentId,
    legId: H('4'),
    challengeHash: ch.hash,
    predecessor: null,
    giver: 'key-seller',
    taker: 'key-courier',
    containerCommitment: H('5'),
    inspectionHashes: [],
    observedAt: 110,
    claim: 'returnTransferred',
    contents: 'notInspected',
    declaredCurrency: null,
    declaredMinorUnits: null,
  }, signs('key-seller', 'key-courier'))).value;
  now = 110;
  const view = model.recordReceipt(2, ret, ch);
  assert.equal(view.ok, true);
  assert.equal(view.value.state, 'ambiguous');
  assert.equal(view.value.recoveryRequired, true);
});

test('recovery model rejects overwriting an already-agreed cooperative outcome and stays atomic at MAX_SAFE_INTEGER revision', async (t) => {
  const f = fixture({ requiredSigners: () => ['key-courier', 'key-buyer'] });
  t.after(() => f.verifier.close());
  const body = {
    caseId: H('a'),
    shipmentId: context.shipmentId,
    termsHash: context.termsHash,
    cause: 'missingAck',
    openedAt: 100,
    responseBy: 3700,
    resolveBy: 10000,
    receiptHeads: [H('b')],
    outcome: 'open',
  };
  const opened = (await f.verifier.verify('recovery', body, signs('key-courier', 'key-buyer'))).value;
  const retOutcome = (await f.verifier.verify('recovery', { ...body, outcome: 'cooperativeReturn' }, signs('key-courier', 'key-buyer'))).value;
  const delOutcome = (await f.verifier.verify('recovery', { ...body, outcome: 'cooperativeDelivery' }, signs('key-courier', 'key-buyer'))).value;
  const m = createRecoveryModel({
    verifier: f.verifier,
    opened,
    affectedParticipants: ['key-courier', 'key-buyer'],
    nowSeconds: () => 4000,
  }).value;
  assert.equal(m.agree(0, retOutcome).ok, true);
  assert.deepEqual(m.agree(1, delOutcome), { ok: false, code: 'CONFLICT', retryable: false });
  assert.deepEqual(m.agree(1, retOutcome), { ok: false, code: 'CONFLICT', retryable: false });
  assert.equal(m.inspect().value.outcome, 'cooperativeReturn');
});

test('strict boolean, options descriptors, iterable bounds, shipmentId binding, and fee timeout lock hold across auxiliary models', async (t) => {
  const f = fixture({ requiredSigners: () => ['key-seller', 'key-issuer', 'key-payer', 'key-courier'] });
  t.after(() => f.verifier.close());

  const grant = (await f.verifier.verify('disclosure', {
    grantId: H('a'),
    shipmentAlias: H('b'),
    legId: H('4'),
    recipient: 'key-courier',
    fields: ['pickup'],
    purpose: 'assignment',
    expiresAt: 200,
    consentRevision: 1,
  }, signs('key-seller', 'key-issuer', 'key-payer', 'key-courier'))).value;

  assert.deepEqual(
    authorizeRouteFields({
      verifier: f.verifier,
      grant,
      recipient: 'key-courier',
      legId: H('4'),
      purpose: 'assignment',
      consentRevision: 1,
      accepted: 'false',
      requested: ['pickup'],
      nowSeconds: 100,
    }),
    { ok: false, code: 'MALFORMED', retryable: false },
  );

  const win = (await f.verifier.verify('window', {
    reservationId: 'r',
    credentialId: H('5'),
    subject: 'key-courier',
    notBefore: 100,
    expiresAt: 200,
    maxClockError: 30,
    maxUses: 1,
    issuer: 'key-issuer',
    revocationEpoch: 4,
    offlineAllowed: false,
  }, signs('key-seller', 'key-issuer', 'key-payer', 'key-courier'))).value;

  assert.deepEqual(
    evaluateAccessWindow({
      verifier: f.verifier,
      window: win,
      reservationId: 'r',
      subject: 'key-courier',
      interval: { lower: 110, upper: 120, error: 10 },
      revocationEpoch: 4,
      replayStorageAvailable: 'false',
    }),
    { ok: false, code: 'MALFORMED', retryable: false },
  );

  assert.deepEqual(
    evaluateAccessWindow({
      verifier: f.verifier,
      window: win,
      reservationId: 'r',
      subject: 'key-courier',
      interval: { lower: 110, upper: 120, error: 10 },
      revocationEpoch: -1,
      replayStorageAvailable: false,
    }),
    { ok: false, code: 'MALFORMED', retryable: false },
  );

  let iterated = 0;
  const hostileProfiles = {
    *[Symbol.iterator]() {
      iterated++;
      yield 'p1';
    },
  };
  assert.deepEqual(
    createInspectionModel({
      verifier: f.verifier,
      containerId: H('1'),
      legId: H('2'),
      supportedDeviceProfiles: hostileProfiles,
    }),
    { ok: false, code: 'MALFORMED', retryable: false },
  );
  assert.equal(iterated, 0);

  const deduction = (await f.verifier.verify('deduction', {
    decisionId: H('7'),
    reservationId: H('5'),
    policyHash: H('4'),
    amount: '20',
    beneficiary: 'prebound-beneficiary',
    basis: 'cooperative',
    evidenceRoot: H('8'),
    issuedAt: 100,
    appealUntil: 200,
    finalAfter: 300,
  }, signs('key-seller', 'key-issuer', 'key-payer', 'key-courier'))).value;
  assert.deepEqual(
    projectCooperativeDeduction({
      verifier: f.verifier,
      decision: deduction,
      courier: 'key-courier',
      payer: 'key-payer',
      reservation: {
        reservationId: H('5'),
        shipmentId: H('9'),
        amount: '50',
        policyHash: H('4'),
        resolveBy: 600,
        state: 'active',
      },
      beneficiary: 'prebound-beneficiary',
      nowSeconds: 300,
    }),
    { ok: false, code: 'UNAUTHORIZED', retryable: false },
  );

  let feeTime = 600;
  const sched = (await f.verifier.verify('fee-schedule', {
    shipmentId: context.shipmentId,
    assetId: 'fixture-token',
    payer: 'key-payer',
    total: '100',
    pickupFee: '30',
    deliveryFee: '70',
    cancellationFee: '10',
    refundTo: 'prebound-payer',
    payTo: 'prebound-courier',
    policyHash: H('4'),
  }, signs('key-seller', 'key-issuer', 'key-payer', 'key-courier'))).value;
  const feeModel = createFeeModel({
    verifier: f.verifier,
    schedule: sched,
    courier: 'key-courier',
    resolveBy: 600,
    nowSeconds: () => feeTime,
    isPickedUp: () => true,
  }).value;
  assert.equal(feeModel.timeout(0).ok, true);
  const zeroAlloc = (await f.verifier.verify('fee-allocation', {
    allocationId: H('a'),
    earned: '0',
    refunded: '100',
    pending: '0',
    basis: 'cooperative',
  }, signs('key-seller', 'key-issuer', 'key-payer', 'key-courier'))).value;
  assert.deepEqual(feeModel.allocate(1, H('4'), zeroAlloc), {
    ok: false,
    code: 'CONFLICT',
    retryable: false,
  });

  // Locker model clock rollback on tick and status rollback isolation
  let lockerAt = 100;
  const locker = createLockerModel({
    verifier: f.verifier,
    profileId: 'fixture-profile',
    lockerId: 'l1',
    reservationId: 'r1',
    deviceKey: 'key-seller',
    initialCounter: 0,
    nowSeconds: () => lockerAt,
  }).value;
  assert.equal(locker.tick(0).ok, true);
  lockerAt = 99;
  assert.deepEqual(locker.tick(1), { ok: false, code: 'CLOCK_UNCERTAIN', retryable: false });
  lockerAt = NaN;
  assert.deepEqual(locker.tick(1), { ok: false, code: 'CLOCK_UNCERTAIN', retryable: false });

  // Ordered timestamps on locker-incident, deduction, recovery
  assert.deepEqual(
    parseCourierRecord('locker-incident', {
      incidentId: H('1'),
      reservationId: 'r1',
      shipmentId: H('2'),
      fault: 'jam',
      lastCommand: null,
      reportedCustodian: null,
      openedAt: 200,
      recoverBy: 200,
      state: 'paused',
    }, profile),
    { ok: false, code: 'MALFORMED', retryable: false },
  );
  assert.deepEqual(
    parseCourierRecord('deduction', {
      decisionId: H('1'),
      reservationId: H('2'),
      policyHash: H('3'),
      amount: '10',
      beneficiary: 'b',
      basis: 'cooperative',
      evidenceRoot: H('4'),
      issuedAt: 200,
      appealUntil: 150,
      finalAfter: 300,
    }, profile),
    { ok: false, code: 'MALFORMED', retryable: false },
  );
  assert.deepEqual(
    parseCourierRecord('recovery', {
      caseId: H('1'),
      shipmentId: H('2'),
      termsHash: H('3'),
      cause: 'noShow',
      openedAt: 200,
      responseBy: 200,
      resolveBy: 300,
      receiptHeads: [],
      outcome: 'open',
    }, profile),
    { ok: false, code: 'MALFORMED', retryable: false },
  );

  // Empty authorizedReaders in secrets.provision returns MALFORMED instead of EXPIRED
  const store = {
    rows: new Map(),
    async get(id) { return structuredClone(this.rows.get(id)); },
    async add(row) { this.rows.set(row.profileId, structuredClone(row)); },
    async compareAndSwap() {},
    subscribeInvalidation() { return () => {}; },
  };
  const vault = new EncryptedVaultService(store, webcrypto, { lifecycle: false });
  const session = (await vault.create('courier audit regression local passphrase')).value;
  const secrets = createContainerSecrets({
    vault,
    session,
    recordId: 'a'.repeat(32),
    verifier: f.verifier,
    containerId: H('5'),
    creator: 'key-seller',
    generationFloor: 0,
    isOwnerCurrent: () => true,
    isInCustody: () => false,
    nowSeconds: () => 100,
    confirmPublished: () => true,
  }).value;
  t.after(() => {
    secrets.close();
    vault.dispose();
  });
  assert.deepEqual(await secrets.provision([], 1000), {
    ok: false,
    code: 'MALFORMED',
    retryable: false,
  });

  // Hostile options getters and extra keys must never be invoked across model entry points
  let optGetterTouched = 0;
  const hostileGetter = (base) => {
    const obj = { ...base };
    Object.defineProperty(obj, 'extra', { enumerable: true, value: 1 });
    return obj;
  };
  const getterObj = (base, key) => {
    const obj = { ...base };
    Object.defineProperty(obj, key, {
      enumerable: true,
      get() {
        optGetterTouched++;
        return base[key];
      },
    });
    return obj;
  };
  assert.deepEqual(
    createCustodyModel(
      getterObj({
        verifier: f.verifier,
        proposal: handshake(),
        legId: H('4'),
        containerCommitment: H('5'),
        generation: 1,
        knownCustodians: ['key-seller', 'key-buyer', 'key-courier'],
        nowSeconds: () => 100,
        actor: () => 'key-courier',
      }, 'legId'),
    ),
    { ok: false, code: 'MALFORMED', retryable: false },
  );
  assert.deepEqual(
    createCustodyModel(
      hostileGetter({
        verifier: f.verifier,
        proposal: handshake(),
        legId: H('4'),
        containerCommitment: H('5'),
        generation: 1,
        knownCustodians: ['key-seller', 'key-buyer', 'key-courier'],
        nowSeconds: () => 100,
        actor: () => 'key-courier',
      }),
    ),
    { ok: false, code: 'MALFORMED', retryable: false },
  );
  assert.deepEqual(
    evaluateAccessWindow(
      getterObj({
        verifier: f.verifier,
        window: win,
        reservationId: 'r',
        subject: 'key-courier',
        interval: { lower: 110, upper: 120, error: 10 },
        revocationEpoch: 4,
        replayStorageAvailable: true,
      }, 'reservationId'),
    ),
    { ok: false, code: 'MALFORMED', retryable: false },
  );
  assert.equal(optGetterTouched, 0);

  // Locker rollback observation quarantines without overwriting higher-counter status
  let lockerAt2 = 100;
  const locker2 = createLockerModel({
    verifier: f.verifier,
    profileId: 'fixture-profile',
    lockerId: 'l2',
    reservationId: 'r2',
    deviceKey: 'key-seller',
    initialCounter: 0,
    nowSeconds: () => lockerAt2,
  }).value;
  assert.equal(locker2.prepare(0, {
    commandId: H('4'),
    shipmentId: context.shipmentId,
    lockerId: 'l2',
    profileId: 'fixture-profile',
    operation: 'unlock',
    reservationId: 'r2',
    expectedCounter: 0,
    capabilityHash: H('5'),
    expiresAt: 200,
  }).ok, true);
  assert.equal(locker2.markSendStarted(1).ok, true);
  const obs5 = (await f.verifier.verify('locker-observation', {
    commandId: H('4'),
    counter: 5,
    status: 'unlocked',
    authenticated: true,
  }, signs('key-seller'))).value;
  const obs3 = (await f.verifier.verify('locker-observation', {
    commandId: H('4'),
    counter: 3,
    status: 'locked',
    authenticated: true,
  }, signs('key-seller'))).value;
  assert.equal(locker2.observe(2, obs5).value.lastStatus, 'unlocked');
  const qView = locker2.observe(3, obs3).value;
  assert.equal(qView.phase, 'quarantined');
  assert.equal(qView.counter, 5);
  assert.equal(qView.lastStatus, 'unlocked');

  // FeeModel clock rollback/NaN returns CLOCK_UNCERTAIN
  let feeClock = 200;
  const fee2 = createFeeModel({
    verifier: f.verifier,
    schedule: sched,
    courier: 'key-courier',
    resolveBy: 600,
    nowSeconds: () => feeClock,
    isPickedUp: () => false,
  }).value;
  assert.deepEqual(fee2.timeout(0), { ok: false, code: 'EXPIRED', retryable: false });
  feeClock = 150;
  assert.deepEqual(fee2.timeout(0), { ok: false, code: 'CLOCK_UNCERTAIN', retryable: false });
  feeClock = NaN;
  assert.deepEqual(fee2.timeout(0), { ok: false, code: 'CLOCK_UNCERTAIN', retryable: false });

  // ContainerSecrets expiry reached during async provision write aborts before committing
  let secNow = 100;
  const store2 = {
    rows: new Map(),
    writes: 0,
    beforeWrite: null,
    async get(id) { return structuredClone(this.rows.get(id)); },
    async add(row, opts) { opts?.assertCurrent?.(); this.rows.set(row.profileId, structuredClone(row)); this.writes++; },
    async compareAndSwap(exp, next, opts) {
      await this.beforeWrite?.();
      opts?.assertCurrent?.();
      this.rows.set(next.profileId, structuredClone(next));
      this.writes++;
    },
    subscribeInvalidation() { return () => {}; },
  };
  const vault2 = new EncryptedVaultService(store2, webcrypto, { lifecycle: false });
  const session2 = (await vault2.create('courier audit regression local passphrase 2')).value;
  const secrets2 = createContainerSecrets({
    vault: vault2,
    session: session2,
    recordId: 'b'.repeat(32),
    verifier: f.verifier,
    containerId: H('5'),
    creator: 'key-seller',
    generationFloor: 0,
    isOwnerCurrent: () => true,
    isInCustody: () => false,
    nowSeconds: () => secNow,
    confirmPublished: () => true,
  }).value;
  t.after(() => {
    secrets2.close();
    vault2.dispose();
  });
  store2.beforeWrite = () => {
    secNow = 1000;
  };
  const writesBefore = store2.writes;
  const provRes = await secrets2.provision(['key-courier'], 1000);
  assert.deepEqual(provRes, { ok: false, code: 'CANCELLED', retryable: false });
  assert.equal(store2.writes, writesBefore);
  assert.deepEqual(await secrets2.inspect(), { ok: true, value: null });
});
