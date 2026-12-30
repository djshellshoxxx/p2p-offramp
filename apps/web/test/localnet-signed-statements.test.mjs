import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LocalnetReviewReading } from '../src/localnet/LocalnetTradeFacts.tsx';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { negotiate, world } from './support/localnet-resumption-fixture.mjs';

const render = review => renderToStaticMarkup(createElement(LocalnetReviewReading, { fields: review.fields, assets: null, requests: review.walletRequests }));

test('an accept review shows both statements in full, exactly as the wallet is then asked to sign them', async t => {
  const w = await world(t), { seller, buyer } = w; await negotiate(w, { complete: false });
  await buyer.command({ type: 'review.prepare', action: 'accept', sessionId: buyer.snapshot.sessions[0].id });
  const { review } = buyer.snapshot, html = render(review);
  assert.equal(review.walletRequests.length, 2);
  assert.match(html, /Signature 1 of 2[\s\S]*TradeTerms[\s\S]*Signature 2 of 2[\s\S]*PeerAcceptance/);
  const second = html.slice(html.indexOf('data-statement="PeerAcceptance"'));
  for (const text of ['Your role', 'buyer (1)', 'Your messaging key', buyer.snapshot.publicKey, 'Peer messaging key', seller.snapshot.publicKey,
    'Valid until', new Date(Number(buyer.snapshot.trades[0].acceptBeforeSeconds) * 1000).toISOString(), buyer.snapshot.trades[0].id, w.addresses[1]]) assert.ok(second.includes(text), text);
  for (const request of review.walletRequests) for (const member of Object.values(JSON.parse(request.params[1]).message)) assert.ok(html.includes(String(member)), String(member));
  await buyer.command(confirmManualRisk(review, 'buyer'));
  assert.deepEqual(buyer.external.calls.filter(call => call.method === 'eth_signTypedData_v4').map(call => call.params), review.walletRequests.map(request => request.params));
});

test('an unreadable statement is shown as it is, and a transaction review lists no statement', () => {
  const html = render({ fields: [], walletRequests: [{ method: 'eth_signTypedData_v4', params: ['0x', '{"primaryType":<b>'] }] });
  assert.match(html, /data-statement="unreadable"/); assert.match(html, /&lt;b&gt;/); assert.match(html, /Cancel unless you know what it is/);
  assert.equal(render({ fields: [], walletRequests: [{ method: 'eth_sendTransaction', params: [{}] }] }), '');
});

test('the review screen passes the exact wallet requests to the reading', async () => {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  assert.ok(source.includes('<LocalnetReviewReading fields={review.fields} assets={config.network.assets} requests={review.walletRequests} />'));
});
