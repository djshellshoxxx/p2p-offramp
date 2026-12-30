import test from 'node:test';
import assert from 'node:assert/strict';
import { createDurableTradeChat } from '../../../packages/messaging/index.ts';
import { createGiftWrap, createLocalNobleNostrProvider, createSeal, createUnsignedEvent } from '../../../packages/nostr-crypto/index.ts';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { PASS, memoryStore, negotiate, until, world } from './support/localnet-resumption-fixture.mjs';

// Real encrypted controllers and signed wraps over the in-memory relay/RPC fixture. Only the chat service is made to stall or fail.
const never = () => new Promise(() => {});
const word = value => BigInt(value).toString(16).padStart(64, '0');
const fund = (chain, trade, state = 1) => chain.escrows.set(trade.id,
  '0x' + [trade.seller, trade.escrowExpirySeconds, state, trade.buyer, 0, trade.amountBaseUnits].map(word).join(''));
const within = async (promise, ms, label) => {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Not within ${ms} ms: ${label}`)), ms); })]); }
  finally { clearTimeout(timer); }
};
/** `faults.list`, `.receive` and `.send` replace that call while set. */
function faultyChat(faults) {
  return options => {
    const real = createDurableTradeChat(options); if (!real.ok) return real;
    const call = name => (...args) => {
      const tradeId = options.binding.tradeId;
      faults.calls?.push([name, tradeId]);
      return faults[name] && (!faults.only || faults.only === tradeId) ? faults[name](real.value, ...args) : real.value[name](...args);
    };
    return { ok: true, value: { conversationId: real.value.conversationId, send: call('send'), receive: call('receive'), list: call('list'), close: () => real.value.close() } };
  };
}
async function faultyWorld(t, faults = {}, options = {}) {
  const w = await world(t); w.seller.close();
  const store = memoryStore();
  const seller = await w.party(0, store, { createChat: faultyChat(faults), ...options });
  await seller.command({ type: 'profile.create', passphrase: PASS });
  await seller.command({ type: 'wallet.connect' });
  return { ...w, seller, faults };
}
const trade = party => party.snapshot.trades[0];

for (const action of ['release', 'refund']) test(`a chat receive that never settles cannot stop a ${action}`, async t => {
  const w = await faultyWorld(t), { seller, buyer, chain, faults } = w, tradeId = await negotiate(w);
  fund(chain, trade(seller));
  if (action === 'refund') chain.now = Number(trade(seller).escrowExpirySeconds);
  let stalled = 0; faults.receive = () => { stalled++; return never(); };
  await buyer.command({ type: 'chat.send', tradeId, text: 'Synthetic stall' });
  await until(() => stalled === 1, 'the wrap reached the chat service');
  await within(seller.command({ type: 'refresh' }), 6000, 'refresh');
  await within(seller.command({ type: 'review.prepare', action, tradeId, ...(action === 'release' ? { fiatReceiptConfirmed: true } : {}) }), 6000, 'prepare');
  assert.equal(seller.snapshot.review.action, action);
  await within(seller.command({ type: 'review.confirm', reviewId: seller.snapshot.review.id }), 8000, 'confirm');
  assert.equal(chain.counts.sends, 1);
  assert.equal(stalled, 1, 'one chat operation per trade');
});

test('a chat history that never settles cannot stop connect, refresh or release', async t => {
  const faults = {}, w = await faultyWorld(t, faults), { seller, chain } = w, tradeId = await negotiate(w), { profileId } = seller.snapshot;
  fund(chain, trade(seller));
  await seller.command({ type: 'profile.lock' });
  let lists = 0; faults.list = () => { lists++; return never(); };
  await seller.command({ type: 'profile.unlock', profileId, passphrase: PASS });
  await within(seller.command({ type: 'wallet.connect' }), 6000, 'connect');
  assert.equal(trade(seller).canRelease, true);
  const started = Date.now();
  for (let count = 0; count < 3; count++) await within(seller.command({ type: 'refresh' }), 6000, 'refresh');
  assert.ok(Date.now() - started < 3000, 'a history that already stalled is not waited for again');
  assert.equal(lists, 1, 'history loads are single-flight');
  await seller.command({ type: 'review.prepare', action: 'release', tradeId, fiatReceiptConfirmed: true });
  await within(seller.command({ type: 'review.confirm', reviewId: seller.snapshot.review.id }), 8000, 'confirm');
  assert.equal(chain.counts.sends, 1);
});

for (const code of ['LIMIT_EXCEEDED', 'UNAVAILABLE', 'CONFLICT', 'CANCELLED', 'INTEGRITY_FAILURE', 'throws'])
  test(`a chat history that fails with ${code} is unavailable and fails nothing else`, async t => {
    const faults = {}, w = await faultyWorld(t, faults), { seller, chain } = w; await negotiate(w);
    fund(chain, trade(seller));
    faults.list = async () => { if (code === 'throws') throw new Error('synthetic'); return { ok: false, error: { code } }; };
    const result = await seller.command({ type: 'refresh' });
    assert.equal(result.snapshot.error, null);
    await until(() => trade(seller).chatUnavailable, 'chat unavailable');
    assert.equal(trade(seller).canRelease, true);
    delete faults.list;
    await seller.command({ type: 'refresh' });
    await until(() => !trade(seller).chatUnavailable, 'chat back');
  });

test('one stalled trade keeps its wraps in order and does not hold the chat of another', async t => {
  const faults = {}, w = await faultyWorld(t, faults), { seller, buyer } = w, first = await negotiate(w);
  const priorAd = buyer.snapshot.ads[0].key;
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '2000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 2);
  await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads.find(ad => ad.key !== priorAd).key });
  await until(() => seller.snapshot.sessions.length === 2);
  const sessionId = seller.snapshot.sessions.find(session => session.state === 'taken').id;
  await seller.command({ type: 'session.select', sessionId });
  await seller.command({ type: 'review.prepare', action: 'offer', sessionId, fiatMinorUnits: '2000', fiatScale: 2, paymentInstructions: 'Synthetic' });
  await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'));
  await until(() => buyer.snapshot.trades.length === 2);
  const second = seller.snapshot.trades.find(item => item.id !== first).id, chat = id => seller.snapshot.trades.find(item => item.id === id).chat.map(item => item.text);
  let open; const gate = new Promise(resolve => { open = resolve; });
  faults.only = first; faults.receive = async (real, ...args) => { await gate; return real.receive(...args); };
  for (const text of ['one', 'two', 'three']) await buyer.command({ type: 'chat.send', tradeId: first, text });
  await buyer.command({ type: 'chat.send', tradeId: second, text: 'other' });
  await until(() => chat(second).length === 1, 'the other trade still receives');
  assert.deepEqual(chat(first), []);
  open();
  await until(() => chat(first).length === 3, 'held wraps');
  assert.deepEqual(chat(first), ['one', 'two', 'three']);
  assert.equal(seller.snapshot.profileId !== null, true);
});

test('a lock during a detached receive loses no wrap, uses no key afterwards and rejects nothing', async t => {
  const rejections = [], note = error => rejections.push(error); process.on('unhandledRejection', note); t.after(() => process.off('unhandledRejection', note));
  const faults = {}, w = await faultyWorld(t, faults), { seller, buyer } = w, tradeId = await negotiate(w), { profileId } = seller.snapshot;
  let open, entered = 0; const gate = new Promise(resolve => { open = resolve; });
  let late;
  faults.receive = async (real, wrap, secret, ...rest) => { entered++; await gate; late = [...secret]; return real.receive(wrap, secret, ...rest); };
  await buyer.command({ type: 'chat.send', tradeId, text: 'survives a lock' });
  await until(() => entered === 1);
  await seller.command({ type: 'profile.lock' });
  assert.deepEqual(seller.snapshot.trades, []);
  open(); await until(() => late);
  assert.ok(late.every(byte => byte === 0), 'the key was erased at lock');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(seller.snapshot.phase, 'locked'); assert.deepEqual(seller.snapshot.trades, []);
  delete faults.receive;
  await seller.command({ type: 'profile.unlock', profileId, passphrase: PASS });
  await until(() => trade(seller).chat.length === 1, 'the relay replayed the wrap');
  assert.equal(trade(seller).chat[0].text, 'survives a lock');
  assert.deepEqual(rejections, []);
});

test('chat appends racing exits, refreshes and wallet revocation never make a false conflict', { timeout: 60_000 }, async t => {
  const w = await faultyWorld(t), { seller, buyer, chain } = w, tradeId = await negotiate(w), { profileId } = seller.snapshot;
  fund(chain, trade(seller));
  // Widen every write window so that an unserialized append would meet another writer.
  const { store } = seller, swap = store.compareAndSwap;
  store.compareAndSwap = async (...args) => { await new Promise(resolve => setTimeout(resolve, 15)); return swap(...args); };
  const texts = Array.from({ length: 12 }, (_, index) => `message ${index}`);
  const sending = (async () => { for (const text of texts) await buyer.command({ type: 'chat.send', tradeId, text }); })();
  for (let round = 0; round < 6; round++) {
    await seller.command({ type: 'refresh' });
    await seller.command({ type: 'review.prepare', action: 'release', tradeId, fiatReceiptConfirmed: true });
    seller.external.emit('accountsChanged', [seller.external.state.account]);
    await seller.command({ type: 'wallet.connect' });
    assert.equal(seller.snapshot.profileId, profileId);
  }
  await sending;
  await until(() => trade(seller).chat.length === texts.length, 'every message');
  assert.deepEqual(trade(seller).chat.map(item => item.text), texts);
  assert.equal(seller.snapshot.profileId, profileId);
  assert.ok(trade(seller).intents.every(intent => intent.state === 'failed'), 'every revoked preparation was cancelled durably');
  await seller.command({ type: 'review.prepare', action: 'release', tradeId, fiatReceiptConfirmed: true });
  await seller.command({ type: 'review.confirm', reviewId: seller.snapshot.review.id });
  assert.equal(chain.counts.sends, 1);
});

test('an exit waits for at most one chat append, and is told to try again when the store hangs', { timeout: 40_000 }, async t => {
  const w = await faultyWorld(t), { seller, buyer, chain } = w, tradeId = await negotiate(w);
  fund(chain, trade(seller)); await seller.command({ type: 'refresh' });
  const { store } = seller, swap = store.compareAndSwap; let open, held = 0; const gate = new Promise(resolve => { open = resolve; });
  store.compareAndSwap = async (...args) => { if (!held++) await gate; return swap(...args); };
  await buyer.command({ type: 'chat.send', tradeId, text: 'slow append' });
  await until(() => held === 1);
  assert.equal(seller.snapshot.phase, 'ready');
  const result = await within(seller.controller.dispatch({ type: 'review.prepare', action: 'release', tradeId, fiatReceiptConfirmed: true }), 8000, 'bounded wait');
  assert.equal(result.code, 'BUSY');
  assert.equal(seller.snapshot.profileId !== null, true, 'nothing was locked');
  const waiting = seller.controller.dispatch({ type: 'review.prepare', action: 'release', tradeId, fiatReceiptConfirmed: true });
  open();
  assert.equal((await waiting).ok, true);
  await until(() => trade(seller).chat.length === 1);
});

test('a queue of received wraps gives way to an exit, and to nothing that commits new funds', async t => {
  const seen = { note: null }, w = await faultyWorld(t, {}, { onSnapshot: snapshot => seen.note?.(snapshot) });
  const { seller, chain, hub } = w, tradeId = await negotiate(w), { publicKey } = seller.snapshot;
  fund(chain, trade(seller)); await seller.command({ type: 'refresh' });
  const provider = createLocalNobleNostrProvider(), stranger = await provider.generate(), junk = [];
  for (let index = 0; index < 60; index++) {
    const rumor = createUnsignedEvent(stranger.publicKey, { kind: 14, created_at: chain.now, tags: [['p', publicKey]], content: `synthetic ${index}` });
    junk.push(await createGiftWrap(await createSeal(rumor, stranger.secretKey, publicKey, provider, chain.now), publicKey, provider, chain.now));
  }
  // The queue holds no timer or I/O wait, so the commands are issued from the snapshot that announces it, as a Worker message would be.
  const answers = new Promise(resolve => {
    seen.note = snapshot => {
      if (snapshot.receiving !== true) return;
      seen.note = null;
      const exit = { type: 'review.prepare', action: 'release', tradeId, fiatReceiptConfirmed: true };
      resolve(Promise.all([seller.controller.dispatch({ type: 'review.prepare', action: 'fund', tradeId }), seller.controller.dispatch(exit)]));
    };
  });
  const socket = hub.connect(); await new Promise(resolve => setTimeout(resolve, 5));
  for (const event of junk) socket.send(JSON.stringify(['EVENT', event]));
  const [refused, result] = await answers;
  assert.equal(refused.code, 'BUSY'); assert.equal(refused.snapshot.receiving, true);
  assert.equal(result.ok, true, result.code);
  await until(() => seller.snapshot.phase === 'ready', 'the queue continued');
  assert.equal(seller.snapshot.relay, 'open');
});

test('sending chat holds no command slot, and a stalled send changes nothing for an exit', { timeout: 40_000 }, async t => {
  const faults = {}, w = await faultyWorld(t, faults), { seller, buyer, chain } = w, tradeId = await negotiate(w);
  fund(chain, trade(seller)); await seller.command({ type: 'refresh' });
  faults.send = never;
  const sending = seller.controller.dispatch({ type: 'chat.send', tradeId, text: 'stuck' });
  assert.equal(seller.snapshot.phase, 'ready');
  assert.equal((await seller.controller.dispatch({ type: 'chat.send', tradeId, text: 'second' })).code, 'BUSY');
  await within(seller.command({ type: 'review.prepare', action: 'release', tradeId, fiatReceiptConfirmed: true }), 6000, 'prepare');
  await within(seller.command({ type: 'review.confirm', reviewId: seller.snapshot.review.id }), 8000, 'confirm');
  assert.equal(chain.counts.sends, 1);
  const result = await within(sending, 15_000, 'send bound');
  assert.equal(result.code, 'CHAT_UNAVAILABLE');
  assert.equal(trade(buyer).chat.length, 0);
  assert.equal(seller.snapshot.profileId !== null, true);
});
