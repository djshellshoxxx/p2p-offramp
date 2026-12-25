/** L11-1: a valid native Solana journal beside EVM intents never hides EVM recovery; anything unrecognised still blocks. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createIntentJournal, createLifecycleJournal } from '../src/intent-journal.ts';
import { encodeBase64url, encodeIntentPayload, MAX_RECORDS } from '../../schemas/index.ts';
import { EncryptedBackupService } from '../../storage/src/backup-service.ts';
import { EncryptedVaultService } from '../../storage/src/vault-service.ts';
import { JournalNativeRetentionAuthority, RetentionService } from '../../storage/src/retention-service.ts';
import { VaultStorageError } from '../../storage/src/idb-vault-store.ts';
import { solanaJournalRecordId, SolanaVaultJournal, SOLANA_VAULT_JOURNAL_FORMAT, SOLANA_VAULT_JOURNAL_FORMAT_V2,
} from '../../chain-solana/src/vaultjournal.ts';
import { connected, setupClient } from '../../chain-solana/test/lifecycle-support.mjs';
import { ok } from '../../chain-solana/test/support.mjs';

const PASS = 'synthetic mixed chain journal passphrase', RESTORED = 'synthetic restored mixed journal passphrase';
class Store {
  rows = new Map(); writes = 0;
  subscribeInvalidation() { return () => {}; }
  async get(id) { return structuredClone(this.rows.get(id)); }
  async add(row, options) { options?.assertCurrent?.(); this.rows.set(row.profileId, structuredClone(row)); this.writes++; }
  async compareAndSwap(before, next, options) {
    options?.assertCurrent?.();
    if (JSON.stringify(this.rows.get(before.profileId)) !== JSON.stringify(before)) throw new VaultStorageError('CONFLICT');
    this.rows.set(next.profileId, structuredClone(next)); this.writes++;
  }
}
const rows = [], fixture = setupClient('native', { journal: { hooks: { after: record => rows.push(structuredClone(record)) } } });
try { ok(await fixture.client.release(fixture.trade, await connected(fixture, 'seller'))); } finally { fixture.client.dispose(); }
const solana = fixture.binding, [prepared, signed, marked] = rows;
const encode = data => encodeBase64url(new TextEncoder().encode(JSON.stringify(data)));
const record = (data, schemaVersion = 1, binding = solana) =>
  ({ id: solanaJournalRecordId(binding), kind: 'journal', schemaVersion, payload: encode(data) });
const v1 = (records, revision = 6) => record({ format: SOLANA_VAULT_JOURNAL_FORMAT, binding: solana, revision, records });
const v2 = (entries, revision = 6, binding = solana) =>
  record({ format: SOLANA_VAULT_JOURNAL_FORMAT_V2, binding, revision, entries }, 2, binding);
const siblings = {
  'v1 open': v1([marked]), 'v1 terminal': v1([{ ...marked, state: 'finalized', outcome: { slot: '900', err: null } }]),
  'v1 legacy signed cancellation': v1([{ ...signed, state: 'cancelled' }]),
  'v2 populated': v2([{ generation: 1, intent: prepared, replaces: null }]), 'v2 empty': v2([], 1),
};
const binding = { chain: 'evm', networkId: 'evm:1', deploymentId: 'escrow-v1', tradeId: 'trade-1' }, account = `0x${'12'.repeat(20)}`;
const HASH = `0x${'11'.repeat(32)}`;
let counter = 100;
const evm = (originProfileId, change = {}) => ({ version: 2, intentId: Buffer.alloc(32, ++counter).toString('base64url'), binding, account,
  action: 'fund', state: 'prepared', walletGeneration: 0, expectedEscrowState: 'absent', preparedRequest: '{"x":1}',
  submission: { chain: 'evm', hash: null, nonce: '7' }, replacementOf: null, createdAt: 1, updatedAt: 1, sendMarkedAt: null, originProfileId, ...change });
const refused = (result, code) => { assert.equal(result.ok, false, JSON.stringify(result)); assert.equal(result.error.code, code); };
const factories = { reservation: createIntentJournal, lifecycle: createLifecycleJournal };
const open = (vault, session, create = createLifecycleJournal, options = {}) =>
  create({ vault, session, validateCanonical: () => ({ ok: true, value: undefined }), now: () => 5000, ...options });
async function setup(t, stored = []) {
  const store = new Store(), vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
  t.after(() => vault.dispose());
  const session = ok(await vault.create(PASS));
  if (stored.length) ok(await vault.commit(session.sessionId, 0, stored.map(item => ({ op: 'put', record: item }))));
  return { store, vault, session, revision: () => store.rows.get(session.profileId).revision,
    read: id => vault.read(session.sessionId, id).then(ok) };
}

for (const [mode, create] of Object.entries(factories)) for (const [label, sibling] of Object.entries(siblings)) {
  test(`${mode}: every EVM write leaves a ${label} Solana sibling untouched and unlisted`, async t => {
    const observation = intent => ({ binding, account, action: intent.action, state: 'finalized', hash: HASH, nonce: '7', replacementHash: null,
      anchor: { height: '8', hash: `0x${'22'.repeat(32)}` }, canonical: true, finalized: true });
    const run = async stored => {
      const s = await setup(t, stored), journal = open(s.vault, s.session, create, { readNative: async intent => ({ ok: true, value: observation(intent) }) });
      t.after(() => journal.dispose());
      const intent = evm('0'.repeat(32), { originProfileId: s.session.profileId, intentId: Buffer.alloc(32, 7).toString('base64url') }), seen = [];
      assert.deepEqual(ok(await journal.unresolved(binding, account)), []);
      const step = async result => { ok(await result); for (const item of stored) assert.deepEqual(await s.read(item.id), item);
        seen.push(ok(await journal.unresolved(binding, account)).map(({ originProfileId, ...rest }) => rest)); };
      await step(journal.reserve(intent, s.revision()));
      refused(await journal.reserve(evm(s.session.profileId, { binding: { ...binding, tradeId: 'other' } }), s.revision()), 'CONFLICT');
      await step(journal.markSending(intent.intentId));
      if (mode === 'lifecycle') {
        await step(journal.observe(intent.intentId, { state: 'pending', hash: HASH }));
        assert.deepEqual(ok(await journal.list()).map(item => item.intentId), [intent.intentId]);
      } else await step(journal.recordBroadcast(intent.intentId, HASH));
      await step(journal.reconcileNative(intent.intentId));
      return seen;
    };
    const mixed = await run([sibling]), alone = await run([]);
    assert.deepEqual(mixed, alone, 'EVM results and D9 send markers do not depend on the sibling');
    assert.equal(mixed[0][0].sendMarkedAt, null); assert.equal(mixed[1][0].sendMarkedAt, 5000); assert.equal(mixed[2][0].sendMarkedAt, 5000);
  });
}

test('a real Solana journal and the EVM journal share one vault in both directions', async t => {
  const s = await setup(t), journal = open(s.vault, s.session); t.after(() => journal.dispose());
  const native = new SolanaVaultJournal(s.vault, s.session); t.after(() => native.dispose());
  const own = step => ({ ...step, originProfileId: s.session.profileId });
  let revision = ok(await native.write(solana, 0, own(prepared)));
  const intent = evm(s.session.profileId); ok(await journal.reserve(intent, s.revision()));
  for (const step of [signed, marked]) revision = ok(await native.write(solana, revision, own(step)));
  ok(await journal.markSending(intent.intentId));
  const migrated = ok(await native.migrate(solana, revision));
  assert.deepEqual(ok(await journal.list()).map(item => [item.intentId, item.state]), [[intent.intentId, 'broadcast-unknown']]);
  assert.deepEqual(ok(await native.read(solana)), migrated);
});

test('fresh-key restore keeps the EVM send marker unknown and the Solana sibling identical', async t => {
  const s = await setup(t, [siblings['v2 populated']]), journal = open(s.vault, s.session); t.after(() => journal.dispose());
  const intent = evm(s.session.profileId); ok(await journal.reserve(intent, s.revision())); ok(await journal.markSending(intent.intentId));
  const backup = new EncryptedBackupService(s.store, crypto); t.after(() => backup.dispose());
  const receipt = await backup.restore(await backup.export(s.session.profileId), PASS, RESTORED);
  const vault = new EncryptedVaultService(s.store, crypto, { lifecycle: false }); t.after(() => vault.dispose());
  const session = ok(await vault.unlock(receipt.newProfileId, RESTORED)), restored = open(vault, session); t.after(() => restored.dispose());
  const [found, ...rest] = ok(await restored.list());
  assert.deepEqual(rest, []); assert.equal(found.state, 'broadcast-unknown'); assert.equal(found.sendMarkedAt, 5000); assert.equal(found.originProfileId, s.session.profileId);
  refused(await restored.markSending(intent.intentId), 'CONFLICT');
  assert.deepEqual(ok(await vault.read(session.sessionId, siblings['v2 populated'].id)), siblings['v2 populated']);
});

test('unrecognised, future, near-miss and misplaced Solana records still block every EVM operation without a write', async t => {
  const good = siblings['v1 open'], raw = JSON.parse(Buffer.from(good.payload, 'base64url')), wrongId = 'ab'.repeat(16);
  const cases = {
    'future outer version': [{ ...good, schemaVersion: 3 }, 'UNSUPPORTED_VERSION'],
    'v1 payload under v2': [{ ...good, schemaVersion: 2 }, 'UNSUPPORTED_VERSION'],
    'v2 payload under v1': [{ ...siblings['v2 populated'], schemaVersion: 1 }, 'INTEGRITY_FAILURE'],
    'future format': [{ ...good, payload: encode({ ...raw, format: 'p2p-offramp/solana/vault-journal/v3' }) }, 'INTEGRITY_FAILURE'],
    'extra key': [{ ...good, payload: encode({ ...raw, note: 1 }) }, 'INTEGRITY_FAILURE'],
    'wrong type': [{ ...good, payload: encode({ ...raw, revision: '6' }) }, 'INTEGRITY_FAILURE'],
    'both shapes': [{ ...good, payload: encode({ ...evm('a'.repeat(32)), ...raw }) }, 'INTEGRITY_FAILURE'],
    truncated: [{ ...good, payload: encodeBase64url(Buffer.from(good.payload, 'base64url').subarray(0, -1)) }, 'INTEGRITY_FAILURE'],
    'wrong v1 record id': [{ ...good, id: wrongId }, 'INTEGRITY_FAILURE'],
    'wrong v2 record id': [{ ...siblings['v2 empty'], id: wrongId }, 'INTEGRITY_FAILURE'],
    'valid copy beside the original': [{ ...good, id: wrongId }, 'INTEGRITY_FAILURE', good],
    'EVM intent under v2': [{ id: wrongId, kind: 'journal', schemaVersion: 2, payload: encodeIntentPayload(evm('a'.repeat(32))) }, 'UNSUPPORTED_VERSION'],
  };
  for (const [label, [bad, code, ...others]] of Object.entries(cases)) await t.test(label, async t => {
    const s = await setup(t, [bad, ...others]), writes = s.store.writes;
    for (const create of Object.values(factories)) {
      const journal = open(s.vault, s.session, create);
      refused(await journal.reserve(evm(s.session.profileId), s.revision()), code); refused(await journal.unresolved(binding, account), code);
      refused(await journal.markSending(evm(s.session.profileId).intentId), code);
      if (journal.list) refused(await journal.list(), code);
      journal.dispose();
    }
    assert.equal(s.store.writes, writes); assert.deepEqual(await s.read(bad.id), bad);
  });
});

const listing = (s, records) => ({ captureSession: s.vault.captureSession.bind(s.vault), read: s.vault.read.bind(s.vault),
  commit: s.vault.commit.bind(s.vault), list: async () => ({ ok: true, value: records() }) });
test('duplicate siblings fail closed and every sibling still counts toward the record limits', async t => {
  const s = await setup(t), many = Array.from({ length: MAX_RECORDS }, (_, index) =>
    v2([], 1, { ...solana, tradeId: index.toString(16).padStart(64, '0') }));
  const list = async records => { const journal = open(listing(s, () => records), s.session); try { return await journal.list(); } finally { journal.dispose(); } };
  refused(await list([siblings['v2 empty'], siblings['v2 empty']]), 'INTEGRITY_FAILURE');
  refused(await list([siblings['v1 open'], siblings['v2 empty']]), 'INTEGRITY_FAILURE');
  assert.deepEqual(ok(await list(many)), []);
  refused(await list([...many, siblings['v1 open']]), 'INTEGRITY_FAILURE');
  // The aggregate byte bound covers siblings too; padding is valid JSON, so only that bound can refuse these.
  const padded = data => encodeBase64url(new TextEncoder().encode(JSON.stringify(data).padEnd(260_000)));
  const heavies = Array.from({ length: 30 }, (_, index) => { const own = { ...solana, tradeId: index.toString(16).padStart(64, 'e') };
    return { ...v2([], 1, own), payload: padded({ format: SOLANA_VAULT_JOURNAL_FORMAT_V2, binding: own, revision: 1, entries: [] }) }; });
  assert.deepEqual(ok(await list(heavies.slice(0, 5))), []);
  refused(await list(heavies), 'LIMIT_EXCEEDED');
});

for (const [reason, code] of [['lock', 'LOCKED'], ['cancel', 'CANCELLED']]) test(`${reason} while a sibling locator is verified yields no result`, async t => {
  const s = await setup(t, [siblings['v1 open']]), journal = open(s.vault, s.session), controller = new AbortController();
  t.after(() => journal.dispose());
  const digest = crypto.subtle.digest;
  t.after(() => { delete crypto.subtle.digest; });
  crypto.subtle.digest = async function (...input) {
    if (reason === 'lock') s.vault.lockAll(); else controller.abort();
    return digest.apply(crypto.subtle, input);
  };
  refused(await journal.list(controller.signal), code);
});

test('retention keeps protecting a profile that holds a Solana sibling', async t => {
  const hash = HASH, finalized = originProfileId => evm(originProfileId, { state: 'finalized', submission: { chain: 'evm', hash, nonce: '7' }, sendMarkedAt: 1 });
  const s = await setup(t, [siblings['v1 terminal'], { id: 'cd'.repeat(16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(finalized('a'.repeat(32))) }]);
  const journal = open(s.vault, s.session); t.after(() => journal.dispose());
  let reconciled = 0;
  const authority = new JournalNativeRetentionAuthority({ vault: s.vault, session: s.session, journal, currentScope: () => true,
    reconciler: { async reconcile() { reconciled++; throw Error('unreachable'); } }, payoutClosure: { async reviewPayoutClosure() { throw Error('unreachable'); } } });
  const retention = new RetentionService(s.vault, s.session, authority); t.after(() => { retention.dispose(); authority.dispose(); });
  const plan = await retention.planRetention(Date.now()); assert.equal(ok(plan).protectedCount, 2);
  refused(await retention.reviewRetention(Date.now()), 'NATIVE_PROOF_REQUIRED'); assert.equal(reconciled, 0);
});
