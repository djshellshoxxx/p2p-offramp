import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { transformWithOxc } from 'vite';
import { exactAmount } from '../src/localnet/display.ts';
import { LOCAL_RESTORE_UNCERTAIN, localRestoreRefusal } from '../src/ui/local-restore-outcome.ts';

// Execute the maintained TSX with render-only hook stubs, as in localnet-ui-restore.test.mjs and
// localnet-market-expiry.test.mjs. Wallet, Worker and chain behavior stay in the controller and browser gates.
const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
const compile = async body => (await transformWithOxc(body, 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } })).code;
const jsx = (type, props, ...children) => ({ type, props: { ...props, children } });
const nodes = (node, predicate) => Array.isArray(node) ? node.flatMap(child => nodes(child, predicate)) :
  !node || typeof node !== 'object' ? [] : [...(predicate(node) ? [node] : []), ...nodes(node.props?.children, predicate)];
const words = node => Array.isArray(node) ? node.map(words).join('') : typeof node === 'string' || typeof node === 'number' ? String(node)
  : node?.props ? words(node.props.children) : '';
const ESCROW = '0x' + 'ab'.repeat(20), PROFILE = '11'.repeat(16);
const config = { network: { chainIdentity: '31337', deployments: [{ address: ESCROW, supportedAssetIds: ['eth', 'tok'] }],
  assets: [{ id: 'eth', kind: 'native', decimals: 18, transferPolicy: 'exact-transfer' },
    { id: 'tok', kind: 'erc20', decimals: 6, transferPolicy: 'exact-transfer' }] } };
const unlocked = { version: 1, phase: 'ready', profileIds: [PROFILE], profileId: PROFILE, publicKey: '22'.repeat(32), wallet: null,
  relay: 'open', ads: [], sessions: [], trades: [], review: null, error: null, restoredProfileId: null, restoreUncertain: false };

test('the connect control names the local chain and escrow before the account prompt', async () => {
  const emitted = await compile(source.slice(source.indexOf('type Send =')).replace('export function LocalnetRoot', 'function LocalnetRoot'));
  const calls = [], client = { snapshot: () => unlocked, request: async command => { calls.push(command); return { ok: true, snapshot: unlocked }; } };
  let states = [], stateAt = 0, refAt = 0;
  const refs = [{ current: client }, { current: false }, { current: 0 }];
  const context = {
    useState(initial) { const index = stateAt++; return [index < states.length ? states[index] : initial, () => {}]; },
    useRef: () => refs[refAt++] ?? { current: null }, useEffect() {}, useCallback: fn => fn, useId: () => 'id',
    LocalnetWalletPicker: 'wallet-picker', LocalnetAssetsContext: { Provider: 'assets' }, SESSION_LOCK_NOTE: '', observeLock: () => ({}), LocalBackupVerification: 'verify-backup', LockedBackup: 'locked-backup',
    MAX_BACKUP_BYTES: 1, Uint8Array, Date, LOCALNET_BANNER: 'Local test fixture', React: { Fragment: 'fragment' }, jsx,
    runLocalnetUiCommand: async (command, current, request) => request(command), setTimeout,
  };
  runInNewContext(`${emitted}\nglobalThis.Root = LocalnetRoot;`, context);
  states = [config, unlocked, '', null, true]; stateAt = 0; refAt = 0;
  const root = context.Root();
  const session = nodes(root, node => node.type === 'section' && node.props['aria-label'] === 'Current session')[0];
  const shown = words(session), connect = shown.indexOf('Connect wallet');
  assert.ok(connect > 0);
  for (const value of ['local EVM chain 31337', ESCROW]) {
    const at = shown.indexOf(value);
    assert.ok(at >= 0 && at < connect, `${value} is shown before the connect control`);
  }
  assert.match(shown, /Connecting asks your wallet to share an account\. It moves no funds\./);
  assert.deepEqual(calls, [], 'rendering never connects');
});

async function market() {
  const emitted = await compile(source.slice(source.indexOf('function Market('), source.indexOf('function OfferForm(')));
  const slots = [];
  let index = 0;
  const context = {
    Date, React: { Fragment: 'fragment' }, jsx, setTimeout: () => 0, clearTimeout() {},
    useState(initial) { const slot = index++; if (!(slot in slots)) slots[slot] = initial; return [slots[slot], value => { slots[slot] = value; }]; },
    useEffect() {},
  };
  runInNewContext(`${emitted}\nglobalThis.render = Market;`, context);
  const ads = [{ key: 'ad', maker: '0x' + 'cd'.repeat(20), assetId: 'tok', amountBaseUnits: '2500000', currency: 'EUR',
    expiresAtSeconds: String(Math.floor(Date.now() / 1000) + 3600), own: false, withdrawEventId: null }];
  const render = () => { index = 0; return context.render({ config, snapshot: { ads, wallet: null }, busy: false, send: async () => undefined,
    exact: (units, id) => exactAmount(units, id, config.network.assets) }); };
  return { render, input: id => nodes(render(), node => node.type === 'input' && node.props.id === id)[0],
    select: id => nodes(render(), node => node.type === 'select' && node.props.id === id)[0] };
}

test('amount entry shows the exact decimal amount, the unchanged buyer amount and where fees appear', async () => {
  const ui = await market();
  const display = () => words(nodes(ui.render(), node => node.props?.id === 'localnet-amount-display')[0]);
  assert.equal(ui.input('localnet-amount').props['aria-describedby'], 'localnet-amount-display');
  assert.match(display(), /^0\.01 eth\./, 'the default 10^16 wei is 0.01 of an 18-decimal asset');
  assert.match(display(), /The buyer receives exactly this amount on release\. No protocol fee is deducted\./);
  assert.match(display(), /Network fees are paid separately and shown in each wallet review\./);
  ui.select('localnet-asset').props.onChange({ target: { value: 'tok' } });
  assert.match(display(), /^10000000000 tok\./, 'switching asset reformats the same base units at the new scale');
  ui.input('localnet-amount').props.onChange({ target: { value: '1234567' } });
  assert.match(display(), /^1\.234567 tok\./);
  for (const invalid of ['', '0', '0012', '1.5', '-1']) {
    ui.input('localnet-amount').props.onChange({ target: { value: invalid } });
    assert.equal(display(), 'Enter a whole number of base units, without leading zeros.', `${JSON.stringify(invalid)} has no amount display`);
  }
  const listing = words(nodes(ui.render(), node => node.type === 'article')[0]);
  assert.match(listing, /2500000 base units · tok \/ EUR/);
  assert.match(listing, /2\.5 tok/, 'listed offers also show the exact decimal amount');
});

test('a definitive restore refusal says nothing was saved, and an uncertain outcome never does', async () => {
  const emitted = await compile(source.slice(source.indexOf('function BackupPanel('), source.indexOf('function Market(')));
  for (const code of ['AUTHENTICATION_FAILED', 'INVALID_INPUT', 'UNAVAILABLE', 'LOCKED', 'TIMEOUT', 'SOMETHING_NEW']) {
    const slots = ['source pass', 'destination pass', { size: 1, arrayBuffer: async () => new ArrayBuffer(1) }];
    let index = 0, done;
    const finished = new Promise(resolve => { done = resolve; });
    const context = { MAX_BACKUP_BYTES: 10, Uint8Array, jsx, React: { Fragment: 'fragment' }, LOCAL_RESTORE_UNCERTAIN, localRestoreRefusal,
      useRef: () => ({ current: null }), downloadEncryptedBackup() {},
      useState(initial) { const slot = index++; if (!(slot in slots)) slots[slot] = initial;
        return [slots[slot], value => { slots[slot] = value; if (slot === 4 && value === false) done(); }]; } };
    runInNewContext(`${emitted}\nglobalThis.render = BackupPanel;`, context);
    const render = uncertain => { index = 0; return context.render({ unlocked: false, busy: false, uncertain, send: async () => ({ ok: false, code }) }); };
    nodes(render(false), node => node.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    await finished;
    const shown = words(render(true)), text = localRestoreRefusal(code);
    assert.ok(shown.includes(LOCAL_RESTORE_UNCERTAIN), code);
    if (text === null) assert.doesNotMatch(shown, /No profile was saved/, code);
    else assert.ok(shown.includes(text), code);
  }
  assert.equal(localRestoreRefusal('UNAVAILABLE'), null);
});

test('an unconfirmed relay message points to the identical-message retry only while one is available', async () => {
  const emitted = await compile(source.slice(source.indexOf('type Send =')).replace('export function LocalnetRoot', 'function LocalnetRoot'));
  const show = (code, deliveryPending) => {
    const snapshot = { ...unlocked, sessions: [{ id: 'a', role: 'seller', state: 'offered', selected: false, endId: null, buyerAddress: '', tradeId: null, deliveryPending }] };
    const states = [config, snapshot, '', code, true];
    let at = 0, refAt = 0;
    const refs = [{ current: null }, { current: false }, { current: 0 }];
    const context = { useState(initial) { const index = at++; return [index < states.length ? states[index] : initial, () => {}]; },
      useRef: () => refs[refAt++] ?? { current: null }, useEffect() {}, useCallback: fn => fn, useId: () => 'id', LocalnetWalletPicker: 'wallet-picker',
      LocalBackupVerification: 'verify-backup', LockedBackup: 'locked-backup', LocalnetAssetsContext: { Provider: 'assets' }, MAX_BACKUP_BYTES: 1,
      Date, LOCALNET_BANNER: '', React: { Fragment: 'fragment' }, jsx };
    runInNewContext(`${emitted}\nglobalThis.Root = LocalnetRoot;`, context);
    return context.Root();
  };
  const pending = { rumorId: 'cc'.repeat(32), retriesLeft: 1 };
  const alert = tree => words(nodes(tree, node => node.props?.role === 'alert'));
  assert.match(alert(show('RELAY_ACK_UNKNOWN', pending)), /^RELAY_ACK_UNKNOWN\. .*may already have been delivered.*Retry delivery sends the identical message again/);
  for (const none of [null, { ...pending, retriesLeft: 0 }]) assert.equal(alert(show('RELAY_ACK_UNKNOWN', none)), '', 'falls back to the shared notice');
  assert.match(alert(show('DELIVERY_RETRY_UNAVAILABLE', null)), /nothing was sent/);
  assert.match(alert(show('NEGOTIATION_DELIVERY_UNKNOWN', null)), /this message cannot be retried/);
});
