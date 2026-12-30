import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';
import { transformWithOxc } from 'vite';
import { encodeIntentPayload, MAX_RECOVERY_REFERENCE_EXPORT_BYTES, parseRecoveryReferenceExportBytes, projectRecoveryReferences } from '../../../packages/schemas/index.ts';
import { errorMessage } from '../src/ui/routes.ts';
import { recoveryReferenceMessages as m } from '../src/ui/recovery-reference-messages.ts';

// L11-4: runs the panel's own handlers and markup with minimal hooks. This is not a browser, Worker or storage check.
const source = await readFile(new URL('../src/ui/RecoveryReferencesPanel.tsx', import.meta.url), 'utf8');
const body = source.slice(source.indexOf('const noSubscribe =')).replace(/^export /gm, '');
const emitted = (await transformWithOxc(body, 'RecoveryReferencesPanel.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } })).code;
const HASH = `0x${'cd'.repeat(32)}`, LOCAL = 'a'.repeat(32);
const record = (n, change) => ({ id: n.toString(16).padStart(32, '0'), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload({
  version: 2, intentId: Buffer.alloc(32, n).toString('base64url'), binding: { chain: 'evm', networkId: 'evm:1', deploymentId: 'escrow-v1', tradeId: `trade-${n}` },
  account: `0x${'12'.repeat(20)}`, action: 'release', state: 'broadcast-unknown', walletGeneration: 0, expectedEscrowState: 'funded', preparedRequest: 'PRIVATE',
  submission: { chain: 'evm', hash: null, nonce: '7' }, replacementOf: null, createdAt: 1, updatedAt: 2, sendMarkedAt: 2, originProfileId: LOCAL, ...change }) });
const hashed = { submission: { chain: 'evm', hash: HASH, nonce: '8' } };
const page = projectRecoveryReferences([record(1), record(2, { state: 'pending', ...hashed }), record(3, { state: 'finalized', ...hashed }),
  record(4, { state: 'prepared', sendMarkedAt: null })], 0, 7);
const nodes = (node, predicate) => Array.isArray(node) ? node.flatMap(child => nodes(child, predicate)) :
  !node || typeof node !== 'object' ? [] : [...(predicate(node) ? [node] : []), ...nodes(node.props?.children, predicate)];
const words = node => Array.isArray(node) ? node.map(words).join('') : typeof node === 'string' ? node : node?.props ? words(node.props.children) : '';

function panel(value) {
  const states = [], refs = [], effects = [];
  let stateAt = 0, refAt = 0, effectAt = 0, dirty = false;
  const locked = { state: 'unlocked' };
  const services = { current: locked, getSnapshot: () => locked, selectionScope: () => 1, subscribe: () => () => {},
    listRecoveryReferences: async () => ({ ok: true, value: structuredClone(value) }) };
  const effect = (callback, dependencies) => {
    const at = effectAt++, previous = effects[at];
    if (!previous || dependencies.some((item, index) => !Object.is(item, previous.dependencies[index]))) effects[at] = { callback, dependencies, pending: true };
  };
  const context = { m, errorMessage, MAX_RECOVERY_REFERENCE_EXPORT_BYTES, AbortController, Uint8Array, TextEncoder,
    document: { activeElement: null, body: null },
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useState(initial) { const at = stateAt++; if (!(at in states)) states[at] = initial;
      return [states[at], next => { states[at] = typeof next === 'function' ? next(states[at]) : next; dirty = true; }]; },
    useRef(initial) { const at = refAt++; return refs[at] ??= { current: initial }; }, useLayoutEffect: effect, useEffect: effect,
    React: { Fragment: 'fragment' }, jsx: (type, props, ...children) => typeof type === 'function' ? type({ ...props, children }) : { type, props: { ...props, children } } };
  runInNewContext(`${emitted}\nglobalThis.Panel = RecoveryReferencesPanel;`, context);
  const render = () => {
    for (let count = 0; count < 10; count++) {
      dirty = false; stateAt = refAt = effectAt = 0; const root = context.Panel({ services });
      for (const item of effects) if (item.pending) { item.pending = false; item.callback(); }
      if (!dirty) return root;
    }
    return assert.fail('component did not settle');
  };
  const click = label => nodes(render(), node => node.type === 'button' && words(node) === label)[0].props.onClick({ currentTarget: {} });
  return { render, async load() { click(m.load); await turn(); return render(); },
    export(indexes) {
      const boxes = () => nodes(render(), node => node.type === 'input' && node.props.type === 'checkbox');
      for (const index of [...indexes, value.items.length]) boxes()[index].props.onChange({ currentTarget: { checked: true } });
      click(m.preview);
      return parseRecoveryReferenceExportBytes(new TextEncoder().encode(nodes(render(), node => node.type === 'textarea')[0].props.value));
    } };
}

test('the view warns under each possibly sent intent, with its action, chain, known hash and the no-resend rule', async () => {
  const root = await panel(page).load();
  const warnings = nodes(root, node => node.props['data-unresolved-submission'] !== undefined);
  assert.deepEqual(warnings.map(node => node.props['data-unresolved-submission']), ['recorded', 'recorded', 'not-recorded']);
  const text = warnings.map(words);
  for (const line of text) { assert.match(line, /release · evm/); assert.match(line, /Do not send it again/); }
  assert.match(text[0], /may have been sent/); assert.match(text[0], /No transaction hash or signature is recorded/);
  assert.ok(text[1].includes(HASH)); assert.match(text[2], /does not prove the transaction was never sent/);
  assert.equal(nodes(root, node => node.type === 'a').length, 0);
  assert.deepEqual(nodes(root, node => node.type === 'button').map(words).filter(label => /send|retry|submit/i.test(label)), []);
});

test('the export carries the evidence of the selected references as v2', async () => {
  const ui = panel(page); await ui.load();
  const file = ui.export([1, 2]);
  assert.equal(file.format, 'p2p-offramp/offline-recovery-references/v2'); assert.equal(file.items.length, 2);
  assert.deepEqual(file.unresolvedSubmissions, [page.unresolvedSubmissions[1]]);
});

test('a page without evidence says so and still exports v1, never an empty list', async () => {
  const { unresolvedSubmissions, ...old } = page, ui = panel(old), root = await ui.load();
  assert.equal(unresolvedSubmissions.length, 3); assert.match(words(root), /not recorded in this view\. That does not mean that nothing is pending/);
  const file = ui.export([0]);
  assert.equal(file.format, 'p2p-offramp/offline-recovery-references/v1'); assert.equal('unresolvedSubmissions' in file, false);
});
