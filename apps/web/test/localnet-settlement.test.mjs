import test from 'node:test';
import assert from 'node:assert/strict';
import { settlementView } from '../src/localnet/settlement.ts';
import { parseLocalnetCommand } from '../src/localnet/validation.ts';
import { EVENT_SIGNATURES, topicOf } from '../../../packages/wallet/localnet.ts';

const address = c => '0x' + c.repeat(40);
const word = n => BigInt(n).toString(16).padStart(64, '0');
const trade = { id: '11'.repeat(32), seller: address('2'), buyer: address('3'), token: address('4'),
  state: 'released', escrow: address('5'), amount: '123' };
const log = (kind, recipient, extra = [], t = trade) => ({ address: t.escrow,
  topics: ['0x' + topicOf(EVENT_SIGNATURES[kind]), '0x' + t.id, '0x' + word(recipient), ...extra],
  data: '0x' + word(t.token) + word(t.amount) });
const release = log('Released', trade.buyer), deferred = log('PayoutDeferred', trade.buyer);
const proof = { transactionHash: '0x' + 'ab'.repeat(32), payer: trade.seller, feeWei: '12',
  anchor: { height: '123', hash: '0x' + 'cd'.repeat(32) }, height: '77', blockHash: '0x' + 'ef'.repeat(32),
  aggregateCredit: '123', logs: [release, deferred] };

test('trade-specific credit survives withdrawal and later re-credit without attributing the shared balance to either trade', () => {
  for (const balance of ['123', '0', '123']) {
    const view = settlementView(trade, { ...proof, aggregateCredit: balance });
    assert.equal(view.deferred, true);
    assert.equal(view.aggregateCredit, balance);
    assert.equal(view.recipient, trade.buyer);
    assert.equal(view.payer, trade.seller);
    assert.equal(view.feeWei, '12');
    assert.equal('delivered' in view, false);
  }
  const second = { ...trade, id: 'aa'.repeat(32) };
  const next = log('Released', second.buyer, [], second);
  assert.equal(settlementView(second, { ...proof, logs: [next] }).deferred, false);
  assert.throws(() => settlementView(second, { ...proof, logs: [next, deferred] }));
});

test('permissionless refund binds caller to the gas payer and principal to the original seller', () => {
  const payer = address('8'), refund = log('Refunded', trade.seller, ['0x' + word(payer)]);
  const refunded = { ...trade, state: 'refunded' };
  const view = settlementView(refunded, { ...proof, payer, logs: [refund] });
  assert.equal(view.recipient, trade.seller);
  assert.equal(view.payer, payer);
  assert.throws(() => settlementView(refunded, { ...proof, logs: [refund] }));
});

test('unrelated token, contradictory events, incorrect amount and extra document authority fail closed', () => {
  for (const logs of [[], [release, release], [deferred, release], [release, deferred, deferred],
    [release, log('PayoutDeferred', trade.seller)], [release, log('PayoutDeferred', trade.buyer, [], { ...trade, token: address('6') })],
    [log('Released', trade.buyer, [], { ...trade, amount: '124' })], [{ ...release, address: address('7') }]]) {
    assert.throws(() => settlementView(trade, { ...proof, logs }));
  }
  const command = { type: 'receipt.check', tradeId: trade.id, hash: proof.transactionHash };
  assert.deepEqual(parseLocalnetCommand(command), command);
  assert.throws(() => parseLocalnetCommand({ ...command, data: '0x12345678' }));
  assert.throws(() => parseLocalnetCommand({ ...command, hash: '0x12' }));
});

test('repeat checks agree on the immutable exit and permit shared credit changes only on a later anchor', () => {
  const prior = settlementView(trade, proof);
  for (const change of [
    { transactionHash: '0x' + '1'.repeat(64) }, { blockHash: '0x' + '2'.repeat(64) }, { height: '78' },
    { feeWei: '13' }, { logs: [release] }, { aggregateCredit: '0' }, { anchor: { ...proof.anchor, hash: '0x' + '3'.repeat(64) } },
  ]) assert.throws(() => settlementView(trade, { ...proof, ...change }, prior));
  assert.deepEqual(settlementView(trade, proof, prior), prior);
  const next = { ...proof, aggregateCredit: '0', anchor: { height: '124', hash: '0x' + '4'.repeat(64) } };
  assert.equal(settlementView(trade, next, prior).aggregateCredit, '0');
});
