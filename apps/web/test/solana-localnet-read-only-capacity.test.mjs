// Records saved for an older local validator are read-only and cannot be archived. They must not use up the active slots.
import test from 'node:test';
import assert from 'node:assert/strict';
import { acknowledgeAndConnect } from '../../../scripts/lib/solana-localnet-manual-risk.mjs';
import { createSolanaFundingProposalRecord } from '../src/solana-localnet/funding-proposal.ts';
import { encodeBase64url } from '../../../packages/schemas/index.ts';
import { bindSolanaTrade } from '../../../packages/chain-solana/src/bind.ts';
import { encodeSolanaTerms } from '../../../packages/domain/index.ts';
import { createRecoveryDocument, parseRecoveryDocument } from '../../../packages/chain-solana/src/recovery.ts';
import { shaHex } from '../../../packages/chain-solana/test/support.mjs';
import { SolanaRecoveryController } from '../src/solana-localnet/controller.ts';
import { fixture, PASS, success, value } from './solana-funding-flow-support.mjs';
import { mounted, nodes, helpers } from './solana-funding-flow-ui-support.mjs';

const RECORD_FORMAT = 'p2p-offramp/solana-local-recovery/v1', ACTIVE = 8, READ_ONLY = 32;
const utf8 = new TextEncoder(), json = input => utf8.encode(JSON.stringify(input));
const older = f => ({ ...f.config, network: { ...f.config.network, id: 'older-local-network',
  deployments: [{ ...f.config.network.deployments[0], id: 'older-deployment' }] } });
const oldProposal = async (f, number) => (await createSolanaFundingProposalRecord(json(f.proposal(number)), older(f), f.id)).record;
/** A recovery document the older validator setup saved, in the exact record shape of the controller. */
async function oldRecovery(f, number) {
  const { network } = older(f), deployment = network.deployments[0], { terms } = f.proposal(number);
  const registry = { network: id => id === network.id ? network : null, deployment: (n, d) => n === network.id && d === deployment.id ? deployment : null };
  const binding = { chain: 'solana', networkId: network.id, deploymentId: deployment.id, tradeId: shaHex(encodeSolanaTerms(terms)) };
  const document = parseRecoveryDocument(value(createRecoveryDocument(value(bindSolanaTrade(registry, binding, terms)))));
  const payload = encodeBase64url(json({ format: RECORD_FORMAT, document, role: 'seller', originProfileId: f.id }));
  return { document, record: { id: shaHex(utf8.encode(`${RECORD_FORMAT}\0${document.termsHash}`)).slice(0, 32), kind: 'trade', schemaVersion: 1, payload } };
}
/** The rendered text, numbers included. */
const plain = node => Array.isArray(node) ? node.map(plain).join('') : typeof node === 'string' || typeof node === 'number' ? String(node) : node?.props ? plain(node.props.children) : '';
const range = (from, count) => Array.from({ length: count }, (_, i) => from + i);

test('eight records of an older validator leave every active slot free, stay untouched and expose no chain action', async t => {
  const f = await fixture(t), recoveries = await Promise.all(range(100, 4).map(n => oldRecovery(f, n)));
  const old = [...recoveries.map(entry => entry.record), ...await Promise.all(range(200, 4).map(n => oldProposal(f, n)))];
  const opened = success(await f.seed(old)).snapshot;
  assert.equal(opened.tradeCapacity.used, 0); assert.deepEqual(opened.readOnlyRecords, { used: 8, limit: READ_ONLY });
  f.env.cluster.setEscrow();
  const imported = success(await f.importRecovery());
  assert.equal(imported.snapshot.trades.find(trade => trade.id === f.recovery.termsHash).state, 'funded');
  for (const number of range(1, ACTIVE - 1)) success(await f.save(f.proposal(number)));
  assert.equal((await f.save(f.proposal(ACTIVE))).code, 'LIMIT_EXCEEDED', 'the active bound is unchanged');
  assert.deepEqual(f.controller.snapshot().readOnlyRecords, { used: 8, limit: READ_ONLY });
  const stored = (await f.read()).records;
  for (const record of old) assert.deepEqual(stored.find(entry => entry.id === record.id), record, 'never rewritten');
  for (const { document } of recoveries) {
    const tradeId = document.termsHash, writes = f.data.writes;
    const view = f.controller.snapshot().trades.find(trade => trade.id === tradeId);
    assert.equal(view.canRelease || view.canRefund || view.canPayout || view.canArchive, false);
    for (const command of [{ type: 'wallet.connect', tradeId }, { type: 'review.prepare', tradeId, action: 'refund' },
      { type: 'recovery.archive', tradeId, confirmed: true }]) assert.equal((await f.controller.dispatch(command)).code, 'WRONG_CHAIN', command.type);
    assert.deepEqual(JSON.parse(success(await f.controller.dispatch({ type: 'recovery.export', tradeId })).recoveryJson), document);
    assert.equal(f.data.writes, writes);
  }
  success(await acknowledgeAndConnect(f.controller, { tradeId: f.recovery.termsHash }));
});

test('read-only records have their own bound: a new record is refused there, while unlock and saved records keep working', async t => {
  const f = await fixture(t);
  success(await f.save(f.proposal(1)));
  const old = await Promise.all(range(100, READ_ONLY - 1).map(n => oldProposal(f, n)));
  success(await f.seed(old)); success(await f.save(f.proposal(2)));
  const last = await oldRecovery(f, 500), full = success(await f.seed([last.record])).snapshot;
  assert.equal(full.error, null); assert.deepEqual(full.readOnlyRecords, { used: READ_ONLY, limit: READ_ONLY });
  f.env.cluster.setEscrow(); const writes = f.data.writes;
  assert.equal((await f.save(f.proposal(3))).code, 'LIMIT_EXCEEDED');
  const refused = await f.importRecovery();
  assert.equal(refused.code, 'LIMIT_EXCEEDED'); assert.equal(refused.snapshot.profileId, f.id, 'a full profile stays open');
  success(await f.save(f.proposal(1))); assert.equal(f.data.writes, writes, 'an exact duplicate still needs no slot');
  success(await f.controller.dispatch({ type: 'recovery.export', tradeId: last.document.termsHash }));
  // More records than the bound can only come from a further reset. They are counted, never dropped.
  const beyond = success(await f.seed(await Promise.all(range(600, 3).map(n => oldProposal(f, n))))).snapshot;
  assert.equal(beyond.phase, 'ready'); assert.deepEqual(beyond.readOnlyRecords, { used: READ_ONLY + 3, limit: READ_ONLY });
  assert.equal(beyond.proposals.length + beyond.trades.length, READ_ONLY + 5);
  for (const trade of beyond.trades) success(await f.controller.dispatch({ type: 'recovery.export', tradeId: trade.id }));
  assert.equal(success(await f.reopen()).snapshot.proposals.length, beyond.proposals.length);
});

test('a binding with one record for the active configuration takes an active slot, not a read-only one', async t => {
  const f = await fixture(t), made = await createSolanaFundingProposalRecord(json({ ...f.proposal(), terms: f.env.terms }),
    { ...f.config, margins: { submitMarginSeconds: '0', releaseMarginSeconds: '0' } }, f.id);
  assert.deepEqual(success(await f.seed([made.record])).snapshot.readOnlyRecords, { used: 1, limit: READ_ONLY });
  f.env.cluster.setEscrow();
  const { snapshot } = success(await f.importRecovery());
  assert.equal(snapshot.proposals[0].bindingStatus, 'configuration-mismatch'); assert.equal(snapshot.trades[0].bindingStatus, 'available');
  assert.equal(snapshot.tradeCapacity.used, 1); assert.equal(snapshot.readOnlyRecords, undefined);
});

test('a possibly sent record is untouched under another configuration and blocks again after switching back', async t => {
  const f = await fixture(t); f.env.cluster.setEscrow(); success(await f.importRecovery());
  const tradeId = f.recovery.termsHash;
  success(await acknowledgeAndConnect(f.controller, { tradeId }));
  const { review } = success(await f.controller.dispatch({ type: 'review.prepare', tradeId, action: 'release', fiatReceiptConfirmed: true })).snapshot;
  success(await f.controller.dispatch({ type: 'review.confirm', reviewId: review.id }));
  const [open] = f.controller.snapshot().trades[0].intents; assert.equal(open.state, 'sent');
  f.controller.dispose();
  const row = JSON.stringify([...f.data.rows]), calls = f.env.cluster.calls.length;
  const start = async config => {
    const controller = new SolanaRecoveryController(config, f.env.walletFake.wallet, f.env.cluster.rpc, f.env.cluster.sendRpc, { store: f.data });
    t.after(() => controller.dispose());
    return { controller, view: success(await controller.dispatch({ type: 'profile.unlock', profileId: f.id, passphrase: PASS })).snapshot };
  };
  const other = await start(older(f)), [mismatched] = other.view.trades;
  assert.equal(mismatched.bindingStatus, 'configuration-mismatch'); assert.deepEqual(mismatched.intents, []);
  for (const command of [{ type: 'refresh' }, { type: 'recovery.export', tradeId }]) success(await other.controller.dispatch(command));
  other.controller.dispose();
  assert.equal(JSON.stringify([...f.data.rows]), row, 'no write'); assert.equal(f.env.cluster.calls.length, calls, 'no read');
  const { view: { trades: [back], readOnlyRecords } } = await start(f.config);
  assert.equal(back.bindingStatus, 'available'); assert.equal(back.state, 'funded'); assert.equal(readOnlyRecords, undefined);
  assert.deepEqual([back.intents[0].id, back.intents[0].state, back.intents[0].signature], [open.id, 'sent', open.signature]);
  assert.equal(back.canRelease || back.canRefund || back.canPayout, false); assert.equal(f.env.cluster.sendCalls.length, 1);
});

test('the page counts slots without read-only records and names the bound that refused an import', async t => {
  const readOnlyRecords = { used: 9, limit: READ_ONLY }, tradeCapacity = { used: 2, limit: ACTIVE };
  const ui = await mounted(t, { canArchive: true }, { snapshot: { readOnlyRecords, tradeCapacity } }), text = plain(ui.render());
  assert.match(text, /Retained trade bindings: 2 of 8/); assert.match(text, /frees one slot \(2 of 8 used\)/);
  const [line] = nodes(ui.render(), n => n.props['data-testid'] === 'solana-read-only-records');
  assert.match(plain(line), /this local configuration cannot use: 9 of 32\. They take none of the slots above/);
  assert.equal(nodes((await mounted(t)).render(), n => n.props['data-testid'] === 'solana-read-only-records').length, 0);
  const said = changes => helpers.describeFailure('LIMIT_EXCEEDED', { type: 'recovery.import' }, { trades: [], proposals: [], tradeCapacity, ...changes }).text;
  assert.match(said({ tradeCapacity: { used: 8, limit: ACTIVE }, readOnlyRecords: { used: 3, limit: READ_ONLY } }), /already keeps 8 trades and proposals/);
  const full = said({ tradeCapacity: { used: 1, limit: ACTIVE }, readOnlyRecords: { used: 32, limit: READ_ONLY } });
  assert.match(full, /32 read-only records/); assert.match(full, /Nothing was deleted/); assert.match(full, /different profile/); assert.doesNotMatch(full, /8 trades/);
});
