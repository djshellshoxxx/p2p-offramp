import { acknowledgeAndConnect, acknowledgeSolanaRisk } from '../../../scripts/lib/solana-localnet-manual-risk.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { encodeBase64url } from '../../../packages/schemas/index.ts';
import { EncryptedVaultService } from '../../../packages/storage/index.ts';
import { fixture, success, value } from './solana-funding-flow-support.mjs';
import { parseSolanaCommand, SolanaUiFailure } from '../src/solana-localnet/validation.ts';
import { readSolanaBrowserVaultRecords } from '../../../scripts/lib/solana-localnet-send-evidence.mjs';

const dispatch = (f, type, fields = {}) => f.controller.dispatch({ type, ...fields });
const tradeId = f => f.recovery.termsHash;
const importRecovery = (f, role) => dispatch(f, 'recovery.import', { text: JSON.stringify(f.recovery), role });
const connectRecovery = f => acknowledgeAndConnect(f.controller, { tradeId: tradeId(f) });
const prepareExit = (f, action, fields = {}) => dispatch(f, 'review.prepare', { tradeId: tradeId(f), action, ...fields });
const prepareRelease = (f, fields) => prepareExit(f, 'release', { fiatReceiptConfirmed: true, ...fields });
const recoveryId = f => createHash('sha256').update(`p2p-offramp/solana-local-recovery/v1\0${tradeId(f)}`).digest('hex').slice(0, 32);
const occupant = (f, kind) => ({ id: recoveryId(f), kind, schemaVersion: 1,
  payload: encodeBase64url(new TextEncoder().encode(JSON.stringify({ format: 'ordinary-unknown-family/v1' }))) });
const activity = f => [f.data.writes, f.env.walletFake.calls.sign.length, f.env.cluster.sent.length];

async function connectedFunding(t) {
  const f = await fixture(t);
  success(await f.save({ format: 'p2p-offramp/solana-local-funding-proposal/v1', terms: f.env.terms }));
  const { id } = f.controller.snapshot().proposals[0];
  success(await acknowledgeAndConnect(f.controller, { proposalId: id }));
  return { f, proposalId: id };
}

async function sellerWalletWithBuyerRecovery(t, escrowState) {
  const { f } = await connectedFunding(t);
  f.env.cluster.advance(1);
  f.env.cluster.setEscrow({ state: escrowState });
  const imported = success(await importRecovery(f, 'buyer')).snapshot;
  assert.equal(imported.trades[0].role, 'buyer');
  return { f, imported };
}

for (const [state, label] of [[1, 'released'], [2, 'refunded']]) {
  test(`buyer recovery requires its own wallet connection for payout after a ${label} escrow is imported`, async t => {
    const { f, imported } = await sellerWalletWithBuyerRecovery(t, state);
    const trade = imported.trades[0];
    assert.equal(trade.state, label);
    const before = activity(f);
    const denied = await prepareExit(f, 'payout');
    assert.deepEqual({
      canRelease: trade.canRelease, canRefund: trade.canRefund, canPayout: trade.canPayout,
      allowed: denied.ok, profileId: denied.snapshot.profileId, review: denied.snapshot.review !== null, activity: activity(f),
    }, { canRelease: false, canRefund: false, canPayout: false, allowed: false, profileId: f.id, review: false, activity: before });

    const connected = success(await connectRecovery(f)).snapshot;
    assert.equal(connected.wallet.address, f.env.terms.buyer);
    assert.equal(connected.trades[0].canPayout, true);
    const review = success(await prepareExit(f, 'payout')).snapshot.review;
    assert.equal(review.action, 'payout');
    assert.equal(review.walletRequest.account, f.env.terms.buyer);
    assert.deepEqual(activity(f).slice(1), [0, 0]);
  });
}

test('buyer recovery cannot prepare a seller-only release with the retained funding wallet', async t => {
  const { f, imported } = await sellerWalletWithBuyerRecovery(t, 0);
  assert.equal(imported.trades[0].state, 'funded');
  assert.equal(imported.trades[0].canRelease, false);
  const before = activity(f);
  const denied = await prepareRelease(f);
  assert.deepEqual([denied.ok, denied.snapshot.profileId, denied.snapshot.review !== null, ...activity(f)],
    [false, f.id, false, ...before], 'a buyer recovery record cannot select the seller fee payer or reserve an exit');
});

async function dropExit(f, review) {
  f.env.cluster.sendBehavior = () => { throw Error('controlled uncertain transport'); };
  const sent = success(await dispatch(f, 'review.confirm', { reviewId: review.id })).snapshot.trades[0];
  const unknown = sent.intents.find(intent => intent.state === 'unknown');
  assert.ok(unknown, 'the original send is durably uncertain');
  f.env.cluster.advance(200);
  f.advanceNow(1000);
  const trade = success(await dispatch(f, 'refresh')).snapshot.trades[0];
  assert.equal(trade.intents.find(intent => intent.id === unknown.id).state, 'dropped');
  return { id: unknown.id, trade };
}

async function recoveryWithDroppedRelease(t) {
  const f = await fixture(t);
  f.env.cluster.setEscrow();
  success(await importRecovery(f, 'seller'));
  assert.equal(success(await connectRecovery(f)).snapshot.trades[0].canRelease, true);
  const dropped = await dropExit(f, success(await prepareRelease(f)).snapshot.review);
  return { f, dropped };
}

test('a definitive drop disables ordinary release and requires an explicit current replacement without locking', async t => {
  const { f, dropped } = await recoveryWithDroppedRelease(t);
  assert.equal(dropped.trade.intents.find(intent => intent.id === dropped.id).canRebuild, true);
  const before = activity(f);
  const denied = await prepareRelease(f);
  assert.deepEqual([dropped.trade.canRelease, denied.ok, denied.snapshot.profileId, denied.snapshot.review !== null, ...activity(f)],
    [false, false, f.id, false, ...before], 'ordinary review cannot replace a definitive drop or lock the profile');
  const replacement = success(await prepareRelease(f, { rebuildOf: dropped.id })).snapshot.review;
  assert.equal(replacement.action, 'release');
  assert.deepEqual(activity(f).slice(1), before.slice(1));
});

test('a superseded drop cannot prepare another replacement or lock the profile while the current drop can rebuild', async t => {
  const { f, dropped } = await recoveryWithDroppedRelease(t);
  const successor = success(await prepareRelease(f, { rebuildOf: dropped.id })).snapshot.review;
  const current = await dropExit(f, successor);
  assert.notEqual(current.id, dropped.id);
  assert.equal(current.trade.intents.find(intent => intent.id === dropped.id).canRebuild, false);
  assert.equal(current.trade.intents.find(intent => intent.id === current.id).canRebuild, true);
  const before = activity(f);
  const denied = await prepareRelease(f, { rebuildOf: dropped.id });
  assert.deepEqual([denied.ok, denied.snapshot.profileId, denied.snapshot.review !== null, ...activity(f)],
    [false, f.id, false, ...before], 'a stale predecessor cannot reserve another exit or lock the profile');
  assert.equal(success(await prepareRelease(f, { rebuildOf: current.id })).snapshot.review.action, 'release');
  assert.deepEqual(activity(f).slice(1), before.slice(1));
});

test('repeating the predecessor selector preserves a pending replacement and cancellation permits ordinary retry', async t => {
  const { f, dropped } = await recoveryWithDroppedRelease(t);
  const opened = success(await prepareRelease(f, { rebuildOf: dropped.id })).snapshot;
  const before = activity(f);
  const denied = await prepareRelease(f, { rebuildOf: dropped.id });
  const openingTrade = opened.trades[0];
  assert.deepEqual({
    prepared: openingTrade.intents.some(intent => intent.state === 'prepared'),
    canRelease: openingTrade.canRelease, canRefund: openingTrade.canRefund, canPayout: openingTrade.canPayout,
    offersReplacement: openingTrade.intents.some(intent => intent.canRebuild === true),
    allowed: denied.ok, profileId: denied.snapshot.profileId, reviewId: denied.snapshot.review?.id, activity: activity(f),
  }, { prepared: true, canRelease: false, canRefund: false, canPayout: false, offersReplacement: false,
    allowed: false, profileId: f.id, reviewId: opened.review.id, activity: before });

  const cancelled = success(await dispatch(f, 'review.cancel')).snapshot.trades[0];
  assert.equal(cancelled.intents.some(intent => intent.state === 'cancelled'), true);
  assert.equal(cancelled.intents.find(intent => intent.id === dropped.id).canRebuild, false);
  assert.equal(cancelled.canRelease, true);
  const afterCancel = activity(f);
  const consumed = await prepareRelease(f, { rebuildOf: dropped.id });
  assert.deepEqual([consumed.ok, consumed.snapshot.profileId, ...activity(f)], [false, f.id, ...afterCancel]);
  assert.equal(success(await prepareRelease(f)).snapshot.review.action, 'release');
  assert.deepEqual(activity(f).slice(1), before.slice(1));
});

test('a declined recovery signature exposes the durable cancellation and allows a fresh explicit review', async t => {
  const f = await fixture(t, { wallet: { rejectSign: true } });
  f.env.cluster.setEscrow();
  success(await importRecovery(f, 'seller'));
  success(await connectRecovery(f));
  const opened = success(await prepareRelease(f)).snapshot;
  const denied = await dispatch(f, 'review.confirm', { reviewId: opened.review.id });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'USER_REJECTED');
  assert.equal(denied.snapshot.profileId, f.id);
  assert.equal(denied.snapshot.review, null);
  const prepared = opened.trades[0].intents.find(intent => intent.state === 'prepared');
  assert.ok(prepared, 'successful exit preparation projects the durable intent');
  const trade = denied.snapshot.trades[0];
  assert.equal(trade.intents.find(intent => intent.id === prepared.id).state, 'cancelled');
  assert.equal(trade.canRelease, true);
  assert.deepEqual(activity(f).slice(1), [1, 0]);
  const retry = success(await prepareRelease(f)).snapshot;
  assert.notEqual(retry.review.id, opened.review.id);
  assert.deepEqual(activity(f).slice(1), [1, 0]);
});

test('a dropped payout loses its replacement affordance when observation is stale or principal is already paid', async t => {
  const f = await fixture(t);
  f.env.cluster.setEscrow({ state: 1 });
  success(await importRecovery(f, 'seller'));
  success(await connectRecovery(f));
  const payout = success(await prepareExit(f, 'payout')).snapshot.review;
  const dropped = await dropExit(f, payout);
  const canRebuild = trade => trade.intents.find(intent => intent.id === dropped.id).canRebuild;
  assert.equal(canRebuild(dropped.trade), true);
  const before = activity(f);

  f.advanceNow(60001);
  const stale = f.controller.snapshot().trades[0];
  assert.equal(stale.state, 'unverified');
  assert.equal(canRebuild(stale), false);
  assert.equal(canRebuild(success(await dispatch(f, 'refresh')).snapshot.trades[0]), true);

  f.env.cluster.advance(1);
  f.env.cluster.setEscrow({ state: 1, paid: 1 });
  const paid = success(await dispatch(f, 'refresh')).snapshot.trades[0];
  assert.equal(paid.paidOut, true);
  assert.equal(canRebuild(paid), false);
  assert.deepEqual(activity(f), before);
});

test('a repeated funding predecessor selector preserves the active replacement review and prepared record', async t => {
  const { f, proposalId } = await connectedFunding(t);
  const original = success(await dispatch(f, 'funding.prepare', { proposalId })).snapshot.review;
  f.env.cluster.sendBehavior = () => { throw Error('controlled uncertain transport'); };
  const sent = success(await dispatch(f, 'review.confirm', { reviewId: original.id })).snapshot.proposals[0];
  const unknown = sent.intents.find(intent => intent.state === 'unknown');
  assert.ok(unknown, 'the initial funding attempt has a durable uncertain marker');
  f.env.cluster.advance(200);
  f.advanceNow(1000);
  const dropped = success(await dispatch(f, 'refresh')).snapshot.proposals[0];
  assert.equal(dropped.intents.find(intent => intent.id === unknown.id).state, 'dropped');

  const selector = { proposalId, rebuildOf: unknown.id };
  const active = success(await dispatch(f, 'funding.prepare', selector)).snapshot;
  const replacement = active.proposals[0].intents.find(intent => intent.replacementOf === unknown.id);
  assert.equal(replacement.state, 'prepared');
  const before = activity(f);
  const refused = await dispatch(f, 'funding.prepare', selector);
  const retained = refused.snapshot.proposals.find(proposal => proposal.id === proposalId)?.intents.find(intent => intent.id === replacement.id);
  assert.deepEqual({ ok: refused.ok, profile: refused.snapshot.profileId,
    review: refused.snapshot.review?.id, state: retained?.state, activity: activity(f),
  }, { ok: false, profile: f.id, review: active.review.id, state: 'prepared', activity: before });
});

test('funding preparation for a different or unknown proposal preserves the active proposal review', async t => {
  const { f, proposalId } = await connectedFunding(t);
  success(await f.save(f.proposal(2)));
  const foreign = f.controller.snapshot().proposals.find(proposal => proposal.id !== proposalId);
  assert.ok(foreign, 'a different proposal is retained under the same profile');
  const active = success(await dispatch(f, 'funding.prepare', { proposalId })).snapshot;
  const prepared = active.proposals.find(proposal => proposal.id === proposalId).intents.find(intent => intent.state === 'prepared');
  assert.ok(prepared);
  const before = activity(f);
  for (const rejectedId of [foreign.id, 'f'.repeat(32)]) {
    const refused = await dispatch(f, 'funding.prepare', { proposalId: rejectedId });
    const retained = refused.snapshot.proposals.find(proposal => proposal.id === proposalId)?.intents.find(intent => intent.id === prepared.id);
    assert.deepEqual({ ok: refused.ok, profile: refused.snapshot.profileId,
      review: refused.snapshot.review?.id, state: retained?.state, activity: activity(f),
    }, { ok: false, profile: f.id, review: active.review.id, state: 'prepared', activity: before });
  }
});

test('an obsolete request for a different paired proposal preserves the current funding review', async t => {
  const { f, proposalId: pairedId } = await connectedFunding(t);
  f.env.cluster.advance(1);
  f.env.cluster.setEscrow();
  const paired = success(await f.importRecovery()).snapshot;
  assert.equal(paired.proposals.find(proposal => proposal.id === pairedId).recoveryRetained, true);
  success(await f.save(f.proposal(2)));
  const { id: proposalId } = f.controller.snapshot().proposals.find(proposal => proposal.id !== pairedId);
  success(await acknowledgeAndConnect(f.controller, { proposalId }));
  const active = success(await dispatch(f, 'funding.prepare', { proposalId })).snapshot;
  const intent = active.proposals.find(proposal => proposal.id === proposalId).intents.find(intent => intent.state === 'prepared');
  assert.ok(intent);
  const before = activity(f);
  const refused = await dispatch(f, 'funding.prepare', { proposalId: pairedId });
  const retained = refused.snapshot.proposals.find(proposal => proposal.id === proposalId)?.intents.find(record => record.id === intent.id);
  assert.deepEqual({ ok: refused.ok, profile: refused.snapshot.profileId,
    review: refused.snapshot.review?.id, state: retained?.state, activity: activity(f),
  }, { ok: false, profile: f.id, review: active.review.id, state: 'prepared', activity: before });
});

test('an obsolete request for the currently owned paired proposal preserves the active recovery review', async t => {
  const { f, proposalId } = await connectedFunding(t);
  f.env.cluster.advance(1);
  f.env.cluster.setEscrow();
  const promoted = success(await dispatch(f, 'refresh')).snapshot;
  assert.equal(promoted.proposals[0].recoveryRetained, true);
  assert.equal(promoted.wallet.address, f.env.terms.seller);
  assert.equal(promoted.trades[0].canRelease, true);
  const active = success(await prepareRelease(f)).snapshot;
  const intent = active.trades[0].intents.find(intent => intent.state === 'prepared');
  assert.ok(intent);
  const before = activity(f), rpcCalls = f.env.cluster.calls.length;
  const refused = await dispatch(f, 'funding.prepare', { proposalId });
  const retained = refused.snapshot.trades.find(trade => trade.id === tradeId(f))?.intents.find(record => record.id === intent.id);
  assert.deepEqual({ ok: refused.ok, profile: refused.snapshot.profileId, review: refused.snapshot.review?.id,
    state: retained?.state, activity: activity(f), rpcCalls: f.env.cluster.calls.length,
  }, { ok: false, profile: f.id, review: active.review.id, state: 'prepared', activity: before, rpcCalls });
});

for (const kind of ['trade', 'preference']) {
  test(`explicit recovery import preserves an occupied ${kind} destination`, async t => {
    const f = await fixture(t);
    const existing = occupant(f, kind);
    success(await f.seed([existing]));
    f.env.cluster.setEscrow();
    const before = activity(f);
    const denied = await importRecovery(f, 'seller');
    assert.deepEqual({ ok: denied.ok, records: (await f.read()).records, activity: activity(f) },
      { ok: false, records: [existing], activity: before }, 'recovery import cannot upsert over an unrelated vault record');
  });
}

test('a recovery import retains the revision from before its occupancy read', async t => {
  const f = await fixture(t);
  f.env.cluster.setEscrow();
  const existing = occupant(f, 'preference');
  const originalRead = EncryptedVaultService.prototype.read;
  const before = activity(f);
  let inserted = false;
  EncryptedVaultService.prototype.read = async function(sessionId, recordId, ...rest) {
    const result = await Reflect.apply(originalRead, this, [sessionId, recordId, ...rest]);
    if (!inserted && recordId === existing.id && result.ok && result.value === null) {
      inserted = true;
      const revision = f.data.rows.get(f.id).revision;
      value(await this.commit(sessionId, revision, [{ op: 'put', record: existing }]));
    }
    return result;
  };
  try {
    const denied = await importRecovery(f, 'seller');
    assert.deepEqual({ inserted, code: denied.code, profileId: denied.snapshot.profileId,
      records: (await f.read()).records, activity: activity(f),
    }, { inserted: true, code: 'CONFLICT', profileId: null, records: [existing], activity: [before[0] + 1, ...before.slice(1)] });
  } finally {
    EncryptedVaultService.prototype.read = originalRead;
  }
});

test('expired recovery review confirmation cancels prepared intent in snapshot and restores exit eligibility', async t => {
  const f = await fixture(t);
  f.env.cluster.setEscrow();
  success(await importRecovery(f, 'seller'));
  success(await connectRecovery(f));
  const prepared = success(await prepareRelease(f)).snapshot;
  assert.equal(prepared.trades[0].canRelease, false);
  assert.equal(prepared.trades[0].intents[0].state, 'prepared');
  f.advanceNow(30001);
  const expired = await dispatch(f, 'review.confirm', { reviewId: prepared.review.id });
  assert.equal(expired.ok, false);
  assert.equal(expired.code, 'REVIEW_EXPIRED');
  assert.equal(expired.snapshot.review, null);
  assert.equal(expired.snapshot.trades[0].intents[0].state, 'cancelled');
  assert.equal(expired.snapshot.trades[0].canRelease, true);
  assert.equal((await readSolanaBrowserVaultRecords(await f.read())).intents[0].state, 'cancelled');
});

test('switching to funding wallet connection cancels active recovery review and updates trade intents', async t => {
  const f = await fixture(t);
  f.env.cluster.setEscrow();
  success(await importRecovery(f, 'seller'));
  success(await f.save(f.proposal(2)));
  const proposalId = f.controller.snapshot().proposals[0].id;
  await acknowledgeSolanaRisk(f.controller, { proposalId });
  success(await connectRecovery(f));
  success(await prepareRelease(f));
  assert.equal(f.controller.snapshot().trades[0].intents[0].state, 'prepared');
  const switched = success(await acknowledgeAndConnect(f.controller, { proposalId })).snapshot;
  assert.equal(switched.review, null);
  assert.equal(switched.trades[0].intents[0].state, 'cancelled');
  assert.equal((await readSolanaBrowserVaultRecords(await f.read())).intents[0].state, 'cancelled');
});

test('parseSolanaCommand rejects hostile Proxy traps with fixed INVALID_INPUT SolanaUiFailure', () => {
  const hostile = new Proxy({ type: 'status' }, {
    getOwnPropertyDescriptor() { throw new Error('SECRET_PROXY_TRAP'); },
  });
  assert.throws(() => parseSolanaCommand(hostile), error =>
    error instanceof SolanaUiFailure && error.code === 'INVALID_INPUT');
});

test('refresh cancels active funding review and syncs intents when external actor funds escrow before promotion', async t => {
  const { f, proposalId } = await connectedFunding(t);
  const prep = success(await dispatch(f, 'funding.prepare', { proposalId }));
  const reviewId = prep.snapshot.review.id;
  assert.equal(prep.snapshot.review.action, 'fund');

  f.env.cluster.advance(1);
  f.env.cluster.setEscrow();

  const refreshed = success(await dispatch(f, 'refresh'));
  assert.equal(refreshed.snapshot.profileId, f.id);
  assert.equal(refreshed.snapshot.review, null);
  assert.equal(refreshed.snapshot.trades.length, 1);
  assert.equal(refreshed.snapshot.trades[0].state, 'funded');
  assert.equal(refreshed.snapshot.trades[0].intents.length, 1);
  assert.equal(refreshed.snapshot.trades[0].intents[0].state, 'cancelled');
  assert.equal(refreshed.snapshot.trades[0].canRelease, true);
  assert.equal(refreshed.snapshot.proposals[0].intents[0].state, 'cancelled');
  assert.equal((await readSolanaBrowserVaultRecords(await f.read())).intents[0].state, 'cancelled');

  const staleConfirm = await dispatch(f, 'review.confirm', { reviewId });
  assert.equal(staleConfirm.ok, false);
  assert.equal(staleConfirm.code, 'REVIEW_EXPIRED');
  assert.equal(staleConfirm.snapshot.profileId, f.id);
  assert.equal(f.env.cluster.sent.length, 0);
});

test('recovery.import cancels active funding review cleanly and syncs paired intents before recover', async t => {
  const { f, proposalId } = await connectedFunding(t);
  const prep = success(await dispatch(f, 'funding.prepare', { proposalId }));
  const reviewId = prep.snapshot.review.id;
  assert.equal(prep.snapshot.review.action, 'fund');

  f.env.cluster.advance(1);
  f.env.cluster.setEscrow();

  const imported = success(await importRecovery(f, 'seller'));
  assert.equal(imported.snapshot.profileId, f.id);
  assert.equal(imported.snapshot.review, null);
  assert.equal(imported.snapshot.trades.length, 1);
  assert.equal(imported.snapshot.trades[0].state, 'funded');
  assert.equal(imported.snapshot.trades[0].intents.length, 1);
  assert.equal(imported.snapshot.trades[0].intents[0].state, 'cancelled');
  assert.equal(imported.snapshot.trades[0].canRelease, true);
  assert.equal(imported.snapshot.proposals[0].intents[0].state, 'cancelled');
  assert.equal((await readSolanaBrowserVaultRecords(await f.read())).intents[0].state, 'cancelled');

  const staleConfirm = await dispatch(f, 'review.confirm', { reviewId });
  assert.equal(staleConfirm.ok, false);
  assert.equal(staleConfirm.code, 'REVIEW_EXPIRED');
  assert.equal(staleConfirm.snapshot.profileId, f.id);
  assert.equal(f.env.cluster.sent.length, 0);
});

test('rejected recovery.import preserves active funding review without spurious cancellation', async t => {
  const { f, proposalId } = await connectedFunding(t);
  const prep = success(await dispatch(f, 'funding.prepare', { proposalId }));
  const reviewId = prep.snapshot.review.id;

  const rejected = await importRecovery(f, 'seller');
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'FUNDED_ESCROW_REQUIRED');
  assert.equal(rejected.snapshot.review?.id, reviewId);
  assert.equal(rejected.snapshot.proposals[0].intents[0].state, 'prepared');
});
