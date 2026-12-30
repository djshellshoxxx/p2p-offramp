#!/usr/bin/env node
/** Built-app browser qualification with separate IndexedDB profiles, real loopback escrow/relay and external fixture wallets. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { buildWeb } from '../apps/web/scripts/build.mjs';
import { buildLocalnetContentPolicy } from '../packages/security/src/content-policy.ts';
import { openEnvelope, disposeMaterial } from '../packages/storage/src/vault-crypto.ts';
import { decodeIntentPayload } from '../packages/schemas/index.ts';
import { buildGetTrade, decodeTrade } from '../packages/wallet/localnet.ts';
import { resolveChromiumPath } from './lib/chromium-path.mjs';
import { startLocalnetFixture } from './lib/localnet-fixture.mjs';
import { assertLocalnetSendMarked } from './lib/localnet-send-evidence.mjs';
import { acknowledgeManualRisk } from './lib/localnet-browser-fixture.mjs';
import { verifyLocalBackup } from './lib/verify-local-backup-browser.mjs';

const PASS = 'public synthetic localnet browser profile passphrase';
const RESTORED_PASS = 'public synthetic restored localnet browser passphrase';
const PAYMENT = 'SYNTHETIC bank instructions <img src="https://private.invalid/terms" onerror="globalThis.localnetInjected=true">';
const MESSAGE = 'SYNTHETIC encrypted message: bank payment claimed, never independently confirmed.';
const checks = [], unexpected = [], pages = new Set();
const pass = label => { checks.push(label); console.log(`ok - ${label}`); };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let fixture, browser, server, temporary, origin, markers = 0;
async function until(check, label, timeout = 30_000) {
  const started = Date.now();
  while (!await check()) { if (Date.now() - started >= timeout) throw new Error(`Timed out: ${label}`); await pause(50); }
}
const profileId = page => page.locator('[data-profile-id]').getAttribute('data-profile-id');
const trade = (page, id) => page.locator(`[data-trade-id="${id}"]`);
const state = async (page, id, expected) => until(async () => await trade(page, id).getByTestId('chain-state').textContent() === expected, `chain state ${expected}`);
async function encryptedRow(page, id) {
  return page.evaluate(profile => new Promise((resolve, reject) => {
    const open = indexedDB.open('p2p-offramp-vault', 1);
    open.onerror = () => reject(new Error('Fixture could not inspect encrypted profile.'));
    open.onsuccess = () => {
      const db = open.result, tx = db.transaction('vaults', 'readonly'), request = tx.objectStore('vaults').get(profile);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(new Error('Fixture encrypted profile read failed.'));
      tx.oncomplete = () => db.close(); tx.onabort = () => db.close();
    };
  }), id);
}
async function party(index, passphrase = PASS, discoverAs = null) {
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true });
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    unexpected.push(route.request().url()); return route.abort();
  });
  await context.routeWebSocket(url => url.href !== fixture.config.relayUrl, socket => { unexpected.push(socket.url()); socket.close(); });
  let page;
  const preview = {};
  const provider = fixture.provider(index, { beforeSend: async request => {
    assert.deepEqual(request, preview.reviewed, 'the exact transaction shown in the fee estimate reaches the wallet');
    const id = await profileId(page), row = await encryptedRow(page, id);
    const opened = await openEnvelope(row, passphrase, crypto);
    try {
      const records = opened.snapshot.records.filter(record => record.kind === 'journal').map(record => decodeIntentPayload(record.payload));
      const marked = assertLocalnetSendMarked(records, request, id); markers++;
      for (const secretText of [PAYMENT, MESSAGE, marked.preparedRequest]) assert.equal(JSON.stringify(row).includes(secretText), false);
    } finally { disposeMaterial(opened.material); }
  } });
  await context.exposeBinding('__localnetFixtureRequest', async (_source, request) => {
    try {
      const value = await provider.request(request);
      if (request.method === 'eth_estimateGas') preview.quote = { transaction: request.params[0], gas: value };
      if (request.method === 'eth_gasPrice' && preview.quote) preview.quote.price = value;
      return { ok: true, value };
    } catch (error) { return { ok: false, code: typeof error?.code === 'number' ? error.code : 5000 }; }
  });
  await context.addInitScript(role => {
    if (location.pathname === '/index.html') return; // Reload the same profile without a wallet extension.
    const listeners = new Map();
    const wallet = Object.freeze({
      async request(request) {
        const reply = await window.__localnetFixtureRequest(request);
        if (!reply.ok) throw Object.assign(new Error('External fixture wallet refused.'), { code: reply.code });
        return reply.value;
      },
      on(event, listener) { const set = listeners.get(event) ?? new Set(); set.add(listener); listeners.set(event, set); },
      removeListener(event, listener) { listeners.get(event)?.delete(listener); },
    });
    const stats = { discoveries: 0, otherCalls: 0, blockedIcons: 0 };
    Object.defineProperty(window, '__localnetDiscovery', { value: stats });
    if (!role) Object.defineProperty(window, 'ethereum', { value: wallet, configurable: false });
    const other = Object.freeze({
      async request() { stats.otherCalls++; throw Error('Unselected fixture wallet'); },
      on() { stats.otherCalls++; }, removeListener() { stats.otherCalls++; },
    });
    const icon = 'https://icons.invalid/untrusted-wallet.svg';
    document.addEventListener('securitypolicyviolation', event => {
      // Exact parsed origin: an unparsable value (such as `inline`) is not a match.
      let blockedOrigin = null;
      try { blockedOrigin = new URL(event.blockedURI).origin; } catch { /* not a URL */ }
      if (blockedOrigin === new URL(icon).origin) stats.blockedIcons++;
    });
    window.addEventListener('eip6963:requestProvider', () => {
      stats.discoveries++;
      if (!role) return;
      const announce = (provider, uuid, name, rdns) => {
        const info = Object.freeze({ uuid, name, rdns, icon });
        window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) }));
      };
      announce(other, '11111111-1111-4111-8111-111111111111', 'Fixture other', 'invalid.fixture.other');
      for (let i = 0; i < 2; i++) announce(wallet, '22222222-2222-4222-8222-222222222222', 'Fixture ' + role, 'invalid.fixture.' + role);
    });
  }, discoverAs);
  page = await context.newPage(); pages.add(page); page.setDefaultTimeout(30_000);
  await page.goto(origin);
  if (discoverAs) await page.getByRole('button', { name: 'Find wallets', exact: true }).waitFor();
  else await page.getByRole('heading', { name: 'Your encrypted profile' }).waitFor();
  await assertDiscovery(page, 0);
  assert.equal(provider.calls.length, 0, 'startup never requests wallet data');
  const owner = { page, context, provider, passphrase, preview, close: async () => { pages.delete(page); await context.close(); } };
  if (discoverAs) await selectTestWallet(owner, discoverAs);
  return owner;
}
async function assertDiscovery(page, discoveries) {
  assert.deepEqual(await page.evaluate(() => window.__localnetDiscovery), { discoveries, otherCalls: 0, blockedIcons: 0 });
  assert.deepEqual(unexpected, []);
}
async function selectTestWallet({ page, provider }, role) {
  const before = { ...fixture.counts };
  assert.equal(await page.evaluate(() => 'ethereum' in window), false);
  assert.equal(await profileId(page), '');
  assert.equal(await page.locator('input[type=password]').count(), 0);
  const picker = page.getByRole('region', { name: 'Choose a local wallet' });
  await picker.getByRole('button', { name: 'Find wallets', exact: true }).click();
  const choose = picker.getByRole('button', { name: 'Use Fixture ' + role, exact: true });
  await choose.waitFor();
  assert.equal(await choose.count(), 1, 'duplicate announcements yield one wallet choice');
  assert.equal(await picker.getByRole('button', { name: 'Use Fixture other', exact: true }).count(), 1);
  assert.match(await picker.innerText(), /unverified/i);
  assert.ok((await picker.getByRole('listitem').filter({ hasText: 'invalid.fixture.' + role }).innerText()).includes('Fixture ' + role));
  assert.equal((await page.content()).includes('icons.invalid'), false);
  await assertDiscovery(page, 1);
  assert.equal(provider.calls.length, 0, 'discovery never requests wallet data');
  assert.equal(await page.locator('input[type=password]').count(), 0);
  await choose.click();
  await page.getByRole('heading', { name: 'Your encrypted profile' }).waitFor();
  assert.equal(await profileId(page), '');
  await assertDiscovery(page, 1);
  assert.equal(provider.calls.length, 0, 'choosing a provider neither connects nor reads accounts');
  assert.deepEqual(fixture.counts, before);
}
async function createProfile(owner) {
  await owner.page.getByLabel('New profile passphrase', { exact: true }).fill(owner.passphrase);
  await owner.page.getByLabel('Confirm new passphrase', { exact: true }).fill(owner.passphrase);
  await owner.page.getByRole('button', { name: 'Create profile', exact: true }).click();
  await owner.page.locator('[data-private="localnet-profile"]').waitFor();
}
async function connect(owner) {
  await idle(owner);
  await owner.page.getByRole('button', { name: 'Connect wallet', exact: true }).click();
  await until(async () => await owner.page.getByTestId('wallet-account').textContent() === owner.provider.state.account, 'external wallet connection');
  await idle(owner);
}
async function idle(owner) {
  await until(() => owner.page.getByRole('button', { name: 'Connect wallet', exact: true }).isEnabled(), 'localnet command completion');
}
async function refresh(owner) {
  await owner.page.getByRole('button', { name: 'Refresh chain and messages', exact: true }).click();
  await idle(owner);
}
async function confirm(owner) {
  await owner.page.getByTestId('review-confirm').click();
  await owner.page.getByRole('region', { name: 'Wallet action review' }).waitFor({ state: 'hidden' });
  // Review authority is consumed before signing/submission settles; wait for the UI operation too.
  await idle(owner);
}
const reviewFields = owner => owner.page.getByRole('region', { name: 'Wallet action review' }).locator('dt')
  .evaluateAll(labels => Object.fromEntries(labels.map(label => [label.textContent, label.nextElementSibling.textContent])));
async function assertOffchainReview(owner) {
  const fields = await reviewFields(owner);
  assert.match(fields.Action, /^(offer|accept)$/);
  for (const label of ['Transaction nonce', 'Native value (wei)', 'Estimated gas units', 'Gas price (wei per gas)',
    'Estimated network fee (wei)', 'Estimated native debit (wei)', 'Network fee']) {
    assert.equal(Object.hasOwn(fields, label), false, 'offchain signatures do not show a transaction fee estimate');
  }
}
async function endAndRetake(seller, buyer, session, request, rejectedId = null) {
  const before = { ...fixture.counts }, actor = rejectedId ? buyer : seller;
  const selected = actor.page.locator(`[data-session-id="${session}"]`);
  await selected.getByText('End this negotiation', { exact: true }).click();
  await selected.getByRole('button', { name: rejectedId ? 'Reject these terms' : 'Cancel negotiation', exact: true }).click();
  for (const owner of [seller, buyer]) {
    await owner.page.locator(`[data-session-key="${session}"]`).filter({ hasText: rejectedId ? '· rejected ·' : '· cancelled ·' }).waitFor();
    await idle(owner);
    if (rejectedId) await trade(owner.page, rejectedId).getByText('withdrawn', { exact: true }).waitFor();
  }
  await request.click();
  let replacement;
  for (const owner of [seller, buyer]) {
    const fresh = owner.page.locator('[data-session-key]').filter({ hasText: '· taken ·' });
    await fresh.waitFor();
    const id = await fresh.getAttribute('data-session-key');
    assert.ok(id && id !== session, 'a fresh request has a distinct session ID');
    replacement ??= id;
    assert.equal(id, replacement, 'both parties see the same request');
    assert.equal(await owner.page.locator(`[data-session-key="${session}"]`).count(), 0);
    assert.equal(await fresh.getAttribute('aria-pressed'), 'false', 'a repeated request does not inherit the old selection');
  }
  assert.deepEqual(fixture.counts, before, 'ending and requesting terms again never reconnect, sign or send');
  return replacement;
}
async function offerTerms(seller, buyer, session, revise) {
  const before = fixture.counts.signatures;
  await seller.page.locator(`[data-session-key="${session}"]`).click();
  const instructions = seller.page.getByLabel('Private payment instructions', { exact: true });
  assert.equal(await instructions.inputValue(), '', 'a different negotiation must never inherit private payment details');
  await instructions.fill(PAYMENT);
  const offerButton = seller.page.getByRole('button', { name: 'Review terms to offer', exact: true });
  await offerButton.click();
  await seller.page.getByRole('region', { name: 'Wallet action review' }).waitFor();
  await assertOffchainReview(seller);
  await acknowledgeManualRisk(seller, 'seller');
  if (revise) {
    assert.equal(await instructions.isEnabled(), false, 'cancel review before changing the agreed details');
    await seller.page.getByRole('button', { name: 'Cancel review', exact: true }).click();
    await idle(seller);
    assert.equal(fixture.counts.signatures, before, 'declining a checked review opens no wallet');
    await instructions.fill(PAYMENT + ' revised');
    await offerButton.click();
    await acknowledgeManualRisk(seller, 'seller');
    await assertOffchainReview(seller);
    assert.ok((await seller.page.getByRole('region', { name: 'Wallet action review' }).innerText()).includes(PAYMENT + ' revised'));
  }
  assert.equal(fixture.counts.signatures, before, 'review preparation does not open a signing prompt');
  assert.equal(await seller.page.locator('[data-private] img').count(), 0, 'hostile payment text stays text');
  await confirm(seller);
  const id = await seller.page.locator(`[data-session-id="${session}"] p`).filter({ hasText: /^Trade / }).locator('code').textContent();
  assert.match(id, /^[0-9a-f]{64}$/);
  await trade(buyer.page, id).waitFor();
  await buyer.page.locator(`[data-session-key="${session}"]`).click();
  return id;
}
async function negotiate(seller, buyer, amount) {
  const known = await seller.page.locator('[data-session-key]').evaluateAll(items => items.map(item => item.getAttribute('data-session-key')));
  await seller.page.getByLabel('Amount in base units', { exact: true }).fill(amount);
  await seller.page.getByRole('button', { name: 'Publish sell offer', exact: true }).click();
  const offer = buyer.page.locator('[data-ad-key]').filter({ hasText: `${amount} base units` });
  const request = offer.getByRole('button', { name: 'Request private terms', exact: true });
  await request.click();
  await until(async () => (await seller.page.locator('[data-session-key]').evaluateAll(items => items.map(item => item.getAttribute('data-session-key')))).some(id => !known.includes(id)), 'new private seller negotiation');
  let session = (await seller.page.locator('[data-session-key]').evaluateAll(items => items.map(item => item.getAttribute('data-session-key')))).find(id => !known.includes(id));
  let rejectedId;
  if (known.length === 0) {
    await seller.page.locator(`[data-session-key="${session}"]`).click();
    session = await endAndRetake(seller, buyer, session, request);
    rejectedId = await offerTerms(seller, buyer, session, false);
    session = await endAndRetake(seller, buyer, session, request, rejectedId);
  }
  const before = fixture.counts.signatures, id = await offerTerms(seller, buyer, session, known.length === 0);
  await buyer.page.getByRole('button', { name: 'Review terms to accept', exact: true }).click();
  await acknowledgeManualRisk(buyer, 'buyer');
  await assertOffchainReview(buyer);
  assert.equal(fixture.counts.signatures, before + 2, 'risk consent alone cannot authorize signatures');
  await confirm(buyer);
  await until(async () => await trade(seller.page, id).getByRole('button', { name: 'Review funding', exact: true }).isEnabled(), 'both wallet-to-messaging acceptances');
  assert.equal(fixture.counts.signatures, before + 4);
  if (rejectedId) {
    assert.notEqual(id, rejectedId);
    for (const owner of [seller, buyer]) await trade(owner.page, rejectedId).getByText('withdrawn', { exact: true }).waitFor();
    assert.equal(await trade(seller.page, rejectedId).getByRole('button', { name: 'Review funding', exact: true }).isEnabled(), false);
    pass('seller cancellation and buyer rejection permit fresh terms on the same offer while rejected terms remain blocked');
    const beforeWithdrawal = { ...fixture.counts };
    assert.equal(await offer.getByRole('button', { name: 'Withdraw offer', exact: true }).count(), 0);
    const listing = seller.page.locator('[data-ad-key]').filter({ hasText: `${amount} base units` });
    assert.equal(await listing.getAttribute('data-ad-key'), await offer.getAttribute('data-ad-key'));
    await listing.getByRole('button', { name: 'Withdraw offer', exact: true }).click();
    await seller.page.getByRole('status').filter({ hasText: 'The relay accepted the withdrawal request.' }).waitFor();
    await listing.waitFor({ state: 'detached' });
    await offer.waitFor({ state: 'detached' });
    assert.deepEqual(fixture.counts, beforeWithdrawal);
    assert.equal(await trade(seller.page, id).getByRole('button', { name: 'Review funding', exact: true }).isEnabled(), true);
    pass('only the maker can withdraw a public offer, both peers remove it and accepted terms stay fundable without another wallet prompt');
  }
  assert.equal(await buyer.page.evaluate(() => globalThis.localnetInjected ?? false), false);
  return id;
}
async function prepare(owner, id, action) {
  const before = { ...fixture.counts };
  owner.preview.quote = null; owner.preview.reviewed = null;
  await trade(owner.page, id).getByRole('button', { name: `Review ${action}`, exact: true }).click();
  await owner.page.getByRole('region', { name: 'Wallet action review' }).waitFor();
  assert.deepEqual(fixture.counts, before, 'transaction preparation does not connect, sign or send');
  const fields = await reviewFields(owner);
  assert.ok(owner.preview.quote, 'each transaction review obtains a fresh estimate');
  const { transaction, gas, price } = owner.preview.quote;
  const fee = BigInt(gas) * BigInt(price), value = BigInt(transaction.value);
  assert.ok(BigInt(gas) > 0n);
  assert.equal(transaction.from, owner.provider.state.account);
  assert.equal(transaction.to, fixture.escrow);
  assert.equal(transaction.chainId, owner.provider.state.chainId);
  assert.equal(value, action === 'funding' ? BigInt(fields['Crypto base units']) : 0n);
  assert.equal(fields['Transaction nonce'], BigInt(transaction.nonce).toString());
  assert.equal(fields['Native value (wei)'], value.toString());
  assert.equal(fields['Estimated gas units'], BigInt(gas).toString());
  assert.equal(fields['Gas price (wei per gas)'], BigInt(price).toString());
  assert.equal(fields['Estimated network fee (wei)'], fee.toString());
  assert.equal(fields['Estimated native debit (wei)'], (value + fee).toString());
  assert.match(fields['Network fee'], /wallet/i);
  owner.preview.reviewed = transaction;
}

try {
  fixture = await startLocalnetFixture();
  temporary = await mkdtemp(join(tmpdir(), 'p2p-localnet-browser-'));
  const outDir = join(temporary, 'app'), evidence = await buildWeb({ delivery: 'localnet', outDir, localnet: fixture.buildOption });
  assert.equal(evidence.ReleaseEnabled, 0);
  const files = new Map(await Promise.all(evidence.assets.map(async asset => [asset.path, await readFile(join(outDir, asset.path))])));
  const headers = buildLocalnetContentPolicy({ version: 1, releaseId: 'local-development', delivery: 'header', relayOrigin: fixture.config.relayOrigin }).headers;
  server = createServer((request, response) => {
    const path = request.url === '/' ? 'index.html' : request.url?.slice(1), bytes = files.get(path);
    if (!bytes) { response.writeHead(404).end(); return; }
    const type = path.endsWith('.html') ? 'text/html' : path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'application/json';
    response.writeHead(200, { ...headers, 'Content-Type': type, 'Cache-Control': 'no-store' }).end(bytes);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: resolveChromiumPath(), args: ['--no-sandbox'] });
  const seller = await party(0), buyer = await party(1, PASS, 'buyer');
  await createProfile(seller); await createProfile(buyer);
  assert.notEqual(await profileId(seller.page), await profileId(buyer.page));
  await seller.page.evaluate(() => localStorage.setItem('localnet-isolation', 'seller'));
  assert.equal(await buyer.page.evaluate(() => localStorage.getItem('localnet-isolation')), null);
  assert.equal(fixture.counts.connects, 0); assert.equal(fixture.counts.signatures, 0); assert.equal(fixture.counts.sends, 0);
  seller.provider.state.chainId = '0x1'; await seller.page.getByRole('button', { name: 'Connect wallet', exact: true }).click();
  await seller.page.getByRole('alert').waitFor(); assert.equal(await seller.page.getByTestId('wallet-account').textContent(), 'not connected');
  seller.provider.state.chainId = '0x7a69'; await connect(seller);
  await assertDiscovery(seller.page, 0); await assertDiscovery(buyer.page, 1);
  assert.equal(buyer.provider.calls.length, 0, 'opening the buyer profile does not contact the selected wallet');
  await connect(buyer);
  assert.equal(buyer.provider.calls.filter(call => call.method === 'eth_requestAccounts').length, 1);
  await assertDiscovery(buyer.page, 1);
  pass('explicit discovery deduplicates unverified wallet choices, ignores remote icons and waits for Connect wallet before requesting accounts');
  pass('built application creates isolated encrypted profiles, performs no automatic wallet action, and refuses a wrong-chain wallet');
  const first = await negotiate(seller, buyer, '10000000000000000');
  assert.equal(fixture.counts.sends, 0);
  pass('buyer and seller negotiate exact private terms through real encrypted relay traffic and four separately reviewed wallet signatures');
  await trade(buyer.page, first).getByLabel('Message to peer', { exact: true }).fill(MESSAGE);
  await trade(buyer.page, first).getByRole('button', { name: 'Send encrypted message', exact: true }).click();
  await until(async () => (await trade(seller.page, first).getByRole('list', { name: 'Trade messages' }).textContent()).includes(MESSAGE), 'encrypted peer chat');
  assert.equal(fixture.counts.sends, 0);
  await prepare(seller, first, 'funding');
  await seller.page.getByRole('button', { name: 'Cancel review', exact: true }).click();
  assert.equal(fixture.counts.sends, 0); await prepare(seller, first, 'funding'); await confirm(seller);
  await fixture.mine(); await refresh(seller); await refresh(buyer); await state(seller.page, first, 'funded'); await state(buyer.page, first, 'funded');
  const beforePaymentCheck = { ...fixture.counts }, purchase = trade(buyer.page, first);
  const instructions = purchase.getByTestId('payment-instructions');
  const assertPaymentView = async visible => {
    assert.equal(await instructions.count(), visible ? 1 : 0);
    const text = await purchase.textContent();
    assert.equal(text.includes(PAYMENT), visible);
    assert.doesNotMatch(text, /Pay the exact agreed amount|Buyer: send money only/);
    if (visible) {
      assert.match(text, /Simulation only\. Never send real money\./);
      assert.equal(await instructions.textContent(), PAYMENT + ' revised');
      assert.equal(await instructions.locator('img').count(), 0);
    }
  };
  await assertPaymentView(false);
  await purchase.getByRole('button', { name: 'Check escrow for simulated payment', exact: true }).click();
  await instructions.waitFor();
  await assertPaymentView(true);
  await refresh(buyer);
  await instructions.waitFor({ state: 'detached' });
  await assertPaymentView(false);
  assert.deepEqual(fixture.counts, beforePaymentCheck);
  pass('buyer payment instructions require a fresh escrow check and disappear on refresh without wallet prompts');
  assert.equal(await trade(seller.page, first).getByRole('button', { name: 'Review release', exact: true }).isEnabled(), false);
  await trade(seller.page, first).getByRole('checkbox').check(); await prepare(seller, first, 'release'); await confirm(seller);
  await fixture.mine(); await refresh(seller); await state(seller.page, first, 'released');
  const panel = trade(seller.page, first).getByRole('region', { name: 'Settlement receipt' });
  await panel.getByRole('button', { name: 'Check finalized receipt' }).click();
  const receipt = panel.getByTestId('settlement-receipt');
  await receipt.waitFor();
  assert.match(await receipt.textContent(), /Execution gas fee[1-9][0-9]* wei paid by/);
  assert.equal(fixture.counts.sends, 2, 'receipt inspection grants no send');

  assert.equal(decodeTrade(await fixture.rpc('eth_call', [{ to: fixture.escrow, data: buildGetTrade(fixture.escrow, first).data }, 'latest'])).state, 'released');
  pass('explicit funding and bank-receipt release reach the real escrow; cancelled review and chat alone send nothing');

  const second = await negotiate(seller, buyer, '20000000000000000');
  const resumedTrade = await negotiate(seller, buyer, '30000000000000000');
  await prepare(seller, second, 'funding'); seller.provider.state.loseNextSend = true; await confirm(seller);
  await seller.page.getByRole('alert').filter({ hasText: 'BROADCAST_UNKNOWN' }).waitFor();
  assert.ok((await trade(seller.page, second).textContent()).includes('broadcast-unknown'));
  const oldId = await profileId(seller.page), beforeRestore = fixture.counts.sends, signaturesBeforeRestore = fixture.counts.signatures;
  const [download] = await Promise.all([seller.page.waitForEvent('download'), seller.page.getByRole('button', { name: 'Download unchecked encrypted backup', exact: true }).click()]);
  const backup = await readFile(await download.path());
  for (const privateText of [PAYMENT, MESSAGE]) assert.equal(backup.toString().includes(privateText), false);
  const sourceRow = await encryptedRow(seller.page, oldId), beforeCheck = { ...fixture.counts };
  await verifyLocalBackup(seller.page, sourceRow, backup, PASS);
  assert.deepEqual(await encryptedRow(seller.page, oldId), sourceRow);
  assert.deepEqual(fixture.counts, beforeCheck);
  pass('an encrypted backup with an unresolved send authenticates at the saved revision with no wallet activity or profile mutation');
  await seller.close(); await fixture.mine();
  const restored = await party(0, RESTORED_PASS, 'seller');
  await restored.page.getByText('Restore an encrypted backup', { exact: true }).click();
  await restored.page.getByLabel('Encrypted backup file', { exact: true }).setInputFiles({ name: 'profile.backup.json', mimeType: 'application/json', buffer: backup });
  await restored.page.getByLabel('Backup source passphrase', { exact: true }).fill(PASS);
  await restored.page.getByLabel('Restored profile passphrase', { exact: true }).fill(RESTORED_PASS);
  await restored.page.getByRole('button', { name: 'Restore to a fresh profile', exact: true }).click();
  await restored.page.locator('[data-private="localnet-profile"]').waitFor();
  assert.notEqual(await profileId(restored.page), oldId); assert.equal(fixture.counts.sends, beforeRestore);
  await connect(restored); await state(restored.page, second, 'funded'); assert.equal(fixture.counts.sends, beforeRestore);
  assert.equal(await trade(restored.page, second).getByRole('button', { name: 'Review funding', exact: true }).isEnabled(), false);
  assert.ok((await trade(restored.page, first).getByRole('list', { name: 'Trade messages' }).textContent()).includes(MESSAGE));
  pass('unknown broadcast survives encrypted backup into an independent fresh-key profile and reconciles without a resend; prior encrypted chat survives');
  await state(restored.page, resumedTrade, 'absent');
  assert.equal(await trade(restored.page, resumedTrade).getByRole('button', { name: 'Review funding', exact: true }).isEnabled(), false);
  await trade(restored.page, resumedTrade).getByRole('button', { name: 'Recheck and resume saved trade', exact: true }).click(); await idle(restored);
  assert.equal(fixture.counts.sends, beforeRestore); assert.equal(fixture.counts.signatures, signaturesBeforeRestore);
  assert.equal(await trade(restored.page, resumedTrade).getByRole('button', { name: 'Review funding', exact: true }).isEnabled(), true);
  await prepare(restored, resumedTrade, 'funding');
  await restored.page.getByRole('button', { name: 'Cancel review', exact: true }).click(); await idle(restored);
  assert.equal(fixture.counts.sends, beforeRestore, 'resuming and cancelling the fresh funding review never sends');
  await prepare(restored, resumedTrade, 'funding'); await confirm(restored);
  await fixture.mine(); await refresh(restored); await state(restored.page, resumedTrade, 'funded');
  await trade(restored.page, resumedTrade).getByRole('checkbox').check(); await prepare(restored, resumedTrade, 'release'); await confirm(restored);
  await fixture.mine(); await refresh(restored); await state(restored.page, resumedTrade, 'released');
  assert.equal(decodeTrade(await fixture.rpc('eth_call', [{ to: fixture.escrow, data: buildGetTrade(fixture.escrow, resumedTrade).data }, 'latest'])).state, 'released');
  pass('actual Worker restores complete unchanged bilateral authorization only after explicit resume; fresh funding review and confirmation preserve the same trade ID');
  const deadlineTerm = trade(restored.page, second).locator('dt').filter({ hasText: /^Refund deadline$/ });
  assert.equal(await deadlineTerm.count(), 1, 'canonical Refund deadline term must match exactly once inside the trade article');
  const deadlineText = await deadlineTerm.evaluate(element => element.nextElementSibling?.textContent?.trim() ?? '');
  const deadlineMatch = /^([1-9][0-9]*)\s+Unix seconds$/.exec(deadlineText);
  assert.ok(deadlineMatch, `expected canonical Unix seconds deadline, got: ${JSON.stringify(deadlineText)}`);
  const deadline = Number(deadlineMatch[1]);
  assert.ok(Number.isSafeInteger(deadline), `expected safe integer Unix seconds deadline, got: ${deadlineMatch[1]}`);
  await fixture.rpc('evm_setNextBlockTimestamp', [deadline + 1]); await fixture.mine(); await refresh(restored);
  await prepare(restored, second, 'refund'); await confirm(restored); await fixture.mine(); await refresh(restored); await state(restored.page, second, 'refunded');
  assert.equal(decodeTrade(await fixture.rpc('eth_call', [{ to: fixture.escrow, data: buildGetTrade(fixture.escrow, second).data }, 'latest'])).state, 'refunded');
  assert.equal(fixture.counts.sends, beforeRestore + 3); assert.equal(markers, fixture.counts.sends);
  const restoredId = await profileId(restored.page);
  await restored.page.getByRole('button', { name: 'Lock profile', exact: true }).click();
  await restored.page.locator('[data-private]').waitFor({ state: 'hidden' });
  const locked = await restored.page.locator('body').textContent(); assert.equal(locked.includes(PAYMENT), false); assert.equal(locked.includes(MESSAGE), false);
  const wire = JSON.stringify(fixture.relay.events);
  for (const privateText of [PAYMENT, MESSAGE, ...fixture.accounts, 'sellerNonce', 'terms-accept']) assert.equal(wire.includes(privateText), false);
  assert.deepEqual(unexpected, []);
  pass('refund follows native chain expiry after restore; every send has an IndexedDB marker and lock removes private views without network leakage');
  const committed = await encryptedRow(restored.page, restoredId);
  const priorCounts = { ...fixture.counts }, sockets = [];
  restored.page.on('websocket', socket => sockets.push(socket.url()));
  await restored.page.goto(origin + '/index.html');
  await restored.page.getByText('Export a locked profile', { exact: true }).click();
  assert.equal(await restored.page.evaluate(() => 'ethereum' in window), false);
  assert.equal(await restored.page.locator('[data-private],input[type=password]').count(), 0);
  await restored.page.getByLabel('Profile to export', { exact: true }).selectOption(restoredId);
  const lockedDownload = restored.page.getByRole('button', { name: 'Download unchecked encrypted backup', exact: true });
  assert.equal(await lockedDownload.isDisabled(), true);
  await restored.page.getByRole('checkbox', { name: /this encrypted export is unchecked/ }).check();
  const [encrypted] = await Promise.all([restored.page.waitForEvent('download'), lockedDownload.click()]);
  const exported = JSON.parse(await readFile(await encrypted.path(), 'utf8'));
  assert.deepEqual(exported.envelope, committed);
  assert.deepEqual(fixture.counts, priorCounts);
  assert.deepEqual(sockets, []); assert.deepEqual(unexpected, []);
  pass('locked export without an injected wallet reproduces the encrypted profile and opens no relay or wallet connection');
  console.log(JSON.stringify({ ok: true, kind: 'LOCAL_BROWSER_PROOF', engine: browser.version(), checks: checks.length, ...fixture.counts, durableMarkers: markers, ReleaseEnabled: 0,
    externalWallet: 'Node-hosted public Anvil fixture; physical wallet compatibility not tested', publicTestnetQualification: false }, null, 2));
} catch (error) {
  for (const page of pages) { try { console.error((await page.locator('body').innerText()).slice(0, 6000)); } catch { /* Page already closed. */ } }
  throw error;
} finally {
  await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  await fixture?.close();
  if (temporary) await rm(temporary, { recursive: true, force: true });
}
