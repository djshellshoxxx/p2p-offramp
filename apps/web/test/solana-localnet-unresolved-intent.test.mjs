import { acknowledgeAndConnect } from '../../../scripts/lib/solana-localnet-manual-risk.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SolanaRecoveryController } from '../src/solana-localnet/controller.ts';
import { readSolanaBrowserVaultRecords } from '../../../scripts/lib/solana-localnet-send-evidence.mjs';
import { fixture, success, PASS } from './solana-funding-flow-support.mjs';
import { mounted, nodes, words, TRADE } from './solana-funding-flow-ui-support.mjs';

const NEXT = 'synthetic independent recovery passphrase';
const external = f => [f.env.walletFake.calls.connect, f.env.walletFake.calls.sign.length, f.env.cluster.sendCalls.length];
const records = async (f, id, pass) => (await readSolanaBrowserVaultRecords(await f.read(id, pass))).intents;
const refresh = async controller => success(await controller.dispatch({ type: 'refresh' })).snapshot;
const confirm = async (controller, command) => {
  const prepared = success(await controller.dispatch({ type: 'review.prepare', ...command }));
  return controller.dispatch({ type: 'review.confirm', reviewId: prepared.snapshot.review.id });
};
/** The transaction expired and the node dropped every block that could show whether it landed. */
function loseHistory(f, record) {
  f.env.cluster.advance(Number(record.lastValidBlockHeight) + 1 - f.env.cluster.height);
  f.env.cluster.firstAvailableBlock = Number(record.blockhashSlot) + 1;
}
async function sent(t, action) {
  const f = await fixture(t), tradeId = f.recovery.termsHash;
  f.env.cluster.setEscrow(action === 'payout' ? { state: 1 } : {}); success(await f.importRecovery());
  success(await acknowledgeAndConnect(f.controller, { tradeId }));
  success(await confirm(f.controller, action === 'release' ? { tradeId, action, fiatReceiptConfirmed: true }
    : { tradeId, action, maxRentTopUpLamports: '0' }));
  const [record] = await records(f); assert.equal(record.state, 'sent');
  return { ...f, tradeId, record };
}
const reopened = (t, f) => {
  const controller = new SolanaRecoveryController(f.config, f.env.walletFake.wallet, f.env.cluster.rpc, f.env.cluster.sendRpc, { store: f.data });
  t.after(() => controller.dispose()); return controller;
};
const watching = (t, f) => {
  const controller = new SolanaRecoveryController(f.config, null, f.env.cluster.rpc, null, { store: f.data, watchOnly: true });
  t.after(() => controller.dispose()); return controller;
};

for (const [action, landed] of [['release', true], ['release', false], ['payout', true], ['payout', false]])
  test(`${action} ${landed ? 'landed' : 'did not land'} and the history is gone: the view explains it and nothing is written`, async t => {
    const f = await sent(t, action);
    if (landed) f.env.cluster.setEscrow(action === 'release' ? { state: 1 } : { state: 1, paid: 1 });
    loseHistory(f, f.record);
    const row = structuredClone(f.data.rows.get(f.id)), writes = f.data.writes, before = external(f), snapshot = await refresh(f.controller);
    const [trade] = snapshot.trades;
    assert.equal(snapshot.error, null); assert.equal(trade.intents[0].state, 'sent');
    assert.deepEqual(trade.intentDiagnostics, [{ intentId: f.record.intentId, reason: 'expired-history-unavailable',
      effect: landed ? 'visible' : 'absent', observedSlot: String(f.env.cluster.slot),
      historyFromSlot: String(Number(f.record.blockhashSlot) + 1), requiredSlot: f.record.blockhashSlot }]);
    assert.equal(trade.canRelease || trade.canRefund || trade.canPayout || trade.intents.some(i => i.canRebuild), false, 'the open record still blocks this profile');
    assert.deepEqual(f.data.rows.get(f.id), row); assert.equal(f.data.writes, writes); assert.deepEqual(external(f), before);
    // The same profile without a wallet tells the same story.
    f.controller.dispose(); const w = watching(t, f);
    const seen = success(await w.dispatch({ type: 'profile.unlock', profileId: f.id, passphrase: PASS })).snapshot.trades[0];
    assert.deepEqual(seen.intentDiagnostics, trade.intentDiagnostics);
    assert.deepEqual(f.data.rows.get(f.id), row); assert.deepEqual(external(f), before);
  });

test('the suggested route works: a new profile imports the exported document and pays out while the old record stays', async t => {
  const f = await sent(t, 'release'); f.env.cluster.setEscrow({ state: 1 }); loseHistory(f, f.record);
  assert.equal((await refresh(f.controller)).trades[0].intentDiagnostics[0].effect, 'visible');
  const text = success(await f.controller.dispatch({ type: 'recovery.export', tradeId: f.tradeId })).recoveryJson;
  success(await f.controller.dispatch({ type: 'profile.lock' }));
  const row = structuredClone(f.data.rows.get(f.id));
  const id = success(await f.controller.dispatch({ type: 'profile.create', passphrase: NEXT })).snapshot.profileId;
  const [trade] = success(await f.controller.dispatch({ type: 'recovery.import', text, role: 'seller' })).snapshot.trades;
  assert.deepEqual(trade.intents, []); assert.deepEqual(trade.intentDiagnostics, []);
  success(await acknowledgeAndConnect(f.controller, { tradeId: f.tradeId }));
  success(await confirm(f.controller, { tradeId: f.tradeId, action: 'payout', maxRentTopUpLamports: '0' }));
  assert.equal(f.env.cluster.sendCalls.length, 2, 'one release and one payout');
  assert.deepEqual((await records(f, id, NEXT)).map(r => `${r.action}:${r.state}`), ['payout:sent']);
  assert.deepEqual(f.data.rows.get(f.id), row, 'the first profile is untouched');
});

test('a full history settles the record and removes the explanation', async t => {
  const f = await sent(t, 'release'); loseHistory(f, f.record);
  assert.equal((await refresh(f.controller)).trades[0].intentDiagnostics.length, 1);
  f.env.cluster.firstAvailableBlock = 0;
  const [trade] = (await refresh(f.controller)).trades;
  assert.equal(trade.intents[0].state, 'dropped'); assert.deepEqual(trade.intentDiagnostics, []); assert.equal(trade.intents[0].canRebuild, true);
});

test('an offline refresh claims no reason, and a failed explanation read never hides the escrow or an exit', async t => {
  const f = await sent(t, 'release'); loseHistory(f, f.record); await refresh(f.controller);
  f.env.cluster.handle = () => { throw Error('SECRET offline'); };
  const offline = await refresh(f.controller);
  assert.deepEqual(offline.trades[0].intentDiagnostics, []); assert.equal(offline.trades[0].state, 'unverified'); assert.ok(offline.error);
  // Every read before the explanation succeeds; only the escrow read made for it fails.
  let history = false;
  f.env.cluster.handle = input => {
    if (input.method === 'getFirstAvailableBlock') history = true;
    if (history && input.method === 'getMultipleAccounts') throw Error('SECRET offline');
  };
  const partial = await refresh(f.controller), [trade] = partial.trades;
  assert.equal(partial.error, null); assert.equal(trade.state, 'funded'); assert.equal(trade.exitReasons.release, 'open');
  assert.deepEqual([trade.intentDiagnostics[0].effect, trade.intentDiagnostics[0].observedSlot], ['unknown', null]);
  assert.doesNotMatch(JSON.stringify(partial), /SECRET/);
});

test('locking while the explanation is read reveals nothing', async t => {
  const f = await sent(t, 'release'); loseHistory(f, f.record);
  let history = false, locking;
  f.env.cluster.handle = input => {
    if (input.method === 'getFirstAvailableBlock') history = true;
    if (history && input.method === 'getMultipleAccounts') locking ??= f.controller.dispatch({ type: 'profile.lock' });
  };
  const result = await f.controller.dispatch({ type: 'refresh' }); await locking;
  assert.equal(result.ok, false); assert.equal(f.controller.snapshot().phase, 'locked'); assert.deepEqual(f.controller.snapshot().trades, []);
  assert.deepEqual((await records(f)).map(r => r.state), ['sent']);
});

test('a restored unsigned release marked dropped is annotated when another device released the escrow', async t => {
  for (const landed of [true, false]) {
    const f = await fixture(t), tradeId = f.recovery.termsHash; f.env.cluster.setEscrow(); success(await f.importRecovery());
    success(await acknowledgeAndConnect(f.controller, { tradeId }));
    success(await f.controller.dispatch({ type: 'review.prepare', tradeId, action: 'release', fiatReceiptConfirmed: true }));
    const [record] = await records(f), bytes = success(await f.controller.dispatch({ type: 'backup.export' })).backupBytes;
    f.controller.dispose(); if (landed) f.env.cluster.setEscrow({ state: 1 });
    f.env.cluster.advance(Number(record.lastValidBlockHeight) + 1 - f.env.cluster.height);
    const next = reopened(t, f), before = external(f);
    success(await next.dispatch({ type: 'backup.restore', bytes, sourcePassphrase: PASS, destinationPassphrase: NEXT }));
    const [trade] = (await refresh(next)).trades;
    assert.equal(trade.intents[0].state, 'dropped', 'the stored state is unchanged');
    assert.deepEqual(trade.intentDiagnostics.map(d => [d.intentId, d.reason, d.effect]), landed ? [[record.intentId, 'dropped-effect-visible', 'visible']] : []);
    assert.deepEqual(external(f), before);
    if (landed) {
      success(await acknowledgeAndConnect(next, { tradeId }));
      assert.equal(next.snapshot().trades[0].canPayout, true, 'the payout available today stays available');
    }
  }
});

test('an uncertain funding is explained on the proposal, and on the trade once its escrow is visible', async t => {
  const f = await fixture(t), [{ id: proposalId }] = success(await f.save({ ...f.proposal(), terms: f.env.terms })).snapshot.proposals;
  success(await acknowledgeAndConnect(f.controller, { proposalId }));
  const review = success(await f.controller.dispatch({ type: 'funding.prepare', proposalId })).snapshot.review;
  success(await f.controller.dispatch({ type: 'review.confirm', reviewId: review.id }));
  const [record] = await records(f); assert.equal(record.state, 'sent'); loseHistory(f, record);
  const before = external(f), absent = await refresh(f.controller);
  assert.deepEqual(absent.trades, []); assert.equal(absent.proposals[0].intents[0].state, 'sent');
  assert.deepEqual(absent.proposals[0].intentDiagnostics.map(d => [d.intentId, d.reason, d.effect]), [[record.intentId, 'expired-history-unavailable', 'absent']]);
  f.env.cluster.setEscrow();
  const funded = await refresh(f.controller);
  assert.deepEqual(funded.trades[0].intentDiagnostics.map(d => [d.intentId, d.effect]), [[record.intentId, 'visible']], 'shown on the first view of the promoted trade');
  assert.deepEqual((await records(f)).map(r => r.state), ['sent']); assert.deepEqual(external(f), before);
});

const INTENT = 'intent-under-test';
const why = (changes = {}) => ({ intentId: INTENT, reason: 'expired-history-unavailable', effect: 'visible', observedSlot: '900', historyFromSlot: '501', requiredSlot: '500', ...changes });
const intent = (changes = {}) => ({ id: INTENT, action: 'release', state: 'sent', signature: 'public-signature', canRebuild: false, ...changes });
const panels = ui => nodes(ui.render(), n => n.props['data-intent-diagnostic'] !== undefined);
const rendered = async (t, diagnostic, record = {}, options = {}) => {
  const ui = await mounted(t, {}, { ...options, trade: { intents: [intent(record)], intentDiagnostics: [diagnostic] } });
  const [panel, ...rest] = panels(ui); assert.ok(panel, 'the explanation is shown'); assert.equal(rest.length, 0);
  return { ui, panel, text: words(panel) };
};
const OVERCLAIM = /was sent successfully|has been cancelled|safe to cancel|did not land\b|resend|fiat/i;

test('the panel names the reason, both slots, the observation and the independent route', async t => {
  const { ui, panel, text } = await rendered(t, why());
  assert.equal(panel.props['data-intent-diagnostic'], 'expired-history-unavailable'); assert.equal(panel.props['data-effect'], 'visible');
  assert.match(text, /expired/); assert.match(text, /cannot show whether it landed/); assert.match(text, /starts at slot 501/); assert.match(text, /back to slot 500/);
  assert.match(text, /At finalized slot 900 the escrow was released\./); assert.match(text, /does not prove that this transaction did it/);
  assert.match(text, /Refreshing against the same history will not settle it/);
  assert.match(text, /Export public recovery JSON/); assert.match(text, /create a new profile/); assert.match(text, /full history/);
  assert.doesNotMatch(text, OVERCLAIM); assert.equal(nodes(panel, n => n.type === 'button').length, 0, 'the explanation offers no action of its own');
  assert.ok(ui.button('Export public recovery JSON'));
});

test('each effect and action reads truthfully', async t => {
  for (const [action, effect, expected] of [
    ['release', 'absent', /At finalized slot 900 the escrow was not released\./], ['refund', 'visible', /the escrow was refunded\./], ['refund', 'absent', /the escrow was not refunded\./],
    ['payout', 'absent', /the escrow was not paid out\./], ['fund', 'visible', /the escrow existed\./],
  ]) {
    const { text } = await rendered(t, why({ effect }), { action });
    assert.match(text, expected, `${action} ${effect}`); assert.match(text, /create a new profile/); assert.doesNotMatch(text, OVERCLAIM);
  }
  const unknown = await rendered(t, why({ effect: 'unknown', observedSlot: null }));
  assert.match(unknown.text, /could not be checked after the expiry\. Refresh finalized state/); assert.doesNotMatch(unknown.text, /null|slot 900/);
  const paid = await rendered(t, why(), { action: 'payout' });
  assert.match(paid.text, /the escrow was paid out\./); assert.match(paid.text, /Nothing is left to pay out/); assert.doesNotMatch(paid.text, /create a new profile/);
});

const byTestId = (ui, id) => words(nodes(ui.render(), n => n.props['data-testid'] === id)[0]);
const REFRESH_SETTLES = /refresh finalized state (?:until|and wait|and read)/i;

test('once the escrow has paid out, no panel sends the person to a new profile', async t => {
  for (const [state, action, effect, sentence] of [['released', 'release', 'visible', /the escrow was released\./], ['refunded', 'refund', 'visible', /the escrow was refunded\./],
    ['released', 'payout', 'visible', /the escrow was paid out\./], ['refunded', 'release', 'absent', /the escrow was not released\./], ['released', 'fund', 'visible', /the escrow existed\./]]) {
    for (const watchOnly of [false, true]) {
      const ui = await mounted(t, {}, { watchOnly, trade: { state, paidOut: true, exitReasons: { release: 'not-funded', refund: 'not-funded', payout: 'paid-out' },
        intents: [intent({ action })], intentDiagnostics: [why({ effect })] } });
      const text = words(panels(ui)[0]);
      assert.match(text, sentence); assert.match(text, /Nothing is left to pay out/); assert.match(text, /full history/);
      assert.doesNotMatch(text, /create a new profile|exits the escrow still allows|wallet selected/, `${action} ${state}`); assert.doesNotMatch(text, OVERCLAIM);
      assert.match(byTestId(ui, 'exit-notes'), /already paid out/);
    }
  }
  // Until the finalized read shows the payout, the independent route stays.
  const { ui, text } = await rendered(t, why()); assert.match(text, /create a new profile/); assert.doesNotMatch(text, /Nothing is left/);
  assert.doesNotMatch(text, /Watch-only mode/, 'the wallet view names no watch-only limit');
  ui.changeTrade({ paidOut: true }); assert.doesNotMatch(words(panels(ui)[0]), /create a new profile/);
});

test('the exit note, the fund status and the panel agree that refreshing does not settle the record', async t => {
  const trade = { state: 'released', exitReasons: { release: 'not-funded', refund: 'not-funded', payout: 'open' }, intents: [intent()], intentDiagnostics: [why()] };
  const ui = await mounted(t, {}, { trade }), note = () => byTestId(ui, 'exit-notes');
  assert.match(words(panels(ui)[0]), /Refreshing against the same history will not settle it/);
  for (const fields of [{}, { manualRiskAcknowledged: false }]) {
    ui.changeTrade(fields);
    assert.match(note(), /cannot settle an earlier transaction.*Do not start another one.*Refreshing will not change that.*transaction list below/);
    assert.doesNotMatch(note(), REFRESH_SETTLES); assert.doesNotMatch(note(), /Connect the|Acknowledge the/, 'neither step would open this exit');
  }
  const status = nodes(ui.render(), n => n.props['data-fund-state'] !== undefined).at(-1);
  assert.equal(status.props['data-fund-state'], 'unresolved'); assert.match(words(status), /Do not repeat it/); assert.doesNotMatch(words(status), REFRESH_SETTLES);
  // Without that proof a refresh is still the right step.
  ui.changeTrade({ manualRiskAcknowledged: true, intentDiagnostics: [] }); ui.emit({ wallet: { address: 'seller-wallet', tradeId: TRADE } });
  assert.match(note(), /has not settled yet.*Refresh finalized state until it shows finalized, failed or dropped/);
  const settledOnly = [{ ...intent(), state: 'dropped', signature: null }];
  ui.changeTrade({ intents: settledOnly, intentDiagnostics: [why({ reason: 'dropped-effect-visible', historyFromSlot: null })] });
  assert.doesNotMatch(note(), /cannot settle an earlier transaction/, 'a settled record blocks nothing');
});

test('a proposal whose funding outcome this history cannot show is unresolved, and says nothing about a missing escrow it did not see', async t => {
  const fund = [{ ...intent({ action: 'fund' }), replacementOf: null }];
  const ui = await mounted(t, { intents: fund, intentDiagnostics: [why({ effect: 'unknown', observedSlot: null })] });
  const [status] = nodes(ui.render(), n => n.props['data-fund-state'] !== undefined), text = words(panels(ui)[0]);
  assert.equal(status.props['data-fund-state'], 'unresolved'); assert.match(words(status), /Do not repeat it/); assert.doesNotMatch(words(status), REFRESH_SETTLES);
  assert.match(text, /could not be checked after the expiry/); assert.doesNotMatch(text, /nothing to recover|no escrow existed|create a new profile/);
  ui.changeProposal({ intentDiagnostics: [] });
  assert.equal(nodes(ui.render(), n => n.props['data-fund-state'] !== undefined)[0].props['data-fund-state'], 'awaiting-confirmation');
});

test('a proposal keeps no explanation after a refresh that could not read the chain', async t => {
  const f = await fixture(t), [{ id: proposalId }] = success(await f.save({ ...f.proposal(), terms: f.env.terms })).snapshot.proposals;
  success(await acknowledgeAndConnect(f.controller, { proposalId }));
  const { review } = success(await f.controller.dispatch({ type: 'funding.prepare', proposalId })).snapshot;
  success(await f.controller.dispatch({ type: 'review.confirm', reviewId: review.id }));
  const [record] = await records(f); loseHistory(f, record);
  assert.equal((await refresh(f.controller)).proposals[0].intentDiagnostics.length, 1);
  f.env.cluster.handle = () => { throw Error('SECRET offline'); };
  const offline = await refresh(f.controller);
  assert.deepEqual(offline.proposals[0].intentDiagnostics, []); assert.equal(offline.proposals[0].state, 'unverified'); assert.ok(offline.error);
});

test('a dropped record with a visible effect is annotated without a claim about the sender', async t => {
  const { text } = await rendered(t, why({ reason: 'dropped-effect-visible', historyFromSlot: null }), { state: 'dropped', signature: null });
  assert.match(text, /At finalized slot 900 the escrow was released/); assert.match(text, /no signature/); assert.match(text, /cannot tell which transaction did it/);
  assert.match(text, /Do not start this release again/); assert.doesNotMatch(text, /null|full history/); assert.doesNotMatch(text, OVERCLAIM);
});

test('an uncertain funding with no escrow points only to a full history, on the proposal', async t => {
  const ui = await mounted(t, { intents: [{ ...intent({ action: 'fund' }), replacementOf: null }], intentDiagnostics: [why({ effect: 'absent' })] });
  const [panel] = panels(ui), text = words(panel);
  assert.match(text, /At finalized slot 900 no escrow existed\./); assert.match(text, /there is nothing to recover/); assert.match(text, /full history/);
  assert.doesNotMatch(text, /create a new profile|Export public recovery JSON/); assert.equal(ui.button('Review funding').props.disabled, true);
  const retained = await mounted(t, { recoveryRetained: true, intents: [{ ...intent({ action: 'fund' }), replacementOf: null }], intentDiagnostics: [why()] });
  assert.equal(panels(retained).length, 0, 'the settlement section carries it once a recovery document is retained');
});

test('watch-only shows the same explanation and says where a signature is possible', async t => {
  const { ui, text } = await rendered(t, why(), {}, { watchOnly: true });
  assert.match(text, /cannot show whether it landed/); assert.match(text, /Watch-only mode cannot sign/); assert.match(text, /with a wallet selected/);
  assert.equal(ui.calls.some(call => /review|wallet|cancel/.test(call.type)), false);
});

test('an explained record keeps its own row and settled trades show no panel', async t => {
  const other = { ...intent(), id: 'settled', state: 'finalized' };
  const ui = await mounted(t, {}, { trade: { intents: [other, intent()], intentDiagnostics: [why(), why({ intentId: 'unlisted' })] } });
  assert.equal(panels(ui).length, 1);
  const rows = nodes(ui.render(), n => n.type === 'li' && nodes(n, x => x.props['data-intent-diagnostic'] !== undefined).length > 0);
  assert.equal(rows.length, 1); assert.match(words(rows[0]), /^release: sent/);
  assert.equal(panels(await mounted(t, {}, { trade: { id: TRADE, intents: [other] } })).length, 0, 'a snapshot without the field renders');
});
