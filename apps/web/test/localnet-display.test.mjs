import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { transformWithOxc } from 'vite';
import { formatUnits } from '../src/ui/trade/trade-terms-display.ts';
import * as display from '../src/localnet/display.ts';
import { LocalnetAssetsContext, LocalnetReviewReading, LocalnetTradeFacts } from '../src/localnet/LocalnetTradeFacts.tsx';
import { world, negotiate, until } from './support/localnet-resumption-fixture.mjs';

const FORMAT = { locale: 'en-US', timeZone: 'UTC' };
const ASSETS = [{ id: 'native', decimals: 18 }, { id: 'test-usd', decimals: 6 }];
// 2026-01-01T00:00:00Z
const NEW_YEAR = '1767225600';
const markup = html => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ').trim();

test('exactDecimal is the one bigint decimal helper: exact, untrimmed integers, no float, null on any refusal', () => {
  for (const [units, decimals, expected] of [['0', 18, '0'], ['1', 18, '0.000000000000000001'], ['1500000000000000000', 18, '1.5'], ['25000000', 6, '25'],
    ['9007199254740993', 0, '9007199254740993'], ['123456789012345678901234567890', 18, '123456789012.34567890123456789'],
    [((1n << 256n) - 1n).toString(), 18, '115792089237316195423570985008687907853269984665640564039457.584007913129639935']]) {
    assert.equal(display.exactDecimal(units, decimals), expected, `${units}@${decimals}`);
    assert.deepEqual(formatUnits(units, decimals), { ok: true, value: expected }, 'same answer as the default app helper');
  }
  for (const [units, decimals] of [['', 18], ['01', 18], ['1.5', 18], ['-1', 18], ['1e18', 18], [' 1', 18], ['1', -1], ['1', 39], ['1', 1.5], ['1', Number.NaN],
    [(1n << 256n).toString(), 18], [undefined, 18], [10, 18], [null, 18]]) {
    assert.equal(display.exactDecimal(units, decimals), null, `${String(units)}@${String(decimals)}`);
  }
});

test('amounts carry the asset id and need the registry decimals for that asset', () => {
  assert.equal(display.exactAmount('10000000000000000', 'native', ASSETS), '0.01 native');
  assert.equal(display.exactAmount('2500', 'test-usd', ASSETS), '0.0025 test-usd');
  assert.equal(display.exactAmount('2500', 'unknown-token', ASSETS), null, 'no guessed decimals');
  assert.equal(display.exactAmount('2500', 'native', null), null, 'no registry, no reading');
  assert.equal(display.exactAmount('2500', 'constructor', ASSETS), null);
  assert.equal(display.exactAmount('2.5', 'native', ASSETS), null);
});

test('fiat reads as D.DD CUR from a numeric or review-field scale and refuses everything else', () => {
  assert.equal(display.fiatText('1000', 2, 'USD'), '10.00 USD');
  assert.equal(display.fiatText('1000', '2', 'USD'), '10.00 USD');
  assert.equal(display.fiatText('5', 2, 'EUR'), '0.05 EUR');
  assert.equal(display.fiatText('700', 0, 'JPY'), '700 JPY');
  for (const [minor, scale, currency] of [['1000', 7, 'USD'], ['1000', '7', 'USD'], ['1000', '12', 'USD'], ['1000', '', 'USD'], ['1000', 'x', 'USD'], ['1000', -1, 'USD'],
    ['1000', 2, 'usd'], ['1000', 2, 'US'], ['01', 2, 'USD'], ['1.0', 2, 'USD'], ['', 2, 'USD']]) {
    assert.equal(display.fiatText(minor, scale, currency), null, `${minor}/${scale}/${currency}`);
  }
});

test('a deadline reads as local time, and as time left only against a known chain time', () => {
  assert.match(display.localDateTime(NEW_YEAR, FORMAT), /^Jan 1, 2026, 12:00:00\sAM UTC$/);
  assert.match(display.localDateTime(NEW_YEAR, { locale: 'en-US', timeZone: 'America/New_York' }), /^Dec 31, 2025, 7:00:00\sPM EST$/);
  assert.match(display.localDateTime('0', FORMAT), /^Jan 1, 1970, 12:00:00\sAM UTC$/);
  const left = display.readDeadline(String(BigInt(NEW_YEAR) + 3_600n), NEW_YEAR, FORMAT);
  assert.equal(left.expired, false); assert.equal(left.remaining, '1 h remaining'); assert.match(left.local, /^Jan 1, 2026, 1:00:00\sAM UTC$/);
  assert.equal(display.readDeadline(String(BigInt(NEW_YEAR) + 90n), NEW_YEAR, FORMAT).remaining, '1 min 30 s remaining');
  // Expiry is inclusive, as in the default app: now equal to the deadline is expired.
  assert.deepEqual({ ...display.readDeadline(NEW_YEAR, NEW_YEAR, FORMAT) }, { local: display.localDateTime(NEW_YEAR, FORMAT), remaining: 'Expired', expired: true });
  assert.equal(display.readDeadline(NEW_YEAR, String(BigInt(NEW_YEAR) + 1n), FORMAT).expired, true);
  assert.equal(display.readDeadline(String(BigInt(NEW_YEAR) - 1n), NEW_YEAR, FORMAT).expired, true);
  // No chain time, or one that does not parse: local time alone, never a guessed countdown.
  for (const chain of [null, '', 'x', '01', '-1', '1.5', (1n << 64n).toString()]) {
    const reading = display.readDeadline(NEW_YEAR, chain, FORMAT);
    assert.equal(reading.remaining, null, String(chain)); assert.equal(reading.expired, false);
    assert.match(reading.local, /2026/);
  }
  // A deadline that is not a canonical u64, or that no Date can hold, has no reading at all.
  for (const target of ['', '01', '-1', '1.5', '1e9', ' 5', 'abc', (1n << 64n).toString(), '8640000000001']) {
    assert.equal(display.localDateTime(target, FORMAT), null, target);
    assert.equal(display.readDeadline(target, NEW_YEAR, FORMAT), null, target);
  }
  assert.notEqual(display.localDateTime('8640000000000', FORMAT), null, 'the last instant a Date holds');
  assert.equal(display.localDateTime(NEW_YEAR, { locale: 'not a locale', timeZone: 'UTC' }), null, 'a refused format never throws');
});

test('plain labels cover every protocol token the card prints and leave an unknown token unlabelled', () => {
  for (const token of ['none', 'seller-verified', 'both-verified', 'withdrawn', 'expired', 'invalid', 'recheck-required']) {
    assert.match(display.peerAcceptanceLabel(token), /^[A-Z].{15,}/, token);
  }
  for (const token of ['absent', 'funded', 'released', 'refunded', null]) assert.match(display.chainStateLabel(token), /^[A-Z].{15,}/, String(token));
  for (const token of ['prepared', 'broadcast-unknown', 'pending', 'confirmed', 'finalized', 'failed', 'reorged', 'expired', 'replaced']) {
    assert.match(display.intentStateLabel(token), /^[A-Z]/, token);
  }
  for (const token of ['approve', 'fund', 'release', 'refund']) assert.match(display.intentActionLabel(token), /^[A-Z]/, token);
  for (const token of ['', 'new-state', 'constructor', '__proto__', 'toString', 'hasOwnProperty', 'BOTH-VERIFIED']) {
    assert.equal(display.peerAcceptanceLabel(token), null, token); assert.equal(display.chainStateLabel(token), null, token);
    assert.equal(display.intentStateLabel(token), null, token); assert.equal(display.intentActionLabel(token), null, token);
  }
  // The uncertain submission must never read as sent or as failed.
  assert.match(display.intentStateLabel('broadcast-unknown'), /may have been sent, outcome unknown/i);
  // Seller and buyer wording stays neutral about who must act, and funded never claims a payment.
  assert.doesNotMatch(display.chainStateLabel('funded'), /paid|payment received/i);
});

test('a settled escrow state line never claims the crypto arrived, because a failed direct transfer leaves it as credit in the escrow', () => {
  for (const [token, party] of [['released', 'buyer'], ['refunded', 'seller']]) {
    const label = display.chainStateLabel(token);
    assert.match(label, new RegExp(`to the ${party}\\b`), `${token} still names who the escrow settled with`);
    assert.doesNotMatch(label, /crypto (?:to|back to) the/i, `${token} does not say the crypto was delivered`);
    assert.doesNotMatch(label, /\b(?:arrived|delivered|received|sent)\b/i, token);
    assert.match(label, /payout may be waiting as credit in the escrow/i, `${token} says the payout may be a credit`);
    assert.match(label, /settlement receipt/i, `${token} points to the receipt`);
  }
});

const trade = patch => ({ assetId: 'native', amountBaseUnits: '10000000000000000', fiatCurrency: 'USD', fiatMinorUnits: '1000', fiatScale: 2,
  acceptBeforeSeconds: String(BigInt(NEW_YEAR) + 900n), escrowExpirySeconds: String(BigInt(NEW_YEAR) + 3_600n), peerAcceptance: 'both-verified',
  chainState: 'absent', chainTimeSeconds: NEW_YEAR, intents: [], ...patch });
const byLabel = rows => Object.fromEntries(rows.map(row => [row.label, row.lines]));

test('trade rows give exact amounts, local deadlines against chain time and plain words, each beside its raw value', () => {
  const rows = byLabel(display.tradeFactRows(trade(), ASSETS, FORMAT));
  assert.deepEqual(rows['Crypto amount'], ['0.01 native (10000000000000000 base units at 18 decimals)']);
  assert.deepEqual(rows['Fiat amount'], ['10.00 USD (1000 minor units at 2 decimal places)']);
  assert.match(rows['Accept terms before'][0], /^Jan 1, 2026, 12:15:00\sAM UTC · 15 min remaining by the last chain time read \(1767226500 Unix seconds\)$/);
  assert.match(rows['Refund available after'][0], /^Jan 1, 2026, 1:00:00\sAM UTC · 1 h remaining by the last chain time read \(1767229200 Unix seconds\)$/);
  assert.deepEqual(rows['Acceptance status'], ['Both wallet acceptances are verified (both-verified)']);
  assert.deepEqual(rows['Escrow status'], ['No escrow has been funded for these terms yet (absent)']);
  assert.equal(rows.Transactions, undefined, 'no transactions, no row');
  assert.deepEqual(display.tradeFactRows(trade(), ASSETS, FORMAT).map(row => row.label),
    ['Crypto amount', 'Fiat amount', 'Accept terms before', 'Refund available after', 'Acceptance status', 'Escrow status']);
  // Raw rows on the card use other labels, so a reading can never shadow a raw row.
  for (const label of Object.keys(rows)) assert.equal(['Asset and amount', 'Fiat amount ', 'Acceptance deadline', 'Refund deadline', 'Peer acceptance'].includes(label), false, label);

  const funded = byLabel(display.tradeFactRows(trade({ chainState: 'funded', peerAcceptance: 'seller-verified', intents: [
    { id: 'a', action: 'approve', state: 'finalized', hash: null }, { id: 'b', action: 'fund', state: 'broadcast-unknown', hash: null },
    { id: 'c', action: 'mystery', state: 'finalized', hash: null }, { id: 'd', action: 'fund', state: 'new-state', hash: null }] }), ASSETS, FORMAT));
  assert.match(funded['Escrow status'][0], /^The escrow is funded .* \(funded\)$/);
  assert.match(funded['Acceptance status'][0], /^The seller's wallet acceptance is verified\. The buyer's is still missing \(seller-verified\)$/);
  assert.deepEqual(funded.Transactions, ['Token allowance: Final (approve · finalized)', 'Funding: May have been sent, outcome unknown (fund · broadcast-unknown)',
    'mystery · finalized', 'fund · new-state'], 'unknown action or state shows raw only');

  const noChain = byLabel(display.tradeFactRows(trade({ chainState: null, chainTimeSeconds: null }), ASSETS, FORMAT));
  assert.match(noChain['Accept terms before'][0], /chain time not read yet \(1767226500 Unix seconds\)$/);
  assert.deepEqual(noChain['Escrow status'], ['The escrow has not been read from the chain yet (unverified)']);
  const past = byLabel(display.tradeFactRows(trade({ chainTimeSeconds: String(BigInt(NEW_YEAR) + 7_200n) }), ASSETS, FORMAT));
  assert.match(past['Refund available after'][0], /· Expired by the last chain time read \(/);
});

test('any parse failure leaves the raw value alone, never a partial or guessed reading', () => {
  const bad = byLabel(display.tradeFactRows(trade({ amountBaseUnits: '1.5', fiatMinorUnits: '01', acceptBeforeSeconds: '12abc', escrowExpirySeconds: '',
    peerAcceptance: 'new-token', chainState: 'new-state' }), ASSETS, FORMAT));
  assert.deepEqual(bad['Crypto amount'], ['1.5 base units · native']);
  assert.deepEqual(bad['Fiat amount'], ['01 minor units · USD · scale 2']);
  assert.deepEqual(bad['Accept terms before'], ['12abc Unix seconds']);
  assert.deepEqual(bad['Refund available after'], [' Unix seconds']);
  assert.deepEqual(bad['Acceptance status'], ['new-token']);
  assert.deepEqual(bad['Escrow status'], ['new-state']);
  // An asset the registry does not list, or no registry at all, cannot be given decimals.
  for (const assets of [null, [], [{ id: 'other', decimals: 18 }]]) {
    assert.deepEqual(byLabel(display.tradeFactRows(trade(), assets, FORMAT))['Crypto amount'], ['10000000000000000 base units · native']);
  }
  assert.deepEqual(byLabel(display.tradeFactRows(trade({ fiatScale: 9 }), ASSETS, FORMAT))['Fiat amount'], ['1000 minor units · USD · scale 9']);
  for (const row of display.tradeFactRows(trade({ amountBaseUnits: 'x', fiatMinorUnits: 'x', acceptBeforeSeconds: 'x', escrowExpirySeconds: 'x', chainTimeSeconds: 'x' }), ASSETS, FORMAT)) {
    assert.ok(row.lines.length > 0 && row.lines.every(line => typeof line === 'string' && line.length > 0), row.label);
  }
});

const review = fields => Object.entries(fields).map(([label, value]) => ({ label, value }));
test('the review reading is derived from field labels and appears row by row only where every input reads exactly', () => {
  const fields = review({ Action: 'fund', Asset: 'test-usd', 'Crypto base units': '25000000', 'Fiat currency': 'EUR', 'Fiat minor units': '12345', 'Fiat decimal places': '2',
    'Accept before (unix seconds)': NEW_YEAR, 'Refund after (unix seconds)': String(BigInt(NEW_YEAR) + 3_600n), 'Token contract': '0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a' });
  const rows = byLabel(display.reviewPlainReading(fields, ASSETS, FORMAT));
  assert.deepEqual(rows['Crypto amount'], ['25 test-usd (25000000 base units at 6 decimals)']);
  assert.deepEqual(rows['Fiat amount'], ['123.45 EUR (12345 minor units at 2 decimal places)']);
  assert.match(rows['Accept terms before'][0], /^Jan 1, 2026, 12:00:00\sAM UTC \(1767225600 Unix seconds\)$/);
  assert.match(rows['Refund available after'][0], /^Jan 1, 2026, 1:00:00\sAM UTC \(1767229200 Unix seconds\)$/);
  assert.equal(rows['New token allowance'], undefined);
  assert.equal(JSON.stringify(fields), JSON.stringify(review({ Action: 'fund', Asset: 'test-usd', 'Crypto base units': '25000000', 'Fiat currency': 'EUR', 'Fiat minor units': '12345',
    'Fiat decimal places': '2', 'Accept before (unix seconds)': NEW_YEAR, 'Refund after (unix seconds)': String(BigInt(NEW_YEAR) + 3_600n),
    'Token contract': '0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a' })), 'the review fields are read, never changed');
  // An allowance change reads in the token's own decimals; zero is still a reading.
  const approve = byLabel(display.reviewPlainReading(review({ Asset: 'test-usd', 'Crypto base units': '25000000', 'New allowance in base units': '2500' }), ASSETS, FORMAT));
  assert.deepEqual(approve['New token allowance'], ['0.0025 test-usd (2500 base units at 6 decimals)']);
  assert.deepEqual(byLabel(display.reviewPlainReading(review({ Asset: 'test-usd', 'New allowance in base units': '0' }), ASSETS, FORMAT))['New token allowance'],
    ['0 test-usd (0 base units at 6 decimals)']);
  // Each failure drops only its own row. Nothing is guessed.
  assert.deepEqual(display.reviewPlainReading(review({ Asset: 'nope', 'Crypto base units': '25000000', 'New allowance in base units': '1' }), ASSETS, FORMAT), []);
  assert.deepEqual(display.reviewPlainReading(review({ 'Crypto base units': '25000000' }), ASSETS, FORMAT), [], 'no Asset field');
  assert.deepEqual(display.reviewPlainReading(review({ Asset: 'native', 'Crypto base units': '25000000' }), null, FORMAT), []);
  assert.deepEqual(display.reviewPlainReading(review({ 'Fiat currency': 'usd', 'Fiat minor units': '1000', 'Fiat decimal places': '2' }), ASSETS, FORMAT), []);
  assert.deepEqual(display.reviewPlainReading(review({ 'Fiat currency': 'USD', 'Fiat minor units': '1000' }), ASSETS, FORMAT), [], 'no scale field');
  assert.deepEqual(display.reviewPlainReading(review({ 'Accept before (unix seconds)': 'soon', 'Refund after (unix seconds)': '01' }), ASSETS, FORMAT), []);
  assert.deepEqual(display.reviewPlainReading([], ASSETS, FORMAT), []);
  const partial = byLabel(display.reviewPlainReading(review({ Asset: 'native', 'Crypto base units': '1.5', 'Fiat currency': 'USD', 'Fiat minor units': '1000', 'Fiat decimal places': '2' }), ASSETS, FORMAT));
  assert.deepEqual(Object.keys(partial), ['Fiat amount']);
  // A duplicated label never lets a later field override the first one the controller listed.
  assert.deepEqual(byLabel(display.reviewPlainReading(review({ Asset: 'native' }).concat(review({ 'Crypto base units': '1000000000000000000' }), review({ 'Crypto base units': '1' })), ASSETS, FORMAT))['Crypto amount'],
    ['1 native (1000000000000000000 base units at 18 decimals)']);
});

test('the review labels the reading reads are the labels the controller prints', async () => {
  const controller = await readFile(new URL('../src/localnet/controller.ts', import.meta.url), 'utf8');
  for (const label of ['Asset', 'Crypto base units', 'Fiat currency', 'Fiat minor units', 'Fiat decimal places', 'Accept before (unix seconds)',
    'Refund after (unix seconds)', 'New allowance in base units']) assert.ok(controller.includes(`label: '${label}'`), label);
  const source = await readFile(new URL('../src/localnet/display.ts', import.meta.url), 'utf8');
  for (const label of ['Asset', 'Crypto base units', 'Fiat currency', 'Fiat minor units', 'Fiat decimal places', 'Accept before (unix seconds)',
    'Refund after (unix seconds)', 'New allowance in base units']) assert.ok(source.includes(`'${label}'`), label);
});

test('a real offer review and a real trade from the controller read exactly, beside their raw values', async t => {
  const w = await world(t), { seller, buyer } = w, assets = w.config.network.assets;
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 1);
  await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads[0].key });
  await until(() => seller.snapshot.sessions.length === 1);
  const sessionId = seller.snapshot.sessions[0].id;
  await seller.command({ type: 'session.select', sessionId });
  await seller.command({ type: 'review.prepare', action: 'offer', sessionId, fiatMinorUnits: '1000', fiatScale: 2, paymentInstructions: 'Synthetic confidential payment instructions' });
  const fields = seller.snapshot.review.fields, raw = Object.fromEntries(fields.map(field => [field.label, field.value]));
  const rows = byLabel(display.reviewPlainReading(fields, assets, FORMAT));
  assert.deepEqual(Object.keys(rows), ['Crypto amount', 'Fiat amount', 'Accept terms before', 'Refund available after']);
  assert.deepEqual(rows['Crypto amount'], ['0.000000000000001 native (1000 base units at 18 decimals)']);
  assert.deepEqual(rows['Fiat amount'], ['10.00 USD (1000 minor units at 2 decimal places)']);
  assert.ok(rows['Accept terms before'][0].endsWith(`(${raw['Accept before (unix seconds)']} Unix seconds)`));
  assert.ok(rows['Refund available after'][0].endsWith(`(${raw['Refund after (unix seconds)']} Unix seconds)`));
  const html = markup(renderToStaticMarkup(createElement(LocalnetReviewReading, { fields, assets })));
  assert.match(html, /^Plain reading Crypto amount 0\.000000000000001 native \(1000 base units at 18 decimals\) Fiat amount 10\.00 USD/);
  assert.equal(renderToStaticMarkup(createElement(LocalnetReviewReading, { fields: [], assets })), '', 'nothing readable, nothing shown');
  assert.equal(renderToStaticMarkup(createElement(LocalnetReviewReading, { fields, assets: null })).includes('0.000000000000001'), false);
  await seller.command({ type: 'review.cancel' });
});

test('a real negotiated trade reads in plain words with its chain time', async t => {
  const w = await world(t), { seller } = w, assets = w.config.network.assets;
  await negotiate(w);
  await seller.command({ type: 'refresh' });
  await until(() => seller.snapshot.trades[0]?.chainTimeSeconds);
  const view = seller.snapshot.trades[0], rows = byLabel(display.tradeFactRows(view, assets, FORMAT));
  assert.deepEqual(rows['Crypto amount'], ['0.000000000000001 native (1000 base units at 18 decimals)']);
  assert.deepEqual(rows['Acceptance status'], ['Both wallet acceptances are verified (both-verified)']);
  assert.deepEqual(rows['Escrow status'], ['No escrow has been funded for these terms yet (absent)']);
  assert.match(rows['Accept terms before'][0], / min remaining by the last chain time read \(\d+ Unix seconds\)$/);
  assert.match(rows['Refund available after'][0], / h remaining by the last chain time read/);
  const html = markup(renderToStaticMarkup(createElement(LocalnetAssetsContext.Provider, { value: assets }, createElement(LocalnetTradeFacts, { trade: view }))));
  assert.match(html, /Plain reading Crypto amount 0\.000000000000001 native/);
  assert.match(html, /Escrow status No escrow has been funded for these terms yet \(absent\)/);
});

test('the trade card component renders plain rows with the registry context and raw rows alone without it', () => {
  const view = { id: 'ab'.repeat(32), ...trade() };
  const withAssets = markup(renderToStaticMarkup(createElement(LocalnetAssetsContext.Provider, { value: ASSETS }, createElement(LocalnetTradeFacts, { trade: view }))));
  assert.match(withAssets, /Crypto amount 0\.01 native \(10000000000000000 base units at 18 decimals\)/);
  assert.match(withAssets, /Fiat amount 10\.00 USD \(1000 minor units at 2 decimal places\)/);
  const without = markup(renderToStaticMarkup(createElement(LocalnetTradeFacts, { trade: view })));
  assert.match(without, /Crypto amount 10000000000000000 base units · native Fiat amount 10\.00 USD/, 'the amount stays raw, the fiat reading needs no registry');
  assert.doesNotMatch(without, /0\.01 native/);
  const html = renderToStaticMarkup(createElement(LocalnetTradeFacts, { trade: { ...view, intents: [{ id: 'a', action: 'fund', state: 'failed', hash: null }, { id: 'b', action: 'fund', state: 'failed', hash: null }] } }));
  assert.equal(html.split('<li>').length, 3, 'two identical transactions both list');
  assert.ok(html.includes('aria-label="Plain reading of this trade"') && html.includes('<h4>Plain reading</h4>'));
});

// Execute the real card and list sources with stubbed JSX and hooks, as the sibling localnet UI tests do.
const jsx = (type, props, ...children) => ({ type, props: { ...props, children } });
const find = (node, predicate) => {
  if (Array.isArray(node)) return node.map(child => find(child, predicate)).find(Boolean);
  if (!node || typeof node !== 'object') return undefined;
  return predicate(node) ? node : find(node.props?.children, predicate);
};
async function slice(from, to, context, exposed) {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const start = source.indexOf(from), end = to ? source.indexOf(to, start) : source.length;
  assert.ok(start >= 0 && end > start, from);
  const { code } = await transformWithOxc(source.slice(start, end), 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });
  runInNewContext(`${code}\nglobalThis.${exposed} = ${exposed};`, context);
  return context;
}

test('Trade places the facts supplied by its caller between the raw rows and the status card, and needs none', async () => {
  const state = []; let index = 0;
  const context = await slice('function Trade(', 'export function LocalnetRoot', { useState(initial) { const slot = index++; return [state[slot] ?? initial, value => { state[slot] = value; }]; },
    useEffect: effect => effect(), React: { Fragment: 'fragment' }, jsx }, 'Trade');
  const base = { id: 'ab'.repeat(32), role: 'seller', restored: false, chainState: 'absent', amountBaseUnits: '10000000000000000', assetId: 'native', seller: '0xs', buyer: '0xb',
    fiatMinorUnits: '1000', fiatCurrency: 'USD', fiatScale: 2, acceptBeforeSeconds: '1767226500', escrowExpirySeconds: '1767229200', peerAcceptance: 'both-verified',
    intents: [], chat: [], approval: null, canResume: false, canFund: false, canApprove: false, canRelease: false, canRefund: false, manualRiskAcknowledged: true, canCheckPayment: false };
  const render = props => { index = 0; return context.Trade({ trade: base, busy: false, send: async () => undefined, ...props }); };
  let calls = 0;
  const facts = () => { calls++; return { type: 'facts-sentinel', props: { children: [] } }; };
  const status = { type: 'status-sentinel', props: { children: [] } };
  const tree = render({ facts, status });
  assert.equal(calls, 1, 'rendered once per render');
  const children = tree.props.children.flat();
  const order = children.map(child => child && typeof child === 'object' ? child.type : null);
  const dl = order.indexOf('dl'), factsAt = order.indexOf('facts-sentinel'), statusAt = order.indexOf('status-sentinel');
  assert.ok(dl >= 0 && dl < factsAt && factsAt < statusAt, `raw rows, then facts, then status: ${order.join(',')}`);
  // The raw rows are untouched and still say what they said.
  const labels = find(tree, node => node.type === 'dl').props.children.flat().map(node => node.props.children.join('')).join('|');
  for (const raw of ['Asset and amount', '10000000000000000 base units · native', 'Fiat amount', '1000 minor units · USD · scale 2', 'Acceptance deadline', '1767226500 Unix seconds',
    'Refund deadline', '1767229200 Unix seconds', 'Peer acceptance', 'both-verified']) assert.ok(labels.includes(raw), raw);
  assert.equal(find(tree, node => node.props?.['data-testid'] === 'chain-state').props.children.join(''), 'absent');
  calls = 0;
  const bare = render({});
  assert.equal(calls, 0);
  assert.equal(find(bare, node => node.type === 'facts-sentinel'), undefined);
  assert.ok(find(bare, node => node.type === 'dl'), 'a trade without facts still renders its raw rows');
});

test('TradeList hands each Trade a lazy facts renderer, so the list needs no component of its own', async () => {
  function Trade() {} function LocalnetTradeStatus() {} function LocalnetTradeFactsStub() {}
  // The facts component is deliberately NOT defined here, as in localnet-trade-status-wiring.test.mjs.
  const context = await slice('function TradeList(', undefined, { Trade, LocalnetTradeStatus, jsx, React: { Fragment: 'fragment' } }, 'TradeList');
  const trades = [{ id: 'ab'.repeat(32) }, { id: 'cd'.repeat(32) }], sessions = [], send = async () => undefined;
  const tree = context.TradeList({ snapshot: { trades, sessions }, busy: false, send });
  const cards = [];
  const walk = node => { if (Array.isArray(node)) node.forEach(walk); else if (node && typeof node === 'object') { if (node.type === Trade) cards.push(node); walk(node.props?.children); } };
  walk(tree);
  assert.equal(cards.length, 2);
  for (const card of cards) assert.equal(typeof card.props.facts, 'function');
  assert.throws(() => cards[0].props.facts(), /LocalnetTradeFacts is not defined/, 'only calling it names the component');
  // With the component defined, each card renders the facts of its own trade.
  context.LocalnetTradeFacts = LocalnetTradeFactsStub;
  cards.forEach((card, at) => { const element = card.props.facts(); assert.equal(element.type, LocalnetTradeFactsStub); assert.equal(element.props.trade, trades[at]); });
});

test('the screen supplies the registry decimals once, around everything the trade cards sit in', async () => {
  const context = await slice('function FactsScope(', 'function InterruptedRestore(', { LocalnetAssetsContext, jsx, React: { Fragment: 'fragment' } }, 'FactsScope');
  const config = { network: { assets: ASSETS } };
  const scope = context.FactsScope({ config, children: 'content' });
  assert.equal(scope.type, LocalnetAssetsContext.Provider); assert.equal(scope.props.value, ASSETS); assert.deepEqual(scope.props.children, ['content']);
  assert.equal(context.FactsScope({ config: null, children: 'content' }).props.value, null, 'no config, no decimals, raw readings only');
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const root = source.slice(source.indexOf('export function LocalnetRoot'), source.indexOf('function TradeList('));
  assert.ok(root.includes('return <FactsScope config={config}><main '), 'wraps the whole screen');
  assert.ok(root.includes('</main></FactsScope>;'), 'and closes after it');
  assert.ok(root.includes('<LocalnetReviewReading fields={review.fields} assets={config.network.assets} requests={review.walletRequests} />'), 'the review reading takes the registry assets and the exact prompts');
  assert.ok(source.includes('facts={() => <LocalnetTradeFacts trade={trade} />}'));
});
