import assert from 'node:assert/strict';
import test from 'node:test';
import { readFeePreview, transactionFeeFields } from '../src/localnet/fee-preview.ts';
import { reviewedTransactionRequest } from '../src/localnet/review-requests.ts';
import { world, negotiate } from './support/localnet-resumption-fixture.mjs';

const prepared = Object.freeze({ v: 1, from: '0x' + '11'.repeat(20), to: '0x' + '22'.repeat(20), data: '0x01234567',
  value: '9007199254740993', nonce: '16', chainId: '31337', preparedAtBlock: '42' });
const replies = { eth_chainId: '0x7a69', eth_estimateGas: '0x5208', eth_gasPrice: '0x20000000000001', eth_getBalance: '0x0' };
const maximum = '0x' + 'f'.repeat(64);
function fixture(intercept = (_, reply) => reply) {
  const controller = new AbortController(), calls = [];
  let current = true;
  const options = { prepared, signal: controller.signal,
    assertCurrent() { if (!current) throw new Error('expired owner'); },
    async request(args) {
      calls.push(structuredClone(args));
      return intercept(args, replies[args.method], calls.length);
    } };
  return { calls, options, controller, revoke() { current = false; } };
}

test('fee reads use a separate exact reviewed transaction and never request a prompt or persist provider changes', async () => {
  const review = reviewedTransactionRequest(prepared);
  const f = fixture(({ method, params }, reply) => {
    if (method === 'eth_estimateGas') { params[0].value = '0x0'; params[0].from = prepared.to; }
    return reply;
  });
  const result = await readFeePreview(f.options);
  assert.deepEqual(f.calls, [
    { method: 'eth_chainId', params: [] }, { method: 'eth_estimateGas', params: review.params },
    { method: 'eth_gasPrice', params: [] }, { method: 'eth_getBalance', params: [prepared.from, 'latest'] },
    { method: 'eth_chainId', params: [] },
  ]);
  const price = 9007199254740993n;
  assert.deepEqual(result, { gas: '21000', gasPriceWei: String(price), feeWei: String(21000n * price),
    totalWei: String(21001n * price), balanceWei: '0' });
  assert.deepEqual(reviewedTransactionRequest(prepared), review);
});

test('zero-value exits permit an explicit zero price and do not depend on a balance read', async () => {
  for (const balance of ['0x00', null, () => { throw Error('provider detail'); }]) {
    const f = fixture(({ method }, reply) => {
      if (method === 'eth_getBalance') return typeof balance === 'function' ? balance() : balance;
      return method === 'eth_gasPrice' ? '0x0' : reply;
    });
    assert.deepEqual(await readFeePreview({ ...f.options, prepared: { ...prepared, value: '0' } }),
      { gas: '21000', gasPriceWei: '0', feeWei: '0', totalWei: '0', balanceWei: null });
  }
});

test('malformed, absent, zero-gas and overflowing estimates never produce a fee', async () => {
  for (const target of ['eth_estimateGas', 'eth_gasPrice']) {
    for (const bad of [null, undefined, 1, 1n, {}, '0x', '0x00', '0x1A', '0X1', '0x-1', '1', maximum + '0']) {
      const f = fixture(({ method }, reply) => method === target ? bad : reply);
      assert.equal(await readFeePreview(f.options), null);
    }
    const unavailable = fixture(({ method }, reply) => { if (method === target) throw Error('private'); return reply; });
    assert.equal(await readFeePreview(unavailable.options), null);
  }
  for (const [gas, price] of [['0x0', '0x1'], [maximum, '0x2'], ['0x1', maximum]]) {
    const f = fixture(({ method }, reply) => ({ eth_estimateGas: gas, eth_gasPrice: price })[method] ?? reply);
    assert.equal(await readFeePreview(f.options), null);
  }
});

test('wrong chain before or after estimation blocks the review and a non-local preparation is never transmitted', async () => {
  for (const at of [1, 5]) {
    const f = fixture((_, reply, index) => index === at ? '0x1' : reply);
    await assert.rejects(readFeePreview(f.options), { code: 'WRONG_CHAIN' });
    assert.equal(f.calls.length, at);
  }
  const f = fixture();
  await assert.rejects(readFeePreview({ ...f.options, prepared: { ...prepared, chainId: '1' } }), { code: 'WRONG_CHAIN' });
  assert.equal(f.calls.length, 0);
});

test('both chain reads must be canonical and a failed estimate cannot hide a later chain change', async () => {
  for (const at of [1, 5]) {
    const f = fixture((_, reply, index) => index === at ? '0x07a69' : reply);
    assert.equal(await readFeePreview(f.options), null);
    assert.equal(f.calls.length, at);
  }
  const f = fixture(({ method }, reply, index) => {
    if (method === 'eth_estimateGas') throw Error('unavailable');
    return index === 1 ? reply : '0x1';
  });
  await assert.rejects(readFeePreview(f.options), { code: 'WRONG_CHAIN' });
});

test('abort and loss of ownership propagate before dispatch and after every read, including failed reads', async () => {
  for (const abort of [true, false]) for (let at = 0; at <= 5; at++) {
    const invalidate = () => abort ? f.controller.abort() : f.revoke();
    const f = fixture((_, reply, index) => {
      if (index === at) { invalidate(); throw Error('provider detail'); }
      return reply;
    });
    if (at === 0) invalidate();
    await assert.rejects(readFeePreview(f.options), abort ? { code: 'CANCELLED' } : /expired owner/);
    assert.equal(f.calls.length, at);
  }
});

test('one three-second budget and cancellation stop pending reads and discard a late estimate', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const abort of [true, false]) {
    const held = Promise.withResolvers(), started = Promise.withResolvers();
    const f = fixture(({ method }, reply) => {
      if (method === 'eth_chainId') t.mock.timers.tick(1000);
      if (method === 'eth_estimateGas') { started.resolve(); return held.promise; }
      return reply;
    });
    const result = readFeePreview(f.options);
    await started.promise;
    if (abort) { f.controller.abort(); await assert.rejects(result, { code: 'CANCELLED' }); }
    else { t.mock.timers.tick(2000); assert.equal(await result, null); }
    held.resolve('0x5208'); await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.calls.length, 2);
  }
});

test('native balance warnings distinguish insufficient principal from gas and do not expose the balance', () => {
  const quote = { gas: '2', gasPriceWei: '3', feeWei: '6', totalWei: '7' };
  const warning = balanceWei => transactionFeeFields({ ...prepared, value: '1' }, { ...quote, balanceWei })
    .find(field => field.label === 'Balance warning')?.value;
  assert.match(warning('0'), /before gas/);
  assert.match(warning('6'), /estimated gas fee/);
  assert.equal(warning('7'), undefined);
  assert.equal(warning(null), undefined);
  assert.doesNotMatch(JSON.stringify(transactionFeeFields(prepared, { ...quote, balanceWei: '458293710' })), /458293710/);
});

test('an interrupted quote cannot create a late review or strand an unsent preparation', async t => {
  const w = await world(t), { seller, chain } = w;
  const tradeId = await negotiate(w), prepare = { type: 'review.prepare', action: 'fund', tradeId };
  const before = { ...chain.counts }, held = Promise.withResolvers(), started = Promise.withResolvers();
  chain.hold = ({ method }) => {
    if (method === 'eth_estimateGas') { started.resolve(); return held.promise; }
  };
  const pending = seller.command(prepare, null);
  await started.promise;
  const cancelled = await seller.controller.dispatch({ type: 'review.cancel' });
  held.resolve();
  assert.equal(cancelled.ok, true);
  assert.equal((await pending).code, 'CANCELLED');
  assert.equal(seller.snapshot.review, null);
  assert.equal(seller.snapshot.trades.find(trade => trade.id === tradeId).intents.at(-1).state, 'failed');
  chain.hold = ({ method }) => { if (method === 'eth_estimateGas') chain.now += 31; };
  assert.equal((await seller.command(prepare, false)).code, 'REVIEW_EXPIRED');
  assert.equal(seller.snapshot.review, null);
  chain.hold = ({ method }) => { if (method === 'eth_estimateGas') throw new Error('private RPC diagnostics'); };
  const { snapshot } = await seller.command(prepare);
  const fields = Object.fromEntries(snapshot.review.fields.map(row => [row.label, row.value]));
  assert.equal(fields['Estimated network fee (wei)'], 'Unknown');
  assert.equal(fields['Estimated native debit (wei)'], 'Unknown');
  assert.match(fields['Network fee'], /unavailable/);
  assert.doesNotMatch(JSON.stringify(snapshot), /private RPC diagnostics/);
  await seller.command({ type: 'review.cancel' });
  chain.hold = ({ method }) => { if (method === 'eth_estimateGas') chain.chainId = '0x1'; };
  assert.equal((await seller.command(prepare, false)).code, 'WRONG_CHAIN');
  assert.equal(seller.snapshot.review, null);
  // Cancellation cannot certify a native transition on a different chain. Keep the original block lease.
  chain.chainId = '0x7a69';
  await seller.command({ type: 'refresh' });
  const trade = seller.snapshot.trades.find(trade => trade.id === tradeId);
  assert.equal(trade.intents.filter(intent => intent.state === 'prepared').length, 1);
  assert.equal(trade.canFund, false);
  assert.deepEqual(chain.counts, before);
});
