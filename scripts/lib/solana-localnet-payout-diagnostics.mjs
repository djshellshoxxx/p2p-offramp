/** Failure-only observations for the existing native browser gate; no refresh, retry or wallet authority. */
import assert from 'node:assert/strict';

const ACTIONS = ['fund', 'release', 'refund', 'payout'];
const STATES = ['prepared', 'signed', 'sendMarked', 'sent', 'unknown', 'finalized', 'failed', 'dropped', 'cancelled'];
const TERMINAL = ['finalized', 'failed', 'dropped', 'cancelled'];
const SCENARIOS = ['initial-release', 'replacement-after-recovery', 'promoted-recovery', 'refund'];
const STAGES = ['readiness-wait', 'payout-click', 'review-visible', 'ui-acknowledgement', 'review-assertions', 'journal-assertions'];
const CONDITIONS = ['rent-shortfall', 'rent-unknown', 'vault-frozen'];
const MAX_INTENTS = 32, MAX_CONDITIONS = 8;
const category = (value, allowed) => value == null ? null : allowed.includes(value) ? value : 'unrecognized';
const boolean = value => typeof value === 'boolean' ? value : null;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const intentStates = intents => intents.slice(0, MAX_INTENTS).map(intent => ({
  action: category(intent?.action, ACTIONS), state: category(intent?.state, STATES),
}));
const counters = fixture => ({ sends: count(fixture.chain.summary.appSends.length),
  prompts: count(fixture.prompts.length), walletConnects: count(fixture.walletConnects) });

// This function executes in the browser. It reads immediate DOM observations, never locator waits,
// application globals, input values, review fields, signatures in <code>, or raw HTML.
function readUi({ tradeId, seller }) {
  const main = document.querySelector('main');
  const trade = [...document.querySelectorAll('[data-trade-id]')].find(node => node.getAttribute('data-trade-id') === tradeId);
  const payout = trade && [...trade.querySelectorAll('button')].find(node => node.textContent === 'Review separate payout');
  const intents = trade ? [...trade.querySelectorAll('ul > li')] : [];
  const conditions = trade ? [...trade.querySelectorAll('p')].filter(node => node.textContent.startsWith('Payout condition:')) : [];
  const flag = value => value === 'true' ? true : value === 'false' ? false : null;
  return {
    mainPresent: !!main, profilePresent: !!main?.getAttribute('data-profile-id'), cardPresent: !!trade,
    phase: main?.getAttribute('data-phase'), busy: flag(main?.getAttribute('aria-busy')),
    walletTradeMatched: !!main && main.getAttribute('data-wallet-trade') === tradeId,
    walletAccountMatched: !!main && main.getAttribute('data-wallet-account') === seller,
    chainState: trade?.getAttribute('data-chain-state'), paidOut: flag(trade?.getAttribute('data-paid-out')),
    payoutPresent: !!payout, payoutEnabled: payout ? !payout.disabled : null,
    reviewPresent: !!document.querySelector('[data-review-id]'), alertPresent: !!document.querySelector('[role="alert"]'),
    intentCount: intents.length, intentsTruncated: intents.length > 32,
    intents: intents.slice(0, 32).map(node => {
      const prefix = [...node.childNodes].filter(child => child.nodeType === 3).map(child => child.textContent).join('').slice(0, 80);
      const match = /^([^:\s]+):\s+(\S+)/.exec(prefix);
      return { action: match?.[1], state: match?.[2] };
    }),
    conditions: conditions.slice(0, 8).flatMap(node => node.textContent.slice(17, 273).split(',').map(value => value.trim())).slice(0, 8),
  };
}

// An explicit projection also protects against unexpected DOM strings or fixture read results.
function sanitizeUi(raw) {
  const intents = Array.isArray(raw?.intents) ? raw.intents : [];
  return {
    mainPresent: boolean(raw?.mainPresent), profilePresent: boolean(raw?.profilePresent), cardPresent: boolean(raw?.cardPresent),
    phase: category(raw?.phase, ['locked', 'working', 'ready']), busy: boolean(raw?.busy),
    walletTradeMatched: boolean(raw?.walletTradeMatched), walletAccountMatched: boolean(raw?.walletAccountMatched),
    chainState: category(raw?.chainState, ['absent', 'funded', 'released', 'refunded', 'unverified']), paidOut: boolean(raw?.paidOut),
    payoutPresent: boolean(raw?.payoutPresent), payoutEnabled: boolean(raw?.payoutEnabled),
    reviewPresent: boolean(raw?.reviewPresent), alertPresent: boolean(raw?.alertPresent),
    intentCount: count(raw?.intentCount), intentsTruncated: raw?.intentsTruncated === true || intents.length > MAX_INTENTS,
    intents: intentStates(intents),
    conditions: (Array.isArray(raw?.conditions) ? raw.conditions : []).slice(0, MAX_CONDITIONS).map(value => category(value, CONDITIONS)),
  };
}

function journalObservation(stored, tradeId, precedingAction) {
  const intents = stored.intents.filter(intent => intent.binding.tradeId === tradeId);
  return { count: intents.length, truncated: intents.length > MAX_INTENTS, intents: intentStates(intents),
    precedingFinalized: intents.some(intent => intent.action === precedingAction && intent.state === 'finalized'),
    precedingUnresolved: intents.some(intent => intent.action === precedingAction && !TERMINAL.includes(intent.state)),
    otherUnresolved: intents.some(intent => intent.action !== precedingAction && !TERMINAL.includes(intent.state)),
  };
}

async function observe(read, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(read).then(value => ({ status: 'available', ...value }), () => ({ status: 'unavailable' })),
      new Promise(resolve => { timer = setTimeout(() => resolve({ status: 'timed-out' }), timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); }
}

/** Retain the original action, timeout, return value and thrown error; capture only after failure. */
export async function withSolanaPayoutDiagnostics({ fixture, tradeId, scenario, stage = 'payout-click', precedingAction }, operation,
  { log = record => console.error('payout admission diagnostic (sanitized):', JSON.stringify(record)), captureTimeoutMs = 2000 } = {}) {
  const before = counters(fixture), started = performance.now();
  let currentStage = category(stage, STAGES);
  try {
    const result = await operation(next => { currentStage = category(next, STAGES); });
    const after = counters(fixture);
    assert.equal(after.sends, before.sends, 'payout admission must not broadcast');
    assert.equal(after.prompts, before.prompts, 'payout admission must not open a wallet prompt');
    assert.equal(after.walletConnects, before.walletConnects, 'payout admission must not reconnect the wallet');
    return result;
  } catch (original) {
    // Diagnostic sources are independent and non-atomic. A locked vault, missing card or hung
    // renderer must neither hide the original failure nor create another 45-second locator wait.
    const elapsedMs = Math.round(performance.now() - started), after = counters(fixture);
    try {
      const budget = Number.isFinite(captureTimeoutMs) && captureTimeoutMs > 0 ? Math.min(captureTimeoutMs, 2000) : 2000;
      const [ui, journal] = await Promise.all([
        observe(async () => sanitizeUi(await fixture.page.evaluate(readUi, { tradeId, seller: fixture.chain.seller })), budget),
        observe(async () => journalObservation(await fixture.vault(), tradeId, precedingAction), budget),
      ]);
      // The logger is synchronous in the gate. Ignore any rejected asynchronous logger without
      // awaiting it, so diagnostic output cannot replace or indefinitely postpone the original error.
      Promise.resolve(log({ kind: 'SOLANA_PAYOUT_ADMISSION_DIAGNOSTIC', version: 1,
        scenario: category(scenario, SCENARIOS), stage: currentStage, elapsedMs, ReleaseEnabled: 0,
        counts: { before, after, sendsUnchanged: after.sends === before.sends,
          promptsUnchanged: after.prompts === before.prompts, walletConnectsUnchanged: after.walletConnects === before.walletConnects },
        ui, journal,
      })).catch(() => {});
    } catch { /* Reporting is secondary to the original failed assertion or operation. */ }
    throw original;
  }
}

/** Additional pre-confirmation evidence; only booleans, never private records, enter assertion errors. */
export function assertPayoutJournalTerminal(intents, tradeId, action, expectedIntentId = null) {
  assert.ok(['release', 'refund'].includes(action), 'payout predecessor must be release or refund');
  const predecessors = intents.filter(intent => intent.binding.tradeId === tradeId && intent.action === action);
  assert.ok(predecessors.some(intent => intent.state === 'finalized'), 'payout requires a finalized predecessor journal entry');
  assert.ok(predecessors.every(intent => TERMINAL.includes(intent.state)), 'payout must not bypass an unresolved predecessor intent');
  if (expectedIntentId !== null) assert.ok(predecessors.some(intent => intent.intentId === expectedIntentId && intent.state === 'finalized'),
    'payout requires finalized evidence for the exact preceding intent');
}
