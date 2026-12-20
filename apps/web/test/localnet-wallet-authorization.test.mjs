import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalnetWalletBridge } from '../src/localnet/wallet-bridge.ts';

const account = '0x' + '11'.repeat(20);
const sign = type => ({ method: 'eth_signTypedData_v4', params: [account, JSON.stringify({ primaryType: type })] });
const first = sign('TradeTerms'), second = sign('PeerAcceptance');
const send = { method: 'eth_sendTransaction', params: [{ from: account, to: '0x' + '22'.repeat(20),
  data: '0x12345678', value: '0x1', nonce: '0x0', chainId: '0x7a69' }] };
const review = (action, walletRequests, expiresAtMs = 50) => ({ id: '11'.repeat(16), action, walletRequests, expiresAtMs, monotonicExpiresAtMs: 30_000, fields: [] });

test('a localnet review grants the prompt type for its action and at most one transaction', () => {
  for (const candidate of [review('offer', [send]), review('accept', [first, send]), review('fund', [first]),
    review('approve', [send, send]), review('other', [send]), review('fund', [send], NaN)]) {
    const bridge = createLocalnetWalletBridge({ request: assert.fail }, () => 0, () => 0);
    assert.throws(() => bridge.beginReview(candidate), { code: 4100 });
  }
});

test('wallet rejection ends the two-signature sequence and preserves the provider error', async () => {
  const error = Object.assign(new Error('User declined'), { code: 4001 });
  let calls = 0;
  const bridge = createLocalnetWalletBridge({ async request() { calls++; throw error; } }, () => 0, () => 0);
  bridge.beginReview(review('offer', [first, second]));
  await assert.rejects(bridge.request(first), e => e === error);
  await assert.rejects(bridge.request(second), { code: 4100 });
  assert.equal(calls, 1);
});

test('discard late signatures on expiry or review closure, retaining the prompt slot until settlement', async () => {
  for (const close of [false, true]) {
    let now = 0;
    const wait = Promise.withResolvers();
    const bridge = createLocalnetWalletBridge({ request: () => wait.promise }, () => now, () => 0);
    const end = bridge.beginReview(review('accept', [first, second]));
    const signing = bridge.request(first);
    if (close) end(); else now = 50;
    assert.throws(() => bridge.beginConnect(), { code: 4100 });
    wait.resolve('signature');
    await assert.rejects(signing, { code: 4100 });
    now = 0;
    await assert.rejects(bridge.request(second), { code: 4100 });
  }
});

test('a transaction already handed to the wallet retains its hash past the prompt deadline', async () => {
  let now = 0;
  const hash = '0x' + 'aa'.repeat(32);
  const bridge = createLocalnetWalletBridge({ async request() { now = 51; return hash; } }, () => now, () => 0);
  bridge.beginReview(review('fund', [send]));
  assert.equal(await bridge.request(send), hash);
  await assert.rejects(bridge.request(send), { code: 4100 });
});

test('a provider mutating its request cannot turn an expired signature into a send result', async () => {
  let now = 0;
  const bridge = createLocalnetWalletBridge({ async request(input) {
    input.method = 'eth_sendTransaction';
    now = 50;
    return 'signature';
  } }, () => now, () => 0);
  bridge.beginReview(review('offer', [first, second]));
  await assert.rejects(bridge.request(structuredClone(first)), { code: 4100 });
  now = 0;
  await assert.rejects(bridge.request(second), { code: 4100 });
});

test('reading the wallet method cannot delay a transaction prompt past its review deadline', async () => {
  let now = 0, calls = 0;
  const bridge = createLocalnetWalletBridge({ get request() {
    now = 50;
    return async () => { calls++; };
  } }, () => now, () => 0);
  bridge.beginReview(review('fund', [send]));
  await assert.rejects(bridge.request(send), { code: 4100 });
  assert.equal(calls, 0);
});

test('an observed expiry permanently retires the grant even if the wall clock rolls back', async () => {
  let now = 0, calls = 0;
  const bridge = createLocalnetWalletBridge({ async request() { calls++; } }, () => now, () => 0);
  bridge.beginReview(review('approve', [send]));
  now = 50;
  await assert.rejects(bridge.request(send), { code: 4100 });
  now = 1;
  await assert.rejects(bridge.request(send), { code: 4100 });
  assert.equal(calls, 0);
});

test('the remaining review lifetime also bounds prompts and signatures when the wall clock stalls', async () => {
  let elapsed = 100, calls = 0;
  const bridge = createLocalnetWalletBridge({ async request() {
    calls++;
    elapsed += 10;
    return 'signature';
  } }, () => 40, () => elapsed);
  bridge.beginReview(review('offer', [first, second]));
  await assert.rejects(bridge.request(first), { code: 4100 });
  bridge.beginReview(review('release', [send]));
  elapsed += 10;
  await assert.rejects(bridge.request(send), { code: 4100 });
  assert.equal(calls, 1);
});

test('a wall clock frozen before confirmation cannot renew the Worker’s original review lifetime', async () => {
  // The Worker created this review at monotonic time 100. Confirmation arrives with only 1s left.
  for (const action of ['fund', 'offer']) {
    let mono = 29_100, calls = 0;
    const bridge = createLocalnetWalletBridge({ request: async () => {
      calls++;
      mono = 30_100;
      return 'signature';
    } }, () => 0, () => mono);
    const requests = action === 'fund' ? [send] : [first, second];
    const proposal = { ...review(action, requests, 30_000), monotonicExpiresAtMs: 30_100 };
    bridge.beginReview(proposal);
    if (action === 'fund') mono = 30_100; // slow preflight
    await assert.rejects(bridge.request(requests[0]), { code: 4100 });
    if (action === 'offer') await assert.rejects(bridge.request(second), { code: 4100 });
    assert.throws(() => bridge.beginReview(proposal), { code: 4100 });
    assert.equal(calls, action === 'fund' ? 0 : 1);
  }
});

test('a missing or invalid Worker monotonic deadline cannot authorize a prompt', () => {
  for (const monotonicExpiresAtMs of [undefined, NaN, Infinity, -1, 0]) {
    const bridge = createLocalnetWalletBridge({ request: assert.fail }, () => 0, () => 0);
    assert.throws(() => bridge.beginReview({ ...review('fund', [send]), monotonicExpiresAtMs }), { code: 4100 });
  }
});
