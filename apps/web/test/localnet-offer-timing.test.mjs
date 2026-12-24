/**
 * The seller picks how long the buyer has to accept and how long the escrow runs before a refund opens. The inputs
 * are whole minutes and whole hours, checked in the browser with the same bounds the command parser enforces and the
 * same G16 funding rule the controller applies, so an invalid choice fails before any review exists.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { transformWithOxc } from 'vite';
import { ACCEPT_MINUTES, ESCROW_HOURS, parseOfferTiming } from '../src/localnet/offer-timing.ts';
import { parseLocalnetCommand } from '../src/localnet/validation.ts';
import { MAX_ESCROW_SECONDS, MIN_ESCROW_SECONDS } from '../../../packages/domain/src/trade-terms.ts';
import { world, negotiate } from './support/localnet-resumption-fixture.mjs';

const NOW = 1_700_000_000_000;
const offer = extra => ({ type: 'review.prepare', action: 'offer', sessionId: 'session', fiatMinorUnits: '1000', fiatScale: 2, paymentInstructions: 'x', ...extra });

test('the defaults keep the controller defaults: 15 minutes to accept and one hour before a refund', () => {
  assert.equal(ACCEPT_MINUTES.default, 15); assert.equal(ESCROW_HOURS.default, 1);
  const result = parseOfferTiming(String(ACCEPT_MINUTES.default), String(ESCROW_HOURS.default), NOW);
  assert.equal(result.ok, true);
  assert.deepEqual(result.timing, { acceptForSeconds: 900, escrowForSeconds: 3600, acceptAtMs: NOW + 900_000, refundAtMs: NOW + 3_600_000 });
});

test('the hints sit inside the bounds the parser accepts, and the extremes round-trip through it', () => {
  assert.deepEqual([ACCEPT_MINUTES.min, ACCEPT_MINUTES.max], [3, 30]);
  assert.deepEqual([ESCROW_HOURS.min, ESCROW_HOURS.max], [1, 167]);
  // One hour under the parser maximum: funding allows exactly 604800 s from the observed chain time, so a lagging chain clock would refuse 168 h.
  assert.equal(ESCROW_HOURS.max * 3600, MAX_ESCROW_SECONDS - 3600);
  for (const minutes of [ACCEPT_MINUTES.min, 15, ACCEPT_MINUTES.max]) for (const hours of [ESCROW_HOURS.min, 24, ESCROW_HOURS.max]) {
    const result = parseOfferTiming(String(minutes), String(hours), NOW);
    assert.equal(result.ok, true, `${minutes} min, ${hours} h`);
    const { acceptForSeconds, escrowForSeconds } = result.timing;
    assert.equal(acceptForSeconds, minutes * 60); assert.equal(escrowForSeconds, hours * 3600);
    assert.ok(escrowForSeconds >= MIN_ESCROW_SECONDS);
    const parsed = parseLocalnetCommand(offer({ acceptForSeconds, escrowForSeconds }));
    assert.equal(parsed.acceptForSeconds, acceptForSeconds); assert.equal(parsed.escrowForSeconds, escrowForSeconds);
  }
});

test('anything outside the bounds, or not a plain whole number, is refused with a sentence that names the range', () => {
  for (const [minutes, hours, mentions] of [
    ['2', '1', /3 to 30 minutes/], ['31', '1', /3 to 30 minutes/], ['0', '1', /3 to 30 minutes/], ['', '1', /3 to 30 minutes/],
    ['15', '0', /1 to 167 hours/], ['15', '168', /1 to 167 hours/], ['15', '169', /1 to 167 hours/], ['15', '', /1 to 167 hours/],
    ['1.5', '1', /whole number/], ['-5', '1', /whole number/], ['1e1', '1', /whole number/], ['0x10', '1', /whole number/], [' 15', '1', /whole number/],
    ['15', '1.5', /whole number/], ['15', '+2', /whole number/], ['15', '٣', /whole number/], ['9'.repeat(40), '1', /3 to 30 minutes/],
  ]) {
    const result = parseOfferTiming(minutes, hours, NOW);
    assert.equal(result.ok, false, `${JSON.stringify([minutes, hours])}`);
    assert.match(result.error, mentions, `${JSON.stringify([minutes, hours])}`);
    assert.equal('timing' in result, false);
  }
  // Every refusal is also something the parser refuses, so the form never offers what the controller would not take.
  for (const [acceptForSeconds, escrowForSeconds] of [[120, 3600], [1860, 3600], [900, 1800], [900, 604_860]]) {
    assert.throws(() => parseLocalnetCommand(offer({ acceptForSeconds, escrowForSeconds })), undefined, `${acceptForSeconds}/${escrowForSeconds}`);
  }
  // The form is stricter than the parser at the top edge only: 168 h stays a valid command, it is just not offered.
  assert.equal(parseLocalnetCommand(offer({ acceptForSeconds: 900, escrowForSeconds: MAX_ESCROW_SECONDS })).escrowForSeconds, MAX_ESCROW_SECONDS);
});

test('the derived times count from the clock it is given and stay exact across the whole range', () => {
  const result = parseOfferTiming('30', '167', NOW);
  assert.equal(result.ok, true);
  assert.equal(result.timing.acceptAtMs, NOW + 1_800_000);
  assert.equal(result.timing.refundAtMs, NOW + 601_200_000);
  assert.equal(parseOfferTiming('15', '2', NOW + 5_000).timing.refundAtMs, NOW + 5_000 + 7_200_000);
});

// Execute the real OfferForm source with render-only hooks. Wallet, Worker and chain behavior stay in the controller tests.
const jsx = (type, props, ...children) => ({ type, props: { ...props, children } });
const nodes = (node, predicate) => Array.isArray(node) ? node.flatMap(child => nodes(child, predicate)) :
  !node || typeof node !== 'object' ? [] : [...(predicate(node) ? [node] : []), ...nodes(node.props?.children, predicate)];
const words = node => Array.isArray(node) ? node.map(words).join('') : typeof node === 'string' || typeof node === 'number' ? String(node)
  : node?.props ? words(node.props.children) : '';
async function offerForm(now = NOW) {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function OfferForm('), source.indexOf('function Sessions('));
  const { code } = await transformWithOxc(body, 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });
  const slots = [], sent = [];
  let index = 0;
  const context = { jsx, React: { Fragment: 'fragment' }, parseOfferTiming, ACCEPT_MINUTES, ESCROW_HOURS, Date: class extends Date { static now() { return now; } },
    useState(initial) { const slot = index++; if (!(slot in slots)) slots[slot] = initial; return [slots[slot], value => { slots[slot] = value; }]; } };
  runInNewContext(`${code}\nglobalThis.render = OfferForm;`, context);
  const render = (busy = false) => { index = 0; return context.render({ sessionId: 'session', busy, send: async command => { sent.push(command); } }); };
  const field = id => nodes(render(), node => node.props?.id === id)[0];
  const type = (id, value) => field(id).props.onChange({ target: { value } });
  const submit = (busy = false) => nodes(render(busy), node => node.type === 'form')[0].props.onSubmit({ preventDefault() {} });
  return { render, field, type, submit, sent };
}

test('the form starts at 15 minutes and 1 hour, names the range, and submits the explicit seconds', async () => {
  const ui = await offerForm();
  assert.equal(ui.field('localnet-accept-minutes').props.value, '15'); assert.equal(ui.field('localnet-escrow-hours').props.value, '1');
  assert.equal(ui.field('localnet-accept-minutes').props.min, 3); assert.equal(ui.field('localnet-accept-minutes').props.max, 30);
  assert.equal(ui.field('localnet-escrow-hours').props.min, 1); assert.equal(ui.field('localnet-escrow-hours').props.max, 167);
  const shown = words(ui.render());
  assert.match(shown, /3 to 30 minutes/); assert.match(shown, /1 to 167 hours/);
  ui.type('localnet-payment', 'IBAN of the seller');
  ui.type('localnet-accept-minutes', '30'); ui.type('localnet-escrow-hours', '4');
  ui.submit();
  assert.deepEqual(JSON.parse(JSON.stringify(ui.sent)), [{ type: 'review.prepare', action: 'offer', sessionId: 'session', fiatMinorUnits: '1000', fiatScale: 2,
    paymentInstructions: 'IBAN of the seller', acceptForSeconds: 1800, escrowForSeconds: 14_400 }]);
  assert.equal(parseLocalnetCommand(JSON.parse(JSON.stringify(ui.sent[0]))).escrowForSeconds, 14_400, 'the controller parser takes exactly what the form sends');
});

test('an invalid choice shows the reason, sends nothing, and the derived times follow the inputs', async () => {
  const ui = await offerForm();
  ui.type('localnet-payment', 'x');
  for (const [minutes, hours] of [['2', '1'], ['31', '1'], ['15', '0'], ['15', '168'], ['15', '169'], ['', '1'], ['15', '1.5']]) {
    ui.type('localnet-accept-minutes', minutes); ui.type('localnet-escrow-hours', hours);
    ui.submit();
    assert.deepEqual(ui.sent, [], `${minutes}/${hours} is refused before submit`);
    const alert = nodes(ui.render(), node => node.props?.id === 'localnet-timing-error')[0];
    assert.ok(alert, `${minutes}/${hours} says why`);
    assert.equal(nodes(ui.render(), node => node.props?.id === 'localnet-timing-times').length, 0, 'no derived times for an invalid choice');
  }
  ui.type('localnet-accept-minutes', '20'); ui.type('localnet-escrow-hours', '3');
  assert.equal(nodes(ui.render(), node => node.props?.id === 'localnet-timing-error').length, 0);
  const times = words(nodes(ui.render(), node => node.props?.id === 'localnet-timing-times')[0]);
  assert.ok(times.includes(new Date(NOW + 20 * 60_000).toLocaleString()), times);
  assert.ok(times.includes(new Date(NOW + 3 * 3_600_000).toLocaleString()), times);
  // A busy form never submits, valid or not.
  ui.submit(true);
  assert.deepEqual(ui.sent, []);
});

test('chosen timing reaches the trade through the unchanged controller, and a bad value is refused there too', async t => {
  const w = await world(t), { seller } = w;
  const id = await negotiate(w, { offer: { acceptForSeconds: 1800, escrowForSeconds: 4 * 3600 } });
  await seller.command({ type: 'refresh' });
  const trade = seller.snapshot.trades.find(entry => entry.id === id);
  assert.equal(BigInt(trade.escrowExpirySeconds) - BigInt(trade.acceptBeforeSeconds), BigInt(4 * 3600 - 1800), 'the two chosen offsets are in the signed terms');
  const refused = await seller.command({ type: 'review.prepare', action: 'offer', sessionId: 'x', fiatMinorUnits: '1000', fiatScale: 2, paymentInstructions: 'y',
    acceptForSeconds: 60, escrowForSeconds: 3600 }, false);
  assert.equal(refused.ok, false); assert.equal(refused.code, 'INVALID_INPUT');
});
