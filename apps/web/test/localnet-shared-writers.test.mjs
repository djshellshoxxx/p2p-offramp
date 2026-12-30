import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { saveTradeEvidenceState } from '../src/localnet/evidence-pack.ts';
import { createVaultEvidenceStorage } from '../src/localnet/LocalnetEvidencePanel.tsx';
import { PASS, memoryStore, negotiate, until, world } from './support/localnet-resumption-fixture.mjs';

// Real encrypted controllers over the in-memory relay/RPC fixture. Other work of one session meets a write or publish in progress.
const word = value => BigInt(value).toString(16).padStart(64, '0');
const fund = (chain, trade) => chain.escrows.set(trade.id, '0x' + [trade.seller, trade.escrowExpirySeconds, 1, trade.buyer, 0, trade.amountBaseUnits].map(word).join(''));
const release = tradeId => ({ type: 'review.prepare', action: 'release', tradeId, fiatReceiptConfirmed: true });
/** The first trade is funded; the second negotiation reached a delivered offer. */
async function two(t) {
  const w = await world(t), { seller, buyer, chain } = w, first = await negotiate(w), priorAd = buyer.snapshot.ads[0].key;
  fund(chain, seller.snapshot.trades[0]);
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '2000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 2);
  await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads.find(ad => ad.key !== priorAd).key });
  await until(() => seller.snapshot.sessions.length === 2);
  const sessionId = seller.snapshot.sessions.find(session => session.state === 'taken').id;
  await seller.command({ type: 'session.select', sessionId });
  await seller.command({ type: 'review.prepare', action: 'offer', sessionId, fiatMinorUnits: '2000', fiatScale: 2, paymentInstructions: 'Synthetic' });
  await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'));
  await seller.command({ type: 'refresh' });
  return { ...w, first, second: seller.snapshot.trades.find(trade => trade.id !== first).id, sessionId };
}
/** A canonical evidence state, taken from the record the controller itself saved and then removed again. */
async function stateJson(seller, trade, chain) {
  const saved = await saveTradeEvidenceState(createVaultEvidenceStorage(trade, command => seller.command(command, null)),
    { termsHash: trade.id, tradeId: trade.id, disputeOpenedAtSeconds: String(chain.now), disputeSummaryNote: 'Synthetic', entries: [], updatedAtSeconds: String(chain.now) });
  assert.equal(saved.ok, true);
  const json = seller.snapshot.trades[0].evidenceJson; assert.equal(typeof json, 'string');
  await seller.command({ type: 'evidence.clear', tradeId: trade.id });
  return json;
}
/** Emit a wallet event as the next vault write starts, and keep every write open for a moment. */
function eventAtNextWrite({ external, store }) {
  const swap = store.compareAndSwap, seen = { writes: 0 };
  store.compareAndSwap = async (...args) => {
    if (!seen.writes++) external.emit('accountsChanged', [external.state.account]);
    await new Promise(resolve => setTimeout(resolve, 25));
    return swap(...args);
  };
  return seen;
}

test('a wallet event while a peer message is saved cancels the open review and locks nothing', async t => {
  const { seller, buyer, first, second, sessionId } = await two(t), { profileId } = seller.snapshot;
  await until(() => buyer.snapshot.sessions.find(session => session.id === sessionId)?.state === 'offered');
  await buyer.command({ type: 'review.prepare', action: 'accept', sessionId });
  await seller.command(release(first));
  const seen = eventAtNextWrite(seller);
  await buyer.command(confirmManualRisk(buyer.snapshot.review, 'buyer'));
  await until(() => seen.writes > 0);
  await until(() => seller.snapshot.phase !== 'working', 'the message settled');
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(seller.snapshot.profileId, profileId);
  await seller.command({ type: 'wallet.connect' });
  assert.deepEqual(seller.snapshot.trades.find(trade => trade.id === first).intents.map(intent => intent.state), ['failed'], 'cancelled durably');
  assert.equal(seller.snapshot.trades.find(trade => trade.id === first).canRelease, true);
  assert.ok(seller.snapshot.trades.some(trade => trade.id === second));
});

test('a wallet event at any moment of a command that saves its own record locks nothing', { timeout: 120_000 }, async t => {
  const w = await world(t), { seller, chain } = w, tradeId = await negotiate(w), { profileId } = seller.snapshot;
  fund(chain, seller.snapshot.trades[0]); await seller.command({ type: 'refresh' });
  const [trade] = seller.snapshot.trades, state = await stateJson(seller, trade, chain), { get } = seller.store;
  // The command reads the stored row several times. Emit the event just after each of these reads in turn.
  for (let read = 1; read <= 4; read++) for (const hops of [1, 4, 16, 64]) {
    await seller.command(release(tradeId));
    let reads = 0;
    seller.store.get = async id => {
      const row = await get(id);
      if (++reads === read) void (async () => { for (let hop = 0; hop < hops; hop++) await null; seller.external.emit('accountsChanged', [seller.external.state.account]); })();
      return row;
    };
    await seller.command({ type: 'evidence.save', tradeId, stateJson: state }, null);
    seller.store.get = get;
    assert.equal(seller.snapshot.profileId, profileId, `read ${read}, ${hops} turns later`);
    await seller.command({ type: 'wallet.connect' }); await seller.command({ type: 'evidence.clear', tradeId });
    assert.equal(seller.snapshot.trades[0].canRelease, true);
  }
});

test('redelivery of a negotiation message waits for a chat message that holds the publish slot', async t => {
  const w = await world(t), { hub, buyer } = w; w.seller.close();
  // While `silent`, the relay stores a publication of the seller but answers nothing until `answer` runs.
  const link = { silent: false, down: false, reached: null, answer: null, published: 0 };
  const seller = await w.party(0, memoryStore(), { connectRelay: (...args) => {
    const socket = hub.connect(...args), send = socket.send.bind(socket);
    socket.send = text => {
      if (!text.startsWith('["EVENT"')) return send(text);
      link.published++;
      if (link.down) throw new Error('Synthetic relay failure');
      if (!link.silent) return send(text);
      link.silent = false; link.answer = () => send(text); link.reached();
    };
    return socket;
  } });
  await seller.command({ type: 'profile.create', passphrase: PASS }); await seller.command({ type: 'wallet.connect' });
  const first = await negotiate({ ...w, seller }), priorAd = buyer.snapshot.ads[0].key;
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '2000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 2);
  await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads.find(ad => ad.key !== priorAd).key });
  await until(() => seller.snapshot.sessions.length === 2);
  const sessionId = seller.snapshot.sessions.find(session => session.state === 'taken').id;
  await seller.command({ type: 'session.select', sessionId });
  await seller.command({ type: 'review.prepare', action: 'offer', sessionId, fiatMinorUnits: '2000', fiatScale: 2, paymentInstructions: 'Synthetic' });
  link.down = true;
  await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'), false);
  link.down = false; link.published = 0;
  const pending = () => seller.snapshot.sessions.find(item => item.id === sessionId).deliveryPending, before = pending();
  const reached = new Promise(resolve => { link.reached = resolve; }); link.silent = true;
  const chat = seller.controller.dispatch({ type: 'chat.send', tradeId: first, text: 'holds the slot' });
  await reached;
  const retried = seller.command({ type: 'delivery.retry', sessionId, rumorId: before.rumorId }, null);
  await new Promise(resolve => setTimeout(resolve, 100)); link.answer();
  assert.equal((await chat).ok, true);
  const result = await retried;
  assert.equal(result.ok, true, result.code); assert.equal(link.published, 2); assert.equal(pending(), null);
  await until(() => buyer.snapshot.sessions.find(item => item.id === sessionId)?.state === 'offered');
});
