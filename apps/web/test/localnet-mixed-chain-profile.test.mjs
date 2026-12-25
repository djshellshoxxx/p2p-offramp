/** L11-1: one encrypted profile holding EVM trades and a native Solana journal still unlocks, restores and offers EVM exits. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { LocalnetController } from '../src/localnet/controller.ts';
import { localnetConfigDocument, parseLocalnetConfig } from '../src/localnet/config.ts';
import { EncryptedVaultService } from '../../../packages/storage/src/vault-service.ts';
import { encodeBase64url } from '../../../packages/schemas/index.ts';
import { SolanaVaultJournal, solanaJournalRecordId } from '../../../packages/chain-solana/src/vaultjournal.ts';
import { connected, setupClient } from '../../../packages/chain-solana/test/lifecycle-support.mjs';
import { ok } from '../../../packages/chain-solana/test/support.mjs';
import { PASS, RESTORED_PASS, world, negotiate, until } from './support/localnet-resumption-fixture.mjs';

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

for (const version of [1, 2]) test(`a v${version} Solana journal is neither quarantined nor changed when an EVM trade is set aside with an unsent approval`, async t => {
  const w = await world(t), id = await negotiate(w, { ad: { assetId: 'test-usd' } }), { seller, chain } = w, { profileId } = seller.snapshot;
  const address = `0x${'7a'.repeat(20)}`; chain.tokens.set(address, { allowance: 0, balance: 1000 }); chain.codes.set(address, '0x6000');
  await seller.command({ type: 'review.prepare', action: 'approve', tradeId: id });
  await seller.command({ type: 'profile.lock' });
  const sibling = await addSolana(seller.store, profileId, version), counts = { ...chain.counts };
  const approvals = () => inVault(seller.store, profileId, PASS, async (vault, session) => ok(await vault.list(session.sessionId, 'journal'))
    .filter(record => record.id !== sibling.id).map(record => JSON.parse(Buffer.from(record.payload, 'base64url'))).map(({ action, state, sendMarkedAt }) => ({ action, state, sendMarkedAt })));
  assert.deepEqual(await approvals(), [{ action: 'approve', state: 'prepared', sendMarkedAt: null }]);
  // The same build without the token: the EVM trade is set aside, so its never-sent approval is cancelled on unlock.
  const registry = JSON.parse(new TextDecoder().decode(w.config.registryBytes));
  registry.networks[0].assets.pop(); registry.networks[0].deployments[0].supportedAssetIds.pop();
  const registryJson = JSON.stringify(registry), config = await parseLocalnetConfig(localnetConfigDocument({ registryJson,
    registrySha256: createHash('sha256').update(registryJson).digest('hex'), escrowLayouts: w.config.escrowLayouts, relayUrl: w.config.relayUrl }));
  const { external } = seller, controller = new LocalnetController(config, { request: input => external.request(input), on: external.on, removeListener: external.removeListener },
    { store: seller.store, now: () => chain.now * 1000, connectRelay: w.hub.connect });
  t.after(() => controller.dispose());
  const command = async input => { await until(() => controller.snapshot().phase !== 'working'); const result = await controller.dispatch(input); assert.equal(result.ok, true, JSON.stringify(result)); };
  await command({ type: 'status' }); await command({ type: 'profile.unlock', profileId, passphrase: PASS });
  const { trades, quarantinedTrades, tradeCapacity, error } = controller.snapshot();
  assert.deepEqual([trades, error, tradeCapacity.used], [[], null, 1]);
  assert.deepEqual(quarantinedTrades.map(trade => [trade.termsHash, trade.reason]), [[id, 'UNSUPPORTED_ASSET']]);
  await command({ type: 'profile.lock' });
  assert.deepEqual(await approvals(), [{ action: 'approve', state: 'failed', sendMarkedAt: null }]);
  assert.deepEqual(await readRecord(seller.store, profileId, PASS, sibling.id), sibling); assert.deepEqual(chain.counts, counts);
});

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
