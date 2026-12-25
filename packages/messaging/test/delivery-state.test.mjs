import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeliveryStateTracker } from '../index.ts';

const ok = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const bad = (result, code) => { assert.equal(result.ok, false); if (code) assert.equal(result.error.code, code); };

const MSG_1 = '11'.repeat(16);
const MSG_2 = '22'.repeat(16);
const MSG_3 = '33'.repeat(16);
const EV_1 = 'aa'.repeat(32);
const EV_2 = 'bb'.repeat(32);
const EV_3 = 'cc'.repeat(32);
const RESIGNED_EV = 'ff'.repeat(32);

test('models pending, unknown, accepted, rejected and expired outcomes honestly without ever misreporting unknown as delivered or failed', () => {
  const tracker = ok(createDeliveryStateTracker({ maxAttempts: 3, minRetryIntervalMs: 5000 }));
  const reg = ok(tracker.registerMessage({
    messageId: MSG_1,
    signedEventId: EV_1,
    relayIds: ['relay-a', 'relay-b', 'relay-c'],
    createdAtMs: 1000,
    expiresAtMs: 60_000,
  }));

  assert.equal(reg.status, 'pending');
  assert.equal(reg.pendingRelayCount, 3);
  assert.equal(reg.economicAuthority, false);
  assert.equal(reg.independentEscrowRecoveryAvailable, true);
  assert.equal(reg.resend.eligible, false);
  assert.equal(reg.resend.reason, 'attempt-in-flight');

  // Relay A drops socket before OK -> unknown; Relay B times out -> unknown; Relay C explicitly rejects -> rejected.
  ok(tracker.recordRelayOutcome({
    messageId: MSG_1, signedEventId: EV_1, relayId: 'relay-a', status: 'unknown',
    observedAtMs: 2000, unknownReason: 'socket-dropped-before-ok',
  }));
  ok(tracker.recordRelayOutcome({
    messageId: MSG_1, signedEventId: EV_1, relayId: 'relay-b', status: 'unknown',
    observedAtMs: 2500, unknownReason: 'publish-timeout',
  }));
  const mixed = ok(tracker.recordRelayOutcome({
    messageId: MSG_1, signedEventId: EV_1, relayId: 'relay-c', status: 'rejected',
    observedAtMs: 2600, rejectionCategory: 'rate-limited',
  }));

  // CRITICAL: mixed unknown + rejected MUST stay aggregate 'unknown', NEVER 'accepted' or 'rejected'.
  assert.equal(mixed.status, 'unknown');
  assert.equal(mixed.unknownRelayCount, 2);
  assert.equal(mixed.rejectedRelayCount, 1);
  assert.equal(mixed.acceptedRelayCount, 0);
  assert.equal(mixed.relays.find(r => r.relayId === 'relay-a').unknownReason, 'socket-dropped-before-ok');
  assert.equal(mixed.relays.find(r => r.relayId === 'relay-b').unknownReason, 'publish-timeout');
  assert.equal(mixed.relays.find(r => r.relayId === 'relay-c').rejectionCategory, 'rate-limited');

  // If ALL relays explicitly reject, aggregate becomes 'rejected'.
  const allRejectedReg = ok(tracker.registerMessage({
    messageId: MSG_2, signedEventId: EV_2, relayIds: ['relay-a', 'relay-b'], createdAtMs: 1000, expiresAtMs: 60_000,
  }));
  assert.equal(allRejectedReg.status, 'pending');
  const rejected = ok(tracker.recordBatchOutcomes(MSG_2, EV_2, [
    { relayId: 'relay-a', status: 'rejected', rejectionCategory: 'policy-rejected' },
    { relayId: 'relay-b', status: 'rejected', rejectionCategory: 'auth-required' },
  ], 3000));
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.rejectedRelayCount, 2);

  // Past expiresAtMs without acceptance -> aggregate transitions cleanly to 'expired'.
  const expiredCount = ok(tracker.evaluateExpirations(60_000));
  assert.equal(expiredCount, 2);
  const expiredSnap = ok(tracker.getMessage(MSG_1, 60_000));
  assert.equal(expiredSnap.status, 'expired');
  assert.equal(expiredSnap.expired, true);
  assert.equal(expiredSnap.expiredRelayCount, 3);
  assert.equal(expiredSnap.resend.eligible, false);
  assert.equal(expiredSnap.resend.reason, 'expired');
  // Historical unknown reason remains preserved for honest diagnostics.
  assert.equal(expiredSnap.relays.find(r => r.relayId === 'relay-a').lastObservedOutcome, 'unknown');
  assert.equal(expiredSnap.relays.find(r => r.relayId === 'relay-a').unknownReason, 'socket-dropped-before-ok');
});

test('enforces user-initiated resend bounds (maxAttempts, minRetryIntervalMs, expiration) and forbids re-signing', () => {
  const tracker = ok(createDeliveryStateTracker({ maxAttempts: 3, minRetryIntervalMs: 5000 }));
  ok(tracker.registerMessage({
    messageId: MSG_1, signedEventId: EV_1, relayIds: ['relay-a', 'relay-b'], createdAtMs: 1000, expiresAtMs: 30_000,
  }));

  // Partial acceptance: relay-a accepted, relay-b disconnected during send (unknown).
  const partial = ok(tracker.recordBatchOutcomes(MSG_1, EV_1, [
    { relayId: 'relay-a', status: 'accepted' },
    { relayId: 'relay-b', status: 'unknown', unknownReason: 'relay-disconnected' },
  ], 2000));
  assert.equal(partial.status, 'accepted');
  assert.equal(partial.partialAcceptance, true);
  assert.deepEqual(partial.degradedRelayIds, ['relay-b']);

  // Monotonic acceptance: a late disconnect/rejection on relay-a NEVER downgrades relay-a.
  const stillAccepted = ok(tracker.recordRelayOutcome({
    messageId: MSG_1, signedEventId: EV_1, relayId: 'relay-a', status: 'unknown',
    observedAtMs: 2500, unknownReason: 'relay-disconnected',
  }));
  assert.equal(stillAccepted.relays.find(r => r.relayId === 'relay-a').status, 'accepted');

  // Cooldown active before createdAtMs + minRetryIntervalMs (1000 + 5000 = 6000)
  const duringCooldown = ok(tracker.resendEligibility(MSG_1, 5999));
  assert.equal(duringCooldown.eligible, false);
  assert.equal(duringCooldown.reason, 'retry-cooldown-active');
  assert.equal(duringCooldown.nextEligibleAtMs, 6000);
  assert.equal(duringCooldown.preserveSignedEventId, EV_1);
  assert.equal(duringCooldown.resignForbidden, true);
  assert.equal(duringCooldown.requiresExplicitUserIntent, true);
  bad(tracker.beginUserResend({ messageId: MSG_1, signedEventId: EV_1, userInitiated: true, nowMs: 5999 }), 'LIMIT_EXCEEDED');

  // Non-user-initiated resend is refused.
  bad(tracker.beginUserResend({ messageId: MSG_1, signedEventId: EV_1, userInitiated: false, nowMs: 6000 }), 'UNAUTHORIZED');

  // Attempting to substitute a re-signed event ID is refused with CONFLICT.
  bad(tracker.beginUserResend({ messageId: MSG_1, signedEventId: RESIGNED_EV, userInitiated: true, nowMs: 6000 }), 'CONFLICT');

  // Attempting to target already-accepted relay-a is refused with CONFLICT.
  bad(tracker.beginUserResend({ messageId: MSG_1, signedEventId: EV_1, userInitiated: true, nowMs: 6000, targetRelayIds: ['relay-a'] }), 'CONFLICT');

  // Attempt #2 succeeds for relay-b ONLY, preserving exact EV_1.
  const retry2 = ok(tracker.beginUserResend({ messageId: MSG_1, signedEventId: EV_1, userInitiated: true, nowMs: 6000 }));
  assert.equal(retry2.attemptNumber, 2);
  assert.equal(retry2.signedEventId, EV_1);
  assert.equal(retry2.preserveSignedEventId, true);
  assert.equal(retry2.resignForbidden, true);
  assert.deepEqual(retry2.targetRelayIds, ['relay-b']);

  // While attempt #2 is in flight, concurrent resend is blocked.
  bad(tracker.beginUserResend({ messageId: MSG_1, signedEventId: EV_1, userInitiated: true, nowMs: 12_000 }), 'CONFLICT');

  // Attempt #2 times out -> attempt #3 after cooldown.
  ok(tracker.recordRelayOutcome({
    messageId: MSG_1, signedEventId: EV_1, relayId: 'relay-b', status: 'unknown',
    observedAtMs: 7000, unknownReason: 'transport-aborted',
  }));
  const retry3 = ok(tracker.beginUserResend({ messageId: MSG_1, signedEventId: EV_1, userInitiated: true, nowMs: 11_000 }));
  assert.equal(retry3.attemptNumber, 3);

  // Attempt #3 fails -> maxAttempts (3) reached, further resends blocked.
  ok(tracker.recordRelayOutcome({
    messageId: MSG_1, signedEventId: EV_1, relayId: 'relay-b', status: 'rejected',
    observedAtMs: 12_000, rejectionCategory: 'rejected',
  }));
  const capped = ok(tracker.resendEligibility(MSG_1, 20_000));
  assert.equal(capped.eligible, false);
  assert.equal(capped.reason, 'max-attempts-reached');
  assert.equal(capped.remainingAttempts, 0);
  bad(tracker.beginUserResend({ messageId: MSG_1, signedEventId: EV_1, userInitiated: true, nowMs: 20_000 }), 'LIMIT_EXCEEDED');
});

test('surfaces healthy, degraded and unavailable comms states while ALWAYS preserving independentEscrowRecoveryAvailable: true', () => {
  const tracker = ok(createDeliveryStateTracker({ maxTrackedMessages: 2 }));

  // Empty tracker -> healthy
  const emptyHealth = ok(tracker.commsHealth(1000));
  assert.equal(emptyHealth.status, 'healthy');
  assert.equal(emptyHealth.economicAuthority, false);
  assert.equal(emptyHealth.independentEscrowRecoveryAvailable, true);

  // All relays fail/unknown -> unavailable, yet independentEscrowRecoveryAvailable stays true!
  ok(tracker.registerMessage({
    messageId: MSG_1, signedEventId: EV_1, relayIds: ['relay-a', 'relay-b'], createdAtMs: 1000, expiresAtMs: 10_000,
    initialStatus: 'unknown', initialUnknownReason: 'relay-unavailable',
  }));
  const unavailable = ok(tracker.commsHealth(2000));
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.unknownCount, 1);
  assert.deepEqual(unavailable.degradedRelayIds, ['relay-a', 'relay-b']);
  assert.equal(unavailable.economicAuthority, false);
  assert.equal(unavailable.independentEscrowRecoveryAvailable, true);

  // One message accepted on relay-a, unknown on relay-b -> degraded, still independentEscrowRecoveryAvailable: true.
  ok(tracker.registerMessage({
    messageId: MSG_2, signedEventId: EV_2, relayIds: ['relay-a', 'relay-b'], createdAtMs: 2000, expiresAtMs: 20_000,
  }));
  ok(tracker.recordBatchOutcomes(MSG_2, EV_2, [
    { relayId: 'relay-a', status: 'accepted' },
    { relayId: 'relay-b', status: 'unknown', unknownReason: 'publish-timeout' },
  ], 2500));
  const degraded = ok(tracker.commsHealth(3000));
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.acceptedCount, 1);
  assert.equal(degraded.partialAcceptanceCount, 1);
  assert.equal(degraded.unknownCount, 1);
  assert.equal(degraded.independentEscrowRecoveryAvailable, true);

  // Bounded capacity enforced until expired records are explicitly pruned.
  bad(tracker.registerMessage({
    messageId: MSG_3, signedEventId: EV_3, relayIds: ['relay-a'], createdAtMs: 3000, expiresAtMs: 30_000,
  }), 'LIMIT_EXCEEDED');
  assert.equal(ok(tracker.pruneExpired(10_000)), 1);
  assert.equal(tracker.size, 1);
  ok(tracker.registerMessage({
    messageId: MSG_3, signedEventId: EV_3, relayIds: ['relay-a'], createdAtMs: 10_000, expiresAtMs: 30_000,
  }));
  assert.equal(tracker.size, 2);
});

test('rejects hostile proxies, getter traps, mismatched signedEventIds, and invalid configs cleanly', () => {
  bad(createDeliveryStateTracker({ maxAttempts: 0 }), 'INVALID_INPUT');
  bad(createDeliveryStateTracker({ maxTrackedMessages: 0 }), 'INVALID_INPUT');
  const tracker = ok(createDeliveryStateTracker());

  const revoked = Proxy.revocable({}, {}); revoked.revoke();
  bad(tracker.registerMessage(revoked.proxy), 'INVALID_INPUT');
  const getter = { messageId: MSG_1, signedEventId: EV_1, relayIds: ['relay-a'], createdAtMs: 1000, expiresAtMs: 2000 };
  Object.defineProperty(getter, 'signedEventId', { enumerable: true, get() { assert.fail('getter must not run'); } });
  bad(tracker.registerMessage(getter), 'INVALID_INPUT');

  ok(tracker.registerMessage({ messageId: MSG_1, signedEventId: EV_1, relayIds: ['relay-a'], createdAtMs: 1000, expiresAtMs: 5000 }));
  // Re-registering same messageId with different signedEventId conflicts.
  bad(tracker.registerMessage({ messageId: MSG_1, signedEventId: RESIGNED_EV, relayIds: ['relay-a'], createdAtMs: 1000, expiresAtMs: 5000 }), 'CONFLICT');
  // Recording outcome with wrong signedEventId conflicts.
  bad(tracker.recordRelayOutcome({ messageId: MSG_1, signedEventId: RESIGNED_EV, relayId: 'relay-a', status: 'accepted', observedAtMs: 1500 }), 'CONFLICT');
  // Atomic batch: one invalid entry prevents partial mutation.
  bad(tracker.recordBatchOutcomes(MSG_1, EV_1, [
    { relayId: 'relay-a', status: 'accepted' },
    { relayId: 'unknown-relay', status: 'rejected' },
  ], 1500), 'INVALID_INPUT');
  assert.equal(ok(tracker.getMessage(MSG_1, 1500)).status, 'pending');
});
