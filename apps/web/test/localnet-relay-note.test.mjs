/**
 * A dead relay must not look like an empty market, and a missing wallet must say why the offer buttons are off.
 * The raw relay token stays in `data-testid="relay-state"`; the sentences are display only and echo no relay text.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { transformWithOxc } from 'vite';
import { relayOffersNote, relayStatusNote, walletNote } from '../src/localnet/relay-note.ts';
import { exactAmount } from '../src/localnet/display.ts';

const POOL_STATES = ['idle', 'connecting', 'open', 'backoff', 'blocked', 'failed', 'banned'];
const NOT_CONNECTED = 'Relay not connected: offers cannot load';

test('every relay state has a plain sentence, and only an open relay lets the offer list stand without a warning', () => {
  for (const state of [...POOL_STATES, 'closed', 'degraded']) {
    const sentence = relayStatusNote(state);
    assert.match(sentence, /\.$/, state); assert.ok(sentence.length > 20, state);
    assert.doesNotMatch(sentence, /^\w+:|[A-Z_]{4,}/, `${state} reads as a sentence, not a token`);
  }
  assert.equal(relayOffersNote('open'), null);
  for (const state of ['idle', 'connecting', 'backoff', 'blocked', 'failed', 'banned', 'closed']) {
    assert.ok(relayOffersNote(state).startsWith(`${NOT_CONNECTED}.`), `${state}: ${relayOffersNote(state)}`);
  }
  // A connected relay with a feed that is behind is not "not connected", but its list may be short.
  assert.doesNotMatch(relayOffersNote('degraded'), /not connected/i);
  assert.match(relayOffersNote('degraded'), /incomplete/);
});

test('an unknown or hostile state reads as not connected and is never echoed', () => {
  for (const state of ['', 'OPEN', 'open ', '<img src=x>', 'a'.repeat(500), '__proto__', 'constructor']) {
    assert.equal(relayOffersNote(state), `${NOT_CONNECTED}.`, JSON.stringify(state));
    assert.ok(!relayStatusNote(state).includes(state.trim() || '\u0000'), `status echoes ${JSON.stringify(state)}`);
    assert.match(relayStatusNote(state), /unknown/);
  }
});

test('the wallet note names the missing wallet and the control that fixes it, and vanishes once an account is connected', () => {
  for (const missing of [null, undefined, '']) {
    const note = walletNote(missing);
    assert.match(note, /No wallet account is connected/); assert.match(note, /Connect wallet/);
    assert.match(note, /publish a sell offer/); assert.match(note, /request private terms/);
  }
  assert.equal(walletNote('0x' + 'ab'.repeat(20)), null);
});

const jsx = (type, props, ...children) => ({ type, props: { ...props, children } });
const nodes = (node, predicate) => Array.isArray(node) ? node.flatMap(child => nodes(child, predicate)) :
  !node || typeof node !== 'object' ? [] : [...(predicate(node) ? [node] : []), ...nodes(node.props?.children, predicate)];
const words = node => Array.isArray(node) ? node.map(words).join('') : typeof node === 'string' || typeof node === 'number' ? String(node)
  : node?.props ? words(node.props.children) : '';
const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
const compile = async body => (await transformWithOxc(body, 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } })).code;
const ASSET = { id: 'eth', kind: 'native', decimals: 18, transferPolicy: 'exact-transfer' };
const config = { network: { chainIdentity: '31337', assets: [ASSET], deployments: [{ address: '0x' + 'ab'.repeat(20), supportedAssetIds: ['eth'] }] } };
const AD = { key: 'ad', maker: '0x' + 'cd'.repeat(20), assetId: 'eth', amountBaseUnits: '1000', currency: 'EUR',
  expiresAtSeconds: String(Math.floor(Date.now() / 1000) + 3600), own: false, withdrawEventId: null };

async function market() {
  const emitted = await compile(source.slice(source.indexOf('function Market('), source.indexOf('function OfferForm(')));
  const slots = [];
  let index = 0;
  const context = { Date, React: { Fragment: 'fragment' }, jsx, setTimeout: () => 0, clearTimeout() {},
    useState(initial) { const slot = index++; if (!(slot in slots)) slots[slot] = initial; return [slots[slot], value => { slots[slot] = value; }]; }, useEffect() {} };
  runInNewContext(`${emitted}\nglobalThis.render = Market;`, context);
  return ({ ads = [], wallet = { account: '0x1' }, ...notes } = {}) => { index = 0; return context.render({ config, snapshot: { ads, wallet }, busy: false, send: async () => undefined,
    exact: (units, id) => exactAmount(units, id, config.network.assets), ...notes }); };
}

test('Market without the new props reads exactly as before', async () => {
  const render = await market();
  const empty = render();
  assert.match(words(empty), /No current verified offers\./);
  assert.equal(nodes(empty, node => node.props?.['data-testid'] === 'relay-note').length, 0);
  assert.equal(nodes(empty, node => node.props?.['data-testid'] === 'wallet-note').length, 0);
  for (const button of nodes(render({ ads: [AD], wallet: null }), node => node.type === 'button')) assert.equal(button.props['aria-describedby'], undefined);
});

test('a relay note replaces the empty-market line, and still warns above a list that may be stale', async () => {
  const render = await market();
  const text = relayOffersNote('backoff');
  const empty = render({ relayNote: text });
  assert.doesNotMatch(words(empty), /No current verified offers/, 'a dead relay is not an empty market');
  const [note] = nodes(empty, node => node.props?.['data-testid'] === 'relay-note');
  assert.equal(words(note), text); assert.ok(words(note).startsWith(NOT_CONNECTED));
  assert.equal(note.props.role, 'status');
  const listed = render({ ads: [AD], relayNote: text });
  assert.equal(nodes(listed, node => node.type === 'article').length, 1, 'cached listings stay visible');
  assert.equal(nodes(listed, node => node.props?.['data-testid'] === 'relay-note').length, 1);
  // A relay that is back removes the note and brings the empty line back.
  assert.match(words(render({ relayNote: undefined })), /No current verified offers\./);
});

test('a wallet note sits beside the disabled buttons and is their accessible description', async () => {
  const render = await market(), text = walletNote(null);
  const tree = render({ ads: [AD], wallet: null, walletNote: text });
  const [note] = nodes(tree, node => node.props?.['data-testid'] === 'wallet-note');
  assert.equal(words(note), text);
  const buttons = nodes(tree, node => node.type === 'button' && /Publish sell offer|Request private terms/.test(words(node)));
  assert.equal(buttons.length, 2);
  for (const button of buttons) { assert.equal(button.props.disabled, true); assert.equal(button.props['aria-describedby'], note.props.id); }
  const connected = render({ ads: [AD], wallet: { account: '0x1' } });
  assert.equal(nodes(connected, node => node.props?.['data-testid'] === 'wallet-note').length, 0);
  assert.equal(nodes(connected, node => node.type === 'button' && /Publish sell offer/.test(words(node)))[0].props.disabled, false);
});

const PROFILE = '11'.repeat(16);
const view = patch => ({ version: 1, phase: 'ready', profileIds: [PROFILE], profileId: PROFILE, publicKey: '22'.repeat(32), wallet: null,
  relay: 'open', ads: [], sessions: [], trades: [], review: null, error: null, restoredProfileId: null, restoreUncertain: false, ...patch });
async function root(snapshot) {
  const emitted = await compile(source.slice(source.indexOf('type Send =')).replace('export function LocalnetRoot', 'function LocalnetRoot'));
  const client = { snapshot: () => snapshot, request: async () => ({ ok: true, snapshot }) };
  const states = [config, snapshot, '', null, true];
  let at = 0, refAt = 0;
  const refs = [{ current: client }, { current: false }, { current: 0 }];
  const context = { useState(initial) { const index = at++; return [index < states.length ? states[index] : initial, () => {}]; },
    useRef: () => refs[refAt++] ?? { current: null }, useEffect() {}, useCallback: fn => fn, useId: () => 'id', LocalnetWalletPicker: 'wallet-picker',
    LocalnetAssetsContext: { Provider: 'assets' }, LocalBackupVerification: 'verify-backup', LockedBackup: 'locked-backup', MAX_BACKUP_BYTES: 1,
    Date, LOCALNET_BANNER: '', React: { Fragment: 'fragment' }, jsx };
  runInNewContext(`${emitted}\nglobalThis.Root = LocalnetRoot;\nglobalThis.RelayNote = RelayNote;\nglobalThis.WalletNote = WalletNote;`, context);
  return { context, tree: context.Root() };
}

test('the screen keeps the raw relay token, adds a sentence beside it, and hands Market the notes only when they apply', async () => {
  for (const state of [...POOL_STATES, 'closed', 'degraded']) {
    const { context, tree } = await root(view({ relay: state, wallet: null }));
    const [token] = nodes(tree, node => node.props?.['data-testid'] === 'relay-state');
    assert.equal(words(token), state, 'the raw state token is unchanged');
    const [sentence] = nodes(tree, node => node.props?.['data-testid'] === 'relay-sentence');
    assert.equal(nodes(sentence, node => node.type === context.RelayNote).length, 1, `${state} sentence`);
    const [market] = nodes(tree, node => node.type?.name === 'Market');
    assert.equal(market.props.relayNote === undefined, state === 'open', `${state}: the market warning follows the relay state`);
    if (state !== 'open') { assert.equal(market.props.relayNote.type, context.RelayNote); assert.equal(market.props.relayNote.props.state, state); }
    assert.equal(market.props.walletNote.type, context.WalletNote, 'no wallet account, so the offer buttons get their reason');
  }
  const connected = await root(view({ wallet: { account: '0xabc', chainId: '31337' } }));
  const [market] = nodes(connected.tree, node => node.type?.name === 'Market');
  assert.equal(market.props.walletNote, undefined); assert.equal(market.props.relayNote, undefined);
});

test('the note components read their sentences from the helper at render time', async () => {
  const { context } = await root(view());
  const withHelpers = Object.assign(context, { relayStatusNote, relayOffersNote, walletNote });
  const flat = element => words(element);
  assert.equal(flat(withHelpers.RelayNote({ state: 'failed' })), relayStatusNote('failed'));
  assert.equal(flat(withHelpers.RelayNote({ state: 'failed', offers: true })), relayOffersNote('failed'));
  assert.equal(flat(withHelpers.WalletNote()), walletNote(null));
});
