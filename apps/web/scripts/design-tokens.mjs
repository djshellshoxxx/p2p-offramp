#!/usr/bin/env node
/**
 * Renders apps/web/src/ui/design/tokens.json into CSS custom properties. `--check` fails when the committed
 * tokens.css differs from the rendering (the drift gate also runs in apps/web/test/design-tokens.test.mjs).
 * Token paths become property names: color.action.primary -> --color-action-primary.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const TOKENS_JSON = fileURLToPath(new URL('../src/ui/design/tokens.json', import.meta.url));
export const TOKENS_CSS = fileURLToPath(new URL('../src/ui/design/tokens.css', import.meta.url));
const NAME = /^[a-z0-9-]+$/;
const SAFE_VALUE = /^[#(),.%" A-Za-z0-9-]+$/;

/** Flattens token leaves ({$value}) into [path, value] pairs in source order; refuses unsafe names or values. */
export function flattenTokens(tree, prefix = []) {
  const out = [];
  for (const [key, node] of Object.entries(tree)) {
    if (key.startsWith('$')) continue;
    if (!NAME.test(key)) throw new Error(`TOKEN_NAME_INVALID: ${[...prefix, key].join('.')}`);
    if (node && typeof node === 'object' && '$value' in node) {
      if (typeof node.$value !== 'string' || !SAFE_VALUE.test(node.$value) || /url\(|expression|@|;|[{}]/i.test(node.$value)) throw new Error(`TOKEN_VALUE_INVALID: ${[...prefix, key].join('.')}`);
      out.push([[...prefix, key].join('-'), node.$value]);
    } else if (node && typeof node === 'object') out.push(...flattenTokens(node, [...prefix, key]));
    else throw new Error(`TOKEN_NODE_INVALID: ${[...prefix, key].join('.')}`);
  }
  return out;
}

export function renderTokensCss(tree) {
  const lines = flattenTokens(tree).map(([name, value]) => `  --${name}: ${value};`);
  return [
    '/* Generated from tokens.json by apps/web/scripts/design-tokens.mjs. Do not edit by hand. */',
    ':root {', ...lines, '}',
    '@media (prefers-reduced-motion: reduce) {', '  :root { --motion-duration-fast: 0ms; --motion-duration-base: 0ms; }', '}', '',
  ].join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const rendered = renderTokensCss(JSON.parse(await readFile(TOKENS_JSON, 'utf8')));
  if (process.argv.includes('--check')) {
    const current = await readFile(TOKENS_CSS, 'utf8').catch(() => '');
    if (current !== rendered) { console.error('tokens.css is out of date: run node apps/web/scripts/design-tokens.mjs'); process.exit(1); }
    console.log('tokens.css matches tokens.json');
  } else {
    await writeFile(TOKENS_CSS, rendered);
    console.log(`wrote ${TOKENS_CSS}`);
  }
}
