import assert from 'node:assert/strict';
import test from 'node:test';
import { createLocalnetClient } from '../src/localnet/client.ts';
import { reviewedTransactionRequest } from '../src/localnet/review-requests.ts';
import { createLocalnetWalletBridge } from '../src/localnet/wallet-bridge.ts';

const prepared = {
  v: 1, from: '0x' + '11'.repeat(20), to: '0x' + '22'.repeat(20), data: '0x01234567',
  value: '9007199254740993', nonce: '16', chainId: '31337', preparedAtBlock: '42',
};
const request = reviewedTransactionRequest(prepared);
const review = {
  id: '33'.repeat(16), action: 'fund', fields: [], expiresAtMs: 30_000, monotonicExpiresAtMs: 30_000, walletRequests: [request],
};

test('50,000 decimal quantities preserve reviewed atomic value, nonce and full call (seed 0x31337)', () => {
  let state = 0x31337;
  const word = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state.toString(16).padStart(8, '0');
  };
  const edges = ['0', '1', 'f', '10', '1fffffffffffff', '20000000000000', '20000000000001'];
  for (let i = 0; i < 25_000; i++) {
    const quantity = words => '0x' + (edges[i] ?? (i === edges.length ? 'f'.repeat(words * 8) :
      Array.from({ length: words }, word).join('').replace(/^0+(?=.)/, '')));
    const value = quantity(8), nonce = quantity(2), data = '0x' + word() + word().repeat(8);
    const input = { ...prepared, value: BigInt(value).toString(), nonce: BigInt(nonce).toString(), data };
    assert.deepEqual(reviewedTransactionRequest(input), {
      method: 'eth_sendTransaction', params: [{ from: prepared.from, to: prepared.to, data, value, nonce, chainId: '0x7a69' }],
    }, 'case ' + i);
  }
});

test('changing any reviewed transaction parameter requires a matching review', async () => {
  const sent = [];
  const bridge = createLocalnetWalletBridge({ request: async call => sent.push(call) }, () => 0, () => 0);
  try {
    for (const [key, value] of Object.entries({
      from: prepared.to, to: prepared.from, data: '0x01234568', value: '9007199254740992', nonce: '17', chainId: '31338',
    })) {
      const end = bridge.beginReview(review);
      await assert.rejects(bridge.request(reviewedTransactionRequest({ ...prepared, [key]: value })), { code: 4100 }, key);
      end();
    }
    assert.deepEqual(sent, []);
  } finally { bridge.dispose(); }
});

test('10,000 delayed sends each consume one prompt, including 5,000 provider failures', async () => {
  let calls = 0, pending;
  const bridge = createLocalnetWalletBridge({ request() { calls++; return pending.promise; } }, () => 0, () => 0);
  const hash = '0x' + 'aa'.repeat(32);
  try {
    for (let i = 0; i < 10_000; i++) {
      pending = Promise.withResolvers();
      const end = bridge.beginReview({ ...review, id: i.toString(16).padStart(32, '0') });
      const first = bridge.request(structuredClone(request));
      await assert.rejects(bridge.request(request), { code: 4100 });
      if (i % 2) {
        const code = [4001, 4900, 4901, -32603, -32000][i % 5];
        pending.reject(Object.assign(new Error('synthetic provider refusal'), { code }));
        await assert.rejects(first, { code });
      } else {
        pending.resolve(hash);
        assert.equal(await first, hash);
      }
      await assert.rejects(bridge.request(request), { code: 4100 });
      assert.equal(calls, i + 1);
      end();
    }
  } finally { bridge.dispose(); }
});

for (const [event, value] of Object.entries({ accountsChanged: [prepared.to], chainChanged: '0x7a6a', disconnect: { code: 4900 } })) {
  test(event + ' invalidates the outstanding client prompt and discards its late result', async () => {
    const events = new Map(), messages = new Map(), posted = [];
    const held = Promise.withResolvers(), reply = Promise.withResolvers();
    const worker = {
      addEventListener: (name, listener) => messages.set(name, listener),
      removeEventListener: name => messages.delete(name), terminate() {},
      postMessage(message) {
        if (message.kind === 'wallet.result') reply.resolve(message);
        posted.push(message);
      },
    };
    const emit = data => messages.get('message')({ data: structuredClone(data) });
    const sent = [];
    const provider = {
      on: (name, listener) => events.set(name, listener), removeListener: name => events.delete(name),
      request(call) { sent.push(call); return held.promise; },
    };
    const client = createLocalnetClient({ ReleaseEnabled: 0, network: { chainIdentity: '31337' } }, provider,
      { createWorker: () => worker, lifecycle: false });
    try {
      const profileId = '44'.repeat(16);
      const open = client.request({ type: 'profile.unlock', profileId, passphrase: 'synthetic' });
      const snapshot = { ...client.snapshot(), phase: 'ready', profileId, wallet: { account: prepared.from, chainId: '31337' } };
      emit({ kind: 'result', id: posted.at(-1).id, result: { ok: true, snapshot } });
      assert.equal((await open).ok, true);
      emit({ kind: 'snapshot', snapshot: { ...snapshot, review: { ...review, expiresAtMs: Date.now() + 30_000, monotonicExpiresAtMs: performance.timeOrigin + performance.now() + 30_000 } } });
      const confirm = client.request({ type: 'review.confirm', reviewId: review.id });
      assert.equal(posted.at(-1).command.type, 'review.confirm');
      emit({ kind: 'wallet.request', id: 3, request });
      assert.deepEqual(sent, [request]);
      events.get(event)(value);
      assert.deepEqual(posted.at(-1), { kind: 'wallet.event', event, value });
      held.resolve('0x' + 'aa'.repeat(32));
      assert.deepEqual(await reply.promise, { kind: 'wallet.result', id: 3, ok: false, code: 4100 });
      client.dispose();
      assert.equal((await confirm).ok, false);
      assert.equal(sent.length, 1);
    } finally { client.dispose(); }
  });
}
