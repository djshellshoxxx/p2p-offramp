/**
 * A typo when a profile is created locks it for good: there is no passphrase recovery and backups need the same passphrase.
 * Both localnet create forms (EVM and Solana) ask twice, refuse a mismatch or fewer than 12 characters before any command
 * exists, say so in the page, and keep the create passphrase apart from the unlock passphrase. The vault itself imposes
 * no minimum (packages/schemas/src/vault.ts), so the UI is where this is enforced.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';
import { transformWithOxc } from 'vite';

const jsx = (type, props, ...children) => ({ type, props: { ...props, children } });
const nodes = (node, predicate) => Array.isArray(node) ? node.flatMap(child => nodes(child, predicate)) :
  !node || typeof node !== 'object' ? [] : [...(predicate(node) ? [node] : []), ...nodes(node.props?.children, predicate)];
const words = node => Array.isArray(node) ? node.map(words).join('') : typeof node === 'string' || typeof node === 'number' ? String(node)
  : node?.props ? words(node.props.children) : '';
const compile = async body => (await transformWithOxc(body, 'component.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } })).code;
const GOOD = 'public synthetic create confirm passphrase';
const PROFILE = 'a'.repeat(32);

// ---- EVM localnet ------------------------------------------------------------------------------------------------

async function evmForm() {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const emitted = await compile(source.slice(source.indexOf('function ProfileForms('), source.indexOf('function BackupPanel(')));
  const slots = [], sent = [];
  let index = 0, prevented = 0;
  const context = { jsx, React: { Fragment: 'fragment' }, InterruptedRestore() {},
    useState(initial) { const slot = index++; if (!(slot in slots)) slots[slot] = initial; return [slots[slot], value => { slots[slot] = value; }]; } };
  runInNewContext(`${emitted}\nglobalThis.render = ProfileForms;`, context);
  const snapshot = { profileIds: [PROFILE], restoredProfileId: undefined };
  const render = (busy = false) => { index = 0; return context.render({ snapshot, busy, send: async command => { sent.push(JSON.parse(JSON.stringify(command))); return undefined; } }); };
  const field = id => nodes(render(), node => node.props?.id === id)[0];
  const type = (id, value) => field(id).props.onChange({ target: { value } });
  const form = title => nodes(render(), node => node.type === 'form' && words(node).includes(title))[0];
  const submit = (title = 'Create a profile') => form(title).props.onSubmit({ preventDefault() { prevented++; } });
  const button = label => nodes(render(), node => node.type === 'button' && words(node) === label)[0];
  return { render, field, type, submit, button, sent, get prevented() { return prevented; } };
}

test('the EVM create form asks twice, names the 12-character minimum, and says there is no reset', async () => {
  const ui = await evmForm();
  const pass = ui.field('localnet-create-pass'), confirm = ui.field('localnet-create-confirm');
  assert.ok(pass && confirm, 'a confirm field exists beside the passphrase');
  for (const input of [pass, confirm]) {
    assert.equal(input.props.type, 'password'); assert.equal(input.props.minLength, 12); assert.equal(input.props.required, true);
    assert.equal(input.props.autoComplete, 'new-password'); assert.equal(input.props.maxLength, 1024);
  }
  assert.match(words(nodes(ui.render(), node => node.type === 'label' && node.props.htmlFor === 'localnet-create-confirm')[0]), /Confirm/);
  const help = words(nodes(ui.render(), node => node.props?.id === 'localnet-create-help')[0]);
  assert.match(help, /at least 12 characters/i); assert.match(help, /no passphrase reset/i); assert.match(help, /separately from your encrypted backup/i);
  assert.equal(pass.props['aria-describedby'], 'localnet-create-help');
  assert.equal(ui.button('Create profile').props.disabled, true, 'nothing typed yet');
});

test('a mismatch or a short passphrase never reaches the Worker, and a mismatch is said in the page', async () => {
  const ui = await evmForm();
  ui.type('localnet-create-pass', GOOD);
  ui.type('localnet-create-confirm', GOOD.slice(0, 10));
  assert.equal(nodes(ui.render(), node => node.props?.id === 'localnet-create-mismatch').length, 0, 'no alert while the second field is still being typed');
  assert.equal(ui.button('Create profile').props.disabled, true);
  ui.submit(); assert.deepEqual(ui.sent, []);
  ui.type('localnet-create-confirm', GOOD.replace('create', 'creatf'));
  const alert = nodes(ui.render(), node => node.props?.id === 'localnet-create-mismatch')[0];
  assert.ok(alert, 'a wrong second entry is named'); assert.equal(alert.props.role, 'alert'); assert.match(words(alert), /do not match/);
  assert.equal(ui.field('localnet-create-confirm').props['aria-invalid'], true);
  assert.equal(ui.button('Create profile').props.disabled, true);
  ui.submit(); assert.deepEqual(ui.sent, [], 'an Enter press cannot bypass the disabled button');
  ui.type('localnet-create-confirm', GOOD + 'x');
  assert.ok(nodes(ui.render(), node => node.props?.id === 'localnet-create-mismatch')[0], 'a longer second entry is a mismatch too');
  // Matching but too short: the vault would accept it, the UI does not.
  ui.type('localnet-create-pass', 'short pass 1'.slice(0, 11)); ui.type('localnet-create-confirm', 'short pass 1'.slice(0, 11));
  assert.equal(nodes(ui.render(), node => node.props?.id === 'localnet-create-mismatch').length, 0);
  assert.equal(ui.button('Create profile').props.disabled, true);
  ui.submit(); assert.deepEqual(ui.sent, []);
});

test('matching passphrases of 12 or more characters create the profile once and clear both fields', async () => {
  const ui = await evmForm();
  ui.type('localnet-create-pass', GOOD); ui.type('localnet-create-confirm', GOOD);
  assert.equal(ui.button('Create profile').props.disabled, false);
  ui.submit();
  assert.deepEqual(ui.sent, [{ type: 'profile.create', passphrase: GOOD }]);
  assert.equal(ui.prevented, 1);
  assert.equal(ui.field('localnet-create-pass').props.value, ''); assert.equal(ui.field('localnet-create-confirm').props.value, '');
  ui.submit(); assert.equal(ui.sent.length, 1, 'cleared fields cannot create a second profile');
  // Exactly 12 characters is the boundary.
  ui.type('localnet-create-pass', 'x'.repeat(12)); ui.type('localnet-create-confirm', 'x'.repeat(12));
  assert.equal(ui.button('Create profile').props.disabled, false);
  // A busy screen submits nothing and keeps what was typed.
  ui.render(true);
  const busyForm = nodes(ui.render(true), node => node.type === 'form' && words(node).includes('Create a profile'))[0];
  busyForm.props.onSubmit({ preventDefault() {} });
  assert.equal(ui.sent.length, 1); assert.equal(ui.field('localnet-create-pass').props.value, 'x'.repeat(12));
});

test('the unlock form keeps its own passphrase and has no confirm field', async () => {
  const ui = await evmForm();
  ui.type('localnet-create-pass', GOOD); ui.type('localnet-create-confirm', GOOD);
  ui.type('localnet-unlock-pass', 'the existing profile passphrase');
  assert.equal(ui.field('localnet-create-pass').props.value, GOOD);
  ui.submit('Open an existing profile');
  assert.deepEqual(ui.sent, [{ type: 'profile.unlock', profileId: PROFILE, passphrase: 'the existing profile passphrase' }]);
  assert.equal(ui.field('localnet-create-pass').props.value, GOOD, 'unlocking leaves the create fields alone');
  assert.equal(ui.field('localnet-unlock-pass').props.minLength, undefined, 'an old profile may have a shorter passphrase');
});

// ---- Solana localnet ---------------------------------------------------------------------------------------------

const solanaSource = await readFile(new URL('../src/solana-localnet/SolanaLocalnetRoot.tsx', import.meta.url), 'utf8');
const solanaCode = await compile(solanaSource.slice(solanaSource.indexOf('function download')).replace('export function SolanaLocalnetRoot', 'function SolanaLocalnetRoot'));

async function solana(t) {
  const states = [], refs = [], effects = [], calls = [];
  let stateAt = 0, refAt = 0, effectAt = 0, live = true, listener;
  const snapshot = { version: 1, phase: 'locked', profileIds: [PROFILE], profileId: null, wallet: null, review: null, error: null, proposals: [],
    tradeCapacity: { used: 0, limit: 8 }, trades: [] };
  const client = { snapshot: () => snapshot, subscribe(fn) { listener = fn; fn(snapshot); return () => {}; }, dispose() {},
    async request(command) { calls.push(JSON.parse(JSON.stringify(command))); return { ok: true, snapshot }; } };
  const document = Object.assign(new EventTarget(), { hidden: false, createElement() { return { click() {} }; } });
  const context = {
    useState(initial) { const at = stateAt++; if (!(at in states)) states[at] = initial; return [states[at], value => {
      if (live) states[at] = typeof value === 'function' ? value(states[at]) : value; }]; },
    useRef(initial) { const at = refAt++; return refs[at] ??= { current: initial }; },
    useEffect(callback) { const at = effectAt++; effects[at] ??= { callback }; },
    MAX_BACKUP_BYTES: 64 * 1024 * 1024, Uint8Array, TextEncoder, Blob, document, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} }, setTimeout() {},
    SOLANA_LOCALNET_BANNER: 'Local test', __P2P_SOLANA_LOCALNET_CONFIG__: {}, parseSolanaLocalnetConfig: async () => ({}), createSolanaRecoveryClient: () => client,
    discoverSolanaWallets(fn) { fn([{ id: 1, name: 'Fixture wallet', wallet: {} }]); return () => {}; },
    useCallback: fn => fn, LocalBackupVerification: 'verify-backup', LockedBackup: 'locked-backup', React: { Fragment: 'fragment' }, jsx,
  };
  runInNewContext(`${solanaCode}\nglobalThis.Root = SolanaLocalnetRoot;`, context);
  const render = () => {
    stateAt = refAt = effectAt = 0; const root = context.Root();
    for (const effect of effects) if (!effect.ran) { effect.ran = true; effect.stop = effect.callback(); }
    return root;
  };
  const label = text => nodes(render(), node => node.type === 'label' && words(node).startsWith(text))[0];
  const input = text => nodes(label(text), node => node.type === 'input')[0];
  const button = text => { const node = nodes(render(), n => n.type === 'button' && words(n) === text)[0]; assert.ok(node, text); return node; };
  t.after(() => { if (live) { for (const effect of effects) effect.stop?.(); live = false; } });
  render();
  nodes(render(), n => n.type === 'select' && n.props.id === 'solana-wallet-choice')[0].props.onChange({ target: { value: '1' } });
  button('Use selected wallet').props.onClick(); await turn();
  calls.length = 0;
  return { render, label, input, button, calls,
    typeCreate(value, again = value) { input('Passphrase for the new profile').props.onChange({ target: { value } }); input('Confirm passphrase for the new profile').props.onChange({ target: { value: again } }); },
    selectProfile() { nodes(render(), n => n.type === 'select' && n.props.id === 'solana-profile-choice')[0].props.onChange({ target: { value: PROFILE } }); } };
}

test('the Solana create form asks twice with a 12-character minimum and a note to store the passphrase apart', async t => {
  const ui = await solana(t);
  const create = ui.input('Passphrase for the new profile'), confirm = ui.input('Confirm passphrase for the new profile');
  assert.ok(create && confirm);
  for (const input of [create, confirm]) { assert.equal(input.props.type, 'password'); assert.equal(input.props.minLength, 12); assert.equal(input.props.autoComplete, 'new-password'); }
  const shown = words(ui.render());
  assert.match(shown, /at least 12 characters/i); assert.match(shown, /no passphrase reset/i); assert.match(shown, /separately from your encrypted backup/i);
  assert.equal(ui.button('Create recovery profile').props.disabled, true, 'nothing typed yet');
  assert.equal(ui.input('Profile passphrase').props.minLength, undefined, 'unlock keeps accepting an older, shorter passphrase');
});

test('a Solana mismatch or short passphrase sends nothing, and a good pair creates once and clears both fields', async t => {
  const ui = await solana(t);
  ui.typeCreate(GOOD, GOOD + 'x');
  assert.match(words(nodes(ui.render(), n => n.props.role === 'alert')), /do not match/);
  assert.equal(ui.button('Create recovery profile').props.disabled, true);
  ui.button('Create recovery profile').props.onClick(); await turn();
  assert.deepEqual(ui.calls, [], 'a forced click cannot bypass the guard');
  ui.typeCreate('short pass 1'.slice(0, 11));
  assert.equal(ui.button('Create recovery profile').props.disabled, true);
  ui.button('Create recovery profile').props.onClick(); await turn();
  assert.deepEqual(ui.calls, []);
  ui.typeCreate(GOOD);
  assert.equal(nodes(ui.render(), n => n.props.role === 'alert').length, 0);
  assert.equal(ui.button('Create recovery profile').props.disabled, false);
  ui.button('Create recovery profile').props.onClick(); await turn();
  assert.deepEqual(ui.calls, [{ type: 'profile.create', passphrase: GOOD }]);
  assert.equal(ui.input('Passphrase for the new profile').props.value, ''); assert.equal(ui.input('Confirm passphrase for the new profile').props.value, '');
});

test('the Solana create and unlock passphrases are separate state', async t => {
  const ui = await solana(t);
  ui.input('Profile passphrase').props.onChange({ target: { value: 'the existing profile passphrase' } });
  assert.equal(ui.input('Passphrase for the new profile').props.value, '', 'typing an unlock passphrase does not fill the create form');
  assert.equal(ui.button('Create recovery profile').props.disabled, true);
  ui.typeCreate(GOOD);
  assert.equal(ui.input('Profile passphrase').props.value, 'the existing profile passphrase');
  ui.selectProfile();
  ui.button('Unlock recovery profile').props.onClick(); await turn();
  assert.deepEqual(ui.calls, [{ type: 'profile.unlock', profileId: PROFILE, passphrase: 'the existing profile passphrase' }]);
});
