import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SettlementReceipt } from '../src/localnet/SettlementReceipt.tsx';
import { buildPendingWithdrawals } from '../../../packages/wallet/localnet.ts';
import { world, negotiate } from './support/localnet-resumption-fixture.mjs';

const ZERO = `0x${'0'.repeat(40)}`, word = value => BigInt(value).toString(16).padStart(64, '0');
/** Escrow storage as getTrade returns it. Status: 1 funded, 2 released, 3 refunded. */
const escrow = (trade, status) => '0x' + [trade.seller, trade.escrowExpirySeconds, status, trade.buyer, 0, trade.amountBaseUnits].map(word).join('');
const byId = (party, id) => party.snapshot.trades.find(trade => trade.id === id);
const selector = buildPendingWithdrawals(`0x${'5'.repeat(40)}`, `0x${'3'.repeat(40)}`, ZERO).data.slice(0, 10);
/** Answers the credit getter of one party's node and records the exact calls. */
function creditNode(party, answer) {
  const calls = [], request = party.external.request, node = { calls, answer };
  party.external.request = async input => {
    if (input.method !== 'eth_call' || !input.params[0].data.startsWith(selector)) return request(input);
    calls.push(input.params[0]); return node.answer(input);
  };
  return node;
}
const render = trade => renderToStaticMarkup(createElement(SettlementReceipt, { trade, busy: false, check: () => {} }));

test('both roles see the recipient credit of a settled trade without any transaction hash', async t => {
  for (const [status, state, holder] of [[2, 'released', 'buyer'], [3, 'refunded', 'seller']]) {
    const w = await world(t), id = await negotiate(w), trade = byId(w.seller, id), before = { ...w.chain.counts };
    w.chain.escrows.set(id, escrow(trade, status));
    for (const party of [w.seller, w.buyer]) {
      const node = creditNode(party, () => `0x${word(1500)}`);
      await party.command({ type: 'refresh' });
      const view = byId(party, id);
      assert.equal(view.chainState, state); assert.equal(view.settlement, null);
      assert.deepEqual(view.intents, []);
      assert.deepEqual(view.recipientCredit, { recipient: trade[holder], assetId: 'native', amountBaseUnits: '1500', observedBlock: '16' });
      assert.deepEqual(node.calls.map(call => call.data), [buildPendingWithdrawals(node.calls[0].to, trade[holder], ZERO).data]);
      const html = render(view);
      assert.match(html, /data-testid="recipient-credit"/); assert.match(html, /1500 base units · native at finalized block 16/);
      assert.match(html, new RegExp(trade[holder])); assert.match(html, /across all trades in this asset, not this trade/);
      assert.match(html, /shared balance cannot tell you whether this payout has been withdrawn/);
      assert.match(html, /CANONICAL-EVM\.md/); assert.match(html, /prepare-withdraw/);
    }
    assert.deepEqual(w.chain.counts, before, 'the credit read opens no wallet prompt');
  }
});

test('an unsettled trade has no credit and asks for none', async t => {
  const w = await world(t), id = await negotiate(w), node = creditNode(w.seller, () => `0x${word(7)}`);
  await w.seller.command({ type: 'refresh' });
  assert.equal(byId(w.seller, id).recipientCredit, null);
  w.chain.escrows.set(id, escrow(byId(w.seller, id), 1));
  await w.seller.command({ type: 'refresh' });
  assert.equal(byId(w.seller, id).chainState, 'funded'); assert.equal(byId(w.seller, id).recipientCredit, null);
  assert.equal(node.calls.length, 0);
});

test('a failed, malformed or outdated credit read is unavailable, never zero, and keeps the settled state', async t => {
  const w = await world(t), id = await negotiate(w), { buyer } = w;
  w.chain.escrows.set(id, escrow(byId(buyer, id), 2));
  const node = creditNode(buyer, () => { throw new Error('refused'); });
  const check = async expected => {
    await buyer.command({ type: 'refresh' });
    assert.equal(byId(buyer, id).chainState, 'released'); assert.equal(byId(buyer, id).chainFresh, true);
    assert.deepEqual(byId(buyer, id).recipientCredit, expected);
  };
  await check('unavailable');
  for (const answer of ['0x', `0x${word(0)}${word(0)}`, null]) { node.answer = () => answer; await check('unavailable'); }
  const html = render(byId(buyer, id));
  assert.match(html, /could not be read\. It is unknown, not zero/); assert.doesNotMatch(html, /data-testid="recipient-credit"|\b0 base units/);

  node.answer = () => `0x${word(0)}`;
  const zero = { recipient: byId(buyer, id).buyer, assetId: 'native', amountBaseUnits: '0', observedBlock: '16' };
  await check(zero);
  assert.match(render(byId(buyer, id)), /Zero does not prove that a payout arrived/);
  assert.doesNotMatch(render(byId(buyer, id)), /prepare-withdraw/);

  // A lagging node answers the credit from a finalized block before the one that showed the settlement.
  const request = buyer.external.request;
  let settled = false;
  buyer.external.request = async input => {
    if (input.method === 'eth_call' && input.params[0].data.slice(10) === id) settled = true;
    const output = await request(input);
    return settled && input.method === 'eth_getBlockByNumber' && ['finalized', '0xf'].includes(input.params[0])
      ? { ...output, number: '0xf', hash: `0x${'11'.repeat(32)}` } : output;
  };
  const before = node.calls.length;
  await check('unavailable');
  assert.equal(node.calls.length, before + 1, 'the older block did answer');
  buyer.external.request = request;
  await check(zero);
});
