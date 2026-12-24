/** L11-1: one encrypted profile holding EVM trades and a native Solana journal still unlocks, restores and offers EVM exits. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EncryptedVaultService } from '../../../packages/storage/src/vault-service.ts';
import { encodeBase64url } from '../../../packages/schemas/index.ts';
import { SolanaVaultJournal, solanaJournalRecordId } from '../../../packages/chain-solana/src/vaultjournal.ts';
import { connected, setupClient } from '../../../packages/chain-solana/test/lifecycle-support.mjs';
import { ok } from '../../../packages/chain-solana/test/support.mjs';
import { PASS, RESTORED_PASS, world, negotiate } from './support/localnet-resumption-fixture.mjs';

/** Runs `work` on the locked profile through the real encrypted vault, as the Solana app sharing this browser store would. */
async function inVault(store, profileId, passphrase, work) {
  const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
  try { return await work(vault, ok(await vault.unlock(profileId, passphrase))); } finally { vault.dispose(); }
}
const addSolana = (store, profileId, version) => inVault(store, profileId, PASS, async (vault, session) => {
  const journal = new SolanaVaultJournal(vault, session), env = setupClient('native', { journalFake: { journal } });
  try {
    ok(await env.client.release(env.trade, await connected(env, 'seller')));
    if (version === 2) ok(await journal.migrate(env.binding, ok(await journal.read(env.binding)).revision));
    const record = ok(await vault.read(session.sessionId, solanaJournalRecordId(env.binding)));
    assert.equal(record.schemaVersion, version);
    return record;
  } finally { env.client.dispose(); journal.dispose(); }
});
const readRecord = (store, profileId, passphrase, id) =>
  inVault(store, profileId, passphrase, async (vault, session) => ok(await vault.read(session.sessionId, id)));
const word = value => BigInt(value).toString(16).padStart(64, '0');

for (const version of [1, 2]) for (const restored of [false, true]) {
  test(`EVM trade and exits stay available beside a v${version} Solana journal after ${restored ? 'fresh-key restore' : 'unlock'}`, async t => {
    const w = await world(t), id = await negotiate(w), profileId = w.seller.snapshot.profileId, original = w.seller.snapshot.trades[0];
    let owner = w.seller, passphrase = PASS;
    await owner.command({ type: 'profile.lock' });
    const sibling = await addSolana(owner.store, profileId, version), before = { ...w.chain.counts };
    if (!restored) {
      const calls = owner.external.calls.length;
      await owner.command({ type: 'profile.unlock', profileId, passphrase });
      assert.equal(owner.external.calls.length, calls, 'unlock makes no wallet request');
    } else {
      await owner.command({ type: 'profile.unlock', profileId, passphrase });
      const backup = (await owner.command({ type: 'backup.export' })).backupBytes;
      owner.close(); owner = await w.party(0); passphrase = RESTORED_PASS;
      await owner.command({ type: 'backup.restore', bytes: backup, sourcePassphrase: PASS, destinationPassphrase: RESTORED_PASS });
      assert.equal(owner.external.calls.length, 0, 'restore makes no wallet request');
      assert.notEqual(owner.snapshot.profileId, profileId);
    }
    const current = owner.snapshot.profileId;
    assert.deepEqual(owner.snapshot.trades.map(trade => trade.id), [id]);
    assert.equal(owner.snapshot.error, null); assert.equal(owner.snapshot.wallet, null); assert.deepEqual(w.chain.counts, before);

    await owner.command({ type: 'wallet.connect' });
    w.chain.escrows.set(id, `0x${[original.seller, original.escrowExpirySeconds, 1, original.buyer, 0, original.amountBaseUnits].map(word).join('')}`);
    await owner.command({ type: 'refresh' });
    assert.equal(owner.snapshot.trades[0].chainState, 'funded'); assert.equal(owner.snapshot.trades[0].canRelease, true);
    await owner.command({ type: 'review.prepare', action: 'release', tradeId: id, fiatReceiptConfirmed: true });
    assert.equal(owner.snapshot.review.action, 'release'); assert.equal(w.chain.counts.sends, before.sends);
    const store = owner.store;
    await owner.command({ type: 'profile.lock' });
    assert.deepEqual(await readRecord(store, current, passphrase, sibling.id), sibling, 'EVM preparation leaves the Solana record identical');
  });
}

test('an unrecognised Solana journal still blocks unlock and is left unchanged', async t => {
  const w = await world(t); await negotiate(w);
  const { seller } = w, profileId = seller.snapshot.profileId;
  await seller.command({ type: 'profile.lock' });
  const good = await addSolana(seller.store, profileId, 1), raw = JSON.parse(Buffer.from(good.payload, 'base64url'));
  const bad = { ...good, payload: encodeBase64url(new TextEncoder().encode(JSON.stringify({ ...raw, note: 'unknown field' }))) };
  await inVault(seller.store, profileId, PASS, async (vault, session) => ok(await vault.commit(session.sessionId, session.revision, [{ op: 'put', record: bad }])));
  const refused = await seller.command({ type: 'profile.unlock', profileId, passphrase: PASS }, false);
  assert.equal(refused.code, 'INTEGRITY_FAILURE'); assert.equal(seller.snapshot.profileId, null); assert.deepEqual(seller.snapshot.trades, []);
  assert.deepEqual(await readRecord(seller.store, profileId, PASS, good.id), bad);
});
