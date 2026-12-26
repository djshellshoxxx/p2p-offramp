import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { transformWithOxc } from 'vite';
import { HOLD_BLOCKS, chainLagNote, holdNote, holdUntilBlock, latestHead } from '../src/localnet/hold-status.ts';
import { world, negotiate } from './support/localnet-resumption-fixture.mjs';

const word = value => BigInt(value).toString(16).padStart(64, '0');
const funded = trade => '0x' + [trade.seller, trade.escrowExpirySeconds, 1, trade.buyer, 0, trade.amountBaseUnits].map(word).join('');
const sendCalls = party => party.external.calls.filter(call => call.method === 'eth_sendTransaction').length;

test('a wallet rejection keeps the send marker, reports its block hold and re-enables nothing', async t => {
  const w = await world(t), { seller, chain } = w, tradeId = await negotiate(w);
  assert.equal(seller.snapshot.trades[0].canFund, true);
  await seller.command({ type: 'review.prepare', action: 'fund', tradeId });
  chain.hold = async ({ method }) => { if (method === 'eth_sendTransaction') throw Object.assign(new Error('User rejected the request.'), { code: 4001 }); };
  const refused = await seller.command({ type: 'review.confirm', reviewId: seller.snapshot.review.id }, false);
  assert.equal(refused.code, 'BROADCAST_UNKNOWN');
  const held = () => {
    const trade = seller.snapshot.trades[0];
    assert.equal(trade.intents.length, 1);
    const [intent] = trade.intents;
    assert.equal(intent.state, 'broadcast-unknown'); assert.equal(intent.hash, null);
    // The fixture chain stands still at block 16, where the request was prepared.
    assert.equal(intent.holdUntilBlock, String(16 + HOLD_BLOCKS)); assert.equal(intent.latestBlock, '16');
    assert.equal(holdNote(intent), 'Hold: 12 more blocks. Nothing was resent. Chain time decides release/refund; a block must be mined.');
    for (const gate of ['canFund', 'canApprove', 'canRelease', 'canRefund', 'canArchive']) assert.equal(trade[gate], false, gate);
  };
  held();
  chain.hold = null;
  await seller.command({ type: 'refresh' }); await seller.command({ type: 'refresh' });
  held();
  await seller.command({ type: 'review.prepare', action: 'fund', tradeId }, false);
  assert.equal(chain.counts.sends, 0); assert.equal(sendCalls(seller), 1, 'only the one refused request ever reached the wallet');
});

test('a refund that waits for chain time reports how far the chain trails this device, and stays closed', async t => {
  const w = await world(t), { seller, chain } = w, tradeId = await negotiate(w), trade = seller.snapshot.trades[0];
  assert.equal(trade.chainLagSeconds, 0); assert.equal(chainLagNote(trade), null);
  chain.escrows.set(tradeId, funded(trade));
  chain.now = Number(trade.escrowExpirySeconds) + 10; chain.lag = 600;
  await seller.command({ type: 'refresh' });
  const late = seller.snapshot.trades[0];
  assert.equal(late.chainState, 'funded'); assert.equal(late.canRefund, false); assert.equal(late.chainLagSeconds, 600);
  assert.match(chainLagNote(late), /10 minutes behind this device's clock.*a block must be mined/);
  chain.lag = 0;
  await seller.command({ type: 'refresh' });
  assert.equal(seller.snapshot.trades[0].canRefund, true); assert.equal(chainLagNote(seller.snapshot.trades[0]), null);
});

test('an unreadable latest block only removes the count, never the refresh or an exit', async t => {
  const w = await world(t), { seller, chain } = w, tradeId = await negotiate(w);
  chain.escrows.set(tradeId, funded(seller.snapshot.trades[0]));
  const request = seller.external.request;
  // Only the display read asks for `latest` during this refresh; damage just its height.
  seller.external.request = async input => {
    const output = await request(input);
    return input.method === 'eth_getBlockByNumber' && input.params[0] === 'latest' ? { ...output, number: 'not a number' } : output;
  };
  await seller.command({ type: 'refresh' });
  const trade = seller.snapshot.trades[0];
  assert.equal(trade.chainLagSeconds, null); assert.equal(trade.canRelease, true); assert.equal(chainLagNote(trade), null);
});

test('the notes state bounded facts and stay silent on anything unreadable', () => {
  assert.equal(holdUntilBlock(JSON.stringify({ preparedAtBlock: '42' })), '54');
  for (const bad of ['', '{}', 'null', '{"preparedAtBlock":42}', '{"preparedAtBlock":"-1"}']) assert.equal(holdUntilBlock(bad), null, bad);
  assert.deepEqual(latestHead({ number: '0x10', timestamp: '0x64' }, 160), { block: '16', lagSeconds: 60 });
  for (const bad of [null, undefined, {}, { number: '0x10' }, { number: 16, timestamp: 1 }, { number: '0x', timestamp: '0x1' }]) assert.equal(latestHead(bad, 1), null);
  assert.equal(holdNote({}), null);
  assert.match(holdNote({ holdUntilBlock: '54', latestBlock: null }), /^Hold: until block 54\. Nothing was resent\./);
  assert.match(holdNote({ holdUntilBlock: '54', latestBlock: '53' }), /^Hold: 1 more block\. Nothing was resent\./);
  assert.match(holdNote({ holdUntilBlock: '54', latestBlock: '3' }), /^Hold: 12 more blocks\./, 'an older read cannot inflate the hold');
  assert.match(holdNote({ holdUntilBlock: '54', latestBlock: '54' }), /block 54 was reached\. Nothing was resent\. Refresh/);
  for (const row of [{ chainState: 'absent', chainLagSeconds: 900 }, { chainState: 'funded', chainLagSeconds: 59 },
    { chainState: 'funded', chainLagSeconds: -900 }, { chainState: 'funded', chainLagSeconds: null }, { chainState: 'funded' }]) assert.equal(chainLagNote(row), null);
});

test('every trade card renders the notes from its own trade, with no control in them', async () => {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  assert.ok(source.includes('notes={() => <TradeNotes trade={trade} />}'));
  assert.ok(source.includes('{notes?.()}'));
  const start = source.indexOf('function TradeNotes('), body = source.slice(start, source.indexOf('\n}\n', start) + 2);
  const { code } = await transformWithOxc(body, 'TradeNotes.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });
  const context = { holdNote, chainLagNote, React: { Fragment: 'fragment' }, jsx: (type, props, ...children) => ({ type, props, children }) };
  runInNewContext(`${code}\nglobalThis.render = TradeNotes;`, context);
  const shown = JSON.stringify(context.render({ trade: { chainState: 'funded', chainLagSeconds: 600,
    intents: [{ id: 'a', action: 'release', holdUntilBlock: '28', latestBlock: '16' }, { id: 'b', action: 'fund' }] } }));
  assert.match(shown, /Hold: 12 more blocks/); assert.match(shown, /release/); assert.doesNotMatch(shown, /"fund"/);
  assert.match(shown, /10 minutes behind/); assert.doesNotMatch(shown, /"button"|onClick/);
});
