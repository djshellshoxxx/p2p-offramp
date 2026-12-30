import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { LocalnetController } from '../src/localnet/controller.ts';
import { createLocalnetWalletBridge } from '../src/localnet/wallet-bridge.ts';
import { memoryStore, negotiate, PASS, until, world } from './support/localnet-resumption-fixture.mjs';

const word = value => BigInt(value).toString(16).padStart(64, '0');
const encodeFunded = trade => '0x' + [trade.seller, trade.escrowExpirySeconds, 1, trade.buyer, 0, trade.amountBaseUnits].map(word).join('');

test('immediate wallet reconnection after accountsChanged revokes a prepared review does not lock the profile on a journal conflict', async t => {
  const w = await world(t), { seller, buyer, chain } = w;
  const tradeId = await negotiate(w);
  const trade = seller.snapshot.trades.find(entry => entry.id === tradeId);
  chain.escrows.set(tradeId, encodeFunded(trade));
  await seller.command({ type: 'refresh' });
  await seller.command({ type: 'review.prepare', action: 'release', tradeId, fiatReceiptConfirmed: true });
  assert.equal(seller.snapshot.review?.action, 'release');

  // Simulate realistic RPC latency while walletChanged(null) validates live chain state before committing durable cancellation.
  chain.hold = async ({ method }) => {
    if (method === 'eth_getBlockByNumber') await new Promise(resolve => setTimeout(resolve, 25));
  };
  seller.external.state.account = buyer.external.state.account;
  seller.external.emit('accountsChanged', [buyer.external.state.account]);
  assert.equal(seller.snapshot.wallet, null);

  const reconnected = await seller.command({ type: 'wallet.connect' }, null);
  chain.hold = null;
  assert.equal(reconnected.ok, true, JSON.stringify(reconnected));
  assert.equal(reconnected.snapshot.phase, 'ready');
  assert.equal(reconnected.snapshot.wallet?.account, buyer.external.state.account);
  const after = reconnected.snapshot.trades.find(entry => entry.id === tradeId);
  assert.equal(after?.intents.at(-1)?.state, 'failed', 'prepared release intent is durably cancelled');
  assert.equal(chain.counts.sends, 0);
});

test('failed relay chat delivery reports CHAT_DELIVERY_UNKNOWN, retains local outbound text and keeps seller and buyer funded exits open', async t => {
  const w = await world(t), { chain, addresses, config, hub } = w;
  let rejectChat = false;
  const connectRelay = () => {
    const socket = hub.connect(), rawSend = socket.send.bind(socket);
    socket.send = text => {
      const parsed = JSON.parse(text);
      if (rejectChat && parsed[0] === 'EVENT') {
        queueMicrotask(() => { if (!socket.closed) socket.onmessage?.({ data: JSON.stringify(['OK', parsed[1].id, false, 'error: relay offline']) }); });
        return;
      }
      rawSend(text);
    };
    return socket;
  };
  const bridge = createLocalnetWalletBridge(w.seller.external, () => chain.now * 1000);
  const store = memoryStore();
  const customSeller = new LocalnetController(config,
    { request: req => bridge.request(req), on: w.seller.external.on, removeListener: w.seller.external.removeListener },
    { store, now: () => chain.now * 1000, connectRelay });
  t.after(() => { bridge.dispose(); customSeller.dispose(); });
  const runSeller = async (cmd, expected = true) => {
    await until(() => customSeller.snapshot().phase !== 'working');
    let end = () => {};
    if (cmd.type === 'wallet.connect') end = bridge.beginConnect();
    if (cmd.type === 'review.confirm') end = bridge.beginReview(customSeller.snapshot().review);
    try { const res = await customSeller.dispatch(structuredClone(cmd)); if (expected !== null) assert.equal(res.ok, expected, JSON.stringify(res)); return res; }
    finally { end(); }
  };
  await runSeller({ type: 'profile.create', passphrase: PASS });
  await runSeller({ type: 'wallet.connect' });
  w.seller.close();
  // Swap seller in world helper to negotiate a fresh trade with customSeller.
  const pairWorld = { ...w, seller: { command: runSeller, get snapshot() { return customSeller.snapshot(); } } };
  const tradeId = await negotiate(pairWorld);

  // Fund escrow on chain BEFORE chat.send fails on relay publish so we also verify that a failed message leaves the exits open.
  const trade = customSeller.snapshot().trades.find(entry => entry.id === tradeId);
  assert.equal(trade.seller, addresses[0]);
  chain.escrows.set(tradeId, encodeFunded(trade));

  rejectChat = true;
  const failedChat = await runSeller({ type: 'chat.send', tradeId, text: 'Relay dropped during funded trade' }, false);
  assert.equal(failedChat.code, 'CHAT_DELIVERY_UNKNOWN');
  assert.equal(failedChat.snapshot.phase, 'ready');
  // Chat reads no chain state of its own: the next refresh (automatic every 30 s in the document) shows the funded exit.
  const refreshed = await runSeller({ type: 'refresh' });
  const updated = refreshed.snapshot.trades.find(entry => entry.id === tradeId);
  assert.equal(updated.chainState, 'funded');
  assert.equal(updated.canRelease, true, 'seller release exit stays open when chat relay fails');
  assert.deepEqual(updated.chat.map(item => item.text), ['Relay dropped during funded trade']);

  // Buyer simulated payment check also works directly against chain without chat while inside the >900s pre-expiry safety window.
  const { FUNCTION_SIGNATURES, selectorOf } = await import('../../../packages/wallet/localnet.ts');
  const priorBuyerRequest = w.buyer.external.request;
  w.buyer.external.request = async req => {
    if (req.method === 'eth_blockNumber') return '0x12';
    if (req.method === 'eth_getBlockByNumber' && req.params?.[0] !== '0x0') {
      const latest = req.params?.[0] === 'latest' || req.params?.[0] === '0x12';
      return { number: latest ? '0x12' : '0x11', hash: `0x${(latest ? '18' : '17').repeat(32)}`, timestamp: `0x${chain.now.toString(16)}`, transactions: [] };
    }
    if (req.method === 'eth_call' && req.params?.[0]?.data?.startsWith('0x' + selectorOf(FUNCTION_SIGNATURES.tradeIdOf)))
      return '0x' + tradeId;
    return priorBuyerRequest.call(w.buyer.external, req);
  };
  await w.buyer.command({ type: 'refresh' });
  const buyerTrade = w.buyer.snapshot.trades.find(entry => entry.id === tradeId);
  assert.equal(buyerTrade.canCheckPayment, true);
  const checked = await w.buyer.command({ type: 'payment.check', tradeId });
  assert.equal(checked.snapshot.trades.find(entry => entry.id === tradeId)?.payment?.instructions,
    'Synthetic confidential payment instructions');

  // Seller can immediately prepare release and, after expiry, refund despite chat delivery failure.
  await runSeller({ type: 'review.prepare', action: 'release', tradeId, fiatReceiptConfirmed: true });
  assert.equal(customSeller.snapshot().review?.action, 'release');
  await runSeller({ type: 'review.cancel' });

  chain.now = Number(trade.escrowExpirySeconds);
  const secondFailedChat = await runSeller({ type: 'chat.send', tradeId, text: 'Still offline past expiry' }, false);
  assert.equal(secondFailedChat.code, 'CHAT_DELIVERY_UNKNOWN');
  const expiredTrade = (await runSeller({ type: 'refresh' })).snapshot.trades.find(entry => entry.id === tradeId);
  assert.equal(expiredTrade.canRefund, true, 'seller timeout refund exit opens directly from chain time when chat fails');
  await runSeller({ type: 'review.prepare', action: 'refund', tradeId });
  assert.equal(customSeller.snapshot().review?.action, 'refund');

  // UI alert copy names local persistence, unconfirmed relay delivery and direct on-chain exits.
  const uiSource = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  assert.match(uiSource, /error === 'CHAT_DELIVERY_UNKNOWN'/);
  assert.match(uiSource, /saved locally[\s\S]*relay did not confirm delivery[\s\S]*work directly on chain without chat/);
});
