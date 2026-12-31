/** Failure-only observations for the existing native browser gate; no refresh, retry or wallet authority. */
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { types } from 'node:util';

const NativeAssertionError = assert.AssertionError;
const NativeError = Error;
const fnCall = Function.prototype.call.bind(Function.prototype.call);
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIsExtensible = Object.isExtensible;
const objectKeys = Object.keys;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const arrayPrototype = Array.prototype;
const numberIsSafeInteger = Number.isSafeInteger;
const numberIsFinite = Number.isFinite;
const mathMin = Math.min;
const mathMax = Math.max;
const mathRound = Math.round;
const jsonStringify = JSON.stringify;
const consoleError = console.error.bind(console);
const nativeSetTimeout = globalThis.setTimeout;
const nativeClearTimeout = globalThis.clearTimeout;
const perfNow = performance.now.bind(performance);
const NativePromise = Promise;
const promiseProto = Promise.prototype;
const isProxy = types.isProxy;
const isPromise = types.isPromise;

function assertOk(cond, message) {
  if (!cond) {
    const opts = objectCreate(null);
    opts.message = message ?? 'assertion failed';
    opts.actual = false;
    opts.expected = true;
    opts.operator = '==';
    throw new NativeAssertionError(opts);
  }
}

function def(target, key, value) {
  const desc = objectCreate(null);
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

function isDataDesc(desc) {
  return !!(desc && objectHasOwn(desc, 'value') && !objectHasOwn(desc, 'get') && !objectHasOwn(desc, 'set'));
}

function makeSet(items) {
  const map = objectCreate(null);
  for (let i = 0; i < items.length; i++) map[items[i]] = true;
  return map;
}

const ACTIONS = makeSet(['fund', 'release', 'refund', 'payout']);
const STATES = makeSet(['prepared', 'signed', 'sendMarked', 'sent', 'unknown', 'finalized', 'failed', 'dropped', 'cancelled']);
const TERMINAL = makeSet(['finalized', 'failed', 'dropped', 'cancelled']);
const SCENARIOS = makeSet(['initial-release', 'replacement-after-recovery', 'promoted-recovery', 'refund']);
const STAGES = makeSet(['readiness-wait', 'payout-click', 'review-visible', 'ui-acknowledgement', 'review-assertions', 'journal-assertions']);
const CONDITIONS = makeSet(['rent-shortfall', 'rent-unknown', 'vault-frozen']);
const PHASES = makeSet(['locked', 'working', 'ready']);
const CHAIN_STATES = makeSet(['absent', 'funded', 'released', 'refunded', 'unverified']);
const MAX_INTENTS = 32;
const MAX_CONDITIONS = 8;
const MAX_SCAN_INTENTS = 10000;

function isPlainNonProxy(value) {
  if (typeof value !== 'object' || value === null || isProxy(value)) return false;
  const proto = objectGetPrototypeOf(value);
  return proto === objectPrototype || proto === null;
}

function isArrayNonProxy(value) {
  return arrayIsArray(value) && !isProxy(value) && objectGetPrototypeOf(value) === arrayPrototype;
}

function ownData(obj, key) {
  const desc = objectGetOwnPropertyDescriptor(obj, key);
  return isDataDesc(desc) ? desc.value : undefined;
}

function hasOwnData(obj, key) {
  return isDataDesc(objectGetOwnPropertyDescriptor(obj, key));
}

function ownDataOrGetter(obj, key) {
  const desc = objectGetOwnPropertyDescriptor(obj, key);
  if (!desc) return undefined;
  if (isDataDesc(desc)) return desc.value;
  if (objectHasOwn(desc, 'get') && typeof desc.get === 'function') return fnCall(desc.get, obj);
  return undefined;
}

function getTrustedMethod(obj, key) {
  let cur = obj;
  while (cur !== null && cur !== objectPrototype) {
    if (isProxy(cur)) return undefined;
    const desc = objectGetOwnPropertyDescriptor(cur, key);
    if (desc) return isDataDesc(desc) && typeof desc.value === 'function' ? desc.value : undefined;
    cur = objectGetPrototypeOf(cur);
  }
  return undefined;
}

function pinPromiseCtor(p) {
  if (isPromise(p) && !isProxy(p) && objectGetPrototypeOf(p) === promiseProto && !objectGetOwnPropertyDescriptor(p, 'then')) {
    const ownCtor = objectGetOwnPropertyDescriptor(p, 'constructor');
    if (!ownCtor && objectIsExtensible(p)) {
      const desc = objectCreate(null);
      desc.value = NativePromise;
      desc.writable = false;
      desc.enumerable = false;
      desc.configurable = true;
      objectDefineProperty(p, 'constructor', desc);
    }
  }
  return p;
}

function isSafeNativePromise(value) {
  if (!isPromise(value) || isProxy(value) || objectGetPrototypeOf(value) !== promiseProto) return false;
  if (objectGetOwnPropertyDescriptor(value, 'then')) return false;
  pinPromiseCtor(value);
  const ownCtor = objectGetOwnPropertyDescriptor(value, 'constructor');
  if (ownCtor) return isDataDesc(ownCtor) && ownCtor.value === NativePromise;
  const protoCtor = objectGetOwnPropertyDescriptor(promiseProto, 'constructor');
  return isDataDesc(protoCtor) && protoCtor.value === NativePromise;
}

function hasThenableProperty(value) {
  let cur = value;
  while (cur !== null) {
    if (isProxy(cur)) return true;
    const desc = objectGetOwnPropertyDescriptor(cur, 'then');
    if (desc) {
      if (objectHasOwn(desc, 'get') || objectHasOwn(desc, 'set')) return true;
      return typeof desc.value === 'function';
    }
    cur = objectGetPrototypeOf(cur);
  }
  return false;
}

function assertNotProxyOrThenable(value, message) {
  if ((typeof value === 'object' && value !== null) || typeof value === 'function') {
    if (isProxy(value) || hasThenableProperty(value)) throw new NativeError(message);
  }
}

function category(value, allowed) {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' && allowed[value] === true ? value : 'unrecognized';
}

const boolean = value => (typeof value === 'boolean' ? value : null);
const count = value => (numberIsSafeInteger(value) && value >= 0 ? value : null);

function intentStates(intents) {
  const out = [];
  const limit = mathMin(intents.length, MAX_INTENTS);
  let outIdx = 0;
  for (let i = 0; i < limit; i++) {
    const intent = ownData(intents, i);
    const entry = {};
    if (isPlainNonProxy(intent)) {
      def(entry, 'action', category(ownData(intent, 'action'), ACTIONS));
      def(entry, 'state', category(ownData(intent, 'state'), STATES));
    } else {
      def(entry, 'action', null);
      def(entry, 'state', null);
    }
    def(out, outIdx++, entry);
  }
  return out;
}

function counters(fixture) {
  assertOk(typeof fixture === 'object' && fixture !== null && !isProxy(fixture), 'fixture must be a non-Proxy object');
  const chain = ownData(fixture, 'chain');
  assertOk(typeof chain === 'object' && chain !== null && !isProxy(chain), 'fixture.chain must be a non-Proxy object');
  const summary = ownData(chain, 'summary');
  assertOk(typeof summary === 'object' && summary !== null && !isProxy(summary), 'fixture.chain.summary must be a non-Proxy object');
  const appSends = ownData(summary, 'appSends');
  assertOk(isArrayNonProxy(appSends), 'fixture.chain.summary.appSends must be a non-Proxy array');
  const prompts = ownData(fixture, 'prompts');
  assertOk(isArrayNonProxy(prompts), 'fixture.prompts must be a non-Proxy array');
  const walletConnects = ownDataOrGetter(fixture, 'walletConnects');
  const out = {};
  def(out, 'sends', count(appSends.length));
  def(out, 'prompts', count(prompts.length));
  def(out, 'walletConnects', count(walletConnects));
  return out;
}

// This function executes in the browser. It reads immediate DOM observations, never locator waits,
// application globals, input values, review fields, signatures in <code>, or raw HTML.
function readUi({ tradeId, seller }) {
  const main = document.querySelector('main');
  const cards = document.querySelectorAll('[data-trade-id]');
  let trade = null;
  for (let i = 0; i < cards.length; i++) {
    if (cards[i].getAttribute('data-trade-id') === tradeId) { trade = cards[i]; break; }
  }
  let payout = null;
  if (trade) {
    const buttons = trade.querySelectorAll('button');
    for (let i = 0; i < buttons.length; i++) {
      if (buttons[i].textContent === 'Review separate payout') { payout = buttons[i]; break; }
    }
  }
  const intentNodes = trade ? trade.querySelectorAll('ul > li') : [];
  const condNodes = [];
  if (trade) {
    const paragraphs = trade.querySelectorAll('p');
    for (let i = 0; i < paragraphs.length; i++) {
      const text = paragraphs[i].textContent;
      if (typeof text === 'string' && text.startsWith('Payout condition:')) condNodes.push(paragraphs[i]);
    }
  }
  const flag = value => (value === 'true' ? true : value === 'false' ? false : null);
  const intentsOut = [];
  const intentLimit = intentNodes.length < 32 ? intentNodes.length : 32;
  for (let i = 0; i < intentLimit; i++) {
    const children = intentNodes[i].childNodes;
    let prefix = '';
    for (let j = 0; j < children.length && prefix.length < 80; j++) {
      if (children[j].nodeType === 3 && typeof children[j].textContent === 'string') {
        prefix += children[j].textContent;
      }
    }
    const match = /^([^:\s]+):\s+(\S+)/.exec(prefix.slice(0, 80));
    intentsOut.push({ action: match ? match[1] : undefined, state: match ? match[2] : undefined });
  }
  const conditionsOut = [];
  const condLimit = condNodes.length < 8 ? condNodes.length : 8;
  for (let i = 0; i < condLimit && conditionsOut.length < 8; i++) {
    const parts = condNodes[i].textContent.slice(17, 273).split(',');
    for (let j = 0; j < parts.length && conditionsOut.length < 8; j++) {
      conditionsOut.push(parts[j].trim());
    }
  }
  return {
    mainPresent: !!main, profilePresent: !!main?.getAttribute('data-profile-id'), cardPresent: !!trade,
    phase: main?.getAttribute('data-phase'), busy: flag(main?.getAttribute('aria-busy')),
    walletTradeMatched: !!main && main.getAttribute('data-wallet-trade') === tradeId,
    walletAccountMatched: !!main && main.getAttribute('data-wallet-account') === seller,
    chainState: trade?.getAttribute('data-chain-state'), paidOut: flag(trade?.getAttribute('data-paid-out')),
    payoutPresent: !!payout, payoutEnabled: payout ? !payout.disabled : null,
    reviewPresent: !!document.querySelector('[data-review-id]'), alertPresent: !!document.querySelector('[role="alert"]'),
    intentCount: intentNodes.length, intentsTruncated: intentNodes.length > 32,
    intents: intentsOut,
    conditions: conditionsOut,
  };
}

// An explicit projection also protects against unexpected DOM strings or fixture read results.
function sanitizeUi(raw) {
  assertOk(isPlainNonProxy(raw), 'UI observation must be a non-Proxy plain object');
  const rawIntents = ownData(raw, 'intents');
  const intents = isArrayNonProxy(rawIntents) ? rawIntents : [];
  const rawConditions = ownData(raw, 'conditions');
  const conditions = [];
  if (isArrayNonProxy(rawConditions)) {
    const condLimit = mathMin(rawConditions.length, MAX_CONDITIONS);
    for (let i = 0; i < condLimit; i++) {
      def(conditions, i, category(ownData(rawConditions, i), CONDITIONS));
    }
  }
  const out = {};
  def(out, 'mainPresent', boolean(ownData(raw, 'mainPresent')));
  def(out, 'profilePresent', boolean(ownData(raw, 'profilePresent')));
  def(out, 'cardPresent', boolean(ownData(raw, 'cardPresent')));
  def(out, 'phase', category(ownData(raw, 'phase'), PHASES));
  def(out, 'busy', boolean(ownData(raw, 'busy')));
  def(out, 'walletTradeMatched', boolean(ownData(raw, 'walletTradeMatched')));
  def(out, 'walletAccountMatched', boolean(ownData(raw, 'walletAccountMatched')));
  def(out, 'chainState', category(ownData(raw, 'chainState'), CHAIN_STATES));
  def(out, 'paidOut', boolean(ownData(raw, 'paidOut')));
  def(out, 'payoutPresent', boolean(ownData(raw, 'payoutPresent')));
  def(out, 'payoutEnabled', boolean(ownData(raw, 'payoutEnabled')));
  def(out, 'reviewPresent', boolean(ownData(raw, 'reviewPresent')));
  def(out, 'alertPresent', boolean(ownData(raw, 'alertPresent')));
  def(out, 'intentCount', count(ownData(raw, 'intentCount')));
  def(out, 'intentsTruncated', ownData(raw, 'intentsTruncated') === true || intents.length > MAX_INTENTS);
  def(out, 'intents', intentStates(intents));
  def(out, 'conditions', conditions);
  return out;
}

function journalObservation(stored, tradeId, precedingAction) {
  assertOk(isPlainNonProxy(stored), 'vault snapshot must be a non-Proxy plain object');
  const allIntents = ownData(stored, 'intents');
  assertOk(isArrayNonProxy(allIntents) && allIntents.length <= MAX_SCAN_INTENTS, 'vault intents must be a bounded non-Proxy array');
  assertOk(typeof tradeId === 'string' && tradeId.length > 0, 'tradeId must be a non-empty string');
  const matched = [];
  let matchCount = 0;
  let precedingFinalized = false;
  let precedingUnresolved = false;
  let otherUnresolved = false;
  for (let i = 0; i < allIntents.length; i++) {
    assertOk(hasOwnData(allIntents, i), 'vault intents must not be sparse');
    const intent = ownData(allIntents, i);
    assertOk(isPlainNonProxy(intent), 'vault intent must be a non-Proxy plain object');
    const binding = ownData(intent, 'binding');
    assertOk(isPlainNonProxy(binding), 'vault intent binding must be a non-Proxy plain object');
    if (ownData(binding, 'tradeId') !== tradeId) continue;
    const action = ownData(intent, 'action');
    const state = ownData(intent, 'state');
    if (matchCount < MAX_INTENTS) def(matched, matchCount, intent);
    matchCount++;
    const isTerminal = typeof state === 'string' && TERMINAL[state] === true;
    if (action === precedingAction) {
      if (state === 'finalized') precedingFinalized = true;
      if (!isTerminal) precedingUnresolved = true;
    } else if (!isTerminal) {
      otherUnresolved = true;
    }
  }
  const out = {};
  def(out, 'count', matchCount);
  def(out, 'truncated', matchCount > MAX_INTENTS);
  def(out, 'intents', intentStates(matched));
  def(out, 'precedingFinalized', precedingFinalized);
  def(out, 'precedingUnresolved', precedingUnresolved);
  def(out, 'otherUnresolved', otherUnresolved);
  return out;
}

function makeCarrier(status, value) {
  const carrier = objectCreate(null);
  carrier.status = status;
  carrier.value = value;
  return carrier;
}

function withStatus(status, fields) {
  const out = {};
  def(out, 'status', status);
  if (fields) {
    const keys = objectKeys(fields);
    for (let i = 0; i < keys.length; i++) {
      def(out, keys[i], ownData(fields, keys[i]));
    }
  }
  return out;
}

function observe(read, timeoutMs) {
  return pinPromiseCtor(new NativePromise(resolve => {
    let settled = false;
    const finish = carrier => {
      if (settled) return;
      settled = true;
      nativeClearTimeout(timer);
      resolve(carrier);
    };
    const timer = nativeSetTimeout(() => finish(makeCarrier('timed-out', null)), timeoutMs);
    void (async () => {
      try {
        const raw = read();
        let value;
        if (isPromise(raw)) {
          if (!isSafeNativePromise(raw)) throw new NativeError('unsafe promise');
          value = await raw;
        } else {
          assertNotProxyOrThenable(raw, 'unsafe thenable');
          value = raw;
        }
        finish(makeCarrier('available', value));
      } catch {
        finish(makeCarrier('unavailable', null));
      }
    })();
  }));
}

function defaultLog(record) {
  consoleError('payout admission diagnostic (sanitized):', jsonStringify(record));
}

/** Retain the original action, timeout, return value and thrown error; capture only after failure. */
export function withSolanaPayoutDiagnostics(params, operation, options = undefined) {
  return pinPromiseCtor((async () => {
    assertOk(isPlainNonProxy(params), 'diagnostic parameters must be a non-Proxy plain object');
    assertOk(typeof operation === 'function', 'operation must be a function');
    let log = defaultLog;
    let captureTimeoutMs = 2000;
    if (options !== undefined) {
      assertOk(isPlainNonProxy(options), 'diagnostic options must be a non-Proxy plain object');
      const optLog = ownData(options, 'log');
      if (optLog !== undefined) {
        assertOk(typeof optLog === 'function', 'diagnostic log option must be a function');
        log = optLog;
      }
      const optTimeout = ownData(options, 'captureTimeoutMs');
      if (optTimeout !== undefined) captureTimeoutMs = optTimeout;
    }
    const fixture = ownData(params, 'fixture');
    const tradeId = ownData(params, 'tradeId');
    const scenario = ownData(params, 'scenario');
    const stage = hasOwnData(params, 'stage') && ownData(params, 'stage') !== undefined ? ownData(params, 'stage') : 'payout-click';
    const precedingAction = ownData(params, 'precedingAction');

    const before = counters(fixture);
    const started = perfNow();
    let currentStage = category(stage, STAGES);
    try {
      const rawResult = operation(next => { currentStage = category(next, STAGES); });
      let result;
      if (isPromise(rawResult)) {
        if (!isSafeNativePromise(rawResult)) throw new NativeError('operation returned unsafe promise');
        result = await rawResult;
      } else {
        assertNotProxyOrThenable(rawResult, 'operation returned unsafe thenable');
        result = rawResult;
      }
      const after = counters(fixture);
      assertOk(before.sends !== null && after.sends === before.sends, 'payout admission must not broadcast');
      assertOk(before.prompts !== null && after.prompts === before.prompts, 'payout admission must not open a wallet prompt');
      assertOk(before.walletConnects !== null && after.walletConnects === before.walletConnects, 'payout admission must not reconnect the wallet');
      return result;
    } catch (original) {
      // Diagnostic sources are independent and non-atomic. A locked vault, missing card or hung
      // renderer must neither hide the original failure nor create another 45-second locator wait.
      const elapsedMs = mathMax(0, mathRound(perfNow() - started));
      try {
        const after = counters(fixture);
        const budget = numberIsFinite(captureTimeoutMs) && captureTimeoutMs > 0 ? mathMin(captureTimeoutMs, 2000) : 2000;
        const page = ownData(fixture, 'page');
        const chain = ownData(fixture, 'chain');
        const seller = chain ? ownData(chain, 'seller') : undefined;
        const vaultFn = ownData(fixture, 'vault');
        const uiPromise = observe(() => pinPromiseCtor((async () => {
          assertOk(typeof page === 'object' && page !== null && !isProxy(page), 'fixture.page must be a non-Proxy object');
          const evaluateFn = getTrustedMethod(page, 'evaluate');
          assertOk(typeof evaluateFn === 'function', 'fixture.page.evaluate must be a function');
          const evalInput = {};
          def(evalInput, 'tradeId', tradeId);
          def(evalInput, 'seller', seller);
          const evalRes = fnCall(evaluateFn, page, readUi, evalInput);
          let raw;
          if (isPromise(evalRes)) {
            if (!isSafeNativePromise(evalRes)) throw new NativeError('unsafe evaluate promise');
            raw = await evalRes;
          } else {
            assertNotProxyOrThenable(evalRes, 'unsafe evaluate thenable');
            raw = evalRes;
          }
          const sanitized = sanitizeUi(raw);
          const outCarrier = objectCreate(null);
          outCarrier.data = sanitized;
          return outCarrier;
        })()), budget);
        const journalPromise = observe(() => pinPromiseCtor((async () => {
          assertOk(typeof vaultFn === 'function', 'fixture.vault must be a function');
          const vaultRes = fnCall(vaultFn, fixture);
          let stored;
          if (isPromise(vaultRes)) {
            if (!isSafeNativePromise(vaultRes)) throw new NativeError('unsafe vault promise');
            stored = await vaultRes;
          } else {
            assertNotProxyOrThenable(vaultRes, 'unsafe vault thenable');
            stored = vaultRes;
          }
          const observed = journalObservation(stored, tradeId, precedingAction);
          const outCarrier = objectCreate(null);
          outCarrier.data = observed;
          return outCarrier;
        })()), budget);
        const uiCarrier = await uiPromise;
        const journalCarrier = await journalPromise;
        const ui = withStatus(uiCarrier.status, uiCarrier.value ? uiCarrier.value.data : null);
        const journal = withStatus(journalCarrier.status, journalCarrier.value ? journalCarrier.value.data : null);
        const counts = {};
        def(counts, 'before', before);
        def(counts, 'after', after);
        def(counts, 'sendsUnchanged', before.sends !== null && after.sends === before.sends);
        def(counts, 'promptsUnchanged', before.prompts !== null && after.prompts === before.prompts);
        def(counts, 'walletConnectsUnchanged', before.walletConnects !== null && after.walletConnects === before.walletConnects);
        const record = {};
        def(record, 'kind', 'SOLANA_PAYOUT_ADMISSION_DIAGNOSTIC');
        def(record, 'version', 1);
        def(record, 'scenario', category(scenario, SCENARIOS));
        def(record, 'stage', currentStage);
        def(record, 'elapsedMs', numberIsFinite(elapsedMs) ? elapsedMs : 0);
        def(record, 'ReleaseEnabled', 0);
        def(record, 'counts', counts);
        def(record, 'ui', ui);
        def(record, 'journal', journal);
        // The logger is synchronous in the gate. Ignore any rejected asynchronous logger without
        // awaiting it, so diagnostic output cannot replace or indefinitely postpone the original error.
        void (async () => {
          try {
            const logRes = log(record);
            if (isPromise(logRes) && isSafeNativePromise(logRes)) await logRes;
          } catch { /* ignore logger failures */ }
        })();
      } catch { /* Reporting is secondary to the original failed assertion or operation. */ }
      throw original;
    }
  })());
}

/** Additional pre-confirmation evidence; only booleans, never private records, enter assertion errors. */
export function assertPayoutJournalTerminal(intents, tradeId, action, expectedIntentId = null) {
  assertOk(action === 'release' || action === 'refund', 'payout predecessor must be release or refund');
  assertOk(typeof tradeId === 'string' && tradeId.length > 0, 'payout trade identifier must be a non-empty string');
  assertOk(expectedIntentId === null || (typeof expectedIntentId === 'string' && expectedIntentId.length > 0),
    'expected predecessor intent identifier must be null or a non-empty string');
  assertOk(isArrayNonProxy(intents) && intents.length <= MAX_SCAN_INTENTS, 'journal intents must be a bounded non-Proxy array');
  let hasFinalized = false;
  let allTerminal = true;
  let hasExactFinalized = false;
  for (let i = 0; i < intents.length; i++) {
    assertOk(hasOwnData(intents, i), 'journal intents must not be sparse');
    const intent = ownData(intents, i);
    assertOk(isPlainNonProxy(intent), 'journal intent must be a non-Proxy plain object');
    const binding = ownData(intent, 'binding');
    assertOk(isPlainNonProxy(binding), 'journal intent binding must be a non-Proxy plain object');
    const entryTradeId = ownData(binding, 'tradeId');
    assertOk(typeof entryTradeId === 'string' && entryTradeId.length > 0, 'journal intent tradeId must be a non-empty string');
    const entryAction = ownData(intent, 'action');
    const entryState = ownData(intent, 'state');
    assertOk(typeof entryAction === 'string' && typeof entryState === 'string', 'journal intent action and state must be strings');
    if (entryTradeId !== tradeId || entryAction !== action) continue;
    if (entryState === 'finalized') {
      hasFinalized = true;
      if (expectedIntentId !== null && ownData(intent, 'intentId') === expectedIntentId) hasExactFinalized = true;
    }
    if (TERMINAL[entryState] !== true) allTerminal = false;
  }
  assertOk(hasFinalized, 'payout requires a finalized predecessor journal entry');
  assertOk(allTerminal, 'payout must not bypass an unresolved predecessor intent');
  if (expectedIntentId !== null) assertOk(hasExactFinalized, 'payout requires finalized evidence for the exact preceding intent');
}
