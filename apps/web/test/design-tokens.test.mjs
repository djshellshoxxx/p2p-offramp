import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { TOKENS_CSS, TOKENS_JSON, flattenTokens, renderTokensCss } from '../scripts/design-tokens.mjs';

const tokens = JSON.parse(await readFile(TOKENS_JSON, 'utf8'));
const values = Object.fromEntries(flattenTokens(tokens));
const color = name => { const value = values[`color-${name}`]; assert.match(value ?? '', /^#[0-9a-f]{6}$/, name); return value; };
/** WCAG 2.2 relative luminance and contrast ratio (sRGB). */
function luminance(hex) {
  const channel = index => { const c = parseInt(hex.slice(1 + index * 2, 3 + index * 2), 16) / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
}
export function contrast(a, b) { const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); }

test('committed tokens.css is exactly the rendering of tokens.json (no drift)', async () => {
  assert.equal(await readFile(TOKENS_CSS, 'utf8'), renderTokensCss(tokens));
});

test('token renderer refuses unsafe names and values that could smuggle CSS', () => {
  for (const bad of [{ 'a b': { $value: '1px' } }, { a: { $value: 'url(x)' } }, { a: { $value: '1px; } body { x: y' } }, { a: { $value: '@import' } }, { a: 3 }])
    assert.throws(() => renderTokensCss(bad));
});

test('WCAG 2.2 AA text contrast (1.4.3, >= 4.5:1) for every declared text/background pairing', () => {
  const pairs = [
    ...['page', 'surface', 'sunken', 'selected'].flatMap(bg => ['text-default', 'text-muted', 'text-link'].map(fg => [fg, `background-${bg}`])),
    ...['action-primary', 'action-primary-hover', 'action-danger', 'action-danger-hover'].map(bg => ['text-inverse', bg]),
    ...['neutral', 'info', 'success', 'warning', 'danger'].flatMap(tone => [[`status-${tone}-text`, `status-${tone}-surface`], [`status-${tone}-text`, 'background-surface']]),
    ['text-default', 'action-secondary-hover'], ['text-link', 'action-secondary-hover'],
  ];
  for (const [fg, bg] of pairs) assert.ok(contrast(color(fg), color(bg)) >= 4.5, `${fg} on ${bg}: ${contrast(color(fg), color(bg)).toFixed(2)}`);
});

test('WCAG 2.2 non-text contrast (1.4.11, >= 3:1) for control boundaries, status boundaries and focus', () => {
  const pairs = [
    ...['page', 'surface'].flatMap(bg => [['border-control', bg], ['action-primary', bg], ['action-danger', bg], ['focus-ring', bg]]),
    ['focus-ring', 'background-sunken'], ['focus-ring', 'background-selected'],
    ...['neutral', 'info', 'success', 'warning', 'danger'].flatMap(tone => [[`status-${tone}-border`, `status-${tone}-surface`], [`status-${tone}-border`, 'background-surface']]),
  ];
  for (const [fg, bg] of pairs) {
    const a = color(fg), b = color(bg.startsWith('background') || bg.startsWith('status') ? bg : `background-${bg}`);
    assert.ok(contrast(a, b) >= 3, `${fg} on ${bg}: ${contrast(a, b).toFixed(2)}`);
  }
});

test('status hues stay distinguishable from each other and from focus; spacing follows a 4px grid; targets >= 44px', () => {
  const borders = ['info', 'success', 'warning', 'danger'].map(tone => color(`status-${tone}-border`));
  assert.equal(new Set(borders).size, borders.length);
  assert.ok(!borders.includes(color('focus-ring')));
  for (const [name, value] of Object.entries(values).filter(([key]) => key.startsWith('space-'))) {
    const px = Number.parseFloat(value) * 16; assert.equal(px % 4, 0, `${name} = ${value}`);
  }
  assert.ok(Number.parseFloat(values['size-target-min']) >= 44);
  assert.equal(values['font-size-body'], '1rem');
});
