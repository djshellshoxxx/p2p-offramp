import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SettlementReceipt } from '../src/localnet/SettlementReceipt.tsx';

const hash = 'ab'.repeat(32);
const receipt = (patch = {}) => ({ hash: `0x${hash}`, block: '77', blockHash: `0x${'cd'.repeat(32)}`, recipient: '0x' + '3'.repeat(40),
  payer: '0x' + '2'.repeat(40), feeWei: '12', deferred: false, aggregateCredit: '123', observedBlock: '80',
  observedHash: `0x${'ef'.repeat(32)}`, ...patch });
const trade = (patch = {}) => ({ id: '11'.repeat(32), sessionId: 's1', role: 'seller', chainState: 'released', assetId: 'native',
  amountBaseUnits: '123', intents: [{ action: 'release', state: 'finalized', hash: `0x${hash}` }], settlement: receipt(), ...patch });
const render = row => renderToStaticMarkup(createElement(SettlementReceipt, { trade: row, busy: false, check: () => {} }));
const GUIDE = /Deferred credit recorded\. Check withdrawal history\./;
const NOTE = /This app cannot withdraw a deferred payout/;

test('a deferred receipt says how to claim the credit with the offline canonical EVM guide', () => {
  const html = render(trade({ settlement: receipt({ deferred: true }) }));
  assert.match(html, GUIDE);
  assert.match(html, NOTE);
  assert.match(html, /withdraw\(recipient, asset\)/);
  assert.match(html, /docs\/recovery\/CANONICAL-EVM\.md/);
  assert.match(html, /prepare-withdraw/);
  assert.match(html, /pays only the recorded recipient/);
});

test('the claim paragraph is absent for a direct payout receipt', () => {
  const html = render(trade());
  assert.match(html, /No deferred credit reported in this receipt\./);
  assert.doesNotMatch(html, NOTE);
  assert.doesNotMatch(html, /prepare-withdraw|CANONICAL-EVM/);
});

test('the claim paragraph is absent until a matching receipt is verified', () => {
  const unverified = render(trade({ settlement: null }));
  assert.doesNotMatch(unverified, NOTE);
  const mismatched = render(trade({ settlement: receipt({ hash: `0x${'00'.repeat(32)}`, deferred: true }) }));
  assert.doesNotMatch(mismatched, NOTE);
});
