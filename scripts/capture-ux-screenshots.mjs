#!/usr/bin/env node
/**
 * Captures documentation screenshots of the SYNTHETIC demo build (Home, Offers and a fresh sample trade review) at a
 * desktop and a phone viewport. Loopback only; every non-origin request is aborted. No wallet,
 * relay, RPC or funds are involved. Usage:
 * node --import ./scripts/test-support/register-tsx.mjs scripts/capture-ux-screenshots.mjs <output-dir> <label>
 */
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromiumPath } from './lib/chromium-path.mjs';
import { buildWeb } from '../apps/web/scripts/build.mjs';

const [outputArg, labelArg] = process.argv.slice(2);
if (!outputArg || !labelArg || !/^[a-z0-9-]{1,32}$/.test(labelArg)) {
  console.error('usage: capture-ux-screenshots.mjs <output-dir> <label: [a-z0-9-]{1,32}>');
  process.exit(2);
}
const output = resolve(outputArg);
const pagesPath = '/p2p-offramp/';
const temporary = await mkdtemp(resolve(tmpdir(), 'p2p-ux-shots-'));
let server, browser;
try {
  const out = resolve(temporary, 'demo');
  await buildWeb({ delivery: 'demo', outDir: out });
  server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    const target = resolve(out, path.slice(pagesPath.length) || 'index.html');
    if (!path.startsWith(pagesPath) || !target.startsWith(out + sep) || !/\.(?:html|js|css|json)$/.test(target)) { response.writeHead(404); response.end(); return; }
    void readFile(target).then(bytes => {
      response.setHeader('Content-Type', target.endsWith('.js') ? 'text/javascript' : target.endsWith('.css') ? 'text/css' : target.endsWith('.html') ? 'text/html' : 'application/json');
      response.end(bytes);
    }, () => { response.writeHead(404); response.end(); });
  });
  await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: resolveChromiumPath(), args: ['--no-sandbox'] });
  await mkdir(output, { recursive: true });
  const viewports = { desktop: { width: 1280, height: 900 }, phone: { width: 390, height: 844 } };
  for (const [name, viewport] of Object.entries(viewports)) {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 2, serviceWorkers: 'block' });
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date('2026-01-01T00:00:00Z'));
    const shot = async file => page.screenshot({ path: resolve(output, `${labelArg}-${file}-${name}.png`), fullPage: true });
    await page.goto(`${origin}${pagesPath}#/home`);
    await page.getByRole('heading', { level: 1 }).waitFor();
    await page.waitForTimeout(300);
    await shot('home');
    await page.goto(`${origin}${pagesPath}#/offers`);
    await page.getByRole('button', { name: 'Core native sample (deadlines from now)', exact: true }).waitFor();
    await shot('offers');
    await page.getByRole('button', { name: 'Core native sample (deadlines from now)', exact: true }).click();
    await page.waitForURL(/#\/trade\//);
    await page.getByRole('heading', { level: 1 }).waitFor();
    await page.waitForTimeout(300);
    await shot('trade-review');
    await context.close();
  }
  console.log(JSON.stringify({ ok: true, output, label: labelArg }));
} finally {
  await browser?.close();
  if (server) await new Promise(done => server.close(done));
  await rm(temporary, { recursive: true, force: true });
}
