import test from 'node:test';
import assert from 'node:assert/strict';
import { DEMO_OFFERS, decimalAmount, demoReceipt, demoReducer, initialDemoState, quoteDemo } from '../src/demo/trade-simulation.ts';

const step = (state, type) => demoReducer(state, { type });
const reviewed = () => step(initialDemoState(), 'review');
const funded = () => step(reviewed(), 'fund');

test('public demo quotes use exact cents and independently known illustrative rates', () => {
  assert.equal(quoteDemo('maple', '250.00').value.fiatMinor, 34500);
  assert.equal(quoteDemo('cedar', '250.00').value.fiatMinor, 23000);
  assert.equal(quoteDemo('harbor', '250.00').value.fiatMinor, 25000);
  assert.equal(quoteDemo('maple', '25.25').value.fiatMinor, 3485, '34.845 rounds half-up to 34.85');
  assert.equal(decimalAmount(3485), '34.85');
  for (const offer of DEMO_OFFERS) {
    assert.equal(quoteDemo(offer.id, decimalAmount(offer.minimumMinor)).ok, true);
    assert.equal(quoteDemo(offer.id, decimalAmount(offer.maximumMinor)).ok, true);
    assert.equal(quoteDemo(offer.id, decimalAmount(offer.minimumMinor - 1)).ok, false);
    assert.equal(quoteDemo(offer.id, decimalAmount(offer.maximumMinor + 1)).ok, false);
  }
});

test('malformed, non-finite, excessive, fractional and unrecognized input cannot create a reviewed trade', () => {
  for (const amount of ['', '0', '-1', '+250', 'NaN', 'Infinity', '1e3', '250.001', '250,00', ' 250 ', '0250', '100000000000000000000', '250.']) {
    assert.equal(quoteDemo('maple', amount).ok, false, amount);
    const result = step(demoReducer(initialDemoState(), { type: 'amount', value: amount }), 'review');
    assert.equal(result.stage, 'choose', amount);
    assert.equal(result.quote, null, amount);
    assert.equal(typeof result.error, 'string', amount);
  }
  assert.equal(quoteDemo('unknown', '250').ok, false);
});

test('seller confirmation is mandatory; committed terms cannot change while a trade is active', () => {
  let state = funded();
  const lockedQuote = state.quote;
  assert.equal(step(state, 'release'), state);
  assert.equal(step(state, 'refund'), state);
  assert.equal(demoReducer(state, { type: 'receipt', value: true }), state);
  assert.equal(demoReducer(state, { type: 'amount', value: '500' }), state);
  assert.equal(demoReducer(state, { type: 'choose-offer', id: 'cedar' }), state);
  state = step(state, 'buyer-paid');
  assert.equal(step(state, 'release'), state, 'buyer sent status never establishes seller receipt');
  state = demoReducer(state, { type: 'receipt', value: true });
  assert.equal(step(state, 'expire'), state, 'confirmed receipt is not a demo timeout path');
  state = demoReducer(state, { type: 'receipt', value: false });
  assert.equal(step(state, 'release'), state, 'unchecking receipt revokes the simulated release permission');
  state = demoReducer(state, { type: 'receipt', value: true });
  state = step(state, 'release');
  assert.equal(state.stage, 'completed');
  assert.equal(state.quote, lockedQuote);
  assert.equal(state.events.length, 5);
});

test('timeout refund is reachable before or after a buyer sent notice, but never before the deadline', () => {
  for (const start of [funded(), step(funded(), 'buyer-paid')]) {
    assert.equal(step(start, 'refund'), start);
    const expired = step(start, 'expire');
    assert.equal(expired.stage, 'expired');
    assert.equal(step(expired, 'release'), expired);
    const refunded = step(expired, 'refund');
    assert.equal(refunded.stage, 'refunded');
    assert.equal(demoReceipt(refunded).outcome, 'refunded');
  }
});

test('cancel is pre-funding only; terminal states resist repeated or out-of-order actions; reset discards state', () => {
  assert.equal(step(funded(), 'cancel').stage, 'funded');
  const paid = demoReducer(step(funded(), 'buyer-paid'), { type: 'receipt', value: true });
  const terminals = [step(reviewed(), 'cancel'), step(step(funded(), 'expire'), 'refund'), step(paid, 'release')];
  for (const state of terminals) {
    for (const type of ['review', 'back', 'fund', 'buyer-paid', 'expire', 'release', 'refund', 'cancel']) assert.equal(step(state, type), state);
    assert.equal(demoReducer(state, { type: 'amount', value: '100' }), state);
    assert.equal(demoReducer(state, { type: 'receipt', value: false }), state);
    assert.deepEqual(step(state, 'reset'), initialDemoState());
  }
});

test('receipt exports only terminal fictional outcomes and clearly disclaims real payment proof', () => {
  for (const state of [initialDemoState(), reviewed(), funded(), step(reviewed(), 'cancel')]) assert.equal(demoReceipt(state), null);
  const complete = step(demoReducer(step(funded(), 'buyer-paid'), { type: 'receipt', value: true }), 'release');
  const receipt = demoReceipt(complete);
  assert.equal(receipt.format, 'p2p-offramp/public-demo-receipt/v1');
  assert.equal(receipt.simulation, true);
  assert.equal(receipt.realFundsTransferred, false);
  assert.equal(receipt.networkActivity, false);
  assert.equal(receipt.quote.amount, '250.00');
  assert.equal(receipt.quote.fiatAmount, '345.00');
  assert.equal(receipt.quote.illustrativeRate, '1.38');
  assert.match(receipt.notice, /not a payment receipt/);
  receipt.events.push('External mutation');
  assert.equal(complete.events.length, 5, 'export cannot mutate simulation events');
});
