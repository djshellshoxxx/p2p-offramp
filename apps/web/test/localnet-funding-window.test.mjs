/**
 * The snapshot's funding gate (canFund, canApprove, canResume) applies the whole G16 funding window, the same
 * `checkFundingWindow` rule that resume and the spending preflight enforce: chain time before the acceptance deadline
 * and 1800 <= expiry - chain time <= 604800. Real controllers; in-memory relay and RPC only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_ESCROW_SECONDS, MIN_ESCROW_SECONDS } from '../../../packages/domain/src/trade-terms.ts';
import { PASS, world, negotiate } from './support/localnet-resumption-fixture.mjs';

const view = (owner, id) => owner.snapshot.trades.find(trade => trade.id === id);
const left = (trade, chain) => BigInt(trade.escrowExpirySeconds) - BigInt(chain.now - chain.lag);

test('a seven-day escrow is not offered for funding while the chain head trails the device clock, and opens once it catches up', async t => {
  const w = await world(t), { seller, chain } = w;
  chain.lag = 1;
  const id = await negotiate(w, { offer: { escrowForSeconds: MAX_ESCROW_SECONDS } });
  await seller.command({ type: 'refresh' });
  assert.equal(left(view(seller, id), chain), BigInt(MAX_ESCROW_SECONDS) + 1n, 'chain time puts expiry 1 s beyond the contract maximum');
  assert.equal(view(seller, id).chainState, 'absent');
  assert.equal(view(seller, id).peerAcceptance, 'both-verified');
  assert.equal(view(seller, id).canFund, false, 'no funding offer that the spending preflight would refuse');

  // Forced anyway: the spending preflight still refuses at prepare, before any review, signature or send.
  const before = { ...chain.counts };
  const forced = await seller.command({ type: 'review.prepare', action: 'fund', tradeId: id }, false);
  assert.equal(forced.code, 'INTEGRITY_FAILURE');
  assert.equal(seller.snapshot.review, null);
  assert.deepEqual(chain.counts, before);

  // A restored trade is not offered a resume in the same range, and resume itself refuses.
  const profileId = seller.snapshot.profileId;
  await seller.command({ type: 'profile.lock' });
  await seller.command({ type: 'profile.unlock', profileId, passphrase: PASS });
  await seller.command({ type: 'wallet.connect' });
  await seller.command({ type: 'refresh' });
  assert.equal(view(seller, id).restored, true);
  assert.equal(view(seller, id).canResume, false);
  await seller.command({ type: 'trade.resume', tradeId: id }, false);

  // The chain head catches up: expiry is exactly the maximum away, which the contract accepts.
  chain.lag = 0;
  await seller.command({ type: 'refresh' });
  assert.equal(left(view(seller, id), chain), BigInt(MAX_ESCROW_SECONDS));
  assert.equal(view(seller, id).canResume, true);
  await seller.command({ type: 'trade.resume', tradeId: id });
  assert.equal(view(seller, id).canFund, true);
  await seller.command({ type: 'review.prepare', action: 'fund', tradeId: id });
  await seller.command({ type: 'review.confirm', reviewId: seller.snapshot.review.id });
  assert.equal(chain.counts.sends, before.sends + 1);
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
