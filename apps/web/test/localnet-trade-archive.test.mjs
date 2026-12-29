import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { transformWithOxc } from 'vite';
import { parseLocalnetCommand } from '../src/localnet/validation.ts';
import { EncryptedVaultService } from '../../../packages/storage/index.ts';
import { CandidatePeerReplayLedger } from '../../../packages/wallet/localnet.ts';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { PASS, world, negotiate, until } from './support/localnet-resumption-fixture.mjs';

const LIMIT = 8;
const word = value => BigInt(value).toString(16).padStart(64, '0');
/** Escrow storage as getTrade returns it. Status: 1 funded, 2 released, 3 refunded. */
const escrow = (trade, status) => '0x' + [trade.seller, trade.escrowExpirySeconds, status, trade.buyer, 0, trade.amountBaseUnits].map(word).join('');
const archive = tradeId => ({ type: 'trade.archive', tradeId, confirmed: true });
const byId = (party, id) => party.snapshot.trades.find(trade => trade.id === id);
const refused = async (party, id, code = 'TRADE_NOT_ARCHIVABLE') => {
  const result = await party.command(archive(id), false);
  assert.equal(result.code, code); assert.ok(byId(party, id), 'the record is kept');
};
/** One full advert, take, offer and acceptance beside earlier rounds. */
async function round({ seller, buyer }) {
  const adverts = new Set(buyer.snapshot.ads.map(ad => ad.key)), known = new Set(seller.snapshot.trades.map(trade => trade.id));
  const earlier = new Set(seller.snapshot.sessions.map(session => session.id));
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  const next = () => buyer.snapshot.ads.find(ad => !adverts.has(ad.key));
  await until(next, 'new advert');
  await buyer.command({ type: 'ad.take', adKey: next().key });
  const session = () => seller.snapshot.sessions.find(item => !earlier.has(item.id));
  await until(session, 'new session');
  const sessionId = session().id;
  await seller.command({ type: 'session.select', sessionId });
  await seller.command({ type: 'review.prepare', action: 'offer', sessionId, fiatMinorUnits: '1000', fiatScale: 2, paymentInstructions: 'Synthetic' });
  await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'));
  const { id } = seller.snapshot.trades.find(trade => !known.has(trade.id));
  await until(() => byId(buyer, id)?.peerAcceptance === 'seller-verified', 'offer');
  await buyer.command({ type: 'review.prepare', action: 'accept', sessionId });
  await buyer.command(confirmManualRisk(buyer.snapshot.review, 'buyer'));
  await until(() => byId(seller, id)?.peerAcceptance === 'both-verified', 'acceptance');
  return id;
}
async function stored(party, work) {
  const { profileId } = party.snapshot;
  await party.command({ type: 'profile.lock' });
  const vault = new EncryptedVaultService(party.store, crypto, { lifecycle: false });
  try {
    const opened = await vault.unlock(profileId, PASS); assert.ok(opened.ok);
    const listed = await vault.list(opened.value.sessionId); assert.ok(listed.ok);
    await work(listed.value, vault, opened.value);
  } finally { vault.dispose(); }
  await party.command({ type: 'profile.unlock', profileId, passphrase: PASS });
}
/** The replay ledger refuses these terms: a live tombstone, or a deadline at or below its retirement mark. */
async function blocked(vault, session, id, acceptBefore, now) {
  const ledger = new CandidatePeerReplayLedger(vault, session);
  try {
    const status = await ledger.status(id, String(now), acceptBefore);
    assert.ok(status.ok && status.value.tombstoned, 'archived terms stay blocked');
  } finally { ledger.dispose(); }
}

test('the archive command names one trade and carries an explicit confirmation', () => {
  const valid = archive('ab'.repeat(32));
  assert.deepEqual(parseLocalnetCommand(valid), valid);
  for (const invalid of [{ confirmed: false }, { confirmed: 'yes' }, { confirmed: undefined }, { tradeId: 'AB'.repeat(32) }, { tradeId: '' }, { force: true }])
    assert.throws(() => parseLocalnetCommand({ ...valid, ...invalid }));
  assert.throws(() => parseLocalnetCommand({ type: valid.type, tradeId: valid.tradeId }));
});

test('nine rounds succeed once expired unfunded trades are archived, and only the archived records leave the vault', async t => {
  const w = await world(t), { seller, buyer, chain } = w, ids = [];
  for (let index = 0; index < LIMIT; index++) { ids.push(await round(w)); chain.now += 1000; }
  const before = { ...chain.counts }, deadline = byId(seller, ids[0]).acceptBeforeSeconds;
  for (const party of [seller, buyer]) {
    assert.deepEqual(party.snapshot.tradeCapacity, { used: LIMIT, limit: LIMIT });
    await party.command({ type: 'refresh' });
    assert.equal(byId(party, ids[0]).canArchive, true);
    await party.command(archive(ids[0]));
    assert.equal(byId(party, ids[0]), undefined);
    assert.equal(party.snapshot.sessions.some(session => session.tradeId === ids[0]), false);
    assert.deepEqual(party.snapshot.tradeCapacity, { used: LIMIT - 1, limit: LIMIT });
    assert.equal((await party.command(archive(ids[0]), false)).code, 'TRADE_NOT_FOUND');
  }
  assert.deepEqual(chain.counts, before, 'archiving never opens the wallet');
  const ninth = await round(w);
  for (const party of [seller, buyer]) {
    await stored(party, async (records, vault, session) => {
      assert.equal(records.filter(record => record.kind === 'trade').length, LIMIT);
      const holding = id => records.filter(record => record.kind === 'preference' &&
        /exchange-history|sellerWithholdingAcknowledged/.test(Buffer.from(record.payload, 'base64url').toString()) &&
        Buffer.from(record.payload, 'base64url').toString().includes(id)).length;
      assert.equal(holding(ids[0]), 0, 'checkpoint and consent are deleted with the trade');
      assert.equal(holding(ids[1]), 2, 'other trades keep both');
      await blocked(vault, session, ids[0], deadline, chain.now);
    });
    assert.deepEqual(new Set(party.snapshot.trades.map(trade => trade.id)), new Set([...ids.slice(1), ninth]));
  }
});

test('a trade that can still be funded is refused up to the exact acceptance deadline of the latest block', async t => {
  const w = await world(t), { seller, buyer, chain } = w, id = await negotiate(w);
  await refused(seller, id);
  const deadline = Number(byId(seller, id).acceptBeforeSeconds);
  // The device clock is past the deadline, but the latest block is one second short of it.
  chain.now = deadline + 50; chain.lag = 51;
  await refused(seller, id); await refused(buyer, id);
  // The finalized block may trail: the latest block decides, because no later block can fund.
  chain.lag = 50; chain.finalizedLag = 100;
  await seller.command(archive(id)); await buyer.command(archive(id));
});

test('a funded trade is never archivable, even past every deadline or when only the latest block shows it', async t => {
  const w = await world(t), { seller, buyer, chain } = w, id = await negotiate(w), trade = byId(seller, id);
  chain.now = Number(trade.escrowExpirySeconds) + 1000; chain.finalizedLag = 1;
  const request = seller.external.request;
  seller.external.request = async input => input.method === 'eth_call' && input.params[1].blockHash === `0x${'13'.repeat(32)}`
    ? escrow(trade, 1) : request(input);
  await refused(seller, id);
  seller.external.request = request;
  chain.finalizedLag = 0; chain.escrows.set(id, escrow(trade, 1));
  for (const party of [seller, buyer]) {
    await party.command({ type: 'refresh' });
    assert.equal(byId(party, id).canArchive, false);
    await refused(party, id);
  }
  assert.equal(byId(seller, id).canRefund, true, 'the refund exit is untouched');
});

test('a reorganized finalized block refuses an unfunded archive', async t => {
  const w = await world(t), { seller, chain } = w, id = await negotiate(w);
  chain.now += 1000; chain.finalizedLag = 1;
  const request = seller.external.request;
  let latestSeen = false;
  seller.external.request = async input => {
    if (input.method === 'eth_call' && input.params[1].blockHash === `0x${'13'.repeat(32)}`) latestSeen = true;
    const output = await request(input);
    return latestSeen && input.method === 'eth_getBlockByNumber' && input.params[0] === '0x10' ? { ...output, hash: `0x${'77'.repeat(32)}` } : output;
  };
  const result = await seller.command(archive(id), false);
  assert.ok(latestSeen); assert.ok(byId(seller, id)); assert.notEqual(result.code, 'LOCKED');
});

test('an outstanding or unverified transaction blocks archiving, also when the escrow already looks settled', async t => {
  const w = await world(t), { seller, chain } = w, id = await negotiate(w), trade = byId(seller, id);
  chain.escrows.set(id, escrow(trade, 1));
  await seller.command({ type: 'refresh' });
  await seller.command({ type: 'review.prepare', action: 'release', tradeId: id, fiatReceiptConfirmed: true });
  assert.equal((await seller.command(archive(id), false)).code, 'REVIEW_PENDING');
  await seller.command({ type: 'review.confirm', reviewId: seller.snapshot.review.id });
  assert.equal(chain.counts.sends, 1);
  chain.escrows.set(id, escrow(trade, 2));
  await refused(seller, id);
  assert.equal(byId(seller, id).chainState, 'released');
  assert.equal(byId(seller, id).canArchive, false);
  assert.equal(chain.counts.sends, 1);
});

test('a settled trade archives with a cancelled attempt in the journal, and the profile still opens and recovers', async t => {
  for (const status of [2, 3]) {
    const w = await world(t), { seller, buyer, chain } = w, id = await negotiate(w), trade = byId(seller, id);
    chain.escrows.set(id, escrow(trade, 1));
    await seller.command({ type: 'refresh' });
    await seller.command({ type: 'review.prepare', action: 'release', tradeId: id, fiatReceiptConfirmed: true });
    await seller.command({ type: 'review.cancel' });
    chain.escrows.set(id, escrow(trade, status));
    // Settled escrow needs no deadline: the acceptance window is still open here.
    await seller.command(archive(id)); await buyer.command(archive(id));
    let intents = 0;
    await stored(seller, records => { intents = records.filter(record => record.kind === 'journal').length; });
    assert.equal(intents, 1, 'transaction history is never deleted');
    assert.equal(seller.snapshot.trades.length, 0);
    await seller.command({ type: 'wallet.connect' });
    await seller.command({ type: 'refresh' });
    assert.equal(chain.counts.sends, 0);
  }
});

test('a terminal record that this session has not verified blocks archiving', async t => {
  const w = await world(t), { seller, chain } = w, id = await negotiate(w), trade = byId(seller, id), { profileId } = seller.snapshot;
  chain.escrows.set(id, escrow(trade, 1));
  await seller.command({ type: 'refresh' });
  await seller.command({ type: 'review.prepare', action: 'release', tradeId: id, fiatReceiptConfirmed: true });
  await seller.command({ type: 'review.cancel' });
  chain.escrows.set(id, escrow(trade, 2));
  await seller.command({ type: 'profile.lock' });
  await seller.command({ type: 'profile.unlock', profileId, passphrase: PASS });
  assert.equal(byId(seller, id).intents[0].state, 'failed');
  await refused(seller, id);
});

test('archived terms stay blocked: a live offer cannot be accepted again and the ledger holds a tombstone', async t => {
  const w = await world(t), { seller, buyer, chain } = w, id = await negotiate(w, { complete: false });
  const sessionId = buyer.snapshot.sessions[0].id, { acceptBeforeSeconds } = byId(buyer, id), before = { ...chain.counts };
  // The chain is ahead of this device, so only the durable record can refuse the still unexpired offer.
  chain.lag = -1000;
  await buyer.command(archive(id));
  assert.ok(chain.now < Number(acceptBeforeSeconds));
  assert.equal((await buyer.command({ type: 'review.prepare', action: 'accept', sessionId }, false)).ok, false);
  await seller.command(archive(id));
  assert.equal(buyer.snapshot.trades.length, 0);
  assert.deepEqual(chain.counts, before);
  for (const party of [buyer, seller]) {
    await stored(party, (_, vault, session) => blocked(vault, session, id, acceptBeforeSeconds, chain.now));
    // Unlocking replays the relay history. The deleted trade does not come back.
    await until(() => party.snapshot.phase === 'ready');
    assert.equal(party.snapshot.trades.length, 0);
  }
});

test('the archive control needs its own tick, names the backup, and sends one exact command', async () => {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function Trade('), source.indexOf('export function LocalnetRoot'));
  const { code } = await transformWithOxc(body, 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });
  const state = []; let index = 0;
  const context = { useState(initial) { const slot = index++; return [state[slot] ?? initial, value => { state[slot] = value; }]; }, useEffect() {},
    React: { Fragment: 'fragment' }, jsx: (type, props, ...children) => ({ type, props: { ...props, children } }) };
  runInNewContext(`${code}\nglobalThis.Trade = Trade; globalThis.ArchiveTrade = ArchiveTrade;`, context);
  const find = (node, predicate) => Array.isArray(node) ? node.map(child => find(child, predicate)).find(Boolean)
    : !node || typeof node !== 'object' ? undefined : predicate(node) ? node : find(node.props?.children, predicate);
  const id = 'ab'.repeat(32), calls = [], send = async command => { calls.push(structuredClone(command)); };
  const trade = { id, role: 'seller', chainState: 'released', intents: [], chat: [], approval: null };
  const card = canArchive => { index = 0; return find(context.Trade({ trade: { ...trade, canArchive }, busy: false, send }), node => node.type === context.ArchiveTrade); };
  assert.equal(card(false), undefined);
  assert.equal(card(true).props.tradeId, id);
  state.length = 0;
  const render = (busy = false) => { index = 0; return context.ArchiveTrade({ tradeId: id, settled: true, busy, send }); };
  const button = tree => find(tree, node => node.type === 'button');
  assert.match(JSON.stringify(render()), /encrypted backup.*permanently lose/s);
  assert.equal(button(render()).props.disabled, true);
  button(render()).props.onClick(); assert.deepEqual(calls, []);
  find(render(), node => node.type === 'input').props.onChange({ target: { checked: true } });
  assert.equal(button(render(true)).props.disabled, true);
  button(render()).props.onClick();
  assert.deepEqual(calls, [archive(id)]);
  assert.equal(button(render()).props.disabled, true, 'one tick allows one request');
});
