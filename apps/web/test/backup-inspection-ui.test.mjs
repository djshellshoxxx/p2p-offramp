/** W17-3: the inspection form's handlers run with the maintained bounded file import; Worker crypto has its own suites. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { transformWithOxc } from 'vite';
import { BACKUP_RECORD_KINDS, MAX_BACKUP_BYTES, parseBackupInspection } from '../../../packages/schemas/index.ts';
import { LocalPolicyError, localPolicyCode, runBoundedImport } from '../src/content-policy/local-policy.ts';
import { Recovery } from '../src/ui/Pages.tsx';
import { backupInspectionCopy as c } from '../src/ui/backup-inspection-copy.ts';
import { errorMessage } from '../src/ui/routes.ts';

const source = await readFile(new URL('../src/ui/BackupInspectionForm.tsx', import.meta.url), 'utf8');
const emitted = (await transformWithOxc(source.slice(source.indexOf('type Notice =')).replace(/^export /gm, ''), 'BackupInspectionForm.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } })).code;
const SECRET = 'ordinary fixture passphrase', none = { total: 0, readable: 0, unchecked: 0, unsupportedVersion: 0, damaged: 0 };
const noChain = { savedTrades: 0, journalTrades: 0, transactions: 0, unresolved: 0, unresolvedMarked: 0, deployments: 0, chainReferences: 0 };
const inspection = (change = {}) => parseBackupInspection({ scope: 'backup-file-inspection-v1', formatVersion: 1, sourceProfileId: 'a'.repeat(32), revision: 4, exported: true,
  authenticated: true, recoverability: 'readable', externalWalletKeysIncluded: false, storedCopy: 'file-older', recordCount: 3,
  records: { identity: none, preference: none, trade: none, chat: none, journal: { ...none, total: 3, readable: 3 } },
  chains: { evm: { savedTrades: 0, journalTrades: 2, transactions: 3, unresolved: 2, unresolvedMarked: 1, deployments: 1, chainReferences: 1 }, solana: noChain }, ...change });
const ok = value => ({ ok: true, value }), refusal = code => ({ ok: false, error: { code, messageKey: '' } });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const nodes = (node, match) => Array.isArray(node) ? node.flatMap(child => nodes(child, match)) : !node || typeof node !== 'object' ? [] : [...(match(node) ? [node] : []), ...nodes(node.props?.children, match)];
const words = node => Array.isArray(node) ? node.map(words).join(' ') : typeof node === 'string' || typeof node === 'number' ? String(node) : node?.props ? words(node.props.children) : '';

function mounted(t) {
  const states = [], refs = [], effects = [], calls = []; let at = [0, 0, 0], dirty = false, active = true, scope = 1, reply = ok(inspection()), held = null, reads = 0;
  const make = () => ({ selectionScope: () => scope, getSnapshot: () => null, subscribe: () => () => {},
    async inspectBackup(bytes, passphrase, signal) { calls.push({ bytes, passphrase, signal, copy: [...bytes] }); return held ? held.promise : reply; } });
  let services = make();
  const input = { value: SECRET }, file = { value: '', files: [] };
  const form = { elements: { namedItem: name => name === 'inspection-file' ? file : input }, reset() { input.value = ''; file.value = ''; file.files = []; } };
  const context = { c, errorMessage, BACKUP_RECORD_KINDS, MAX_BACKUP_BYTES, AbortController, LocalPolicyError, localPolicyCode, runBoundedImport,
    useSyncExternalStore: (_s, read) => read(),
    useState(initial) { const i = at[0]++; if (!(i in states)) states[i] = initial; return [states[i], next => { if (active && !Object.is(next, states[i])) { states[i] = next; dirty = true; } }]; },
    useRef(initial) { return refs[at[1]++] ??= { current: initial }; },
    useLayoutEffect(callback, deps) { const i = at[2]++, old = effects[i]; if (!old || deps.some((d, n) => !Object.is(d, old.deps[n]))) effects[i] = { callback, deps, pending: true, stop: old?.stop }; },
    jsx(type, props, ...children) { if (type === 'form') props.ref.current = form; return typeof type === 'function' ? type({ ...props, children }) : { type, props: { ...props, children } }; } };
  runInNewContext(`${emitted}\nglobalThis.Form = BackupInspectionForm;`, context);
  const render = () => { for (let i = 0; i < 10; i++) { dirty = false; at = [0, 0, 0]; const root = context.Form({ services });
    for (const effect of effects) if (effect.pending) { effect.pending = false; effect.stop?.(); effect.stop = effect.callback(); } if (!dirty) return root; } assert.fail('did not settle'); };
  const unmount = () => { if (active) { for (const effect of effects) effect.stop?.(); active = false; } }; t.after(unmount); render();
  return { calls, input, file, render, unmount, get reads() { return reads; }, text: () => words(render()),
    select({ size = 3, reader } = {}) { input.value = SECRET; file.value = 'x.json'; file.files = [{ size, async arrayBuffer() { reads++; return reader ? reader() : new Uint8Array([11, 22, 33]).buffer; } }]; },
    submit() { render().props.onSubmit({ preventDefault() {}, currentTarget: form }); }, cancel() { nodes(render(), n => n.type === 'button' && words(n) === c.cancel)[0].props.onClick(); },
    reply(value) { reply = value; }, hold() { return held = deferred(); }, retire() { scope++; }, replace() { services = make(); } };
}
const shown = ui => ui.text().includes(c.resultTitle);

test('a result states the three facts, the older copy and the missing wallet keys, and clears every input', async t => {
  const ui = mounted(t); ui.select(); ui.submit(); assert.equal(ui.input.value, ''); assert.equal(ui.file.value, ''); await turn();
  assert.equal(ui.calls[0].passphrase, SECRET); assert.deepEqual(ui.calls[0].copy, [11, 22, 33]); assert.ok(ui.calls[0].bytes.every(byte => byte === 0));
  const value = inspection(), text = ui.text();
  for (const line of [c.exported(value), c.authentic, c.recoverable(value), c.stored(value), c.walletKeys, c.unresolved, ...c.chainRows(value.chains.evm)]) assert.ok(text.includes(line), line);
  assert.match(c.stored(value), /older backup/); assert.match(c.authentic, /does not prove/); assert.equal(text.includes(SECRET), false);
  assert.equal(nodes(ui.render(), n => n.props.role === 'status').length, 1);
});

test('a revision number alone never states which copy is older or complete', () => {
  // A rolled-back or copied browser profile keeps its key and continues with its own revisions, so both copies can hold unique records.
  for (const storedCopy of ['file-older', 'file-newer']) {
    const text = c.stored(inspection({ storedCopy }));
    assert.match(text, /revision number/); assert.match(text, /probably/); assert.match(text, /each copy can hold records that the other lacks/); assert.doesNotMatch(text, /are missing from this file/);
  }
});

test('zero unresolved transactions still states what the counts cannot show', async t => {
  const ui = mounted(t), settled = { savedTrades: 1, journalTrades: 0, transactions: 0, unresolved: 0, unresolvedMarked: 0, deployments: 0, chainReferences: 0 };
  ui.reply(ok(inspection({ recoverability: 'unchecked', recordCount: 1, records: { identity: none, preference: none, trade: { ...none, total: 1, unchecked: 1 }, chat: none, journal: none }, chains: { evm: settled, solana: noChain } })));
  ui.select(); ui.submit(); await turn(); const text = ui.text(); assert.ok(shown(ui));
  assert.match(text, /sent after the export/); assert.match(text, /does not prove that nothing was sent/); assert.equal(text.includes(c.unresolved), false);
});

test('unsupported or damaged records are never presented as recoverable', async t => {
  const ui = mounted(t), value = inspection({ recoverability: 'incomplete', records: { identity: none, preference: none, trade: none, chat: none, journal: { total: 3, readable: 2, unchecked: 0, unsupportedVersion: 1, damaged: 0 } } });
  ui.reply(ok(value)); ui.select(); ui.submit(); await turn(); const text = ui.text();
  assert.ok(text.includes(c.recoverable(value))); assert.match(text, /not recoverable by this version/); assert.ok(text.includes(c.journalBlocked)); assert.equal(text.includes(c.recoverable(inspection())), false);
});

test('a refusal shows the shared authentication error and no result', async t => {
  const ui = mounted(t); ui.select(); ui.submit(); await turn(); assert.ok(shown(ui));
  ui.reply(refusal('AUTHENTICATION_FAILED')); ui.select(); ui.submit(); await turn(); const text = ui.text();
  assert.ok(text.includes(errorMessage('AUTHENTICATION_FAILED'))); assert.ok(text.includes(c.refused)); assert.equal(shown(ui), false);
});

test('missing and oversized files are not read', async t => {
  const ui = mounted(t); ui.submit(); await turn(); assert.ok(ui.text().includes(c.fileRequired));
  ui.select({ size: MAX_BACKUP_BYTES + 1 }); ui.submit(); await turn(); assert.equal(ui.reads, 0); assert.equal(ui.calls.length, 0); assert.equal(ui.input.value, ''); assert.ok(ui.text().includes(errorMessage('LIMIT_EXCEEDED')));
});

for (const [name, act] of [['a lock or profile switch', ui => ui.retire()], ['a replaced service', ui => ui.replace()],
  ['a new file', ui => nodes(ui.render(), n => n.props.id === 'inspection-file')[0].props.onChange()], ['a new passphrase', ui => nodes(ui.render(), n => n.props.id === 'inspection-passphrase')[0].props.onChange()]])
  test(`${name} clears the displayed result`, async t => { const ui = mounted(t); ui.select(); ui.submit(); await turn(); assert.ok(shown(ui)); act(ui); assert.equal(shown(ui), false); assert.equal(ui.calls.length, 1); });

for (const [name, act] of [['lock', ui => { ui.retire(); ui.render(); }], ['cancel', ui => ui.cancel()], ['navigation', ui => ui.unmount()]])
  test(`${name} during inspection aborts it, clears bytes and ignores the late result`, async t => {
    const ui = mounted(t), late = ui.hold(); ui.select(); ui.submit(); await turn(); act(ui);
    assert.equal(ui.calls[0].signal.aborted, true); assert.ok(ui.calls[0].bytes.every(byte => byte === 0)); assert.equal(ui.input.value, '');
    late.resolve(ok(inspection())); await turn(); if (name !== 'navigation') assert.equal(shown(ui), false);
  });

test('inspection shares the one-at-a-time import with every other file form', async t => {
  const ui = mounted(t), gate = deferred(), other = runBoundedImport('restore-backup', { size: 1, arrayBuffer: async () => new Uint8Array([1]).buffer }, undefined, () => gate.promise);
  ui.select(); ui.submit(); await turn(); assert.equal(ui.reads, 0); assert.ok(ui.text().includes(errorMessage('BUSY')));
  gate.resolve(); await other; ui.select(); ui.submit(); await turn(); assert.equal(ui.calls.length, 1);
});

test('the backup page labels both inputs and starts no operation; it hides the form without the command', () => {
  const status = { state: 'locked' }, services = { current: status, profileId: null, getSnapshot: () => status, selectionScope: () => 1, subscribe: () => () => {}, inspectBackup() { assert.fail('render must not inspect'); } };
  const html = renderToStaticMarkup(createElement(Recovery, { services, onOpenRestored() {} }));
  assert.ok(html.includes(c.help)); assert.match(html, /<label for="inspection-file">/); assert.match(html, /<label for="inspection-passphrase">/);
  assert.match(html, /id="inspection-file"[^>]*aria-describedby="inspection-file-help"/); assert.doesNotMatch(html.match(/<input id="inspection-file"[^>]*>/)[0], /disabled/, 'usable while locked');
  const { inspectBackup: _none, ...without } = services; assert.equal(renderToStaticMarkup(createElement(Recovery, { services: without, onOpenRestored() {} })).includes(c.title), false);
});
