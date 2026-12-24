import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setImmediate as turn } from 'node:timers/promises';
import { encodeCapabilities, encodePrivateAgreement, encodeSolanaTerms } from '../../../packages/domain/index.ts';
import { CHAIN_TIME, key } from '../../../packages/chain-solana/test/support.mjs';
import { SELLER, BUYER } from '../../../packages/chain-solana/test/lifecycle-support.mjs';
import { createSolanaFundingProposalRecord, parseSolanaFundingProposal } from '../src/solana-localnet/funding-proposal.ts';
import { parseSolanaCommand } from '../src/solana-localnet/validation.ts';
import { fixture, success, deferred } from './solana-funding-flow-support.mjs';
import { mounted, nodes, words } from './solana-funding-flow-ui-support.mjs';

const api = await import('../src/solana-localnet/proposal-composer.ts').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND') return {}; throw error;
});
const enc = new TextEncoder(), U64 = (1n << 64n) - 1n, MARGIN = '300';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
// plan.ts pins new funding to this core hash: the empty capability list encodes as one zero count byte.
const CORE_CAPABILITIES_HASH = sha(Uint8Array.of(0));
const pins = { genesisHash: key('composer-genesis'), programId: key('composer-program') };
const input = (changes = {}) => ({ seller: SELLER.address, buyer: BUYER.address, amountBaseUnits: '1500000000',
  acceptWindowSeconds: '3600', escrowWindowSeconds: '86400', fiatCurrency: 'USD', fiatMinorUnits: '12500', fiatScale: 2,
  paymentInstructions: 'Synthetic bank, reference 42', ...changes });
const counterBytes = () => { let n = 0; return length => new Uint8Array(length).fill(++n); };
const compose = async (changes = {}, now = '1000000', margin = MARGIN, random = counterBytes()) =>
  api.completeSolanaProposal(await api.draftSolanaProposal(input(changes), pins, random), now, margin);
const code = expected => error => { assert.equal(error.code, expected); return true; };

test('composed terms are exact, in lamports and chain seconds, and hash like the import path', async () => {
  const made = await compose(), document = JSON.parse(made.proposalJson), agreement = JSON.parse(made.privateAgreementJson);
  assert.deepEqual(document, { format: 'p2p-offramp/solana-local-funding-proposal/v1', terms: {
    acceptBeforeSeconds: '1003600', amountBaseUnits: '1500000000', assetKind: 'native', buyer: BUYER.address,
    capabilitiesHash: CORE_CAPABILITIES_HASH, escrowExpirySeconds: '1086400', genesisHash: pins.genesisHash, mint: null,
    orderId: '01'.repeat(32), privateAgreementHash: sha(encodePrivateAgreement(agreement)), programId: pins.programId, revision: '1',
    seller: SELLER.address, sellerNonce: '02'.repeat(32), tokenProgram: null } });
  assert.deepEqual(agreement, { v: 1, orderId: '01'.repeat(32), revision: '1', fiatCurrency: 'USD', fiatMinorUnits: '12500', fiatScale: 2,
    paymentInstructions: 'Synthetic bank, reference 42', capabilities: [], agreementSalt: '03'.repeat(32) });
  assert.equal(CORE_CAPABILITIES_HASH, sha(encodeCapabilities([])));
  const imported = await parseSolanaFundingProposal(enc.encode(made.proposalJson));
  assert.equal(made.termsHash, imported.termsHash);
  assert.equal(made.termsHash, sha(encodeSolanaTerms(document.terms)));
  assert.deepEqual(made.terms, imported.document.terms);
});
test('the public proposal carries no private agreement text or salt', async () => {
  const made = await compose();
  for (const secret of ['Synthetic bank', '03'.repeat(32), '12500', 'USD']) assert.ok(!made.proposalJson.includes(secret));
});
test('default randomness is fresh for the order, nonce and salt of every draft', async () => {
  const seen = new Set();
  for (let i = 0; i < 3; i++) {
    const made = await api.completeSolanaProposal(await api.draftSolanaProposal(input(), pins), '1000000', MARGIN), a = JSON.parse(made.privateAgreementJson);
    for (const value of [a.orderId, a.agreementSalt, made.terms.sellerNonce]) { assert.match(value, /^[0-9a-f]{64}$/); seen.add(value); }
  }
  assert.equal(seen.size, 9);
});
test('repeated or short randomness is refused', async () => {
  await assert.rejects(compose({}, '1000000', MARGIN, n => new Uint8Array(n)), code('UNAVAILABLE'));
  await assert.rejects(compose({}, '1000000', MARGIN, () => new Uint8Array(31)), code('UNAVAILABLE'));
});
test('chain-time windows hold at the read and after the submit margin, at exact boundaries', async () => {
  await compose({ acceptWindowSeconds: '301', escrowWindowSeconds: '2100' });
  await compose({ escrowWindowSeconds: '604800' });
  for (const changes of [{ acceptWindowSeconds: '300' }, { escrowWindowSeconds: '2099', acceptWindowSeconds: '301' },
    { escrowWindowSeconds: '604801' }, { acceptWindowSeconds: '86401' }])
    await assert.rejects(compose(changes), code('UNFUNDABLE_WINDOW'), JSON.stringify(changes));
  await compose({ acceptWindowSeconds: '1', escrowWindowSeconds: '1800' }, '1000000', '0');
});
test('deadlines and principal stay inside u64 without rounding', async () => {
  const edge = await compose({ amountBaseUnits: U64.toString() }, (U64 - 86400n).toString());
  assert.equal(edge.terms.escrowExpirySeconds, U64.toString()); assert.equal(edge.terms.amountBaseUnits, U64.toString());
  await assert.rejects(compose({}, (U64 - 86399n).toString()), code('UNFUNDABLE_WINDOW'));
  await assert.rejects(compose({ amountBaseUnits: (U64 + 1n).toString() }), code('INVALID_INPUT'));
  const precise = await compose({ amountBaseUnits: '9007199254740993' }, '9007199254740993');
  assert.equal(precise.terms.amountBaseUnits, '9007199254740993'); assert.equal(precise.terms.acceptBeforeSeconds, '9007199254744593');
  for (const now of ['', '-1', '01', '1.5', (U64 + 1n).toString()]) await assert.rejects(compose({}, now), code('UNAVAILABLE'));
});
for (const [name, changes, expected] of [['same parties', { buyer: SELLER.address }, 'INVALID_INPUT'],
  ['lowercase currency', { fiatCurrency: 'usd' }, 'INVALID_INPUT'], ['zero fiat', { fiatMinorUnits: '0' }, 'INVALID_INPUT'],
  ['u128 fiat overflow', { fiatMinorUnits: (1n << 128n).toString() }, 'INVALID_INPUT'], ['scale', { fiatScale: 7 }, 'INVALID_INPUT'],
  ['oversize instructions', { paymentInstructions: '\u20ac'.repeat(1366) }, 'LIMIT_EXCEEDED'],
  ['hidden direction control', { paymentInstructions: 'Pay \u202e42' }, 'UNSAFE_PAYMENT_TEXT']])
  test('composer refuses ' + name, async () => { await assert.rejects(compose(changes), code(expected)); });

const command = (changes = {}) => ({ type: 'funding.proposal.compose', ...input(changes) });
test('compose command parsing is strict about fields, units and canonical decimals', () => {
  assert.deepEqual(parseSolanaCommand(command()), command());
  const { buyer, ...missing } = command();
  for (const bad of [missing, { ...command(), sellerNonce: '01'.repeat(32) }, ...[
    { seller: '' }, { buyer: '0'.repeat(44) }, { amountBaseUnits: 1500000000 }, { amountBaseUnits: '0' }, { amountBaseUnits: '1.5' },
    { amountBaseUnits: '01' }, { amountBaseUnits: '1e9' }, { amountBaseUnits: ' 1' }, { amountBaseUnits: '1'.repeat(21) },
    { acceptWindowSeconds: '0' }, { acceptWindowSeconds: 3600 }, { escrowWindowSeconds: '1234567' }, { escrowWindowSeconds: '-1' },
    { fiatCurrency: 'US' }, { fiatMinorUnits: '1,000' }, { fiatScale: '2' }, { fiatScale: 1.5 }, { fiatScale: 7 },
    { paymentInstructions: '' }, { paymentInstructions: 'x'.repeat(4097) }].map(command)])
    assert.throws(() => parseSolanaCommand(bad), code('INVALID_INPUT'), JSON.stringify(bad).slice(0, 200));
  let reads = 0; const hostile = command();
  Object.defineProperty(hostile, 'amountBaseUnits', { enumerable: true, get() { reads++; return '1'; } });
  assert.throws(() => parseSolanaCommand(hostile), code('INVALID_INPUT')); assert.equal(reads, 0);
});
test('Worker composes from finalized chain time and the unchanged import path yields the same binding', async t => {
  const f = await fixture(t), before = await f.read();
  f.env.cluster.time = CHAIN_TIME + 12345; f.env.cluster.advance(1);
  const result = success(await f.controller.dispatch(command())), made = result.composedProposal;
  const terms = JSON.parse(made.proposalJson).terms, now = CHAIN_TIME + 12345;
  assert.equal(terms.acceptBeforeSeconds, String(now + 3600)); assert.equal(terms.escrowExpirySeconds, String(now + 86400));
  assert.equal(terms.genesisHash, f.config.network.genesisHash); assert.equal(terms.programId, f.config.network.deployments[0].address);
  assert.deepEqual(Object.keys(made).sort(), ['privateAgreementJson', 'proposalJson', 'termsHash']);
  assert.deepEqual(await f.read(), before, 'composition persists nothing');
  assert.deepEqual(result.snapshot.proposals, []);
  assert.ok(!JSON.stringify(result.snapshot).includes('Synthetic bank'));
  const methods = new Set(f.env.cluster.calls.map(c => c.method));
  assert.ok([...methods].every(m => ['getGenesisHash', 'getMultipleAccounts', 'getBlock'].includes(m)), [...methods].join());
  assert.equal(f.env.walletFake.calls.connect, 0); assert.equal(f.env.walletFake.calls.sign.length, 0); assert.equal(f.env.cluster.sendCalls.length, 0);

  const saved = success(await f.controller.dispatch({ type: 'funding.proposal.import', text: made.proposalJson }));
  const view = saved.snapshot.proposals[0], record = await createSolanaFundingProposalRecord(enc.encode(made.proposalJson), f.config, f.id);
  assert.equal(view.binding.tradeId, made.termsHash); assert.deepEqual(view.binding, record.value.binding); assert.equal(view.id, record.record.id);
  assert.deepEqual({ ...view.terms }, terms); assert.equal(view.bindingStatus, 'available');
  assert.equal(view.manualRiskAcknowledged, false); assert.equal(view.walletConnected, false);
  assert.ok(!JSON.stringify(await f.read()).includes('Synthetic bank'));

  // The existing consent, seller role-key and core-capability gates admit the composed terms to a review.
  success(await f.controller.dispatch({ type: 'manualRisk.acknowledge', acknowledgement: { termsHash: made.termsHash, role: 'seller',
    disclosureVersion: 'manual-v1', sellerWithholdingAcknowledged: true, railReversibilityAcknowledged: true, deadlineRiskAcknowledged: true } }));
  success(await f.controller.dispatch({ type: 'funding.wallet.connect', proposalId: view.id }));
  const review = success(await f.controller.dispatch({ type: 'funding.prepare', proposalId: view.id })).snapshot.review;
  const shown = Object.fromEntries(review.fields.map(x => [x.label, x.value]));
  assert.equal(shown['Terms SHA-256'], made.termsHash); assert.equal(shown['Principal (lamports)'], '1500000000');
  assert.equal(shown['Peer acceptance'], 'Not established'); assert.equal(f.env.walletFake.calls.sign.length, 0);
});
test('a composed seller that is not the connected wallet is refused by the existing role-key check', async t => {
  const f = await fixture(t), made = success(await f.controller.dispatch(command({ seller: key('someone-else') }))).composedProposal;
  const id = success(await f.controller.dispatch({ type: 'funding.proposal.import', text: made.proposalJson })).snapshot.proposals[0].id;
  success(await f.controller.dispatch({ type: 'manualRisk.acknowledge', acknowledgement: { termsHash: made.termsHash, role: 'seller',
    disclosureVersion: 'manual-v1', sellerWithholdingAcknowledged: true, railReversibilityAcknowledged: true, deadlineRiskAcknowledged: true } }));
  const refused = await f.controller.dispatch({ type: 'funding.wallet.connect', proposalId: id });
  assert.equal(refused.ok, false); assert.equal(refused.snapshot.wallet, null);
});
for (const [name, changes, expected] of [['window', { acceptWindowSeconds: '1' }, 'UNFUNDABLE_WINDOW'],
  ['unsafe lamports', { amountBaseUnits: '9007199254740992' }, 'LIMIT_EXCEEDED'],
  ['system program buyer', { buyer: '1'.repeat(32) }, 'INVALID_INPUT'], ['same parties', { buyer: SELLER.address }, 'INVALID_INPUT']])
  test(`Worker refuses ${name} without output or locking the profile`, async t => {
    const f = await fixture(t), result = await f.controller.dispatch(command(changes));
    assert.equal(result.ok, false); assert.equal(result.code, expected); assert.equal(result.composedProposal, undefined);
    assert.equal(result.snapshot.profileId, f.id);
  });
test('no proposal is produced without a finalized chain read, an open profile or after a lock', async t => {
  const f = await fixture(t);
  f.env.cluster.handle = () => { throw Error('offline'); };
  const offline = await f.controller.dispatch(command()); assert.equal(offline.ok, false); assert.equal(offline.composedProposal, undefined);
  const held = deferred(), started = deferred();
  f.env.cluster.handle = async () => { started.resolve(); await held.promise; };
  const pending = f.controller.dispatch(command()); await started.promise;
  await f.controller.dispatch({ type: 'profile.lock' }); held.resolve();
  const retired = await pending; assert.equal(retired.ok, false); assert.equal(retired.composedProposal, undefined);
  assert.equal((await f.controller.dispatch(command())).code, 'LOCKED');
});

const field = (ui, id) => { const node = nodes(ui.render(), n => n.props.id === id)[0]; assert.ok(node, id); return node; };
test('compose form sends exact strings once and never requests a wallet or save', async t => {
  const ui = await mounted(t), start = ui.calls.length;
  assert.equal(ui.button('Compose proposal').props.disabled, true);
  const typed = { seller: SELLER.address, buyer: BUYER.address, amountBaseUnits: '1500000000', fiatCurrency: 'USD', fiatMinorUnits: '12500',
    fiatScale: '2', acceptWindowSeconds: '3600', escrowWindowSeconds: '86400', paymentInstructions: 'Synthetic bank, reference 42' };
  for (const [name, value] of Object.entries(typed)) field(ui, 'solana-compose-' + name).props.onChange({ target: { value } });
  const click = ui.button('Compose proposal').props.onClick; click(); click(); await turn();
  assert.deepEqual(JSON.parse(JSON.stringify(ui.calls.slice(start))), [command()]);
  assert.match(words(ui.render()), /Composing does not sign, send, save or establish peer acceptance/);
});
test('locking the profile clears composed payment instructions from the document', async t => {
  const ui = await mounted(t);
  field(ui, 'solana-compose-paymentInstructions').props.onChange({ target: { value: 'Synthetic private text' } });
  assert.equal(field(ui, 'solana-compose-paymentInstructions').props.value, 'Synthetic private text');
  ui.replaceProfile();
  assert.equal(field(ui, 'solana-compose-paymentInstructions').props.value, '');
});
