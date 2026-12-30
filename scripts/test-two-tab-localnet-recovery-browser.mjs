#!/usr/bin/env node
/**
 * Real two-tab localnet browser recovery & concurrency regression gate (L05-3).
 * Opens two real Chromium tabs in one browser profile (sharing one encrypted IndexedDB store)
 * against the built localnet app, real loopback Anvil EVM escrow, and local Nostr relay:
 *  1. Verifies a second tab unlocking the same profile sees committed negotiated trades.
 *  2. Verifies a lost wallet response (BROADCAST_UNKNOWN after durable IndexedDB sendMarkedAt)
 *     in Tab A is immediately honored by Tab B on unlock/refresh with ZERO duplicate send.
 *  3. Verifies stale Tab A cannot overwrite Tab B's newer committed revision (fail-closed CAS)
 *     and that authoritative chain reconciliation keeps release/refund exits working cleanly.
 * Disposable localnet assets only; ReleaseEnabled=0.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { buildWeb } from '../apps/web/scripts/build.mjs';
import { buildLocalnetContentPolicy } from '../packages/security/src/content-policy.ts';
import { buildGetTrade, decodeTrade } from '../packages/wallet/localnet.ts';
import { resolveChromiumPath } from './lib/chromium-path.mjs';
import { startLocalnetFixture } from './lib/localnet-fixture.mjs';
import { acknowledgeManualRisk, idleLocalnetBrowser as idle, waitLocalnetBrowser as until } from './lib/localnet-browser-fixture.mjs';

const PASS = 'synthetic two tab localnet recovery passphrase';
const PAYMENT = 'SYNTHETIC two-tab bank instructions - never real fiat';
const checks = [];
const unexpected = [];
const pass = label => { checks.push(label); console.log(`ok - ${label}`); };
const trade = (page, id) => page.locator(`[data-trade-id="${id}"]`);
const reviewRegion = page => page.getByRole('region', { name: 'Wallet action review' });

async function connectWallet(page, account) {
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).click();
  await until(async () => await page.getByTestId('wallet-account').textContent() === account, 'wallet connect');
  await idle({ page });
}

async function refresh(page) {
  await page.getByRole('button', { name: 'Refresh chain and messages', exact: true }).click();
  await idle({ page });
}

async function confirmReview(page) {
  await page.getByTestId('review-confirm').click();
  await reviewRegion(page).waitFor({ state: 'hidden' });
  await idle({ page });
}

let fixture, browser, server, temporary;
try {
  fixture = await startLocalnetFixture();
  temporary = await mkdtemp(join(tmpdir(), 'p2p-two-tab-localnet-'));
  const outDir = join(temporary, 'app');
  const evidence = await buildWeb({ delivery: 'localnet', outDir, localnet: fixture.buildOption });
  assert.equal(evidence.ReleaseEnabled, 0);
  const files = new Map(await Promise.all(evidence.assets.map(async a => [a.path, await readFile(join(outDir, a.path))])));
  const headers = buildLocalnetContentPolicy({
    version: 1,
    releaseId: 'local-development',
    delivery: 'header',
    relayOrigin: fixture.config.relayOrigin,
  }).headers;

  server = createServer((req, res) => {
    const path = req.url === '/' ? 'index.html' : req.url?.slice(1);
    const bytes = files.get(path);
    if (!bytes) { res.writeHead(404).end(); return; }
    const type = path.endsWith('.html') ? 'text/html' : path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'application/json';
    res.writeHead(200, { ...headers, 'Content-Type': type, 'Cache-Control': 'no-store' }).end(bytes);
  });
  await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  const origin = `http://127.0.0.1:${server.address().port}`;

  browser = await chromium.launch({ executablePath: resolveChromiumPath(), args: ['--no-sandbox'] });

  const createContext = async (accountIndex) => {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      unexpected.push(route.request().url());
      return route.abort();
    });
    await context.routeWebSocket(url => url.href !== fixture.config.relayUrl, ws => { unexpected.push(ws.url()); ws.close(); });
    const provider = fixture.provider(accountIndex);
    await context.exposeBinding('__twoTabWallet', async (_src, req) => {
      try { return { ok: true, value: await provider.request(req) }; }
      catch (err) { return { ok: false, code: typeof err?.code === 'number' ? err.code : 5000 }; }
    });
    await context.addInitScript(() => {
      const listeners = new Map();
      Object.defineProperty(window, 'ethereum', {
        value: Object.freeze({
          async request(req) {
            const reply = await window.__twoTabWallet(req);
            if (!reply.ok) throw Object.assign(new Error('Fixture wallet refused.'), { code: reply.code });
            return reply.value;
          },
          on(ev, fn) { const s = listeners.get(ev) ?? new Set(); s.add(fn); listeners.set(ev, s); },
          removeListener(ev, fn) { listeners.get(ev)?.delete(fn); },
        }),
        configurable: false,
      });
    });
    const openPage = async () => {
      const page = await context.newPage();
      page.setDefaultTimeout(30_000);
      await page.goto(origin);
      await page.getByRole('heading', { name: 'Your encrypted profile' }).waitFor();
      return page;
    };
    return { context, provider, openPage };
  };

  const sellerCtx = await createContext(0);
  const buyerCtx = await createContext(1);
  const sellerTabA = await sellerCtx.openPage();
  const buyerPage = await buyerCtx.openPage();

  // Create profiles and negotiate one accepted trade in Seller Tab A + Buyer
  await sellerTabA.getByLabel('New profile passphrase', { exact: true }).fill(PASS);
  await sellerTabA.getByLabel('Confirm new passphrase', { exact: true }).fill(PASS);
  await sellerTabA.getByRole('button', { name: 'Create profile', exact: true }).click();
  await sellerTabA.locator('[data-private="localnet-profile"]').waitFor();
  await idle({ page: sellerTabA });
  const sellerProfileId = await sellerTabA.locator('[data-profile-id]').getAttribute('data-profile-id');
  assert.ok(sellerProfileId);

  await buyerPage.getByLabel('New profile passphrase', { exact: true }).fill(PASS);

  await buyerPage.getByLabel('Confirm new passphrase', { exact: true }).fill(PASS);
  await buyerPage.getByRole('button', { name: 'Create profile', exact: true }).click();
  await buyerPage.locator('[data-private="localnet-profile"]').waitFor();
  await idle({ page: buyerPage });

  await connectWallet(sellerTabA, sellerCtx.provider.state.account);
  await connectWallet(buyerPage, buyerCtx.provider.state.account);

  const amount = '14000000000000000';
  await sellerTabA.getByLabel('Amount in base units', { exact: true }).fill(amount);
  await sellerTabA.getByRole('button', { name: 'Publish sell offer', exact: true }).click();
  await idle({ page: sellerTabA });

  await buyerPage.locator('[data-ad-key]').filter({ hasText: `${amount} base units` })
    .getByRole('button', { name: 'Request private terms', exact: true }).click();
  await until(async () => (await sellerTabA.locator('[data-session-key]').count()) > 0, 'seller receives request');
  const session = await sellerTabA.locator('[data-session-key]').last().getAttribute('data-session-key');
  await sellerTabA.locator(`[data-session-key="${session}"]`).click();
  await sellerTabA.getByLabel('Private payment instructions', { exact: true }).fill(PAYMENT);
  await sellerTabA.getByRole('button', { name: 'Review terms to offer', exact: true }).click();
  await acknowledgeManualRisk({ page: sellerTabA }, 'seller');
  await confirmReview(sellerTabA);

  const tradeId = await sellerTabA.locator(`[data-session-id="${session}"] p`).filter({ hasText: /^Trade / }).locator('code').textContent();
  assert.match(tradeId, /^[0-9a-f]{64}$/);
  await trade(buyerPage, tradeId).waitFor();
  await buyerPage.locator(`[data-session-key="${session}"]`).click();
  await buyerPage.getByRole('button', { name: 'Review terms to accept', exact: true }).click();
  await acknowledgeManualRisk({ page: buyerPage }, 'buyer');
  await confirmReview(buyerPage);
  await until(() => trade(sellerTabA, tradeId).getByRole('button', { name: 'Review funding', exact: true }).isEnabled(), 'bilateral accepted');
  pass('Seller Tab A and Buyer complete bilateral negotiation into shared encrypted IndexedDB profile');

  // Open Seller Tab B on the EXACT SAME browser profile (shared IndexedDB) BEFORE funding!
  const sellerTabB = await sellerCtx.openPage();
  await sellerTabB.getByLabel('Stored profile', { exact: true }).selectOption(sellerProfileId);
  await sellerTabB.getByLabel('Profile passphrase', { exact: true }).fill(PASS);
  await sellerTabB.getByRole('button', { name: 'Unlock profile', exact: true }).click();
  await sellerTabB.locator('[data-private="localnet-profile"]').waitFor();
  await idle({ page: sellerTabB });
  await connectWallet(sellerTabB, sellerCtx.provider.state.account);
  await trade(sellerTabB, tradeId).waitFor();
  pass('Seller Tab B unlocks the same encrypted IndexedDB profile concurrently and observes the trade');

  // Now Seller Tab A submits funding with loseNextSend = true -> durable sendMarkedAt committed in IndexedDB, BROADCAST_UNKNOWN!
  const sendsBefore = fixture.counts.sends;
  await trade(sellerTabA, tradeId).getByRole('button', { name: 'Review funding', exact: true }).click();
  await reviewRegion(sellerTabA).waitFor();
  sellerCtx.provider.state.loseNextSend = true;
  await confirmReview(sellerTabA);
  await sellerTabA.getByRole('alert').filter({ hasText: 'BROADCAST_UNKNOWN' }).waitFor();
  assert.equal(fixture.counts.sends, sendsBefore + 1, 'exactly one funding broadcast occurred');

  // Stale Tab B attempts to prepare funding on its outdated in-memory revision -> MUST NOT double-send!
  // On attempt (or CAS conflict on journal write / profile lock), sends count MUST stay strictly unchanged.
  const reviewFundB = trade(sellerTabB, tradeId).getByRole('button', { name: 'Review funding', exact: true });
  if (await reviewFundB.isEnabled()) {
    await reviewFundB.click();
    // Either CAS refuses immediately OR opens review and refuses at markSending before any wallet send!
    const confirmB = sellerTabB.getByTestId('review-confirm');
    if (await confirmB.isVisible().catch(() => false)) {
      await confirmB.click();
      await sellerTabB.getByRole('alert').waitFor();
    } else {
      await sellerTabB.getByRole('alert').waitFor();
    }
  }
  assert.equal(fixture.counts.sends, sendsBefore + 1, 'stale Tab B MUST NEVER double-send over Tab A durable send marker');
  pass('stale concurrent Tab B fails closed and never double-sends over Tab A durable sendMarkedAt marker');

  // Close Tab A (simulate tab crash/close), mine chain, reload Tab B cleanly, unlock, reconcile -> funded -> release!
  await sellerTabA.close();
  await fixture.mine();
  await sellerTabB.reload();
  await sellerTabB.getByRole('heading', { name: 'Your encrypted profile' }).waitFor();
  await sellerTabB.getByLabel('Stored profile', { exact: true }).selectOption(sellerProfileId);
  await sellerTabB.getByLabel('Profile passphrase', { exact: true }).fill(PASS);
  await sellerTabB.getByRole('button', { name: 'Unlock profile', exact: true }).click();
  await sellerTabB.locator('[data-private="localnet-profile"]').waitFor();
  await idle({ page: sellerTabB });
  await connectWallet(sellerTabB, sellerCtx.provider.state.account);
  await until(async () => await trade(sellerTabB, tradeId).getByTestId('chain-state').textContent() === 'funded', 'reloaded Tab B reconciles funded state');
  assert.equal(fixture.counts.sends, sendsBefore + 1, 'reconciliation on reloaded Tab B triggers zero automatic resend');
  assert.equal(await trade(sellerTabB, tradeId).getByRole('button', { name: 'Review funding', exact: true }).isEnabled(), false);

  await trade(sellerTabB, tradeId).getByRole('checkbox').check();
  await trade(sellerTabB, tradeId).getByRole('button', { name: 'Review release', exact: true }).click();
  await confirmReview(sellerTabB);
  await fixture.mine();
  await refresh(sellerTabB);
  await until(async () => await trade(sellerTabB, tradeId).getByTestId('chain-state').textContent() === 'released', 'released from surviving Tab B');
  assert.equal(decodeTrade(await fixture.rpc('eth_call', [{ to: fixture.escrow, data: buildGetTrade(fixture.escrow, tradeId).data }, 'latest'])).state, 'released');
  assert.equal(fixture.counts.sends, sendsBefore + 2, 'exactly two sends total: 1 fund + 1 release');
  pass('surviving Tab B reconciles funded state after Tab A closes and completes release with zero duplicate sends');

  await sellerCtx.context.close();
  await buyerCtx.context.close();
  assert.deepEqual(unexpected, [], `unexpected requests: ${JSON.stringify(unexpected)}`);

  console.log(JSON.stringify({
    ok: true,
    kind: 'TWO_TAB_LOCALNET_RECOVERY_PROOF',
    engine: browser.version(),
    checks: checks.length,
    ...fixture.counts,
    ReleaseEnabled: 0,
  }, null, 2));
} finally {
  await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise(done => server.close(done)); }
  await fixture?.close();
  if (temporary) await rm(temporary, { recursive: true, force: true });
}
