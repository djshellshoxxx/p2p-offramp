import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { transformWithOxc } from 'vite';
import { world, negotiate, until } from './support/localnet-resumption-fixture.mjs';
import { FUNDING_SAFETY_MARGIN_SECONDS } from '../../../packages/exchange/src/peer-acceptance.ts';
import { FUNDING_SUBMISSION_MARGIN_SECONDS } from '../../../packages/domain/index.ts';
import { LocalnetTradeStatus } from '../src/localnet/LocalnetTradeStatus.tsx';
import { sourceCatalog } from '../src/ui/locale/en.ts';

// Same technique as localnet-resumption-ui.test.mjs: execute the real component source with stubbed JSX and hooks.
// DOM, Worker and IndexedDB qualification stays in the browser gate.
const emit = async (path, from, to) => {
  const source = await readFile(new URL(path, import.meta.url), 'utf8');
  const start = source.indexOf(from), end = to ? source.indexOf(to, start) : source.length;
  assert.ok(start >= 0 && end > start, `${from} not found in ${path}`);
  const body = source.slice(start, end).replace(/^export /gm, '');
  return { source, code: (await transformWithOxc(body, 'component.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } })).code };
};
const jsx = (type, props, ...children) => ({ type, props: { ...props, children } });
const findAll = (node, predicate, found = []) => {
  if (Array.isArray(node)) { for (const child of node) findAll(child, predicate, found); return found; }
  if (!node || typeof node !== 'object') return found;
  if (predicate(node)) found.push(node);
  for (const value of Object.values(node.props ?? {})) if (value && typeof value === 'object') findAll(value, predicate, found);
  return found;
};
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ');
const copy = key => sourceCatalog[key].source;

test('the localnet trades list gives every trade its own status card wired to the sessions and the clock', async () => {
  const { source, code } = await emit('../src/localnet/LocalnetRoot.tsx', 'function TradeList(');
  const root = source.slice(source.indexOf('export function LocalnetRoot'), source.indexOf('function TradeList('));
  // Pin the whole call site and its place inside the unlocked profile: busy and exitBusy must include an open wallet review, and the
  // production clock (no `now` prop) must be used.
  assert.ok(root.includes([
    '        <Sessions snapshot={snapshot} busy={busy || Boolean(review)} send={send} />',
    '        <TradeList snapshot={snapshot} busy={busy || Boolean(review)} exitBusy={exitBusy || Boolean(review)} chatBusy={chatPending} send={send} />',
    '      </div>}',
  ].join('\n')), 'LocalnetRoot renders the trades list once, unconditionally, inside the unlocked profile');
  assert.equal(root.split('<TradeList ').length, 2, 'exactly one trades list');
  // ...and the block it sits in opens on the unlocked profile alone (no wallet or other condition hides the trades).
  assert.equal(root.split('\n').filter(line => line.includes('data-private="localnet-profile"')).map(line => line.trim()).join('|'),
    '{unlocked && <div key={`private:${snapshot.profileId}`} data-private="localnet-profile">');
  function Trade() {} function LocalnetTradeStatus() {}
  const context = { Trade, LocalnetTradeStatus, jsx, React: { Fragment: 'fragment' } };
  runInNewContext(`${code}\nglobalThis.render = TradeList;`, context);
  const trades = [{ id: 'ab'.repeat(32) }, { id: 'cd'.repeat(32) }], sessions = [{ id: 's1' }], now = () => 42, send = async () => undefined;
  for (const busy of [true, false]) {
    const tree = context.render({ snapshot: { trades, sessions }, busy, send, now });
    assert.equal(tree.type, 'section'); assert.equal(tree.props['aria-labelledby'], 'trades-title');
    assert.equal(findAll(tree, node => node.type === 'h2' && node.props.id === 'trades-title').length, 1);
    const rendered = findAll(tree, node => node.type === Trade);
    assert.equal(rendered.length, 2);
    rendered.forEach((node, index) => {
      assert.equal(node.props.trade, trades[index]); assert.equal(node.props.busy, busy); assert.equal(node.props.send, send);
      const status = node.props.status;
      assert.equal(status?.type, LocalnetTradeStatus, 'each trade carries a status card');
      assert.equal(status.props.trade, trades[index]); assert.equal(status.props.sessions, sessions); assert.equal(status.props.now, now);
    });
    assert.equal(findAll(tree, node => node.type === 'p' && node.props.className === 'helper').length, 0, 'no empty-state text beside trades');
  }
  // Production passes no clock, so each card must fall back to its own Date.now default.
  const production = findAll(context.render({ snapshot: { trades, sessions }, busy: false, send }), node => node.type === LocalnetTradeStatus);
  assert.equal(production.length, 2);
  for (const status of production) assert.equal(status.props.now, undefined, 'TradeList adds no clock of its own');
  const empty = context.render({ snapshot: { trades: [], sessions }, busy: false, send });
  assert.equal(findAll(empty, node => node.type === Trade).length, 0);
  assert.equal(findAll(empty, node => node.type === 'p' && node.props.className === 'helper' && node.props.children.includes('Agreed terms and recovery records will appear here.')).length, 1);
});

test('the localnet status card re-reads the clock on every render and re-renders on a 5 s timer it cleans up', async () => {
  const { code } = await emit('../src/localnet/LocalnetTradeStatus.tsx', 'export const STATUS_TICK_MS');
  // Minimal hook runtime: state survives re-renders, effects run after a render when their deps change.
  const slots = [], timers = new Map(), seen = [];
  let index = 0, rerender = false, nextTimer = 1;
  const context = {
    jsx, TradeStatusCard() {},
    localnetTradeStatus: (trade, sessions, nowMs) => { seen.push(nowMs); return { status: 'accepted' }; },
    useState(initial) {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = typeof initial === 'function' ? initial() : initial;
      // Like React, an update to an Object.is-equal value schedules no re-render.
      return [slots[slot], update => {
        const next = typeof update === 'function' ? update(slots[slot]) : update;
        if (!Object.is(next, slots[slot])) { slots[slot] = next; rerender = true; }
      }];
    },
    useEffect(effect, deps) {
      const slot = index++, previous = slots[slot];
      if (previous && deps && deps.every((dep, k) => Object.is(dep, previous.deps[k]))) return;
      pending.push(() => { previous?.cleanup?.(); slots[slot] = { deps, cleanup: effect() }; });
    },
    setInterval(callback, ms) { const id = nextTimer++; timers.set(id, { callback, ms }); return id; },
    clearInterval(id) { timers.delete(id); },
  };
  const pending = [];
  runInNewContext(`${code}\nglobalThis.Component = LocalnetTradeStatus; globalThis.tick = STATUS_TICK_MS;`, context);
  let clock = 1_000;
  const props = { trade: { id: 'ab'.repeat(32), escrowExpirySeconds: '1', chainTimeSeconds: '1' }, sessions: [], now: () => clock };
  const render = () => { index = 0; rerender = false; const tree = context.Component(props); pending.splice(0).forEach(run => run()); return tree; };

  render();
  assert.deepEqual(seen, [1_000]);
  assert.equal(context.tick, 5_000);
  assert.deepEqual([...timers.values()].map(timer => timer.ms), [5_000], 'one refresh timer');
  for (const [step, time] of [[1, 70_000], [2, 140_000], [3, 210_000]]) {
    clock = time; [...timers.values()][0].callback();
    assert.equal(rerender, true, `tick ${step} forces a re-render`);
    render();
  }
  assert.deepEqual(seen, [1_000, 70_000, 140_000, 210_000], 'every render reads the clock again instead of a value frozen at mount');
  assert.equal(timers.size, 1, 'the timer is not duplicated by re-renders');
  slots.forEach(slot => slot?.cleanup?.());
  assert.equal(timers.size, 0, 'unmount clears the timer');
});

test('a default localnet trade from the real controller tells the seller to lock and the buyer to wait', async t => {
  // Regression: a funding cutoff equal to the default escrow length told both people "too late" on every trade.
  const w = await world(t); await negotiate(w);
  // Production cards get no `now` prop and read Date.now.
  t.mock.method(Date, 'now', () => w.chain.now * 1000 + 1000);
  for (const [who, key] of [['seller', 'tradeStatus.nextFundEscrow'], ['buyer', 'tradeStatus.nextWaitForFunding']]) {
    const snapshot = w[who].snapshot, trade = snapshot.trades[0];
    assert.equal(BigInt(trade.escrowExpirySeconds) - BigInt(trade.acceptBeforeSeconds), 2_700n, 'controller defaults: 900 s to accept, 3600 s escrow');
    for (const props of [{ now: () => w.chain.now * 1000 + 1000 }, {}]) {
      const body = text(renderToStaticMarkup(createElement(LocalnetTradeStatus, { trade, sessions: snapshot.sessions, ...props })));
      assert.ok(body.includes(copy(key)), `${who} ${Object.keys(props)}: ${body}`);
      assert.ok(!body.includes(copy('tradeStatus.nextTooLateToFund')), who);
    }
  }
});

test('the card stops recommending funding exactly where the controller starts refusing it', async t => {
  assert.equal(FUNDING_SUBMISSION_MARGIN_SECONDS, FUNDING_SAFETY_MARGIN_SECONDS, 'domain mirrors the exchange funding margin');
  const w = await world(t); await negotiate(w);
  const accept = Number(w.seller.snapshot.trades[0].acceptBeforeSeconds);
  for (const [offset, ok, key] of [[FUNDING_SAFETY_MARGIN_SECONDS + 1, true, 'tradeStatus.nextFundEscrow'], [FUNDING_SAFETY_MARGIN_SECONDS, false, 'tradeStatus.nextTooLateToFund']]) {
    w.chain.now = accept - offset;
    await w.seller.command({ type: 'refresh' });
    await until(() => w.seller.snapshot.trades[0]?.chainTimeSeconds === String(w.chain.now));
    const snapshot = w.seller.snapshot, trade = snapshot.trades[0];
    const body = text(renderToStaticMarkup(createElement(LocalnetTradeStatus, { trade, sessions: snapshot.sessions, now: () => w.chain.now * 1000 + 100 })));
    assert.ok(body.includes(copy(key)), `${offset}: ${body}`);
    const result = await w.seller.command({ type: 'review.prepare', action: 'fund', tradeId: trade.id }, null);
    assert.equal(result.ok, ok, `${offset}: ${JSON.stringify(result).slice(0, 200)}`);
    if (ok) await w.seller.command({ type: 'review.cancel' }); else assert.equal(result.code, 'EXPIRED');
  }
});

test('a lagging chain timestamp cannot make the card advise funding where the controller refuses it', async t => {
  // On an idle chain the finalized timestamp trails the clock the exchange checks its funding margin against.
  const w = await world(t); await negotiate(w);
  const accept = Number(w.seller.snapshot.trades[0].acceptBeforeSeconds);
  w.chain.now = accept - 150;
  for (const who of ['seller', 'buyer']) {
    await w[who].command({ type: 'refresh' });
    await until(() => w[who].snapshot.trades[0]?.chainTimeSeconds === String(w.chain.now));
  }
  w.chain.now = accept - 120; // 30 s pass with no new chain read; the snapshot is still fresh
  for (const who of ['seller', 'buyer']) {
    const snapshot = w[who].snapshot, trade = snapshot.trades[0];
    const body = text(renderToStaticMarkup(createElement(LocalnetTradeStatus, { trade, sessions: snapshot.sessions, now: () => w.chain.now * 1000 })));
    assert.ok(body.includes(copy('tradeStatus.nextTooLateToFund')), `${who}: ${body}`);
  }
  const result = await w.seller.command({ type: 'review.prepare', action: 'fund', tradeId: w.seller.snapshot.trades[0].id }, null);
  assert.equal(result.ok, false); assert.equal(result.code, 'EXPIRED');
});
