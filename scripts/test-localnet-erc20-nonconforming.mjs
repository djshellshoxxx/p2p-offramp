#!/usr/bin/env node
/** C02-04-1: nonconforming ERC-20 tokens, deliberately mislisted as `exact-transfer` in a disposable registry and escrow
 * allowlist, driven through the real localnet controller against Anvil. Only the existing Solidity mocks are deployed.
 * Disposable published fixture keys stay in Node; this is not browser or public testnet acceptance. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { encodeDeployData, encodeFunctionData, keccak256, toFunctionSelector } from 'viem';
import { confirmManualRisk } from './lib/localnet-manual-risk.mjs';
import { LocalnetController } from '../apps/web/src/localnet/controller.ts';
import { createLocalnetWalletBridge } from '../apps/web/src/localnet/wallet-bridge.ts';
import { localnetConfigDocument, parseLocalnetConfig } from '../apps/web/src/localnet/config.ts';
import { VaultStorageError } from '../packages/storage/src/idb-vault-store.ts';
import { openEnvelope, disposeMaterial } from '../packages/storage/src/vault-crypto.ts';
import { decodeIntentPayload } from '../packages/schemas/index.ts';
import { buildErc20Approve, buildErc20BalanceOf } from '../packages/wallet/localnet.ts';
import { assertLocalnetSendMarked } from './lib/localnet-send-evidence.mjs';
import { startLocalnetFixture } from './lib/localnet-fixture.mjs';
import { rpcClient } from './sepolia/lib.mjs';

const PASS = 'public synthetic independent browser profile passphrase';
const SUPPLY = 1_000_000n;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const results = [], clients = new Set(), attempts = [], tokens = {};
// Escrow holdings that belong to other trades, per asset.
const heldElsewhere = {};
const pass = label => { results.push(label); console.log(`ok - ${label}`); };
let fixture, rpc, config, clock, counts, accounts, admin, escrow, markers = 0, confirmedSends = 0;

async function until(check, label, timeout = 15_000) {
  const start = Date.now();
  while (!await check()) { if (Date.now() - start > timeout) throw new Error(`Timed out: ${label}`); await delay(20); }
}
function memoryStore() {
  const rows = new Map();
  return { rows,
    async get(id) { return structuredClone(rows.get(id)); },
    async add(row, options) { options?.assertCurrent?.(); if (rows.has(row.profileId)) throw new VaultStorageError('ALREADY_EXISTS'); rows.set(row.profileId, structuredClone(row)); },
    async compareAndSwap(before, after, options) { options?.assertCurrent?.(); if (options?.signal?.aborted) throw new VaultStorageError('CANCELLED');
      if (JSON.stringify(rows.get(before.profileId)) !== JSON.stringify(before)) throw new VaultStorageError('CONFLICT'); rows.set(after.profileId, structuredClone(after)); },
    async listProfileIds() { return { profileIds: [...rows.keys()], truncated: false }; }, subscribeInvalidation: () => () => {},
  };
}

// ---- disposable chain setup ----------------------------------------------------------------------------------------
const artifact = async (file, name) => JSON.parse(await readFile(new URL(`../contracts/evm/out/${file}/${name}.json`, import.meta.url)));
async function transact(to, data, from = admin) {
  const hash = await rpc('eth_sendTransaction', [{ from, ...(to === null ? {} : { to }), data }]);
  let receipt;
  await until(async () => (receipt = await rpc('eth_getTransactionReceipt', [hash])) !== null, 'setup receipt');
  assert.equal(receipt.status, '0x1', 'fixture setup transaction succeeds');
  return receipt;
}
async function deploy(file, name, args = []) {
  const { abi, bytecode } = await artifact(file, name);
  const receipt = await transact(null, encodeDeployData({ abi, bytecode: bytecode.object, args }));
  return { address: receipt.contractAddress.toLowerCase(), abi };
}
const configure = (id, functionName, args) => transact(tokens[id].address, encodeFunctionData({ abi: tokens[id].abi, functionName, args }));
async function setup() {
  admin = (await rpc('eth_accounts'))[2].toLowerCase(); // never the seller or buyer
  for (const [id, name] of [['fee-token', 'FeeOnTransferToken'], ['false-return-token', 'FalseReturnToken'],
    ['blacklist-token', 'BlacklistToken'], ['no-return-token', 'NoReturnToken']]) {
    tokens[id] = await deploy('Mocks.sol', name);
    await configure(id, 'mint', [accounts[0], SUPPLY]);
  }
  tokens['test-token'] = { address: fixture.token };
  const listed = Object.keys(tokens);
  const deployed = await deploy('BasicEscrow.sol', 'BasicEscrow', [listed.map(id => tokens[id].address)]);
  escrow = deployed.address;
  const registry = JSON.parse(fixture.buildOption.registryJson), network = registry.networks[0], [deployment] = network.deployments;
  assert.equal(keccak256(await rpc('eth_getCode', [escrow, 'latest'])).slice(2), deployment.runtime.keccak256, 'same reviewed escrow runtime');
  for (const id of listed) if (id !== 'test-token') network.assets.push({ id, kind: 'erc20', address: tokens[id].address, decimals: 18, transferPolicy: 'exact-transfer' });
  deployment.address = escrow; deployment.supportedAssetIds = ['native', ...listed];
  const registryJson = JSON.stringify(registry);
  config = await parseLocalnetConfig(localnetConfigDocument({ ...fixture.buildOption, registryJson,
    registrySha256: createHash('sha256').update(registryJson).digest('hex') }));
}

// ---- parties -------------------------------------------------------------------------------------------------------
async function createParty(index) {
  let controller;
  const store = memoryStore(), inner = fixture.provider(index), wallet = { refuseFailingEstimate: false };
  const external = {
    on: inner.on, removeListener: inner.removeListener, calls: inner.calls,
    async request(input) {
      if (input.method !== 'eth_sendTransaction') return inner.request(input);
      const [tx] = structuredClone(input.params);
      assert.equal(tx.from, accounts[index]);
      assert.ok(tx.to === escrow || Object.values(tokens).some(token => token.address === tx.to) && tx.data.startsWith('0x095ea7b3'),
        'fixture sends target only the disposable escrow or a token allowance');
      const profile = controller.snapshot().profileId, opened = await openEnvelope(store.rows.get(profile), PASS, crypto);
      try {
        assertLocalnetSendMarked(opened.snapshot.records.filter(record => record.kind === 'journal').map(record => decodeIntentPayload(record.payload)), tx, profile); markers++;
      } finally { disposeMaterial(opened.material); }
      const attempt = { to: tx.to, data: tx.data, hash: null };
      attempts.push(attempt);
      // Anvil's unlocked account broadcasts a call even when its estimate reverts. Many wallets refuse instead; model both.
      const refuse = wallet.refuseFailingEstimate; wallet.refuseFailingEstimate = false;
      if (refuse) await rpc('eth_estimateGas', [tx]);
      attempt.hash = await rpc('eth_sendTransaction', [tx]);
      return attempt.hash;
    },
  };
  const now = () => clock * 1000;
  const bridge = createLocalnetWalletBridge(external, now);
  controller = new LocalnetController(config, { request: request => bridge.request(request), on: external.on, removeListener: external.removeListener }, { store, now });
  const party = {
    controller, wallet, get snapshot() { return controller.snapshot(); }, calls: external.calls,
    async command(command, expected = true) {
      await until(() => controller.snapshot().phase !== 'working', `party ${index} idle`);
      let finish = () => {};
      if (command.type === 'wallet.connect') finish = bridge.beginConnect();
      else if (command.type === 'review.confirm') finish = bridge.beginReview(controller.snapshot().review);
      else if (command.type === 'review.cancel') bridge.revoke();
      try {
        const result = await controller.dispatch(command);
        assert.equal(result.ok, expected, `${command.type}: ${JSON.stringify(result.code ?? result.ok)}`); return result;
      } finally { finish(); }
    },
    async close() { bridge.dispose(); controller.dispose(); clients.delete(party); },
  };
  clients.add(party); return party;
}

// ---- helpers -------------------------------------------------------------------------------------------------------
const findTrade = (party, id) => party.snapshot.trades.find(trade => trade.id === id);
const intentsOf = (party, id, action) => findTrade(party, id).intents.filter(intent => intent.action === action);
const field = (review, label) => review.fields.find(row => row.label === label)?.value;
async function mine(count = 5) { clock = await fixture.mine(count); }
async function refreshBoth(seller, buyer, blocks) { await mine(blocks); await seller.command({ type: 'refresh' }); await buyer.command({ type: 'refresh' }); }
async function balance(id, account) {
  const call = buildErc20BalanceOf(tokens[id].address, account);
  return BigInt(await rpc('eth_call', [{ to: call.to, data: call.data }, 'latest']));
}
async function allowance(id) {
  const data = `${toFunctionSelector('allowance(address,address)')}${[accounts[0], escrow].map(value => value.slice(2).padStart(64, '0')).join('')}`;
  return BigInt(await rpc('eth_call', [{ to: tokens[id].address, data }, 'latest']));
}
async function acceptTrade(seller, buyer, assetId, amount) {
  const previousAds = new Set(seller.snapshot.ads.map(ad => ad.key));
  await seller.command({ type: 'ad.publish', assetId, amountBaseUnits: amount, currency: 'USD' });
  const advertised = seller.snapshot.ads.find(ad => ad.own && !previousAds.has(ad.key)); assert.ok(advertised);
  await until(() => buyer.snapshot.ads.some(ad => ad.key === advertised.key), 'buyer sees seller advertisement');
  const known = new Set(seller.snapshot.sessions.map(session => session.id));
  await buyer.command({ type: 'ad.take', adKey: advertised.key });
  await until(() => seller.snapshot.sessions.some(session => !known.has(session.id)), 'seller receives encrypted take');
  const session = seller.snapshot.sessions.find(session => !known.has(session.id));
  await seller.command({ type: 'session.select', sessionId: session.id });
  await seller.command({ type: 'review.prepare', action: 'offer', sessionId: session.id, fiatMinorUnits: '2500', fiatScale: 2,
    paymentInstructions: 'SYNTHETIC private bank instructions only for local test funds.' });
  await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'));
  const id = seller.snapshot.trades.find(trade => trade.sessionId === session.id).id;
  await until(() => findTrade(buyer, id)?.peerAcceptance === 'seller-verified', 'buyer verifies the seller statement');
  const buyerSession = findTrade(buyer, id).sessionId;
  await buyer.command({ type: 'session.select', sessionId: buyerSession });
  await buyer.command({ type: 'review.prepare', action: 'accept', sessionId: buyerSession });
  await buyer.command(confirmManualRisk(buyer.snapshot.review, 'buyer'));
  await until(() => findTrade(seller, id)?.peerAcceptance === 'both-verified', 'seller verifies the buyer statement');
  await until(() => seller.snapshot.phase === 'ready' && buyer.snapshot.phase === 'ready', 'both peers finish canonical token-state observation');
  assert.equal(findTrade(seller, id).chainState, 'absent');
  return id;
}
async function prepare(party, action, tradeId, extra = {}) {
  const sends = attempts.length;
  await party.command({ type: 'review.prepare', action, tradeId, ...extra });
  assert.equal(attempts.length, sends, 'preparation never sends');
  const review = party.snapshot.review; assert.ok(review);
  return review;
}
/** One explicit confirmation reaches the wallet exactly once, whether or not the send succeeds. */
async function confirm(party, review, expected = true) {
  const sends = attempts.length;
  const result = await party.command({ type: 'review.confirm', reviewId: review.id }, expected);
  confirmedSends++;
  assert.equal(attempts.length, sends + 1, 'one confirmation, one wallet send');
  return result;
}
async function approve(seller, buyer, id, assetId) {
  await confirm(seller, await prepare(seller, 'approve', id)); await refreshBoth(seller, buyer);
  const amount = findTrade(seller, id).amountBaseUnits;
  assert.equal(findTrade(seller, id).approval.allowanceBaseUnits, amount);
  assert.equal(await allowance(assetId), BigInt(amount));
  await assertNeverFunded(seller, buyer, id, assetId);
  assert.equal(findTrade(seller, id).canFund, true, 'balance and allowance reads cannot reveal transfer behaviour');
}
async function fund(seller, buyer, id) {
  await confirm(seller, await prepare(seller, 'fund', id)); await refreshBoth(seller, buyer);
  assert.equal(findTrade(seller, id).chainState, 'funded'); assert.equal(findTrade(buyer, id).chainState, 'funded');
}
/** An allowance or an attempted funding is never presented as escrow funding, to either party. */
async function assertNeverFunded(seller, buyer, id, assetId) {
  for (const party of [seller, buyer]) {
    const trade = findTrade(party, id);
    assert.equal(trade.chainState, 'absent'); assert.equal(trade.canRelease, false); assert.equal(trade.canRefund, false);
    assert.equal(trade.canCheckPayment, false); assert.equal(trade.payment, null); assert.equal(trade.settlement, null);
  }
  assert.equal(await balance(assetId, escrow), heldElsewhere[assetId] ?? 0n, 'no principal reached the escrow');
  await buyer.command({ type: 'payment.check', tradeId: id }, false);
}
/** The advisory fee preview is where the failure first shows. It is swallowed, so the review stays confirmable. */
async function fundReviewWithoutEstimate(seller, id, assetId, revertSelector) {
  const before = seller.calls.length, review = await prepare(seller, 'fund', id), [request] = review.walletRequests[0].params;
  assert.equal(seller.calls.slice(before).filter(call => call.method === 'eth_estimateGas').length, 1);
  for (const label of ['Estimated gas units', 'Estimated network fee (wei)', 'Estimated native debit (wei)']) assert.equal(field(review, label), 'Unknown');
  assert.match(field(review, 'Network fee'), /^Estimate unavailable\./);
  assert.equal(field(review, 'Supersedes reconciled intent'), undefined);
  await assert.rejects(rpc('eth_call', [{ from: request.from, to: request.to, data: request.data }, 'latest'], { includeRevertData: true }),
    error => error.revertData?.slice(0, 10) === revertSelector, `${assetId}: the escrow refuses this token's deposit`);
  return review;
}
/** Allowance succeeds, the wallet broadcasts the funding anyway and the escrow reverts it. */
async function revertedFunding(seller, buyer, assetId, amount, revertSelector) {
  const id = await acceptTrade(seller, buyer, assetId, amount);
  await approve(seller, buyer, id, assetId);
  const sellerBalance = await balance(assetId, accounts[0]);
  await confirm(seller, await fundReviewWithoutEstimate(seller, id, assetId, revertSelector));
  const { hash } = attempts.at(-1), sends = attempts.length; assert.match(hash, /^0x[0-9a-f]{64}$/);
  assert.equal((await rpc('eth_getTransactionReceipt', [hash])).status, '0x0', 'the funding reverted on chain');
  await refreshBoth(seller, buyer);
  assert.deepEqual(intentsOf(seller, id, 'fund').map(intent => ({ state: intent.state, hash: intent.hash })), [{ state: 'failed', hash }]);
  await assertNeverFunded(seller, buyer, id, assetId);
  await seller.command({ type: 'receipt.check', tradeId: id, hash }, false);
  await seller.command({ type: 'receipt.check', tradeId: id, hash: intentsOf(seller, id, 'approve')[0].hash }, false);
  assert.equal(findTrade(seller, id).settlement, null, 'neither the approval nor the reverted funding is settlement proof');
  await refreshBoth(seller, buyer, 12);
  assert.equal(attempts.length, sends, 'a reverted funding is not retried');
  assert.equal(await balance(assetId, accounts[0]), sellerBalance); assert.equal(await allowance(assetId), BigInt(amount), 'leftover allowance stays an allowance');
  assert.equal(findTrade(seller, id).canFund, true, 'only a new explicit review is offered');
  return { id, assetId, amount: BigInt(amount), sellerBalance };
}
const heldFunding = (seller, id) => intentsOf(seller, id, 'fund').filter(intent => intent.hash === null);
/** A second explicit attempt through a wallet that refuses a failing estimate: the outcome stays uncertain and held. */
async function refusedFunding(seller, buyer, { id, assetId, amount, sellerBalance }, revertSelector, other) {
  const review = await fundReviewWithoutEstimate(seller, id, assetId, revertSelector);
  seller.wallet.refuseFailingEstimate = true;
  const refused = await confirm(seller, review, false);
  assert.equal(refused.code, 'BROADCAST_UNKNOWN', 'a failed send is uncertain, never silently terminal');
  assert.equal(attempts.at(-1).hash, null);
  const signatures = counts.signatures, sends = attempts.length;
  for (let round = 0; round < 2; round++) {
    await refreshBoth(seller, buyer, 1);
    assert.deepEqual(heldFunding(seller, id).map(intent => intent.state), ['broadcast-unknown']);
    assert.equal(findTrade(seller, id).canFund, false); assert.equal(findTrade(seller, id).canApprove, false);
    await assertNeverFunded(seller, buyer, id, assetId);
    assert.equal(findTrade(seller, other).chainState, 'funded');
  }
  assert.equal(attempts.length, sends, 'no automatic retry'); assert.equal(counts.signatures, signatures, 'no automatic signature');
  assert.equal(await balance(assetId, accounts[0]), sellerBalance); assert.equal(await allowance(assetId), amount);
}
/** After the block lease the held record is released to a new explicit review; nothing is sent for the user. */
async function expireHeld(seller, buyer, { id, assetId }) {
  const sends = attempts.length;
  await refreshBoth(seller, buyer, 12);
  assert.deepEqual(heldFunding(seller, id).map(intent => intent.state), ['expired']);
  await assertNeverFunded(seller, buyer, id, assetId);
  assert.equal(findTrade(seller, id).canFund, true);
  assert.equal(attempts.length, sends, 'expiry sends nothing');
}
/** The seller revokes the leftover allowance in their own wallet, as the app advises. That uses the held send's nonce. */
async function walletRevoke(seller, buyer, { id, assetId, sellerBalance }) {
  const sends = attempts.length, call = buildErc20Approve(tokens[assetId].address, escrow, '0');
  await transact(call.to, call.data, accounts[0]);
  const states = [];
  for (let round = 0; round < 4 && states.at(-1) !== 'replaced'; round++) {
    await refreshBoth(seller, buyer); states.push(heldFunding(seller, id)[0].state);
  }
  console.log(`# ${assetId} held record after the wallet used its nonce: ${states.join(' -> ')}`);
  assert.equal(states.at(-1), 'replaced');
  await assertNeverFunded(seller, buyer, id, assetId);
  assert.equal(findTrade(seller, id).canFund, false); assert.equal(await allowance(assetId), 0n);
  assert.equal(await balance(assetId, accounts[0]), sellerBalance);
  assert.equal(attempts.length, sends, 'settling the uncertain record sends nothing');
}
/** Product behaviour reported by this harness: the uncertain send still reserves its nonce, so another trade's review is
 * refused and the profile locks until that nonce is used. Printed, not required, so that a fix does not break it. Only
 * success or exactly that refusal is accepted; either way nothing is sent or signed. */
async function reviewWhileHeld(seller, profileId, held, action, tradeId) {
  await until(() => seller.snapshot.phase !== 'working', 'seller idle');
  const sends = attempts.length, signatures = counts.signatures, [{ state }] = heldFunding(seller, held);
  const result = await seller.controller.dispatch({ type: 'review.prepare', action, tradeId });
  const outcome = `${result.ok ? 'ok' : result.code}, profile ${result.snapshot.phase}`;
  console.log(`# REPORTED: ${action} review of another trade while a hashless send is ${state} -> ${outcome}`);
  assert.ok(result.ok || result.code === 'CONFLICT' && result.snapshot.phase === 'locked', `${action} review while held: ${outcome}`);
  assert.equal(attempts.length, sends, 'preparation never sends'); assert.equal(counts.signatures, signatures, 'preparation never signs');
  if (result.ok) await seller.command({ type: 'review.cancel' });
  else {
    await seller.command({ type: 'profile.unlock', profileId, passphrase: PASS });
    await seller.command({ type: 'wallet.connect' });
  }
}

try {
  fixture = await startLocalnetFixture({ erc20: true });
  ({ counts, accounts } = fixture);
  // The harness's own chain calls get a longer bound than the fixture's 5 s: a loaded machine must not abort a setup send.
  rpc = rpcClient(JSON.parse(fixture.buildOption.registryJson).networks[0].endpoints[0].url, { timeoutMs: 30_000 });
  await setup();
  await mine(); // The new deployment must be visible at the finalized anchor.
  const seller = await createParty(0), buyer = await createParty(1);
  await seller.command({ type: 'profile.create', passphrase: PASS }); await buyer.command({ type: 'profile.create', passphrase: PASS });
  await seller.command({ type: 'wallet.connect' }); await buyer.command({ type: 'wallet.connect' });
  const sellerProfile = seller.snapshot.profileId;

  // ---- missing return value (USDT style): the supported path works with exact amounts --------------------------------
  const released = await acceptTrade(seller, buyer, 'no-return-token', '2500');
  await approve(seller, buyer, released, 'no-return-token');
  const sellerStart = await balance('no-return-token', accounts[0]), buyerStart = await balance('no-return-token', accounts[1]);
  await fund(seller, buyer, released);
  assert.equal(await balance('no-return-token', escrow), 2500n); assert.equal(await allowance('no-return-token'), 0n);
  assert.equal(await balance('no-return-token', accounts[0]), sellerStart - 2500n);
  await buyer.command({ type: 'payment.check', tradeId: released });
  await confirm(seller, await prepare(seller, 'release', released, { fiatReceiptConfirmed: true })); await refreshBoth(seller, buyer);
  assert.equal(findTrade(seller, released).chainState, 'released');
  assert.equal(await balance('no-return-token', accounts[1]), buyerStart + 2500n); assert.equal(await balance('no-return-token', escrow), 0n);
  await seller.command({ type: 'receipt.check', tradeId: released, hash: intentsOf(seller, released, 'release')[0].hash });
  assert.equal(findTrade(seller, released).settlement.deferred, false);
  assert.equal(findTrade(seller, released).settlement.aggregateCredit, '0');
  pass('no-return token: approve, fund and release move exactly the principal');

  const refundable = await acceptTrade(seller, buyer, 'no-return-token', '1100');
  await approve(seller, buyer, refundable, 'no-return-token');
  const sellerBeforeRefundable = await balance('no-return-token', accounts[0]);
  await fund(seller, buyer, refundable);
  assert.equal(await balance('no-return-token', escrow), 1100n);

  // ---- false return on the payout: only visible after the fact ------------------------------------------------------
  const deferred = await acceptTrade(seller, buyer, 'false-return-token', '900');
  await approve(seller, buyer, deferred, 'false-return-token');
  await fund(seller, buyer, deferred);
  await configure('false-return-token', 'setFail', [true, false]); await mine();
  const buyerBeforeDeferred = await balance('false-return-token', accounts[1]);
  await confirm(seller, await prepare(seller, 'release', deferred, { fiatReceiptConfirmed: true })); await refreshBoth(seller, buyer);
  const afterRelease = attempts.length;
  assert.equal(findTrade(seller, deferred).chainState, 'released', 'the escrow state is terminal even though the push failed');
  await seller.command({ type: 'receipt.check', tradeId: deferred, hash: intentsOf(seller, deferred, 'release')[0].hash });
  assert.equal(findTrade(seller, deferred).settlement.deferred, true);
  assert.equal(findTrade(seller, deferred).settlement.aggregateCredit, '900');
  assert.equal(await balance('false-return-token', accounts[1]), buyerBeforeDeferred); assert.equal(await balance('false-return-token', escrow), 900n);
  await refreshBoth(seller, buyer);
  assert.equal(attempts.length, afterRelease, 'no automatic withdrawal or re-send');
  heldElsewhere['false-return-token'] = 900n; // the deferred credit
  assert.equal(findTrade(seller, refundable).canRelease, true);
  pass('false-return payout: the receipt check reports a deferred credit instead of a delivery, with no further send');

  // ---- fee-on-transfer: rejected by the escrow at funding ------------------------------------------------------------
  const incorrectDeposit = toFunctionSelector('IncorrectDeposit(uint256,uint256)');
  const fee = await revertedFunding(seller, buyer, 'fee-token', '2500', incorrectDeposit);
  pass('fee-on-transfer: fee preview unavailable, broadcast funding reverts, is recorded failed and is not funding');
  await refusedFunding(seller, buyer, fee, incorrectDeposit, refundable);
  await expireHeld(seller, buyer, fee);
  pass('fee-on-transfer: a wallet-refused funding stays broadcast-unknown without retry until its block lease expires');
  await walletRevoke(seller, buyer, fee);
  pass('fee-on-transfer: revoking in the wallet leaves the trade unfunded and settles the record without a send');

  // ---- false return on the deposit ----------------------------------------------------------------------------------
  await configure('false-return-token', 'setFail', [false, true]); await mine();
  const safeFailure = toFunctionSelector('SafeERC20FailedOperation(address)');
  const falsy = await revertedFunding(seller, buyer, 'false-return-token', '700', safeFailure);
  await refusedFunding(seller, buyer, falsy, safeFailure, refundable);
  await walletRevoke(seller, buyer, falsy);
  pass('false-return: reverted and wallet-refused funding both leave the trade unfunded, with no retry');
  const healthy = await acceptTrade(seller, buyer, 'test-token', '600');
  await approve(seller, buyer, healthy, 'test-token');
  await fund(seller, buyer, healthy);
  assert.equal(await balance('test-token', escrow), 600n);
  pass('other trades are usable again once each held record is settled: a conforming token approves and funds exactly');

  // ---- reverting transfer (issuer blacklist of the escrow) ----------------------------------------------------------
  await configure('blacklist-token', 'setBlacklisted', [escrow, true]); await mine();
  const reverting = toFunctionSelector('Error(string)');
  const blocked = await revertedFunding(seller, buyer, 'blacklist-token', '800', reverting);
  await refusedFunding(seller, buyer, blocked, reverting, refundable);
  pass('reverting token: reverted and wallet-refused funding both leave the trade unfunded, with no retry');

  // ---- other trades while that record is still held ------------------------------------------------------------------
  const pending = await acceptTrade(seller, buyer, 'test-token', '300');
  await reviewWhileHeld(seller, sellerProfile, blocked.id, 'approve', pending);
  // The lock dropped the negotiation, so the held trade is not offered funding again. Only the record's expiry is checked.
  const sendsBeforeExpiry = attempts.length;
  await refreshBoth(seller, buyer, 12);
  assert.deepEqual(heldFunding(seller, blocked.id).map(intent => intent.state), ['expired']);
  await assertNeverFunded(seller, buyer, blocked.id, 'blacklist-token');
  assert.equal(attempts.length, sendsBeforeExpiry, 'expiry sends nothing');
  // Both profiles hold their 8 trades, so the user-commanded archive of the finished release frees one slot.
  for (const party of [seller, buyer]) await party.command({ type: 'trade.archive', tradeId: released, confirmed: true });
  const later = await acceptTrade(seller, buyer, 'test-token', '400');
  await reviewWhileHeld(seller, sellerProfile, blocked.id, 'approve', later);

  // ---- the unrelated no-return escrow: its refund exit returns once the held record is settled -----------------------
  await rpc('evm_increaseTime', [Number(findTrade(seller, refundable).escrowExpirySeconds) - clock + 1]);
  await refreshBoth(seller, buyer, 12);
  assert.equal(findTrade(seller, refundable).chainState, 'funded');
  await reviewWhileHeld(seller, sellerProfile, blocked.id, 'refund', refundable);
  await walletRevoke(seller, buyer, blocked);
  assert.equal(findTrade(seller, refundable).canRefund, true);
  await confirm(seller, await prepare(seller, 'refund', refundable)); await refreshBoth(seller, buyer);
  assert.equal(findTrade(seller, refundable).chainState, 'refunded');
  assert.equal(await balance('no-return-token', accounts[0]), sellerBeforeRefundable); assert.equal(await balance('no-return-token', escrow), 0n);
  await seller.command({ type: 'receipt.check', tradeId: refundable, hash: intentsOf(seller, refundable, 'refund').find(intent => intent.state === 'finalized').hash });
  assert.equal(findTrade(seller, refundable).settlement.deferred, false);
  pass('no-return token: refund returns exactly the principal after the nonconforming failures');

  assert.equal(attempts.length, confirmedSends, 'every wallet send came from one explicit confirmation');
  assert.equal(markers, attempts.length);
  console.log(JSON.stringify({ ok: true, checks: results.length, signatures: counts.signatures, sends: attempts.length, durableExactMarkers: markers, ReleaseEnabled: config.ReleaseEnabled }, null, 2));
} finally {
  for (const party of [...clients]) await party.close();
  await fixture?.close();
}
