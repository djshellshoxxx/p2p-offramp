import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { mounted, nodes, words, TRADE } from './solana-funding-flow-ui-support.mjs';

// Maintained TSX handlers with a controlled client (see solana-funding-flow-ui-support.mjs). Browser, Worker and
// real wallet qualification stay in scripts/test-solana-localnet-browser.mjs.
const section = (tree, key, value) => nodes(tree, node => node.type === 'section' && node.props[key] === value)[0];
const text = node => words(node).replace(/\s+/g, ' ');

test('choosing a Solana wallet is unverified, requests no account and can be undone while locked', async t => {
  const ui = await mounted(t);
  assert.ok(ui.calls.length > 0);
  assert.deepEqual([...new Set(ui.calls.map(call => call.type))], ['status'], 'selection alone never connects or prompts');
  ui.hide(); await turn();
  const locked = ui.render();
  assert.equal(nodes(locked, node => node.type === 'select' && node.props.id === 'solana-wallet-choice').length, 0);
  const before = ui.calls.length, disposals = ui.disposals();
  ui.button('Choose a different wallet').props.onClick();
  assert.equal(ui.calls.length, before, 'changing the wallet sends no Worker command');
  assert.equal(ui.disposals(), disposals + 1, 'the previous wallet binding is retired');
  const chooser = ui.render(), choice = nodes(chooser, node => node.type === 'select' && node.props.id === 'solana-wallet-choice')[0];
  assert.ok(choice); assert.equal(choice.props.value, '', 'no wallet stays preselected');
  assert.match(text(chooser), /Wallet names are unverified\./);
  assert.match(text(chooser), /Choosing a wallet does not connect it or request an account\./);
});

test('an open profile cannot swap wallets in place', async t => {
  const ui = await mounted(t);
  assert.equal(nodes(ui.render(), node => node.type === 'button' && words(node) === 'Choose a different wallet').length, 0);
});

test('settlement and funding sections show the cluster and wallet chain before each connect prompt', async t => {
  const ui = await mounted(t);
  ui.changeTrade({ networkId: 'local-solana-fixture', genesisHash: 'fixture-genesis-hash', walletChain: 'solana:localnet' });
  const tree = ui.render(), trade = text(section(tree, 'data-trade-id', TRADE));
  const connect = trade.indexOf('Connect seller wallet');
  assert.ok(connect > 0);
  for (const value of ['local-solana-fixture', 'fixture-genesis-hash', 'solana:localnet']) {
    const at = trade.indexOf(value);
    assert.ok(at >= 0 && at < connect, `${value} appears before the trade connect prompt`);
  }
  const proposal = section(tree, 'data-proposal-id', 'd'.repeat(32)), shown = text(proposal);
  const fundingConnect = shown.indexOf('Connect seller wallet');
  assert.ok(fundingConnect > 0);
  for (const label of ['Local network', 'Network genesis', 'Wallet chainsolana:localnet']) {
    const at = shown.indexOf(label);
    assert.ok(at >= 0 && at < fundingConnect, `${label} appears before the funding connect prompt`);
  }
});
