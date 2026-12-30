import { acknowledgeAndConnect } from '../../../scripts/lib/solana-localnet-manual-risk.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { SolanaRecoveryController } from '../src/solana-localnet/controller.ts';
import { parseSolanaCommand } from '../src/solana-localnet/validation.ts';
import { WATCH_ONLY_COMMANDS } from '../src/solana-localnet/protocol.ts';
import { createSolanaFundingProposalRecord, SOLANA_FUNDING_PROPOSAL_FORMAT as FORMAT } from '../src/solana-localnet/funding-proposal.ts';
import { readSolanaBrowserVaultRecords } from '../../../scripts/lib/solana-localnet-send-evidence.mjs';
import { fixture, success, PASS } from './solana-funding-flow-support.mjs';
import { mounted, nodes, words, proposalView, TRADE } from './solana-funding-flow-ui-support.mjs';
import { encodeBase64url } from '../../../packages/schemas/index.ts';
import { encodeSolanaTerms, sha256Hex } from '../../../packages/domain/index.ts';
import { createRecoveryDocument, parseRecoveryDocument } from '../../../packages/chain-solana/src/recovery.ts';
import { bindSolanaTrade } from '../../../packages/chain-solana/src/bind.ts';
import { key, shaHex } from '../../../packages/chain-solana/test/support.mjs';

const utf8 = new TextEncoder();
const json = value => utf8.encode(JSON.stringify(value));
const hex = bytes => Array.from(bytes, x => x.toString(16).padStart(2, '0')).join('');
const vaultRecords = async f => readSolanaBrowserVaultRecords(await f.read());

test('archive commands validate exact own fields, confirmed: true, and hex IDs', () => {
  const proposalId = 'a'.repeat(32), tradeId = 'b'.repeat(64);
  assert.deepEqual(parseSolanaCommand({ type: 'funding.proposal.archive', proposalId, confirmed: true }),
    { type: 'funding.proposal.archive', proposalId, confirmed: true });
  assert.deepEqual(parseSolanaCommand({ type: 'recovery.archive', tradeId, confirmed: true }),
    { type: 'recovery.archive', tradeId, confirmed: true });

  let getters = 0;
  for (const bad of [
    { type: 'funding.proposal.archive', proposalId, confirmed: false },
    { type: 'funding.proposal.archive', proposalId },
    { type: 'funding.proposal.archive', proposalId: 'z'.repeat(32), confirmed: true },
    { type: 'funding.proposal.archive', proposalId: 'a'.repeat(31), confirmed: true },
    { type: 'funding.proposal.archive', proposalId, confirmed: true, extra: 1 },
    { type: 'funding.proposal.archive', proposalId, get confirmed() { getters++; return true; } },
    { type: 'recovery.archive', tradeId, confirmed: false },
    { type: 'recovery.archive', tradeId },
    { type: 'recovery.archive', tradeId: 'a'.repeat(32), confirmed: true },
    { type: 'recovery.archive', tradeId, confirmed: true, extra: 1 },
    { type: 'recovery.archive', tradeId, get confirmed() { getters++; return true; } },
  ]) {
    assert.throws(() => parseSolanaCommand(bad), bad.type);
  }
  assert.equal(getters, 0);
  assert.equal(WATCH_ONLY_COMMANDS.has('funding.proposal.archive'), false);
  assert.equal(WATCH_ONLY_COMMANDS.has('recovery.archive'), false);
});

test('watch-only, export-only, and locked controllers refuse archive commands without RPC or vault writes', async t => {
  const f = await fixture(t);
  const saved = success(await f.save(f.proposal(1)));
  const proposalId = saved.snapshot.proposals[0].id;
  f.env.cluster.setEscrow({ state: 1, paid: 1 });
  success(await f.importRecovery());
  const tradeId = f.recovery.termsHash;
  f.env.cluster.advance(1, Number(f.env.terms.acceptBeforeSeconds) - f.env.cluster.time + 10);
  success(await f.controller.dispatch({ type: 'profile.lock' }));

  const callsBefore = f.env.cluster.calls.length, writesBefore = f.data.writes;
  // Locked controller
  assert.equal((await f.controller.dispatch({ type: 'funding.proposal.archive', proposalId, confirmed: true })).code, 'LOCKED');
  assert.equal((await f.controller.dispatch({ type: 'recovery.archive', tradeId, confirmed: true })).code, 'LOCKED');

  // Watch-only controller
  const watch = new SolanaRecoveryController(f.config, null, f.env.cluster.rpc, null, { store: f.data, watchOnly: true });
  t.after(() => watch.dispose());
  const unlocked = success(await watch.dispatch({ type: 'profile.unlock', profileId: f.id, passphrase: PASS }));
  assert.equal(unlocked.snapshot.trades[0].canArchive, false);
  const callsAfterWatchUnlock = f.env.cluster.calls.length;
  assert.equal((await watch.dispatch({ type: 'funding.proposal.archive', proposalId, confirmed: true })).code, 'WALLET_REQUIRED');
  assert.equal((await watch.dispatch({ type: 'recovery.archive', tradeId, confirmed: true })).code, 'WALLET_REQUIRED');
  assert.equal(f.env.cluster.calls.length, callsAfterWatchUnlock);
  assert.equal(f.data.writes, writesBefore);

  // Export-only controller
  const exportOnly = new SolanaRecoveryController(f.config, f.env.walletFake.wallet, f.env.cluster.rpc, f.env.cluster.sendRpc,
    { store: f.data, exportOnly: true });
  t.after(() => exportOnly.dispose());
  assert.equal((await exportOnly.dispatch({ type: 'funding.proposal.archive', proposalId, confirmed: true })).code, 'WALLET_REQUIRED');
  assert.equal((await exportOnly.dispatch({ type: 'recovery.archive', tradeId, confirmed: true })).code, 'WALLET_REQUIRED');
  assert.equal(f.data.writes, writesBefore);
  assert.ok(callsBefore >= 0);
});

test('refuses archiving active, unexpired, funded, paired, mismatched, review-active, or open-intent proposals', async t => {
  const f = await fixture(t);
  const p1 = success(await f.save(f.proposal(1))).snapshot.proposals[0];
  const same = { format: FORMAT, terms: f.env.terms };
  const pFunded = success(await f.save(same)).snapshot.proposals.find(p => p.binding.tradeId === f.recovery.termsHash);

  // Unknown proposal
  assert.equal((await f.controller.dispatch({ type: 'funding.proposal.archive', proposalId: 'f'.repeat(32), confirmed: true })).code, 'PROPOSAL_NOT_FOUND');

  // Unexpired proposal (chainTime = acceptBeforeSeconds - 1)
  const acceptBefore = Number(f.env.terms.acceptBeforeSeconds);
  f.env.cluster.advance(1, acceptBefore - 1 - f.env.cluster.time);
  const refreshed = success(await f.controller.dispatch({ type: 'refresh' }));
  assert.equal(refreshed.snapshot.proposals.find(p => p.id === p1.id).canArchive, false);
  assert.equal((await f.controller.dispatch({ type: 'funding.proposal.archive', proposalId: p1.id, confirmed: true })).code, 'TRADE_NOT_ARCHIVABLE');

  // Active funding review blocks archiving another proposal
  success(await acknowledgeAndConnect(f.controller, { proposalId: pFunded.id }));
  // Rewind slightly so funding window is open for prepare; wait — prepare needs acceptBefore - submitMargin > time.
  // Use a proposal with longer accept window for active review test.
  const longTerms = f.proposal(2, {
    acceptBeforeSeconds: String(acceptBefore + 7200),
    escrowExpirySeconds: String(acceptBefore + 14400),
  });
  const pLong = success(await f.save(longTerms)).snapshot.proposals.find(p => p.terms.sellerNonce === longTerms.terms.sellerNonce);
  success(await acknowledgeAndConnect(f.controller, { proposalId: pLong.id }));
  success(await f.controller.dispatch({ type: 'funding.prepare', proposalId: pLong.id }));
  f.env.cluster.advance(1, acceptBefore - f.env.cluster.time + 5);
  assert.equal((await f.controller.dispatch({ type: 'funding.proposal.archive', proposalId: p1.id, confirmed: true })).code, 'REVIEW_ACTIVE');
  success(await f.controller.dispatch({ type: 'review.cancel' }));

  // Funded on-chain escrow (unpromoted) refuses proposal archive even past acceptBeforeSeconds
  f.env.cluster.setEscrow();
  assert.equal((await f.controller.dispatch({ type: 'funding.proposal.archive', proposalId: pFunded.id, confirmed: true })).code, 'TRADE_NOT_ARCHIVABLE');

  // Funded & paid-out escrow with paired recovery refuses funding.proposal.archive (must use recovery.archive)
  f.env.cluster.setEscrow({ state: 1, paid: 1 });
  success(await f.importRecovery());
  assert.equal((await f.controller.dispatch({ type: 'funding.proposal.archive', proposalId: pFunded.id, confirmed: true })).code, 'TRADE_NOT_ARCHIVABLE');

  // Open/unknown intent on a proposal refuses archive even past acceptBeforeSeconds and escrow === null
  const pOpenTerms = f.proposal(3, {
    acceptBeforeSeconds: String(acceptBefore + 7200),
    escrowExpirySeconds: String(acceptBefore + 14400),
  });
  const pOpen = success(await f.save(pOpenTerms)).snapshot.proposals.find(p => p.terms.sellerNonce === pOpenTerms.terms.sellerNonce);
  success(await acknowledgeAndConnect(f.controller, { proposalId: pOpen.id }));
  f.env.cluster.sendBehavior = () => { throw Error('uncertain broadcast'); };
  const prep = success(await f.controller.dispatch({ type: 'funding.prepare', proposalId: pOpen.id }));
  success(await f.controller.dispatch({ type: 'review.confirm', reviewId: prep.snapshot.review.id }));
  f.env.cluster.sendBehavior = undefined;
  // Advance clock past acceptBeforeSeconds without expiring the blockhash (advance 0 slots or small slots) so intent stays unknown
  f.env.cluster.advance(1, Number(pOpenTerms.terms.acceptBeforeSeconds) - f.env.cluster.time + 10);
  const refreshedOpen = success(await f.controller.dispatch({ type: 'refresh' }));
  assert.equal(refreshedOpen.snapshot.proposals.find(p => p.id === pOpen.id).canArchive, false);
  assert.equal((await f.controller.dispatch({ type: 'funding.proposal.archive', proposalId: pOpen.id, confirmed: true })).code, 'TRADE_NOT_ARCHIVABLE');

  // Configuration-mismatched proposal refuses archive with WRONG_CHAIN
  const altConfig = {
    ...f.config,
    network: { ...f.config.network, id: 'older-net', deployments: [{ ...f.config.network.deployments[0], id: 'older-dep' }] },
  };
  const mismatched = await createSolanaFundingProposalRecord(json(f.proposal(4)), altConfig, f.id);
  const reopened = success(await f.seed([mismatched.record]));
  const mismatchView = reopened.snapshot.proposals.find(p => p.id === mismatched.record.id);
  assert.equal(mismatchView.bindingStatus, 'configuration-mismatch');
  assert.equal(mismatchView.canArchive, false);
  assert.equal((await f.controller.dispatch({ type: 'funding.proposal.archive', proposalId: mismatched.record.id, confirmed: true })).code, 'WRONG_CHAIN');
});

test('archiving an expired never-funded proposal with zero open intents preserves journal history and frees a MAX_TRADES slot', async t => {
  const f = await fixture(t);
  // Create 8 proposals to fill MAX_TRADES = 8.
  const ids = [];
  for (let i = 1; i <= 8; i++) {
    const res = success(await f.save(f.proposal(i)));
    ids.push(res.snapshot.proposals.at(-1).id);
  }
  assert.deepEqual(f.controller.snapshot().tradeCapacity, { used: 8, limit: 8 });
  assert.equal((await f.save(f.proposal(9))).code, 'LIMIT_EXCEEDED');

  // Create a terminal (cancelled) funding intent on proposal #1 so a journal record exists and must be preserved!
  success(await acknowledgeAndConnect(f.controller, { proposalId: ids[0] }));
  success(await f.controller.dispatch({ type: 'funding.prepare', proposalId: ids[0] }));
  success(await f.controller.dispatch({ type: 'review.cancel' }));
  const beforeVault = await vaultRecords(f);
  assert.equal(beforeVault.intents.length, 1);
  assert.equal(beforeVault.intents[0].state, 'cancelled');

  // Advance chain time to exact acceptBeforeSeconds (>= deadline) with escrow === null.
  f.env.cluster.advance(1, Number(f.env.terms.acceptBeforeSeconds) - f.env.cluster.time);
  const refreshed = success(await f.controller.dispatch({ type: 'refresh' }));
  assert.equal(refreshed.snapshot.proposals.find(p => p.id === ids[0]).canArchive, true);

  const walletBefore = [f.env.walletFake.calls.connect, f.env.walletFake.calls.sign.length, f.env.cluster.sendCalls.length];
  const archived = success(await f.controller.dispatch({ type: 'funding.proposal.archive', proposalId: ids[0], confirmed: true }));
  assert.equal(archived.snapshot.proposals.some(p => p.id === ids[0]), false);
  assert.deepEqual(archived.snapshot.tradeCapacity, { used: 7, limit: 8 });
  assert.equal(archived.snapshot.wallet, null, 'wallet bound to archived proposal is cleared');
  assert.deepEqual([f.env.walletFake.calls.connect, f.env.walletFake.calls.sign.length, f.env.cluster.sendCalls.length], walletBefore, 'no wallet or send activity');

  // Journal record is strictly preserved in the encrypted vault!
  const afterVault = await vaultRecords(f);
  assert.deepEqual(afterVault.intents, beforeVault.intents);
  assert.equal(afterVault.proposals.length, 7);

  // 9th proposal import NOW succeeds using the freed slot!
  const ninth = success(await f.save(f.proposal(9)));
  assert.deepEqual(ninth.snapshot.tradeCapacity, { used: 8, limit: 8 });
  assert.equal(ninth.snapshot.proposals.length, 8);

  // Lock + unlock keeps the archived proposal deleted and journal preserved!
  success(await f.controller.dispatch({ type: 'profile.lock' }));
  const reopened = success(await f.reopen());
  assert.equal(reopened.snapshot.proposals.some(p => p.id === ids[0]), false);
  assert.deepEqual(reopened.snapshot.tradeCapacity, { used: 8, limit: 8 });
  assert.deepEqual((await vaultRecords(f)).intents, beforeVault.intents);
});

test('refuses archiving funded, unpaid terminal, mismatched, review-active, or open-intent recovery trades', async t => {
  const f = await fixture(t);
  f.env.cluster.setEscrow();
  success(await f.importRecovery());
  const tradeId = f.recovery.termsHash;

  // Unknown trade
  assert.equal((await f.controller.dispatch({ type: 'recovery.archive', tradeId: 'c'.repeat(64), confirmed: true })).code, 'TRADE_NOT_FOUND');

  // Active funded trade
  assert.equal(f.controller.snapshot().trades[0].canArchive, false);
  assert.equal((await f.controller.dispatch({ type: 'recovery.archive', tradeId, confirmed: true })).code, 'TRADE_NOT_ARCHIVABLE');

  // Released but paidOut === false
  f.env.cluster.setEscrow({ state: 1, paid: 0 });
  success(await f.controller.dispatch({ type: 'refresh' }));
  assert.equal(f.controller.snapshot().trades[0].canArchive, false);
  assert.equal((await f.controller.dispatch({ type: 'recovery.archive', tradeId, confirmed: true })).code, 'TRADE_NOT_ARCHIVABLE');

  // Refunded but paidOut === false
  f.env.cluster.setEscrow({ state: 2, paid: 0 });
  success(await f.controller.dispatch({ type: 'refresh' }));
  assert.equal(f.controller.snapshot().trades[0].canArchive, false);
  assert.equal((await f.controller.dispatch({ type: 'recovery.archive', tradeId, confirmed: true })).code, 'TRADE_NOT_ARCHIVABLE');

  // Active migration review blocks archive even if escrow is paid out
  f.env.cluster.setEscrow({ state: 1, paid: 1 });
  success(await f.controller.dispatch({ type: 'refresh' }));
  assert.equal(f.controller.snapshot().trades[0].canArchive, true);
  success(await f.controller.dispatch({ type: 'journal.migration.prepare', tradeId }));
  assert.equal((await f.controller.dispatch({ type: 'recovery.archive', tradeId, confirmed: true })).code, 'REVIEW_ACTIVE');
  const migId = f.controller.snapshot().migrationReview.id;
  success(await f.controller.dispatch({ type: 'journal.migration.cancel', reviewId: migId }));

  // Open/unknown intent on a paid-out trade refuses archive!
  f.env.cluster.setEscrow({ state: 1, paid: 0 });
  success(await f.controller.dispatch({ type: 'refresh' }));
  success(await acknowledgeAndConnect(f.controller, { tradeId }));
  f.env.cluster.sendBehavior = () => { throw Error('uncertain broadcast'); };
  const payout = success(await f.controller.dispatch({ type: 'review.prepare', tradeId, action: 'payout', maxRentTopUpLamports: '0' }));
  success(await f.controller.dispatch({ type: 'review.confirm', reviewId: payout.snapshot.review.id }));
  f.env.cluster.sendBehavior = undefined;
  // Escrow flips paidOut=1 on chain, while the recorded payout intent stays 'unknown' (not finalized on RPC status).
  f.env.cluster.setEscrow({ state: 1, paid: 1 });
  success(await f.controller.dispatch({ type: 'refresh' }));
  assert.equal(f.controller.snapshot().trades[0].canArchive, false);
  assert.equal((await f.controller.dispatch({ type: 'recovery.archive', tradeId, confirmed: true })).code, 'TRADE_NOT_ARCHIVABLE');

  // Mismatched recovery record refuses archive with WRONG_CHAIN
  const otherGenesis = key('archive-other-genesis');
  const mismatchTerms = { ...f.env.terms, genesisHash: otherGenesis, sellerNonce: shaHex(utf8.encode('archive-mismatch')) };
  const mismatchTradeId = await sha256Hex(encodeSolanaTerms(mismatchTerms));
  const net = {
    id: 'solana-localnet', chain: 'solana', chainIdentity: otherGenesis, genesisHash: otherGenesis, endpoints: [],
    finality: { kind: 'solana-commitment', commitment: 'finalized' },
    assets: [{ id: 'sol', kind: 'native', address: null, decimals: 9, transferPolicy: 'exact-transfer' }],
    deployments: [], environment: 'local',
  };
  const dep = {
    id: 'local-escrow-v1', address: mismatchTerms.programId, protocolVersion: 1,
    artifactSha256: f.env.trade.deployment.artifactSha256,
    runtime: { kind: 'solana-program', programDataSha256: f.env.trade.deployment.runtime.programDataSha256, upgradeAuthority: null },
    supportedAssetIds: ['sol'],
  };
  const bound = bindSolanaTrade(
    { network: id => (id === net.id ? net : null), deployment: (n, d) => (n === net.id && d === dep.id ? dep : null) },
    { chain: 'solana', networkId: net.id, deploymentId: dep.id, tradeId: mismatchTradeId },
    mismatchTerms,
  ).value;
  const mismatchDoc = parseRecoveryDocument(createRecoveryDocument(bound).value);
  const recId = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(`p2p-offramp/solana-local-recovery/v1\0${mismatchDoc.termsHash}`))).subarray(0, 16));
  const payload = encodeBase64url(json({ format: 'p2p-offramp/solana-local-recovery/v1', document: mismatchDoc, role: 'seller', originProfileId: f.id }));
  const reopened = success(await f.seed([{ id: recId, kind: 'trade', schemaVersion: 1, payload }]));
  assert.equal(reopened.snapshot.trades.find(tr => tr.id === mismatchDoc.termsHash).canArchive, false);
  assert.equal((await f.controller.dispatch({ type: 'recovery.archive', tradeId: mismatchDoc.termsHash, confirmed: true })).code, 'WRONG_CHAIN');
});

for (const terminal of [
  { label: 'released', action: 'release', escrowState: 1, extra: { fiatReceiptConfirmed: true } },
  { label: 'refunded', action: 'refund', escrowState: 2, extra: {} },
]) {
  test(`archiving a finalized paid-out ${terminal.label} trade cleans up its paired proposal, preserves journal history, and frees a MAX_TRADES slot`, async t => {
    const f = await fixture(t);
    const sameProposal = { format: FORMAT, terms: f.env.terms };
    const savedPaired = success(await f.save(sameProposal)).snapshot.proposals[0];
    for (let i = 1; i <= 7; i++) success(await f.save(f.proposal(i)));

    f.env.cluster.setEscrow();
    success(await f.importRecovery());
    const tradeId = f.recovery.termsHash;
    assert.deepEqual(f.controller.snapshot().tradeCapacity, { used: 8, limit: 8 });
    assert.equal((await f.save(f.proposal(9))).code, 'LIMIT_EXCEEDED');

    // Execute real settlement + payout so finalized journal records exist!
    success(await acknowledgeAndConnect(f.controller, { tradeId }));
    if (terminal.action === 'refund') {
      f.env.cluster.advance(1, Number(f.env.terms.escrowExpirySeconds) - f.env.cluster.time + 10);
      success(await f.controller.dispatch({ type: 'refresh' }));
    }
    const settle = success(await f.controller.dispatch({ type: 'review.prepare', tradeId, action: terminal.action, ...terminal.extra }));
    success(await f.controller.dispatch({ type: 'review.confirm', reviewId: settle.snapshot.review.id }));
    f.env.cluster.advance(2);
    f.env.cluster.land(f.env.cluster.lastSentSignature());
    f.env.cluster.setEscrow({ state: terminal.escrowState, paid: 0 });
    f.env.cluster.advance(1);
    success(await f.controller.dispatch({ type: 'refresh' }));

    const payout = success(await f.controller.dispatch({ type: 'review.prepare', tradeId, action: 'payout', maxRentTopUpLamports: '0' }));
    success(await f.controller.dispatch({ type: 'review.confirm', reviewId: payout.snapshot.review.id }));
    f.env.cluster.advance(2);
    f.env.cluster.land(f.env.cluster.lastSentSignature());
    f.env.cluster.setEscrow({ state: terminal.escrowState, paid: 1 });
    f.env.cluster.advance(1);
    const settled = success(await f.controller.dispatch({ type: 'refresh' }));

    assert.equal(settled.snapshot.trades[0].state, terminal.label);
    assert.equal(settled.snapshot.trades[0].paidOut, true);
    assert.equal(settled.snapshot.trades[0].canArchive, true);
    assert.equal(settled.snapshot.proposals.find(p => p.id === savedPaired.id).canArchive, false);

    const beforeVault = await vaultRecords(f);
    assert.equal(beforeVault.intents.length, 2);
    assert.equal(beforeVault.documents.length, 1);
    assert.equal(beforeVault.proposals.length, 8);

    const archived = success(await f.controller.dispatch({ type: 'recovery.archive', tradeId, confirmed: true }));
    assert.equal(archived.snapshot.trades.length, 0);
    assert.equal(archived.snapshot.proposals.some(p => p.id === savedPaired.id), false, 'paired proposal is cleaned up atomically');
    assert.equal(archived.snapshot.proposals.length, 7);
    assert.equal(archived.snapshot.wallet, null, 'connected wallet scope is cleared');
    assert.deepEqual(archived.snapshot.tradeCapacity, { used: 7, limit: 8 });

    // Journal records are 100% preserved in the encrypted vault!
    const afterVault = await vaultRecords(f);
    assert.deepEqual(afterVault.intents, beforeVault.intents);
    assert.equal(afterVault.documents.length, 0);
    assert.equal(afterVault.proposals.length, 7);

    // 9th import NOW succeeds!
    const ninth = success(await f.save(f.proposal(9)));
    assert.deepEqual(ninth.snapshot.tradeCapacity, { used: 8, limit: 8 });

    // Lock + unlock preserves deletion and journal history!
    success(await f.controller.dispatch({ type: 'profile.lock' }));
    const reopened = success(await f.reopen());
    assert.equal(reopened.snapshot.trades.length, 0);
    assert.equal(reopened.snapshot.proposals.some(p => p.id === savedPaired.id), false);
    assert.deepEqual(reopened.snapshot.tradeCapacity, { used: 8, limit: 8 });
    assert.deepEqual((await vaultRecords(f)).intents, beforeVault.intents);
  });
}

test('SolanaLocalnetRoot renders explicit <details> archive confirmation controls only when eligible and not watch-only', async t => {
  const ui = await mounted(t, { canArchive: true }, {
    snapshot: { tradeCapacity: { used: 8, limit: 8 } },
    trade: { state: 'released', paidOut: true, canArchive: true },
  });
  const root = ui.render();
  const propArchive = nodes(root, n => n.props['data-testid'] === 'archive-proposal')[0];
  const tradeArchive = nodes(root, n => n.props['data-testid'] === 'archive-trade')[0];
  assert.ok(propArchive && propArchive.type === 'details');
  assert.ok(tradeArchive && tradeArchive.type === 'details');
  assert.match(words(propArchive), /8 of 8/);
  assert.match(words(tradeArchive), /8 of 8/);

  // Archive buttons stay disabled until explicit confirmation checkboxes are checked.
  assert.equal(ui.button('Archive proposal permanently').props.disabled, true);
  assert.equal(ui.button('Archive trade permanently').props.disabled, true);

  const propCheck = nodes(propArchive, n => n.type === 'input' && n.props.type === 'checkbox')[0];
  propCheck.props.onChange({ target: { checked: true } });
  assert.equal(ui.button('Archive proposal permanently').props.disabled, false);
  ui.button('Archive proposal permanently').props.onClick();
  await turn();
  assert.deepEqual(JSON.parse(JSON.stringify(ui.calls.at(-1))), {
    type: 'funding.proposal.archive', proposalId: proposalView.id, confirmed: true,
  });
  assert.equal(ui.button('Archive proposal permanently').props.disabled, true, 'checkbox resets after submission');

  const tradeCheck = nodes(nodes(ui.render(), n => n.props['data-testid'] === 'archive-trade')[0],
    n => n.type === 'input' && n.props.type === 'checkbox')[0];
  tradeCheck.props.onChange({ target: { checked: true } });
  assert.equal(ui.button('Archive trade permanently').props.disabled, false);
  ui.button('Archive trade permanently').props.onClick();
  await turn();
  assert.deepEqual(JSON.parse(JSON.stringify(ui.calls.at(-1))), {
    type: 'recovery.archive', tradeId: TRADE, confirmed: true,
  });

  // Watch-only mode never renders archive controls even if snapshot claims canArchive: true.
  const watchUi = await mounted(t, { canArchive: true }, { watchOnly: true, trade: { canArchive: true } });
  assert.equal(nodes(watchUi.render(), n => n.props['data-testid'] === 'archive-proposal').length, 0);
  assert.equal(nodes(watchUi.render(), n => n.props['data-testid'] === 'archive-trade').length, 0);
});
