import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { transformWithOxc } from 'vite';
import { parseBackupVerificationReceipt, MAX_BACKUP_BYTES } from '../../../packages/schemas/index.ts';
import { LocalPolicyError, localPolicyCode, runBoundedImport } from '../src/content-policy/local-policy.ts';
import { LocalBackupVerification } from '../src/ui/LocalBackupVerification.tsx';
import { messages as m } from '../src/ui/messages.ts';

const profileId = 'aa'.repeat(16), other = 'bb'.repeat(16);
const receipt = { profileId, scope: 'complete-profile-v1', revision: 7, backupSha256: 'cc'.repeat(32), envelopeSha256: 'dd'.repeat(32) };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { resolve, promise }; };
const source = await readFile(new URL('../src/ui/LocalBackupVerification.tsx', import.meta.url), 'utf8');
const { code } = await transformWithOxc(source.replace(/^import .*$/gm, '').replace(/^export (type|function) /gm, '$1 '),
  'LocalBackupVerification.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });
const find = (tree, match) => Array.isArray(tree) ? tree.map(child => find(child, match)).find(Boolean) :
  !tree?.props ? undefined : match(tree) ? tree : find(tree.props.children, match);

// Execute the actual form handlers, bounded importer and receipt parser with controlled file and Worker timing.
function mount(t, respond = async () => receipt) {
  const calls = [], slots = [], effects = [], password = { value: '' }, file = { value: '', files: [] };
  const element = { elements: { namedItem: name => name === 'verification-file' ? file : password },
    reset() { password.value = ''; file.value = ''; file.files = []; } };
  const props = { profileId, busy: false, verify: command => { calls.push(command); return respond(command); } };
  let index = 0, dirty = false;
  const context = { AbortController, m, parseBackupVerificationReceipt, LocalPolicyError, localPolicyCode, runBoundedImport,
    useId: () => 'local-check',
    useRef(initial) { return slots[index++] ??= { current: initial }; },
    useState(initial) {
      const i = index++; if (!(i in slots)) slots[i] = initial;
      return [slots[i], next => { if (!Object.is(next, slots[i])) { slots[i] = next; dirty = true; } }];
    },
    useLayoutEffect(run, deps) {
      const i = index++, previous = effects[i];
      if (!previous || deps.some((dep, j) => !Object.is(dep, previous.deps[j]))) effects[i] = { deps, run, cleanup: previous?.cleanup };
    },
    jsx(type, props, ...children) {
      if (type === 'form') props.ref.current = element;
      return { type, props: { ...props, children } };
    },
  };
  runInNewContext(code + '\nglobalThis.Component = LocalBackupVerification;', context);
  function render(changes = {}) {
    Object.assign(props, changes);
    for (let n = 0; n < 8; n++) {
      index = 0; dirty = false;
      const tree = context.Component(props);
      for (const effect of effects) if (effect?.run) { effect.cleanup?.(); effect.cleanup = effect.run(); effect.run = null; }
      if (!dirty) return tree;
    }
    assert.fail('layout did not settle');
  }
  const unmount = () => { for (const effect of effects.splice(0)) effect?.cleanup?.(); };
  render(); t.after(unmount);
  return { calls, password, file, render, unmount,
    select(arrayBuffer = async () => new Uint8Array([2, 4, 6]).buffer, size = 3) {
      file.files = [{ arrayBuffer, size }]; file.value = 'private.backup'; password.value = 'synthetic secret';
    },
    submit() { return find(render(), node => node.type === 'form').props.onSubmit({ preventDefault() {}, currentTarget: element }); },
    success() { return find(render(), node => node.props['data-testid'] === 'local-backup-verification-result'); },
    edit() { find(render(), node => node.props.type === 'file').props.onChange(); },
  };
}

test('the shared form labels both local backup formats and explains the limits of a point-in-time check', () => {
  const html = renderToStaticMarkup(createElement(LocalBackupVerification, { profileId, busy: true, verify: assert.fail }));
  for (const label of [m.backupVerifyTitle, m.backupVerifyFile, m.backupVerifyPassphrase, m.backupVerifyScope, m.backupVerify]) assert.ok(html.includes(label));
  assert.match(html, /<form[^>]+aria-labelledby=[^>]+aria-describedby=/);
  assert.match(html, /type="file"[^>]+\.json,\.backup/);
  assert.match(html, /type="password"[^>]+disabled/);
  assert.doesNotMatch(html, /local-backup-verification-result/);
});

test('one explicit submit clears both inputs, preserves its own busy cycle, wipes bytes and retires the result on another operation', async t => {
  const held = deferred(), ui = mount(t, () => held.promise);
  ui.select(); const first = ui.submit(); await ui.submit();
  assert.equal(ui.password.value, ''); assert.equal(ui.file.value, ''); await turn();
  assert.equal(ui.calls.length, 1);
  const [{ type, passphrase, bytes, profileId: owner }] = ui.calls;
  assert.deepEqual([type, owner, passphrase, ...bytes], ['backup.verify', profileId, 'synthetic secret', 2, 4, 6]);
  ui.render({ busy: true }); held.resolve(receipt); await first;
  assert.ok(bytes.every(byte => byte === 0)); assert.equal(ui.success(), undefined);
  ui.render({ busy: false });
  assert.ok(JSON.stringify(ui.success()).includes(m.backupVerified(profileId, receipt.revision)));
  ui.edit(); assert.equal(ui.success(), undefined);
  ui.select(); await ui.submit(); assert.ok(ui.success());
  ui.render({ busy: true }); ui.render({ busy: false }); assert.equal(ui.success(), undefined);
});

test('an oversized or empty import, mismatched profile, malformed receipt and private failures never establish verification', async t => {
  let response = null, reads = 0;
  const ui = mount(t, async () => { if (response instanceof Error) throw response; return response; });
  ui.select(() => { reads++; return new ArrayBuffer(1); }, MAX_BACKUP_BYTES + 1); await ui.submit();
  assert.equal(reads, 0);
  ui.select(async () => new ArrayBuffer(0), 0); await ui.submit(); assert.equal(ui.calls.length, 0);
  for (response of [null, 'BACKUP_MISMATCH', 'AUTHENTICATION_FAILED', 'private worker failure',
    { ...receipt, profileId: other }, { ...receipt, current: true }, { ...receipt, revision: -1 },
    { ...receipt, envelopeSha256: 'short' }, new Error('private worker failure')]) {
    ui.select(); await ui.submit();
    assert.equal(ui.success(), undefined); assert.ok(find(ui.render(), node => node.props.role === 'alert'));
    if (response === 'BACKUP_MISMATCH') assert.ok(JSON.stringify(ui.render()).includes(m.backupVerifyMismatch));
    assert.doesNotMatch(JSON.stringify(ui.render()), /private worker failure|synthetic secret|private\.backup/);
    assert.ok(ui.calls.at(-1).bytes.every(byte => byte === 0));
  }
});

test('busy, profile, callback, file and unmount changes retire pending file reads before dispatch', async t => {
  for (const change of [ui => ui.render({ busy: true }), ui => ui.render({ profileId: other }),
    ui => ui.render({ verify: assert.fail }), ui => ui.edit(), ui => ui.unmount()]) {
    const ui = mount(t), held = deferred(), bytes = new Uint8Array([1, 2, 3]);
    ui.select(() => held.promise); const pending = ui.submit();
    change(ui); held.resolve(bytes.buffer); await pending;
    assert.equal(ui.calls.length, 0); assert.ok(bytes.every(byte => byte === 0));
  }
});

test('a replaced session wipes an in-flight buffer and suppresses a late matching receipt', async t => {
  const held = deferred(), ui = mount(t, () => held.promise);
  ui.select(); const pending = ui.submit(); await turn();
  ui.render({ verify: async () => null });
  assert.ok(ui.calls[0].bytes.every(byte => byte === 0));
  held.resolve(receipt); await pending; assert.equal(ui.success(), undefined);
});

test('cancelling verification suppresses late file errors and leaves only a dismissal notice', async t => {
  const held = deferred(), ui = mount(t, () => held.promise);
  ui.select(); const pending = ui.submit(); await turn();
  const cancel = find(ui.render({ busy: true }), node => node.type === 'button' && node.props.type === 'button');
  cancel.props.onClick();
  assert.ok(ui.calls[0].bytes.every(byte => byte === 0));
  held.resolve('BACKUP_MISMATCH'); await pending;
  const tree = ui.render({ busy: false });
  assert.ok(JSON.stringify(tree).includes(m.backupVerifyCancelled));
  assert.equal(find(tree, node => node.props.role === 'alert'), undefined);
  assert.equal(ui.success(), undefined);
});
