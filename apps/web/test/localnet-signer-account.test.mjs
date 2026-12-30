import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { negotiate, until, world } from './support/localnet-resumption-fixture.mjs';

// Real encrypted controllers over the in-memory relay/RPC fixture. Account code comes from the fixture RPC.
const word = value => BigInt(value).toString(16).padStart(64, '0');
const DELEGATED = '0xef0100' + 'ab'.repeat(20);
const CASES = [['a delegated account', DELEGATED, 'SIGNER_DELEGATED'], ['a contract account', '0x6080', 'SIGNER_CONTRACT'],
  ['an incomplete delegation', '0xef0100ab', 'SIGNER_CONTRACT'], ['a malformed answer', 'none', 'SIGNER_CHECK_UNAVAILABLE'], ['no answer', null, 'SIGNER_CHECK_UNAVAILABLE']];
function accountCode({ seller, addresses }) {
  const request = seller.external.request, state = { code: undefined };
  seller.external.request = async args => {
    if (args.method !== 'eth_getCode' || args.params[0] !== addresses[0] || state.code === undefined) return request(args);
    if (state.code === null) throw new Error('synthetic outage');
    return state.code;
  };
  return state;
}
async function taken(t) {
  const w = await world(t), { seller, buyer } = w;
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 1);
  await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads[0].key });
  await until(() => seller.snapshot.sessions.length === 1);
  const sessionId = seller.snapshot.sessions[0].id;
  await seller.command({ type: 'session.select', sessionId });
  return { ...w, offer: { type: 'review.prepare', action: 'offer', sessionId, fiatMinorUnits: '1000', fiatScale: 2, paymentInstructions: 'Synthetic' } };
}

test('unsupported signer accounts are refused with their reason before any signature request', async t => {
  const w = await taken(t), { seller, chain, offer } = w, account = accountCode(w);
  for (const [label, code, reason] of CASES) {
    account.code = code;
    assert.equal((await seller.command(offer, false)).code, reason, label); assert.equal(seller.snapshot.review, null);
    // The account can also change after the review opened.
    account.code = undefined; await seller.command(offer); account.code = code;
    assert.equal((await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'), false)).code, reason, label);
  }
  assert.equal(chain.counts.signatures, 0); assert.equal(seller.snapshot.trades.length, 0);
  account.code = undefined; await seller.command(offer); await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'));
  assert.equal(chain.counts.signatures, 2);
});

for (const [label, code] of CASES) for (const action of ['release', 'refund'])
  test(`${label} still reaches the ${action} of an existing escrow`, async t => {
    const w = await world(t), { seller, chain } = w, tradeId = await negotiate(w), [trade] = seller.snapshot.trades;
    chain.escrows.set(tradeId, '0x' + [trade.seller, trade.escrowExpirySeconds, 1, trade.buyer, 0, trade.amountBaseUnits].map(word).join(''));
    if (action === 'refund') chain.now = Number(trade.escrowExpirySeconds);
    accountCode(w).code = code;
    await seller.command({ type: 'refresh' });
    await seller.command({ type: 'review.prepare', action, tradeId, ...(action === 'release' ? { fiatReceiptConfirmed: true } : {}) });
    await seller.command({ type: 'review.confirm', reviewId: seller.snapshot.review.id });
    assert.equal(chain.counts.sends, 1);
  });
