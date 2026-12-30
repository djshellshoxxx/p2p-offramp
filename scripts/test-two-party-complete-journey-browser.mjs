#!/usr/bin/env node
/**
 * Complete two-party integrated browser qualification (Mission I).
 * Exercises two independently initialized Chromium browser profiles (buyer & seller) on real
 * built localnet application assets, real loopback Anvil EVM escrow, and real local Nostr relay:
 *  1. Listing creation, discovery, bilateral D1 acceptance, wallet connection & transaction review.
 *  2. Escrow funding, manual settlement (fresh escrow check + explicit risk consent), seller release.
 *  3. Timeout refund after real on-chain expiry timestamp.
 *  4. Deferred payout (RevertingReceiver contract rejecting push) & independent pull withdrawal to
 *     the immutable original beneficiary, verifying creditOf drops to 0 and principal matches exact delta.
 *  5. Interrupted send recovery (BROADCAST_UNKNOWN after durable IndexedDB marker), encrypted backup
 *     export & authenticated restoration into a fresh profile, PLUS hard relay outage proving
 *     independent escrow release succeeds when decentralized communications completely fail.
 * Disposable localnet assets & synthetic payment text only; ReleaseEnabled=0.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  buildFundNative,
  buildGetTrade,
  buildPendingWithdrawals,
  buildRelease,
  buildSetAccept,
  buildWithdraw,
  decodeTrade,
  evmTermsHash,
} from '../packages/wallet/localnet.ts';
import {
  acknowledgeManualRisk,
  idleLocalnetBrowser as idle,
  startLocalnetBrowserFixture,
  waitLocalnetBrowser as until,
} from './lib/localnet-browser-fixture.mjs';
import { forgeEnv } from './sepolia/lib.mjs';

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SELLER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ZERO_ADDR = `0x${'0'.repeat(40)}`;
const PASS = 'synthetic two party complete journey passphrase';
const RESTORED_PASS = 'synthetic two party restored complete journey passphrase';
const PAYMENT = 'SYNTHETIC bank transfer ref #99421 - never real fiat';

const checks = [];
const pass = label => { checks.push(label); console.log(`ok - ${label}`); };
const trade = (owner, id) => owner.page.locator(`[data-trade-id="${id}"]`);
const reviewRegion = owner => owner.page.getByRole('region', { name: 'Wallet action review' });

async function createProfile(owner) {
  await owner.page.getByLabel('New profile passphrase', { exact: true }).fill(owner.passphrase);
  await owner.page.getByLabel('Confirm new passphrase', { exact: true }).fill(owner.passphrase);
  await owner.page.getByRole('button', { name: 'Create profile', exact: true }).click();
  await owner.page.locator('[data-private="localnet-profile"]').waitFor();
  await idle(owner);
}

async function connectWallet(owner) {
  await owner.page.getByRole('button', { name: 'Connect wallet', exact: true }).click();
  await until(async () => await owner.page.getByTestId('wallet-account').textContent() === owner.provider.state.account, 'wallet connect');
  await idle(owner);
}

async function refresh(owner) {
  await owner.page.getByRole('button', { name: 'Refresh chain and messages', exact: true }).click();
  await idle(owner);
}

async function confirmReview(owner) {
  await owner.page.getByTestId('review-confirm').click();
  await reviewRegion(owner).waitFor({ state: 'hidden' });
  await idle(owner);
}

async function waitState(owner, id, expected) {
  await until(async () => await trade(owner, id).getByTestId('chain-state').textContent() === expected, `chain state ${expected}`);
}

async function negotiateTrade(seller, buyer, amount) {
  const known = new Set(await seller.page.locator('[data-session-key]').evaluateAll(els => els.map(e => e.getAttribute('data-session-key'))));
  await seller.page.getByLabel('Amount in base units', { exact: true }).fill(amount);
  await seller.page.getByRole('button', { name: 'Publish sell offer', exact: true }).click();
  await idle(seller);

  const ad = buyer.page.locator('[data-ad-key]').filter({ hasText: `${amount} base units` });
  await ad.getByRole('button', { name: 'Request private terms', exact: true }).click();

  await until(async () => (await seller.page.locator('[data-session-key]').evaluateAll(els => els.map(e => e.getAttribute('data-session-key'))))
    .some(k => !known.has(k)), 'seller receives buyer request');
  const session = (await seller.page.locator('[data-session-key]').evaluateAll(els => els.map(e => e.getAttribute('data-session-key'))))
    .find(k => !known.has(k));

  await seller.page.locator(`[data-session-key="${session}"]`).click();
  await seller.page.getByLabel('Private payment instructions', { exact: true }).fill(PAYMENT);
  await seller.page.getByRole('button', { name: 'Review terms to offer', exact: true }).click();
  await acknowledgeManualRisk(seller, 'seller');
  await confirmReview(seller);

  const tradeId = await seller.page.locator(`[data-session-id="${session}"] p`).filter({ hasText: /^Trade / }).locator('code').textContent();
  assert.match(tradeId, /^[0-9a-f]{64}$/);
  await trade(buyer, tradeId).waitFor();
  await buyer.page.locator(`[data-session-key="${session}"]`).click();
  await buyer.page.getByRole('button', { name: 'Review terms to accept', exact: true }).click();
  await acknowledgeManualRisk(buyer, 'buyer');
  await confirmReview(buyer);

  await until(() => trade(seller, tradeId).getByRole('button', { name: 'Review funding', exact: true }).isEnabled(), 'bilateral acceptance complete');
  return tradeId;
}

async function rpcSendAndMine(chain, from, call) {
  const hash = await chain.rpc('eth_sendTransaction', [{
    from,
    to: call.to,
    data: call.data,
    value: `0x${BigInt(call.value ?? '0').toString(16)}`,
    gas: '0x7a120',
  }]);
  await chain.mine(2);
  const receipt = await chain.rpc('eth_getTransactionReceipt', [hash]);
  assert.equal(receipt?.status, '0x1', 'direct localnet tx succeeded');
  return receipt;
}

async function readCredit(chain, recipient, asset = ZERO_ADDR) {
  const call = buildPendingWithdrawals(chain.escrow, recipient, asset);
  const raw = await chain.rpc('eth_call', [{ to: call.to, data: call.data }, 'latest']);
  return BigInt(raw);
}

let fixture;
try {
  fixture = await startLocalnetBrowserFixture();
  const { chain } = fixture;

  // Initialize two completely separate browser profiles (buyer & seller)
  const seller = await fixture.party(0, PASS);
  const buyer = await fixture.party(1, PASS);
  await createProfile(seller);
  await createProfile(buyer);
  assert.notEqual(await seller.profileId(), await buyer.profileId());
  await connectWallet(seller);
  await connectWallet(buyer);
  pass('two isolated browser profiles created and connected to distinct external fixture wallets');

  // Journey 1: Full happy-path trade (listing -> discovery -> bilateral acceptance -> fund -> manual settlement -> release)
  const t1 = await negotiateTrade(seller, buyer, '15000000000000000');
  await trade(seller, t1).getByRole('button', { name: 'Review funding', exact: true }).click();
  await reviewRegion(seller).waitFor();
  await confirmReview(seller);
  await chain.mine();
  await refresh(seller);
  await refresh(buyer);
  await waitState(seller, t1, 'funded');
  await waitState(buyer, t1, 'funded');

  await trade(buyer, t1).getByRole('button', { name: 'Check escrow for simulated payment', exact: true }).click();
  const instr = trade(buyer, t1).getByTestId('payment-instructions');
  await instr.waitFor();
  assert.equal(await instr.textContent(), PAYMENT);

  await trade(seller, t1).getByRole('checkbox').check();
  await trade(seller, t1).getByRole('button', { name: 'Review release', exact: true }).click();
  await reviewRegion(seller).waitFor();
  await confirmReview(seller);
  await chain.mine();
  await refresh(seller);
  await refresh(buyer);
  await waitState(seller, t1, 'released');
  await waitState(buyer, t1, 'released');
  assert.equal(decodeTrade(await chain.rpc('eth_call', [{ to: chain.escrow, data: buildGetTrade(chain.escrow, t1).data }, 'latest'])).state, 'released');
  pass('Journey 1: listing, discovery, bilateral acceptance, funding, manual settlement check, and seller release verified on chain');

  // Journey 2: Timeout refund on a second funded escrow
  const t2 = await negotiateTrade(seller, buyer, '16000000000000000');
  await trade(seller, t2).getByRole('button', { name: 'Review funding', exact: true }).click();
  await confirmReview(seller);
  await chain.mine();
  await refresh(seller);
  await waitState(seller, t2, 'funded');
  const deadlineTerm = trade(seller, t2).locator('dt').filter({ hasText: /^Refund deadline$/ });
  assert.equal(await deadlineTerm.count(), 1, 'the canonical refund deadline appears once in the trade');
  const refundDeadline = /^([1-9][0-9]*)\s+Unix seconds$/.exec(await deadlineTerm.evaluate(el => el.nextElementSibling?.textContent?.trim() ?? ''))?.[1];
  assert.ok(refundDeadline && Number.isSafeInteger(Number(refundDeadline)), 'the refund deadline is canonical Unix seconds');

  // Journey 3: Prepare third trade BEFORE advancing clock, simulate lost wallet response (BROADCAST_UNKNOWN),
  // export encrypted backup, HARD-STOP THE RELAY, restore into clean profile, and release with ZERO comms!
  const t3 = await negotiateTrade(seller, buyer, '17000000000000000');
  await trade(seller, t3).getByRole('button', { name: 'Review funding', exact: true }).click();
  seller.provider.state.loseNextSend = true;
  await confirmReview(seller);
  await seller.page.getByRole('alert').filter({ hasText: 'BROADCAST_UNKNOWN' }).waitFor();
  const sendsBeforeOutage = chain.counts.sends;

  const [download] = await Promise.all([
    seller.page.waitForEvent('download'),
    seller.page.getByRole('button', { name: 'Download unchecked encrypted backup', exact: true }).click(),
  ]);
  const backupBytes = await readFile(await download.path());
  assert.equal(backupBytes.toString().includes(PAYMENT), false, 'backup keeps private payment text encrypted');
  await seller.close();
  await chain.mine();

  // HARD-STOP the Nostr relay to prove independent escrow recovery when decentralized comms completely fail!
  await chain.relay.stop();

  const restoredSeller = await fixture.party(0, RESTORED_PASS);
  await restoredSeller.page.getByText('Restore an encrypted backup', { exact: true }).click();
  await restoredSeller.page.getByLabel('Encrypted backup file', { exact: true })
    .setInputFiles({ name: 'outage-backup.json', mimeType: 'application/json', buffer: backupBytes });
  await restoredSeller.page.getByLabel('Backup source passphrase', { exact: true }).fill(PASS);
  await restoredSeller.page.getByLabel('Restored profile passphrase', { exact: true }).fill(RESTORED_PASS);
  await restoredSeller.page.getByRole('button', { name: 'Restore to a fresh profile', exact: true }).click();
  await restoredSeller.page.locator('[data-private="localnet-profile"]').waitFor();
  await idle(restoredSeller);
  await connectWallet(restoredSeller);
  assert.equal(chain.counts.sends, sendsBeforeOutage, 'restore & reconnect must never automatically resend an uncertain broadcast');

  // Reconcile t3 from authoritative chain state even with relay dead, then release t3!
  await waitState(restoredSeller, t3, 'funded');
  await trade(restoredSeller, t3).getByRole('checkbox').check();
  await trade(restoredSeller, t3).getByRole('button', { name: 'Review release', exact: true }).click();
  await confirmReview(restoredSeller);
  await chain.mine();
  await refresh(restoredSeller);
  await waitState(restoredSeller, t3, 'released');
  assert.equal(decodeTrade(await chain.rpc('eth_call', [{ to: chain.escrow, data: buildGetTrade(chain.escrow, t3).data }, 'latest'])).state, 'released');
  pass('Journey 3: interrupted broadcast reconciled after encrypted backup restore and released independently while Nostr relay was completely stopped');

  // Now advance chain time past t2 expiry and execute timeout refund while relay is STILL offline!
  await chain.rpc('evm_setNextBlockTimestamp', [Number(refundDeadline) + 1]);
  await chain.mine();
  await refresh(restoredSeller);
  await trade(restoredSeller, t2).getByRole('button', { name: 'Review refund', exact: true }).click();
  await confirmReview(restoredSeller);
  await chain.mine();
  await refresh(restoredSeller);
  await waitState(restoredSeller, t2, 'refunded');
  assert.equal(decodeTrade(await chain.rpc('eth_call', [{ to: chain.escrow, data: buildGetTrade(chain.escrow, t2).data }, 'latest'])).state, 'refunded');
  pass('Journey 2: timeout refund executed from restored profile after on-chain expiry while relay remained offline');

  // Journey 4: Deferred payout & pull withdrawal (RevertingReceiver rejects push -> escrow credits creditOf -> withdraw pulls exact principal)
  const foundryBin = process.env.FOUNDRY_BIN ?? `${homedir()}/.foundry/bin`;
  const env = { ...process.env, PATH: `${foundryBin}:${process.env.PATH ?? ''}` };
  const rpcUrl = chain.config.network.endpoints[0].url;
  const deployedReceiver = await run(
    'forge',
    ['create', 'test/mocks/Mocks.sol:RevertingReceiver', '--rpc-url', rpcUrl, '--private-key', SELLER_KEY, '--broadcast', '--json'],
    { cwd: `${ROOT}contracts/evm`, env: forgeEnv(env, { FOUNDRY_OFFLINE: 'true' }), timeout: 30_000, maxBuffer: 1 << 20 },
  );
  const receiverAddr = JSON.parse(deployedReceiver.stdout.slice(deployedReceiver.stdout.indexOf('{'))).deployedTo.toLowerCase();
  const latestNow = BigInt((await chain.rpc('eth_getBlockByNumber', ['latest', false])).timestamp);
  const deferredAmount = 25_000_000_000_000_000n;
  const domain = { chainId: '31337', verifyingContract: chain.escrow };
  const deferredTerms = {
    orderId: 'ab'.repeat(32),
    revision: '1',
    networkId: chain.config.network.id,
    deploymentId: chain.config.network.deployments[0].id,
    seller: chain.accounts[0],
    buyer: receiverAddr,
    assetKind: 'native',
    asset: ZERO_ADDR,
    amountBaseUnits: deferredAmount.toString(),
    privateAgreementHash: 'cd'.repeat(32),
    capabilitiesHash: 'ef'.repeat(32),
    sellerNonce: '12'.repeat(32),
    acceptBeforeSeconds: String(latestNow + 600n),
    escrowExpirySeconds: String(latestNow + 3600n),
  };
  const deferredId = evmTermsHash(domain, deferredTerms);
  await rpcSendAndMine(chain, chain.accounts[0], buildFundNative(domain, deferredTerms));
  assert.equal(decodeTrade(await chain.rpc('eth_call', [{ to: chain.escrow, data: buildGetTrade(chain.escrow, deferredId).data }, 'latest'])).state, 'funded');

  // Seller releases while receiver rejects ETH push -> settlement succeeds, payout is deferred in creditOf!
  await rpcSendAndMine(chain, chain.accounts[0], buildRelease(chain.escrow, deferredId));
  assert.equal(decodeTrade(await chain.rpc('eth_call', [{ to: chain.escrow, data: buildGetTrade(chain.escrow, deferredId).data }, 'latest'])).state, 'released');
  assert.equal(await readCredit(chain, receiverAddr, ZERO_ADDR), deferredAmount, 'failed push records exact deferred credit');
  assert.equal(BigInt(await chain.rpc('eth_getBalance', [receiverAddr, 'latest'])), 0n, 'receiver balance unchanged until explicit pull withdrawal');

  // Enable acceptance on receiver and pull deferred credit via withdraw(receiver, ZERO_ADDR)
  await rpcSendAndMine(chain, chain.accounts[0], buildSetAccept(receiverAddr, true));
  await rpcSendAndMine(chain, chain.accounts[1], buildWithdraw(chain.escrow, receiverAddr, ZERO_ADDR));
  assert.equal(await readCredit(chain, receiverAddr, ZERO_ADDR), 0n, 'deferred credit clears after verified withdrawal');
  assert.equal(BigInt(await chain.rpc('eth_getBalance', [receiverAddr, 'latest'])), deferredAmount, 'exact principal delivered to immutable original beneficiary');
  pass('Journey 4: deferred payout recorded in creditOf and independently withdrawn to original immutable beneficiary');

  await restoredSeller.close();
  await buyer.close();
  assert.deepEqual(fixture.unexpected, [], `unexpected browser network events: ${JSON.stringify(fixture.unexpected)}`);
  assert.equal(fixture.markers, chain.counts.sends, 'every browser send was preceded by a durable IndexedDB sendMarkedAt record');

  console.log(JSON.stringify({
    ok: true,
    kind: 'TWO_PARTY_COMPLETE_JOURNEY_PROOF',
    engine: fixture.browser.version(),
    checks: checks.length,
    ...chain.counts,
    durableMarkers: fixture.markers,
    relayStoppedBeforeIndependentExits: true,
    deferredPayoutWithdrawn: true,
    ReleaseEnabled: 0,
  }, null, 2));
} finally {
  await fixture?.close();
}
