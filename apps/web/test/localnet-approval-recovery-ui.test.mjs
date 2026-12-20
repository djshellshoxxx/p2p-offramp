import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { transformWithOxc } from 'vite';

// Exercise the trade's JSX and handlers without a wallet or Worker, as in localnet-resumption-ui.test.mjs.
const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
const body = source.slice(source.indexOf('function Trade('), source.indexOf('export function LocalnetRoot'));
const { code } = await transformWithOxc(body, 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });
const find = (node, type) => Array.isArray(node) ? node.map(child => find(child, type)).find(Boolean)
  : !node?.props ? undefined : node.type === type ? node : find(node.props.children, type);
const context = { useId: () => 'unique-id', useState: initial => [initial, () => {}], useEffect: effect => effect(),
  React: { Fragment: 'fragment' }, jsx: (type, props, ...children) => ({ type, props: { ...props, children } }) };
runInNewContext(code, context);
const tradeId = 'ab'.repeat(32), intentId = Buffer.alloc(32, 0xcd).toString('base64url'), hash = '0x' + 'aB'.repeat(32);

test('only an eligible unknown approval without a hash gets a recovery form bound to this intent and trade', () => {
  const render = (patch = {}, id = tradeId) => context.Trade({ trade: { id, role: 'seller', chat: [], intents: [
    { id: intentId, action: 'approve', state: 'broadcast-unknown', hash: null, canRecoverApproval: true, ...patch },
  ] } });
  const form = (...args) => find(render(...args), context.ApprovalRecovery);
  const control = form();
  assert.equal(control.props.tradeId, tradeId);
  assert.equal(control.props.intentId, intentId);
  assert.notEqual(control.props.key, form({ id: 'ef'.repeat(16) }).props.key);
  assert.notEqual(control.props.key, form({}, 'ab'.repeat(31) + '00').props.key);
  assert.equal(find(find(render(), 'details'), 'li').props.children.join(''), 'approve · broadcast-unknown');
  for (const patch of [{ canRecoverApproval: false }, { canRecoverApproval: undefined }, { canRecoverApproval: 1 },
    { action: 'fund' }, { state: 'finalized' }, { hash }, { hash: undefined }]) assert.equal(form(patch), undefined);
});

test('recovery submits only an exact hash, clears the field and acknowledges a verified result only', async () => {
  let valid = null;
  context.useState = () => [valid, value => { valid = value; }];
  const field = { value: '' }, calls = [], verified = [];
  let result = { ok: false };
  const send = async command => { calls.push(structuredClone(command)); return result; };
  const render = (busy = false) => context.ApprovalRecovery({ tradeId, intentId, busy, send, onVerified: id => verified.push(id) });
  const input = find(render(), 'input').props;
  const enter = value => { field.value = value; input.onChange({ currentTarget: field }); };
  const submit = busy => render(busy).props.onSubmit({ preventDefault() {},
    currentTarget: { elements: { namedItem: name => name === input.name ? field : null } } });
  assert.equal(input.id, find(render(), 'label').props.htmlFor);
  assert.equal(input['aria-describedby'], find(render(), 'p').props.id);
  assert.equal(find(render(), 'button').props.disabled, true);
  for (const value of [' ' + hash, hash + ' ', hash + '\n', hash.slice(2), hash.toUpperCase(), hash + '0',
    hash.slice(0, -1), hash.slice(0, -1) + 'g']) {
    enter(value);
    assert.equal(find(render(), 'button').props.disabled, true);
    submit(false);
  }
  enter(hash);
  assert.equal(find(render(true), 'input').props.disabled, true);
  assert.equal(find(render(true), 'button').props.disabled, true);
  submit(true);
  assert.deepEqual(calls, []);
  assert.equal(find(render(), 'button').props.disabled, false);
  submit(false);
  assert.equal(field.value, '');
  assert.equal(find(render(), 'button').props.disabled, true);
  submit(false);
  assert.deepEqual(calls, [{ type: 'approval.recover', tradeId, intentId, hash: hash.toLowerCase() }]);
  await Promise.resolve();
  assert.deepEqual(verified, []);
  result = { ok: true };
  enter(hash);
  submit(false);
  await Promise.resolve();
  assert.deepEqual(verified, [intentId]);
});
