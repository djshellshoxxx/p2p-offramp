import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { PASS, memoryStore, negotiate, until, world } from './support/localnet-resumption-fixture.mjs';

// Real encrypted controllers over the in-memory relay/RPC fixture. The controller's monotonic clock can jump on its own, so what
// stops a late prompt here is the controller and not the document bridge, which keeps its own copy of the deadline.
const word = value => BigInt(value).toString(16).padStart(64, '0');
const PROMPTS = ['eth_sendTransaction', 'eth_signTypedData_v4'];
async function clocked(t) {
  const w = await world(t); w.seller.close();
  const clock = { skipped: 0 }, prompts = [];
  const seller = await w.party(0, memoryStore(), { monotonicNow: () => performance.now() + clock.skipped });
  const request = seller.external.request;
  seller.external.request = async args => { if (PROMPTS.includes(args.method)) prompts.push(args); return request(args); };
  await seller.command({ type: 'profile.create', passphrase: PASS });
  await seller.command({ type: 'wallet.connect' });
  return { ...w, seller, clock, prompts };
}
async function reviewedRelease(t) {
  const w = await clocked(t), { seller, chain, prompts } = w, tradeId = await negotiate(w), [trade] = seller.snapshot.trades;
  chain.escrows.set(tradeId, '0x' + [trade.seller, trade.escrowExpirySeconds, 1, trade.buyer, 0, trade.amountBaseUnits].map(word).join(''));
  await seller.command({ type: 'refresh' });
  await seller.command({ type: 'review.prepare', action: 'release', tradeId, fiatReceiptConfirmed: true });
  prompts.length = 0;
  return { ...w, tradeId, reviewId: seller.snapshot.review.id };
}
/** Run `act` once, at the first `method` request made after this call. */
function at(chain, method, act, skip = 0) { chain.hold = request => { if (request.method === method && skip-- <= 0) { chain.hold = null; act(); } }; }

test('a review that expires before the send marker is cancelled, and the wallet is never asked', async t => {
  const { seller, chain, clock, prompts, reviewId, tradeId } = await reviewedRelease(t);
  at(chain, 'eth_accounts', () => { clock.skipped = 30_000; });
  const result = await seller.command({ type: 'review.confirm', reviewId }, false);
  assert.equal(result.code, 'REVIEW_EXPIRED'); assert.equal(prompts.length, 0);
  assert.deepEqual(result.snapshot.trades[0].intents.map(intent => intent.state), ['failed'], 'nothing was marked as sent');
  // The cancelled preparation leaves the exit open.
  await seller.command({ type: 'refresh' });
  await seller.command({ type: 'review.prepare', action: 'release', tradeId, fiatReceiptConfirmed: true });
  await seller.command({ type: 'review.confirm', reviewId: seller.snapshot.review.id });
  assert.equal(prompts.length, 1);
});

test('a review that expires while the send marker is written sends nothing and keeps the marker', async t => {
  const { seller, chain, clock, prompts, reviewId } = await reviewedRelease(t), swap = seller.store.compareAndSwap;
  seller.store.compareAndSwap = async (...args) => { clock.skipped = 30_000; return swap(...args); };
  assert.ok(chain);
  const result = await seller.command({ type: 'review.confirm', reviewId }, false);
  assert.equal(result.code, 'BROADCAST_UNKNOWN'); assert.equal(prompts.length, 0);
  assert.deepEqual(result.snapshot.trades[0].intents.map(intent => intent.state), ['broadcast-unknown']);
});

test('no second signature is requested after the review expired behind the first prompt', async t => {
  const w = await clocked(t), { seller, buyer, chain, clock, prompts } = w;
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 1);
  await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads[0].key });
  await until(() => seller.snapshot.sessions.length === 1);
  const sessionId = seller.snapshot.sessions[0].id;
  await seller.command({ type: 'session.select', sessionId });
  const prepare = () => seller.command({ type: 'review.prepare', action: 'offer', sessionId, fiatMinorUnits: '1000', fiatScale: 2, paymentInstructions: 'Synthetic' });
  await prepare(); prompts.length = 0;
  at(chain, 'eth_signTypedData_v4', () => { clock.skipped += 30_000; });
  assert.equal((await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'), false)).code, 'REVIEW_EXPIRED');
  assert.equal(prompts.length, 1); assert.equal(seller.snapshot.trades.length, 0);
  // Expiry during the second prompt's own preflight, seen by the document bridge, reads as an expiry too.
  await prepare(); prompts.length = 0;
  let accounts = 0;
  chain.hold = ({ method }) => { if (method === 'eth_accounts' && prompts.length === 1 && ++accounts === 2) { chain.hold = null; clock.skipped += 30_000; } };
  assert.equal((await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'), false)).code, 'REVIEW_EXPIRED');
  assert.equal(prompts.length, 1);
});
