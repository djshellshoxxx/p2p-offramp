import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { transformWithOxc } from 'vite';
import { DEFAULT_HISTORY_MESSAGES, encodeMessage, HISTORY_FORMAT, MESSAGE_FORMAT } from '../../../packages/messaging/index.ts';
import { createLocalNobleNostrProvider, createTradeChat } from '../../../packages/nostr-crypto/index.ts';
import { decodeBase64url, decodeIdentityPayload, encodeBase64url } from '../../../packages/schemas/index.ts';
import { EncryptedVaultService } from '../../../packages/storage/index.ts';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { PASS, world, negotiate, until } from './support/localnet-resumption-fixture.mjs';

const offer = sessionId => ({ type: 'review.prepare', action: 'offer', sessionId, fiatMinorUnits: '1000', fiatScale: 2, paymentInstructions: 'Synthetic private details' });
async function take({ seller, buyer }) {
  const ads = new Set(buyer.snapshot.ads.map(ad => ad.key)), known = new Set(seller.snapshot.sessions.map(session => session.id));
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  const ad = () => buyer.snapshot.ads.find(item => !ads.has(item.key));
  await until(ad, 'advert');
  await buyer.command({ type: 'ad.take', adKey: ad().key });
  const session = () => seller.snapshot.sessions.find(item => !known.has(item.id));
  await until(session, 'session');
  return session().id;
}
const at = (party, id) => party.snapshot.sessions.find(session => session.id === id);

test('an offer that arrives too late is reported on its own negotiation only, and Cancel still ends it', async t => {
  const w = await world(t), { seller, buyer, chain, hub } = w;
  const late = await take(w), other = await take(w);
  await seller.command({ type: 'session.select', sessionId: late });
  await seller.command(offer(late));
  hub.delayNext();
  await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'));
  assert.equal(at(buyer, late).refusedOffer, null);
  chain.now += 1000; // past the offer's deadline, inside the listing's hour
  const events = hub.events.length, before = { ...chain.counts };
  hub.deliverDelayed();
  await until(() => at(buyer, late).refusedOffer !== null, 'refusal notice');
  assert.equal(at(buyer, late).refusedOffer, 'EXPIRED'); assert.equal(at(buyer, late).state, 'taken');
  assert.equal(at(buyer, other).refusedOffer, null);
  assert.ok(seller.snapshot.sessions.every(session => session.refusedOffer === null));
  assert.doesNotMatch(JSON.stringify(buyer.snapshot), /Synthetic private details/);
  assert.equal(buyer.snapshot.trades.length, 0);
  assert.equal(hub.events.length, events, 'a refusal sends nothing on its own'); assert.deepEqual(chain.counts, before);

  await buyer.command({ type: 'session.select', sessionId: late });
  const { endId, tradeId } = at(buyer, late);
  await buyer.command({ type: 'session.cancel', sessionId: late, endId, tradeId });
  assert.equal(at(buyer, late).state, 'cancelled'); assert.equal(at(buyer, late).refusedOffer, null);
  await buyer.command({ type: 'profile.lock' });
  assert.deepEqual(buyer.snapshot.sessions, []);
});

/** Fill a locked profile's saved chat with authentic, signed messages in one commit: sending them one by one is quadratic. */
async function seedHistory(party, profileId, tradeId, counterparty, count) {
  const vault = new EncryptedVaultService(party.store, crypto, { lifecycle: false });
  try {
    const opened = await vault.unlock(profileId, PASS); assert.ok(opened.ok);
    const { sessionId, revision } = opened.value;
    const rows = await vault.list(sessionId, 'identity'); assert.ok(rows.ok);
    const identity = decodeIdentityPayload(rows.value[0].payload), secret = decodeBase64url(identity.secretKey, 32, 32), self = identity.publicKey;
    const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-local-v1', tradeId };
    const chat = createTradeChat({ binding, participants: [self, counterparty], selfPublicKey: self, provider: createLocalNobleNostrProvider(), now: () => 1_800_000_000 });
    assert.ok(chat.ok);
    const operations = [];
    for (let index = 1; index <= count; index++) {
      const id = index.toString(16).padStart(32, '0');
      const message = encodeMessage({ format: MESSAGE_FORMAT, version: 1, binding, termsHash: tradeId, messageId: id, sender: self, recipient: counterparty, kind: 'text', createdAt: 1, body: `seeded ${index}` });
      assert.ok(message.ok);
      const sent = await chat.value.send(new TextDecoder().decode(message.value), secret); assert.ok(sent.ok);
      operations.push({ op: 'put', record: { id, kind: 'chat', schemaVersion: 1, payload: encodeBase64url(new TextEncoder().encode(JSON.stringify({ format: HISTORY_FORMAT, version: 1,
        conversationId: chat.value.conversationId, receivedSequence: index, receivedAt: 1, wrap: sent.value.selfWrap }))) } });
    }
    const saved = await vault.commit(sessionId, revision, operations); assert.ok(saved.ok, JSON.stringify(saved));
  } finally { vault.dispose(); }
}

test('a full chat history is reported when it drops an inbound message, refuses a send with its own code and leaves the exits open', async t => {
  const w = await world(t), { seller, buyer, chain, hub } = w, tradeId = await negotiate(w), trade = seller.snapshot.trades[0];
  const { profileId } = seller.snapshot, own = () => seller.snapshot.trades[0];
  await seller.command({ type: 'profile.lock' });
  await seedHistory(seller, profileId, tradeId, buyer.snapshot.publicKey, DEFAULT_HISTORY_MESSAGES - 1);
  await seller.command({ type: 'profile.unlock', profileId, passphrase: PASS });
  await seller.command({ type: 'wallet.connect' });
  await until(() => own().chat.length === DEFAULT_HISTORY_MESSAGES - 1, 'history loaded beside the command'); assert.equal(own().chatRefusal, null);

  await buyer.command({ type: 'chat.send', tradeId, text: 'last one that fits' });
  await until(() => own().chatRefusal !== null && seller.snapshot.phase === 'ready', 'full history');
  assert.equal(own().chatRefusal, 'CHAT_HISTORY_FULL'); assert.equal(own().chat.at(-1).text, 'last one that fits');
  const calls = hub.events.length;
  const get = seller.store.get.bind(seller.store); let reads = 0;
  seller.store.get = async (...args) => { reads++; return get(...args); };
  await buyer.command({ type: 'chat.send', tradeId, text: 'dropped by the seller' });
  assert.equal(hub.events.length, calls + 1);
  await until(() => reads === 1, 'the dropped message'); await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(seller.snapshot.phase, 'ready');
  assert.equal(own().chat.length, DEFAULT_HISTORY_MESSAGES); assert.equal(own().chatRefusal, 'CHAT_HISTORY_FULL');
  assert.doesNotMatch(JSON.stringify(seller.snapshot), /dropped by the seller/);
  assert.equal(buyer.snapshot.trades[0].chatRefusal, null, 'the notice describes this profile only');

  const events = hub.events.length;
  assert.equal((await seller.command({ type: 'chat.send', tradeId, text: 'one too many' }, false)).code, 'CHAT_HISTORY_FULL');
  assert.equal(hub.events.length, events, 'a refused message is never published');
  const word = value => BigInt(value).toString(16).padStart(64, '0');
  chain.escrows.set(tradeId, '0x' + [trade.seller, trade.escrowExpirySeconds, 1, trade.buyer, 0, trade.amountBaseUnits].map(word).join(''));
  await seller.command({ type: 'refresh' });
  assert.equal(own().chatRefusal, 'CHAT_HISTORY_FULL'); assert.equal(own().canRelease, true);
});

test('the refusal notice names a fixed reason, points to Cancel and has no control of its own', async () => {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function Sessions('), source.indexOf('/** The Worker issues a new one-shot review ID'));
  const { code } = await transformWithOxc(body, 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });
  const scope = { jsx: (type, props, ...children) => ({ type, props, children }) };
  runInNewContext(`${code}\nglobalThis.render = Sessions;`, scope);
  const render = refusedOffer => JSON.stringify(scope.render({ snapshot: { sessions: [{ id: 'active', role: 'buyer', state: 'taken', selected: false, refusedOffer }] }, busy: false, send() { assert.fail('rendering sends nothing'); } }));
  for (const refusal of ['REVIEW_FAILED', 'AD_MISMATCH', 'TERMS_MISMATCH', 'EXPIRED']) {
    const shown = render(refusal);
    assert.match(shown, new RegExp(refusal)); assert.match(shown, /use Cancel negotiation under End this negotiation/);
    assert.match(shown, /nothing was signed or sent/); assert.doesNotMatch(shown, /undefined|null, You/);
  }
  assert.doesNotMatch(render(null), /was refused here/);
  assert.match(source, /error === 'CHAT_HISTORY_FULL'/);
});
