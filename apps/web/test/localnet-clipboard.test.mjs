import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLIPBOARD_EMPTY_MESSAGE,
  CLIPBOARD_FALLBACK_MESSAGE,
  CLIPBOARD_SECRET_REFUSED_MESSAGE,
  copyTextToClipboard,
} from '../src/localnet/clipboard.ts';

test('copyTextToClipboard succeeds via navigator.clipboard writer without echoing copied data in status message', async () => {
  const written = [];
  const tradeId = 'ab'.repeat(32);
  const res = await copyTextToClipboard(tradeId, {
    label: 'trade ID',
    clipboard: {
      async writeText(text) { written.push(text); },
    },
  });
  assert.deepEqual(written, [tradeId]);
  assert.deepEqual(res, {
    ok: true,
    fallback: false,
    message: 'Copied trade ID.',
    selected: false,
  });
  assert.equal(res.message.includes(tradeId), false);
});

test('copyTextToClipboard returns explicit fallback and selects input-like element when clipboard is unavailable', async () => {
  let focused = false;
  let selected = false;
  const target = {
    focus() { focused = true; },
    select() { selected = true; },
  };
  const res = await copyTextToClipboard('0x' + 'cd'.repeat(20), {
    label: 'escrow address',
    clipboard: null,
    fallbackTarget: target,
  });
  assert.deepEqual(res, {
    ok: false,
    fallback: true,
    message: CLIPBOARD_FALLBACK_MESSAGE,
    selected: true,
  });
  assert.equal(focused, true);
  assert.equal(selected, true);
});

test('copyTextToClipboard falls back gracefully when writeText rejects and selects DOM-node code elements via Range', async () => {
  const calls = [];
  const fakeNode = {};
  const fakeRange = {
    selectNodeContents(node) { calls.push(['selectNodeContents', node === fakeNode]); },
  };
  const fakeSelection = {
    removeAllRanges() { calls.push(['removeAllRanges']); },
    addRange(range) { calls.push(['addRange', range === fakeRange]); },
  };

  const res = await copyTextToClipboard('0x' + 'ef'.repeat(32), {
    label: 'transaction hash',
    clipboard: {
      async writeText() { throw new Error('NotAllowedError'); },
    },
    fallbackTarget: fakeNode,
    selection: fakeSelection,
    createRange: () => fakeRange,
  });

  assert.deepEqual(res, {
    ok: false,
    fallback: true,
    message: CLIPBOARD_FALLBACK_MESSAGE,
    selected: true,
  });
  assert.deepEqual(calls, [
    ['selectNodeContents', true],
    ['removeAllRanges'],
    ['addRange', true],
  ]);
});

test('copyTextToClipboard refuses empty inputs and PEM private-key blocks without touching clipboard', async () => {
  let writes = 0;
  const clipboard = { async writeText() { writes++; } };

  const empty = await copyTextToClipboard('', { clipboard });
  assert.deepEqual(empty, { ok: false, fallback: true, message: CLIPBOARD_EMPTY_MESSAGE, selected: false });

  const pem = ['-----BEGIN ', 'EC ', 'PRIVATE KEY-----\nabc'].join('');
  const refused = await copyTextToClipboard(pem, { clipboard });
  assert.deepEqual(refused, { ok: false, fallback: true, message: CLIPBOARD_SECRET_REFUSED_MESSAGE, selected: false });

  const lowerPem = ['-----begin ', 'private key-----\nabc'].join('');
  assert.deepEqual(
    await copyTextToClipboard(lowerPem, { clipboard }),
    { ok: false, fallback: true, message: CLIPBOARD_SECRET_REFUSED_MESSAGE, selected: false },
  );
  assert.deepEqual(
    await copyTextToClipboard('nsec1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq', { clipboard }),
    { ok: false, fallback: true, message: CLIPBOARD_SECRET_REFUSED_MESSAGE, selected: false },
  );
  assert.deepEqual(
    await copyTextToClipboard('xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi', { clipboard }),
    { ok: false, fallback: true, message: CLIPBOARD_SECRET_REFUSED_MESSAGE, selected: false },
  );
  assert.equal(writes, 0);

  // Failing selection helper never throws.
  const brokenTarget = { select() { throw new Error('selection blocked'); } };
  const safeFail = await copyTextToClipboard('0x1234', { clipboard: null, fallbackTarget: brokenTarget });
  assert.deepEqual(safeFail, { ok: false, fallback: true, message: CLIPBOARD_FALLBACK_MESSAGE, selected: false });
});

test('CopyButton announces live status feedback on clipboard copy and fallback without leaking value', async () => {
  const { readFile } = await import('node:fs/promises');
  const { runInNewContext } = await import('node:vm');
  const { transformWithOxc } = await import('vite');
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function CopyButton('), source.indexOf('export function LocalnetRoot'));
  const { code } = await transformWithOxc(body, 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });
  const slots = [];
  let index = 0;
  const jsx = (type, props, ...children) => ({ type, props: { ...props, children } });
  const nodes = (node, pred) => Array.isArray(node) ? node.flatMap(c => nodes(c, pred))
    : !node || typeof node !== 'object' ? [] : [...(pred(node) ? [node] : []), ...nodes(node.props?.children, pred)];
  const words = node => Array.isArray(node) ? node.map(words).join('') : typeof node === 'string' || typeof node === 'number' ? String(node)
    : node?.props ? words(node.props.children) : '';

  let nextResult = { ok: true, fallback: false, message: 'Copied trade ID.', selected: false };
  const calls = [];
  const context = {
    React: { Fragment: 'fragment' },
    jsx,
    copyTextToClipboard: async (value, opts) => { calls.push({ value, label: opts?.label }); return nextResult; },
    useState(initial) {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = initial;
      return [slots[slot], value => { slots[slot] = value; }];
    },
  };
  runInNewContext(`${code}\nglobalThis.CopyButton = CopyButton;`, context);

  const flush = () => new Promise(resolve => setImmediate(resolve));
  const value = 'ab'.repeat(32);
  const render = () => { index = 0; return context.CopyButton({ value, label: 'trade ID' }); };

  let tree = render();
  const btn = nodes(tree, n => n.type === 'button')[0];
  assert.equal(btn.props['aria-label'], 'Copy trade ID');
  btn.props.onClick({ currentTarget: null });
  await flush();
  tree = render();
  assert.deepEqual(calls, [{ value, label: 'trade ID' }]);
  assert.equal(words(nodes(tree, n => n.type === 'button')[0]), 'Copied');
  const status = nodes(tree, n => n.props?.role === 'status')[0];
  assert.equal(words(status), 'Copied trade ID.');

  nextResult = { ok: false, fallback: true, message: CLIPBOARD_FALLBACK_MESSAGE, selected: true };
  nodes(tree, n => n.type === 'button')[0].props.onClick({ currentTarget: null });
  await flush();
  tree = render();
  assert.equal(words(nodes(tree, n => n.type === 'button')[0]), 'Copy');
  assert.equal(words(nodes(tree, n => n.props?.role === 'status')[0]), CLIPBOARD_FALLBACK_MESSAGE);
});

