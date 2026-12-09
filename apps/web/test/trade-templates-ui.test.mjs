import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TradeDraftPanel } from '../src/ui/trade/TradeDraftPanel.tsx';
import { DRAFT_FIELD_NAMES } from '../src/trade/draft-controller.ts';
import { TRADE_DRAFT_LIBRARY_FORMAT } from '../../../packages/schemas/index.ts';
const defaults = { networkId: 'local-evm', deploymentId: 'escrow-local-v1', assetId: 'native', amountBaseUnits: '123456789', fiatCurrency: 'USD', fiatMinorUnits: '100', fiatScale: 2 };
const base = { unlocked: true, generation: 1, fields: Object.fromEntries(DRAFT_FIELD_NAMES.map(field => [field, ''])),
  library: { revision: 0, library: { format: TRADE_DRAFT_LIBRARY_FORMAT, version: 1, templates: [{ slot: 0, defaults }], repeatDefaultSlot: 0 } }, preview: null, busy: null, status: 'idle', code: null };
const render = (patch, identity = null) => {
  const snapshot = { ...base, ...patch }, drafts = { getSnapshot: () => snapshot, subscribe: () => () => {}, currentIdentity: () => identity };
  return renderToStaticMarkup(React.createElement(TradeDraftPanel, { drafts }));
};
test('locked projection exposes no draft inputs or library while preserving a scalar uncertain-write notice', () => {
  const html = render({ unlocked: false, status: 'failed', code: 'UNKNOWN_OUTCOME', library: null });
  assert.match(html, /Unlock a profile to edit a private draft/); assert.match(html, /a write may have committed/);
  assert.doesNotMatch(html, /draft-seller|templates-list|escrow-local-v1|Confirm local change/);
});
test('template application and repeat selection are explicit controls with eight slots and a disabled fresh review', () => {
  const html = render({}); assert.equal((html.match(/<option /g) ?? []).length, 8);
  for (const text of ['Use template', 'New draft from repeat defaults', 'Remove template', 'Use for repeat defaults', 'Clear repeat defaults']) assert.ok(html.includes(text));
  assert.match(html, /<button[^>]*disabled=""[^>]*>Review fresh draft<\/button>/); assert.match(html, /Older backups can restore removed templates/);
});
test('preview renders old and new exact defaults, logical deletion limits and unselected explicit commit consent', () => {
  const html = render({ preview: { previewId: 'a'.repeat(32), revision: 0, change: { kind: 'put-template', slot: 0, defaults: { ...defaults, fiatMinorUnits: '200' } },
    affectedTemplateCount: 1, clearsRepeatDefault: false, logicalOnly: true, backupAndRemoteCopiesUnaffected: true } });
  for (const text of ['Previous values', 'New values', '100', '200', 'five minutes', 'I reviewed these local changes']) assert.ok(html.includes(text));
  assert.match(html, /<button[^>]*disabled=""[^>]*>Confirm local change<\/button>/);
  assert.doesNotMatch(html, /name="signature"|name="nonce"|name="acceptedTerms"/);
});

const populatedFields = {
  ...base.fields, ...defaults, fiatScale: String(defaults.fiatScale),
  seller: `0x${'12'.repeat(20)}`, buyer: `0x${'34'.repeat(20)}`,
  paymentInstructions: 'é🙂', acceptBeforeSeconds: '0', escrowExpirySeconds: '1',
};
const identity = { defaults, chainId: '31337', deploymentAddress: `0x${'56'.repeat(20)}`, assetAddress: null, assetDecimals: 6 };

test('fresh draft presents exact formatted amounts, display-only deadline previews and UTF-8 instruction count', () => {
  const html = render({ fields: populatedFields }, identity);
  assert.match(html, /id="draft-amountBaseUnits-preview"[^>]*>.*123\.456789 native/);
  assert.match(html, /id="draft-fiatMinorUnits-preview"[^>]*>.*1\.00 USD/);
  assert.match(html, /id="draft-acceptBeforeSeconds-preview"[^>]*>.*Expired/);
  assert.match(html, /id="draft-escrowExpirySeconds-preview"[^>]*>.*Expired/);
  assert.match(html, /Remaining time uses this device’s clock for display only/);
  assert.match(html, /id="draft-paymentInstructions-preview"[^>]*>.*6\/4096/);
  assert.match(html, /<input[^>]*id="draft-amountBaseUnits"[^>]*inputmode="numeric"[^>]*maxlength="78"/i);
  assert.match(html, /<input[^>]*id="draft-fiatCurrency"[^>]*inputmode="text"[^>]*maxlength="3"/i);
  assert.match(html, /<textarea[^>]*id="draft-paymentInstructions"[^>]*maxlength="4096"/i);
});

test('blank amount fields never show a formatted amount or throw during rendering', () => {
  const html = render({ fields: { ...populatedFields, amountBaseUnits: '', fiatMinorUnits: '' } }, identity);
  assert.doesNotMatch(html, /id="draft-(amountBaseUnits|fiatMinorUnits)-preview"/);
  assert.match(html, /<button[^>]*disabled=""[^>]*>Review fresh draft<\/button>/);
});

test('oversized multibyte instructions report their actual byte count rather than character count', () => {
  const html = render({ fields: { ...populatedFields, paymentInstructions: 'é'.repeat(2049) } }, identity);
  assert.match(html, /id="draft-paymentInstructions-preview"[^>]*>.*4098\/4096/);
  assert.match(html, /role="alert"/);
  assert.match(html, /<button[^>]*disabled=""[^>]*>Review fresh draft<\/button>/);
});

test('fiat minor units exceeding uint128 max never display a valid formatted fiat preview and block review', () => {
  const overU128 = (1n << 128n).toString();
  const html = render({ fields: { ...populatedFields, fiatMinorUnits: overU128 } }, identity);
  assert.doesNotMatch(html, /id="draft-fiatMinorUnits-preview"/);
  assert.match(html, /<button[^>]*disabled=""[^>]*>Review fresh draft<\/button>/);
});

test('invalid deadline prose is not forced into dir=ltr bdi and never exposes raw input or NaN', () => {
  for (const bad of ['-1', 'NaN', '1e9', '1.5', '01', '١٢٣', (1n << 64n).toString()]) {
    const html = render({ fields: { ...populatedFields, acceptBeforeSeconds: bad, escrowExpirySeconds: bad } }, identity);
    assert.match(html, /id="draft-acceptBeforeSeconds-preview"[^>]*>Enter complete canonical values\.<\/p>/);
    assert.match(html, /id="draft-escrowExpirySeconds-preview"[^>]*>Enter complete canonical values\.<\/p>/);
    assert.doesNotMatch(html, /<bdi dir="ltr">Enter complete canonical values\.<\/bdi>/);
    assert.match(html, /id="draft-acceptBeforeSeconds"[^>]*aria-invalid="true"/);
    assert.match(html, /<button[^>]*disabled=""[^>]*>Review fresh draft<\/button>/);
  }
});

test('exact uint256, uint128, uint64 bounds and non-canonical numeric inputs preserve precision without drift', () => {
  const u256Max = ((1n << 256n) - 1n).toString();
  const u128Max = ((1n << 128n) - 1n).toString();
  const u64Max = ((1n << 64n) - 1n).toString();
  const exactHtml = render({
    fields: {
      ...populatedFields,
      amountBaseUnits: u256Max,
      fiatMinorUnits: u128Max,
      fiatScale: '6',
      acceptBeforeSeconds: u64Max,
      escrowExpirySeconds: u64Max,
    },
  }, { ...identity, assetDecimals: 18 });
  assert.match(exactHtml, /id="draft-amountBaseUnits-preview"[^>]*>.*115792089237316195423570985008687907853269984665640564039457\.584007913129639935 native/);
  assert.match(exactHtml, /id="draft-fiatMinorUnits-preview"[^>]*>.*340282366920938463463374607431768\.211455 USD/);
  assert.match(exactHtml, /id="draft-acceptBeforeSeconds-preview"[^>]*>.*remaining/);

  for (const bad of ['-1', '1e18', '1.5', '01', '١٢٣', (1n << 256n).toString()]) {
    const badHtml = render({ fields: { ...populatedFields, amountBaseUnits: bad, fiatMinorUnits: bad } }, identity);
    assert.doesNotMatch(badHtml, /id="draft-(amountBaseUnits|fiatMinorUnits)-preview"/);
    assert.match(badHtml, /<button[^>]*disabled=""[^>]*>Review fresh draft<\/button>/);
  }
});

test('UTF-8 instruction byte counter handles exact 4096-byte surrogate pairs, ZWJ emojis, lone surrogates, and XSS escaping', () => {
  const exact4096 = render({ fields: { ...populatedFields, paymentInstructions: '😀'.repeat(1024) } }, identity);
  assert.match(exact4096, /id="draft-paymentInstructions-preview"[^>]*>.*4096\/4096/);
  assert.doesNotMatch(exact4096, /aria-invalid="true"/);

  const over4096 = render({ fields: { ...populatedFields, paymentInstructions: '😀'.repeat(1025) } }, identity);
  assert.match(over4096, /id="draft-paymentInstructions-preview"[^>]*>.*4100\/4096/);
  assert.match(over4096, /aria-invalid="true"/);
  assert.match(over4096, /<button[^>]*disabled=""[^>]*>Review fresh draft<\/button>/);

  const zwj = render({ fields: { ...populatedFields, paymentInstructions: 'é漢字👩‍👩‍👧‍👦' } }, identity);
  assert.match(zwj, /id="draft-paymentInstructions-preview"[^>]*>.*33\/4096/);

  const xss = render({ fields: { ...populatedFields, paymentInstructions: '<img src=x onerror=alert(1)>' } }, identity);
  assert.doesNotMatch(xss, /<img\s/i);
  assert.match(xss, /&lt;img src=x onerror=alert\(1\)&gt;/);

  const lone = render({ fields: { ...populatedFields, paymentInstructions: '\uD800' } }, identity);
  assert.match(lone, /id="draft-paymentInstructions-preview"[^>]*>.*3\/4096/);
  assert.match(lone, /<button[^>]*disabled=""[^>]*>Review fresh draft<\/button>/);
});
