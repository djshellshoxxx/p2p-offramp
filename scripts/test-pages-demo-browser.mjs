/** Public-demo artifact acceptance under the real Pages prefix; no deployment or real-funds attestation. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromiumPath } from './lib/chromium-path.mjs';
import { buildWeb } from '../apps/web/scripts/build.mjs';
import { verifyWebArtifact } from './verify-web-artifact.mjs';

const argv = process.argv.slice(2);
if (argv.length && (argv.length !== 2 || argv[0] !== '--artifact' || !argv[1] || argv[1].startsWith('-'))) {
  throw new Error('Usage: node scripts/test-pages-demo-browser.mjs [--artifact DIRECTORY]');
}
const temporary = await mkdtemp(resolve(tmpdir(), 'p2p-pages-demo-'));
const out = argv.length ? resolve(argv[1]) : resolve(temporary, 'artifact');
const pagesPath = '/p2p-offramp/';
const checks = [], unexpected = [], assetResponses = [];
let browser, server;

function instrument() {
  const observed = { walletCalls: 0, fetchCalls: 0, xhrCalls: 0, socketCalls: 0, beaconCalls: 0, workers: [], policyViolations: [] };
  window.__pagesDemoObserved = observed;
  const denyWallet = async () => { observed.walletCalls++; throw new Error('DEMO_WALLET_MUST_NOT_BE_USED'); };
  Object.defineProperty(window, 'ethereum', { configurable: true, value: { request: denyWallet, enable: denyWallet } });
  Object.defineProperty(window, 'solana', { configurable: true, value: { connect: denyWallet, signTransaction: denyWallet, signAllTransactions: denyWallet, signMessage: denyWallet } });
  const nativeFetch = window.fetch;
  window.fetch = (...args) => { observed.fetchCalls++; return nativeFetch(...args); };
  const nativeSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) { observed.xhrCalls++; return nativeSend.apply(this, args); };
  const NativeSocket = window.WebSocket;
  window.WebSocket = class extends NativeSocket {
    constructor(...args) { observed.socketCalls++; super(...args); }
  };
  const nativeBeacon = navigator.sendBeacon.bind(navigator);
  Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: (...args) => { observed.beaconCalls++; return nativeBeacon(...args); } });
  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    constructor(url, options) { super(url, options); observed.workers.push({ url: String(url), type: options?.type }); }
  };
  document.addEventListener('securitypolicyviolation', event => observed.policyViolations.push(event.effectiveDirective));
}

async function assertBoundary(page, { simulation = false } = {}) {
  const observed = await page.evaluate(() => ({ ...window.__pagesDemoObserved,
    localEntries: localStorage.length, sessionEntries: sessionStorage.length, cookie: document.cookie }));
  for (const name of ['walletCalls', 'fetchCalls', 'xhrCalls', 'socketCalls', 'beaconCalls', 'localEntries', 'sessionEntries']) {
    assert.equal(observed[name], 0, `${name} must remain zero`);
  }
  assert.equal(observed.cookie, '');
  assert.deepEqual(observed.policyViolations, [], 'Every interaction must work under the actual meta CSP');
  assert.deepEqual(await page.evaluate(async () => typeof caches === 'undefined' ? [] : caches.keys()), []);
  if (simulation) {
    assert.deepEqual(observed.workers, [], 'The trade simulation must not start the encrypted workspace');
    assert.deepEqual(await page.evaluate(async () => (await indexedDB.databases()).map(item => item.name)), [], 'The trade simulation is memory-only');
  }
  return observed;
}

async function stage(page, name) {
  await page.getByRole('heading', { level: 2, name, exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${name} must fit the viewport`);
}

async function reset(page) {
  await page.getByRole('button', { name: 'Reset demo', exact: true }).click();
  const input = page.getByRole('textbox', { name: 'You sell (demo USDC)', exact: true });
  await input.waitFor();
  assert.equal(await input.inputValue(), '250.00');
  assert.equal(await input.evaluate(node => node === document.activeElement), true, 'Reset returns focus to the amount');
}

async function assertReceipt(page, outcome) {
  const ready = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download demo receipt', exact: true }).click();
  const download = await ready;
  assert.match(download.suggestedFilename(), /\.json$/);
  const receipt = JSON.parse(await readFile(await download.path(), 'utf8'));
  assert.equal(receipt.format, 'p2p-offramp/public-demo-receipt/v1');
  assert.equal(receipt.simulation, true);
  assert.equal(receipt.realFundsTransferred, false);
  assert.equal(receipt.networkActivity, false);
  assert.equal(receipt.outcome, outcome);
  assert.deepEqual(receipt.quote, { asset: 'demo-USDC', amount: '250.00', illustrativeRate: '1.38', fiatAmount: '345.00', currency: 'CAD' });
  assert.equal(receipt.offer.name, 'Maple');
  assert.ok(Array.isArray(receipt.events) && receipt.events.length > 0);
  assert.match(receipt.notice, /simulat|fictional|demo/i);
  return receipt;
}

try {
  // --artifact verifies and exercises the exact directory that any later publication step would use.
  // It never rebuilds, rewrites, or removes the supplied directory.
  const evidence = argv.length ? JSON.parse(await readFile(resolve(out, 'local-build-evidence.json'), 'utf8'))
    : await buildWeb({ delivery: 'pages-demo', outDir: out });
  const retainedEvidence = resolve(temporary, 'retained-evidence.json');
  await copyFile(resolve(out, 'local-build-evidence.json'), retainedEvidence);
  const identity = await verifyWebArtifact(out, retainedEvidence, { mode: 'pages-demo' });
  assert.equal(evidence.syntheticDemo, true);
  assert.equal(evidence.publicDemo, true);
  assert.equal(evidence.ReleaseEnabled, 0);
  assert.equal(evidence.signedRelease, false);
  assert.equal(evidence.releaseAcceptance, false);
  assert.equal(evidence.framingAttestation, false);
  const policy = JSON.parse(await readFile(resolve(out, 'content-policy.json'), 'utf8'));
  assert.deepEqual(policy.manifest.connectOrigins, []);
  assert.match(policy.csp, /(?:^|; )connect-src 'none'(?:;|$)/);
  const allowedPaths = new Set([...evidence.assets.map(asset => asset.path), 'local-build-evidence.json']);

  server = createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const relative = url.pathname.startsWith(pagesPath) ? url.pathname.slice(pagesPath.length) || 'index.html' : '';
    const target = resolve(out, relative);
    if (request.method !== 'GET' || !allowedPaths.has(relative) || !target.startsWith(out + sep)) {
      unexpected.push(`UNEXPECTED_SERVER_REQUEST:${request.method}:${url.pathname}`);
      response.writeHead(404); response.end(); return;
    }
    void readFile(target).then(bytes => {
      response.setHeader('Content-Type', target.endsWith('.js') ? 'text/javascript' : target.endsWith('.css') ? 'text/css' : target.endsWith('.html') ? 'text/html' : 'application/json');
      response.end(bytes);
    }, () => { unexpected.push(`MISSING_ASSET:${relative}`); response.writeHead(404); response.end(); });
  });
  server.on('upgrade', (_request, socket) => { unexpected.push('UNEXPECTED_WEBSOCKET'); socket.destroy(); });
  await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const pagesUrl = origin + pagesPath;
  browser = await chromium.launch({ executablePath: resolveChromiumPath(), args: ['--no-sandbox'] });
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true });
  context.setDefaultTimeout(15_000);
  await context.addInitScript(instrument);
  await context.route('**/*', route => {
    const request = route.request(), url = new URL(request.url());
    const relative = url.pathname.startsWith(pagesPath) ? url.pathname.slice(pagesPath.length) || 'index.html' : '';
    if (request.method() === 'GET' && url.origin === origin && !url.search && allowedPaths.has(relative)) return route.continue();
    unexpected.push(`UNEXPECTED_REQUEST:${request.method()}:${url.origin}${url.pathname}`);
    return route.abort();
  });
  await context.routeWebSocket('**/*', socket => { unexpected.push('UNEXPECTED_WEBSOCKET'); socket.close(); });
  const page = await context.newPage();
  page.on('pageerror', error => unexpected.push(`PAGE_ERROR:${error.message}`));
  page.on('dialog', dialog => { unexpected.push('UNEXPECTED_DIALOG'); void dialog.dismiss(); });
  page.on('response', response => {
    const path = new URL(response.url()).pathname;
    assetResponses.push({ path, status: response.status(), type: response.headers()['content-type'] ?? '' });
  });

  // No credentials or setup are needed to try the public demo.
  const response = await page.goto(pagesUrl);
  assert.equal(response.status(), 200);
  assert.equal(response.headers()['content-security-policy'], undefined, 'Exercise Pages-compatible meta delivery');
  const html = await response.text();
  assert.ok(html.indexOf('http-equiv="Content-Security-Policy"') >= 0);
  assert.ok(html.indexOf('http-equiv="Content-Security-Policy"') < html.search(/<(?:script|link)\b/i));
  await page.getByRole('heading', { level: 1, name: 'A trade you can try.', exact: true }).waitFor();
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `Demo must fit ${width}px`);
  }
  assert.equal(await page.locator('[tabindex]:not([tabindex="-1"]):not([tabindex="0"])').count(), 0);
  await assertBoundary(page, { simulation: true });
  checks.push('Pages prefix, CSP, memory-only startup, desktop and mobile layouts');

  for (const [name, expected] of [['Cedar', '230.00 EUR'], ['Harbor', '250.00 USD'], ['Maple', '345.00 CAD']]) {
    const choice = page.getByRole('button', { name: `Choose ${name}`, exact: true });
    await choice.click();
    assert.equal(await choice.getAttribute('aria-pressed'), 'true');
    assert.ok((await page.getByRole('complementary', { name: 'The trade preview' }).innerText()).includes(expected));
  }
  checks.push('All fictional offers update the exact illustrative quote');

  // Invalid numeric input never creates a quote or advances the trade.
  const amount = page.getByRole('textbox', { name: 'You sell (demo USDC)', exact: true });
  for (const invalid of ['', '0', '-1', '24.99', '1000.01', '25.001', '1e3', '250x']) {
    await amount.fill(invalid);
    await page.getByRole('button', { name: 'Review demo trade', exact: true }).click();
    await page.getByRole('alert').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Simulate escrow funding', exact: true }).count(), 0, `${JSON.stringify(invalid)} must not start a trade`);
  }
  checks.push('Invalid and out-of-range amounts are refused');

  // Review can be cancelled before any simulated funding.
  await amount.fill('25.00');
  await page.getByRole('button', { name: 'Review demo trade', exact: true }).click();
  await stage(page, 'Review your demo trade');
  assert.match(await page.locator('main').innerText(), /34\.50/);
  await page.getByRole('button', { name: 'Cancel demo trade', exact: true }).click();
  await stage(page, 'Demo trade cancelled');
  assert.equal(await page.getByRole('button', { name: 'Simulate escrow funding', exact: true }).count(), 0);
  await reset(page);
  checks.push('Exact quote calculation and cancellation');

  // A keyboard-started complete trade requires a separate seller receipt acknowledgement.
  await page.getByRole('button', { name: 'Review demo trade', exact: true }).focus();
  await page.keyboard.press('Enter');
  await stage(page, 'Review your demo trade');
  assert.equal(await page.getByRole('heading', { level: 2, name: 'Review your demo trade', exact: true }).evaluate(node => node === document.activeElement), true);
  assert.match(await page.locator('main').innerText(), /345\.00/);
  await page.getByRole('button', { name: 'Simulate escrow funding', exact: true }).click();
  await stage(page, 'Demo escrow funded');
  await page.getByRole('button', { name: 'Simulate buyer payment', exact: true }).click();
  await stage(page, 'Confirm the demo payment');
  const release = page.getByRole('button', { name: 'Simulate release', exact: true });
  assert.equal(await release.isDisabled(), true);
  await page.getByRole('checkbox', { name: 'I confirm the simulated payment was received', exact: true }).check();
  assert.equal(await release.isEnabled(), true);
  // Two DOM activations must leave one terminal outcome, not two transactions or a refund.
  await release.evaluate(button => { button.click(); button.click(); });
  await stage(page, 'Demo trade complete');
  assert.equal(await page.getByRole('button', { name: /^Simulate (?:release|refund|timeout|escrow funding)$/ }).count(), 0);
  const completedReceipt = await assertReceipt(page, 'completed');
  const expectedCompletedJson = JSON.stringify(completedReceipt, null, 2) + '\n';
  await page.evaluate(() => {
    window.__clipboardWrites = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { async writeText(text) { window.__clipboardWrites.push(text); } },
    });
  });
  await page.getByRole('button', { name: 'Copy fictional receipt JSON', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'Fictional demo receipt JSON copied to clipboard. It contains simulated data only.' }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.__clipboardWrites), [expectedCompletedJson]);
  assert.equal(await page.locator('#demo-receipt-json').count(), 0);

  // Rejected clipboard falls back to focused, selected read-only textarea without leaking browser error text.
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { async writeText() { throw new Error('SECRET_CLIPBOARD_PERMISSION_DENIED'); } },
    });
  });
  await page.getByRole('button', { name: 'Copy fictional receipt JSON', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'Clipboard unavailable — select and copy the fictional receipt JSON manually.' }).waitFor();
  const fallbackField = page.locator('#demo-receipt-json');
  await fallbackField.waitFor();
  assert.equal(await fallbackField.inputValue(), expectedCompletedJson);
  assert.equal(await fallbackField.evaluate(node => node.readOnly && node === document.activeElement && node.selectionStart === 0 && node.selectionEnd === node.value.length), true, 'rejected clipboard fallback focuses and selects the read-only JSON textarea');
  assert.equal((await page.locator('main').innerText()).includes('SECRET_CLIPBOARD_PERMISSION_DENIED'), false);

  // Delayed async clipboard resolution and rejection from a prior trade must not resurrect stale notices or old receipt JSON on a new trade after reset.
  for (const settleKind of ['resolve', 'reject']) {
    if (settleKind === 'reject') {
      await reset(page);
      await page.getByRole('button', { name: 'Choose Maple', exact: true }).click();
      await page.getByRole('textbox', { name: 'You sell (demo USDC)', exact: true }).fill('250.00');
      await page.getByRole('button', { name: 'Review demo trade', exact: true }).click();
      await page.getByRole('button', { name: 'Simulate escrow funding', exact: true }).click();
      await page.getByRole('button', { name: 'Simulate buyer payment', exact: true }).click();
      await page.getByRole('checkbox', { name: 'I confirm the simulated payment was received', exact: true }).check();
      await page.getByRole('button', { name: 'Simulate release', exact: true }).click();
      await stage(page, 'Demo trade complete');
    }
    await page.evaluate(() => {
      let resolve, reject;
      window.__pendingClipboard = {
        promise: new Promise((res, rej) => { resolve = res; reject = rej; }),
        resolve: () => resolve(),
        reject: () => reject(new Error('LATE_CLIPBOARD_ERROR')),
      };
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText() { return window.__pendingClipboard.promise; } },
      });
    });
    await page.getByRole('button', { name: 'Copy fictional receipt JSON', exact: true }).click();
    // Reset and complete a distinct second trade (Cedar / refunded) before the first clipboard write settles.
    await reset(page);
    await page.getByRole('button', { name: 'Choose Cedar', exact: true }).click();
    await page.getByRole('textbox', { name: 'You sell (demo USDC)', exact: true }).fill('50.00');
    await page.getByRole('button', { name: 'Review demo trade', exact: true }).click();
    await page.getByRole('button', { name: 'Simulate escrow funding', exact: true }).click();
    await page.getByRole('button', { name: 'Simulate timeout', exact: true }).click();
    await page.getByRole('button', { name: 'Simulate refund', exact: true }).click();
    await stage(page, 'Demo funds refunded');
    await page.evaluate(kind => {
      if (kind === 'resolve') window.__pendingClipboard.resolve();
      else window.__pendingClipboard.reject();
    }, settleKind);
    await page.evaluate(() => new Promise(done => setTimeout(done, 40)));
    assert.equal(await page.locator('#demo-receipt-json').count(), 0, `second trade must not display prior trade fallback JSON after stale ${settleKind}`);
    assert.equal(await page.getByRole('status').filter({ hasText: /copied to clipboard|Clipboard unavailable/i }).count(), 0, `second trade must not display prior trade copy notice after stale ${settleKind}`);
  }
  await assertBoundary(page, { simulation: true });
  checks.push('Keyboard happy path, receipt acknowledgement, duplicate activation, labelled receipt, clipboard copy/fallback and reset race guard');

  // Both an unpaid and a payment-marked trade can exercise the explicit timeout path.
  for (const afterPayment of [false, true]) {
    await page.setViewportSize({ width: afterPayment ? 320 : 390, height: 844 });
    await reset(page);
    await page.getByRole('button', { name: 'Review demo trade', exact: true }).click();
    await page.getByRole('button', { name: 'Simulate escrow funding', exact: true }).click();
    await stage(page, 'Demo escrow funded');
    if (afterPayment) {
      await page.getByRole('button', { name: 'Simulate buyer payment', exact: true }).click();
      await stage(page, 'Confirm the demo payment');
    }
    await page.getByRole('button', { name: 'Simulate timeout', exact: true }).click();
    await stage(page, 'Demo deadline reached');
    assert.equal(await page.getByRole('button', { name: 'Simulate release', exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Simulate refund', exact: true }).click();
    await stage(page, 'Demo funds refunded');
    const refundedReceipt = await assertReceipt(page, 'refunded');
    if (afterPayment) {
      // Unavailable clipboard API (undefined) falls back cleanly to focused, selected read-only textarea and clears on reset.
      const expectedRefundJson = JSON.stringify(refundedReceipt, null, 2) + '\n';
      await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined }); });
      await page.getByRole('button', { name: 'Copy fictional receipt JSON', exact: true }).click();
      await page.getByRole('status').filter({ hasText: 'Clipboard unavailable — select and copy the fictional receipt JSON manually.' }).waitFor();
      const refundField = page.locator('#demo-receipt-json');
      await refundField.waitFor();
      assert.equal(await refundField.inputValue(), expectedRefundJson);
      assert.equal(await refundField.evaluate(node => node.readOnly && node === document.activeElement && node.selectionStart === 0 && node.selectionEnd === node.value.length), true, 'unavailable clipboard fallback focuses and selects the read-only JSON textarea');
    }
  }
  await assertBoundary(page, { simulation: true });
  checks.push('Unpaid and payment-marked timeout/refund paths and unavailable clipboard fallback');
  await page.reload();
  await amount.waitFor();
  assert.equal(await amount.inputValue(), '250.00');
  assert.equal(await page.getByRole('heading', { name: 'Demo funds refunded', exact: true }).count(), 0);
  await assertBoundary(page, { simulation: true });
  checks.push('Reload discards all simulated trade state');

  // The same public artifact exposes the existing real encrypted workspace without losing it on hash navigation.
  await page.getByRole('link', { name: 'Local workspace', exact: true }).click();
  await page.getByRole('heading', { level: 1, name: 'Your local workspace', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Create new profile', exact: true }).click();
  const passphrase = 'public demo browser acceptance disposable passphrase';
  await page.getByLabel('New passphrase', { exact: true }).fill(passphrase);
  await page.getByLabel('Confirm new passphrase', { exact: true }).fill(passphrase);
  await page.getByLabel(/no passphrase reset/).check();
  await page.getByRole('button', { name: 'Create encrypted profile', exact: true }).click();
  await page.getByText('Vault unlocked', { exact: true }).waitFor();
  const profileId = /Profile ([0-9a-f]{32}) was created/.exec(await page.getByRole('status').filter({ hasText: 'was created and unlocked' }).innerText())?.[1];
  assert.ok(profileId);
  await page.getByRole('link', { name: 'Offers', exact: true }).click();
  await page.getByRole('button', { name: 'Core native sample (deadlines from now)', exact: true }).click();
  await page.waitForURL(/#\/trade\/[A-Za-z0-9_-]{22}$/);
  await page.getByRole('heading', { level: 1, name: 'Trade review', exact: true }).waitFor();
  assert.match(await page.locator('main').innerText(), /0\.25 native/);
  assert.match(await page.locator('main').innerText(), /123\.45 EUR/);
  assert.match(await page.locator('main').innerText(), /Preview only\. Trading is disabled/);
  await page.getByRole('button', { name: 'Save to profile', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'Saved in the open profile.' }).waitFor();
  const beforeReload = await assertBoundary(page);
  assert.equal(beforeReload.workers.length, 1, 'One workspace instance must survive all in-app hash navigation');
  assert.equal(beforeReload.workers[0].type, 'module');
  assert.ok(beforeReload.workers[0].url.startsWith(pagesUrl + 'assets/vault.worker-'));
  await page.reload();
  await page.getByRole('heading', { name: 'Review not in this session', exact: true }).waitFor();
  await page.getByRole('link', { name: 'Home', exact: true }).click();
  await page.getByRole('button', { name: 'Unlock existing profile', exact: true }).click();
  await page.getByLabel('Profile ID', { exact: true }).fill(profileId);
  await page.getByLabel('Passphrase', { exact: true }).fill(passphrase);
  await page.getByRole('button', { name: 'Unlock local vault', exact: true }).click();
  await page.getByText('Vault unlocked', { exact: true }).waitFor();
  await page.getByRole('link', { name: 'Offers', exact: true }).click();
  await page.getByRole('button', { name: 'Load saved reviews', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'Saved reviews loaded and checked again.' }).waitFor();
  assert.equal(await page.locator('.session-list li').count(), 1);
  await page.locator('.session-list a').filter({ hasText: /^Order c3c3/ }).click();
  await page.getByRole('heading', { level: 1, name: 'Trade review', exact: true }).waitFor();
  assert.match(await page.locator('main').innerText(), /123\.45 EUR/);
  checks.push('Actual encrypted profile, current sample validation, save, reload, unlock and revalidation');

  for (const [route, title] of [['recovery', 'Recovery'], ['settings', 'Settings'], ['offers', 'Offers']]) {
    await page.goto(pagesUrl + '#/' + route);
    await page.reload();
    await page.getByRole('heading', { level: 1, name: title, exact: true }).waitFor();
    await assertBoundary(page);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${route} fits phone viewport`);
  }
  await page.getByRole('link', { name: /Back to interactive demo$/ }).click();
  await page.getByRole('heading', { level: 1, name: 'A trade you can try.', exact: true }).waitFor();
  checks.push('Deep hash reload, recovery/settings, mobile workspace and return navigation');

  await assertBoundary(page);
  assert.deepEqual(unexpected, []);
  assert.ok(assetResponses.some(item => /vault\.worker-.*\.js$/.test(item.path)), 'Native Worker asset loaded under the project prefix');
  for (const response of assetResponses) {
    assert.equal(response.status, 200, response.path);
    if (response.path.endsWith('.js')) assert.match(response.type, /^(?:text|application)\/javascript\b/, response.path);
    if (response.path.endsWith('.css')) assert.match(response.type, /^text\/css\b/, response.path);
  }
  assert.deepEqual(await verifyWebArtifact(out, retainedEvidence, { mode: 'pages-demo' }), identity, 'Browser acceptance leaves every uploaded byte unchanged');
  await context.close();
  console.log(JSON.stringify({ fixture: 'public-pages-demo-local-chromium', ok: true, browser: browser.version(), publicDemo: true,
    prebuiltArtifact: argv.length !== 0, referenceSha256: identity.referenceSha256, prefix: pagesPath, checks,
    observedAssetResponses: assetResponses.length, walletCalls: 0, applicationNetworkCalls: 0,
    unexpectedRequests: 0, actualEncryptedWorkspace: true, realFundsTransferred: false, ReleaseEnabled: 0,
    deploymentAcceptance: false, framingAttestation: false, physicalDeviceAcceptance: false, releaseAcceptance: false }));
} finally {
  await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise(done => server.close(done)); }
  await rm(temporary, { recursive: true, force: true });
}
