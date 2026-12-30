import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { transformWithOxc } from 'vite';
import { parseLocalnetCommand, AD_PUBLISH_AMOUNT_MAX_DIGITS } from '../src/localnet/validation.ts';
import { buildRepublishDraft, filterLocalnetAds, filterLocalnetTrades } from '../src/localnet/market-filter.ts';
import {
  clearTradeEvidenceStateAsync,
  createEvidenceEntry,
  loadTradeEvidenceState,
  localEvidenceStorageKey,
  PAYMENT_EVIDENCE_NON_AUTHORITY,
  saveTradeEvidenceState,
} from '../src/localnet/evidence-pack.ts';
import { projectTradeChat } from '../src/localnet/chat-view.ts';
import { PASS, world, negotiate, until } from './support/localnet-resumption-fixture.mjs';

const jsx = (type, props, ...children) => ({ type, props: { ...props, children } });
const nodes = (node, pred) => Array.isArray(node)
  ? node.flatMap(c => nodes(c, pred))
  : !node || typeof node !== 'object'
    ? []
    : [...(pred(node) ? [node] : []), ...nodes(node.props?.children, pred)];
const words = node => Array.isArray(node)
  ? node.map(words).join('')
  : typeof node === 'string' || typeof node === 'number'
    ? String(node)
    : node?.props
      ? words(node.props.children)
      : '';

function flaky(hub) {
  const push = hub.events.push.bind(hub.events);
  const link = { down: true, attempts: [] };
  hub.events.push = event => {
    link.attempts.push(structuredClone(event));
    if (!link.down) return push(event);
    throw new Error('Synthetic relay failure');
  };
  return link;
}

const NOW_MS = 1_760_000_000_000;

function makeAd(overrides = {}) {
  return {
    key: `${'11'.repeat(32)}:p2p-offramp:v1:${'22'.repeat(32)}`,
    maker: '11'.repeat(32),
    assetId: 'native',
    amountBaseUnits: '10000000000000000',
    currency: 'USD',
    expiresAtSeconds: String(Math.floor(NOW_MS / 1000) + 3600),
    own: true,
    withdrawEventId: '33'.repeat(32),
    ...overrides,
  };
}

function makeTrade(overrides = {}) {
  return {
    id: 'ab'.repeat(32),
    sessionId: null,
    role: 'seller',
    restored: false,
    seller: `0x${'11'.repeat(20)}`,
    buyer: `0x${'22'.repeat(20)}`,
    assetId: 'native',
    amountBaseUnits: '1000',
    fiatCurrency: 'USD',
    fiatMinorUnits: '1000',
    fiatScale: 2,
    canCheckPayment: false,
    payment: null,
    acceptBeforeSeconds: '1767226500',
    escrowExpirySeconds: '1767229200',
    peerAcceptance: 'both-verified',
    manualRiskAcknowledged: true,
    resumption: 'not-required',
    canResume: false,
    canArchive: false,
    chainState: 'funded',
    chainObservedAtMs: NOW_MS,
    chainFresh: true,
    chainTimeSeconds: '1760000000',
    chainLagSeconds: 0,
    intents: [],
    chatUnavailable: false,
    chatRefusal: null,
    chat: [],
    approval: null,
    tokenReadError: false,
    canApprove: false,
    canFund: false,
    canRelease: false,
    canRefund: false,
    canWithdraw: false,
    settlement: null,
    recipientCredit: null,
    withdrawalReceipt: null,
    priorCreditOf: null,
    ...overrides,
  };
}

test('duet-5d09fa5146: publish amount shares 38-digit parser limit, visibly refuses 39-78 digits without truncating, and keeps filters untouched', async () => {
  assert.equal(AD_PUBLISH_AMOUNT_MAX_DIGITS, 38);
  assert.equal(
    parseLocalnetCommand({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '9'.repeat(38), currency: 'USD' }).amountBaseUnits,
    '9'.repeat(38),
  );
  assert.throws(() => parseLocalnetCommand({ type: 'ad.publish', assetId: 'native', amountBaseUnits: `1${'0'.repeat(38)}`, currency: 'USD' }));
  assert.throws(() => parseLocalnetCommand({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '0123', currency: 'USD' }));

  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function Market('), source.indexOf('function OfferForm('));
  const { code } = await transformWithOxc(body, 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });
  const slots = [];
  let index = 0;
  const sent = [];
  const context = {
    Date: class extends Date { static now() { return NOW_MS; } },
    React: { Fragment: 'fragment' },
    jsx,
    AD_PUBLISH_AMOUNT_MAX_DIGITS,
    setTimeout: () => 0,
    clearTimeout() {},
    useState(initial) {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = initial;
      return [slots[slot], value => { slots[slot] = value; }];
    },
    useEffect() {},
  };
  runInNewContext(`${code}\nglobalThis.Market = Market;`, context);
  const config = {
    network: {
      chainIdentity: '31337',
      assets: [{ id: 'native', kind: 'native', decimals: 18, transferPolicy: 'exact-transfer' }],
      deployments: [{ address: `0x${'aa'.repeat(20)}`, supportedAssetIds: ['native'] }],
    },
  };
  const render = () => {
    index = 0;
    return context.Market({
      config,
      snapshot: { ads: [], wallet: { account: '0x1', chainId: '31337' } },
      busy: false,
      send: async cmd => { sent.push(cmd); return { ok: true }; },
      exact: amount => `${amount} exact`,
      filterAds: filterLocalnetAds,
      republishDraft: buildRepublishDraft,
    });
  };

  let tree = render();
  const amountInput = () => nodes(tree, n => n.props?.id === 'localnet-amount')[0];
  const submitButton = () => nodes(tree, n => n.type === 'button' && n.props?.type === 'submit')[0];
  const form = () => nodes(tree, n => n.type === 'form')[0];

  // Market filter inputs remain untouched at 78 digits.
  assert.equal(nodes(tree, n => n.props?.id === 'localnet-market-filter-min')[0].props.maxLength, 78);
  assert.equal(nodes(tree, n => n.props?.id === 'localnet-market-filter-max')[0].props.maxLength, 78);

  // Pasting 39 digits keeps all 39 digits visible (not silently truncated), marks invalid, disables submit, and blocks onSubmit.
  const tooLong39 = `1${'2'.repeat(38)}`;
  amountInput().props.onChange({ target: { value: tooLong39 } });
  tree = render();
  assert.equal(amountInput().props.value, tooLong39, '39-digit value is not silently truncated');
  assert.equal(amountInput().props['aria-invalid'], true);
  assert.equal(submitButton().props.disabled, true);
  assert.match(words(nodes(tree, n => n.props?.id === 'localnet-amount-display')[0]), /38 digits|too large/i);
  await form().props.onSubmit({ preventDefault() {} });
  assert.equal(sent.length, 0, '39-digit submit must be refused');

  // Pasting 78 digits is also visibly refused without truncation.
  const tooLong78 = `9${'8'.repeat(77)}`;
  amountInput().props.onChange({ target: { value: tooLong78 } });
  tree = render();
  assert.equal(amountInput().props.value, tooLong78);
  assert.equal(submitButton().props.disabled, true);
  await form().props.onSubmit({ preventDefault() {} });
  assert.equal(sent.length, 0);

  // Leading zero and non-digit remain refused.
  for (const bad of ['0123', '0', '12.34', 'abc']) {
    amountInput().props.onChange({ target: { value: bad } });
    tree = render();
    assert.equal(submitButton().props.disabled, true, `submit disabled for ${bad}`);
    await form().props.onSubmit({ preventDefault() {} });
    assert.equal(sent.length, 0, `no send for ${bad}`);
  }

  // Exact 38-digit value is accepted and submits cleanly.
  const exact38 = '9'.repeat(38);
  amountInput().props.onChange({ target: { value: exact38 } });
  tree = render();
  assert.equal(amountInput().props['aria-invalid'], false);
  assert.equal(submitButton().props.disabled, false);
  await form().props.onSubmit({ preventDefault() {} });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].amountBaseUnits, exact38);
});

test('duet-1631e7bac4: Trade chat keeps draft on refusal, clears only unchanged draft on success, preserves newer edits, and never leaks across unmount', async () => {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function Trade('), source.indexOf('export function LocalnetRoot'));
  const { code } = await transformWithOxc(body, 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });

  function mountTrade(trade, send) {
    const slots = [];
    const refs = [];
    const cleanups = [];
    let stateIdx = 0;
    let refIdx = 0;
    const context = {
      React: { Fragment: 'fragment' },
      jsx,
      projectTradeChat,
      useState(initial) {
        const slot = stateIdx++;
        if (!(slot in slots)) slots[slot] = initial;
        return [slots[slot], value => { slots[slot] = typeof value === 'function' ? value(slots[slot]) : value; }];
      },
      useRef(initial) {
        const slot = refIdx++;
        if (!(slot in refs)) refs[slot] = { current: initial };
        return refs[slot];
      },
      useEffect(fn) {
        const cleanup = fn();
        if (typeof cleanup === 'function') cleanups.push(cleanup);
      },
    };
    runInNewContext(`${code}\nglobalThis.Trade = Trade;`, context);
    const render = (nextTrade = trade, busy = false) => {
      stateIdx = 0;
      refIdx = 0;
      return context.Trade({ trade: nextTrade, busy, send });
    };
    const unmount = () => {
      for (const fn of cleanups.splice(0)) fn();
    };
    return { render, unmount };
  }

  // 1. Refusal (BUSY / INVALID_INPUT) retains draft and does NOT clear before awaiting send.
  let resolveSend;
  let tree;
  const m1 = mountTrade(makeTrade(), () => new Promise(r => { resolveSend = r; }));
  tree = m1.render();
  const textarea = () => nodes(tree, n => n.type === 'textarea')[0];
  const form = () => nodes(tree, n => n.type === 'form')[0];

  textarea().props.onChange({ target: { value: 'Important bank transfer note' } });
  tree = m1.render();
  assert.equal(textarea().props.value, 'Important bank transfer note');

  const pendingPromise = form().props.onSubmit({ preventDefault() {} });
  tree = m1.render();
  assert.equal(textarea().props.value, 'Important bank transfer note', 'must not clear before awaiting send');

  resolveSend({ ok: false, code: 'BUSY' });
  await pendingPromise;
  tree = m1.render();
  assert.equal(textarea().props.value, 'Important bank transfer note', 'draft retained after BUSY refusal');

  // 2. CHAT_HISTORY_FULL and INVALID_INPUT refusals also retain draft.
  const pendingFull = form().props.onSubmit({ preventDefault() {} });
  resolveSend({ ok: false, code: 'CHAT_HISTORY_FULL' });
  await pendingFull;
  tree = m1.render();
  assert.equal(textarea().props.value, 'Important bank transfer note', 'draft retained after CHAT_HISTORY_FULL refusal');

  // 3. CHAT_DELIVERY_UNKNOWN means the message was saved locally (manual Resend is shown), so clear unchanged draft to prevent double-send.
  const pendingUnknown = form().props.onSubmit({ preventDefault() {} });
  resolveSend({ ok: false, code: 'CHAT_DELIVERY_UNKNOWN' });
  await pendingUnknown;
  tree = m1.render();
  assert.equal(textarea().props.value, '', 'unchanged draft cleared after CHAT_DELIVERY_UNKNOWN');

  // 4. Newer edits typed while CHAT_DELIVERY_UNKNOWN is in flight are preserved.
  textarea().props.onChange({ target: { value: 'Saved locally msg' } });
  tree = m1.render();
  const pendingUnknownRace = form().props.onSubmit({ preventDefault() {} });
  textarea().props.onChange({ target: { value: 'Follow-up message while first in flight' } });
  tree = m1.render();
  resolveSend({ ok: false, code: 'CHAT_DELIVERY_UNKNOWN' });
  await pendingUnknownRace;
  tree = m1.render();
  assert.equal(textarea().props.value, 'Follow-up message while first in flight', 'newer edits preserved across CHAT_DELIVERY_UNKNOWN');

  // 5. Success clears unchanged draft.
  const pendingOk = form().props.onSubmit({ preventDefault() {} });
  resolveSend({ ok: true });
  await pendingOk;
  tree = m1.render();
  assert.equal(textarea().props.value, '', 'unchanged draft cleared after ok');

  // 6. Newer edits typed while send is in flight are preserved when send resolves ok.
  textarea().props.onChange({ target: { value: 'First message' } });
  tree = m1.render();
  const pendingRace = form().props.onSubmit({ preventDefault() {} });
  textarea().props.onChange({ target: { value: 'First message — actually second draft' } });
  tree = m1.render();
  resolveSend({ ok: true });
  await pendingRace;
  tree = m1.render();
  assert.equal(textarea().props.value, 'First message — actually second draft', 'newer edits preserved');

  // 7. Unmount (lock / profile switch) while in flight never mutates state or leaks to a fresh mount.
  const pendingUnmount = form().props.onSubmit({ preventDefault() {} });
  m1.unmount();
  resolveSend({ ok: true });
  await pendingUnmount;
  const fresh = mountTrade(makeTrade(), async () => ({ ok: true }));
  const freshTree = fresh.render();
  assert.equal(nodes(freshTree, n => n.type === 'textarea')[0].props.value, '', 'fresh mount starts empty');
});

test('duet-62710331b7: editing own listing replaces the prior revision with same orderId and revision + 1 instead of creating duplicates', async t => {
  const w = await world(t);
  const { seller, buyer } = w;

  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 1);
  const original = seller.snapshot.ads[0];
  assert.equal(original.own, true);

  // Buyer attempting to edit seller's ad must be refused with UNAUTHORIZED.
  const foreignEdit = await buyer.command(
    { type: 'ad.publish', assetId: 'native', amountBaseUnits: '9999', currency: 'EUR', sourceAdKey: original.key },
    false,
  );
  assert.equal(foreignEdit.code, 'UNAUTHORIZED');

  // Unknown sourceAdKey fails with AD_UNAVAILABLE.
  const unknownKey = `${'aa'.repeat(32)}:p2p-offramp:v1:${'bb'.repeat(32)}`;
  const missingEdit = await seller.command(
    { type: 'ad.publish', assetId: 'native', amountBaseUnits: '9999', currency: 'EUR', sourceAdKey: unknownKey },
    false,
  );
  assert.equal(missingEdit.code, 'AD_UNAVAILABLE');

  // Seller edits their own listing using sourceAdKey -> replaces prior revision in place!
  await seller.command({
    type: 'ad.publish',
    assetId: 'native',
    amountBaseUnits: '2500',
    currency: 'EUR',
    sourceAdKey: original.key,
  });
  await until(() => buyer.snapshot.ads.length === 1 && buyer.snapshot.ads[0].amountBaseUnits === '2500');

  assert.equal(seller.snapshot.ads.length, 1, 'seller sees only one listing after edit');
  assert.equal(buyer.snapshot.ads.length, 1, 'buyer sees only one listing after edit');
  assert.equal(seller.snapshot.ads[0].key, original.key, 'reuses the same orderId / ad key');
  assert.equal(seller.snapshot.ads[0].amountBaseUnits, '2500');
  assert.equal(seller.snapshot.ads[0].currency, 'EUR');
  assert.notEqual(seller.snapshot.ads[0].withdrawEventId, original.withdrawEventId, 'new signed revision event');
});

test('duet-62710331b7: Market UI Edit in form sends sourceAdKey on submit', async () => {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function Market('), source.indexOf('function OfferForm('));
  const { code } = await transformWithOxc(body, 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });
  const slots = [];
  let index = 0;
  const sent = [];
  const context = {
    Date: class extends Date { static now() { return NOW_MS; } },
    React: { Fragment: 'fragment' },
    jsx,
    AD_PUBLISH_AMOUNT_MAX_DIGITS,
    setTimeout: () => 0,
    clearTimeout() {},
    useState(initial) {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = initial;
      return [slots[slot], value => { slots[slot] = value; }];
    },
    useEffect() {},
  };
  runInNewContext(`${code}\nglobalThis.Market = Market;`, context);
  const config = {
    network: {
      chainIdentity: '31337',
      assets: [{ id: 'native', kind: 'native', decimals: 18, transferPolicy: 'exact-transfer' }],
      deployments: [{ address: `0x${'aa'.repeat(20)}`, supportedAssetIds: ['native'] }],
    },
  };
  const ownAd = makeAd({ amountBaseUnits: '4200000', currency: 'CAD' });
  const render = () => {
    index = 0;
    return context.Market({
      config,
      snapshot: { ads: [ownAd], wallet: { account: '0x1', chainId: '31337' } },
      busy: false,
      send: async cmd => { sent.push(cmd); return { ok: true }; },
      exact: () => null,
      filterAds: filterLocalnetAds,
      republishDraft: buildRepublishDraft,
    });
  };

  let tree = render();
  nodes(tree, n => n.type === 'button' && words(n) === 'Edit in form')[0].props.onClick();
  tree = render();
  nodes(tree, n => n.props?.id === 'localnet-amount')[0].props.onChange({ target: { value: '5000000' } });
  tree = render();
  await nodes(tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
  assert.equal(sent.length, 1);
  assert.deepEqual({ ...sent[0] }, {
    type: 'ad.publish',
    assetId: 'native',
    amountBaseUnits: '5000000',
    currency: 'CAD',
    sourceAdKey: ownAd.key,
  });
});

test('duet-f857ee0ee1: TradeList keeps filtered-out Trade cards mounted and hidden instead of unmounting them', async () => {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function TradeList('));
  const { code } = await transformWithOxc(body, 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });
  const slots = [];
  let index = 0;
  function TradeStub() {}
  function StatusStub() {}
  const context = {
    React: { Fragment: 'fragment' },
    jsx,
    Trade: TradeStub,
    LocalnetTradeStatus: StatusStub,
    filterLocalnetTrades,
    useState(initial) {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = initial;
      return [slots[slot], value => { slots[slot] = value; }];
    },
  };
  runInNewContext(`${code}\nglobalThis.TradeList = TradeList;`, context);

  const trades = [
    makeTrade({ id: 'aa'.repeat(32), chainState: 'funded', canRelease: true, fiatCurrency: 'EUR' }),
    makeTrade({ id: 'bb'.repeat(32), chainState: 'released', fiatCurrency: 'USD' }),
  ];
  const render = () => {
    index = 0;
    return context.TradeList({ snapshot: { trades, sessions: [] }, busy: false, send: async () => undefined });
  };

  let tree = render();
  assert.equal(nodes(tree, n => n.type === TradeStub).length, 2);

  // Switch to Settled tab -> both Trade components remain mounted; non-matching wrapper is hidden.
  nodes(tree, n => n.type === 'button' && words(n) === 'Settled (1)')[0].props.onClick();
  tree = render();
  assert.equal(nodes(tree, n => n.type === TradeStub).length, 2, 'all trades stay mounted so drafts and evidence survive filter changes');
  const wrappers = nodes(tree, n => n.type === 'div' && typeof n.props?.hidden === 'boolean');
  assert.equal(wrappers.length, 2);
  assert.equal(wrappers[0].props.hidden, true);
  assert.equal(wrappers[1].props.hidden, false);

  // Unmatched search hides both wrappers while keeping both mounted and showing empty-filter notice.
  nodes(tree, n => n.props?.id === 'localnet-trade-search')[0].props.onChange({ target: { value: 'EUR' } });
  tree = render();
  assert.equal(nodes(tree, n => n.type === TradeStub).length, 2);
  const allHidden = nodes(tree, n => n.type === 'div' && n.props?.hidden === true);
  assert.equal(allHidden.length, 2);
  assert.ok(nodes(tree, n => n.props?.['data-testid'] === 'trades-filter-empty').length === 1);
});

test('duet-25a9cc8b9c: localnet evidence persists encrypted in profile vault across lock/unlock, isolates profiles, refuses tampered/secret payloads, and clears on clear/archive', async t => {
  const { createVaultEvidenceStorage } = await import('../src/localnet/LocalnetEvidencePanel.tsx');
  const w = await world(t);
  await negotiate(w);
  const { seller, buyer, chain } = w;
  const trade = seller.snapshot.trades[0];
  const sellerProfileId = seller.snapshot.profileId;

  const entryResult = await createEvidenceEntry({
    termsHash: trade.id,
    tradeId: trade.id,
    role: 'seller',
    kind: 'payment-reference',
    createdAtSeconds: String(chain.now),
    paymentReference: 'SEPA-REF-99887766',
    note: 'Checked settlement statement',
    counterpartyRailHint: 'SEPA',
  });
  assert.equal(entryResult.ok, true);

  // Persist directly through createVaultEvidenceStorage -> Worker evidence.save (zero window.localStorage).
  const vaultStorage = createVaultEvidenceStorage(trade, cmd => seller.command(cmd, null));
  const saved = await saveTradeEvidenceState(
    vaultStorage,
    {
      termsHash: trade.id,
      tradeId: trade.id,
      disputeOpenedAtSeconds: String(chain.now),
      disputeSummaryNote: 'Awaiting transfer reconciliation',
      entries: [entryResult.value.record],
      updatedAtSeconds: String(chain.now),
    },
  );
  assert.equal(saved.ok, true);
  const stateJson = seller.snapshot.trades[0].evidenceJson;
  assert.equal(typeof stateJson, 'string');
  assert.equal(stateJson.includes('SEPA-REF-99887766'), false, 'raw payment reference never persisted');

  // Tampered storeDigestSha256 or foreign tradeId must be refused by Worker.
  const tampered = JSON.stringify({ ...JSON.parse(stateJson), storeDigestSha256: '00'.repeat(32) });
  assert.equal((await seller.command({ type: 'evidence.save', tradeId: trade.id, stateJson: tampered }, false)).code, 'INVALID_INPUT');
  assert.equal((await seller.command({ type: 'evidence.save', tradeId: 'ff'.repeat(32), stateJson }, false)).code, 'TRADE_NOT_FOUND');

  // Buyer profile never sees seller's private evidence.
  assert.equal(buyer.snapshot.trades[0].evidenceJson ?? null, null);

  // Lock (simulating tab switch auto-lock) clears in-memory trade projections.
  await seller.command({ type: 'profile.lock' });
  assert.equal(seller.snapshot.trades.length, 0);

  // Unlock restores exact encrypted evidence commitment JSON!
  await seller.command({ type: 'profile.unlock', profileId: sellerProfileId, passphrase: PASS });
  await until(() => seller.snapshot.phase === 'ready');
  const restoredJson = seller.snapshot.trades[0].evidenceJson;
  assert.equal(restoredJson, stateJson);

  // Verify restored JSON passes loadTradeEvidenceState through createVaultEvidenceStorage with zero corruption.
  const restoredStorage = createVaultEvidenceStorage(seller.snapshot.trades[0], cmd => seller.command(cmd, null));
  const loaded = await loadTradeEvidenceState(restoredStorage, trade.id, trade.id);
  assert.equal(loaded.found, true);
  assert.equal(loaded.recoveredFromCorruption, false);
  assert.equal(loaded.state.entries.length, 1);
  assert.deepEqual(loaded.state.nonAuthority, PAYMENT_EVIDENCE_NON_AUTHORITY);

  // Clear removes encrypted evidence across subsequent lock/unlock.
  await seller.command({ type: 'evidence.clear', tradeId: trade.id });
  assert.equal(seller.snapshot.trades[0].evidenceJson ?? null, null);
  await seller.command({ type: 'profile.lock' });
  await seller.command({ type: 'profile.unlock', profileId: sellerProfileId, passphrase: PASS });
  await until(() => seller.snapshot.phase === 'ready');
  assert.equal(seller.snapshot.trades[0].evidenceJson ?? null, null);
});

test('duet-ced2066331: chat delivery tracking and manual byte-identical resend wire DeliveryStateTracker and RetransmitStore into controller and UI', async t => {
  const w = await world(t);
  await negotiate(w);
  const { seller, buyer, hub } = w;
  const tradeId = seller.snapshot.trades[0].id;
  const sellerProfileId = seller.snapshot.profileId;

  const link = flaky(hub);
  const failed = await seller.command({ type: 'chat.send', tradeId, text: 'Wire reference ready' }, false);
  assert.equal(failed.code, 'CHAT_DELIVERY_UNKNOWN');
  assert.equal(link.attempts.length, 1);

  const msg = seller.snapshot.trades[0].chat.find(item => item.text === 'Wire reference ready');
  assert.ok(msg, 'chat message saved locally');
  assert.equal(msg.deliveryState, 'unknown');
  assert.equal(msg.retriesLeft, 5);

  // Refresh does not auto-resend.
  await seller.command({ type: 'refresh' });
  assert.equal(link.attempts.length, 1);

  // Manual retry while relay still down decrements retriesLeft and sends byte-identical signed gift wrap.
  const retryFail = await seller.command({ type: 'chat.retry', tradeId, messageId: msg.id }, false);
  assert.equal(retryFail.code, 'CHAT_DELIVERY_UNKNOWN');
  assert.equal(link.attempts.length, 2);
  assert.deepEqual(link.attempts[1], link.attempts[0], 'byte-identical signed event without re-signing');
  assert.equal(seller.snapshot.trades[0].chat.find(item => item.id === msg.id).retriesLeft, 4);

  // Relay recovers -> manual retry succeeds, marks message accepted, and delivers to buyer with zero duplicates.
  link.down = false;
  await seller.command({ type: 'chat.retry', tradeId, messageId: msg.id });
  assert.equal(link.attempts.length, 3);
  assert.deepEqual(link.attempts[2], link.attempts[0]);
  const accepted = seller.snapshot.trades[0].chat.find(item => item.id === msg.id);
  assert.equal(accepted.deliveryState, 'accepted');
  assert.equal(accepted.retriesLeft ?? 0, 0);
  await until(() => buyer.snapshot.trades[0].chat.some(item => item.id === msg.id && item.text === 'Wire reference ready'));
  assert.equal(seller.snapshot.trades[0].chat.filter(item => item.text === 'Wire reference ready').length, 1);

  // Already-accepted message refuses further retry.
  assert.equal((await seller.command({ type: 'chat.retry', tradeId, messageId: msg.id }, false)).code, 'DELIVERY_RETRY_UNAVAILABLE');

  // Lock/unlock clears in-memory delivery tracker and retransmit store.
  await seller.command({ type: 'profile.lock' });
  await seller.command({ type: 'profile.unlock', profileId: sellerProfileId, passphrase: PASS });
  await until(() => seller.snapshot.phase === 'ready');
  assert.equal((await seller.command({ type: 'chat.retry', tradeId, messageId: msg.id }, false)).code, 'DELIVERY_RETRY_UNAVAILABLE');

  // Chat view projection & Trade UI render delivery badges and manual Resend button cleanly.
  const projected = projectTradeChat({
    chatUnavailable: false,
    chatRefusal: null,
    chat: [
      { id: '11'.repeat(16), direction: 'outbound', text: 'Pending', createdAt: 1760000001, deliveryState: 'unknown', retriesLeft: 3 },
      { id: '22'.repeat(16), direction: 'outbound', text: 'Done', createdAt: 1760000002, deliveryState: 'accepted', retriesLeft: 0 },
    ],
  });
  assert.equal(projected.entries[0].deliveryIndicator, 'delivery-unknown');
  assert.equal(projected.entries[0].canResend, true);
  assert.equal(projected.entries[0].retriesLeft, 3);
  assert.equal(projected.entries[1].deliveryIndicator, 'relay-accepted');
  assert.equal(projected.entries[1].canResend, false);

  // Trade UI renders manual Resend button that dispatches exact chat.retry command.
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function Trade('), source.indexOf('export function LocalnetRoot'));
  const { code } = await transformWithOxc(body, 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });
  const retryCalls = [];
  const context = {
    React: { Fragment: 'fragment' },
    jsx,
    projectTradeChat,
    useState: initial => [initial, () => {}],
    useRef: initial => ({ current: initial }),
    useEffect() {},
  };
  runInNewContext(`${code}\nglobalThis.Trade = Trade;`, context);
  const tradeTree = context.Trade({
    trade: makeTrade({
      id: 'cd'.repeat(32),
      chat: [
        { id: '11'.repeat(16), direction: 'outbound', text: 'Unconfirmed', createdAt: 1760000001, deliveryState: 'unknown', retriesLeft: 3 },
        { id: '22'.repeat(16), direction: 'outbound', text: 'Confirmed', createdAt: 1760000002, deliveryState: 'accepted', retriesLeft: 0 },
      ],
    }),
    busy: false,
    send: async cmd => { retryCalls.push({ ...cmd }); return { ok: true }; },
  });
  const resendButtons = nodes(tradeTree, n => n.type === 'button' && words(n).includes('Resend (3 left)'));
  assert.equal(resendButtons.length, 1);
  resendButtons[0].props.onClick();
  assert.deepEqual(retryCalls, [{ type: 'chat.retry', tradeId: 'cd'.repeat(32), messageId: '11'.repeat(16) }]);
});

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

function withStoreDigest(state) {
  const { storeDigestSha256: _ignored, ...unsigned } = state;
  const digest = createHash('sha256').update(canonicalJson(unsigned)).digest('hex');
  return { ...unsigned, storeDigestSha256: digest };
}

test('audit-M1: delivery.retry and chat.retry settle deliveryTracker cleanly across backward wall-clock step instead of wedging pending', async t => {
  const w = await world(t);
  const { seller, buyer, hub, chain } = w;

  // 1. Session delivery.retry under backward wall-clock step during retry.
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 1);
  const adKey = buyer.snapshot.ads[0].key;

  const origPush = hub.events.push.bind(hub.events);
  let mode = 'fail';
  let stepClockBackOnce = false;
  hub.events.push = event => {
    if (stepClockBackOnce) {
      stepClockBackOnce = false;
      chain.now -= 5;
    }
    if (mode === 'fail') throw new Error('Synthetic relay outage');
    return origPush(event);
  };

  const takeFailed = await buyer.command({ type: 'ad.take', adKey }, false);
  assert.equal(takeFailed.code, 'RELAY_ACK_UNKNOWN');
  const pendingSession = buyer.snapshot.sessions[0];
  assert.ok(pendingSession?.deliveryPending, 'session retains pending delivery for manual retry');

  // Step wall clock backward mid-retry; tracker must settle out of pending instead of wedging forever.
  stepClockBackOnce = true;
  const retry1 = await buyer.command(
    { type: 'delivery.retry', sessionId: pendingSession.id, rumorId: pendingSession.deliveryPending.rumorId },
    false,
  );
  assert.equal(retry1.code, 'RELAY_ACK_UNKNOWN');

  // Advance clock and restore relay -> second manual retry succeeds instead of failing with DELIVERY_RETRY_UNAVAILABLE.
  chain.now += 10;
  mode = 'ok';
  await buyer.command({ type: 'delivery.retry', sessionId: pendingSession.id, rumorId: pendingSession.deliveryPending.rumorId });
  await until(() => seller.snapshot.sessions.length === 1);
  assert.equal(buyer.snapshot.sessions[0].deliveryPending, null);

  // Complete negotiation so we can test chat.retry under the exact same backward wall-clock step.
  const sessionId = seller.snapshot.sessions[0].id;
  await seller.command({ type: 'session.select', sessionId });
  await seller.command({
    type: 'review.prepare',
    action: 'offer',
    sessionId,
    fiatMinorUnits: '1000',
    fiatScale: 2,
    paymentInstructions: 'Synthetic payment instructions',
  });
  const { confirmManualRisk } = await import('../../../scripts/lib/localnet-manual-risk.mjs');
  await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'));
  await until(() => buyer.snapshot.trades[0]?.peerAcceptance === 'seller-verified');
  await buyer.command({ type: 'review.prepare', action: 'accept', sessionId });
  await buyer.command(confirmManualRisk(buyer.snapshot.review, 'buyer'));
  await until(() => seller.snapshot.trades[0]?.peerAcceptance === 'both-verified');

  const tradeId = seller.snapshot.trades[0].id;
  mode = 'fail';
  const chatFailed = await seller.command({ type: 'chat.send', tradeId, text: 'Retry clock check' }, false);
  assert.equal(chatFailed.code, 'CHAT_DELIVERY_UNKNOWN');
  const msg = seller.snapshot.trades[0].chat.find(item => item.text === 'Retry clock check');
  assert.ok(msg);
  assert.equal(msg.deliveryState, 'unknown');

  stepClockBackOnce = true;
  const chatRetry1 = await seller.command({ type: 'chat.retry', tradeId, messageId: msg.id }, false);
  assert.equal(chatRetry1.code, 'CHAT_DELIVERY_UNKNOWN');
  assert.equal(
    seller.snapshot.trades[0].chat.find(item => item.id === msg.id)?.deliveryState,
    'unknown',
    'chat delivery settles to unknown rather than wedging pending after backward clock step',
  );

  chain.now += 10;
  mode = 'ok';
  await seller.command({ type: 'chat.retry', tradeId, messageId: msg.id });
  assert.equal(seller.snapshot.trades[0].chat.find(item => item.id === msg.id)?.deliveryState, 'accepted');
  await until(() => buyer.snapshot.trades[0].chat.some(item => item.id === msg.id));
});

test('audit-M2: createVaultEvidenceStorage.removeItem and clearTradeEvidenceStateAsync propagate failed deletes', async () => {
  const { createVaultEvidenceStorage } = await import('../src/localnet/LocalnetEvidencePanel.tsx');
  const trade = makeTrade({ id: 'ab'.repeat(32) });
  const key = localEvidenceStorageKey(trade.id);
  assert.ok(key);

  const lockedStorage = createVaultEvidenceStorage(trade, async () => ({ ok: false, code: 'LOCKED' }));
  await assert.rejects(() => lockedStorage.removeItem(key), /EVIDENCE_CLEAR_REFUSED/);
  assert.equal(await clearTradeEvidenceStateAsync(lockedStorage, trade.id), false);

  const undefinedStorage = createVaultEvidenceStorage(trade, async () => undefined);
  await assert.rejects(() => undefinedStorage.removeItem(key), /EVIDENCE_CLEAR_REFUSED/);
  assert.equal(await clearTradeEvidenceStateAsync(undefinedStorage, trade.id), false);

  const okStorage = createVaultEvidenceStorage(trade, async () => ({ ok: true }));
  await assert.rejects(() => okStorage.removeItem('p2p-offramp:wrong-key'), /INVALID_EVIDENCE_KEY/);
  assert.equal(await clearTradeEvidenceStateAsync(okStorage, trade.id), true);
});

test('audit-M3: evidence.save refuses forged-digest secret/PII previews and persists canonical compact JSON', async t => {
  const w = await world(t);
  await negotiate(w);
  const { seller, chain } = w;
  const trade = seller.snapshot.trades[0];

  const entryResult = await createEvidenceEntry({
    termsHash: trade.id,
    tradeId: trade.id,
    role: 'seller',
    kind: 'payment-reference',
    createdAtSeconds: String(chain.now),
    paymentReference: 'SEPA-REF-99887766',
    note: 'Checked settlement statement',
    counterpartyRailHint: 'SEPA',
  });
  assert.equal(entryResult.ok, true);

  let serialized = null;
  const memStorage = {
    getItem: () => serialized,
    setItem: (_k, v) => { serialized = v; },
    removeItem: () => { serialized = null; },
  };
  const baseSaved = await saveTradeEvidenceState(memStorage, {
    termsHash: trade.id,
    tradeId: trade.id,
    disputeOpenedAtSeconds: String(chain.now),
    disputeSummaryNote: 'Awaiting transfer reconciliation',
    entries: [entryResult.value.record],
    updatedAtSeconds: String(chain.now),
  });
  assert.equal(baseSaved.ok, true);
  const baseState = JSON.parse(serialized);

  // 1. Forged entry redactedNotePreview with raw Nostr secret (even with recomputed storeDigestSha256) -> refused.
  const secretNoteState = withStoreDigest({
    ...baseState,
    entries: [{ ...baseState.entries[0], redactedNotePreview: 'nsec1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq2v5k9x' }],
  });
  assert.equal(
    (await seller.command({ type: 'evidence.save', tradeId: trade.id, stateJson: JSON.stringify(secretNoteState) }, false)).code,
    'INVALID_INPUT',
  );

  // 2. Forged entry redactedNotePreview with unredacted email & long number (valid storeDigestSha256) -> refused.
  const piiNoteState = withStoreDigest({
    ...baseState,
    entries: [{ ...baseState.entries[0], redactedNotePreview: 'email alice@example.com acct 12345678' }],
  });
  assert.equal(
    (await seller.command({ type: 'evidence.save', tradeId: trade.id, stateJson: JSON.stringify(piiNoteState) }, false)).code,
    'INVALID_INPUT',
  );

  // 3. Forged entry redactedReferencePreview with raw IBAN (valid storeDigestSha256) -> refused.
  const rawRefState = withStoreDigest({
    ...baseState,
    entries: [{ ...baseState.entries[0], redactedReferencePreview: 'DE89370400440532013000' }],
  });
  assert.equal(
    (await seller.command({ type: 'evidence.save', tradeId: trade.id, stateJson: JSON.stringify(rawRefState) }, false)).code,
    'INVALID_INPUT',
  );

  // 4. Forged disputeSummaryRedacted with raw secret AND pre-computed digest matching redacted form -> refused.
  const redactedSummary = { ...baseState, disputeSummaryRedacted: '[REDACTED_SECRET]' };
  const forgedSummaryDigest = withStoreDigest(redactedSummary).storeDigestSha256;
  const secretSummaryState = {
    ...baseState,
    disputeSummaryRedacted: 'nsec1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq2v5k9x',
    storeDigestSha256: forgedSummaryDigest,
  };
  assert.equal(
    (await seller.command({ type: 'evidence.save', tradeId: trade.id, stateJson: JSON.stringify(secretSummaryState) }, false)).code,
    'INVALID_INPUT',
  );

  // 5. Pretty-printed valid payload is persisted as canonical compact JSON (not raw caller whitespace).
  const prettyJson = JSON.stringify(baseState, null, 2);
  assert.notEqual(prettyJson, serialized);
  await seller.command({ type: 'evidence.save', tradeId: trade.id, stateJson: prettyJson });
  assert.equal(seller.snapshot.trades[0].evidenceJson, serialized, 'persisted evidenceJson is canonical compact JSON');
});

test('audit-L1: expired delivery tracker entries are pruned on refresh and before new sends', async t => {
  const w = await world(t);
  await negotiate(w);
  const { seller, hub, chain } = w;
  const tradeId = seller.snapshot.trades[0].id;
  flaky(hub);

  const firstFail = await seller.command({ type: 'chat.send', tradeId, text: 'Will expire' }, false);
  assert.equal(firstFail.code, 'CHAT_DELIVERY_UNKNOWN');
  const firstMsg = seller.snapshot.trades[0].chat.find(item => item.text === 'Will expire');
  assert.equal(firstMsg.deliveryState, 'unknown');
  assert.equal(firstMsg.retriesLeft, 5);

  // Advance clock past 900s MESSAGE_TTL_SECONDS and refresh -> expired tracker/retransmit/chatDelivery entries are pruned.
  chain.now += 901;
  await seller.command({ type: 'refresh' });
  const afterPrune = seller.snapshot.trades[0].chat.find(item => item.id === firstMsg.id);
  assert.equal(afterPrune.deliveryState, undefined, 'expired delivery record pruned on refresh');
  assert.equal((await seller.command({ type: 'chat.retry', tradeId, messageId: firstMsg.id }, false)).code, 'DELIVERY_RETRY_UNAVAILABLE');

  // Sending a fresh message after expiry registers cleanly with fresh retry quota.
  const secondFail = await seller.command({ type: 'chat.send', tradeId, text: 'Post-expiry message' }, false);
  assert.equal(secondFail.code, 'CHAT_DELIVERY_UNKNOWN');
  const secondMsg = seller.snapshot.trades[0].chat.find(item => item.text === 'Post-expiry message');
  assert.equal(secondMsg.deliveryState, 'unknown');
  assert.equal(secondMsg.retriesLeft, 5);
});

