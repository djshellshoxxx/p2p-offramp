import test from 'node:test';
import assert from 'node:assert/strict';
import { TRADE_DRAFT_LIBRARY_FORMAT } from '../../../packages/schemas/index.ts';
import { createTradeDraftController, DRAFT_FIELD_NAMES } from '../src/trade/draft-controller.ts';

// edit() unit dependencies. The port and registry are synthetic; nothing is persisted, signed or sent.
const DEFAULTS = Object.freeze({ networkId: 'local-evm', deploymentId: 'escrow-local-v1', assetId: 'native', amountBaseUnits: '123456789',
  fiatCurrency: 'USD', fiatMinorUnits: '12345', fiatScale: 2 });
const OTHER = Object.freeze({ networkId: 'other-net', deploymentId: 'other-escrow', assetId: 'other-asset', amountBaseUnits: '7',
  fiatCurrency: 'JPY', fiatMinorUnits: '9', fiatScale: 0 });
const PRIVATE = Object.freeze({ seller: `0x${'12'.repeat(20)}`, buyer: `0x${'34'.repeat(20)}`, paymentInstructions: 'SYNTHETIC',
  acceptBeforeSeconds: '1700000600', escrowExpirySeconds: '1700007200' });
/** Every unit-defining field and the amounts that are only meaningful in that unit. */
const DEPENDENTS = Object.freeze({
  networkId: ['deploymentId', 'assetId', 'amountBaseUnits'], deploymentId: ['assetId', 'amountBaseUnits'], assetId: ['amountBaseUnits'],
  fiatCurrency: ['fiatMinorUnits'], fiatScale: ['fiatMinorUnits'],
});
const NEXT = Object.freeze({ networkId: 'other-net', deploymentId: 'other-escrow', assetId: 'other-asset', fiatCurrency: 'EUR', fiatScale: '3' });

function setup(t) {
  let previews = 0;
  const port = {
    getSnapshot: () => ({ state: 'unlocked' }), selectionScope: () => 1, subscribe: () => () => {},
    loadTradeTemplates: async () => ({ ok: true, value: { revision: 1, library: { format: TRADE_DRAFT_LIBRARY_FORMAT, version: 1,
      templates: [{ slot: 0, defaults: { ...OTHER } }], repeatDefaultSlot: 0 } } }),
    previewTradeTemplateChange: async (revision, change) => { previews++; return { ok: true, value: { previewId: 'a'.repeat(32), revision, change,
      affectedTemplateCount: 1, clearsRepeatDefault: false, logicalOnly: true, backupAndRemoteCopiesUnaffected: true } }; },
    cancelTradeTemplateChange: async () => ({ ok: true, value: { cancelled: true } }),
  };
  const trade = {
    resolveDraftDefaults: defaults => ({ defaults }), cancel() {}, remove() {},
    find: () => ({ review: { network: { id: DEFAULTS.networkId }, deployment: { id: DEFAULTS.deploymentId }, asset: { id: DEFAULTS.assetId },
      amountBaseUnits: DEFAULTS.amountBaseUnits, agreement: DEFAULTS } }),
  };
  const drafts = createTradeDraftController(port, trade);
  t.after(() => drafts.dispose());
  const fields = () => drafts.getSnapshot().fields;
  const fill = values => { for (const [key, value] of Object.entries(values)) drafts.edit(key, String(value)); };
  return { drafts, fields, fill, previews: () => previews };
}
const strings = values => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, String(value)]));
const FULL = Object.freeze(strings({ ...DEFAULTS, ...PRIVATE }));
const full = t => { const s = setup(t); s.drafts.useReviewedDefaults('any'); s.fill(PRIVATE); assert.deepEqual(s.fields(), FULL); return s; };
const cleared = (field, value) => ({ ...FULL, [field]: value, ...Object.fromEntries(DEPENDENTS[field].map(key => [key, ''])) });

test('changing a unit-defining field clears exactly the amounts and choices that depend on it', t => {
  for (const [field, value] of Object.entries(NEXT)) {
    const s = full(t), generation = s.drafts.getSnapshot().generation;
    s.drafts.edit(field, value);
    assert.deepEqual(s.fields(), cleared(field, value), field);
    assert.equal(s.drafts.getSnapshot().generation, generation + 1, 'one edit, one new generation for view consent');
    assert.ok(Object.isFrozen(s.fields()));
  }
});

test('emptying a unit-defining field also clears what was expressed in it', t => {
  for (const field of Object.keys(DEPENDENTS)) {
    const s = full(t);
    s.drafts.edit(field, '');
    assert.deepEqual(s.fields(), cleared(field, ''), field);
  }
});

test('writing the same value again clears nothing', t => {
  const s = full(t);
  for (const key of DRAFT_FIELD_NAMES) { s.drafts.edit(key, FULL[key]); assert.deepEqual(s.fields(), FULL, key); }
});

test('editing an amount or a private field clears nothing else', t => {
  for (const [key, value] of Object.entries({ amountBaseUnits: '5', fiatMinorUnits: '6', ...PRIVATE, seller: '0x', paymentInstructions: '' })) {
    const s = full(t);
    s.drafts.edit(key, value);
    assert.deepEqual(s.fields(), { ...FULL, [key]: value }, key);
  }
});

test('entering a unit for the first time keeps numbers already typed, so a blank form can be filled in its own order', t => {
  const s = setup(t);
  s.fill(FULL);
  assert.deepEqual(s.fields(), FULL, 'the form lists the fiat amount before the decimal places');
  s.drafts.startBlank();
  s.fill({ amountBaseUnits: '5', fiatMinorUnits: '6' });
  s.fill({ assetId: 'native', fiatScale: '2' });
  assert.equal(s.fields().amountBaseUnits, '5'); assert.equal(s.fields().fiatMinorUnits, '6');
});

test('a refused edit clears nothing', async t => {
  const s = full(t), generation = s.drafts.getSnapshot().generation;
  for (const [key, value] of [['networkId', 'x'.repeat(129)], ['assetId', 7], ['assetId', null], ['__proto__', 'x'], ['unknown', 'x']]) {
    s.drafts.edit(key, value);
  }
  assert.deepEqual(s.fields(), FULL); assert.equal(s.drafts.getSnapshot().generation, generation);
  await s.drafts.load(); await s.drafts.previewPut(0); assert.equal(s.previews(), 1);
  s.drafts.edit('assetId', 'other-asset');
  assert.deepEqual(s.fields(), FULL, 'a pending template preview freezes the form');
});

test('a cleared amount cannot be reviewed until it is entered again', async t => {
  const s = full(t);
  s.drafts.edit('fiatCurrency', 'EUR');
  assert.equal(await s.drafts.review({ amounts: true, identities: true, emptyInstructions: false }), null);
  assert.equal(s.drafts.getSnapshot().code, 'INVALID_INPUT');
});

test('apply, repeat default, reviewed defaults and start blank still set all defaults at once', async t => {
  const s = full(t), blankPrivate = Object.fromEntries(Object.keys(PRIVATE).map(key => [key, '']));
  await s.drafts.load();
  s.drafts.apply(0);
  assert.deepEqual(s.fields(), { ...strings(OTHER), ...blankPrivate });
  s.drafts.useReviewedDefaults('any');
  assert.deepEqual(s.fields(), { ...strings(DEFAULTS), ...blankPrivate });
  s.drafts.applyRepeatDefault();
  assert.deepEqual(s.fields(), { ...strings(OTHER), ...blankPrivate });
  s.drafts.startBlank();
  assert.deepEqual(s.fields(), Object.fromEntries(DRAFT_FIELD_NAMES.map(key => [key, ''])));
});
