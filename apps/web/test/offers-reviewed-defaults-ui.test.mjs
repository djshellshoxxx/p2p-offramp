import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { transformWithOxc } from 'vite';
import { RegistryService, buildTradeDraftDocument, draftDefaultsFromReviewed } from '../../../packages/domain/index.ts';
import { TRADE_DRAFT_LIBRARY_FORMAT } from '../../../packages/schemas/index.ts';
import { createTradeReviewController } from '../src/trade/review-controller.ts';
import { createTradeDraftController, DRAFT_FIELD_NAMES } from '../src/trade/draft-controller.ts';
import { OffersPage } from '../src/ui/trade/TradePages.tsx';
import { tradeMessages, tradePageMessages as p } from '../src/ui/trade/trade-messages.ts';
import { errorMessage } from '../src/ui/routes.ts';
import { sourceCatalog } from '../src/ui/locale/en.ts';

const registryBytes = new Uint8Array(await readFile(new URL('../../../packages/domain/test/fixtures/local-evm-scenario/registry.json', import.meta.url)));
const NOW = 1700000000n;
const live = [];
afterEach(() => { for (const item of live.splice(0).reverse()) item.dispose(); });

const DEFAULTS_A = Object.freeze({
  networkId: 'local-evm', deploymentId: 'escrow-local-v1', assetId: 'native',
  amountBaseUnits: '250000000000000000', fiatCurrency: 'EUR', fiatMinorUnits: '12345', fiatScale: 2,
});
const DEFAULTS_B = Object.freeze({
  networkId: 'local-evm', deploymentId: 'escrow-local-v1', assetId: 'test-usd',
  amountBaseUnits: '50000000', fiatCurrency: 'USD', fiatMinorUnits: '5000', fiatScale: 2,
});
const PRIVATE_A = Object.freeze({
  seller: `0x${'12'.repeat(20)}`, buyer: `0x${'34'.repeat(20)}`,
  paymentInstructions: 'PRIVATE-A-INSTRUCTIONS', acceptBeforeSeconds: String(NOW + 600n), escrowExpirySeconds: String(NOW + 7200n),
});
const PRIVATE_B = Object.freeze({
  seller: `0x${'56'.repeat(20)}`, buyer: `0x${'78'.repeat(20)}`,
  paymentInstructions: 'PRIVATE-B-INSTRUCTIONS', acceptBeforeSeconds: String(NOW + 900n), escrowExpirySeconds: String(NOW + 9000n),
});

const ok = value => ({ ok: true, value });
const clone = value => structuredClone(value);

function memoryPort() {
  let state = { state: 'unlocked' }, scope = 1, revision = 0, pending = null, counter = 0;
  let library = { format: TRADE_DRAFT_LIBRARY_FORMAT, version: 1, templates: [], repeatDefaultSlot: null };
  const saved = new Map();
  const listeners = new Set();
  const calls = [];
  return {
    saved, calls,
    getSnapshot: () => state, selectionScope: () => scope,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    setUnlocked(unlocked) { state = { state: unlocked ? 'unlocked' : 'locked' }; scope++; for (const fn of [...listeners]) fn(); },
    async saveTermsReview(source, bytes) {
      calls.push({ operation: 'saveTermsReview', source });
      const recordId = (++counter).toString(16).padStart(32, '0');
      saved.set(recordId, { source, bytes: bytes.slice() });
      return ok({ recordId });
    },
    async listTermsReviews() {
      calls.push({ operation: 'listTermsReviews' });
      return ok({ items: [...saved].map(([recordId, item]) => ({ recordId, source: item.source, bytes: item.bytes.slice() })), skipped: 0 });
    },
    async deleteTermsReview(recordId) {
      calls.push({ operation: 'deleteTermsReview', recordId });
      saved.delete(recordId);
      return ok({ recordId });
    },
    async listFavoriteReviews() { calls.push({ operation: 'listFavoriteReviews' }); return ok({ revision: 0, recordIds: [] }); },
    async setReviewFavorite(recordId, favorite, expectedRevision) {
      calls.push({ operation: 'setReviewFavorite', recordId, favorite });
      return ok({ recordId, favorite, revision: expectedRevision + 1 });
    },
    async loadTradeTemplates() { calls.push({ operation: 'loadTradeTemplates' }); return ok({ revision, library: clone(library) }); },
    async previewTradeTemplateChange(expectedRevision, change) {
      calls.push({ operation: 'previewTradeTemplateChange', change: clone(change) });
      pending = { previewId: (++counter).toString(16).padStart(32, '0'), revision: expectedRevision, change: clone(change),
        affectedTemplateCount: 1, clearsRepeatDefault: false, logicalOnly: true, backupAndRemoteCopiesUnaffected: true };
      return ok(clone(pending));
    },
    async commitTradeTemplateChange() {
      calls.push({ operation: 'commitTradeTemplateChange' });
      pending = null;
      return ok({ revision: ++revision, changed: true, persisted: true, sessionCurrent: true });
    },
    async cancelTradeTemplateChange() {
      calls.push({ operation: 'cancelTradeTemplateChange' });
      pending = null;
      return ok({ cancelled: true });
    },
  };
}

async function setup({ validRegistry = true } = {}) {
  const registry = new RegistryService();
  assert.equal((await registry.load(registryBytes, createHash('sha256').update(registryBytes).digest('hex'))).ok, true);
  let active = validRegistry;
  const lookup = { network: id => active ? registry.network(id) : null, deployment: (network, id) => active ? registry.deployment(network, id) : null };
  let rand = 0;
  const randomBytes = length => { const out = new Uint8Array(length); out[length - 1] = ++rand; return out; };
  const docA = await buildTradeDraftDocument(registry, { ...DEFAULTS_A, ...PRIVATE_A }, { nowSeconds: () => NOW, isCurrent: () => true, randomBytes });
  const docB = await buildTradeDraftDocument(registry, { ...DEFAULTS_B, ...PRIVATE_B }, { nowSeconds: () => NOW, isCurrent: () => true, randomBytes });
  assert.equal(docA.ok, true); assert.equal(docB.ok, true);
  const port = memoryPort();
  port.saved.set('a'.repeat(32), { source: 'file', bytes: docA.bytes.slice() });
  port.saved.set('b'.repeat(32), { source: 'file', bytes: docB.bytes.slice() });
  const trade = createTradeReviewController({
    source: async () => ({ kind: 'ready', label: 'synthetic-demo', registry: lookup, samples: [] }),
    nowSeconds: () => NOW,
    randomBytes,
  });
  live.push(trade);
  await trade.loadRegistry();
  const drafts = createTradeDraftController(port, trade);
  live.push(drafts);
  await trade.loadSaved(port);
  const savedA = trade.getSnapshot().reviews.find(item => item.savedId === 'a'.repeat(32));
  const savedB = trade.getSnapshot().reviews.find(item => item.savedId === 'b'.repeat(32));
  assert.ok(savedA && savedB, 'both saved reviews loaded and reviewed against the registry');
  return { port, trade, drafts, savedA, savedB, registry, retireRegistry() { active = false; } };
}

const nodes = (node, predicate) => Array.isArray(node) ? node.flatMap(child => nodes(child, predicate)) :
  !node || typeof node !== 'object' ? [] : [...(predicate(node) ? [node] : []), ...nodes(node.props?.children, predicate)];
const words = node => Array.isArray(node) ? node.map(words).join('') : typeof node === 'string' || typeof node === 'number' ?
  String(node) : node?.props ? words(node.props.children) : '';

async function mountOffers({ trade, store, drafts }) {
  const source = await readFile(new URL('../src/ui/trade/TradePages.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('const noSubscription =')).replace(/^export /gm, '');
  const emitted = (await transformWithOxc(body, 'TradePages.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } })).code;
  const context = {
    p, tradeMessages, errorMessage, draftDefaultsFromReviewed,
    TradeDraftPanel: () => null, TradeTermsReview: () => null,
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: initial => ({ current: initial }),
    useEffect: () => {},
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    React: { Fragment: 'fragment' },
    jsx(type, props, ...children) {
      if (typeof type === 'function') return type({ ...props, children });
      return { type, props: { ...props, children } };
    },
  };
  runInNewContext(`${emitted}\nglobalThis.OffersPage = OffersPage;`, context);
  const render = (override = {}) => context.OffersPage({ trade, store, drafts, ...override });
  const defaultsButtons = (override = {}) => nodes(render(override), node => node.type === 'button' && words(node) === p.useReviewedDefaults);
  /** Models native <button type="button"> keyboard activation (Enter/Space) honoring `disabled`. */
  const activateByKeyboard = (button, key) => {
    assert.equal(button.type, 'button', 'must be a native button element');
    assert.equal(button.props.type, 'button', 'must not submit any form');
    assert.notEqual(button.props.tabIndex, -1, 'must remain keyboard focusable');
    assert.ok(key === 'Enter' || key === ' ');
    if (button.props.disabled) return false;
    button.props.onClick?.();
    return true;
  };
  return { render, defaultsButtons, activateByKeyboard };
}

test('locale catalog defines reviewed-defaults action copy and distinct accessible labels', () => {
  assert.ok(sourceCatalog['tradePage.useReviewedDefaults'], 'tradePage.useReviewedDefaults exists in locale catalog');
  assert.ok(sourceCatalog['tradePage.useReviewedDefaultsFor'], 'tradePage.useReviewedDefaultsFor exists in locale catalog');
  assert.equal(p.useReviewedDefaults, 'Use reviewed defaults');
  assert.match(p.useReviewedDefaultsFor('abc123', '1'), /^Use reviewed defaults.*abc123.*1/);
});

test('OffersPage renders accessible localized Use reviewed defaults actions for two distinct loaded saved reviews and activates both via keyboard without mutating saved reviews or auto-submitting', async () => {
  const { port, trade, drafts, savedA, savedB } = await setup();
  // Pre-fill private fields to verify they are cleared when reviewed defaults are applied.
  drafts.edit('seller', PRIVATE_A.seller);
  drafts.edit('buyer', PRIVATE_A.buyer);
  drafts.edit('paymentInstructions', 'PRIOR-PRIVATE');
  drafts.edit('acceptBeforeSeconds', PRIVATE_A.acceptBeforeSeconds);
  drafts.edit('escrowExpirySeconds', PRIVATE_A.escrowExpirySeconds);

  const savedSnapshotBefore = trade.getSnapshot().reviews.map(item => ({
    localId: item.localId, savedId: item.savedId, orderId: item.review.orderId, bytes: Array.from(item.bytes),
  }));
  const callsBefore = port.calls.length;

  // Verify static SSR markup and distinct accessible labels.
  const html = renderToStaticMarkup(createElement(OffersPage, { trade, store: port, drafts }));
  assert.equal((html.match(new RegExp(`>${p.useReviewedDefaults}<`, 'g')) ?? []).length, 2, 'one action per loaded saved review');
  assert.ok(html.includes(`aria-label="${p.useReviewedDefaultsFor(savedA.review.orderId, savedA.review.revision)}"`));
  assert.ok(html.includes(`aria-label="${p.useReviewedDefaultsFor(savedB.review.orderId, savedB.review.revision)}"`));

  const ui = await mountOffers({ trade, store: port, drafts });
  const buttons = ui.defaultsButtons();
  assert.equal(buttons.length, 2);
  const buttonA = buttons.find(btn => btn.props['aria-label'] === p.useReviewedDefaultsFor(savedA.review.orderId, savedA.review.revision));
  const buttonB = buttons.find(btn => btn.props['aria-label'] === p.useReviewedDefaultsFor(savedB.review.orderId, savedB.review.revision));
  assert.ok(buttonA && buttonB && buttonA !== buttonB);

  // Activate first saved review with Enter key.
  assert.equal(ui.activateByKeyboard(buttonA, 'Enter'), true);
  let fields = drafts.getSnapshot().fields;
  for (const [key, val] of Object.entries(DEFAULTS_A)) assert.equal(fields[key], String(val), `review A ${key}`);
  for (const key of DRAFT_FIELD_NAMES.slice(7)) assert.equal(fields[key], '', `review A clears private ${key}`);

  // Activate second distinct saved review with Space key.
  assert.equal(ui.activateByKeyboard(buttonB, ' '), true);
  fields = drafts.getSnapshot().fields;
  for (const [key, val] of Object.entries(DEFAULTS_B)) assert.equal(fields[key], String(val), `review B ${key}`);
  for (const key of DRAFT_FIELD_NAMES.slice(7)) assert.equal(fields[key], '', `review B clears private ${key}`);

  // Saved reviews, stored bytes, and profile store remain untouched; no auto-submit or review created.
  const savedSnapshotAfter = trade.getSnapshot().reviews.map(item => ({
    localId: item.localId, savedId: item.savedId, orderId: item.review.orderId, bytes: Array.from(item.bytes),
  }));
  assert.deepEqual(savedSnapshotAfter, savedSnapshotBefore, 'saved reviews in session are unaltered');
  assert.equal(port.calls.length, callsBefore, 'no persistence/template write or auto-submit');
  assert.equal(drafts.getSnapshot().busy, null);
  assert.equal(drafts.getSnapshot().preview, null);
  assert.equal(trade.getSnapshot().reviews.some(item => item.source === 'local-draft'), false, 'no draft review auto-submitted');
});

test('unsaved session reviews and local-draft reviews do not expose Use reviewed defaults', async () => {
  const { port, trade, drafts, registry } = await setup();
  let rand = 99;
  const randomBytes = length => { const out = new Uint8Array(length); out[length - 1] = ++rand; return out; };
  const unsavedDoc = await buildTradeDraftDocument(registry, { ...DEFAULTS_A, ...PRIVATE_A, amountBaseUnits: '999999' }, { nowSeconds: () => NOW, isCurrent: () => true, randomBytes });
  assert.equal(unsavedDoc.ok, true);
  const imported = await trade.importFile({ size: unsavedDoc.bytes.length, arrayBuffer: async () => unsavedDoc.bytes.slice().buffer });
  assert.equal(imported.kind, 'accepted');
  assert.equal(trade.getSnapshot().reviews.length, 3, '2 saved + 1 unsaved');
  const ui = await mountOffers({ trade, store: port, drafts });
  assert.equal(ui.defaultsButtons().length, 2, 'only the 2 saved reviews get the Use reviewed defaults button');
});

test('guards: busy, preview, locked, and missing-registry block Use reviewed defaults without mutating draft fields', async () => {
  const { port, trade, drafts, savedA, savedB } = await setup();
  const ui = await mountOffers({ trade, store: port, drafts });

  // Seed draft fields with review A first so we can confirm guarded clicks never overwrite them with review B.
  drafts.useReviewedDefaults(savedA.localId);
  const beforeFields = drafts.getSnapshot().fields;

  // 1. Active template preview guard: button is disabled and cannot mutate fields.
  await drafts.load();
  await drafts.previewPut(0);
  assert.ok(drafts.getSnapshot().preview !== null);
  const previewButtons = ui.defaultsButtons();
  assert.equal(previewButtons.length, 2);
  for (const btn of previewButtons) {
    assert.equal(btn.props.disabled, true, 'disabled during active template preview');
    assert.equal(ui.activateByKeyboard(btn, 'Enter'), false);
    // Even direct programmatic invocation of onClick must not bypass the guard.
    btn.props.onClick();
  }
  assert.deepEqual(drafts.getSnapshot().fields, beforeFields);
  await drafts.cancel();
  assert.equal(drafts.getSnapshot().preview, null);

  // 2. Draft busy guard: while a draft load is pending, buttons are disabled.
  let releaseLoad;
  const origLoad = port.loadTradeTemplates;
  port.loadTradeTemplates = () => new Promise(resolve => { releaseLoad = () => resolve(origLoad()); });
  const loading = drafts.load();
  assert.equal(drafts.getSnapshot().busy, 'load');
  const draftBusyButtons = ui.defaultsButtons();
  assert.equal(draftBusyButtons.length, 2);
  for (const btn of draftBusyButtons) {
    assert.equal(btn.props.disabled, true, 'disabled while draft controller is busy');
    btn.props.onClick();
  }
  assert.deepEqual(drafts.getSnapshot().fields, beforeFields);
  releaseLoad();
  await loading;
  port.loadTradeTemplates = origLoad;

  // 3. Trade saved/favorites busy guard: while saved operation is busy, buttons are disabled.
  let releaseFavorites;
  const origFav = port.listFavoriteReviews;
  port.listFavoriteReviews = () => new Promise(resolve => { releaseFavorites = () => resolve(origFav()); });
  const loadingFav = trade.loadFavorites(port);
  assert.equal(trade.getSnapshot().favorites.kind, 'busy');
  const tradeBusyButtons = ui.defaultsButtons();
  assert.equal(tradeBusyButtons.length, 2);
  for (const btn of tradeBusyButtons) {
    assert.equal(btn.props.disabled, true, 'disabled while trade favorites/saved is busy');
    btn.props.onClick();
  }
  assert.deepEqual(drafts.getSnapshot().fields, beforeFields);
  releaseFavorites();
  await loadingFav;
  port.listFavoriteReviews = origFav;

  // 4. Locked guard: store === null or drafts unlocked === false hides the button.
  assert.equal(ui.defaultsButtons({ store: null }).length, 0, 'hidden when store is null (locked)');
  port.setUnlocked(false);
  assert.equal(drafts.getSnapshot().unlocked, false);
  assert.equal(ui.defaultsButtons({ store: port }).length, 0, 'hidden when draft snapshot is locked');
  drafts.useReviewedDefaults(savedB.localId);
  assert.equal(drafts.getSnapshot().fields.amountBaseUnits, '');

  // 5. Missing/retired registry guard: once registry can no longer resolve defaults, button is hidden.
  port.setUnlocked(true);
  const fresh = await setup();
  const uiFresh = await mountOffers({ trade: fresh.trade, store: fresh.port, drafts: fresh.drafts });
  assert.equal(uiFresh.defaultsButtons().length, 2);
  fresh.retireRegistry();
  assert.equal(uiFresh.defaultsButtons().length, 0, 'hidden when review defaults no longer resolve in current registry');
  // Also hidden when snapshot.registry.kind !== 'ready'.
  const unavailableTrade = {
    getSnapshot: () => ({ ...fresh.trade.getSnapshot(), registry: { kind: 'unavailable' } }),
    subscribe: () => () => {},
  };
  assert.equal(uiFresh.defaultsButtons({ trade: unavailableTrade }).length, 0, 'hidden when registry snapshot is unavailable');
});
