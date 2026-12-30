import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { negotiate, until, world } from './support/localnet-resumption-fixture.mjs';

// Real encrypted controllers over the in-memory relay/RPC fixture. One transaction record is made unreadable at the RPC.
const word = value => BigInt(value).toString(16).padStart(64, '0');
const fund = (chain, trade) => chain.escrows.set(trade.id,
  '0x' + [trade.seller, trade.escrowExpirySeconds, 1, trade.buyer, 0, trade.amountBaseUnits].map(word).join(''));
async function secondTrade({ seller, buyer }) {
  const priorAd = buyer.snapshot.ads[0].key;
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '2000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 2);
  await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads.find(ad => ad.key !== priorAd).key });
  await until(() => seller.snapshot.sessions.length === 2);
  const sessionId = seller.snapshot.sessions.find(session => session.state === 'taken').id;
  await seller.command({ type: 'session.select', sessionId });
  await seller.command({ type: 'review.prepare', action: 'offer', sessionId, fiatMinorUnits: '2000', fiatScale: 2, paymentInstructions: 'Synthetic' });
  await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'));
}
/** Two funded trades; the release of the first was sent and its record can no longer be reconciled while `fault.on`. */
async function uncertain(t, fault) {
  const w = await world(t), { seller, chain } = w, first = await negotiate(w); await secondTrade(w);
  for (const trade of seller.snapshot.trades) fund(chain, trade);
  const request = seller.external.request; let nonce = '0x0';
  seller.external.request = async args => {
    if (args.method === 'eth_getTransactionCount') return args.params[1] === 'pending' ? nonce : '0x0';
    if (fault.on && args.method === 'eth_getTransactionReceipt') return fault.reply(args.params[0]);
    return request(args);
  };
  await seller.command({ type: 'refresh' });
  await seller.command({ type: 'review.prepare', action: 'release', tradeId: first, fiatReceiptConfirmed: true });
  await seller.command({ type: 'review.confirm', reviewId: seller.snapshot.review.id });
  nonce = '0x1'; fault.on = true;
  const view = id => seller.snapshot.trades.find(trade => trade.id === id);
  return { ...w, first, second: seller.snapshot.trades.find(trade => trade.id !== first).id, view };
}

for (const [name, reply] of [['contradictory', hash => ({ transactionHash: hash, blockNumber: 'not a number' })],
  ['unavailable', () => { throw new Error('synthetic outage'); }]])
  test(`a ${name} record of one trade leaves the other trade observed and releasable`, { timeout: 60_000 }, async t => {
    const fault = { on: false, reply }, w = await uncertain(t, fault), { seller, chain, first, second, view } = w;
    const result = await seller.command({ type: 'refresh' });
    assert.equal(result.snapshot.error, null);
    assert.equal(view(second).chainFresh, true); assert.equal(view(second).canRelease, true); assert.equal(view(second).recoveryUnresolved, undefined);
    assert.equal(view(first).recoveryUnresolved, true); assert.equal(view(first).chainState, 'funded');
    for (const gate of ['canFund', 'canApprove', 'canRelease', 'canRefund', 'canWithdraw', 'canArchive', 'canCheckPayment', 'canResume']) assert.equal(view(first)[gate], false, gate);
    const sends = chain.counts.sends;
    await seller.command({ type: 'review.prepare', action: 'release', tradeId: second, fiatReceiptConfirmed: true });
    await seller.command({ type: 'review.confirm', reviewId: seller.snapshot.review.id });
    assert.equal(chain.counts.sends, sends + 1);
    // The unreadable record itself is neither relabelled nor resent, and it still blocks a second attempt of its own trade.
    assert.equal(view(first).intents.length, 1); assert.ok(!['failed', 'expired', 'replaced', 'finalized'].includes(view(first).intents[0].state));
    const again = await seller.command({ type: 'review.prepare', action: 'release', tradeId: first, fiatReceiptConfirmed: true }, false);
    assert.equal(again.code, 'RECOVERY_SELECTION_REQUIRED'); assert.notEqual(seller.snapshot.profileId, null, 'the refusal locks nothing'); assert.equal(chain.counts.sends, sends + 1);
  });

test('the unresolved status ends with the first refresh that can read the record again', async t => {
  const fault = { on: false, reply: () => ({}) }, { seller, first, view } = await uncertain(t, fault);
  await seller.command({ type: 'refresh' }); assert.equal(view(first).recoveryUnresolved, true);
  fault.on = false;
  await seller.command({ type: 'refresh' }); assert.equal(view(first).recoveryUnresolved, undefined);
});

test('a wallet change, a wrong chain or a lock during one reconciliation still stops the whole refresh', async t => {
  const fault = { on: false, reply: () => ({}) }, w = await uncertain(t, fault), { seller, chain } = w;
  chain.chainId = '0x1';
  assert.equal((await seller.command({ type: 'refresh' }, false)).ok, false);
  chain.chainId = '0x7a69';
  fault.reply = () => { seller.external.emit('accountsChanged', []); return {}; };
  assert.equal((await seller.command({ type: 'refresh' }, false)).ok, false);
  fault.reply = () => { void seller.controller.dispatch({ type: 'profile.lock' }); return {}; };
  const locked = await seller.command({ type: 'refresh' }, false);
  assert.equal(locked.code, 'LOCKED'); assert.deepEqual(seller.snapshot.trades, []);
});
