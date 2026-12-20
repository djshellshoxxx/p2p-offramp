import test from 'node:test';
import assert from 'node:assert/strict';
import { FUNCTION_SIGNATURES, selectorOf } from '../../../packages/wallet/localnet.ts';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { parseLocalnetCommand } from '../src/localnet/validation.ts';
import { paymentRemainingMs } from '../src/localnet/payment.ts';
import { localnetTradeStatus } from '../src/localnet/trade-status.ts';
import { world, negotiate, PASS } from './support/localnet-resumption-fixture.mjs';

const secret = 'Synthetic confidential payment instructions';
const check = tradeId => ({ type: 'payment.check', tradeId });
const hex = value => '0x' + value.toString(16);
const header = (height, timestamp) => ({ number: hex(height), hash: '0x' + height.toString(16).padStart(64, '0'), timestamp: hex(timestamp) });
const tradeBytes = (trade, state = 1, amount = trade.amountBaseUnits) => '0x' +
  [trade.seller, trade.escrowExpirySeconds, state, trade.buyer, 0, amount].map(value => BigInt(value).toString(16).padStart(64, '0')).join('');

// Each check uses the real native adapter and chain reader. Only EIP-1193 responses are simulated here.
function fundedRpc({ buyer, chain }) {
  const trade = buyer.snapshot.trades[0], prior = buyer.external.request;
  const rpc = { finalized: header(17, chain.now), latest: header(18, chain.now), finalizedState: tradeBytes(trade), latestState: tradeBytes(trade),
    terms: '0x' + trade.id, onRead: null, finalizedReads: 0 };
  buyer.external.request = async request => {
    const { method, params = [] } = request;
    await rpc.onRead?.(request);
    if (method === 'eth_getBlockByNumber' && params[0] !== '0x0') {
      if (params[0] === 'finalized') rpc.finalizedReads++;
      return params[0] === 'latest' || params[0] === rpc.latest.number ? rpc.latest : rpc.finalized;
    }
    if (method === 'eth_call') {
      const [{ data }, anchor] = params;
      if (data.startsWith('0x' + selectorOf(FUNCTION_SIGNATURES.tradeIdOf))) return rpc.terms;
      assert.equal(data.slice(10), trade.id);
      assert.equal(anchor.requireCanonical, true);
      return anchor.blockHash === rpc.latest.hash ? rpc.latestState : rpc.finalizedState;
    }
    return prior.call(buyer.external, request);
  };
  return rpc;
}
async function funded(t) {
  const w = await world(t), id = await negotiate(w), rpc = fundedRpc(w);
  await w.buyer.command({ type: 'refresh' });
  assert.equal(w.buyer.snapshot.trades[0].canCheckPayment, true);
  return { ...w, rpc, id, expiry: Number(w.buyer.snapshot.trades[0].escrowExpirySeconds) };
}
async function denied(owner, id) {
  const result = await owner.command(check(id), false);
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(result.snapshot.trades[0]?.payment ?? null, null);
  return result.code;
}
async function reopen(owner) {
  const profileId = owner.snapshot.profileId;
  await owner.command({ type: 'profile.lock' });
  await owner.command({ type: 'profile.unlock', profileId, passphrase: PASS });
  await owner.command({ type: 'wallet.connect' });
}

test('only an explicit buyer check reveals the test instructions once, for strictly less than 30 seconds', async t => {
  const w = await world(t), { buyer, seller, chain } = w, id = await negotiate(w);
  assert.deepEqual(parseLocalnetCommand(check(id)), check(id));
  for (const extra of [{ payment: {} }, { termsHash: id }, { finalizedAnchor: 'synthetic' }, { remainingSeconds: '9999' }])
    assert.throws(() => parseLocalnetCommand({ ...check(id), ...extra }));
  assert.equal(JSON.stringify(buyer.snapshot).includes(secret), false);
  assert.equal(JSON.stringify(seller.snapshot).includes(secret), false);
  await denied(buyer, id);
  const before = { ...chain.counts };
  fundedRpc(w); await buyer.command({ type: 'refresh' });
  await denied(seller, id);
  assert.equal(buyer.snapshot.trades[0].payment, null);
  const { snapshot } = await buyer.command(check(id)), trade = snapshot.trades[0], { payment } = trade;
  assert.equal(payment.instructions, secret); assert.equal(payment.termsHash, id);
  assert.equal(buyer.snapshot.trades[0].payment, null);
  for (const [age, allowed] of [[-1, false], [0, true], [29999, true], [30000, false], [31000, false]]) {
    const view = localnetTradeStatus(trade, snapshot.sessions, chain.now * 1000, payment.monotonicStartedAtMs + age);
    assert.equal(view.paymentGuidance, allowed ? 'follow-agreed-instructions' : 'do-not-pay');
    assert.equal(view.nextAction === 'pay-with-agreed-instructions', allowed);
  }
  assert.equal(paymentRemainingMs(payment, payment.startedAtMs - 1, payment.monotonicStartedAtMs), 0);
  assert.equal(paymentRemainingMs(payment, payment.startedAtMs + 30000, payment.monotonicStartedAtMs), 0);
  assert.equal(paymentRemainingMs(payment, payment.startedAtMs, NaN), 0);
  assert.equal((await buyer.command({ type: 'refresh' })).snapshot.trades[0].payment, null);
  assert.deepEqual(chain.counts, before);
});

test('latest settlement, wrong terms or principal, provider failure, conflicting finality and a changed buyer all veto display', async t => {
  const { rpc, buyer, chain, addresses, id } = await funded(t);
  const trade = buyer.snapshot.trades[0], before = { ...chain.counts };
  for (const patch of [{ latestState: tradeBytes(trade, 2) }, { finalizedState: '0x' + '0'.repeat(384) },
    { finalizedState: tradeBytes(trade, 1, '1001') }, { latestState: tradeBytes(trade, 1, '999') }, { terms: '0x' + 'ab'.repeat(32) },
    { onRead({ method }) { if (method === 'eth_call') throw new Error('provider-private'); } }]) {
    const previous = { ...rpc }; Object.assign(rpc, patch);
    await denied(buyer, id);
    Object.assign(rpc, previous);
  }
  buyer.external.state.account = addresses[0];
  assert.equal(await denied(buyer, id), 'UNAUTHORIZED');
  buyer.external.state.account = addresses[1];
  rpc.finalizedReads = 0;
  rpc.onRead = ({ method, params }) => {
    if (method === 'eth_getBlockByNumber' && params[0] === 'finalized' && rpc.finalizedReads === 1)
      rpc.finalized = { ...rpc.finalized, hash: '0x' + 'ef'.repeat(32) };
  };
  assert.equal(await denied(buyer, id), 'PAYMENT_UNVERIFIED');
  assert.equal(buyer.snapshot.trades[0].canCheckPayment, false);
  assert.deepEqual(chain.counts, before);
});

test('protocol and display cutoffs both bind the latest clock, including the shorter display at exactly 1800 seconds', async t => {
  const { rpc, buyer, id, expiry, chain } = await funded(t);
  for (const remaining of [900, 901, 1799]) {
    rpc.latest = header(18, expiry - remaining);
    assert.equal(await denied(buyer, id), 'PAYMENT_WINDOW_CLOSED');
  }
  rpc.latest = header(18, expiry - 1800);
  const { payment } = (await buyer.command(check(id))).snapshot.trades[0];
  assert.equal(payment.lifetimeMs, 1000);
  rpc.latest = header(18, chain.now);
  chain.now = expiry - 1799;
  assert.equal(await denied(buyer, id), 'PAYMENT_WINDOW_CLOSED', 'an advanced device clock may only shorten the window');
});

test('a funded buyer can recheck after lock and acceptance expiry, but stale or interrupted reads cannot reveal details', async t => {
  const { rpc, buyer, chain, id } = await funded(t);
  chain.now += 901;
  rpc.finalized = header(19, chain.now); rpc.latest = header(20, chain.now);
  await reopen(buyer);
  assert.equal(buyer.snapshot.trades[0].sessionId, null);
  assert.equal(buyer.snapshot.trades[0].payment, null);
  assert.equal((await buyer.command(check(id))).snapshot.trades[0].payment.instructions, secret);
  rpc.onRead = ({ method }) => {
    if (method === 'eth_call') { rpc.onRead = null; chain.now += 31; }
  };
  await denied(buyer, id);
  rpc.onRead = ({ method }) => {
    if (method === 'eth_call') { rpc.onRead = null; buyer.external.emit('disconnect', {}); }
  };
  await denied(buyer, id);
  assert.equal(buyer.snapshot.wallet, null);
  assert.equal(chain.counts.sends, 0);
});

test('consent saved before a declined buyer signature cannot replace bilateral history after restore', async t => {
  const w = await world(t), { buyer, chain } = w, id = await negotiate(w, { complete: false });
  await buyer.command({ type: 'review.prepare', action: 'accept', sessionId: buyer.snapshot.trades[0].sessionId });
  chain.hold = ({ method }) => { if (method === 'eth_signTypedData_v4') throw Object.assign(new Error('rejected'), { code: 4001 }); };
  await buyer.command(confirmManualRisk(buyer.snapshot.review, 'buyer'), false);
  chain.hold = null;
  fundedRpc(w); await reopen(buyer);
  assert.equal(buyer.snapshot.trades[0].manualRiskAcknowledged, true);
  assert.equal(await denied(buyer, id), 'ACCEPTANCE_REQUIRED');
});
