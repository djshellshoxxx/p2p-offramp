import test from 'node:test';
import assert from 'node:assert/strict';
import { localnetStatusInput, localnetTradeStatus } from '../src/localnet/trade-status.ts';

// Synthetic snapshot rows only; the mapping is display-only and never feeds the controller's can* gates.
const trade = (patch = {}) => ({ id: 'ab'.repeat(32), sessionId: 's1', role: 'buyer', restored: false, seller: '0x1', buyer: '0x2',
  assetId: 'native', amountBaseUnits: '1', fiatCurrency: 'EUR', fiatMinorUnits: '100', fiatScale: 2, paymentInstructions: '',
  acceptBeforeSeconds: '1700003600', escrowExpirySeconds: '1700086400', peerAcceptance: 'both-verified', resumption: 'not-required',
  canResume: false, chainState: 'funded', chainObservedAtMs: 1, chainFresh: true, chainTimeSeconds: '1700000000', intents: [], chat: [],
  approval: null, tokenReadError: false, canApprove: false, canFund: false, canRelease: false, canRefund: false, ...patch });
const sessions = [{ id: 's1', role: 'buyer', state: 'accepted', selected: true, buyerAddress: '0x2', tradeId: null }];

test('fresh funded escrow before expiry tells the buyer to pay with the agreed instructions only', () => {
  const view = localnetTradeStatus(trade(), sessions);
  assert.equal(view.status, 'in-escrow'); assert.equal(view.paymentGuidance, 'follow-agreed-instructions'); assert.equal(view.authorizes, false);
});

test('stale observation, pending intents and restored rechecks never yield a settled or payable state', () => {
  assert.equal(localnetTradeStatus(trade({ chainFresh: false, chainState: 'released' }), sessions).status, 'indeterminate');
  const pending = localnetTradeStatus(trade({ chainState: 'released', intents: [{ id: 'i', action: 'release', state: 'submitted', hash: null }] }), sessions);
  assert.equal(pending.status, 'awaiting-confirmation');
  assert.equal(localnetTradeStatus(trade({ intents: [{ id: 'i', action: 'release', state: 'finalized', hash: null }], chainState: 'released' }), sessions).status, 'completed');
  const restored = localnetStatusInput(trade({ sessionId: null, restored: true, peerAcceptance: 'recheck-required', chainState: 'absent' }), sessions);
  assert.equal(restored.peerAcceptance, 'unknown'); assert.equal(restored.negotiation, 'none');
  assert.notEqual(localnetTradeStatus(trade({ sessionId: null, restored: true, peerAcceptance: 'recheck-required', chainState: 'absent' }), sessions).paymentGuidance, 'follow-agreed-instructions');
});

test('unknown session or intent values fail closed', () => {
  const input = localnetStatusInput(trade({ peerAcceptance: 'something-new', intents: [{ id: 'i', action: 'mint', state: 'weird', hash: null }] }),
    [{ ...sessions[0], state: 'mystery' }]);
  assert.equal(input.peerAcceptance, 'unknown'); assert.equal(input.negotiation, 'none'); assert.deepEqual(input.pendingActions, ['other']);
  assert.equal(localnetStatusInput(trade({ peerAcceptance: 'withdrawn' }), sessions).peerAcceptance, 'invalid');
  assert.equal(localnetStatusInput(trade({ chainState: null }), sessions).chain, null);
});

test('seller after expiry is offered a refund; buyer is told not to pay', () => {
  assert.equal(localnetTradeStatus(trade({ role: 'seller', chainTimeSeconds: '1700086400' }), sessions).nextAction, 'refund-escrow');
  const buyer = localnetTradeStatus(trade({ chainTimeSeconds: '1700086400' }), sessions);
  assert.equal(buyer.nextAction, 'do-not-pay-contact-seller'); assert.equal(buyer.paymentGuidance, 'do-not-pay');
});
