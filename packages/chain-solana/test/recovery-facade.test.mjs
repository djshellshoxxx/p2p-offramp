import test from 'node:test';
import assert from 'node:assert/strict';
// Product code comes from the public facade only: this is what a document-only recovery host can reach.
import * as facade from '../localnet.ts';
import { BUYER, makeCluster, MARGINS, SELLER, splitWire } from './lifecycle-support.mjs';
import { bindingOf, error, key, makeRegistry, makeTerms, ok, request, RENT_MIN } from './support.mjs';

const {
  bindRecoveryTrade, buildRecoveryMessage, parseRecoveryDocument, readTrustedSnapshot, recoveryExits,
  recoveryRegistry, SolanaChainReader,
} = facade;
const BLOCKHASH = key('recovery-facade-blockhash');

/** Steps 1 and 2 of RECOVERY.md from serialized public JSON: no app registry, journal, wallet or send port. */
function recovered(kind = 'native', options = {}) {
  const terms = makeTerms(kind, { seller: SELLER.address, buyer: BUYER.address });
  const cluster = makeCluster(terms, options);
  const json = JSON.stringify(documentFor(terms));
  const document = parseRecoveryDocument(JSON.parse(json)), trade = ok(bindRecoveryTrade(document));
  const reader = new SolanaChainReader({ rpc: cluster.rpc, registry: recoveryRegistry(document), now: () => 1 });
  const read = () => readTrustedSnapshot(reader, trade, request());
  const exits = snapshot => Object.fromEntries(ok(recoveryExits(document, trade, snapshot, MARGINS)).exits
    .map(exit => [exit.exit, exit.reason]));
  const build = (snapshot, exit, role, extra) =>
    buildRecoveryMessage(document, trade, snapshot, exit, role, MARGINS, BLOCKHASH, extra);
  return { terms, cluster, json, document, trade, reader, read, exits, build };
}
/** The party's saved file. Creating it needs any bound trade; the maintained client facade provides one. */
function documentFor(terms) {
  const cluster = makeCluster(terms), unused = async () => assert.fail('recovery must not use this port');
  const client = facade.createSolanaEscrowClient({ rpc: cluster.rpc, sendRpc: { sendTransaction: unused },
    wallet: { features: {} }, journal: { profileId: () => 'a'.repeat(32), read: unused, write: unused },
    registry: makeRegistry(), clock: { now: () => 1 }, margins: MARGINS, walletChain: 'solana:localnet' });
  try { return ok(facade.createRecoveryDocument(ok(client.bind(bindingOf(terms), terms)))); }
  finally { client.dispose(); }
}

test('the facade runs RECOVERY.md steps 1 to 4 from the serialized document alone', async () => {
  for (const kind of ['native', 'spl']) {
    const env = recovered(kind);
    assert.equal(env.document.format, facade.SOLANA_RECOVERY_FORMAT);
    assert.equal(JSON.stringify(env.document), env.json, 'the public JSON round-trips');
    const funded = ok(await env.read());
    assert.deepEqual(env.exits(funded), { release: 'open', refund: 'before-deadline', payout: 'not-terminal' });
    error(env.build(funded, 'refund', 'seller'), 'EXPIRED');
    error(env.build(funded, 'payout', 'buyer'), 'CONFLICT');
    error(env.build(funded, 'release', 'buyer'), 'UNAUTHORIZED');
    const release = ok(env.build(funded, 'release', 'seller'));
    assert.equal(release.plan.shape.action, 'release');
    assert.equal(release.plan.instructions.length, 1);
    env.cluster.advance(1, Number(env.terms.escrowExpirySeconds) - env.cluster.time);
    const expired = ok(await env.read());
    assert.deepEqual(env.exits(expired), { release: 'deadline-margin', refund: 'open', payout: 'not-terminal' });
    const refund = ok(env.build(expired, 'refund', 'seller'));
    assert.equal(refund.plan.shape.action, 'refund');
    for (const [state, outcome] of [[1, 'released'], [2, 'refunded']]) {
      env.cluster.setEscrow({ state });
      const settled = ok(await env.read());
      assert.deepEqual(env.exits(settled), { release: 'not-funded', refund: 'not-funded', payout: 'open' });
      const payout = ok(env.build(settled, 'payout', 'buyer'));
      assert.deepEqual(payout.plan.shape,
        { action: 'payout', outcome, createAta: kind === 'spl', rentTopUpLamports: null });
      for (const built of [release, refund, payout]) {
        const wire = splitWire(built.unsignedTransaction);
        assert.equal(wire.count, 1);
        assert.ok(wire.signatures.every(byte => byte === 0), 'recovery output is unsigned');
        assert.deepEqual(wire.message, built.message);
      }
    }
    env.cluster.setEscrow({ state: 1, paid: 1 });
    assert.equal(env.exits(ok(await env.read())).payout, 'paid-out');
    assert.equal(env.cluster.sendCalls.length, 0);
    assert.ok(env.cluster.calls.every(call =>
      ['getGenesisHash', 'getMultipleAccounts', 'getBlock'].includes(call.method)));
  }
});

test('the facade keeps rent limits and lets a host look at the payout recipient first', async () => {
  const env = recovered();
  env.cluster.setEscrow({ state: 1 }, Number(env.terms.amountBaseUnits) + RENT_MIN - 1000);
  const snapshot = ok(await env.read());
  assert.equal(env.exits(snapshot).payout, 'rent-shortfall');
  error(env.build(snapshot, 'payout', 'buyer'), 'LIMIT_EXCEEDED');
  assert.equal(ok(env.build(snapshot, 'payout', 'buyer', { maxRentTopUpLamports: '1000' })).plan.shape
    .rentTopUpLamports, '1000');
  env.cluster.setEscrow({ state: 1 });
  const readiness = ok(await env.reader.readPayout(env.trade.binding, request(), env.trade.terms));
  assert.deepEqual(readiness.pending, { kind: 'ready', recipient: BUYER.address });
});

test('a wrong chain, a tampered document and an untrusted snapshot are all refused', async () => {
  const env = recovered(), snapshot = ok(await env.read());
  for (const copy of [structuredClone(snapshot), { ...snapshot }, JSON.parse(JSON.stringify(snapshot))]) {
    error(env.build(copy, 'release', 'seller'), 'INVALID_INPUT');
    error(recoveryExits(env.document, env.trade, copy, MARGINS), 'INVALID_INPUT');
  }
  const forged = JSON.parse(env.json);
  forged.roles.buyer = SELLER.address;
  assert.throws(() => parseRecoveryDocument(forged), thrown => thrown?.code === 'INTEGRITY_FAILURE');
  error(bindRecoveryTrade(forged), 'INTEGRITY_FAILURE');
  env.cluster.world.genesis = key('another-cluster');
  error(await env.read(), 'WRONG_CHAIN');
});

test('the runtime export list is pinned: nothing that signs, stores or sends is added silently', () => {
  assert.deepEqual(Object.keys(facade).sort(), [
    'SOLANA_RECOVERY_FORMAT', 'SolanaChainReader', 'SolanaVaultJournal', 'bindRecoveryTrade', 'buildRecoveryMessage',
    'createRecoveryDocument', 'createSolanaEscrowClient', 'decodeBase64', 'encodeBase64', 'isSolanaSendRpc',
    'parseRecoveryDocument', 'projectNativeFundingReview', 'readTrustedSnapshot', 'recoveryBinding', 'recoveryExits',
    'recoveryRegistry', 'solanaPayoutBlock', 'unsignedTransaction',
  ]);
});
