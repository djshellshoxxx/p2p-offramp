/** The favorites and template panels must show the fresh-key guidance for REKEY_REQUIRED, never their generic failure text. */
import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EncryptedBackupService, EncryptedVaultService } from '../../../packages/storage/index.ts';
import { createEnvelope, disposeMaterial, encryptRevision } from '../../../packages/storage/src/vault-crypto.ts';
import { RegistryService } from '../../../packages/domain/index.ts';
import { encodeSavedReviewPayload, MAX_REVISION, SAVED_REVIEW_SCHEMA_VERSION, TRADE_DRAFT_LIBRARY_FORMAT } from '../../../packages/schemas/index.ts';
import { createVaultWorkerEndpoint } from '../src/runtime/worker-endpoint.ts';
import { startAppServices } from '../src/app-services.ts';
import { createTradeReviewController } from '../src/trade/review-controller.ts';
import { createTradeDraftController, DRAFT_FIELD_NAMES } from '../src/trade/draft-controller.ts';
import { errorMessage } from '../src/ui/routes.ts';
import { OffersPage, TradePage } from '../src/ui/trade/TradePages.tsx';
import { TradeDraftPanel } from '../src/ui/trade/TradeDraftPanel.tsx';
import { tradePageMessages } from '../src/ui/trade/trade-messages.ts';
import { messageGroup } from '../src/ui/locale/runtime.ts';

const draftText = messageGroup('drafts');
const pass = 'local rekey fixture passphrase';
const profileId = '7'.repeat(32), keyId = '8'.repeat(32), savedId = '1'.repeat(32);
const defaults = { networkId: 'local-evm', deploymentId: 'escrow-local-v1', assetId: 'native', amountBaseUnits: '123456789', fiatCurrency: 'USD', fiatMinorUnits: '100', fiatScale: 2 };
const review = Object.freeze({
  network: { id: 'local-evm', chainId: '31337', environment: 'local' },
  deployment: { id: 'escrow-local-v1', address: '0x' + '5e'.repeat(20), protocolVersion: 1 },
  asset: { id: 'native', kind: 'native', address: null, decimals: 18 },
  orderId: 'a1'.repeat(32), revision: '1', sellerNonce: '3c'.repeat(32), seller: '0x' + '12'.repeat(20), buyer: '0x' + '34'.repeat(20),
  amountBaseUnits: '250000000000000000', acceptBeforeSeconds: '1700000000', escrowExpirySeconds: '1700086400',
  agreement: { fiatCurrency: 'EUR', fiatMinorUnits: '12345', fiatScale: 2, paymentInstructions: 'SYNTHETIC', capabilities: [] },
  privateAgreementSha256: '97'.repeat(32), capabilitiesSha256: '6a'.repeat(32), unsupportedCapabilities: [],
});
const registryBytes = new Uint8Array(await readFile(new URL('../../../packages/domain/test/fixtures/local-evm-scenario/registry.json', import.meta.url)));
const clone = value => structuredClone(value);
const val = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const paragraph = (text, props = {}) => renderToStaticMarkup(createElement('p', { ...props, role: 'alert' }, text));
const favoritesNotice = text => paragraph(text, { className: 'notice error' });

const cleanups = [];
let oldSecure;
beforeEach(() => { oldSecure = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext'); Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: true }); });
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  if (oldSecure) Object.defineProperty(globalThis, 'isSecureContext', oldSecure); else delete globalThis.isSecureContext;
});

/** A real Worker and app services over an encrypted profile already at the last revision its key may write. */
async function cappedApp() {
  const base = { format: 'p2p-offramp-private-records', version: 1, profileId, keyId, revision: 0, records: [] };
  const record = { id: savedId, kind: 'trade', schemaVersion: SAVED_REVIEW_SCHEMA_VERSION, payload: encodeSavedReviewPayload('file', new Uint8Array([1, 2, 3])) };
  const sealed = await createEnvelope(base, pass, webcrypto);
  const rows = new Map(), store = {
    writes: 0,
    async get(id) { return clone(rows.get(id)); },
    async listProfileIds() { return { profileIds: [...rows.keys()], truncated: false }; },
    async add() { this.writes++; }, async compareAndSwap() { this.writes++; },
    subscribeInvalidation() { return () => {}; },
  };
  try { rows.set(profileId, await encryptRevision(sealed.material, { ...base, revision: MAX_REVISION, records: [record] }, MAX_REVISION - 1)); }
  finally { disposeMaterial(sealed.material); }
  class Port extends EventTarget {
    worker = createVaultWorkerEndpoint(message => { const data = clone(message); queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data }))); },
      { createServices: () => ({ vault: new EncryptedVaultService(store, webcrypto, { lifecycle: false }), backup: new EncryptedBackupService(store) }) });
    postMessage(command) { void this.worker.dispatch(clone(command)); }
    terminate() { this.worker.dispose(); }
  }
  const services = val(await startAppServices({ createWorker: () => new Port(), lifecycle: false }));
  cleanups.push(() => services.dispose());
  val(await services.unlock(profileId, pass));
  const registry = new RegistryService();
  assert.equal((await registry.load(registryBytes, createHash('sha256').update(registryBytes).digest('hex'))).ok, true);
  const trade = createTradeReviewController({ source: async () => ({ kind: 'ready', label: 'synthetic-demo', registry, samples: [] }),
    review: async () => ({ ok: true, value: review }) });
  cleanups.push(() => trade.dispose());
  await trade.loadRegistry();
  return { services, store, trade };
}

test('a favorite change refused at the revision cap shows the fresh-key guidance on the offers and trade pages', async () => {
  const { services, store, trade } = await cappedApp();
  await trade.loadSaved(services);
  await trade.loadFavorites(services);
  await trade.setReviewFavorite(savedId, true, services);
  assert.deepEqual(trade.getSnapshot().favorites, { kind: 'failed', code: 'REKEY_REQUIRED' });
  assert.equal(store.writes, 0, 'no write is attempted');
  const localId = trade.getSnapshot().reviews.find(item => item.savedId === savedId).localId;
  for (const html of [
    renderToStaticMarkup(createElement(OffersPage, { trade, store: services })),
    renderToStaticMarkup(createElement(TradePage, { trade, localId, store: services })),
  ]) {
    assert.ok(html.includes(favoritesNotice(errorMessage('REKEY_REQUIRED'))), 'fresh-key guidance');
    assert.equal(html.includes(tradePageMessages.favoritesFailed), false, 'no "may have committed" text when nothing was written');
  }
});

test('a template change refused at the revision cap shows the fresh-key guidance', async () => {
  const { services, store, trade } = await cappedApp();
  const drafts = createTradeDraftController(services, trade);
  cleanups.push(() => drafts.dispose());
  await drafts.load();
  for (const [field, value] of Object.entries(defaults)) drafts.edit(field, String(value));
  await drafts.previewPut(0);
  assert.ok(drafts.getSnapshot().preview, `preview refused: ${drafts.getSnapshot().code}`);
  await drafts.commit(true);
  assert.equal(drafts.getSnapshot().code, 'REKEY_REQUIRED');
  assert.equal(store.writes, 0, 'no write is attempted');
  const html = renderToStaticMarkup(createElement(TradeDraftPanel, { drafts }));
  assert.ok(html.includes(paragraph(errorMessage('REKEY_REQUIRED'))), 'fresh-key guidance');
  assert.equal(html.includes(draftText.operationFailed), false, 'no "may have committed" text when nothing was written');
});

const otherCodes = ['CONFLICT', 'STORAGE_UNAVAILABLE', 'LIMIT_EXCEEDED', 'QUOTA_EXCEEDED', 'UNKNOWN_OUTCOME', 'PROTOCOL_ERROR', 'LOCKED', 'rekey_required', '__proto__', null];

function offers(favorites) {
  const snapshot = { registry: { kind: 'ready', label: 'synthetic-demo', samples: [], trust: null }, job: { kind: 'idle' }, reviews: [], saved: { kind: 'idle' },
    unreviewable: [], persistence: { unlocked: true, kind: 'idle' }, favorites };
  return renderToStaticMarkup(createElement(OffersPage, { trade: { getSnapshot: () => snapshot, subscribe: () => () => {} }, store: {} }));
}

test('every other favorites failure keeps the uncertain-outcome text and offers no fresh-key guidance', () => {
  for (const code of otherCodes) {
    const html = offers({ kind: 'failed', code });
    assert.ok(html.includes(favoritesNotice(tradePageMessages.favoritesFailed)), String(code));
    assert.equal(html.includes(errorMessage('REKEY_REQUIRED')), false, String(code));
  }
});

test('every other template failure keeps the uncertain-outcome text, and only a failed status shows a notice', () => {
  const panel = (status, code) => {
    const snapshot = { unlocked: true, generation: 1, fields: Object.fromEntries(DRAFT_FIELD_NAMES.map(field => [field, ''])),
      library: { revision: 0, library: { format: TRADE_DRAFT_LIBRARY_FORMAT, version: 1, templates: [], repeatDefaultSlot: null } }, preview: null, busy: null, status, code };
    return renderToStaticMarkup(createElement(TradeDraftPanel, { drafts: { getSnapshot: () => snapshot, subscribe: () => () => {}, currentIdentity: () => null } }));
  };
  for (const code of otherCodes) {
    const html = panel('failed', code);
    assert.ok(html.includes(paragraph(draftText.operationFailed)), String(code));
    assert.equal(html.includes(errorMessage('REKEY_REQUIRED')), false, String(code));
  }
  for (const status of ['idle', 'saved']) {
    const html = panel(status, 'REKEY_REQUIRED');
    assert.equal(html.includes(errorMessage('REKEY_REQUIRED')) || html.includes(draftText.operationFailed), false, status);
  }
});
