#!/usr/bin/env node
/**
 * Narrow-viewport browser qualification gate (C10-L21-W3) for trading compositions.
 * Exercises real built `demo` and `localnet` artifacts in local Chromium at mobile (375x812)
 * and tablet (768x1024) viewports: verifies zero horizontal overflow, unclipped actionable
 * controls, native focus reachability, and zero unexpected network/wallet activity.
 * Synthetic test-only data; ReleaseEnabled=0.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';
import { buildWeb } from '../apps/web/scripts/build.mjs';
import { buildLocalnetContentPolicy } from '../packages/security/src/content-policy.ts';
import { resolveChromiumPath } from './lib/chromium-path.mjs';
import { startLocalnetFixture } from './lib/localnet-fixture.mjs';
import { acknowledgeManualRisk, idleLocalnetBrowser as idle, waitLocalnetBrowser as until } from './lib/localnet-browser-fixture.mjs';

const VIEWPORTS = [
  { name: 'mobile-375x812', width: 375, height: 812 },
  { name: 'tablet-768x1024', width: 768, height: 1024 },
];
const PASS = 'synthetic narrow viewport localnet passphrase';
const checks = [];
const unexpected = [];
const pass = label => { checks.push(label); console.log(`ok - ${label}`); };

async function assertViewportGeometry(page, label) {
  const metrics = await page.evaluate(() => {
    const viewport = window.innerWidth;
    const docWidth = document.documentElement.scrollWidth;
    const selectors = 'main button, main input, main select, main textarea, main a, header button, nav a';
    const clipped = [...document.querySelectorAll(selectors)]
      .filter(node => node.getClientRects().length > 0)
      .filter(node => {
        const style = window.getComputedStyle(node);
        if (style.visibility === 'hidden' || style.display === 'none') return false;
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && (rect.left < -1 || rect.right > viewport + 1);
      })
      .map(node => ({ tag: node.tagName, id: node.id, text: (node.textContent || '').trim().slice(0, 40) }));
    return { viewport, docWidth, clipped };
  });
  assert.ok(
    metrics.docWidth <= metrics.viewport + 1,
    `${label}: horizontal overflow detected (scrollWidth=${metrics.docWidth}, innerWidth=${metrics.viewport})`,
  );
  assert.deepEqual(metrics.clipped, [], `${label}: clipped interactive controls detected`);
  assert.equal(
    await page.locator('[tabindex]:not([tabindex="-1"]):not([tabindex="0"])').count(),
    0,
    `${label}: positive tabindex forbidden`,
  );
  const controls = page.locator(
    'main button:enabled, main input:enabled, main select:enabled, main textarea:enabled, main a, header button:enabled, nav a',
  );
  const count = await controls.count();
  assert.ok(count > 0 && count <= 128, `${label}: expected bounded enabled controls, got ${count}`);
  let reachable = 0;
  for (const control of await controls.all()) {
    if (!await control.isVisible()) continue;
    await control.scrollIntoViewIfNeeded();
    await control.focus();
    assert.equal(await control.evaluate(node => document.activeElement === node), true, `${label}: control focusable`);
    await control.click({ trial: true });
    reachable++;
  }
  assert.ok(reachable > 0, `${label}: at least one visible control must be actionable`);
  return { ...metrics, reachable };
}

let temporary, browser, demoServer, localnetServer, fixture;
try {
  temporary = await mkdtemp(join(tmpdir(), 'p2p-narrow-viewport-'));
  const demoDir = join(temporary, 'demo');
  const demoEvidence = await buildWeb({ delivery: 'demo', outDir: demoDir });
  assert.equal(demoEvidence.ReleaseEnabled, 0);
  assert.equal(demoEvidence.syntheticDemo, true);

  demoServer = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const target = resolve(demoDir, pathname === '/' ? 'index.html' : pathname.slice(1));
    if (!target.startsWith(demoDir + sep) || !/\.(?:html|js|css|json)$/.test(target)) {
      res.writeHead(404).end();
      return;
    }
    void readFile(target).then(bytes => {
      const type = target.endsWith('.js') ? 'text/javascript' : target.endsWith('.css') ? 'text/css' : target.endsWith('.html') ? 'text/html' : 'application/json';
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(bytes);
    }, () => { res.writeHead(404).end(); });
  });
  await new Promise((done, fail) => { demoServer.once('error', fail); demoServer.listen(0, '127.0.0.1', done); });
  const demoOrigin = `http://127.0.0.1:${demoServer.address().port}`;

  browser = await chromium.launch({ executablePath: resolveChromiumPath(), args: ['--no-sandbox'] });

  // Part 1: Narrow-viewport checks on the built demo trading application across key routes.
  for (const vp of VIEWPORTS) {
    const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, serviceWorkers: 'block' });
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === demoOrigin) return route.continue();
      unexpected.push(`demo:${vp.name}:${route.request().url()}`);
      return route.abort();
    });
    const page = await context.newPage();
    page.on('pageerror', err => unexpected.push(`demo:${vp.name}:pageerror:${err.message}`));
    for (const [routeHash, heading] of [
      ['#/home', 'Your local workspace'],
      ['#/offers', 'Offers'],
      ['#/recovery', 'Recovery'],
      ['#/settings', 'Settings'],
    ]) {
      await page.goto(`${demoOrigin}/${routeHash}`);
      await page.getByRole('heading', { level: 1, name: heading, exact: true }).waitFor();
      await assertViewportGeometry(page, `demo:${vp.name}:${routeHash}`);
    }
    await page.goto(`${demoOrigin}/#/offers`);
    await page.getByRole('button', { name: 'Core native sample (deadlines from now)', exact: true }).click();
    await page.getByRole('heading', { level: 1, name: 'Trade review', exact: true }).waitFor();
    await assertViewportGeometry(page, `demo:${vp.name}:trade-review`);
    await context.close();
    pass(`demo composition satisfies narrow-viewport layout and focus checks at ${vp.name}`);
  }

  // Part 2: Narrow-viewport checks on the real localnet trading root (profile creation, wallet connect, offer & review modal).
  fixture = await startLocalnetFixture();
  const localnetDir = join(temporary, 'localnet');
  const localnetEvidence = await buildWeb({ delivery: 'localnet', outDir: localnetDir, localnet: fixture.buildOption });
  assert.equal(localnetEvidence.ReleaseEnabled, 0);
  const localFiles = new Map(await Promise.all(localnetEvidence.assets.map(async a => [a.path, await readFile(join(localnetDir, a.path))])));
  const localHeaders = buildLocalnetContentPolicy({
    version: 1,
    releaseId: 'local-development',
    delivery: 'header',
    relayOrigin: fixture.config.relayOrigin,
  }).headers;
  localnetServer = createServer((req, res) => {
    const path = req.url === '/' ? 'index.html' : req.url?.slice(1);
    const bytes = localFiles.get(path);
    if (!bytes) { res.writeHead(404).end(); return; }
    const type = path.endsWith('.html') ? 'text/html' : path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'application/json';
    res.writeHead(200, { ...localHeaders, 'Content-Type': type, 'Cache-Control': 'no-store' }).end(bytes);
  });
  await new Promise((done, fail) => { localnetServer.once('error', fail); localnetServer.listen(0, '127.0.0.1', done); });
  const localOrigin = `http://127.0.0.1:${localnetServer.address().port}`;

  const mountLocalParty = async (index, vp) => {
    const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, serviceWorkers: 'block' });
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === localOrigin) return route.continue();
      unexpected.push(`localnet:${vp.name}:${route.request().url()}`);
      return route.abort();
    });
    await context.routeWebSocket(url => url.href !== fixture.config.relayUrl, ws => { unexpected.push(ws.url()); ws.close(); });
    const provider = fixture.provider(index);
    await context.exposeBinding('__narrowWallet', async (_src, req) => {
      try { return { ok: true, value: await provider.request(req) }; }
      catch (err) { return { ok: false, code: typeof err?.code === 'number' ? err.code : 5000 }; }
    });
    await context.addInitScript(() => {
      const listeners = new Map();
      Object.defineProperty(window, 'ethereum', {
        value: Object.freeze({
          async request(req) {
            const reply = await window.__narrowWallet(req);
            if (!reply.ok) throw Object.assign(new Error('Fixture wallet refused.'), { code: reply.code });
            return reply.value;
          },
          on(ev, fn) { const s = listeners.get(ev) ?? new Set(); s.add(fn); listeners.set(ev, s); },
          removeListener(ev, fn) { listeners.get(ev)?.delete(fn); },
        }),
        configurable: false,
      });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    page.on('pageerror', err => unexpected.push(`localnet:${vp.name}:pageerror:${err.message}`));
    await page.goto(localOrigin);
    await page.getByRole('heading', { name: 'Your encrypted profile' }).waitFor();
    return { page, context, provider, close: () => context.close() };
  };

  for (const vp of VIEWPORTS) {
    const seller = await mountLocalParty(0, vp);
    const buyer = await mountLocalParty(1, vp);
    try {
      await assertViewportGeometry(seller.page, `localnet-locked:${vp.name}`);
      await seller.page.getByLabel('New profile passphrase', { exact: true }).fill(PASS);
      await seller.page.getByLabel('Confirm new passphrase', { exact: true }).fill(PASS);
      await seller.page.getByRole('button', { name: 'Create profile', exact: true }).click();
      await seller.page.locator('[data-private="localnet-profile"]').waitFor();
      await idle(seller);
      await assertViewportGeometry(seller.page, `localnet-unlocked:${vp.name}`);

      await buyer.page.getByLabel('New profile passphrase', { exact: true }).fill(PASS);

      await buyer.page.getByLabel('Confirm new passphrase', { exact: true }).fill(PASS);
      await buyer.page.getByRole('button', { name: 'Create profile', exact: true }).click();
      await buyer.page.locator('[data-private="localnet-profile"]').waitFor();
      await idle(buyer);

      await seller.page.getByRole('button', { name: 'Connect wallet', exact: true }).click();
      await until(async () => await seller.page.getByTestId('wallet-account').textContent() === seller.provider.state.account, 'seller wallet');
      await idle(seller);
      await buyer.page.getByRole('button', { name: 'Connect wallet', exact: true }).click();
      await until(async () => await buyer.page.getByTestId('wallet-account').textContent() === buyer.provider.state.account, 'buyer wallet');
      await idle(buyer);

      const amount = vp.width === 375 ? '11000000000000000' : '12000000000000000';
      await seller.page.getByLabel('Amount in base units', { exact: true }).fill(amount);
      await seller.page.getByRole('button', { name: 'Publish sell offer', exact: true }).click();
      await idle(seller);
      await assertViewportGeometry(seller.page, `localnet-published:${vp.name}`);

      const ad = buyer.page.locator('[data-ad-key]').filter({ hasText: `${amount} base units` });
      await ad.getByRole('button', { name: 'Request private terms', exact: true }).click();
      await until(async () => (await seller.page.locator('[data-session-key]').count()) > 0, 'seller session');
      await seller.page.locator('[data-session-key]').last().click();
      await seller.page.getByLabel('Private payment instructions', { exact: true }).fill('SYNTHETIC mobile bank details');
      await seller.page.getByRole('button', { name: 'Review terms to offer', exact: true }).click();
      await seller.page.getByRole('region', { name: 'Wallet action review' }).waitFor();
      await assertViewportGeometry(seller.page, `localnet-review:${vp.name}`);
      await acknowledgeManualRisk(seller, 'seller');
      await seller.page.getByRole('button', { name: 'Cancel review', exact: true }).click();
      await idle(seller);
    } finally {
      await seller.close();
      await buyer.close();
    }
    pass(`localnet trading root (locked, unlocked, published, active review) satisfies narrow-viewport checks at ${vp.name}`);
  }

  assert.deepEqual(unexpected, [], `unexpected network/runtime events: ${JSON.stringify(unexpected)}`);
  assert.equal(fixture.counts.sends, 0, 'narrow-viewport check sends zero transactions');
  assert.equal(fixture.counts.signatures, 0, 'cancelled narrow-viewport review signs nothing');

  console.log(JSON.stringify({
    ok: true,
    kind: 'NARROW_VIEWPORT_TRADING_PROOF',
    engine: browser.version(),
    viewports: VIEWPORTS.map(v => v.name),
    checks: checks.length,
    unexpectedEvents: unexpected.length,
    ReleaseEnabled: 0,
  }, null, 2));
} finally {
  await browser?.close();
  if (demoServer) { demoServer.closeAllConnections(); await new Promise(done => demoServer.close(done)); }
  if (localnetServer) { localnetServer.closeAllConnections(); await new Promise(done => localnetServer.close(done)); }
  await fixture?.close();
  if (temporary) await rm(temporary, { recursive: true, force: true });
}
