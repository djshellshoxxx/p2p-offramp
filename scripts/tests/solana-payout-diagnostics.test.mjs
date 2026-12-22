import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { runInNewContext } from 'node:vm';
import { assertPayoutJournalTerminal, withSolanaPayoutDiagnostics } from '../lib/solana-localnet-payout-diagnostics.mjs';

const TRADE = 'a1'.repeat(32), OTHER_TRADE = 'b2'.repeat(32);
const PRIVATE = 'PRIVATE_DIAGNOSTIC_SENTINEL_MUST_NOT_LEAVE_FIXTURE';
const states = ['prepared', 'signed', 'sendMarked', 'sent', 'unknown', 'finalized', 'failed', 'dropped', 'cancelled'];

function intent(action = 'refund', state = 'finalized', extra = {}) {
  return { intentId: 'c3'.repeat(16), binding: { tradeId: TRADE }, action, state,
    signature: `${PRIVATE}_signature`, message: `${PRIVATE}_message`, originProfileId: `${PRIVATE}_profile`, ...extra };
}
function ui(extra = {}) {
  return { mainPresent: true, profilePresent: true, cardPresent: true, phase: 'ready', busy: false,
    walletTradeMatched: true, walletAccountMatched: true, chainState: 'refunded', paidOut: false,
    payoutPresent: true, payoutEnabled: false, reviewPresent: false, alertPresent: false,
    intents: [{ action: 'refund', state: 'finalized' }], conditions: ['rent-unknown'], ...extra };
}
function setup({ observation = ui(), records = [intent()], evaluate, vault } = {}) {
  const calls = { evaluate: 0, vault: 0, forbidden: 0 }, logs = [];
  const forbidden = () => { calls.forbidden++; throw Error('diagnostics must not perform a UI command or RPC'); };
  const fixture = {
    chain: { seller: `${PRIVATE}_seller`, summary: { appSends: [] }, rpc: { call: forbidden } },
    prompts: [], walletConnects: 0,
    page: {
      evaluate: async (...args) => { calls.evaluate++; return evaluate ? evaluate(...args) : observation; },
      getByRole: forbidden, locator: forbidden,
    },
    vault: async () => {
      calls.vault++;
      return vault ? vault() : { id: `${PRIVATE}_profile`, row: { privateData: PRIVATE },
        snapshot: { privateData: PRIVATE }, intents: records };
    },
  };
  return { fixture, calls, logs, options: { captureTimeoutMs: 100, log: record => logs.push(record) } };
}
const context = fixture => ({ fixture, tradeId: TRADE, scenario: 'refund', precedingAction: 'refund' });
const failWith = error => () => { throw error; };
const assertPrivateAbsent = value => {
  const serialized = JSON.stringify(value);
  assert.equal(serialized.includes(PRIVATE), false, 'private fixture bytes must not appear in diagnostics');
  assert.equal(serialized.includes(TRADE), false, 'the matching trade identifier must not appear in diagnostics');
  assert.equal(serialized.includes(OTHER_TRADE), false, 'other trade identifiers must not appear in diagnostics');
};

// Synthetic DOM plumbing only: executes the actual page.evaluate callback without a browser,
// Worker, IndexedDB, validator, timers or event handlers. This is not native journey qualification.
function syntheticDocument({ mainPresent = true, cardPresent = true, walletTrade = TRADE,
  walletAccount = `${PRIVATE}_seller`, conditions = ['rent-shortfall'] } = {}) {
  const reads = { intentText: 0, codeText: 0 };
  const node = attributes => ({ getAttribute: name => attributes[name] ?? null });
  const main = node({ 'data-profile-id': `${PRIVATE}_profile`, 'data-phase': 'ready', 'aria-busy': 'false',
    'data-wallet-trade': walletTrade, 'data-wallet-account': walletAccount });
  const entry = {
    get textContent() { reads.intentText++; return `refund: sent ${PRIVATE}_signature`; },
    childNodes: [{ nodeType: 3, textContent: 'refund' }, { nodeType: 3, textContent: ': ' },
      { nodeType: 3, textContent: 'sent' }, { nodeType: 3, textContent: ' ' },
      { nodeType: 1, get textContent() { reads.codeText++; return `${PRIVATE}_signature`; } }],
  };
  const card = { ...node({ 'data-trade-id': TRADE, 'data-chain-state': 'refunded', 'data-paid-out': 'false' }),
    querySelectorAll(selector) {
      if (selector === 'button') return [{ textContent: 'Connect seller wallet', disabled: false },
        { textContent: 'Review separate payout', disabled: true }];
      if (selector === 'ul > li') return [entry];
      if (selector === 'p') return [{ textContent: `${PRIVATE}_unrelated_paragraph` },
        { textContent: `Payout condition: ${conditions.join(', ')}` }];
      throw Error(`Unexpected synthetic card selector: ${selector}`);
    },
  };
  const document = {
    querySelector(selector) {
      if (selector === 'main') return mainPresent ? main : null;
      if (selector === '[data-review-id]' || selector === '[role="alert"]') return null;
      throw Error(`Unexpected synthetic document selector: ${selector}`);
    },
    querySelectorAll(selector) {
      assert.equal(selector, '[data-trade-id]');
      return cardPresent ? [node({ 'data-trade-id': OTHER_TRADE }), card] : [];
    },
  };
  return { document, reads };
}
const evaluateWithDocument = document => (callback, input) => structuredClone(
  runInNewContext(`(${callback.toString()})(input)`, { document, input }, { timeout: 100 }));

test('success preserves the result and invokes the actual operation once without diagnostic reads or commands', async () => {
  const { fixture, calls, logs, options } = setup(), result = { accepted: true }; let operations = 0;
  const returned = await withSolanaPayoutDiagnostics(context(fixture), markStage => {
    operations++; assert.equal(typeof markStage, 'function'); markStage('review-assertions'); return result;
  }, options);
  assert.equal(returned, result); assert.equal(operations, 1);
  assert.deepEqual(calls, { evaluate: 0, vault: 0, forbidden: 0 }); assert.deepEqual(logs, []);
});

test('a payout timeout retains the exact original error and emits only sanitized failure observations', async () => {
  const { fixture, calls, logs, options } = setup(), original = Error(`${PRIVATE}_original_timeout`); let operations = 0;
  await assert.rejects(withSolanaPayoutDiagnostics(context(fixture), () => { operations++; throw original; }, options),
    error => error === original);
  assert.equal(operations, 1); assert.deepEqual(calls, { evaluate: 1, vault: 1, forbidden: 0 }); assert.equal(logs.length, 1);
  const record = logs[0];
  assert.equal(record.kind, 'SOLANA_PAYOUT_ADMISSION_DIAGNOSTIC'); assert.equal(record.version, 1);
  assert.equal(record.scenario, 'refund'); assert.equal(record.stage, 'payout-click'); assert.equal(record.ReleaseEnabled, 0);
  assert.ok(Number.isFinite(record.elapsedMs) && record.elapsedMs >= 0);
  assert.deepEqual(record.counts, { before: { sends: 0, prompts: 0, walletConnects: 0 },
    after: { sends: 0, prompts: 0, walletConnects: 0 }, sendsUnchanged: true, promptsUnchanged: true, walletConnectsUnchanged: true });
  assert.equal(record.ui.status, 'available'); assert.equal(record.ui.payoutEnabled, false);
  assert.equal(record.ui.walletTradeMatched, true); assert.equal(record.ui.busy, false);
  assert.deepEqual(record.ui.conditions, ['rent-unknown']);
  assert.equal(record.journal.status, 'available'); assert.deepEqual(record.journal.intents, [{ action: 'refund', state: 'finalized' }]);
  assert.equal(record.journal.count, 1); assert.equal(record.journal.precedingFinalized, true);
  assert.equal(record.journal.precedingUnresolved, false); assert.equal(record.journal.otherUnresolved, false);
  assertPrivateAbsent(record);
});

test('the actual DOM collector uses direct intent text and returns redacted wallet and custody observations', async () => {
  const { document, reads } = syntheticDocument({ conditions: ['rent-shortfall', PRIVATE] });
  let raw;
  const { fixture, logs, options, calls } = setup({ evaluate: (callback, input) => {
    raw = evaluateWithDocument(document)(callback, input); return raw;
  } }), original = Error('disabled payout');
  await assert.rejects(withSolanaPayoutDiagnostics(context(fixture), failWith(original), options), error => error === original);
  assert.deepEqual(raw.intents, [{ action: 'refund', state: 'sent' }]);
  assert.deepEqual(reads, { intentText: 0, codeText: 0 }, 'neither whole intent text nor child signature text may be inspected');
  assert.deepEqual(calls, { evaluate: 1, vault: 1, forbidden: 0 });
  const observed = logs[0].ui;
  assert.equal(observed.status, 'available'); assert.equal(observed.mainPresent, true); assert.equal(observed.profilePresent, true);
  assert.equal(observed.cardPresent, true); assert.equal(observed.chainState, 'refunded'); assert.equal(observed.paidOut, false);
  assert.equal(observed.walletTradeMatched, true); assert.equal(observed.walletAccountMatched, true);
  assert.equal(observed.busy, false); assert.equal(observed.payoutPresent, true); assert.equal(observed.payoutEnabled, false);
  assert.equal(observed.intentCount, 1); assert.equal(observed.intentsTruncated, false);
  assert.deepEqual(observed.intents, [{ action: 'refund', state: 'sent' }]);
  assert.equal(observed.conditions[0], 'rent-shortfall'); assertPrivateAbsent(logs[0]);
});

test('the actual DOM collector immediately reports absent main/card without locator waits', async () => {
  for (const mainPresent of [false, true]) {
    const { document } = syntheticDocument({ mainPresent, cardPresent: false });
    const { fixture, logs, options, calls } = setup({ evaluate: evaluateWithDocument(document) }), original = Error('missing card');
    await assert.rejects(withSolanaPayoutDiagnostics(context(fixture), failWith(original), options), error => error === original);
    const observed = logs[0].ui;
    assert.equal(observed.status, 'available'); assert.equal(observed.mainPresent, mainPresent);
    assert.equal(observed.profilePresent, mainPresent); assert.equal(observed.cardPresent, false);
    assert.equal(observed.chainState, null); assert.equal(observed.paidOut, null);
    assert.equal(observed.payoutPresent, false); assert.equal(observed.payoutEnabled, null);
    assert.equal(observed.intentCount, 0); assert.deepEqual(observed.intents, []); assert.deepEqual(observed.conditions, []);
    if (!mainPresent) {
      assert.equal(observed.phase, null); assert.equal(observed.busy, null);
      assert.equal(observed.walletTradeMatched, false); assert.equal(observed.walletAccountMatched, false);
    }
    assert.deepEqual(calls, { evaluate: 1, vault: 1, forbidden: 0 }); assertPrivateAbsent(logs[0]);
  }
});

test('the actual DOM collector distinguishes trade binding from account binding using booleans only', async () => {
  for (const [tradeMatched, accountMatched] of [[true, false], [false, true], [false, false]]) {
    const { document } = syntheticDocument({ walletTrade: tradeMatched ? TRADE : OTHER_TRADE,
      walletAccount: `${PRIVATE}_${accountMatched ? 'seller' : 'other_wallet'}`, conditions: ['rent-unknown'] });
    const { fixture, logs, options } = setup({ evaluate: evaluateWithDocument(document) }), original = Error('wallet does not match');
    await assert.rejects(withSolanaPayoutDiagnostics(context(fixture), failWith(original), options), error => error === original);
    assert.equal(logs[0].ui.status, 'available');
    assert.equal(logs[0].ui.walletTradeMatched, tradeMatched); assert.equal(logs[0].ui.walletAccountMatched, accountMatched);
    assert.deepEqual(logs[0].ui.conditions, ['rent-unknown']); assertPrivateAbsent(logs[0]);
  }
});

test('the original failure keeps send, prompt and wallet connection changes visible without replacing its error', async () => {
  const { fixture, logs, options } = setup(), original = Error('original failed payout operation');
  await assert.rejects(withSolanaPayoutDiagnostics(context(fixture), () => {
    fixture.chain.summary.appSends.push({ signature: PRIVATE }); fixture.prompts.push({ privateData: PRIVATE }); fixture.walletConnects++;
    throw original;
  }, options), error => error === original);
  assert.deepEqual(logs[0].counts.after, { sends: 1, prompts: 1, walletConnects: 1 });
  assert.equal(logs[0].counts.sendsUnchanged, false); assert.equal(logs[0].counts.promptsUnchanged, false);
  assert.equal(logs[0].counts.walletConnectsUnchanged, false); assertPrivateAbsent(logs[0]);
});

for (const changed of ['sends', 'prompts', 'walletConnects']) {
  test(`a successful preparation cannot conceal a changed ${changed} count`, async () => {
    const { fixture, logs, options } = setup(); let operations = 0;
    await assert.rejects(withSolanaPayoutDiagnostics(context(fixture), () => {
      operations++;
      if (changed === 'sends') fixture.chain.summary.appSends.push({ signature: PRIVATE });
      else if (changed === 'prompts') fixture.prompts.push({ privateData: PRIVATE });
      else fixture.walletConnects++;
      return 'unexpected success';
    }, options), error => error instanceof assert.AssertionError);
    assert.equal(operations, 1); assert.equal(logs.length, 1); assert.equal(logs[0].counts[`${changed}Unchanged`], false);
    assertPrivateAbsent(logs[0]);
  });
}

test('each scenario and marked operation stage remain distinguishable without an additional operation attempt', async () => {
  for (const scenario of ['initial-release', 'replacement-after-recovery', 'promoted-recovery', 'refund']) {
    const { fixture, logs, options } = setup(), original = Error('review not acknowledged'); let operations = 0;
    await assert.rejects(withSolanaPayoutDiagnostics({ ...context(fixture), scenario, stage: 'readiness-wait' }, markStage => {
      operations++; markStage('ui-acknowledgement'); throw original;
    }, options), error => error === original);
    assert.equal(operations, 1); assert.equal(logs[0].scenario, scenario); assert.equal(logs[0].stage, 'ui-acknowledgement');
  }
});

test('a missing or locked UI does not suppress available persisted journal evidence', async () => {
  const { fixture, logs, options } = setup({ observation: ui({ mainPresent: false, profilePresent: false, cardPresent: false,
    phase: 'locked', busy: null, walletTradeMatched: false, walletAccountMatched: false, chainState: null, paidOut: null,
    payoutPresent: false, payoutEnabled: null, intents: [], conditions: [] }) }), original = Error('card disappeared');
  await assert.rejects(withSolanaPayoutDiagnostics(context(fixture), failWith(original), options), error => error === original);
  assert.equal(logs[0].ui.status, 'available'); assert.equal(logs[0].ui.cardPresent, false);
  assert.equal(logs[0].ui.phase, 'locked'); assert.equal(logs[0].journal.status, 'available');
  assert.equal(logs[0].journal.precedingFinalized, true);
});

test('a failed UI capture retains independent journal evidence and the original failure', async () => {
  const { fixture, logs, options } = setup({ evaluate: () => { throw Error(`${PRIVATE}_renderer_closed`); } }), original = Error('payout timeout');
  await assert.rejects(withSolanaPayoutDiagnostics(context(fixture), failWith(original), options), error => error === original);
  assert.equal(logs[0].ui.status, 'unavailable'); assert.equal(logs[0].journal.status, 'available'); assertPrivateAbsent(logs[0]);
});

test('a failed vault read retains independent UI evidence and the original failure', async () => {
  const { fixture, logs, options } = setup({ vault: () => { throw Error(`${PRIVATE}_vault_locked`); } }), original = Error('payout timeout');
  await assert.rejects(withSolanaPayoutDiagnostics(context(fixture), failWith(original), options), error => error === original);
  assert.equal(logs[0].ui.status, 'available'); assert.equal(logs[0].journal.status, 'unavailable'); assertPrivateAbsent(logs[0]);
});

test('a stalled diagnostic source has a bounded budget and cannot replace the original payout failure', { timeout: 3000 }, async () => {
  const { fixture, logs, options } = setup({ evaluate: () => new Promise(() => {}) }), original = Error('payout timeout');
  const began = performance.now();
  await assert.rejects(withSolanaPayoutDiagnostics(context(fixture), failWith(original), { ...options, captureTimeoutMs: 25 }),
    error => error === original);
  assert.ok(performance.now() - began < 1500, 'diagnostic collection must not wait for the stalled renderer indefinitely');
  assert.equal(logs[0].ui.status, 'timed-out'); assert.equal(logs[0].journal.status, 'available');
});

test('both failed diagnostic sources still preserve the original error without serializing their exceptions', async () => {
  const { fixture, logs, options } = setup({ evaluate: () => { throw Error(`${PRIVATE}_page`); },
    vault: () => { throw Error(`${PRIVATE}_vault`); } }), original = Error('payout timeout');
  await assert.rejects(withSolanaPayoutDiagnostics(context(fixture), failWith(original), options), error => error === original);
  assert.equal(logs[0].ui.status, 'unavailable'); assert.equal(logs[0].journal.status, 'unavailable'); assertPrivateAbsent(logs[0]);
});

test('raw observation objects are allowlisted again, truncated and stripped of private or unknown fields', async () => {
  const records = Array.from({ length: 40 }, (_, i) => intent(i === 39 ? 'payout' : 'refund', i === 39 ? 'sent' : 'finalized'));
  records.push(intent('release', 'unknown', { binding: { tradeId: OTHER_TRADE } }));
  const hostile = ui({ phase: PRIVATE, busy: PRIVATE, walletTradeMatched: PRIVATE, chainState: PRIVATE, paidOut: PRIVATE,
    payoutEnabled: PRIVATE, privateData: PRIVATE, walletAddress: `${PRIVATE}_wallet`,
    intents: [{ action: PRIVATE, state: PRIVATE, signature: PRIVATE }, ...Array.from({ length: 100 }, () =>
      ({ action: 'refund', state: 'finalized', privateData: PRIVATE }))],
    conditions: [PRIVATE, ...Array(100).fill('rent-unknown')] });
  const { fixture, logs, options } = setup({ observation: hostile, records }), original = Error(`${PRIVATE}_error`);
  await assert.rejects(withSolanaPayoutDiagnostics(context(fixture), failWith(original), options), error => error === original);
  const record = logs[0]; assertPrivateAbsent(record);
  assert.equal(Object.hasOwn(record.ui, 'privateData'), false); assert.equal(Object.hasOwn(record.ui, 'walletAddress'), false);
  assert.ok(record.ui.intents.length <= 32); assert.ok(record.ui.conditions.length <= 8);
  for (const item of [...record.ui.intents, ...record.journal.intents]) assert.deepEqual(Object.keys(item).sort(), ['action', 'state']);
  assert.equal(record.journal.count, 40); assert.equal(record.journal.intents.length, 32); assert.equal(record.journal.truncated, true);
  assert.equal(record.journal.precedingFinalized, true); assert.equal(record.journal.precedingUnresolved, false);
  assert.equal(record.journal.otherUnresolved, true, 'summaries cover records beyond the displayed 32-entry slice');
});

test('pending predecessor and other-action states remain distinct, while another trade is excluded', async () => {
  const { fixture, logs, options } = setup({ records: [intent('refund', 'sent'), intent('payout', 'prepared'),
    intent('refund', 'finalized', { binding: { tradeId: OTHER_TRADE } })] }), original = Error('payout timeout');
  await assert.rejects(withSolanaPayoutDiagnostics(context(fixture), failWith(original), options), error => error === original);
  assert.equal(logs[0].journal.count, 2); assert.equal(logs[0].journal.precedingFinalized, false);
  assert.equal(logs[0].journal.precedingUnresolved, true); assert.equal(logs[0].journal.otherUnresolved, true);
  assertPrivateAbsent(logs[0]);
});

test('unexpected scenario, stage and persisted action/state values cannot enter the diagnostic as raw strings', async () => {
  const { fixture, logs, options } = setup({ records: [intent(PRIVATE, PRIVATE)] }), original = Error('payout timeout');
  await assert.rejects(withSolanaPayoutDiagnostics({ ...context(fixture), scenario: PRIVATE }, markStage => {
    markStage(PRIVATE); throw original;
  }, options), error => error === original);
  assert.equal(logs[0].journal.status, 'available'); assert.equal(logs[0].journal.count, 1);
  assertPrivateAbsent(logs[0]);
});

for (const log of [() => { throw Error(`${PRIVATE}_log_throw`); }, async () => { throw Error(`${PRIVATE}_log_rejection`); }]) {
  test(`a ${log.constructor.name === 'AsyncFunction' ? 'rejected' : 'throwing'} logger cannot mask the original failure`, async () => {
    const { fixture, options } = setup(), original = Error('payout timeout');
    await assert.rejects(withSolanaPayoutDiagnostics(context(fixture), failWith(original), { ...options, log }),
      error => error === original);
  });
}

test('terminal predecessor evidence accepts historical terminal attempts and the exact finalized replacement', () => {
  const exact = 'd4'.repeat(16), records = [intent('release', 'dropped'), intent('release', 'cancelled'),
    intent('release', 'failed'), intent('release', 'finalized', { intentId: exact }),
    intent('release', 'sent', { binding: { tradeId: OTHER_TRADE } })];
  assert.doesNotThrow(() => assertPayoutJournalTerminal(records, TRADE, 'release', exact));
  assert.doesNotThrow(() => assertPayoutJournalTerminal([intent()], TRADE, 'refund'));
});

test('terminal evidence rejects a missing, wrong-trade, wrong-action or nonfinalized exact predecessor', () => {
  const exact = 'e5'.repeat(16), other = 'f6'.repeat(16);
  const cases = [[], [intent('refund', 'finalized', { binding: { tradeId: OTHER_TRADE }, intentId: exact })],
    [intent('release', 'finalized', { intentId: exact })], [intent('refund', 'failed', { intentId: exact })],
    [intent('refund', 'finalized', { intentId: other })],
    [intent('refund', 'finalized', { intentId: other }), intent('refund', 'dropped', { intentId: exact })]];
  for (const records of cases) assert.throws(() => assertPayoutJournalTerminal(records, TRADE, 'refund', exact), error => {
    assert.ok(error instanceof assert.AssertionError);
    assertPrivateAbsent({ message: error.message, actual: error.actual, expected: error.expected }); return true;
  });
});

test('one finalized predecessor cannot conceal an unresolved attempt of the same action', () => {
  for (const state of states.filter(value => !['finalized', 'failed', 'dropped', 'cancelled'].includes(value))) {
    assert.throws(() => assertPayoutJournalTerminal([intent(), intent('refund', state)], TRADE, 'refund'),
      error => error instanceof assert.AssertionError);
  }
});
