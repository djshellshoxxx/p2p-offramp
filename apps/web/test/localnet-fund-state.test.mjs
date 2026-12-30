import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyLocalnetFundState,
  classifyQuarantinedFundState,
  FUND_STATE_LABELS,
  FUND_STATES,
} from '../src/localnet/fund-state.ts';
import { LOCALNET_FRESHNESS_MS } from '../src/localnet/trade-status.ts';

const NOW_SECONDS = 1_700_000_000;
const OBSERVED_MS = NOW_SECONDS * 1000;
const FRESH_MS = OBSERVED_MS + 10_000;
const TRADE_ID = 'ab'.repeat(32);

const makeTrade = (patch = {}) => ({
  settlement: null,
  recipientCredit: null,
  id: TRADE_ID,
  sessionId: 's1',
  role: 'buyer',
  restored: false,
  seller: `0x${'1'.repeat(40)}`,
  buyer: `0x${'2'.repeat(40)}`,
  assetId: 'native',
  amountBaseUnits: '10000000000000000',
  fiatCurrency: 'USD',
  fiatMinorUnits: '2500',
  fiatScale: 2,
  canCheckPayment: false,
  payment: null,
  acceptBeforeSeconds: String(NOW_SECONDS + 3600),
  escrowExpirySeconds: String(NOW_SECONDS + 86_400),
  peerAcceptance: 'both-verified',
  manualRiskAcknowledged: true,
  resumption: 'not-required',
  canResume: false,
  canArchive: false,
  chainState: 'absent',
  chainObservedAtMs: OBSERVED_MS,
  chainFresh: true,
  chainTimeSeconds: String(NOW_SECONDS),
  chainLagSeconds: 0,
  intents: [],
  chatUnavailable: false,
  chatRefusal: null,
  chat: [],
  approval: null,
  tokenReadError: false,
  canApprove: false,
  canFund: false,
  canRelease: false,
  canRefund: false,
  ...patch,
});

const sessions = [{
  id: 's1',
  role: 'buyer',
  state: 'accepted',
  selected: true,
  endId: null,
  buyerAddress: `0x${'2'.repeat(40)}`,
  tradeId: TRADE_ID,
  adKey: 'ad-1',
  assetId: 'native',
  amountBaseUnits: '10000000000000000',
  currency: 'USD',
  refusedOffer: null,
  deliveryPending: null,
}];

test('all 9 canonical fund states are reachable, frozen, labelled, and strictly non-authorizing', () => {
  const scenarios = [
    ['uncommitted', makeTrade({ peerAcceptance: 'seller-verified', chainState: 'absent' }), sessions, FRESH_MS],
    ['awaiting-funding', makeTrade({ peerAcceptance: 'both-verified', chainState: 'absent' }), sessions, FRESH_MS],
    ['locked', makeTrade({ role: 'buyer', chainState: 'funded', payment: null }), sessions, FRESH_MS],
    [
      'awaiting-confirmation',
      makeTrade({ chainState: 'absent', intents: [{ id: 'i1', action: 'fund', state: 'pending', hash: `0x${'aa'.repeat(32)}` }] }),
      sessions,
      FRESH_MS,
    ],
    ['awaiting-release', makeTrade({ role: 'seller', chainState: 'funded', manualRiskAcknowledged: true }), sessions, FRESH_MS],
    ['released', makeTrade({ chainState: 'released' }), sessions, FRESH_MS],
    ['refunded', makeTrade({ chainState: 'refunded' }), sessions, FRESH_MS],
    ['disputed', makeTrade({ chainState: 'funded', peerAcceptance: 'invalid' }), sessions, FRESH_MS],
    ['unresolved', makeTrade({ chainState: null, chainObservedAtMs: null, chainFresh: false }), sessions, FRESH_MS],
  ];

  const seen = new Set();
  for (const [expectedState, trade, sess, nowMs] of scenarios) {
    const view = classifyLocalnetFundState(trade, sess, nowMs);
    seen.add(view.state);
    assert.equal(view.state, expectedState);
    assert.equal(view.label, FUND_STATE_LABELS[expectedState]);
    assert.equal(view.authorizes, false);
    assert.equal(Object.isFrozen(view), true);
    assert.ok(view.summary.length > 15, expectedState);
    assert.ok(view.nextStep.length > 10, expectedState);
  }
  assert.deepEqual([...seen].sort(), [...FUND_STATES].sort(), 'every one of the 9 fund states is covered');
});

test('uncommitted covers incomplete acceptance, withdrawn/cancelled/rejected sessions, and unfunded expiry', () => {
  for (const [name, tradePatch, sess] of [
    ['none acceptance', { peerAcceptance: 'none' }, sessions],
    ['withdrawn acceptance', { peerAcceptance: 'withdrawn' }, sessions],
    ['cancelled session', { peerAcceptance: 'both-verified' }, [{ ...sessions[0], state: 'cancelled' }]],
    ['rejected session', { peerAcceptance: 'both-verified' }, [{ ...sessions[0], state: 'rejected' }]],
    ['expired unfunded on chain time', { peerAcceptance: 'both-verified', chainTimeSeconds: String(NOW_SECONDS + 3600) }, sessions],
    ['expired unfunded on device clock', { peerAcceptance: 'both-verified', acceptBeforeSeconds: String(NOW_SECONDS + 5) }, sessions],
  ]) {
    const view = classifyLocalnetFundState(makeTrade(tradePatch), sess, FRESH_MS);
    assert.equal(view.state, 'uncommitted', name);
    assert.equal(view.tone, 'neutral', name);
    assert.equal(view.terminal, false, name);
  }
});

test('interrupted, broadcast-unknown, holdUntilBlock, and reorged intents always resolve to unresolved', () => {
  const cases = [
    ['broadcast-unknown', [{ id: 'i1', action: 'fund', state: 'broadcast-unknown', hash: null }], /unknown outcome/i],
    ['reorged', [{ id: 'i2', action: 'release', state: 'reorged', hash: `0x${'bb'.repeat(32)}` }], /reorganization/i],
    ['prepared interrupted', [{ id: 'i3', action: 'fund', state: 'prepared', hash: null }], /interrupted or unconfirmed/i],
    ['pending with hashless hold', [{ id: 'i4', action: 'fund', state: 'pending', hash: null, holdUntilBlock: '42' }], /unknown outcome/i],
  ];
  for (const [name, intents, pattern] of cases) {
    for (const chainState of ['absent', 'funded', 'released', 'refunded']) {
      const view = classifyLocalnetFundState(makeTrade({ chainState, intents }), sessions, FRESH_MS);
      assert.equal(view.state, 'unresolved', `${name} with ${chainState}`);
      assert.equal(view.tone, 'warning');
      assert.equal(view.terminal, false);
      assert.match(view.summary, pattern, name);
      assert.match(view.nextStep, /do not/i, name);
    }
  }
});

test('stale, missing, clock-regressed, or malformed chain reads veto custody and terminal labels', () => {
  for (const chainState of ['absent', 'funded', 'released', 'refunded']) {
    // At exact 60 s freshness cutoff -> stale -> unresolved
    const stale = classifyLocalnetFundState(makeTrade({ chainState }), sessions, OBSERVED_MS + LOCALNET_FRESHNESS_MS);
    assert.equal(stale.state, 'unresolved', `${chainState} stale`);
    assert.match(stale.summary, /out of date/i);

    // chainFresh false -> unresolved
    const notFresh = classifyLocalnetFundState(makeTrade({ chainState, chainFresh: false }), sessions, FRESH_MS);
    assert.equal(notFresh.state, 'unresolved', `${chainState} chainFresh=false`);

    // Clock earlier than observation -> unresolved
    const regressed = classifyLocalnetFundState(makeTrade({ chainState }), sessions, OBSERVED_MS - 1);
    assert.equal(regressed.state, 'unresolved', `${chainState} clock before observation`);
  }

  // Missing chain state & malformed inputs fail safe to unresolved
  assert.equal(classifyLocalnetFundState(makeTrade({ chainState: null }), sessions, FRESH_MS).state, 'unresolved');
  assert.equal(classifyLocalnetFundState(makeTrade({ chainState: 'mystery' }), sessions, FRESH_MS).state, 'unresolved');
  assert.equal(classifyLocalnetFundState(null, sessions, FRESH_MS).state, 'unresolved');
  assert.equal(classifyLocalnetFundState(makeTrade(), sessions, Number.NaN).state, 'unresolved');
  assert.equal(
    classifyLocalnetFundState(makeTrade({ restored: true, sessionId: null, resumption: 'required', chainState: 'absent' }), [], FRESH_MS).state,
    'unresolved',
  );
});

test('in-flight pending and confirmed intents classify as awaiting-confirmation', () => {
  for (const state of ['pending', 'confirmed']) {
    for (const action of ['approve', 'fund', 'release', 'refund']) {
      const view = classifyLocalnetFundState(
        makeTrade({
          chainState: action === 'fund' || action === 'approve' ? 'absent' : 'funded',
          intents: [{ id: 'tx1', action, state, hash: `0x${'cc'.repeat(32)}` }],
        }),
        sessions,
        FRESH_MS,
      );
      assert.equal(view.state, 'awaiting-confirmation', `${action}/${state}`);
      assert.equal(view.tone, 'info');
      assert.equal(view.terminal, false);
      assert.match(view.summary, new RegExp(action));
    }
  }
});

test('funded escrow distinguishes locked, expired-refund-eligible, buyer payment view, and post-cutoff awaiting-release', () => {
  // Buyer before cutoff without active payment view -> locked
  const lockedBuyer = classifyLocalnetFundState(makeTrade({ role: 'buyer', chainState: 'funded' }), sessions, FRESH_MS);
  assert.equal(lockedBuyer.state, 'locked');
  assert.equal(lockedBuyer.expiredRefundEligible, false);

  // Seller without risk acknowledgment -> locked
  const lockedSeller = classifyLocalnetFundState(
    makeTrade({ role: 'seller', chainState: 'funded', manualRiskAcknowledged: false }),
    sessions,
    FRESH_MS,
  );
  assert.equal(lockedSeller.state, 'locked');

  // Buyer actively viewing payment instructions -> awaiting-release (never claiming fiat paid)
  const activePayment = {
    termsHash: TRADE_ID,
    instructions: 'Reference XYZ',
    mixedScript: false,
    startedAtMs: OBSERVED_MS,
    monotonicStartedAtMs: 0,
    lifetimeMs: 30_000,
  };
  const buyerViewing = classifyLocalnetFundState(
    makeTrade({ role: 'buyer', chainState: 'funded', canCheckPayment: true, payment: activePayment }),
    sessions,
    FRESH_MS,
    { monotonicMs: 10_000 },
  );
  assert.equal(buyerViewing.state, 'awaiting-release');
  assert.doesNotMatch(buyerViewing.summary, /payment (?:received|verified|confirmed)/i);

  // Post buyer payment cutoff (within 1800 s of expiry) -> awaiting-release (warning)
  const postCutoff = classifyLocalnetFundState(
    makeTrade({
      role: 'buyer',
      chainState: 'funded',
      chainTimeSeconds: String(NOW_SECONDS + 86_400 - 1200),
      chainObservedAtMs: (NOW_SECONDS + 86_400 - 1200) * 1000,
    }),
    sessions,
    (NOW_SECONDS + 86_400 - 1200) * 1000 + 1000,
  );
  assert.equal(postCutoff.state, 'awaiting-release');
  assert.equal(postCutoff.tone, 'warning');
  assert.match(postCutoff.summary, /past the buyer payment cutoff/i);

  // Escrow expired on chain -> locked with expiredRefundEligible = true
  const expired = classifyLocalnetFundState(
    makeTrade({
      role: 'seller',
      chainState: 'funded',
      chainTimeSeconds: String(NOW_SECONDS + 86_400),
      chainObservedAtMs: (NOW_SECONDS + 86_400) * 1000,
    }),
    sessions,
    (NOW_SECONDS + 86_400) * 1000 + 1000,
  );
  assert.equal(expired.state, 'locked');
  assert.equal(expired.tone, 'warning');
  assert.equal(expired.expiredRefundEligible, true);
  assert.match(expired.summary, /expired on chain/i);
});

test('deferred payout credit is surfaced separately from direct push on released and refunded trades', () => {
  for (const disposition of ['released', 'refunded']) {
    const recipient = disposition === 'released' ? `0x${'2'.repeat(40)}` : `0x${'1'.repeat(40)}`;
    const baseReceipt = {
      state: disposition,
      recipient,
      deferred: true,
      hash: `0x${'dd'.repeat(32)}`,
      payer: `0x${'1'.repeat(40)}`,
      feeWei: '21000',
      block: '50',
      blockHash: `0x${'ee'.repeat(32)}`,
      aggregateCredit: '10000000000000000',
      observedBlock: '52',
      observedHash: `0x${'ff'.repeat(32)}`,
    };

    const deferred = classifyLocalnetFundState(makeTrade({ chainState: disposition, settlement: baseReceipt }), sessions, FRESH_MS);
    assert.equal(deferred.state, disposition);
    assert.equal(deferred.terminal, true);
    assert.equal(deferred.deferredPayoutPending, true);
    assert.equal(deferred.tone, 'warning');
    assert.match(deferred.summary, /deferred payout credit/i);

    // Direct push verified with non-zero aggregate credit from OTHER trades must NOT mark this trade deferred!
    const directPush = classifyLocalnetFundState(
      makeTrade({
        chainState: disposition,
        settlement: { ...baseReceipt, deferred: false },
        recipientCredit: { recipient, assetId: 'native', amountBaseUnits: '999', observedBlock: '52' },
      }),
      sessions,
      FRESH_MS,
    );
    assert.equal(directPush.state, disposition);
    assert.equal(directPush.terminal, true);
    assert.equal(directPush.deferredPayoutPending, false);
    assert.match(directPush.summary, /other trades/i);

    // Unavailable recipientCredit warns without falsely claiming zero
    const unavailable = classifyLocalnetFundState(
      makeTrade({ chainState: disposition, recipientCredit: 'unavailable' }),
      sessions,
      FRESH_MS,
    );
    assert.equal(unavailable.state, disposition);
    assert.equal(unavailable.tone, 'warning');
    assert.match(unavailable.summary, /unknown, not zero/i);
  }
});

test('terminal immutability: fresh finalized released/refunded cannot be downgraded by local holds or expired windows', () => {
  for (const disposition of ['released', 'refunded']) {
    const view = classifyLocalnetFundState(
      makeTrade({
        chainState: disposition,
        peerAcceptance: 'invalid',
        resumption: 'blocked',
        chainTimeSeconds: String(NOW_SECONDS + 999_999),
        chainObservedAtMs: (NOW_SECONDS + 999_999) * 1000,
        intents: [{ id: 'done', action: disposition === 'released' ? 'release' : 'refund', state: 'finalized', hash: `0x${'ab'.repeat(32)}` }],
      }),
      [{ ...sessions[0], state: 'cancelled' }],
      (NOW_SECONDS + 999_999) * 1000 + 5_000,
      { disputeHold: { reason: 'local note' } },
    );
    assert.equal(view.state, disposition, `${disposition} remains immutable`);
    assert.equal(view.terminal, true);
  }
});

test('disputed/held handles quarantined trades, blocked resumption, and explicit holds with explicit no-arbitration notice', () => {
  const quarantined = {
    key: 'q1',
    termsHash: TRADE_ID,
    reason: 'DEPLOYMENT_CHANGED',
    role: 'buyer',
    networkId: 'localnet-evm',
    deploymentId: 'escrow-localnet',
    seller: `0x${'1'.repeat(40)}`,
    buyer: `0x${'2'.repeat(40)}`,
    assetKind: 'native',
    asset: `0x${'0'.repeat(40)}`,
    amountBaseUnits: '1000',
    escrowExpirySeconds: String(NOW_SECONDS + 3600),
  };
  const qView = classifyQuarantinedFundState(quarantined);
  assert.equal(qView.state, 'disputed');
  assert.equal(qView.label, 'Disputed / Held');
  assert.equal(qView.tone, 'danger');
  assert.equal(qView.authorizes, false);
  assert.match(qView.summary, /no on-chain arbitration/i);

  const viaOptions = classifyLocalnetFundState(makeTrade({ chainState: 'funded' }), sessions, FRESH_MS, { quarantined });
  assert.equal(viaOptions.state, 'disputed');

  const blockedResumption = classifyLocalnetFundState(
    makeTrade({ chainState: 'funded', resumption: 'blocked' }),
    sessions,
    FRESH_MS,
  );
  assert.equal(blockedResumption.state, 'disputed');
  assert.match(blockedResumption.summary, /no on-chain arbitration/i);

  const explicitHold = classifyLocalnetFundState(
    makeTrade({ chainState: 'funded' }),
    sessions,
    FRESH_MS,
    { disputeHold: { reason: 'counterparty reported bank transfer issue' } },
  );
  assert.equal(explicitHold.state, 'disputed');
  assert.match(explicitHold.summary, /counterparty reported bank transfer issue/);
});
