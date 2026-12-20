import test from 'node:test';
import assert from 'node:assert/strict';
import { EncryptedVaultService } from '../../../packages/storage/index.ts';
import { decodeBase64url, encodeBase64url } from '../../../packages/schemas/index.ts';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { world, negotiate, PASS, until } from './support/localnet-resumption-fixture.mjs';

async function twoTrades(w) {
  const first = await negotiate(w);
  const { seller, buyer } = w;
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
  await buyer.command({ type: 'review.prepare', action: 'accept', sessionId });
  await buyer.command(confirmManualRisk(buyer.snapshot.review, 'buyer'));
  await until(() => seller.snapshot.trades.every(trade => trade.peerAcceptance === 'both-verified'));
  return first;
}

async function damageHistory(seller, profileId, mode) {
  const vault = new EncryptedVaultService(seller.store, crypto, { lifecycle: false });
  try {
    const session = await vault.unlock(profileId, PASS); assert.ok(session.ok);
    const rows = await vault.list(session.value.sessionId, 'chat'); assert.ok(rows.ok);
    assert.equal(rows.value.length, 1);
    const [record] = rows.value;
    const data = JSON.parse(new TextDecoder().decode(decodeBase64url(record.payload, 1, 262144)));
    if (mode === 'unsupported') data.version++;
    else data.wrap.content += 'invalid';
    const payload = encodeBase64url(new TextEncoder().encode(JSON.stringify(data)));
    const saved = await vault.commit(session.value.sessionId, session.value.revision, [{ op: 'put', record: { ...record, payload } }]);
    assert.ok(saved.ok);
  } finally { vault.dispose(); }
}

for (const mode of ['unsupported', 'tampered']) test(`${mode} encrypted history cannot hide another funded trade or authorize chat`, async t => {
  const w = await world(t), { seller, chain } = w, first = await twoTrades(w), profileId = seller.snapshot.profileId;
  await seller.command({ type: 'chat.send', tradeId: first, text: 'Synthetic private message' });
  assert.equal(seller.snapshot.trades.find(trade => trade.id === first).chat.length, 1);
  const word = value => BigInt(value).toString(16).padStart(64, '0');
  for (const trade of seller.snapshot.trades) {
    chain.escrows.set(trade.id, '0x' + [trade.seller, trade.escrowExpirySeconds, 1, trade.buyer, 0, trade.amountBaseUnits].map(word).join(''));
    if (mode === 'tampered') chain.now = Number(trade.escrowExpirySeconds);
  }
  await seller.command({ type: 'profile.lock' });
  w.hub.events.length = 0; // Exercise only persisted history, without relay redelivery.
  await damageHistory(seller, profileId, mode);
  const original = await seller.store.get(profileId), before = { ...chain.counts };
  await seller.command({ type: 'profile.unlock', profileId, passphrase: PASS });
  const connected = await seller.command({ type: 'wallet.connect' }, null);
  assert.deepEqual(connected.snapshot.trades.map(trade => trade.chainState), ['funded', 'funded']);
  assert.equal(connected.ok, true);
  assert.equal(connected.snapshot.error, null);
  for (const trade of connected.snapshot.trades) {
    assert.equal(trade.chatUnavailable, mode === 'unsupported' || trade.id === first);
    assert.deepEqual(trade.chat, []);
    assert.equal(trade.canRelease, mode === 'unsupported');
    assert.equal(trade.canRefund, mode === 'tampered');
  }
  await seller.command({ type: 'refresh' });
  assert.doesNotMatch(JSON.stringify(seller.snapshot), /Synthetic private message/);
  const beforeEvents = w.hub.events.length;
  await seller.command({ type: 'chat.send', tradeId: first, text: 'must not be sent' }, false);
  assert.equal(w.hub.events.length, beforeEvents, 'a direct request cannot bypass chat authentication');
  assert.deepEqual(await seller.store.get(profileId), original, 'no repair or rewrite of unavailable history');
  const tradeId = seller.snapshot.trades[1].id;
  if (mode === 'unsupported') await seller.command({ type: 'review.prepare', action: 'release', tradeId, fiatReceiptConfirmed: true });
  else await seller.command({ type: 'review.prepare', action: 'refund', tradeId });
  assert.equal(seller.snapshot.review.action, mode === 'unsupported' ? 'release' : 'refund');
  assert.deepEqual(chain.counts, { ...before, connects: before.connects + 1 });
});

test('a profile conflict during the chat scan still locks the vault after all native reads', async t => {
  const w = await world(t), { seller, chain } = w;
  await twoTrades(w);
  const profileId = seller.snapshot.profileId;
  await seller.command({ type: 'profile.lock' });
  w.hub.events.length = 0;
  await seller.command({ type: 'profile.unlock', profileId, passphrase: PASS });
  const observed = new Set(), get = seller.store.get.bind(seller.store);
  chain.hold = async ({ method, params }) => {
    if (method === 'eth_call') observed.add(params[0].data.slice(10));
  };
  let readsAtConflict;
  seller.store.get = async id => {
    if (observed.size) {
      readsAtConflict ??= new Set(observed);
      return undefined; // Simulate a removed profile during the G02 freshness check in chat.list.
    }
    return get(id);
  };
  const result = await seller.command({ type: 'wallet.connect' }, false);
  assert.equal(readsAtConflict.size, 2);
  assert.ok(['CONFLICT', 'LOCKED'].includes(result.code));
  assert.equal(result.snapshot.phase, 'locked');
  assert.deepEqual(result.snapshot.trades, []);
  assert.equal(chain.counts.sends, 0);
});
