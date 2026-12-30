import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MAX_INTENTS_PER_TRADE } from '../../../packages/chain-solana/src/reservation.ts';
import { helpers as H } from './solana-funding-flow-ui-support.mjs';

const source = name => readFile(new URL(`../src/solana-localnet/${name}`, import.meta.url), 'utf8');
const NEVER_INVITED = /resend|re-send|retry|send (?:it |this )?again|bypass|override|skip the|ignore/i;
const intents = (count, state = 'finalized') => Array.from({ length: count }, (_, i) => ({ id: 'i' + i, action: 'cancel', state, signature: null }));
const trade = (fields = {}) => ({ id: 'trade-1', journalVersion: 1, intents: [], rentTopUpLamports: null, ...fields });
const snapshot = (fields = {}) => ({ trades: [trade()], proposals: [], tradeCapacity: { used: 1, limit: 8 }, ...fields });
const describe = (code, failed = null, snap = null) => H.describeFailure(code, failed, snap);

// Independent expectation per code: tone plus the words a person acting on the notice needs.
const TABLE = {
  PENDING_TRANSACTION: ['unknown-outcome', [/may already be on the chain/i, /do not start another/i, /refresh finalized state/i]],
  BROADCAST_UNKNOWN: ['unknown-outcome', [/may already have been sent/i, /do not repeat/i, /wallet history/i, /refresh finalized state/i]],
  RECOVERY_REQUIRED: ['action', [/recovery document/i, /Escrow settlement/]],
  REPLACEMENT_REQUIRED: ['action', [/dropped/i, /definitive drop/i]],
  FUNDED_ESCROW_REQUIRED: ['action', [/no funded escrow/i, /refresh finalized state/i]],
  REVIEW_EXPIRED: ['action', [/expired/i, /30 seconds/, /nothing was signed, sent or changed/i, /prepare it again/i]],
  WRONG_CHAIN: ['action', [/local validator/i, /nothing was sent/i]],
  RPC_UNAVAILABLE: ['action', [/validator did not answer/i, /refresh finalized state/i]],
  USER_REJECTED: ['action', [/declined to sign/i, /nothing was sent/i]],
  WALLET_UNAUTHORIZED: ['action', [/exact transaction/i, /did not use it/i, /transaction list/i]],
  FIAT_RECEIPT_REQUIRED: ['action', [/bank account/i, /review release/i]],
  LOCAL_PROFILE_REQUIRED: ['action', [/release switched off/i]],
  BACKUP_TOO_LARGE: ['action', [/12 MiB/, /backup/i]],
  WALLET_REQUIRED: ['action', [/connect the wallet/i]],
  ALREADY_UPGRADED: ['action', [/already v2/i, /no upgrade is needed/i]],
  UNAVAILABLE: ['action', [/did not answer/i, /transaction list/i, /refresh finalized state/i]],
  TIMEOUT: ['action', [/timed out/i, /either way/i, /transaction list/i]],
  CANCELLED: ['action', [/cancelled/i, /transaction list/i]],
  CONFLICT: ['action', [/another tab/i, /locked/i, /unlock it again/i]],
  LOCKED: ['action', [/locked/i, /unlock it/i, /reconnect your wallet/i, /transaction list/i]],
  STORAGE_UNAVAILABLE: ['action', [/storage/i, /unlock it again/i]],
  INTEGRITY_FAILURE: ['action', [/integrity/i, /encrypted backup/i]],
  AUTHENTICATION_FAILED: ['action', [/passphrase/i]],
  UNAUTHORIZED: ['action', [/not allowed/i, /matches your role/i]],
  EXPIRED: ['action', [/time window/i, /nothing was sent/i]],
  BUSY: ['action', [/still running/i]],
  REVIEW_ACTIVE: ['action', [/review is open/i, /confirm or cancel/i]],
  REVIEW_PENDING: ['action', [/review is open/i, /backup check/i]],
  TRADE_NOT_FOUND: ['action', [/not saved/i, /recovery document/i]],
  PROPOSAL_NOT_FOUND: ['action', [/not saved/i, /proposal/i]],
  INVALID_INPUT: ['action', [/nothing was done/i, /typed or pasted/i]],
  UNSUPPORTED_COMMAND: ['refused', [/does not support/i, /nothing was done/i]],
  UNSUPPORTED_VERSION: ['refused', [/cannot read that version/i, /compatible recovery software/i]],
  RESTORE_INVENTORY_REQUIRED: ['action', [/recheck stored profiles/i, /nothing was imported/i]],
  MANUAL_RISK_CONFLICT: ['action', [/incompatible local record/i, /fresh key/i]],
  MANUAL_RISK_REQUIRED: ['action', [/acknowledge the settlement risks/i]],
  UNFUNDABLE_WINDOW: ['action', [/cannot be funded/i, /7 days/]],
  UNSAFE_PAYMENT_TEXT: ['action', [/hidden or control characters/i, /plain text/i]],
  TRADE_NOT_ARCHIVABLE: ['action', [/cannot be archived yet/i, /nothing was deleted/i, /refresh finalized state/i]],
  RECOVERY_EXPORT_REQUIRED: ['action', [/export the public recovery/i, /nothing was deleted/i]],
};

test('every mapped code has one specific sentence with the tone and words a reader acts on', () => {
  for (const [code, [tone, patterns]] of Object.entries(TABLE)) {
    const result = describe(code);
    assert.equal(result.code, code, `${code} keeps its literal code for the caller to print`);
    assert.equal(result.tone, tone, code);
    assert.ok(result.text.length > 30 && result.text.length < 420, `${code}: ${result.text.length}`);
    assert.equal(result.text.includes(code), false, `${code}: the caller prints the literal code in its own element`);
    for (const pattern of patterns) assert.match(result.text, pattern, `${code}: ${pattern}`);
  }
  assert.deepEqual(Object.keys(H.FAILURES).sort(), Object.keys(TABLE).sort(), 'the table and the shipped map list the same codes');
});

test('no sentence suggests a resend, retry, bypass or override, and none uses a dash as punctuation', () => {
  const texts = [...Object.values(H.FAILURES).map(copy => copy.text), H.SESSION_LOCK_NOTE, H.AUTO_LOCK_NOTICE, H.REVIEW_EXPIRED_NOTICE];
  for (const text of texts) {
    assert.doesNotMatch(text, NEVER_INVITED, text);
    assert.doesNotMatch(text, /\u2014|\u2013/, text);
  }
});

test('unknown-outcome sentences say it may have happened, forbid a repeat, and never read as a plain failure', () => {
  for (const code of Object.keys(TABLE).filter(code => TABLE[code][0] === 'unknown-outcome')) {
    const { text } = describe(code);
    assert.match(text, /may already/i, code);
    assert.match(text, /do not (?:repeat|start another)/i, code);
    assert.match(text, /refresh finalized state/i, code);
    assert.doesNotMatch(text, /try again|prepare a new review|was refused|operation failed/i, code);
  }
});

test('every code the app raises has a sentence: controller, validation, client, Root and the wallet and RPC edges', async () => {
  const raised = new Set();
  for (const file of ['controller.ts', 'validation.ts', 'client.ts', 'solana-localnet.worker.ts', 'SolanaLocalnetRoot.tsx']) {
    const text = await source(file);
    for (const match of text.matchAll(/\bfail\('([A-Z][A-Z0-9_]+)'\)|\bcode: '([A-Z][A-Z0-9_]+)'|\bsetError\('([A-Z][A-Z0-9_]+)'\)|Error\('([A-Z][A-Z0-9_]+)'\)/g)) raised.add(match.slice(1).find(Boolean));
  }
  for (const code of ['RPC_UNAVAILABLE', 'WALLET_UNAUTHORIZED', 'LOCAL_PROFILE_REQUIRED', 'BACKUP_TOO_LARGE', 'PENDING_TRANSACTION', 'RECOVERY_REQUIRED',
    'REPLACEMENT_REQUIRED', 'FUNDED_ESCROW_REQUIRED', 'REVIEW_EXPIRED', 'WRONG_CHAIN', 'USER_REJECTED', 'FIAT_RECEIPT_REQUIRED', 'WALLET_REQUIRED',
    'ALREADY_UPGRADED', 'UNAVAILABLE', 'CONFLICT', 'LIMIT_EXCEEDED']) raised.add(code);
  assert.ok(raised.size > 25, 'the scan found the controller codes');
  // Wallet transport errors and a locked Worker surface as these codes, not under their internal names.
  for (const internal of ['WALLET_UNAVAILABLE', 'WALLET_TIMEOUT']) raised.delete(internal);
  const unmapped = [...raised].filter(code => code !== 'LIMIT_EXCEEDED' && !Object.hasOwn(H.FAILURES, code));
  assert.deepEqual(unmapped, [], 'a new controller code needs a sentence in FAILURES');
});

test('text that is not a bare code passes through unchanged and an unmapped code gets the cautious generic sentence', () => {
  for (const text of ['Select a Wallet Standard wallet.', 'No profile was saved. Check the passphrase.', 'constructor', '__proto__', 'toString', '', 'mixedCase_CODE']) {
    assert.deepEqual({ ...describe(text) }, { text, code: null, tone: null }, JSON.stringify(text));
  }
  for (const code of ['SOMETHING_NEW', 'OPERATION_REFUSED', 'HASOWNPROPERTY']) {
    const result = describe(code);
    assert.equal(result.code, code); assert.equal(result.tone, 'refused');
    assert.match(result.text, /nothing here confirms a transaction either way/i);
    assert.doesNotMatch(result.text, NEVER_INVITED);
  }
});

test('after Confirm, any code that may mean the wallet or network acted reads as unknown outcome and never invites a repeat', () => {
  const confirm = { type: 'review.confirm' };
  for (const code of H.MAY_BE_SENT_CODES) {
    const result = describe(code, confirm);
    assert.equal(result.tone, 'unknown-outcome', code); assert.equal(result.code, code);
    assert.match(result.text, /may already have been sent/i, code);
    assert.match(result.text, /do not repeat it/i, code);
    assert.match(result.text, /wallet history/i, code); assert.match(result.text, /refresh finalized state/i, code);
    assert.doesNotMatch(result.text, /try again|prepare a new review|was refused/i, code);
    assert.doesNotMatch(result.text, NEVER_INVITED, code);
  }
  // The same code from a step that sends nothing keeps its own, plainer wording.
  for (const type of ['review.prepare', 'refresh', 'wallet.connect']) assert.equal(describe('UNAVAILABLE', { type }).tone, 'action', type);
  // Codes that prove nothing was signed or sent stay definite even from Confirm.
  for (const code of ['USER_REJECTED', 'REVIEW_EXPIRED', 'MANUAL_RISK_REQUIRED', 'UNAUTHORIZED', 'WALLET_REQUIRED', 'BUSY']) {
    assert.equal(describe(code, confirm).tone, 'action', code);
    assert.equal(describe(code, confirm).text, describe(code).text, code);
  }
  assert.equal(describe('UNAVAILABLE', null).tone, 'action', 'no failed command: the plain wording');
});

test('an uncertain journal upgrade confirm says it may or may not be saved and forbids a repeat', () => {
  for (const code of ['UNAVAILABLE', 'TIMEOUT', 'CANCELLED', 'LOCKED', 'CONFLICT', 'STORAGE_UNAVAILABLE']) {
    const result = describe(code, { type: 'journal.migration.confirm' });
    assert.equal(result.tone, 'unknown-outcome', code);
    assert.match(result.text, /may or may not have been saved/i); assert.match(result.text, /do not repeat it/i);
    assert.match(result.text, /journal v2/i); assert.doesNotMatch(result.text, NEVER_INVITED);
  }
  assert.equal(describe('REVIEW_EXPIRED', { type: 'journal.migration.confirm' }).text, describe('REVIEW_EXPIRED').text);
});

test('a full v1 journal is told apart from the saved-trade limit, and both point to their own next step', () => {
  const full = snapshot({ trades: [trade({ intents: intents(H.JOURNAL_RECORD_LIMIT) })] });
  const refund = describe('LIMIT_EXCEEDED', { type: 'review.prepare', target: 'trade-1', action: 'refund' }, full);
  assert.equal(refund.code, 'LIMIT_EXCEEDED'); assert.equal(refund.tone, 'action');
  for (const pattern of [/v1 maximum of 32 records/, /refund after the deadline/, /nothing was sent/i, /Review journal upgrade/, /export an encrypted backup first/i,
    /retire one older cancellation/i, /only if one qualifies/i, /packages\/chain-solana\/docs\/retention\.md/]) assert.match(refund.text, pattern);
  assert.doesNotMatch(refund.text, /trades and proposals|most this app admits/);
  // The same code for a funding review on a saved proposal reads the proposal's own journal.
  const proposal = snapshot({ trades: [], proposals: [{ id: 'proposal-1', journalVersion: 1, intents: intents(32) }] });
  assert.match(describe('LIMIT_EXCEEDED', { type: 'funding.prepare', target: 'proposal-1' }, proposal).text, /Review journal upgrade/);
  // A v2 journal that is full offers no upgrade and says nothing can be retired.
  const v2 = describe('LIMIT_EXCEEDED', { type: 'review.prepare', target: 'trade-1', action: 'refund' },
    snapshot({ trades: [trade({ journalVersion: 2, intents: intents(32) })] }));
  assert.match(v2.text, /none of them can be retired/i); assert.doesNotMatch(v2.text, /Review journal upgrade/);
  // One record short of full is not a full journal.
  const short = describe('LIMIT_EXCEEDED', { type: 'review.prepare', target: 'trade-1', action: 'refund' },
    snapshot({ trades: [trade({ intents: intents(31) })] }));
  assert.doesNotMatch(short.text, /Review journal upgrade|v1 maximum/);
  // Trade capacity: a new proposal or recovery import with every slot taken.
  const capacity = snapshot({ tradeCapacity: { used: 8, limit: 8 } });
  for (const type of ['funding.proposal.import', 'recovery.import']) {
    const result = describe('LIMIT_EXCEEDED', { type }, capacity);
    assert.match(result.text, /already keeps 8 trades and proposals, the most this app admits/); assert.match(result.text, /was not saved/);
    assert.match(result.text, /different profile/); assert.doesNotMatch(result.text, /journal|retention/i);
  }
  assert.doesNotMatch(describe('LIMIT_EXCEEDED', { type: 'funding.proposal.import' }, snapshot({ tradeCapacity: { used: 7, limit: 8 } })).text, /most this app admits/);
  // An export too large for its file, and a payout cap below the top-up the escrow needs.
  assert.match(describe('LIMIT_EXCEEDED', { type: 'recovery.export', target: 'trade-1' }, full).text, /16 KiB/);
  const rent = describe('LIMIT_EXCEEDED', { type: 'review.prepare', target: 'trade-1', action: 'payout' }, snapshot({ trades: [trade({ rentTopUpLamports: '1000' })] }));
  assert.match(rent.text, /below the 1000 lamports it needs/); assert.match(rent.text, /review separate payout again/i);
  // Everything else is the generic limit sentence: it names no cause it cannot see.
  for (const failed of [null, { type: 'review.prepare', target: 'missing', action: 'release' }, { type: 'refresh' }]) {
    const result = describe('LIMIT_EXCEEDED', failed, full);
    assert.match(result.text, /fixed limit/); assert.doesNotMatch(result.text, /Review journal upgrade|most this app admits|lamports/);
  }
  assert.equal(describe('LIMIT_EXCEEDED', null, null).code, 'LIMIT_EXCEEDED');
});

test('the copied limits match the controller, the journal and the lock behavior the notes describe', async () => {
  const controller = await source('controller.ts');
  const limits = /const MAX_TRADES = (\d+), REVIEW_MS = (\d+), IDLE_MS = (\d+);/.exec(controller);
  assert.ok(limits, 'controller session limits declaration found');
  assert.equal(Number(limits[2]) / 1000, H.REVIEW_SECONDS, 'review lifetime');
  assert.equal(Number(limits[3]) / 60000, H.IDLE_MINUTES, 'idle lock');
  assert.equal(MAX_INTENTS_PER_TRADE, H.JOURNAL_RECORD_LIMIT, 'journal capacity');
  // The note says Refresh finalized state does not reset the idle timer. That holds only while this guard stays.
  assert.match(controller, /if \(command\.type !== 'refresh' && command\.type !== 'funding\.review\.expire'\) this\.#touch\(\);/);
  assert.match(controller, /this\.#idle = setTimeout\(\(\) => \{ this\.#drop\(\); this\.#emit\(\); \}, IDLE_MS\);/);
  assert.match(H.SESSION_LOCK_NOTE, /tab is hidden/); assert.match(H.SESSION_LOCK_NOTE, /after 5 minutes without a command/);
  assert.match(H.SESSION_LOCK_NOTE, /Refresh finalized state does not reset that timer/); assert.match(H.SESSION_LOCK_NOTE, /expires after 30 seconds/);
  assert.match(H.SESSION_LOCK_NOTE, /unlock the profile, reconnect your wallet and refresh finalized state/);
  for (const part of [/without you pressing Lock profile/, /tab was hidden/, /sat idle/, /discarded/, /unlock the profile, reconnect your wallet and refresh finalized state/])
    assert.match(H.AUTO_LOCK_NOTICE, part);
});

test('seconds left round up, never exceed one review, and end at expiry or on a bad clock', () => {
  const at = 1_000_000;
  for (const [left, expected] of [[30_000, 30], [29_001, 30], [29_000, 29], [1_001, 2], [1_000, 1], [1, 1]]) assert.equal(H.reviewSecondsLeft(at + left, at), expected, String(left));
  assert.equal(H.reviewSecondsLeft(at + 330_000, at), 30, 'a clock that has not ticked yet cannot overstate the review');
  for (const [expires, now] of [[at, at], [at, at + 1], [Number.NaN, at], [at, Number.NaN], [Number.POSITIVE_INFINITY, at], [at, Number.NEGATIVE_INFINITY]]) {
    assert.equal(H.reviewSecondsLeft(expires, now), null, `${expires} ${now}`);
    assert.match(H.reviewCountdown(expires, now), /^This review has expired\. Cancel it if it is still open, then prepare a new one\.$/);
  }
  assert.equal(H.reviewCountdown(at + 12_000, at), '12 seconds left to confirm this review. After that it is discarded and you must prepare a new one.');
  assert.match(H.reviewCountdown(at + 500, at), /^1 second left to confirm/);
});

test('the deadline shows as a UTC date and unreadable values never throw', () => {
  assert.equal(H.utc('1793786400'), '2026-11-04 10:00:00 UTC');
  assert.equal(H.utc('2000'), '1970-01-01 00:33:20 UTC');
  for (const bad of ['18446744073709551615', '8640000000001', 'abc', '', '-1', null, undefined]) assert.equal(H.utc(bad), null, String(bad));
  assert.equal(H.utc('8640000000000') !== null, true);
  assert.equal(H.span(45n), '45 s'); assert.equal(H.span(119n), '119 s');
  assert.equal(H.span(120n), '120 s (2 min)'); assert.equal(H.span(3600n), '3600 s (1 h 0 min)'); assert.equal(H.span(90061n), '90061 s (1 d 1 h 1 min)');
});

const view = fields => ({ state: 'funded', paidOut: false, deadlineSeconds: '10000', chainTimeSeconds: '5000', releaseMarginSeconds: '300', ...fields });
test('deadline notes count in finalized chain time and explain the gap where neither release nor refund is open', () => {
  const open = H.deadlineNotes(view());
  assert.match(open[0], /^Refund opens in ~5000 s \(1 h 23 min\) of finalized chain time\.$/);
  assert.match(open[1], /^Release stays open for ~4700 s \(1 h 18 min\) more of finalized chain time\. It closes 300 s before the deadline\.$/);
  assert.match(open.at(-1), /not this device's clock/); assert.match(open.at(-1), /lags the live chain/);
  // The window edges: release needs now + margin < deadline, refund needs now >= deadline.
  assert.match(H.deadlineNotes(view({ chainTimeSeconds: '9699' }))[1], /^Release stays open for ~1 s/);
  for (const now of ['9700', '9701', '9999']) {
    const gap = H.deadlineNotes(view({ chainTimeSeconds: now }));
    assert.match(gap[0], /^Refund opens in ~/, now);
    assert.match(gap[1], /^Gap window: release closed 300 s before the deadline and refund opens only at the deadline\. Until then neither release nor refund can be sent\.$/, now);
  }
  assert.deepEqual([...H.deadlineNotes(view({ chainTimeSeconds: '10000' }))], ['The deadline has passed in finalized chain time. Release is closed. Refund is available only while the escrow is still undecided.']);
  assert.equal(H.deadlineNotes(view({ chainTimeSeconds: '10001' })).length, 1);
  // Without the margin (an older snapshot) only the refund countdown is stated.
  assert.equal(H.deadlineNotes(view({ releaseMarginSeconds: undefined })).length, 2);
  for (const missing of [null, 'garbage']) assert.deepEqual([...H.deadlineNotes(view({ chainTimeSeconds: missing }))], ['Finalized chain time is unavailable, so the time left cannot be shown. Refresh finalized state.']);
});

test('deadline notes make no refund or release timing claim for an escrow that is not funded', () => {
  const timing = /Refund opens in|Release stays open|Gap window|neither release nor refund can be sent|not this device's clock/;
  const closed = [
    view({ state: 'released', paidOut: true }), view({ state: 'released' }), view({ state: 'refunded' }), view({ state: 'unverified' }),
    view({ paidOut: true }), view({ exitReasons: { release: 'not-funded', refund: 'not-funded', payout: 'not-terminal' } }),
    view({ exitReasons: { release: 'unverified', refund: 'unverified', payout: 'unverified' } }),
    // The same states after the deadline, where the funded wording would say refund is available.
    view({ state: 'released', paidOut: true, chainTimeSeconds: '10001' }), view({ state: 'refunded', chainTimeSeconds: '10000' }),
  ];
  for (const trade of closed) {
    const notes = H.deadlineNotes(trade);
    assert.equal(notes.length, 1, JSON.stringify(trade)); assert.doesNotMatch(notes[0], timing, JSON.stringify(trade));
    assert.doesNotMatch(notes[0], /Refund is available/, JSON.stringify(trade));
    assert.match(notes[0], /No release or refund timing applies, so the deadline above is for reference only\.$/);
  }
  assert.match(H.deadlineNotes(view({ state: 'released', paidOut: true }))[0], /^Finalized state shows this escrow as released and paid out\./);
  assert.match(H.deadlineNotes(view({ state: 'refunded' }))[0], /^Finalized state shows this escrow as refunded\./);
  assert.match(H.deadlineNotes(view({ state: 'unverified' }))[0], /^Finalized state shows no funded escrow\./);
  // A funded escrow is unchanged, with or without per-exit reasons.
  for (const exitReasons of [undefined, { release: 'open', refund: 'before-deadline', payout: 'not-terminal' }, { release: 'seller-only', refund: 'seller-only', payout: 'not-terminal' }])
    assert.match(H.deadlineNotes(view({ exitReasons }))[0], /^Refund opens in ~5000 s/);
});

test('each exit reason has its own sentence, and a reason this build does not know never says open', () => {
  const t = view({ rentTopUpLamports: '1000' });
  const expected = [
    ['release', 'open', /^Release is open to the seller\. It closes 300 s of finalized chain time before the deadline\.$/],
    ['release', 'not-funded', /^Release is closed: finalized state shows no funded escrow\.$/],
    ['release', 'deadline-margin', /accepts it only more than 300 s of finalized chain time before the deadline, and that point has passed/],
    ['release', 'seller-only', /^Release is for the seller wallet only\.$/],
    ['release', 'unverified', /cannot be explained now.*Refresh finalized state/],
    ['refund', 'open', /^Refund is open: the deadline has passed and the escrow is undecided\. It only marks the escrow refunded for the original seller\. The SOL moves in the separate payout afterwards\.$/],
    ['refund', 'before-deadline', /^Refund is closed until the deadline\. It opens in ~5000 s \(1 h 23 min\) of finalized chain time\.$/],
    ['refund', 'not-funded', /^Refund is closed: finalized state shows no funded escrow\.$/],
    ['refund', 'seller-only', /^Refund is for the seller wallet only\.$/],
    ['payout', 'open', /^Separate payout is open\. It sends the SOL to the fixed recipient in its own transaction\.$/],
    ['payout', 'not-terminal', /closed until the escrow has been released or refunded/],
    ['payout', 'paid-out', /already paid out/],
    ['payout', 'rent-shortfall', /needs a rent top-up of 1000 lamports from your wallet.*at least that amount/],
    ['payout', 'rent-unknown', /rent minimum could not be read/],
    ['payout', 'vault-frozen', /frozen by its mint authority/],
    ['payout', 'unverified', /cannot be explained now/],
  ];
  for (const [exit, reason, pattern] of expected) assert.match(H.exitNote(exit, reason, t), pattern, `${exit} ${reason}`);
  assert.match(H.exitNote('refund', 'before-deadline', view({ chainTimeSeconds: '10000' })), /^Refund is closed until the deadline\.$/);
  assert.equal(H.exitNote('refund', 'before-deadline', view({ chainTimeSeconds: null })), 'Refund is closed until the deadline.');
  assert.match(H.exitNote('payout', 'rent-shortfall', view()), /could not be worked out/);
  assert.equal(H.exitNote('release', 'something-new', t), 'Release is closed.');
  for (const [exit, reason] of expected.map(([exit, reason]) => [exit, reason])) assert.doesNotMatch(H.exitNote(exit, reason, t), NEVER_INVITED, `${exit} ${reason}`);
});

test('a local block is named only while the finalized exit is open and the button is still off', () => {
  const base = { role: 'seller', manualRiskAcknowledged: true, intents: [], rentTopUpLamports: null, canRelease: false, canRefund: false, canPayout: false,
    exitReasons: { release: 'open', refund: 'open', payout: 'open' } };
  const block = (fields, exit = 'release', wallet = true, received = false) => H.localBlock(exit, { ...base, ...fields }, wallet, received);
  assert.equal(block({ manualRiskAcknowledged: false }), 'Acknowledge the settlement risks above first.');
  assert.equal(block({}, 'release', false), 'Connect the seller wallet for this trade first.');
  assert.match(block({ intents: [{ action: 'release', state: 'unknown' }] }), /has not settled yet.*Do not start another one/);
  assert.match(block({ intents: [{ action: 'release', state: 'signed' }] }), /has not settled yet/, 'a signed cancellation still counts as unsettled');
  assert.equal(block({ intents: [{ action: 'release', state: 'finalized' }, { action: 'release', state: 'cancelled' }, { action: 'release', state: 'failed' }] }), null);
  assert.match(block({ canRelease: true }), /Tick the box that you received the agreed fiat payment before reviewing release/);
  assert.equal(block({ canRelease: true }, 'release', true, true), null);
  assert.match(block({ intents: [{ action: 'refund', state: 'dropped' }] }, 'refund'), /earlier refund was dropped.*Review a new refund after this definitive drop/);
  assert.equal(block({}, 'refund'), null, 'nothing local explains it, so nothing is claimed');
  // Closed exits are explained by their own reason, not by a local step.
  for (const reason of ['deadline-margin', 'before-deadline', 'not-funded', 'seller-only', 'unverified', 'rent-unknown', 'paid-out'])
    assert.equal(block({ exitReasons: { release: reason, refund: reason, payout: reason } }, 'payout'), null, reason);
  assert.match(block({ exitReasons: { payout: 'rent-shortfall' }, rentTopUpLamports: '10' }, 'payout', false), /Connect the seller wallet/);
  assert.equal(block({ exitReasons: { payout: 'rent-shortfall' } }, 'payout', false), null, 'no known top-up, no payout review to unlock');
  assert.equal(block({ exitReasons: undefined }), null, 'an older snapshot without reasons says nothing');
});
