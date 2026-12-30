import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyLocalnetFundState } from '../src/localnet/fund-state.ts';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { PASS, negotiate, until, world } from './support/localnet-resumption-fixture.mjs';

const word = value => BigInt(value).toString(16).padStart(64, '0');
/** Real encrypted controllers over the fixture RPC, with a chain head that can move. */
async function cancelledRelease(t) {
  const w = await world(t), { seller, chain } = w, tradeId = await negotiate(w), [own] = seller.snapshot.trades;
  const request = seller.external.request, tip = { block: 16 };
  const hash = height => `0x${BigInt(height).toString(16).padStart(64, 'c')}`;
  seller.external.request = async args => {
    if (args.method === 'eth_blockNumber') return `0x${tip.block.toString(16)}`;
    if (args.method !== 'eth_getBlockByNumber' || args.params[0] === '0x0') return request(args);
    const height = /^0x/.test(args.params[0]) ? Number(args.params[0]) : tip.block;
    if (height > tip.block) return null;
    return { number: `0x${height.toString(16)}`, hash: hash(height), timestamp: `0x${(chain.now - (tip.block - height)).toString(16)}`, transactions: [] };
  };
  chain.escrows.set(tradeId, '0x' + [own.seller, own.escrowExpirySeconds, 1, own.buyer, 0, own.amountBaseUnits].map(word).join(''));
  await seller.command({ type: 'refresh' });
  const release = { type: 'review.prepare', action: 'release', tradeId, fiatReceiptConfirmed: true };
  await seller.command(release); await seller.command({ type: 'review.cancel' });
  const { profileId } = seller.snapshot;
  const reopen = async () => {
    await seller.command({ type: 'profile.lock' }); await seller.command({ type: 'profile.unlock', profileId, passphrase: PASS });
    await seller.command({ type: 'wallet.connect' });
  };
  return { ...w, tradeId, release, reopen, tip, profileId, view: () => seller.snapshot.trades[0] };
}

const records = store => JSON.stringify([...store.rows.values()]);

test('a held nonce refuses the prepare by name, writes nothing and leaves the profile and its other data open', async t => {
  const { seller, chain, release, reopen, view, profileId } = await cancelledRelease(t);
  await reopen();
  await seller.command({ type: 'refresh' });
  const before = records(seller.store), saved = JSON.stringify(view().intents);
  const refused = await seller.command(release, false);
  assert.equal(refused.code, 'NONCE_HELD');
  assert.equal(seller.snapshot.profileId, profileId, 'the session stays open'); assert.ok(seller.snapshot.wallet); assert.equal(seller.snapshot.review, null);
  assert.deepEqual(records(seller.store), before, 'nothing was written'); assert.equal(JSON.stringify(view().intents), saved);
  assert.equal(chain.counts.sends, 0);
  // Asking again changes nothing: the hold itself is untouched.
  assert.equal((await seller.command(release, false)).code, 'NONCE_HELD'); assert.equal(chain.counts.sends, 0);
});

test('the hold note names the block at which the hold can end, two refreshes from there reopen the exit, and the reopened exit reuses the held nonce', async t => {
  const { seller, chain, release, reopen, tip, view } = await cancelledRelease(t);
  assert.equal(view().intents[0].holdUntilBlock, undefined, 'a cancellation proven in this session holds nothing');
  await reopen();
  assert.equal(view().intents[0].holdUntilBlock, '28'); assert.equal(view().intents[0].latestBlock, '16');
  tip.block = 27; await seller.command({ type: 'refresh' });
  assert.equal(view().canRelease, false); assert.equal(view().intents[0].holdUntilBlock, '28');
  const fund = classifyLocalnetFundState(view(), [], view().chainObservedAtMs);
  assert.match(fund.summary, /not verified/); assert.doesNotMatch(fund.summary, /broadcast/, 'a preparation that was never marked was never sent');
  assert.equal((await seller.command(release, false)).code, 'NONCE_HELD');
  // The first read at that block replaces the saved label, and only a second one proves the new label.
  tip.block = 28; await seller.command({ type: 'refresh' });
  assert.equal(view().canRelease, false); assert.equal(view().intents[0].state, 'expired'); assert.equal(view().intents[0].unsettled, true);
  await seller.command({ type: 'refresh' });
  assert.equal(view().canRelease, true); assert.equal(view().intents[0].holdUntilBlock, undefined);
  await seller.command(release);
  await seller.command({ type: 'review.confirm', reviewId: seller.snapshot.review.id });
  assert.equal(chain.counts.sends, 1);
  assert.equal(seller.external.calls.find(call => call.method === 'eth_sendTransaction').params[0].nonce, '0x0');
});

test('a vault that changed underneath a held prepare still locks the profile', async t => {
  const { seller, release, reopen } = await cancelledRelease(t);
  await reopen();
  const get = seller.store.get; let armed = false;
  // Another tab commits after the command's own freshness check, while the chain is read for the preparation.
  const request = seller.external.request;
  seller.external.request = async args => { if (args.method === 'eth_getTransactionCount') armed = true; return request(args); };
  seller.store.get = async id => { const row = await get(id); return armed && row ? { ...row, revision: row.revision + 1 } : row; };
  const result = await seller.command(release, false);
  assert.ok(['CONFLICT', 'LOCKED'].includes(result.code), result.code); assert.equal(seller.snapshot.profileId, null);
});

/** Two trades of the same seller. */
async function two(w) {
  const { seller, buyer } = w, first = await negotiate(w), priorAd = buyer.snapshot.ads[0].key;
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '2000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 2);
  await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads.find(ad => ad.key !== priorAd).key });
  await until(() => seller.snapshot.sessions.length === 2);
  const sessionId = seller.snapshot.sessions.find(s => s.state === 'taken').id;
  await seller.command({ type: 'session.select', sessionId });
  await seller.command({ type: 'review.prepare', action: 'offer', sessionId, fiatMinorUnits: '2000', fiatScale: 2, paymentInstructions: 'Synthetic' });
  await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'));
  return { first, second: seller.snapshot.trades.find(trade => trade.id !== first).id };
}

test('a nonce held by one trade refuses the exit of another without locking either away', async t => {
  const w = await world(t), { seller, chain } = w, { first, second } = await two(w), { profileId } = seller.snapshot;
  for (const trade of seller.snapshot.trades) chain.escrows.set(trade.id,
    '0x' + [trade.seller, trade.escrowExpirySeconds, 1, trade.buyer, 0, trade.amountBaseUnits].map(word).join(''));
  await seller.command({ type: 'refresh' });
  const release = tradeId => ({ type: 'review.prepare', action: 'release', tradeId, fiatReceiptConfirmed: true });
  await seller.command(release(first)); await seller.command({ type: 'review.cancel' });
  await seller.command({ type: 'profile.lock' }); await seller.command({ type: 'profile.unlock', profileId, passphrase: PASS });
  await seller.command({ type: 'wallet.connect' });
  assert.equal((await seller.command(release(second), false)).code, 'NONCE_HELD');
  assert.equal(seller.snapshot.profileId, profileId); assert.equal(seller.snapshot.trades.length, 2); assert.equal(chain.counts.sends, 0);
});
