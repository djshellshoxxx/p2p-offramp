import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { decodeBase64url, encodeBase64url } from '../../../packages/schemas/index.ts';
import { fixture, success, PASS, DEST, deferred } from './solana-funding-flow-support.mjs';
import { assertSolanaRiskRecord } from '../../../scripts/lib/solana-localnet-manual-risk.mjs';
import { parseSolanaCommand } from '../src/solana-localnet/validation.ts';

const disclosure = (termsHash, role = 'seller') => ({ termsHash, role, disclosureVersion: 'manual-v1',
  sellerWithholdingAcknowledged: true, railReversibilityAcknowledged: true, deadlineRiskAcknowledged: true });
const consent = (termsHash, role) => ({ type: 'manualRisk.acknowledge', acknowledgement: disclosure(termsHash, role) });
const activity = f => [f.env.cluster.calls.length, f.env.cluster.sendCalls.length,
  f.env.walletFake.calls.connect, f.env.walletFake.calls.sign.length];
async function seller(t) {
  const f = await fixture(t), termsHash = f.recovery.termsHash;
  const proposal = success(await f.save({ ...f.proposal(), terms: f.env.terms })).snapshot.proposals[0];
  const send = command => f.controller.dispatch(command);
  return { ...f, send, termsHash, accept: () => send(consent(termsHash)),
    connect: () => send({ type: 'funding.wallet.connect', proposalId: proposal.id }),
    prepare: () => send({ type: 'funding.prepare', proposalId: proposal.id }) };
}

test('manual-v1 requires exactly the three true acknowledgements, role and terms hash before any wallet', async t => {
  const f = await seller(t), writes = f.data.writes;
  assert.equal(f.controller.snapshot().proposals[0].manualRiskAcknowledged, false);
  assert.equal((await f.connect()).code, 'MANUAL_RISK_REQUIRED');
  assert.equal((await f.prepare()).ok, false);
  const command = consent(f.termsHash);
  for (const key of Object.keys(command.acknowledgement)) {
    const missing = structuredClone(command); delete missing.acknowledgement[key];
    assert.throws(() => parseSolanaCommand(missing));
    for (const value of [false, 1, 'true', null, '']) {
      const wrong = structuredClone(command); wrong.acknowledgement[key] = value;
      assert.throws(() => parseSolanaCommand(wrong));
    }
  }
  const old = { ...command.acknowledgement, disclosureVersion: 'manual-v0' };
  let access = 0;
  for (const wrong of [old, { ...command.acknowledgement, walletRequest: {} },
    { ...command.acknowledgement, acceptedAtLocalMs: 1 }, { ...command.acknowledgement, get role() { access++; } }])
    assert.throws(() => parseSolanaCommand({ ...command, acknowledgement: wrong }));
  assert.equal(access, 0);
  assert.equal((await f.send(consent(f.termsHash, 'buyer'))).ok, false);
  assert.equal((await f.send(consent('a'.repeat(64)))).ok, false);
  assert.equal(f.data.writes, writes); assert.deepEqual(activity(f), [0, 0, 0, 0]);
});

test('encrypted role consent survives reopening but cannot authorize other terms or a fresh profile', async t => {
  const f = await seller(t), writes = f.data.writes;
  const supplied = consent(f.termsHash), result = f.send(supplied);
  supplied.acknowledgement.termsHash = '3'.repeat(64);
  const accepted = success(await result).snapshot;
  assert.equal(accepted.proposals[0].manualRiskAcknowledged, true);
  assert.equal(accepted.wallet, null); assert.equal(accepted.review, null);
  success(await f.accept()); assert.equal(f.data.writes, writes + 1);
  const records = await f.read();
  assertSolanaRiskRecord(records, f.id, f.termsHash, 'seller');
  assert.throws(() => assertSolanaRiskRecord(records, f.id, f.termsHash, 'buyer'));
  assert.throws(() => assertSolanaRiskRecord(records, 'f'.repeat(32), f.termsHash, 'seller'));
  const saved = records.records.find(r => r.kind === 'preference');
  const payload = JSON.parse(new TextDecoder().decode(decodeBase64url(saved.payload, 1, 1024)));
  assert.deepEqual(payload, { version: 1, ...disclosure(f.termsHash), acceptedAtLocalMs: payload.acceptedAtLocalMs });
  assert.ok(Number.isSafeInteger(payload.acceptedAtLocalMs) && payload.acceptedAtLocalMs > 0);
  assert.equal(JSON.stringify(f.data.rows.get(f.id)).includes('manual-v1'), false);
  assert.equal(JSON.stringify(accepted).includes('acceptedAtLocalMs'), false);
  const another = success(await f.save(f.proposal(19))).snapshot.proposals.find(p => p.binding.tradeId !== f.termsHash);
  assert.equal(another.manualRiskAcknowledged, false);
  assert.equal((await f.send({ type: 'funding.wallet.connect', proposalId: another.id })).code, 'MANUAL_RISK_REQUIRED');
  const reopened = success(await f.reopen()).snapshot;
  assert.equal(reopened.proposals.find(p => p.binding.tradeId === f.termsHash).manualRiskAcknowledged, true);
  const backup = success(await f.send({ type: 'backup.export' })).backupBytes;
  const restored = success(await f.send({ type: 'backup.restore', bytes: backup,
    sourcePassphrase: PASS, destinationPassphrase: DEST })).snapshot;
  assert.ok(restored.proposals.every(p => !p.manualRiskAcknowledged));
  assert.equal((await f.connect()).code, 'MANUAL_RISK_REQUIRED');
  assert.deepEqual(activity(f), [0, 0, 0, 0]);
  success(await f.accept()); success(await f.connect());
  const review = success(await f.prepare()).snapshot.review;
  assert.equal(review.action, 'fund'); assert.equal(f.env.walletFake.calls.sign.length, 0);
});

test('buyer can watch and export funded terms without consent, seller acknowledgement cannot substitute', async t => {
  const f = await seller(t); success(await f.accept()); f.env.cluster.setEscrow({ state: 1 });
  const watched = success(await f.send({ type: 'recovery.import', role: 'buyer', text: JSON.stringify(f.recovery) })).snapshot;
  assert.equal(watched.trades[0].state, 'released'); assert.equal(watched.trades[0].manualRiskAcknowledged, false);
  const tradeId = f.termsHash, connect = { type: 'wallet.connect', tradeId };
  assert.equal((await f.send(connect)).code, 'MANUAL_RISK_REQUIRED');
  assert.equal((await f.send({ type: 'review.prepare', tradeId, action: 'payout' })).ok, false);
  assert.deepEqual(JSON.parse(success(await f.send({ type: 'recovery.export', tradeId })).recoveryJson), f.recovery);
  assert.equal(success(await f.send({ type: 'refresh' })).snapshot.trades[0].state, 'released');
  assert.deepEqual(activity(f).slice(1), [0, 0, 0]);
  success(await f.send(consent(tradeId, 'buyer'))); success(await f.send(connect));
  const review = success(await f.send({ type: 'review.prepare', tradeId, action: 'payout' })).snapshot.review;
  assert.equal(review.walletRequest.account, f.env.terms.buyer); assert.equal(f.env.walletFake.calls.sign.length, 0);
  assert.equal((await f.send({ type: 'review.prepare', tradeId, action: 'release', fiatReceiptConfirmed: true })).ok, false);
});

test('an opaque or stale preference at the reserved key never authorizes signing or gets overwritten', async t => {
  const f = await seller(t), tradeId = f.termsHash;
  const id = createHash('sha256').update('p2p-offramp/solana-local-manual-risk/v1:manual-v1:' + f.id + ':seller:' + tradeId).digest('hex').slice(0, 32);
  const record = { id, kind: 'preference', schemaVersion: 1, payload: encodeBase64url(new TextEncoder().encode(
    JSON.stringify({ version: 1, ...disclosure(tradeId), disclosureVersion: 'manual-v0', acceptedAtLocalMs: 1 }))) };
  success(await f.seed([record])); const writes = f.data.writes;
  assert.equal((await f.connect()).code, 'MANUAL_RISK_REQUIRED');
  assert.equal((await f.accept()).code, 'MANUAL_RISK_CONFLICT'); assert.equal(f.data.writes, writes);
  assert.deepEqual((await f.read()).records.find(r => r.id === id), record);
  assert.deepEqual(activity(f), [0, 0, 0, 0]);
});

test('profile lock during encrypted acknowledgement prevents a stale commit and no prompt is requested', async t => {
  const f = await seller(t), entered = deferred(), resume = deferred(), writes = f.data.writes;
  f.data.before = async () => { entered.resolve(); await resume.promise; };
  const pending = f.accept(); await entered.promise;
  success(await f.send({ type: 'profile.lock' })); resume.resolve();
  assert.equal((await pending).ok, false); assert.equal(f.data.writes, writes);
  assert.equal(success(await f.reopen()).snapshot.proposals[0].manualRiskAcknowledged, false);
  assert.deepEqual(activity(f), [0, 0, 0, 0]);
});
