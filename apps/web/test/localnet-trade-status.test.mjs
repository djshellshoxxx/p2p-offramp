import test from 'node:test';
import assert from 'node:assert/strict';
import { localnetStatusInput, localnetTradeStatus } from '../src/localnet/trade-status.ts';

// Synthetic snapshot rows only; the mapping is display-only and never feeds the controller's can* gates.
const trade = (patch = {}) => ({ id: 'ab'.repeat(32), sessionId: 's1', role: 'buyer', restored: false, seller: '0x1', buyer: '0x2',
  assetId: 'native', amountBaseUnits: '1', fiatCurrency: 'EUR', fiatMinorUnits: '100', fiatScale: 2, canCheckPayment: true,
  payment: { termsHash: 'ab'.repeat(32), instructions: 'Synthetic details', startedAtMs: patch.chainObservedAtMs ?? 1,
    monotonicStartedAtMs: performance.timeOrigin + performance.now(), lifetimeMs: 30_000 },
  acceptBeforeSeconds: '1700003600', escrowExpirySeconds: '1700086400', peerAcceptance: 'both-verified', resumption: 'not-required',
  manualRiskAcknowledged: true, canResume: false, chainState: 'funded', chainObservedAtMs: 1, chainFresh: true, chainTimeSeconds: '1700000000', intents: [], chat: [],
  approval: null, tokenReadError: false, canApprove: false, canFund: false, canRelease: false, canRefund: false, ...patch });
const NOW = 30_000; // display clock, 30 s after the fixture observation at 1 ms
const sessions = [{ id: 's1', role: 'buyer', state: 'accepted', selected: true, buyerAddress: '0x2', tradeId: null }];

test('only a fresh matched payment check can accompany a funded trade with positive guidance', () => {
  const view = localnetTradeStatus(trade(), sessions, NOW);
  assert.equal(view.status, 'in-escrow'); assert.equal(view.paymentGuidance, 'follow-agreed-instructions'); assert.equal(view.authorizes, false);
  for (const row of [trade({ payment: null }), trade({ canCheckPayment: false }), trade({ id: 'cd'.repeat(32) }), trade({ manualRiskAcknowledged: false })]) {
    const blocked = localnetTradeStatus(row, sessions, NOW);
    assert.equal(blocked.paymentGuidance, 'do-not-pay'); assert.notEqual(blocked.nextAction, 'pay-with-agreed-instructions');
  }
});

test('stale observation, pending intents and restored rechecks never yield a settled or payable state', () => {
  assert.equal(localnetTradeStatus(trade({ chainFresh: false, chainState: 'released' }), sessions, NOW).status, 'indeterminate');
  const pending = localnetTradeStatus(trade({ chainState: 'released', intents: [{ id: 'i', action: 'release', state: 'submitted', hash: null }] }), sessions, NOW);
  assert.equal(pending.status, 'awaiting-confirmation');
  assert.equal(localnetTradeStatus(trade({ intents: [{ id: 'i', action: 'release', state: 'finalized', hash: null }], chainState: 'released' }), sessions, NOW).status, 'completed');
  const saved = resumption => trade({ sessionId: null, restored: true, peerAcceptance: 'recheck-required', chainState: 'absent', resumption });
  // A saved agreement awaiting (or blocked on) its recheck is status unknown with refresh; without proof only a new negotiation helps.
  for (const resumption of ['required', 'blocked']) {
    const restored = localnetStatusInput(saved(resumption), sessions, NOW);
    assert.equal(restored.peerAcceptance, 'unknown'); assert.equal(restored.negotiation, 'accepted');
    const view = localnetTradeStatus(saved(resumption), sessions, NOW);
    assert.equal(view.status, 'indeterminate'); assert.equal(view.nextAction, 'refresh');
  }
  assert.equal(localnetTradeStatus(saved('unavailable'), sessions, NOW).nextAction, 'start-new-negotiation');
  assert.notEqual(localnetTradeStatus(trade({ sessionId: null, restored: true, peerAcceptance: 'recheck-required', chainState: 'absent' }), sessions, NOW).paymentGuidance, 'follow-agreed-instructions');
});

test('unknown session or intent values fail closed', () => {
  const input = localnetStatusInput(trade({ peerAcceptance: 'something-new', intents: [{ id: 'i', action: 'mint', state: 'weird', hash: null }] }),
    [{ ...sessions[0], state: 'mystery' }], NOW);
  assert.equal(input.peerAcceptance, 'unknown'); assert.equal(input.negotiation, 'none'); assert.deepEqual(input.pendingActions, ['other']);
  assert.equal(localnetStatusInput(trade({ peerAcceptance: 'invalid' }), sessions, NOW).peerAcceptance, 'invalid');
  // withdrawn accompanies a rejected or cancelled session: the trade reads as cancelled, not as a bad signature.
  const rejected = [{ ...sessions[0], state: 'rejected' }];
  assert.equal(localnetTradeStatus(trade({ peerAcceptance: 'withdrawn', chainState: 'absent' }), rejected, NOW).status, 'cancelled');
  // Tombstoned terms can never be funded, even while the session still reads 'offered'.
  const offered = [{ ...sessions[0], state: 'offered' }];
  assert.equal(localnetTradeStatus(trade({ peerAcceptance: 'withdrawn', chainState: 'absent' }), offered, NOW).status, 'cancelled');
  assert.equal(localnetStatusInput(trade({ chainState: null }), sessions, NOW).chain, null);
});

test('seller after expiry is offered a refund; buyer is told not to pay', () => {
  assert.equal(localnetTradeStatus(trade({ role: 'seller', chainTimeSeconds: '1700086400' }), sessions, NOW).nextAction, 'refund-escrow');
  const buyer = localnetTradeStatus(trade({ chainTimeSeconds: '1700086400' }), sessions, NOW);
  assert.equal(buyer.nextAction, 'do-not-pay-contact-seller'); assert.equal(buyer.paymentGuidance, 'do-not-pay');
});

test('freshness is re-checked against the display clock; an old observation reads as stale', () => {
  const observed = trade({ chainObservedAtMs: 1_000_000 });
  assert.equal(localnetTradeStatus(observed, sessions, 1_000_000 + 59_999).status, 'in-escrow');
  for (const now of [1_000_000 + 60_000, 999_999, Number.NaN]) {
    const view = localnetTradeStatus(observed, sessions, now);
    assert.equal(view.status, 'indeterminate'); assert.equal(view.paymentGuidance, 'do-not-pay');
  }
  assert.equal(localnetStatusInput(trade({ chainObservedAtMs: null }), sessions, NOW).chain.freshness, 'stale');
});

test('a buyer inside the payment cutoff is told not to pay even with a fresh funded escrow', () => {
  const view = localnetTradeStatus(trade({ chainTimeSeconds: '1700085000' }), sessions, NOW);
  assert.equal(view.nextAction, 'too-late-to-pay'); assert.equal(view.paymentGuidance, 'do-not-pay');
});

test('the display clock reaches the domain as device time, which only makes advice more cautious', () => {
  assert.equal(localnetStatusInput(trade(), sessions, 1_700_000_123_999).deviceTimeSeconds, '1700000123');
  for (const nowMs of [Number.NaN, Number.POSITIVE_INFINITY, -1, 2 ** 60]) assert.equal(localnetStatusInput(trade(), sessions, nowMs).deviceTimeSeconds, null, String(nowMs));
  // Chain time 1700000000 lags the display clock: a buyer inside the payment cutoff on the device clock is told not to pay.
  // Expiry is 1700086400; both reads are within the 60 s freshness window of the observation.
  const late = trade({ chainObservedAtMs: 1_700_084_560 * 1000 });
  assert.equal(localnetTradeStatus(late, sessions, 1_700_084_570 * 1000).nextAction, 'pay-with-agreed-instructions');
  assert.equal(localnetTradeStatus(late, sessions, 1_700_084_610 * 1000).nextAction, 'too-late-to-pay');
});

test('settlement facts come only from the verified receipts of this trade, never from a credit balance', () => {
  const recipient = `0x${'22'.repeat(20)}`, token = `0x${'33'.repeat(20)}`, ZERO = `0x${'0'.repeat(40)}`;
  const receipt = (patch = {}) => ({ state: 'released', recipient, deferred: true, hash: `0x${'aa'.repeat(32)}`, payer: `0x${'11'.repeat(20)}`, feeWei: '1',
    block: '80', blockHash: `0x${'bb'.repeat(32)}`, aggregateCredit: '1', observedBlock: '86', observedHash: `0x${'cc'.repeat(32)}`, ...patch });
  const withdrawal = (patch = {}) => ({ recipient, caller: recipient, asset: ZERO, withdrawnAmount: '1', withdrawalBlock: '85',
    withdrawalTxHash: `0x${'dd'.repeat(32)}`, executionGasFeeWei: '1', finality: 'finalized', ...patch });
  const facts = patch => { const { settlement } = localnetTradeStatus(trade({ chainState: 'released', ...patch }), sessions, NOW);
    return settlement && [settlement.chain, settlement.credit, settlement.delivery]; };
  const unknown = [null, 'unknown', 'unknown'];
  const credit = amountBaseUnits => ({ recipient, assetId: 'native', amountBaseUnits, observedBlock: '86' });
  // A balance, a zero balance, a drop or a withdrawal receipt says nothing without this trade's own settlement receipt.
  for (const patch of [{}, { settlement: null }, { recipientCredit: credit('0'), priorCreditOf: '1' }, { recipientCredit: credit('1') },
    { recipientCredit: 'unavailable' }, { withdrawalReceipt: withdrawal() }]) assert.deepEqual(facts(patch), unknown, JSON.stringify(patch));
  // The receipt alone decides pushed or deferred, whatever the balance is.
  for (const aggregateCredit of ['0', '1', '9']) assert.deepEqual(facts({ settlement: receipt({ deferred: false, aggregateCredit }) }), ['evm', 'not-created', 'received']);
  assert.deepEqual(facts({ settlement: receipt() }), ['evm', 'created', 'awaiting-withdrawal']);
  assert.deepEqual(facts({ settlement: receipt({ aggregateCredit: '0' }), recipientCredit: credit('0'), priorCreditOf: '1' }), ['evm', 'created', 'withdrawal-unproven']);
  // Only a verified withdrawal after the settlement covers it, for a token as well as for the native asset.
  const settled = { settlement: receipt({ aggregateCredit: '0' }) };
  for (const asset of [ZERO, token]) assert.deepEqual(facts({ ...settled, withdrawalReceipt: withdrawal({ asset }) }), ['evm', 'created', 'received']);
  assert.deepEqual(facts({ ...settled, withdrawalReceipt: withdrawal({ finality: 'confirmed' }) }), ['evm', 'created', 'provisional']);
  for (const withdrawalBlock of ['79', '80']) assert.deepEqual(facts({ ...settled, withdrawalReceipt: withdrawal({ withdrawalBlock }) }), ['evm', 'created', 'withdrawal-unproven']);
  // Contradictory or malformed evidence is not used.
  for (const patch of [{ withdrawalReceipt: withdrawal({ withdrawnAmount: '0' }) }, { withdrawalReceipt: withdrawal({ recipient: token }) },
    { withdrawalReceipt: withdrawal({ asset: token }), approval: { token: ZERO } }]) assert.deepEqual(facts({ ...settled, ...patch }), unknown, JSON.stringify(patch));
  assert.deepEqual(facts({ chainState: 'refunded', settlement: receipt({ deferred: false }) }), unknown);
  // A settlement receipt beside an open escrow is a contradiction, not a payable trade.
  const open = localnetTradeStatus(trade({ settlement: receipt({ deferred: false }) }), sessions, NOW);
  assert.deepEqual([open.status, open.reason, open.settlement], ['indeterminate', 'conflicting-records', null]);
  assert.notEqual(open.paymentGuidance, 'follow-agreed-instructions');
  assert.equal(facts({ settlement: receipt({ deferred: false }), chainFresh: false }), null);
});
