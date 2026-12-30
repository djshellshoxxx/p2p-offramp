import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { transformWithOxc } from 'vite';
import { resultCopy } from '../src/localnet/result-copy.ts';

const GENERIC = 'Review the current profile, wallet, and trade state before trying again.';
const GENERIC_LEAD = 'The operation was refused:';

// Independent expectation per code: tone, plus the words a person acting on the notice needs.
const TABLE = {
  BROADCAST_UNKNOWN: ['unknown-outcome', [/may already have sent/i, /do not repeat/i, /Transaction recovery status/, /wallet history/i, /refresh/i]],
  RELAY_ACK_UNKNOWN: ['unknown-outcome', [/may already have been delivered/i, /do not (?:repeat|send)/i, /Transaction recovery status/, /wallet history/i, /refresh/i]],
  REVIEW_EXPIRED: ['action', [/expired/i, /prepare a new review/i]],
  TIMEOUT: ['action', [/timed out/i, /refresh/i]],
  BUSY: ['action', [/still running/i, /try again/i]],
  NONCE_HELD: ['action', [/no new one was prepared/i, /profile stays open/i, /hold note/i, /blocks/i, /refresh/i]],
  WALLET_REQUIRED: ['action', [/connect your wallet/i]],
  PEER_REACCEPTANCE_REQUIRED: ['action', [/peer/i, /Recheck and resume saved trade/, /new negotiation/i]],
  TOKEN_ALLOWANCE_REQUIRED: ['action', [/allowance/i, /finalize/i, /review funding/i]],
  ACCEPTANCE_REQUIRED: ['action', [/both wallets/i, /refresh/i]],
  FIAT_RECEIPT_CONFIRMATION_REQUIRED: ['action', [/bank account/i, /review release/i]],
  LOCKED: ['action', [/locked/i, /unlock/i, /reconnect your wallet/i, /refresh/i]],
  NEGOTIATION_STILL_OPEN: ['action', [/offer was withdrawn/i, /still open/i, /have not been told/i, /Private negotiations/, /Cancel negotiation/]],
  NEGOTIATION_PARTLY_OPEN: ['action', [/offer was withdrawn/i, /ended here/i, /did not confirm/i, /still open/i, /Private negotiations/, /Cancel negotiation/]],
  AD_EDIT_STILL_OPEN: ['action', [/updated offer was published/i, /still open/i, /have not been told/i, /Private negotiations/, /Cancel negotiation/]],
  AD_EDIT_PARTLY_OPEN: ['action', [/updated offer was published/i, /ended here/i, /did not confirm/i, /still open/i, /Private negotiations/, /Cancel negotiation/]],
  NEGOTIATION_END_NOT_SENT: ['action', [/still open/i, /nothing was sent/i, /not been told/i, /Private negotiations/, /again/i]],
  STALE_BLOCK: ['action', [/local chain has no recent block/i, /refresh/i]],
  WITHDRAWAL_UNAVAILABLE: ['action', [/deferred credit/i, /refresh/i]],
  DEFERRED_CREDIT_PENDING: ['action', [/deferred payout credit/i, /Review withdrawal/, /refresh/i]],
};

test('every mapped code has one specific notice with the tone and words a reader acts on', () => {
  for (const [code, [tone, patterns]] of Object.entries(TABLE)) {
    const copy = resultCopy(code);
    assert.equal(copy.tone, tone, code);
    assert.equal(copy.lead, undefined, `${code} has no refused lead-in`);
    assert.ok(copy.text.length > 40 && copy.text.length < 400, `${code}: ${copy.text.length}`);
    assert.equal(copy.text.includes(code), false, `${code}: the caller prints the literal code in its own code element`);
    assert.doesNotMatch(copy.text, /The operation was refused/, code);
    for (const pattern of patterns) assert.match(copy.text, pattern, `${code}: ${pattern}`);
  }
});

test('unknown-outcome codes never read as a plain refusal and never invite a repeat', () => {
  for (const code of ['BROADCAST_UNKNOWN', 'RELAY_ACK_UNKNOWN']) {
    const { text } = resultCopy(code);
    assert.match(text, /may already have/i, code);
    assert.match(text, /do not (?:repeat|send)/i, code);
    assert.doesNotMatch(text, /try again|prepare a new review|was refused|failed/i, code);
  }
  // Codes that mean "nothing was done yet" stay actionable instead of alarming.
  for (const code of Object.keys(TABLE).filter(code => !code.endsWith('_UNKNOWN'))) assert.equal(resultCopy(code).tone, 'action', code);
});

test('codes that leave a negotiation open never claim that every negotiation ended', () => {
  for (const code of ['NEGOTIATION_STILL_OPEN', 'NEGOTIATION_END_NOT_SENT']) assert.doesNotMatch(resultCopy(code).text, /ended here|is final/i, code);
  assert.match(resultCopy('NEGOTIATION_PARTLY_OPEN').text, /^The offer was withdrawn\. At least one negotiation ended here/);
  // A manual end says nothing about an offer: either side may use it, and the offer may still be listed.
  assert.doesNotMatch(resultCopy('NEGOTIATION_END_NOT_SENT').text, /withdrawn/i);
});

test('any other code falls back to the generic refusal text', () => {
  for (const code of ['SOMETHING_NEW', 'OPERATION_REFUSED', 'SERVICE_UNAVAILABLE', '', 'constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    assert.deepEqual({ ...resultCopy(code) }, { tone: 'refused', lead: GENERIC_LEAD, text: GENERIC }, code);
  }
});

test('copy is frozen so a caller cannot rewrite a notice for the next render', () => {
  for (const code of [...Object.keys(TABLE), 'UNMAPPED']) {
    const copy = resultCopy(code);
    assert.equal(Object.isFrozen(copy), true, code);
    assert.throws(() => { copy.text = 'changed'; }, TypeError, code);
  }
});

// Execute the real notice component with the real copy table. DOM qualification stays in the browser gate.
const jsx = (type, props, ...children) => ({ type, props: { ...props, children } });
const nodes = (node, found = []) => {
  if (Array.isArray(node)) { for (const child of node) nodes(child, found); return found; }
  if (node && typeof node === 'object') { found.push(node); nodes(node.props?.children, found); }
  return found;
};
const words = node => (Array.isArray(node) ? node : [node]).flatMap(child => child && typeof child === 'object' ? words(child.props?.children) : [child])
  .filter(child => typeof child === 'string').join('');

test('the notice keeps the literal code in a code element inside an alert, for every code', async () => {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const start = source.indexOf('function ResultNotice('), end = source.indexOf('function InterruptedRestore(');
  assert.ok(start >= 0 && end > start, 'ResultNotice sits ahead of InterruptedRestore');
  const { code } = await transformWithOxc(source.slice(start, end), 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });
  const context = { resultCopy, jsx, React: { Fragment: 'fragment' } };
  runInNewContext(`${code}\nglobalThis.ResultNotice = ResultNotice;`, context);
  for (const shown of [...Object.keys(TABLE), 'SOMETHING_NEW']) {
    const tree = context.ResultNotice({ code: shown });
    assert.equal(tree.type, 'p'); assert.equal(tree.props.role, 'alert', shown);
    const literal = nodes(tree).filter(node => node.type === 'code');
    assert.equal(literal.length, 1, shown);
    assert.equal(words(literal[0].props.children), shown);
    assert.equal(tree.props['data-tone'], resultCopy(shown).tone);
    assert.ok(words(tree.props.children).includes(resultCopy(shown).text), shown);
  }
  // The generic text reads exactly as before: lead, literal code, then the review sentence.
  assert.equal(words(context.ResultNotice({ code: 'SOMETHING_NEW' }).props.children),
    `${GENERIC_LEAD} SOMETHING_NEW. ${GENERIC}`);
});

test('LocalnetRoot routes only the codes without a dedicated notice through the table', async () => {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const root = source.slice(source.indexOf('export function LocalnetRoot'));
  assert.equal(root.split('<ResultNotice ').length, 2, 'one fallback notice');
  assert.ok(root.includes(": error && <ResultNotice code={error} />}"), 'the notice ends the chain');
  // The dedicated notices (payment, delivery, chain, approval and receipt) keep their own markup and tests.
  for (const code of ['PAYMENT_WINDOW_CLOSED', 'PAYMENT_UNVERIFIED', 'UNSAFE_PAYMENT_TEXT', 'NEGOTIATION_DELIVERY_UNKNOWN',
    'AD_WITHDRAWAL_DELIVERY_UNKNOWN', 'CHAT_DELIVERY_UNKNOWN', 'AD_UNAVAILABLE', 'WRONG_CHAIN', 'APPROVAL_UNVERIFIED', 'RECEIPT_UNVERIFIED']) {
    assert.ok(root.includes(`error === '${code}'`), code);
    assert.equal(Object.hasOwn(TABLE, code), false, `${code} is not duplicated in the table`);
  }
  assert.equal(root.includes('The operation was refused'), false, 'the generic sentence lives only in the copy table');
});
