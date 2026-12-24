import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { transformWithOxc } from 'vite';
import { exactAmount } from '../src/localnet/display.ts';

test('idle Market retires offers at each signed cutoff without requesting a new snapshot', async () => {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function Market('), source.indexOf('function OfferForm('));
  const { code } = await transformWithOxc(body, 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });
  const slots = [], timers = new Map(), cleanups = [], visible = [];
  let now = 9_999, index = 0, updated = false;
  const context = {
    Date: class extends Date { static now() { return now; } }, React: { Fragment: 'fragment' },
    jsx(type, props) { if (type === 'article') visible.push(props['data-ad-key']); },
    useState(initial) {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = initial;
      return [slots[slot], value => { updated = !Object.is(value, slots[slot]); slots[slot] = value; }];
    },
    useEffect(effect) { const cleanup = effect(); if (cleanup) cleanups.push(cleanup); },
    setTimeout(callback, delay) { timers.set(callback, delay); return callback; },
    clearTimeout(id) { timers.delete(id); },
  };
  runInNewContext(`${code}\nglobalThis.render = Market;`, context);
  const snapshot = { ads: [{ key: 'later', expiresAtSeconds: '15' }, { key: 'first', own: true, withdrawEventId: 'id', expiresAtSeconds: '10' }] };
  const cleanup = () => cleanups.splice(0).forEach(clear => clear());
  const render = () => {
    cleanup(); index = 0; visible.length = 0; updated = false;
    context.render({ config: { network: { assets: [] } }, snapshot, busy: false, send: () => assert.fail('unexpected command'),
      exact: (units, id) => exactAmount(units, id, []) });
  };
  render();
  assert.deepEqual(visible, ['later', 'first']);
  assert.deepEqual([...timers.values()], [1]);
  now = 10_000;
  timers.keys().next().value();
  assert.equal(updated, true);
  render();
  assert.deepEqual(visible, ['later']);
  assert.deepEqual([...timers.values()], [5_000]);
  cleanup();
  assert.equal(timers.size, 0, 'unmount clears the pending deadline');
  now = 15_000;
  render();
  assert.deepEqual(visible, []);
  assert.equal(timers.size, 0, 'no polling on an empty market');
});
