import test from 'node:test';
import assert from 'node:assert/strict';
import { acknowledgeAndConnect } from '../../../scripts/lib/solana-localnet-manual-risk.mjs';
import { createRecoveryDocument } from '../../../packages/chain-solana/src/recovery.ts';
import { BUYER, makeCluster, SELLER } from '../../../packages/chain-solana/test/lifecycle-support.mjs';
import { account, makeTerms, SYSTEM } from '../../../packages/chain-solana/test/support.mjs';
import { fixture, success, value } from './solana-funding-flow-support.mjs';
import { mounted, nodes, words } from './solana-funding-flow-ui-support.mjs';

const WALLET_RENT = 128 * 6960, SMALL = 500_000;
const shortfall = pair => ({ reason: 'recipient-rent-shortfall', recipient: pair.address,
  shortfallLamports: String(WALLET_RENT - SMALL), rentExemptMinimum: String(WALLET_RENT) });

async function settled(t, { role = 'buyer', state = 1 } = {}) {
  const terms = makeTerms('native', { seller: SELLER.address, buyer: BUYER.address, amountBaseUnits: String(SMALL) });
  const f = await fixture(t, { terms, cluster: makeCluster(terms, { world: { escrow: { state } } }) });
  const document = value(createRecoveryDocument(f.env.trade)), tradeId = document.termsHash;
  success(await f.controller.dispatch({ type: 'recovery.import', text: JSON.stringify(document), role }));
  success(await acknowledgeAndConnect(f.controller, { tradeId }));
  const { world, sent } = f.env.cluster, { sign } = f.env.walletFake.calls;
  return { ...f, sent, sign, trade: () => f.controller.snapshot().trades[0],
    fund: (pair, options) => world.accounts.set(pair.address, account(new Uint8Array(0), SYSTEM, { lamports: WALLET_RENT, ...options })),
    drain: pair => world.accounts.delete(pair.address),
    prepare: (extra = {}) => f.controller.dispatch({ type: 'review.prepare', tradeId, action: 'payout', ...extra }) };
}

test('payout review for an unpayable recipient is refused with exact lamports, an open profile and no prompt', async t => {
  for (const [state, recipient] of [[1, BUYER], [2, SELLER]]) for (const role of ['seller', 'buyer']) {
    const f = await settled(t, { role, state });
    assert.equal(f.trade().payoutRecipientBlock, null, 'nothing is claimed before a payout review');
    const refused = await f.prepare();
    assert.equal(refused.ok, false); assert.equal(refused.code, 'PAYOUT_RECIPIENT_RENT_SHORTFALL');
    assert.equal(refused.snapshot.profileId, f.id, 'a refusal never locks the profile');
    assert.equal(refused.snapshot.review, null);
    assert.deepEqual(refused.snapshot.trades[0].payoutRecipientBlock, shortfall(recipient));
    assert.deepEqual(f.trade().intents, []); assert.equal(f.sign.length, 0); assert.equal(f.sent.length, 0);
    assert.equal(f.trade().canPayout, true, 'the same explicit review stays reachable after the wallet is funded');
    f.fund(recipient);
    const prepared = success(await f.prepare());
    assert.equal(prepared.snapshot.trades[0].payoutRecipientBlock, null);
    success(await f.controller.dispatch({ type: 'review.confirm', reviewId: prepared.snapshot.review.id }));
    assert.equal(f.sign.length, 1); assert.equal(f.sent.length, 1);
  }
});

test('an executable recipient has its own reason, and a refresh retires the observation', async t => {
  const f = await settled(t); f.fund(BUYER, { executable: true });
  const refused = await f.prepare();
  assert.equal(refused.code, 'PAYOUT_RECIPIENT_EXECUTABLE');
  assert.deepEqual(f.trade().payoutRecipientBlock, { reason: 'recipient-executable', recipient: BUYER.address });
  success(await f.controller.dispatch({ type: 'refresh' }));
  assert.equal(f.trade().payoutRecipientBlock, null);
  f.advanceNow(60_000);
  await f.prepare(); assert.equal(f.sign.length, 0); assert.equal(f.sent.length, 0);
  assert.equal(f.trade().payoutRecipientBlock, null, 'a stale escrow read shows no recipient claim');
});

test('a recipient drained between review and confirmation is refused before signing', async t => {
  const f = await settled(t); f.fund(BUYER);
  const review = success(await f.prepare()).snapshot.review; f.drain(BUYER);
  const refused = await f.controller.dispatch({ type: 'review.confirm', reviewId: review.id });
  assert.equal(refused.code, 'PAYOUT_RECIPIENT_RENT_SHORTFALL');
  assert.equal(refused.snapshot.profileId, f.id);
  assert.deepEqual(refused.snapshot.trades[0].payoutRecipientBlock, shortfall(BUYER));
  assert.deepEqual(refused.snapshot.trades[0].intents.map(intent => intent.state), ['cancelled']);
  assert.equal(f.sign.length, 0); assert.equal(f.sent.length, 0);
});

test('an unreadable recipient fails closed without locking the profile or naming a shortfall', async t => {
  const f = await settled(t);
  f.env.cluster.handle = input => { if (input.method === 'getMultipleAccounts') throw Error('offline'); };
  const refused = await f.prepare();
  assert.equal(refused.code, 'UNAVAILABLE'); assert.equal(refused.snapshot.profileId, f.id);
  assert.equal(refused.snapshot.trades[0].payoutRecipientBlock, null);
  assert.equal(f.sign.length, 0); assert.equal(f.sent.length, 0);
});

test('release and refund reviews ignore payout recipients', async t => {
  for (const action of ['release', 'refund']) {
    const f = await settled(t, { role: 'seller', state: 0 });
    if (action === 'refund') f.env.cluster.advance(1, Number(f.env.terms.escrowExpirySeconds) - f.env.cluster.time);
    success(await f.controller.dispatch({ type: 'refresh' }));
    assert.equal(f.trade()[action === 'release' ? 'canRelease' : 'canRefund'], true);
    const review = success(await f.prepare({ action, ...(action === 'release' ? { fiatReceiptConfirmed: true } : {}) })).snapshot.review;
    success(await f.controller.dispatch({ type: 'review.confirm', reviewId: review.id }));
    assert.equal(f.sent.length, 1); assert.equal(f.trade().payoutRecipientBlock, null);
  }
});

test('the trade view names the recipient, the exact shortfall and the minimum balance', async t => {
  const page = await mounted(t), text = () => words(nodes(page.render(), n => n.props['data-payout-recipient-block'])[0]);
  assert.equal(nodes(page.render(), n => n.props['data-payout-recipient-block']).length, 0);
  page.changeTrade({ state: 'released', payoutRecipientBlock: shortfall(BUYER) });
  assert.match(text(), /No payout was sent/);
  for (const part of [BUYER.address, '390880', '890880']) assert.ok(text().includes(part), part);
  page.changeTrade({ payoutRecipientBlock: { reason: 'recipient-executable', recipient: BUYER.address } });
  assert.match(text(), /No payout was sent/); assert.match(text(), /program account/); assert.ok(text().includes(BUYER.address));
  assert.doesNotMatch(text(), /lamports/);
});
