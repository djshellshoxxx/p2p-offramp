import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { transformWithOxc } from 'vite';
import { createLocalnetClient } from '../src/localnet/client.ts';
import { AD_PUBLISH_AMOUNT_MAX_DIGITS } from '../src/localnet/validation.ts';
import { buildRepublishDraft, filterLocalnetAds } from '../src/localnet/market-filter.ts';
import { ACCEPT_MINUTES, ESCROW_HOURS, parseOfferTiming } from '../src/localnet/offer-timing.ts';
import { resultCopy } from '../src/localnet/result-copy.ts';
import { buildPendingWithdrawals } from '../../../packages/wallet/localnet.ts';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { PASS, world, negotiate, until } from './support/localnet-resumption-fixture.mjs';

const ZERO = `0x${'0'.repeat(40)}`;
const word = value => BigInt(value).toString(16).padStart(64, '0');
const escrow = (trade, status) =>
  '0x' + [trade.seller, trade.escrowExpirySeconds, status, trade.buyer, 0, trade.amountBaseUnits].map(word).join('');
const creditSelector = buildPendingWithdrawals(`0x${'5'.repeat(40)}`, `0x${'3'.repeat(40)}`, ZERO).data.slice(0, 10);
const jsx = (type, props, ...children) => ({ type, props: { ...props, children } });
const nodes = (node, pred) =>
  Array.isArray(node)
    ? node.flatMap(c => nodes(c, pred))
    : !node || typeof node !== 'object'
      ? []
      : [...(pred(node) ? [node] : []), ...nodes(node.props?.children, pred)];
const words = node =>
  Array.isArray(node)
    ? node.map(words).join('')
    : typeof node === 'string' || typeof node === 'number'
      ? String(node)
      : node?.props
        ? words(node.props.children)
        : '';

function creditNode(party, answer) {
  const request = party.external.request;
  const state = { answer };
  party.external.request = async input => {
    if (input.method !== 'eth_call' || !input.params[0].data.startsWith(creditSelector)) return request(input);
    return state.answer(input);
  };
  return state;
}

test('duet-0ad63e68ed: funded listing is marked consumed, offers withdrawal, and editing it publishes a fresh usable orderId', async t => {
  const w = await world(t);
  const { seller, buyer, chain } = w;

  const tradeId = await negotiate(w);
  const originalAd = seller.snapshot.ads[0];
  assert.equal(Boolean(originalAd.consumed), false, 'unfunded trade does not consume listing');

  // Fund the trade on chain and refresh seller so recordFundingObservation marks the listing consumed.
  const trade = seller.snapshot.trades.find(item => item.id === tradeId);
  chain.escrows.set(tradeId, escrow(trade, 1));
  await seller.command({ type: 'refresh' });

  const consumedAd = seller.snapshot.ads.find(ad => ad.key === originalAd.key);
  assert.ok(consumedAd);
  assert.equal(consumedAd.consumed, true, 'seller own listing exposes consumed: true after funding');
  assert.ok(consumedAd.withdrawEventId, 'consumed listing still offers withdrawal');

  // Market UI displays consumed state and keeps Withdraw offer available.
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const marketBody = source.slice(source.indexOf('function Market('), source.indexOf('function OfferForm('));
  const { code: marketCode } = await transformWithOxc(marketBody, 'LocalnetRoot.tsx', {
    lang: 'tsx',
    jsx: { runtime: 'classic', pragma: 'jsx' },
  });
  const marketCtx = {
    Date,
    React: { Fragment: 'fragment' },
    jsx,
    AD_PUBLISH_AMOUNT_MAX_DIGITS,
    setTimeout: () => 0,
    clearTimeout() {},
    useState: initial => [initial, () => {}],
    useEffect() {},
  };
  runInNewContext(`${marketCode}\nglobalThis.Market = Market;`, marketCtx);
  const marketTree = marketCtx.Market({
    config: w.config,
    snapshot: seller.snapshot,
    busy: false,
    send: async () => ({ ok: true }),
    exact: () => null,
    filterAds: filterLocalnetAds,
    republishDraft: buildRepublishDraft,
  });
  assert.match(words(marketTree), /used by a funded trade/i);
  assert.ok(nodes(marketTree, n => n.type === 'button' && words(n) === 'Withdraw offer').length >= 1);

  // Seller edits the consumed listing via sourceAdKey -> publishes under a fresh orderId so it is usable again!
  await seller.command({
    type: 'ad.publish',
    assetId: 'native',
    amountBaseUnits: '2500',
    currency: 'EUR',
    sourceAdKey: consumedAd.key,
  });
  const freshAd = seller.snapshot.ads.find(ad => ad.key !== consumedAd.key);
  assert.ok(freshAd, 'editing a consumed listing publishes under a new orderId');
  assert.equal(Boolean(freshAd.consumed), false);
  assert.equal(freshAd.amountBaseUnits, '2500');
  assert.equal(freshAd.currency, 'EUR');

  // A second buyer profile can take the newly edited listing and seller receives the take-request!
  const buyer2 = await w.party(1);
  await buyer2.command({ type: 'profile.create', passphrase: PASS });
  await buyer2.command({ type: 'wallet.connect' });
  await until(() => buyer2.snapshot.ads.some(ad => ad.key === freshAd.key));

  const priorSellerSessions = new Set(seller.snapshot.sessions.map(s => s.id));
  await buyer2.command({ type: 'ad.take', adKey: freshAd.key });
  await until(() => seller.snapshot.sessions.some(s => !priorSellerSessions.has(s.id) && s.state === 'taken'));
  const newSession = seller.snapshot.sessions.find(s => !priorSellerSessions.has(s.id));
  assert.equal(newSession.amountBaseUnits, '2500');
  assert.equal(newSession.currency, 'EUR');
});

test('duet-cdf60dc1cd: editing an unconsumed listing cancels unanswered takes on old terms and never shows the new amount on an outdated request', async t => {
  const w = await world(t);
  const { seller, buyer, hub } = w;

  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 1);
  const adKey = buyer.snapshot.ads[0].key;

  await buyer.command({ type: 'ad.take', adKey });
  await until(() => seller.snapshot.sessions.length === 1);
  const sessionId = seller.snapshot.sessions[0].id;
  assert.equal(seller.snapshot.sessions[0].amountBaseUnits, '1000');
  assert.equal(buyer.snapshot.sessions[0].amountBaseUnits, '1000');

  // Hold the cancel gift-wrap on the relay briefly after the public ad update so we can also verify buyer's pre-cancel view!
  const origConnect = hub.connect.bind(hub);
  let heldCancel = null;
  let holdKind1059 = false;
  // Delay the next kind-1059 event after the kind-38383 ad event is broadcast.
  const origPush = hub.events.push.bind(hub.events);
  hub.events.push = event => {
    if (holdKind1059 && event.kind === 1059 && heldCancel === null) {
      heldCancel = event;
      hub.delayNext();
    }
    return origPush(event);
  };
  void origConnect;
  holdKind1059 = true;

  await seller.command({
    type: 'ad.publish',
    assetId: 'native',
    amountBaseUnits: '2500',
    currency: 'EUR',
    sourceAdKey: adKey,
  });
  holdKind1059 = false;

  // Seller immediately cancelled the unanswered take on the old terms.
  assert.equal(seller.snapshot.sessions.find(s => s.id === sessionId)?.state, 'cancelled');

  // Before the held cancel wrap reaches buyer, buyer already received the updated 2500 EUR public ad,
  // and buyer's old 1000 USD take-request must NOT display 2500 EUR!
  await until(() => buyer.snapshot.ads[0]?.amountBaseUnits === '2500');
  const buyerPreCancel = buyer.snapshot.sessions.find(s => s.id === sessionId);
  assert.equal(buyerPreCancel.amountBaseUnits, null, 'old take never displays mutated amount from edited listing');
  assert.equal(buyerPreCancel.adOutdated, true, 'session flags that the listing moved to a newer version');

  // Sessions UI renders "offer updated (older version)" when adOutdated is true.
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const sessionsBody = source.slice(source.indexOf('function OfferForm('), source.indexOf('/** The Worker issues a new one-shot review ID'));
  const { code: sessionsCode } = await transformWithOxc(sessionsBody, 'LocalnetRoot.tsx', {
    lang: 'tsx',
    jsx: { runtime: 'classic', pragma: 'jsx' },
  });
  const scope = {
    useState: initial => [initial, () => {}],
    ACCEPT_MINUTES,
    ESCROW_HOURS,
    parseOfferTiming,
    React: { Fragment: 'fragment' },
    jsx: (type, props, ...children) => (typeof type === 'function' ? type(props) : { type, props: { ...props, children } }),
  };
  runInNewContext(`${sessionsCode}\nglobalThis.Sessions = Sessions;`, scope);
  const rendered = scope.Sessions({
    snapshot: { sessions: [{ ...buyerPreCancel, selected: true }], wallet: { account: '0x2' } },
    busy: false,
    send: async () => {},
  });
  assert.match(words(rendered), /older version/i);

  // Deliver the cancel wrap -> buyer session transitions to cancelled instead of waiting forever.
  if (heldCancel) hub.deliverDelayed();
  await until(() => buyer.snapshot.sessions.find(s => s.id === sessionId)?.state === 'cancelled');
});

test('duet-5dcf386e00: settled trade with waiting or unreadable deferred credit cannot be archived by its recipient until withdrawn', async t => {
  const w = await world(t);
  const { seller, buyer, chain } = w;
  const id = await negotiate(w);
  const trade = seller.snapshot.trades.find(item => item.id === id);

  // Settle as released (recipient = buyer) with 1000 wei deferred payout credit waiting.
  chain.escrows.set(id, escrow(trade, 2));
  const buyerCredit = creditNode(buyer, () => `0x${word(1000)}`);
  creditNode(seller, () => `0x${word(1000)}`);

  await buyer.command({ type: 'refresh' });
  await seller.command({ type: 'refresh' });

  // Buyer is the recipient: Review withdrawal is available, archiving is blocked!
  const buyerView = buyer.snapshot.trades.find(item => item.id === id);
  assert.equal(buyerView.canWithdraw, true);
  assert.equal(buyerView.canArchive, false, 'recipient cannot archive while deferred credit > 0');
  const refusedPositive = await buyer.command({ type: 'trade.archive', tradeId: id, confirmed: true }, false);
  assert.equal(refusedPositive.code, 'DEFERRED_CREDIT_PENDING');
  assert.match(resultCopy('DEFERRED_CREDIT_PENDING').text, /Review withdrawal/);

  // Unreadable credit on recipient also blocks archiving so credit is never treated as zero.
  buyerCredit.answer = () => {
    throw new Error('RPC credit read failed');
  };
  await buyer.command({ type: 'refresh' });
  assert.equal(buyer.snapshot.trades.find(item => item.id === id).recipientCredit, 'unavailable');
  assert.equal(buyer.snapshot.trades.find(item => item.id === id).canArchive, false);
  const refusedUnavailable = await buyer.command({ type: 'trade.archive', tradeId: id, confirmed: true }, false);
  assert.equal(refusedUnavailable.code, 'DEFERRED_CREDIT_PENDING');

  // Seller is not the recipient of a released trade, so seller can archive their finished record cleanly.
  assert.equal(seller.snapshot.trades.find(item => item.id === id).canArchive, true);
  await seller.command({ type: 'trade.archive', tradeId: id, confirmed: true });
  assert.equal(seller.snapshot.trades.length, 0);

  // Once buyer's pendingWithdrawals is withdrawn to 0, buyer can archive cleanly.
  buyerCredit.answer = () => `0x${word(0)}`;
  await buyer.command({ type: 'refresh' });
  assert.equal(buyer.snapshot.trades.find(item => item.id === id).canArchive, true);
  await buyer.command({ type: 'trade.archive', tradeId: id, confirmed: true });
  assert.equal(buyer.snapshot.trades.length, 0);
});

test('duet-20c2343560: createLocalnetClient requests window persistent storage after create/unlock and LocalnetRoot renders status', async t => {
  const w = await world(t);
  let persisted = false;
  let persistCalls = 0;
  let persistedCalls = 0;
  const fakeStorage = {
    async persisted() {
      persistedCalls++;
      return persisted;
    },
    async persist() {
      persistCalls++;
      persisted = true;
      return true;
    },
  };

  const listeners = new Set();
  const fakeProvider = {
    async request() {
      return [];
    },
    on() {},
    removeListener() {},
  };
  let nextReply = (_cmd, baseSnap) => ({ ok: true, snapshot: baseSnap });
  const fakeWorker = {
    addEventListener(type, fn) {
      if (type === 'message') listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'message') listeners.delete(fn);
    },
    terminate() {
      listeners.clear();
    },
    postMessage(msg) {
      if (msg.kind !== 'command') return;
      const baseSnap = {
        version: 1,
        phase: msg.command.type === 'profile.lock' || msg.command.type === 'status' ? 'locked' : 'ready',
        profileIds: ['aa'.repeat(16)],
        profileId: msg.command.type === 'profile.lock' || msg.command.type === 'status' ? null : 'aa'.repeat(16),
        publicKey: msg.command.type === 'profile.lock' || msg.command.type === 'status' ? null : 'bb'.repeat(32),
        wallet: null,
        relay: 'open',
        ads: [],
        sessions: [],
        trades: [],
        review: null,
        error: null,
      };
      const result = nextReply(msg.command, baseSnap);
      queueMicrotask(() => {
        for (const fn of [...listeners]) fn({ data: { kind: 'result', id: msg.id, result } });
      });
    },
  };

  const client = createLocalnetClient(w.config, fakeProvider, {
    createWorker: () => fakeWorker,
    storage: fakeStorage,
    lifecycle: false,
  });
  t.after(() => client.dispose());

  await until(() => persistedCalls >= 1 && client.storagePersistence().status === 'not-persisted');
  assert.equal(persistCalls, 0, 'startup checks persisted() without prompting persist()');

  let notifications = 0;
  const unsub = client.subscribeStoragePersistence(() => {
    notifications++;
  });
  t.after(unsub);

  // Failed unlock must not call persist().
  nextReply = (_cmd, baseSnap) => ({ ok: false, code: 'UNAUTHORIZED', snapshot: { ...baseSnap, phase: 'locked', profileId: null, publicKey: null } });
  const failed = await client.request({ type: 'profile.unlock', profileId: 'aa'.repeat(16), passphrase: PASS });
  assert.equal(failed.ok, false);
  assert.equal(persistCalls, 0);

  // Successful create requests window persistent storage and transitions status to persisted.
  nextReply = (_cmd, baseSnap) => ({ ok: true, snapshot: baseSnap });
  const created = await client.request({ type: 'profile.create', passphrase: PASS });
  assert.equal(created.ok, true);
  await until(() => client.storagePersistence().status === 'persisted');
  assert.equal(persistCalls, 1);
  assert.ok(notifications >= 1);
  assert.deepEqual(client.storagePersistence(), { status: 'persisted', supported: true, persisted: true });

  // Render StoragePersistenceNote across all 4 states, legacy client without storagePersistence, and verify subscription cleanup.
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const noteBody = source.slice(source.indexOf('function StoragePersistenceNote('), source.indexOf('function AutoLockNotice('));
  const { code: noteCode } = await transformWithOxc(noteBody, 'LocalnetRoot.tsx', {
    lang: 'tsx',
    jsx: { runtime: 'classic', pragma: 'jsx' },
  });
  function mountNote(mockClient) {
    const slots = [];
    const cleanups = [];
    let idx = 0;
    const ctx = {
      React: { Fragment: 'fragment' },
      jsx,
      useState(initial) {
        const s = idx++;
        if (!(s in slots)) slots[s] = typeof initial === 'function' ? initial() : initial;
        return [slots[s], v => { slots[s] = v; }];
      },
      useEffect(fn) {
        const cleanup = fn();
        if (typeof cleanup === 'function') cleanups.push(cleanup);
      },
    };
    runInNewContext(`${noteCode}\nglobalThis.StoragePersistenceNote = StoragePersistenceNote;`, ctx);
    return {
      render: () => { idx = 0; return ctx.StoragePersistenceNote({ client: mockClient }); },
      unmount: () => { for (const fn of cleanups.splice(0)) fn(); },
    };
  }

  // Legacy mock client without storagePersistence renders null cleanly.
  assert.equal(mountNote({ snapshot: () => null }).render(), null);
  assert.equal(mountNote(null).render(), null);

  let currentSnap = { status: 'unknown', supported: false, persisted: false };
  let activeSubs = 0;
  let listener = null;
  const subClient = {
    storagePersistence: () => currentSnap,
    subscribeStoragePersistence(fn) {
      activeSubs++;
      listener = fn;
      return () => { activeSubs--; listener = null; };
    },
  };
  const mounted = mountNote(subClient);
  let tree = mounted.render();
  assert.equal(activeSubs, 1);
  assert.equal(tree.props['data-persistence-status'], 'unknown');
  assert.match(words(tree), /Checking browser persistent storage status/);

  for (const [nextStatus, pattern] of [
    [{ status: 'not-persisted', supported: true, persisted: false }, /not granted.*evict/i],
    [{ status: 'persisted', supported: true, persisted: true }, /granted for this origin.*encrypted backup/i],
    [{ status: 'unsupported', supported: false, persisted: false }, /unsupported or unavailable.*encrypted backup/i],
  ]) {
    currentSnap = nextStatus;
    listener();
    tree = mounted.render();
    assert.equal(tree.props['data-persistence-status'], nextStatus.status);
    assert.match(words(tree), pattern);
  }
  mounted.unmount();
  assert.equal(activeSubs, 0, 'StoragePersistenceNote unsubscribes on unmount');
});

test('audit-L2: Market edit clears republish banner when AD_EDIT_STILL_OPEN / AD_EDIT_PARTLY_OPEN confirms revision published', async () => {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const marketBody = source.slice(source.indexOf('function Market('), source.indexOf('function OfferForm('));
  const { code } = await transformWithOxc(marketBody, 'LocalnetRoot.tsx', {
    lang: 'tsx',
    jsx: { runtime: 'classic', pragma: 'jsx' },
  });
  const slots = [];
  let idx = 0;
  let nextResult = { ok: false, code: 'AD_EDIT_STILL_OPEN' };
  const ctx = {
    Date: class extends Date { static now() { return 1_760_000_000_000; } },
    React: { Fragment: 'fragment' },
    jsx,
    AD_PUBLISH_AMOUNT_MAX_DIGITS,
    setTimeout: () => 0,
    clearTimeout() {},
    useState(initial) {
      const s = idx++;
      if (!(s in slots)) slots[s] = initial;
      return [slots[s], v => { slots[s] = v; }];
    },
    useEffect() {},
  };
  runInNewContext(`${code}\nglobalThis.Market = Market;`, ctx);
  const config = {
    network: {
      chainIdentity: '31337',
      assets: [{ id: 'native', kind: 'native', decimals: 18, transferPolicy: 'exact-transfer' }],
      deployments: [{ address: `0x${'aa'.repeat(20)}`, supportedAssetIds: ['native'] }],
    },
  };
  const ownAd = {
    key: `${'11'.repeat(32)}:p2p-offramp:v1:${'22'.repeat(32)}`,
    maker: '11'.repeat(32),
    assetId: 'native',
    amountBaseUnits: '1000',
    currency: 'USD',
    expiresAtSeconds: String(1_760_000_000 + 3600),
    own: true,
    withdrawEventId: '33'.repeat(32),
  };
  const render = () => {
    idx = 0;
    return ctx.Market({
      config,
      snapshot: { ads: [ownAd], wallet: { account: '0x1', chainId: '31337' } },
      busy: false,
      send: async () => nextResult,
      exact: () => null,
      filterAds: filterLocalnetAds,
      republishDraft: buildRepublishDraft,
    });
  };

  let tree = render();
  nodes(tree, n => n.type === 'button' && words(n) === 'Edit in form')[0].props.onClick();
  tree = render();
  assert.equal(nodes(tree, n => n.props?.['data-testid'] === 'republish-note').length, 1);

  // Pre-publish failure (e.g. AD_UNAVAILABLE) retains edit banner.
  nextResult = { ok: false, code: 'AD_UNAVAILABLE' };
  nodes(tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  tree = render();
  assert.equal(nodes(tree, n => n.props?.['data-testid'] === 'republish-note').length, 1);

  // Post-publish take-cancel warning (AD_EDIT_STILL_OPEN) clears edit banner because the new revision published.
  nextResult = { ok: false, code: 'AD_EDIT_STILL_OPEN' };
  nodes(tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  tree = render();
  assert.equal(nodes(tree, n => n.props?.['data-testid'] === 'republish-note').length, 0, 'edit banner clears after AD_EDIT_STILL_OPEN');
});

