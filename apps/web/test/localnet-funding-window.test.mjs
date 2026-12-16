/**
 * The snapshot's funding gate (canFund, canApprove, canResume) applies the whole G16 funding window with
 * `checkFundingWindow`, the rule `#resume` uses, at the finalized anchor time: chain time before the acceptance
 * deadline and 1800 <= expiry - chain time <= 604800. The spending preflight stays the authority (latest head time and
 * the 120 s D1 margin). Real controllers; in-memory relay and RPC only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_ESCROW_SECONDS, MIN_ESCROW_SECONDS } from '../../../packages/domain/src/trade-terms.ts';
import { PASS, world, negotiate } from './support/localnet-resumption-fixture.mjs';

const view = (owner, id) => owner.snapshot.trades.find(trade => trade.id === id);
// Seconds from the finalized block to expiry, by the fixture's clock model (the snapshot does not expose chain time).
const left = (trade, chain) => BigInt(trade.escrowExpirySeconds) - BigInt(chain.now - chain.lag - chain.finalizedLag);
async function reopen(owner) {
  const profileId = owner.snapshot.profileId;
  await owner.command({ type: 'profile.lock' });
  await owner.command({ type: 'profile.unlock', profileId, passphrase: PASS });
  await owner.command({ type: 'wallet.connect' });
  await owner.command({ type: 'refresh' });
}

test('a seven-day escrow is not offered for funding while the chain head trails the device clock, and opens once it catches up', async t => {
  const w = await world(t), { seller, buyer, chain } = w;
  chain.lag = 1;
  const id = await negotiate(w, { offer: { escrowForSeconds: MAX_ESCROW_SECONDS } });
  await seller.command({ type: 'refresh' });
  assert.equal(left(view(seller, id), chain), BigInt(MAX_ESCROW_SECONDS) + 1n, 'expiry was drafted on the device clock, 1 s ahead of the chain head');
  assert.equal(view(seller, id).chainState, 'absent');
  assert.equal(view(seller, id).peerAcceptance, 'both-verified');
  assert.equal(view(seller, id).canFund, false, 'no funding offer that the spending preflight would refuse');

  // Forced anyway: the spending preflight still refuses at prepare, before any review, signature or send.
  const before = { ...chain.counts };
  const forced = await seller.command({ type: 'review.prepare', action: 'fund', tradeId: id }, false);
  assert.equal(forced.code, 'INTEGRITY_FAILURE');
  assert.equal(seller.snapshot.review, null);
  assert.deepEqual(chain.counts, before);

  // Restored trades on both sides are not offered a resume in the same range, and resume itself refuses.
  for (const owner of [seller, buyer]) {
    await reopen(owner);
    assert.equal(view(owner, id).restored, true);
    assert.equal(view(owner, id).canResume, false);
  }
  assert.equal((await seller.command({ type: 'trade.resume', tradeId: id }, false)).code, 'INVALID_INPUT');

  // The chain head catches up: expiry is exactly the maximum away, which the contract accepts.
  chain.lag = 0;
  for (const owner of [seller, buyer]) await owner.command({ type: 'refresh' });
  assert.equal(left(view(seller, id), chain), BigInt(MAX_ESCROW_SECONDS));
  assert.equal(view(buyer, id).canResume, true);
  assert.equal(view(seller, id).canResume, true);
  await seller.command({ type: 'trade.resume', tradeId: id });
  assert.equal(view(seller, id).canFund, true);
  await seller.command({ type: 'review.prepare', action: 'fund', tradeId: id });
  await seller.command({ type: 'review.confirm', reviewId: seller.snapshot.review.id });
  assert.equal(chain.counts.sends, before.sends + 1);
});

test('the gate judges the window at the finalized anchor time, like resume, not at the newer head', async t => {
  const w = await world(t), { seller, chain } = w;
  const id = await negotiate(w, { offer: { escrowForSeconds: MAX_ESCROW_SECONDS } });
  chain.finalizedLag = 1;
  await seller.command({ type: 'refresh' });
  assert.equal(left(view(seller, id), chain), BigInt(MAX_ESCROW_SECONDS) + 1n);
  assert.equal(view(seller, id).canFund, false, 'stays closed until the finalized block is within the maximum (fail closed)');
  chain.finalizedLag = 0;
  await seller.command({ type: 'refresh' });
  assert.equal(left(view(seller, id), chain), BigInt(MAX_ESCROW_SECONDS));
  assert.equal(view(seller, id).canFund, true);
});

test('an ERC-20 approval is offered only inside the same window', async t => {
  const w = await world(t), { seller, chain } = w;
  const token = w.config.network.assets.find(asset => asset.id === 'test-usd').address;
  chain.lag = 1;
  chain.codes.set(token, '0x6000');
  chain.tokens.set(token.toLowerCase(), { balance: '1000', allowance: '0' });
  const id = await negotiate(w, { ad: { assetId: 'test-usd' }, offer: { escrowForSeconds: MAX_ESCROW_SECONDS } });
  await seller.command({ type: 'refresh' });
  assert.equal(view(seller, id).tokenReadError, false);
  assert.equal(view(seller, id).approval?.nextAmountBaseUnits, '1000');
  assert.equal(view(seller, id).canApprove, false);
  chain.lag = 0;
  await seller.command({ type: 'refresh' });
  assert.equal(view(seller, id).canApprove, true);
  assert.equal(view(seller, id).canFund, false, 'no allowance yet');
});

test('the acceptance deadline closes the resume gate at the same second as resume', async t => {
  const w = await world(t), { seller, chain } = w;
  const id = await negotiate(w);
  await reopen(seller);
  chain.now = Number(view(seller, id).acceptBeforeSeconds) - 1;
  await seller.command({ type: 'refresh' });
  assert.ok(left(view(seller, id), chain) >= BigInt(MIN_ESCROW_SECONDS), 'escrow duration is not the binding limit here');
  assert.equal(view(seller, id).canResume, true);
  chain.now += 1;
  await seller.command({ type: 'refresh' });
  assert.equal(view(seller, id).canResume, false);
  assert.equal((await seller.command({ type: 'trade.resume', tradeId: id }, false)).code, 'EXPIRED');
});

test('the minimum escrow duration still closes the funding gate at the same second as before', async t => {
  const w = await world(t), { seller, chain } = w;
  const id = await negotiate(w, { offer: { acceptForSeconds: 1800, escrowForSeconds: 2100 } });
  chain.now += 2100 - MIN_ESCROW_SECONDS;
  await seller.command({ type: 'refresh' });
  assert.equal(left(view(seller, id), chain), BigInt(MIN_ESCROW_SECONDS));
  assert.equal(view(seller, id).canFund, true);
  chain.now += 1;
  await seller.command({ type: 'refresh' });
  assert.equal(left(view(seller, id), chain), BigInt(MIN_ESCROW_SECONDS) - 1n);
  assert.equal(view(seller, id).canFund, false);
});
