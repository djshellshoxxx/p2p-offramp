import { acknowledgeAndConnect } from '../../../scripts/lib/solana-localnet-manual-risk.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EncryptedVaultService } from '../../../packages/storage/index.ts';
import { encodeBase64url } from '../../../packages/schemas/index.ts';
import { BUYER, SELLER, makeWallet } from '../../../packages/chain-solana/test/lifecycle-support.mjs';
import { shaHex, PROGRAM_DATA, account, rentBytes, RENT, SYSTEM, SYSVAR } from '../../../packages/chain-solana/test/support.mjs';
import { escrowRentMinimum } from '../../../packages/chain-solana/src/layout.ts';
import { parseSolanaCommand } from '../src/solana-localnet/validation.ts';
import { readSolanaBrowserVaultRecords } from '../../../scripts/lib/solana-localnet-send-evidence.mjs';
import { fixture, success, deferred, value, PASS, DEST } from './solana-funding-flow-support.mjs';
const records = async f => readSolanaBrowserVaultRecords(await f.read());
async function ready(t, options) {
  const f = await fixture(t, options); success(await f.save({ format: 'p2p-offramp/solana-local-funding-proposal/v1', terms: f.env.terms }));
  f.proposalId = f.controller.snapshot().proposals[0].id;
  f.connect = () => acknowledgeAndConnect(f.controller, { proposalId: f.proposalId });
  f.prepare = (extra = {}) => f.controller.dispatch({ type: 'funding.prepare', proposalId: f.proposalId, ...extra });
  f.confirm = review => f.controller.dispatch({ type: 'review.confirm', reviewId: review.id });
  f.refresh = () => f.controller.dispatch({ type: 'refresh' });
  success(await f.connect()); return f;
}
test('explicit funding commands use record IDs and retain exit-only preparation', () => {
  const proposalId = 'ab'.repeat(16);
  for (const type of ['funding.wallet.connect', 'funding.prepare']) {
    assert.deepEqual(parseSolanaCommand({ type, proposalId }), { type, proposalId });
    for (const input of [{ type, proposalId, role: 'seller' }, { type, proposalId: 'ab'.repeat(32) }, { type, proposalId, transaction: 'AA==' }]) assert.throws(() => parseSolanaCommand(input));
    let calls = 0; assert.throws(() => parseSolanaCommand({ type, get proposalId() { calls++; return proposalId; } })); assert.equal(calls, 0);
  }
  assert.throws(() => parseSolanaCommand({ type: 'review.prepare', action: 'fund', tradeId: 'ab'.repeat(32) }));
});
test('original funding review sends once and only finalized escrow adds recovery', async t => {
  const f = await ready(t), original = (await records(f)).proposals[0].record;
  assert.equal(f.controller.snapshot().proposals[0].state, 'absent'); assert.equal(f.controller.snapshot().proposals[0].walletConnected, true);
  const review = success(await f.prepare()).snapshot.review; assert.equal(review.action, 'fund'); assert.equal(review.proposalId, f.proposalId);
  const fields = Object.fromEntries(review.fields.map(item => [item.label, item.value]));
  assert.equal(fields['Acceptance deadline (chain seconds)'], f.env.terms.acceptBeforeSeconds);
  assert.equal(fields['Escrow expiry (chain seconds)'], f.env.terms.escrowExpirySeconds);
  for (const label of ['Network fee (lamports)', 'Escrow rent (lamports)', 'Total debit (lamports)']) assert.equal(fields[label], 'Unknown');
  assert.equal(fields['Wallet chain'], review.walletRequest.chain); assert.equal(review.walletRequest.chain, 'solana:localnet');
  assert.equal(fields['Peer acceptance'], 'Not established');
  assert.equal((await records(f)).intents[0].message, fields['Message (base64)']); assert.equal(f.env.cluster.sent.length, 0);
  success(await f.confirm(review)); assert.equal(f.env.cluster.sent.length, 1); assert.equal(f.env.walletFake.calls.sign.length, 1);
  assert.equal((await records(f)).documents.length, 0); assert.equal(f.controller.snapshot().trades.length, 0);
  assert.equal((await f.confirm(review)).code, 'REVIEW_EXPIRED'); assert.equal(f.env.cluster.sent.length, 1);
  f.env.cluster.advance(1); f.env.cluster.setEscrow(); f.env.cluster.land(f.env.cluster.lastSentSignature()); const observed = success(await f.refresh());
  assert.equal(observed.snapshot.error, null, JSON.stringify(observed.snapshot.proposals));
  const stored = await records(f); assert.deepEqual(stored.proposals[0].record, original);
  assert.deepEqual(stored.documents, [{ document: f.recovery, role: 'seller', originProfileId: f.id }]);
  assert.equal(stored.intents[0].state, 'finalized'); assert.equal(f.controller.snapshot().proposals[0].recoveryRetained, true);
  assert.equal(f.controller.snapshot().tradeCapacity.used, 1);
  const exported = success(await f.controller.dispatch({ type: 'recovery.export', tradeId: f.recovery.termsHash })); assert.deepEqual(JSON.parse(exported.recoveryJson), f.recovery);
  const writes = f.data.writes; success(await f.refresh()); assert.equal(f.data.writes, writes);
});
test('live funding review survives explicit refresh without cancellation', async t => {
  const f = await ready(t), review = success(await f.prepare()).snapshot.review;
  success(await f.refresh()); assert.equal(f.controller.snapshot().review.id, review.id); assert.equal((await records(f)).intents[0].state, 'prepared');
  success(await f.confirm(review)); assert.equal(f.env.cluster.sent.length, 1);
});
test('cancel and expired funding reviews never sign or create recovery', async t => {
  const f = await ready(t), review = success(await f.prepare()).snapshot.review;
  success(await f.controller.dispatch({ type: 'review.cancel' })); assert.equal((await records(f)).intents[0].state, 'cancelled');
  assert.equal((await f.confirm(review)).code, 'REVIEW_EXPIRED');
  const next = success(await f.prepare()).snapshot.review; f.advanceNow(30001); assert.equal((await f.confirm(next)).code, 'REVIEW_EXPIRED');
  assert.equal(f.env.cluster.sent.length, 0); assert.equal((await records(f)).documents.length, 0);
});
test('declining funding displays the durable cancellation and immediately permits a fresh review', async t => {
  const f = await ready(t, { wallet: { rejectSign: true } });
  const review = success(await f.prepare()).snapshot.review;
  const result = await f.confirm(review);
  assert.equal(result.code, 'USER_REJECTED');
  assert.equal(result.snapshot.review, null);
  assert.equal(result.snapshot.proposals[0].intents[0].state, 'cancelled');
  assert.equal((await records(f)).intents[0].state, 'cancelled');
  assert.equal(result.snapshot.proposals[0].walletConnected, true);
  assert.equal(result.snapshot.proposals[0].state, 'absent');
  assert.notEqual(success(await f.prepare()).snapshot.review.id, review.id);
  assert.equal(f.env.walletFake.calls.sign.length, 1);
  assert.equal(f.env.cluster.sent.length, 0);
});
test('a stale confirmation preserves the active review and expiry cancels only its own preparation', async t => {
  const f = await ready(t), first = success(await f.prepare()).snapshot.review;
  success(await f.controller.dispatch({ type: 'review.cancel' }));
  const second = success(await f.prepare()).snapshot.review;
  const stale = await f.confirm(first);
  assert.equal(stale.code, 'REVIEW_EXPIRED');
  assert.equal(stale.snapshot.review.id, second.id);
  f.advanceNow(30001);
  const expired = await f.confirm(second);
  assert.equal(expired.code, 'REVIEW_EXPIRED');
  assert.equal(expired.snapshot.review, null);
  assert.deepEqual(expired.snapshot.proposals[0].intents.map(i => i.state), ['cancelled', 'cancelled']);
  assert.ok((await records(f)).intents.every(i => i.state === 'cancelled'));
  assert.notEqual(success(await f.prepare()).snapshot.review.id, second.id);
  assert.equal(f.env.walletFake.calls.sign.length, 0);
  assert.equal(f.env.cluster.sent.length, 0);
});
test('the funding review timer cancels its intent without disconnecting the seller or touching a newer review', async t => {
  const f = await ready(t), original = globalThis.setTimeout;
  let fire;
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...args) => {
    if (delay === 30000) fire = fn;
    return original(fn, delay, ...args);
  });
  const review = success(await f.prepare()).snapshot.review;
  assert.equal(typeof fire, 'function');
  const settled = deferred(), dispatch = f.controller.dispatch.bind(f.controller);
  t.mock.method(f.controller, 'dispatch', async input => {
    const result = await dispatch(input);
    if (input.type === 'funding.review.expire') settled.resolve(result);
    return result;
  });
  f.advanceNow(30000);
  fire();
  const result = await settled.promise;
  assert.equal(result.code, 'REVIEW_EXPIRED');
  assert.equal(result.snapshot.proposals[0].walletConnected, true);
  assert.equal((await records(f)).intents[0].state, 'cancelled');
  const fresh = success(await f.prepare()).snapshot.review;
  const stale = await f.controller.dispatch({ type: 'funding.review.expire', reviewId: review.id });
  assert.equal(stale.snapshot.review.id, fresh.id);
  assert.equal(f.env.walletFake.calls.sign.length, 0);
  assert.equal(f.env.cluster.sent.length, 0);
});
for (const interrupt of ['lock', 'wallet']) test('held physical funding prompt is revoked by ' + interrupt, async t => {
  const f = await ready(t), entered = deferred(), held = deferred(), feature = f.env.walletFake.wallet.features['solana:signTransaction'], original = feature.signTransaction;
  feature.signTransaction = async (...args) => { entered.resolve(); await held.promise; return original(...args); };
  const result = f.confirm(success(await f.prepare()).snapshot.review); await entered.promise;
  if (interrupt === 'lock') success(await f.controller.dispatch({ type: 'profile.lock' })); else f.controller.walletChanged();
  assert.equal(f.controller.snapshot().review, null); assert.equal(f.controller.snapshot().wallet, null);
  held.resolve(); assert.equal((await result).ok, false); assert.equal(f.env.cluster.sent.length, 0);
  assert.ok((await records(f)).intents.every(r => r.sendMarkedAt === null)); assert.equal((await records(f)).documents.length, 0);
});
test('uncertain funding keeps its marker and requires explicit definitive-drop rebuild', async t => {
  const f = await ready(t); f.env.cluster.sendBehavior = () => { throw Error('controlled uncertain transport'); };
  success(await f.confirm(success(await f.prepare()).snapshot.review)); const old = (await records(f)).intents[0];
  assert.equal(old.state, 'unknown'); assert.equal(f.controller.snapshot().trades.length, 0); assert.equal((await f.prepare()).ok, false);
  f.env.cluster.advance(200); success(await f.refresh()); assert.equal((await records(f)).intents[0].state, 'dropped');
  const review = success(await f.prepare({ rebuildOf: old.intentId })).snapshot.review;
  const replacement = (await records(f)).intents.find(r => r.replacementOf === old.intentId); assert.ok(replacement); assert.notEqual(replacement.message, old.message);
  assert.equal(f.env.cluster.sent.length, 1); success(await f.controller.dispatch({ type: 'review.cancel' }));
  assert.equal((await f.prepare({ rebuildOf: old.intentId })).ok, false); assert.equal(review.action, 'fund');
});

const utf8 = new TextEncoder(), json = input => utf8.encode(JSON.stringify(input));
const recoveryId = f => createHash('sha256').update('p2p-offramp/solana-local-recovery/v1' + String.fromCharCode(0) + f.recovery.termsHash).digest('hex').slice(0, 32);
test('another proposal cannot reuse the first wallet owner even with the same seller', async t => {
  const f = await ready(t); success(await f.save(f.proposal(2)));
  const second = f.controller.snapshot().proposals.find(p => p.id !== f.proposalId);
  assert.equal(second.walletConnected, false);
  assert.equal((await f.controller.dispatch({ type: 'funding.prepare', proposalId: second.id })).code, 'WALLET_REQUIRED');
  assert.equal((await records(f)).intents.length, 0); assert.equal(f.env.walletFake.calls.sign.length, 0);
});
test('same-profile unlock displays unmarked intent without RPC; explicit refresh cancels abandoned preparation', async t => {
  const f = await ready(t); success(await f.prepare()); const calls = f.env.cluster.calls.length;
  success(await f.controller.dispatch({ type: 'profile.lock' })); success(await f.reopen());
  assert.equal(f.env.cluster.calls.length, calls); assert.equal(f.controller.snapshot().proposals[0].intents[0].state, 'prepared');
  assert.equal(f.controller.snapshot().proposals[0].walletConnected, false);
  success(await f.refresh()); assert.equal((await records(f)).intents[0].state, 'cancelled'); assert.equal(f.env.cluster.sent.length, 0);
});
test('fresh-profile restore preserves uncertainty and original proposal origin through explicit rebuilt funding', async t => {
  const f = await ready(t); success(await f.prepare()); const original = (await records(f)).proposals[0].record;
  const bytes = success(await f.controller.dispatch({ type: 'backup.export' })).backupBytes, calls = f.env.cluster.calls.length;
  const restored = success(await f.controller.dispatch({ type: 'backup.restore', bytes, sourcePassphrase: PASS, destinationPassphrase: DEST }));
  const fresh = restored.snapshot.profileId;
  assert.notEqual(fresh, f.id); assert.equal(f.env.cluster.calls.length, calls); assert.equal(restored.snapshot.proposals[0].restored, true);
  success(await f.refresh()); assert.equal(f.controller.snapshot().proposals[0].intents[0].state, 'prepared');
  success(await f.connect()); assert.equal((await f.prepare()).code, 'PENDING_TRANSACTION'); assert.equal(f.env.cluster.sent.length, 0);
  f.env.cluster.advance(200); success(await f.refresh());
  const before = await readSolanaBrowserVaultRecords(await f.read(fresh, DEST)), old = before.intents[0]; assert.equal(old.state, 'dropped');
  f.env.cluster.sendBehavior = (_params, cluster) => { const signature = cluster.lastSentSignature(); cluster.advance(1); cluster.setEscrow(); cluster.land(signature); return signature; };
  success(await f.confirm(success(await f.prepare({ rebuildOf: old.intentId })).snapshot.review));
  const after = await readSolanaBrowserVaultRecords(await f.read(fresh, DEST)); assert.deepEqual(after.proposals[0].record, original);
  assert.equal(after.documents[0].originProfileId, f.id); assert.equal(after.intents.find(r => r.replacementOf === old.intentId).originProfileId, fresh);
  assert.equal(f.controller.snapshot().trades[0].restored, true); assert.equal(f.env.cluster.sent.length, 1);
});
test('trusted escrow promotion retains uncertain intents and does not open settlement', async t => {
  const f = await ready(t); f.env.cluster.sendBehavior = () => { throw Error('controlled uncertainty'); };
  success(await f.confirm(success(await f.prepare()).snapshot.review)); f.env.cluster.advance(1); f.env.cluster.setEscrow();
  const result = success(await f.refresh()); assert.equal(result.snapshot.trades[0].state, 'funded');
  assert.equal(result.snapshot.trades[0].intents[0].state, 'unknown'); assert.equal(result.snapshot.trades[0].canRelease, false);
  assert.equal((await records(f)).intents[0].state, 'unknown'); assert.equal(f.env.cluster.sent.length, 1);
});
for (const kind of ['trade', 'preference']) test('promotion refuses occupied ' + kind + ' ID without overwriting', async t => {
  const f = await ready(t), foreign = { id: recoveryId(f), kind, schemaVersion: 1, payload: encodeBase64url(json({ format: 'ordinary-unknown-family' })) };
  success(await f.seed([foreign])); f.env.cluster.setEscrow(); const writes = f.data.writes;
  const result = await f.refresh(); assert.equal(result.code, 'CONFLICT'); assert.equal(result.snapshot.profileId, null);
  assert.equal(f.data.writes, writes); assert.deepEqual((await f.read()).records.find(r => r.id === foreign.id), foreign);
});
test('known paired buyer recovery keeps original role and encrypted payload with no write', async t => {
  const f = await ready(t); f.env.cluster.setEscrow();
  success(await f.controller.dispatch({ type: 'recovery.import', text: JSON.stringify(f.recovery), role: 'buyer' }));
  const before = await f.read(), writes = f.data.writes; success(await f.refresh()); assert.deepEqual(await f.read(), before); assert.equal(f.data.writes, writes);
  success(await acknowledgeAndConnect(f.controller, { tradeId: f.recovery.termsHash }));
  assert.equal(f.controller.snapshot().trades[0].role, 'buyer'); assert.equal(f.controller.snapshot().proposals[0].walletConnected, false);
});
test('automatic promotion counts its existing binding once in a historical overflow inventory', async t => {
  const f = await ready(t), additional = [];
  for (let i = 0; i < 8; i++) {
    const { createSolanaFundingProposalRecord } = await import('../src/solana-localnet/funding-proposal.ts');
    additional.push((await createSolanaFundingProposalRecord(json(f.proposal(i + 2)), f.config, f.id)).record);
  }
  success(await f.seed(additional)); assert.equal(f.controller.snapshot().tradeCapacity.used, 9);
  f.env.cluster.setEscrow(); const result = success(await f.refresh()); assert.equal(result.snapshot.trades.length, 1);
  assert.equal(result.snapshot.tradeCapacity.used, 9); assert.equal((await records(f)).proposals.length, 9);
});
for (const interrupt of ['lock', 'wallet', 'conflict']) test('promotion atomic CAS cannot publish after ' + interrupt, async t => {
  const f = await ready(t); f.env.cluster.setEscrow(); const entered = deferred(), held = deferred(), writes = f.data.writes;
  f.data.before = async () => { entered.resolve(); await held.promise; };
  const result = f.refresh(); await entered.promise;
  if (interrupt === 'lock') success(await f.controller.dispatch({ type: 'profile.lock' })); else if (interrupt === 'wallet') f.controller.walletChanged(); else f.data.conflict = true;
  held.resolve(); const finished = await result; assert.equal(finished.ok, false); assert.equal(f.data.writes, writes);
  assert.equal((await records(f)).documents.length, 0); assert.equal(finished.snapshot.trades.length, 0);
});
test('a revision change after the promotion occupancy read cannot be adopted to overwrite a concurrent record', async t => {
  const f = await ready(t); f.env.cluster.setEscrow(); const id = recoveryId(f), original = EncryptedVaultService.prototype.read;
  const occupant = { id, kind: 'preference', schemaVersion: 1, payload: encodeBase64url(json({ saved: 'concurrent writer' })) }; let injected = false;
  EncryptedVaultService.prototype.read = async function(...args) {
    const result = await Reflect.apply(original, this, args);
    if (!injected && args[1] === id && result.ok && result.value === null) {
      injected = true; value(await this.commit(args[0], f.data.rows.get(f.id).revision, [{ op: 'put', record: occupant }]));
    }
    return result;
  };
  try { const result = await f.refresh(); assert.equal(result.code, 'CONFLICT'); assert.equal(result.snapshot.profileId, null); }
  finally { EncryptedVaultService.prototype.read = original; }
  assert.equal(injected, true); assert.deepEqual((await f.read()).records.find(r => r.id === id), occupant);
});
for (const interrupt of ['lock', 'wallet']) test('held recovery-ID hashing cannot promote after ' + interrupt, async t => {
  const f = await ready(t); f.env.cluster.setEscrow(); const entered = deferred(), held = deferred(), original = crypto.subtle.digest; let intercepted = false;
  crypto.subtle.digest = async function(...args) { if (!intercepted) { intercepted = true; entered.resolve(); await held.promise; } return Reflect.apply(original, this, args); };
  try {
    const result = f.refresh(); await entered.promise;
    if (interrupt === 'lock') success(await f.controller.dispatch({ type: 'profile.lock' })); else f.controller.walletChanged();
    held.resolve(); assert.equal((await result).ok, false); assert.equal((await records(f)).documents.length, 0);
  } finally { held.resolve(); crypto.subtle.digest = original; }
});
for (const [label, options] of [
  ['wrong seller', { walletFake: makeWallet([BUYER]) }],
  ['expired acceptance', { termsChanges: { acceptBeforeSeconds: '0' } }],
  ['non-core commitment', { termsChanges: { capabilitiesHash: '00'.repeat(32) } }],
]) test('native funding policy refuses ' + label + ' before preparation or signing', async t => {
  const f = await fixture(t, options); success(await f.save({ format: 'p2p-offramp/solana-local-funding-proposal/v1', terms: f.env.terms }));
  const proposalId = f.controller.snapshot().proposals[0].id, connected = await acknowledgeAndConnect(f.controller, { proposalId });
  const result = connected.ok ? await f.controller.dispatch({ type: 'funding.prepare', proposalId }) : connected;
  assert.equal(result.ok, false); assert.equal(f.env.walletFake.calls.sign.length, 0); assert.equal(f.env.cluster.sent.length, 0);
  assert.equal((await records(f)).intents.length, 0); assert.equal((await records(f)).documents.length, 0);
});
test('changed program data prevents review and clears the current finalized observation', async t => {
  const f = await ready(t); f.env.cluster.world.accounts.delete(PROGRAM_DATA);
  const result = await f.prepare(); assert.equal(result.ok, false); assert.equal(result.snapshot.proposals[0].state, 'unverified');
  assert.equal((await records(f)).intents.length, 0); assert.equal(f.env.walletFake.calls.sign.length, 0);
});
test('stale and failed finalized observations cannot appear current or establish recovery', async t => {
  const f = await ready(t); f.advanceNow(60001); assert.equal(f.controller.snapshot().proposals[0].state, 'unverified');
  assert.equal(f.controller.snapshot().proposals[0].chainTimeSeconds, null);
  f.env.cluster.handle = () => { throw Error('controlled offline RPC'); }; success(await f.refresh());
  assert.equal(f.controller.snapshot().proposals[0].state, 'unverified'); assert.equal((await records(f)).documents.length, 0);
});

test('idle expiry between snapshot ownership checks keeps each projection coherent and subsequent actions locked', async t => {
  const f = await ready(t), calls = f.env.cluster.calls.length; let reads = 0;
  f.setMonotonic(() => reads++ === 0 ? 299999 : 300000);
  const first = f.controller.snapshot();
  const assertLocked = snapshot => {
    assert.equal(snapshot.phase, 'locked'); assert.equal(snapshot.profileId, null); assert.equal(snapshot.wallet, null);
    assert.deepEqual(snapshot.proposals, []); assert.deepEqual(snapshot.trades, []); assert.equal(snapshot.review, null);
    assert.deepEqual(snapshot.tradeCapacity, { used: 0, limit: 8 });
  };
  if (first.phase === 'ready') {
    assert.equal(first.profileId, f.id); assert.notEqual(first.wallet, null); assert.equal(first.proposals.length, 1);
    assert.equal(first.proposals[0].id, f.proposalId); assert.equal(first.proposals[0].walletConnected, true);
    assert.deepEqual(first.tradeCapacity, { used: 1, limit: 8 });
  } else assertLocked(first);
  assertLocked(f.controller.snapshot());
  const denied = await f.prepare(); assert.equal(denied.ok, false); assert.equal(denied.code, 'LOCKED'); assertLocked(denied.snapshot);
  assert.equal(f.env.cluster.calls.length, calls); assert.equal(f.env.walletFake.calls.sign.length, 0);
  assert.equal(f.env.cluster.sent.length, 0); assert.equal((await records(f)).intents.length, 0);
});

test('worker confirmation rejects a funding review beyond its original monotonic deadline', async t => {
  const f = await ready(t); let mono = 0;
  f.setMonotonic(() => mono);
  const review = success(await f.prepare()).snapshot.review;
  mono = 30000;
  const expired = await f.confirm(review);
  assert.equal(expired.code, 'REVIEW_EXPIRED');
  assert.equal(expired.snapshot.review, null);
  assert.equal(f.env.walletFake.calls.sign.length, 0);
  assert.equal(f.env.cluster.sendCalls.length, 0);
});

// SOL-9: display-only seller balance check. It reads the seller and Rent sysvar through the existing finalized
// getMultipleAccounts and never gates, alters or retries a funding review.
const fieldsOf = review => Object.fromEntries(review.fields.map(item => [item.label, item.value]));
const BALANCE = 'Seller balance, finalized (lamports)', NEEDED = 'Needed before fees, at least (lamports)', CHECK = 'Seller balance check';
const setSeller = (f, lamports) => lamports === null ? f.env.cluster.world.accounts.delete(SELLER.address)
  : f.env.cluster.world.accounts.set(SELLER.address, account(new Uint8Array(0), SYSTEM, { lamports }));
const sellerReads = f => f.env.cluster.calls.filter(c => c.method === 'getMultipleAccounts' && c.params[0][0] === SELLER.address);
const rentMinimum = () => escrowRentMinimum(rentBytes());
for (const [label, lamports, status] of [['meets the principal plus rent minimum exactly', 502436000, 'meets-minimum'], ['is one lamport short', 502435999, 'insufficient'],
  ['is a missing account', null, 'insufficient']]) test('funding review seller balance ' + label + ' and never blocks confirmation', async t => {
  const f = await ready(t); setSeller(f, lamports);
  const required = (BigInt(f.env.terms.amountBaseUnits) + rentMinimum()).toString(), balance = String(lamports ?? 0);
  assert.equal(required, '502436000');
  const review = success(await f.prepare()).snapshot.review, fields = fieldsOf(review);
  assert.deepEqual(review.balanceCheck, { status, balanceLamports: balance, requiredLamports: required });
  assert.equal(fields[BALANCE], balance); assert.equal(fields[NEEDED], required);
  if (status === 'insufficient') assert.match(fields[CHECK], new RegExp('^Warning: balance ' + balance + ', needs at least ' + required + ' before fees'));
  else {
    assert.doesNotMatch(fields[CHECK], /Warning/);
    // The minimum is necessary, not enough: the fee and the seller's own rent-exempt reserve are outside it, so the line must not say "covers".
    assert.match(fields[CHECK], new RegExp('^Balance ' + balance + ' is at least the necessary minimum \\(' + required + '\\)'));
    assert.match(fields[CHECK], /lower bound, not a guarantee/); assert.match(fields[CHECK], /network fee/);
    assert.match(fields[CHECK], /your wallet's own rent-exempt reserve are not included/); assert.match(fields[CHECK], /can still fail/);
    assert.doesNotMatch(fields[CHECK], /covers|sufficient|enough to fund/i);
  }
  for (const cost of ['Network fee (lamports)', 'Escrow rent (lamports)', 'Total debit (lamports)']) assert.equal(fields[cost], 'Unknown');
  const reads = sellerReads(f); assert.equal(reads.length, 1);
  assert.deepEqual(reads[0].params, [[SELLER.address, RENT], { commitment: 'finalized', encoding: 'base64' }]);
  assert.equal(f.env.cluster.sent.length, 0); assert.equal(f.env.walletFake.calls.sign.length, 0);
  success(await f.confirm(review)); assert.equal(f.env.cluster.sent.length, 1); assert.equal(f.env.walletFake.calls.sign.length, 1);
});
test('seller balance check adds no RPC method and leaves the message, planner and send untouched', async t => {
  const rich = await ready(t), poor = await ready(t); setSeller(rich, 10 ** 12); setSeller(poor, 1);
  const a = success(await rich.prepare()).snapshot.review, b = success(await poor.prepare()).snapshot.review;
  assert.equal(a.balanceCheck.status, 'meets-minimum'); assert.equal(b.balanceCheck.status, 'insufficient');
  assert.deepEqual(a.walletRequest, b.walletRequest); assert.equal(fieldsOf(a)['Message (base64)'], fieldsOf(b)['Message (base64)']);
  for (const f of [rich, poor]) {
    const allowed = new Set(['getGenesisHash', 'getMultipleAccounts', 'getBlock', 'getLatestBlockhash', 'getSignatureStatuses', 'getBlockHeight', 'isBlockhashValid', 'getFirstAvailableBlock']);
    assert.ok(f.env.cluster.calls.every(call => allowed.has(call.method)), 'only existing read methods');
    assert.equal(f.env.cluster.sendCalls.length, 0);
  }
  success(await poor.confirm(b)); assert.equal(poor.env.cluster.sendCalls.length, 1);
  assert.deepEqual(poor.env.cluster.sendCalls[0].rpcOptions, { encoding: 'base64', skipPreflight: true, maxRetries: 0 });
});
test('seller balance check follows the Rent sysvar threshold and reports unknown for an unrecognized rent rule', async t => {
  for (const [threshold, factor] of [['000000000000f03f', 1n], ['0000000000000040', 2n]]) {
    const f = await ready(t); f.env.cluster.world.accounts.set(RENT, account(rentBytes(6960, threshold), SYSVAR)); setSeller(f, 10 ** 12);
    const review = success(await f.prepare()).snapshot.review;
    assert.equal(review.balanceCheck.requiredLamports, String(BigInt(f.env.terms.amountBaseUnits) + factor * rentMinimum()));
    assert.equal(review.balanceCheck.status, 'meets-minimum');
  }
  const odd = await ready(t); odd.env.cluster.world.accounts.set(RENT, account(rentBytes(6960, '000000000000e03f'), SYSVAR)); setSeller(odd, 10 ** 12);
  // The reader's own finalized read tolerates an unrecognized rent rule before funding; the display degrades instead of blocking.
  const review = success(await odd.prepare()).snapshot.review, fields = fieldsOf(review);
  assert.deepEqual(review.balanceCheck, { status: 'unknown', balanceLamports: String(10 ** 12), requiredLamports: null });
  assert.equal(fields[BALANCE], String(10 ** 12)); assert.equal(fields[NEEDED], 'Unknown'); assert.match(fields[CHECK], /^Unknown/);
  success(await odd.confirm(review)); assert.equal(odd.env.cluster.sent.length, 1);
});
for (const [label, mutate] of [
  ['a failing read', f => { f.env.cluster.handle = input => { if (input.method === 'getMultipleAccounts' && input.params[0][0] === SELLER.address) throw Error('controlled seller read failure'); }; }],
  ['a malformed response', f => { f.env.cluster.handle = input => { if (input.method === 'getMultipleAccounts' && input.params[0][0] === SELLER.address) return { context: { slot: 1 }, value: 'nope' }; }; }],
  ['a wrong-length response', f => { f.env.cluster.handle = input => { if (input.method === 'getMultipleAccounts' && input.params[0][0] === SELLER.address) return { context: { slot: 1 }, value: [null] }; }; }],
  ['a non-integer balance', f => { f.env.cluster.handle = (input, cluster) => { if (input.method === 'getMultipleAccounts' && input.params[0][0] === SELLER.address)
    return { context: { slot: cluster.slot }, value: [{ ...account(new Uint8Array(0), SYSTEM), lamports: 1.5 }, cluster.world.accounts.get(RENT)] }; }; }],
  ['a malformed Rent sysvar', f => { f.env.cluster.handle = (input, cluster) => { if (input.method === 'getMultipleAccounts' && input.params[0][0] === SELLER.address)
    return { context: { slot: cluster.slot }, value: [account(new Uint8Array(0), SYSTEM, { lamports: 10 ** 12 }), account(new Uint8Array(5), SYSVAR)] }; }; }],
]) test('funding review shows an unknown seller balance and still allows funding after ' + label, async t => {
  const f = await ready(t); mutate(f);
  const review = success(await f.prepare()).snapshot.review, fields = fieldsOf(review);
  assert.equal(review.balanceCheck.status, 'unknown'); assert.equal(fields[CHECK].startsWith('Unknown'), true);
  assert.equal(fields[BALANCE] === 'Unknown' || fields[BALANCE] === String(10 ** 12), true);
  assert.equal(f.env.cluster.sent.length, 0);
  success(await f.confirm(review)); assert.equal(f.env.cluster.sent.length, 1); assert.equal(f.env.walletFake.calls.sign.length, 1);
});
for (const interrupt of ['lock', 'wallet']) test('a held seller balance read is revoked by ' + interrupt + ' and prepares nothing', async t => {
  const f = await ready(t), entered = deferred(), held = deferred();
  f.env.cluster.handle = async input => { if (input.method === 'getMultipleAccounts' && input.params[0][0] === SELLER.address) { entered.resolve(); await held.promise; } };
  const result = f.prepare(); await entered.promise;
  if (interrupt === 'lock') success(await f.controller.dispatch({ type: 'profile.lock' })); else f.controller.walletChanged();
  held.resolve(); const finished = await result;
  assert.equal(finished.ok, false); assert.equal(f.controller.snapshot().review, null);
  assert.equal(f.env.walletFake.calls.sign.length, 0); assert.equal(f.env.cluster.sent.length, 0);
});
