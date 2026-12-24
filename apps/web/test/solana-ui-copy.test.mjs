import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { mounted, nodes, words, helpers as H, TRADE } from './solana-funding-flow-ui-support.mjs';

// Maintained TSX handlers with controlled client results. Nothing here claims a native browser, Worker, wallet or chain run.
const T = 1_800_000_000_000;
const CHAIN = '1793782800', DEADLINE = '1793786400';
const exits = (release, refund, payout) => ({ release, refund, payout });
const settlement = ui => nodes(ui.render(), n => n.props['data-trade-id'] === TRADE)[0];
const byTestId = (ui, id) => nodes(ui.render(), n => n.props['data-testid'] === id);
const alerts = ui => nodes(ui.render(), n => n.props.role === 'alert');
const review = (fields = {}) => ({ id: 'e'.repeat(32), action: 'release', expiresAtMs: T + 12000, monotonicExpiresAtMs: 1e15, fields: [{ label: 'Action', value: 'release' }],
  walletRequest: { method: 'signTransaction', account: 'w', chain: 'solana:localnet', transaction: '' }, ...fields });
const migration = (fields = {}) => ({ id: 'f'.repeat(32), expiresAtMs: T + 30000, revision: 3, recordCount: 2, fromVersion: 1, toVersion: 2, requiresUpgradedReader: true,
  binding: { chain: 'solana', networkId: 'local', deploymentId: 'original', tradeId: TRADE }, ...fields });
const open = { deadlineSeconds: DEADLINE, chainTimeSeconds: CHAIN, releaseMarginSeconds: '300', exitReasons: exits('open', 'before-deadline', 'not-terminal') };

test('the deadline reads as a UTC date beside the chain second, with the time left counted in finalized chain time', async t => {
  const ui = await mounted(t, {}, { trade: open }), text = words(settlement(ui));
  assert.match(text, /Deadline2026-11-04 10:00:00 UTC \(chain second 1793786400\)/);
  assert.match(text, /Refund opens in ~3600 s \(1 h 0 min\) of finalized chain time\./);
  assert.match(text, /Release stays open for ~3300 s \(55 min\) more of finalized chain time\. It closes 300 s before the deadline\./);
  assert.match(text, /not this device's clock/); assert.match(text, /lags the live chain/);
  assert.equal(byTestId(ui, 'deadline-notes').length, 1);
});

test('inside the gap window the page says neither release nor refund can be sent, and the buttons stay off', async t => {
  const ui = await mounted(t, {}, { trade: { ...open, chainTimeSeconds: '1793786200', exitReasons: exits('deadline-margin', 'before-deadline', 'not-terminal') } });
  const text = words(settlement(ui));
  assert.match(text, /Gap window: release closed 300 s before the deadline and refund opens only at the deadline\. Until then neither release nor refund can be sent\./);
  assert.match(text, /Refund opens in ~200 s \(3 min\) of finalized chain time\./);
  assert.match(text, /Release is closed: the program accepts it only more than 300 s of finalized chain time before the deadline, and that point has passed\./);
  assert.match(text, /Refund is closed until the deadline\. It opens in ~200 s/);
  assert.match(text, /Separate payout is closed until the escrow has been released or refunded\./);
  for (const label of ['Review release', 'Review refund', 'Review separate payout']) assert.equal(ui.button(label).props.disabled, true, label);
  // Each off button points at its own sentence.
  for (const [label, exit] of [['Review release', 'release'], ['Review refund', 'refund'], ['Review separate payout', 'payout']]) {
    const id = ui.button(label).props['aria-describedby'];
    assert.equal(id, `solana-exit-${exit}-${TRADE}`, label);
    assert.equal(nodes(ui.render(), n => n.props.id === id).length, 1, label);
  }
  const items = nodes(ui.render(), n => n.props['data-exit']);
  assert.deepEqual(items.map(n => [n.props['data-exit'], n.props['data-exit-reason']]),
    [['release', 'deadline-margin'], ['refund', 'before-deadline'], ['payout', 'not-terminal']]);
});

test('after the deadline refund reads as open and release as closed, from the same finalized snapshot', async t => {
  const ui = await mounted(t, {}, { trade: { ...open, chainTimeSeconds: DEADLINE, exitReasons: exits('deadline-margin', 'open', 'not-terminal') } });
  const text = words(settlement(ui));
  assert.match(text, /The deadline has passed in finalized chain time\. Release is closed\./);
  assert.match(text, /Refund is open: the deadline has passed and the escrow is undecided\. It only marks the escrow refunded for the original seller\. The SOL moves in the separate payout afterwards\./);
  assert.doesNotMatch(text, /Gap window/);
});

test('a released, refunded or paid-out escrow never claims refund will open or release will stay open', async t => {
  const timing = /Refund opens in|Release stays open|Gap window|Release closed|neither release nor refund can be sent/i;
  // Before the deadline, where a funded escrow would show both timing lines.
  const settled = [
    ['released and paid out', { state: 'released', paidOut: true, exitReasons: exits('not-funded', 'not-funded', 'paid-out') }, /Finalized state shows this escrow as released and paid out\./],
    ['released, not yet paid out', { state: 'released', exitReasons: exits('not-funded', 'not-funded', 'open') }, /Finalized state shows this escrow as released\. No release or refund timing applies/],
    ['refunded', { state: 'refunded', exitReasons: exits('not-funded', 'not-funded', 'open') }, /Finalized state shows this escrow as refunded\./],
    ['no funded escrow read', { state: 'unverified', exitReasons: exits('not-funded', 'not-funded', 'not-terminal') }, /Finalized state shows no funded escrow\. No release or refund timing applies/],
    // Even a snapshot whose reasons were not updated cannot make a settled state read as live.
    ['settled state with live-looking reasons', { state: 'released', paidOut: true }, /Finalized state shows this escrow as released and paid out\./],
  ];
  for (const [name, fields, expected] of settled) {
    const ui = await mounted(t, {}, { trade: { ...open, ...fields } });
    const notes = words(byTestId(ui, 'deadline-notes')[0]);
    assert.match(notes, expected, name); assert.doesNotMatch(notes, timing, name);
    assert.doesNotMatch(notes, /not this device's clock/, name);
    // The date itself and the exit notes stay on the page.
    assert.match(words(settlement(ui)), /Deadline2026-11-04 10:00:00 UTC \(chain second 1793786400\)/, name);
    if (fields.exitReasons) assert.match(words(byTestId(ui, 'exit-notes')[0]), /Release is closed: finalized state shows no funded escrow\./, name);
  }
  // A funded escrow still gets its timing, whichever wallet is looking at it.
  const buyer = await mounted(t, {}, { trade: { ...open, role: 'buyer', exitReasons: exits('seller-only', 'seller-only', 'not-terminal') } });
  assert.match(words(byTestId(buyer, 'deadline-notes')[0]), /Refund opens in ~3600 s/);
  assert.match(words(byTestId(buyer, 'deadline-notes')[0]), /Release stays open for ~3300 s/);
});

test('a snapshot with no exit reasons keeps the old buttons and shows only the deadline facts', async t => {
  const ui = await mounted(t, {}, { trade: { deadlineSeconds: DEADLINE, chainTimeSeconds: CHAIN } });
  assert.equal(byTestId(ui, 'exit-notes').length, 0);
  assert.match(words(settlement(ui)), /2026-11-04 10:00:00 UTC/);
  for (const label of ['Review release', 'Review refund', 'Review separate payout']) {
    assert.equal(ui.button(label).props.disabled, true, label); assert.equal(ui.button(label).props['aria-describedby'], undefined, label);
  }
});

test('an unreadable deadline never breaks the page and never claims a date', async t => {
  const ui = await mounted(t, {}, { trade: { deadlineSeconds: '18446744073709551615', chainTimeSeconds: null, exitReasons: exits('unverified', 'unverified', 'unverified') } });
  const text = words(settlement(ui));
  assert.match(text, /Date out of range \(chain second 18446744073709551615\)/);
  assert.match(text, /Finalized chain time is unavailable, so the time left cannot be shown\./);
  assert.equal((text.match(/cannot be explained now: finalized state was not read in the last minute/g) ?? []).length, 3);
});

test('an open exit whose button is off names the local step that is missing, and the note follows the state', async t => {
  const ui = await mounted(t, {}, { trade: open });
  const notes = () => words(nodes(ui.render(), n => n.props['data-exit'] === 'release')[0]).trim();
  assert.match(notes(), /Release is open to the seller\. It closes 300 s of finalized chain time before the deadline\. Connect the seller wallet for this trade first\.$/);
  ui.emit({ wallet: { address: 'seller-wallet', tradeId: TRADE } }); ui.changeTrade({ canRelease: true });
  assert.match(notes(), /Tick the box that you received the agreed fiat payment before reviewing release\.$/);
  assert.equal(ui.button('Review release').props.disabled, true);
  nodes(ui.render(), n => n.type === 'input' && n.props.type === 'checkbox')[0].props.onChange({ target: { checked: true } });
  assert.doesNotMatch(notes(), /Tick the box/); assert.equal(ui.button('Review release').props.disabled, false);
  ui.changeTrade({ canRelease: false, intents: [{ id: 'sent', action: 'release', state: 'unknown', signature: 'synthetic' }] });
  assert.match(notes(), /A transaction for this trade has not settled yet\. Do not start another one\./);
  ui.changeTrade({ manualRiskAcknowledged: false });
  assert.match(notes(), /Acknowledge the settlement risks above first\.$/);
});

test('a rent shortfall says how much top-up the payout needs, and a buyer sees that release and refund are seller only', async t => {
  const ui = await mounted(t, {}, { trade: { ...open, state: 'released', rentTopUpLamports: '1000', exitReasons: exits('not-funded', 'not-funded', 'rent-shortfall') } });
  assert.match(words(settlement(ui)), /Separate payout needs a rent top-up of 1000 lamports from your wallet\. Set the maximum rent top-up to at least that amount, then review separate payout\./);
  const buyer = await mounted(t, {}, { trade: { ...open, role: 'buyer', exitReasons: exits('seller-only', 'seller-only', 'not-terminal') } });
  assert.match(words(settlement(buyer)), /Release is for the seller wallet only\./); assert.match(words(settlement(buyer)), /Refund is for the seller wallet only\./);
});

test('a refused request prints a plain sentence and keeps the literal code visible in its own element', async t => {
  const ui = await mounted(t); ui.failNext('PENDING_TRANSACTION'); ui.button('Review funding').props.onClick(); await turn();
  const [alert, ...rest] = alerts(ui); assert.equal(rest.length, 0);
  assert.match(words(alert), /^An earlier transaction for this trade has not settled yet and may already be on the chain\. Do not start another one\..* PENDING_TRANSACTION$/);
  assert.equal(alert.props['data-error-code'], 'PENDING_TRANSACTION'); assert.equal(alert.props['data-tone'], 'unknown-outcome');
  assert.deepEqual(nodes(alert, n => n.type === 'code').map(words), ['PENDING_TRANSACTION']);
  // The next request clears it, as before.
  ui.button('Refresh finalized state').props.onClick(); await turn(); assert.equal(alerts(ui).length, 0);
});

test('a failure after Confirm says it may have been sent and never invites a repeat', async t => {
  const ui = await mounted(t); ui.emit({ review: review() }); ui.render();
  ui.failNext('UNAVAILABLE'); ui.button('Confirm and sign in wallet').props.onClick(); await turn();
  const [alert] = alerts(ui); assert.equal(alert.props['data-tone'], 'unknown-outcome');
  assert.match(words(alert), /may already have been sent/); assert.match(words(alert), /Do not repeat it/); assert.match(words(alert), /wallet history/);
  assert.doesNotMatch(words(alert), /try again|resend|retry/i);
  assert.deepEqual(nodes(alert, n => n.type === 'code').map(words), ['UNAVAILABLE']);
  // The same code from a step that sends nothing keeps its plainer wording.
  const plain = await mounted(t); plain.failNext('UNAVAILABLE'); plain.button('Refresh finalized state').props.onClick(); await turn();
  assert.equal(alerts(plain)[0].props['data-tone'], 'action'); assert.doesNotMatch(words(alerts(plain)[0]), /may already have been sent/);
});

test('a full v1 journal blocking a refund points at Review journal upgrade, not at the trade limit', async t => {
  const records = Array.from({ length: 32 }, (_, i) => ({ id: 'r' + i, action: 'cancel', state: 'finalized', signature: null }));
  const ui = await mounted(t, {}, { trade: { ...open, chainTimeSeconds: DEADLINE, exitReasons: exits('deadline-margin', 'open', 'not-terminal'),
    canRefund: true, journalVersion: 1, intents: records } });
  ui.emit({ wallet: { address: 'seller-wallet', tradeId: TRADE } });
  assert.equal(ui.button('Review refund').props.disabled, false);
  ui.failNext('LIMIT_EXCEEDED'); ui.button('Review refund').props.onClick(); await turn();
  const [alert] = alerts(ui), text = words(alert);
  assert.match(text, /v1 maximum of 32 records/); assert.match(text, /refund after the deadline/); assert.match(text, /Review journal upgrade/);
  assert.match(text, /packages\/chain-solana\/docs\/retention\.md/); assert.doesNotMatch(text, /most this app admits/);
  assert.deepEqual(nodes(alert, n => n.type === 'code').map(words), ['LIMIT_EXCEEDED']);
  assert.equal(ui.calls.at(-1).type, 'review.prepare'); assert.equal(ui.calls.at(-1).action, 'refund');
  // The upgrade it names is on the page, and it is a review, not an action.
  assert.equal(nodes(ui.render(), n => n.type === 'button' && words(n) === 'Review journal upgrade').length, 1);
});

test('a full set of saved trades is told apart from a full journal', async t => {
  const ui = await mounted(t); ui.emit({ tradeCapacity: { used: 8, limit: 8 } }); ui.fill();
  ui.failNext('LIMIT_EXCEEDED'); ui.button('Save seller funding proposal').props.onClick(); await turn();
  const text = words(alerts(ui)[0]);
  assert.match(text, /already keeps 8 trades and proposals, the most this app admits/); assert.match(text, /was not saved/);
  assert.doesNotMatch(text, /journal/i);
});

test('the session note stays on screen while a profile is open and goes when it locks', async t => {
  const ui = await mounted(t), note = () => byTestId(ui, 'session-lock-note');
  assert.equal(note().length, 1); assert.equal(words(note()[0]), H.SESSION_LOCK_NOTE);
  for (const part of [/tab is hidden/, /5 minutes without a command/, /does not reset that timer/, /30 seconds/]) assert.match(words(note()[0]), part);
  ui.button('Lock profile').props.onClick(); await turn(); assert.equal(note().length, 0);
});

test('Locked automatically appears after a hide lock or an idle lock, and not after pressing Lock profile', async t => {
  const notice = ui => byTestId(ui, 'auto-lock-notice');
  const locked = { phase: 'locked', profileId: null, trades: [], proposals: [], tradeCapacity: { used: 0, limit: 8 } };
  const pressed = await mounted(t); assert.equal(notice(pressed).length, 0, 'an open profile has nothing to report');
  pressed.button('Lock profile').props.onClick(); await turn(); assert.equal(notice(pressed).length, 0, 'the person pressed it');
  const hidden = await mounted(t); hidden.hide(); await turn();
  assert.equal(notice(hidden).length, 1); assert.equal(notice(hidden)[0].props.role, 'status');
  assert.match(words(notice(hidden)[0]), /^Locked automatically This profile locked without you pressing Lock profile\./);
  assert.match(words(notice(hidden)[0]), /unlock the profile, reconnect your wallet and refresh finalized state/);
  const idle = await mounted(t); idle.emit(locked); assert.equal(notice(idle).length, 1, 'a lock the Worker reports on its own');
  idle.emit(locked); assert.equal(notice(idle).length, 1, 'repeated locked snapshots keep it');
  idle.emit({ phase: 'ready', profileId: 'c'.repeat(32) }); assert.equal(notice(idle).length, 0, 'opening a profile ends it');
  idle.emit(locked); assert.equal(notice(idle).length, 1, 'and the next automatic lock shows it again');
  // A press excuses only its own lock, never the next automatic one.
  const again = await mounted(t); again.button('Lock profile').props.onClick(); await turn(); assert.equal(notice(again).length, 0);
  again.emit({ phase: 'ready', profileId: 'c'.repeat(32) }); again.emit(locked); assert.equal(notice(again).length, 1);
  // A profile that never opened has nothing to report.
  const never = await mounted(t, {}, { snapshot: locked }); never.emit(locked); never.emit(locked);
  assert.equal(notice(never).length, 0);
  assert.equal(alerts(never).length, 0, 'the notice is a status, not an alert');
});

test('a seconds-left line follows the open review, stops at expiry, and the timer lives only as long as the review', async t => {
  const ui = await mounted(t, {}, { now: T }), line = () => words(byTestId(ui, 'review-seconds-left')[0]);
  assert.equal(byTestId(ui, 'review-seconds-left').length, 0); assert.equal(ui.timers.length, 0);
  ui.emit({ review: review() }); ui.render();
  assert.equal(line(), '12 seconds left to confirm this review. After that it is discarded and you must prepare a new one.');
  assert.deepEqual(ui.timers.map(timer => timer.ms), [500], 'one repaint timer while a review is open');
  ui.setNow(T + 11001); assert.match(line(), /^1 second left to confirm this review\./);
  ui.setNow(T + 12000); assert.equal(line(), 'This review has expired. Cancel it if it is still open, then prepare a new one.');
  assert.equal(ui.button('Confirm and sign in wallet').props.disabled, false, 'the line explains; the controller alone refuses an expired review');
  ui.setNow(T + 500); ui.emit({ review: review({ id: 'd'.repeat(32), expiresAtMs: T + 90000 }) }); ui.render();
  assert.match(line(), /^30 seconds left/, 'never more than one review lasts');
  ui.emit({ review: null }); ui.render(); assert.equal(byTestId(ui, 'review-seconds-left').length, 0);
  assert.ok(ui.cleared.length >= 1, 'the timer is cleared when the review is gone');
});

test('a review that ends at its deadline without an answer says it expired; one the person ended, or one dropped early, does not', async t => {
  const notice = ui => byTestId(ui, 'review-expired-notice');
  const expired = await mounted(t, {}, { now: T }); expired.emit({ review: review({ expiresAtMs: T + 30000 }) }); expired.render();
  assert.equal(notice(expired).length, 0); expired.setNow(T + 30001); expired.emit({ review: null });
  assert.equal(notice(expired).length, 1); assert.equal(words(notice(expired)[0]), H.REVIEW_EXPIRED_NOTICE);
  assert.match(words(notice(expired)[0]), /Nothing was signed, sent or changed\. Prepare it again/);
  expired.button('Refresh finalized state').props.onClick(); await turn(); assert.equal(notice(expired).length, 0, 'the next request clears it');
  const cancelled = await mounted(t, {}, { now: T }); cancelled.emit({ review: review({ expiresAtMs: T + 30000 }) }); cancelled.render();
  cancelled.setNow(T + 30001); cancelled.button('Cancel transaction review').props.onClick(); await turn(); cancelled.emit({ review: null });
  assert.equal(notice(cancelled).length, 0, 'pressing Cancel is an answer');
  const early = await mounted(t, {}, { now: T }); early.emit({ review: review({ expiresAtMs: T + 30000 }) }); early.render();
  early.setNow(T + 5000); early.emit({ review: null }); assert.equal(notice(early).length, 0, 'a wallet change or lock ends it early');
  const locked = await mounted(t, {}, { now: T }); locked.emit({ review: review({ expiresAtMs: T + 30000 }) }); locked.render();
  locked.setNow(T + 30001); locked.emit({ review: null, phase: 'locked', profileId: null }); assert.equal(notice(locked).length, 0, 'a lock has its own notice');
  assert.equal(byTestId(locked, 'auto-lock-notice').length, 1);
});

test('a journal upgrade review shows its countdown, and its silent expiry says to prepare it again', async t => {
  const ui = await mounted(t, {}, { now: T, trade: { journalVersion: 1 } });
  ui.emit({ migrationReview: migration() }); ui.render();
  assert.match(words(settlement(ui)), /Upgrade this journal from v1 to v2/);
  assert.match(words(byTestId(ui, 'review-seconds-left')[0]), /^30 seconds left to confirm this review\./);
  assert.equal(ui.timers.length, 1);
  ui.setNow(T + 30001); ui.emit({ migrationReview: null });
  assert.equal(byTestId(ui, 'review-seconds-left').length, 0);
  assert.equal(words(byTestId(ui, 'review-expired-notice')[0]), H.REVIEW_EXPIRED_NOTICE);
  // Confirming it is an answer, not an expiry.
  const done = await mounted(t, {}, { now: T, trade: { journalVersion: 1 } });
  done.emit({ migrationReview: migration() }); done.render(); done.setNow(T + 30001);
  done.button('Confirm journal upgrade').props.onClick(); await turn(); done.emit({ migrationReview: null });
  assert.equal(byTestId(done, 'review-expired-notice').length, 0);
});

test('an error that no command caused does not borrow the wording of an earlier failed Confirm', async t => {
  const ui = await mounted(t); ui.emit({ review: review() }); ui.render();
  ui.failNext('UNAVAILABLE'); ui.button('Confirm and sign in wallet').props.onClick(); await turn();
  assert.match(words(alerts(ui)[0]), /may already have been sent/);
  // The profile locks by itself, then a backup file the browser cannot read is chosen. Nothing was sent by that step.
  ui.emit({ profileId: null, phase: 'locked', review: null, wallet: null, trades: [], proposals: [], tradeCapacity: { used: 0, limit: 8 } });
  const file = { size: 10, arrayBuffer: async () => { throw new Error('unreadable'); } };
  nodes(ui.render(), n => n.type === 'input' && n.props.type === 'file')[0].props.onChange({ target: { files: [file] } }); await turn();
  const [alert] = alerts(ui); assert.equal(alert.props['data-error-code'], 'UNAVAILABLE'); assert.equal(alert.props['data-tone'], 'action');
  assert.doesNotMatch(words(alert), /may already have been sent|Do not repeat it/);
});

test('a refusal that is already a sentence is printed as it came, without a code', async t => {
  const ui = await mounted(t); ui.emit({ error: 'Select a Wallet Standard wallet.' });
  const [alert] = alerts(ui); assert.equal(words(alert), 'Select a Wallet Standard wallet.');
  assert.equal(alert.props['data-error-code'], undefined); assert.equal(nodes(alert, n => n.type === 'code').length, 0);
});
