/** L11-1: positive, closed classification of encrypted journal records. Structure only; never chain or wallet authority. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyJournalRecord, encodeBase64url, encodeIntentPayload, nativeSolanaJournalRecordId } from '../index.ts';
import { decodeSolanaJournalRecoveryHint } from '../src/solana-recovery-reference.ts';
import { EncryptedVaultService } from '../../storage/src/vault-service.ts';
import { SolanaVaultJournal, solanaJournalRecordId, SOLANA_VAULT_JOURNAL_FORMAT, SOLANA_VAULT_JOURNAL_FORMAT_V2,
} from '../../chain-solana/src/vaultjournal.ts';
import { connected, setupClient } from '../../chain-solana/test/lifecycle-support.mjs';
import { ok } from '../../chain-solana/test/support.mjs';

class Store {
  rows = new Map();
  subscribeInvalidation() { return () => {}; }
  async get(id) { return structuredClone(this.rows.get(id)); }
  async add(row) { this.rows.set(row.profileId, structuredClone(row)); }
  async compareAndSwap(before, next) { this.rows.set(next.profileId, structuredClone(next)); }
}
const rows = [], fixture = setupClient('native', {
  journal: { hooks: { after: record => rows.push(structuredClone(record)) } },
});
try { ok(await fixture.client.release(fixture.trade, await connected(fixture, 'seller'))); }
finally { fixture.client.dispose(); }
const binding = fixture.binding, [prepared, signed, marked] = rows;
const id = n => encodeBase64url(new Uint8Array(32).fill(n));
const encode = data => encodeBase64url(new TextEncoder().encode(typeof data === 'string' ? data : JSON.stringify(data)));
const wrap = (data, schemaVersion = 1) => ({ id: solanaJournalRecordId(binding), kind: 'journal', schemaVersion, payload: encode(data) });
const v1 = (records = [prepared], revision = 6) => ({ format: SOLANA_VAULT_JOURNAL_FORMAT, binding, revision, records });
const entry = (intent = prepared, generation = 1, replaces = null) => ({ generation, intent, replaces });
const v2 = (entries = [entry()], revision = 6) => ({ format: SOLANA_VAULT_JOURNAL_FORMAT_V2, binding, revision, entries });
const refuses = (record, code, label) => assert.throws(() => classifyJournalRecord(record),
  error => error.name === 'IntentSchemaError' && error.code === code && !/p2p-offramp|solana/.test(error.message), label);
const evm = { version: 2, intentId: id(7), binding: { chain: 'evm', networkId: 'evm:1', deploymentId: 'escrow-v1', tradeId: 'trade-1' },
  account: `0x${'12'.repeat(20)}`, action: 'fund', state: 'prepared', walletGeneration: 0, expectedEscrowState: 'absent',
  preparedRequest: '{"x":1}', submission: { chain: 'evm', hash: null, nonce: '7' }, replacementOf: null, createdAt: 1, updatedAt: 1,
  sendMarkedAt: null, originProfileId: 'a'.repeat(32) };

test('the locator is exactly the id the Solana vault journal writes, for any binding', async () => {
  for (const change of [{}, { networkId: 'other-network' }, { deploymentId: 'escrow-v2' }, { tradeId: '0'.repeat(64) }]) {
    const candidate = { ...binding, ...change };
    assert.equal(await nativeSolanaJournalRecordId(candidate), solanaJournalRecordId(candidate));
  }
});

test('records the real Solana journal writes are recognised: v1, migrated v2 and empty migrated v2', async t => {
  const vault = new EncryptedVaultService(new Store(), crypto, { lifecycle: false });
  t.after(() => vault.dispose());
  const session = ok(await vault.create('synthetic journal classifier passphrase')), journal = new SolanaVaultJournal(vault, session);
  t.after(() => journal.dispose());
  const read = target => vault.read(session.sessionId, solanaJournalRecordId(target)).then(ok);
  const other = { ...binding, tradeId: 'c'.repeat(64) };
  let revision = 0;
  for (const step of [prepared, signed, marked]) {
    revision = ok(await journal.write(binding, revision, { ...step, originProfileId: session.profileId }));
    assert.deepEqual(classifyJournalRecord(await read(binding)), { kind: 'native-solana', binding }, step.state);
  }
  ok(await journal.migrate(binding, revision)); ok(await journal.migrate(other, 0));
  for (const target of [binding, other]) {
    const record = await read(target);
    assert.equal(record.schemaVersion, 2);
    const classified = classifyJournalRecord(record);
    assert.deepEqual(classified, { kind: 'native-solana', binding: target });
    assert.equal(await nativeSolanaJournalRecordId(classified.binding), record.id);
  }
  assert.deepEqual(JSON.parse(Buffer.from((await read(other)).payload, 'base64url')).entries, []);
  assert.throws(() => decodeSolanaJournalRecoveryHint(encode(v2([], 1)), 2), 'an empty aggregate still has no recovery hint');
});

test('terminal, legacy signed cancellation and coexisting settled records are valid siblings', () => {
  const outcome = { slot: '900', err: null };
  const settled = [
    { ...signed, state: 'cancelled' }, { ...marked, state: 'finalized', outcome },
    { ...marked, state: 'failed', outcome: { slot: '900', err: 'InstructionError:0:Custom:6001' } }, { ...prepared, state: 'dropped' },
  ].map((record, index) => ({ ...record, intentId: id(index + 1) })).sort((a, b) => a.intentId < b.intentId ? -1 : 1);
  assert.equal(classifyJournalRecord(wrap(v1(settled))).kind, 'native-solana');
  assert.equal(classifyJournalRecord(wrap(v2(settled.map((record, index) => entry(record, index + 1))), 2)).kind, 'native-solana');
});

test('shared intents of either chain keep their own kind', () => {
  const solana = { ...evm, binding: { ...evm.binding, chain: 'solana' }, account: '1'.repeat(32),
    submission: { chain: 'solana', signature: null, blockhash: '1'.repeat(32), lastValidBlockHeight: '5' } };
  for (const intent of [evm, solana])
    assert.deepEqual(classifyJournalRecord({ id: 'ab'.repeat(16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(intent) }),
      { kind: 'shared-intent', intent });
});

test('near-miss Solana aggregates are never accepted', () => {
  const intent = change => ({ ...prepared, ...change });
  const cases = {
    'extra aggregate key': { ...v1(), extra: 1 }, 'missing binding': { ...v1(), binding: undefined },
    'missing revision': { format: SOLANA_VAULT_JOURNAL_FORMAT, binding, records: [prepared] },
    'text revision': v1([prepared], '6'), 'negative revision': v1([prepared], -1), 'revision below record count': v1([prepared], 0),
    'fractional revision': v1([prepared], 1.5), 'unsafe revision': v1([prepared], Number.MAX_SAFE_INTEGER + 1),
    'empty v1': v1([]), 'records object': v1({ 0: prepared, length: 1 }), 'null record': v1([null]),
    'future format': { ...v1(), format: 'p2p-offramp/solana/vault-journal/v3' }, 'v2 format in a v1 record': v2(),
    'evm aggregate binding': { ...v1(), binding: { ...binding, chain: 'evm' } },
    'other binding': { ...v1(), binding: { ...binding, tradeId: 'd'.repeat(64) } },
    'binding extra key': { ...v1(), binding: { ...binding, extra: 1 } },
    'uppercase trade id': { ...v1(), binding: { ...binding, tradeId: 'D'.repeat(64) } },
    'intent extra key': v1([intent({ extra: 1 })]), 'intent future format': v1([intent({ format: 'p2p-offramp/solana-intent/v2' })]),
    'intent unknown state': v1([intent({ state: 'pending' })]), 'prepared with a marker': v1([intent({ sendMarkedAt: prepared.createdAt })]),
    'sent without a signature': v1([intent({ state: 'sent', sendMarkedAt: prepared.createdAt })]),
    'truncated message': v1([intent({ message: prepared.message.slice(0, -4) })]), 'text timestamp': v1([intent({ createdAt: '1' })]),
    'duplicate intents': v1([prepared, prepared]),
    'unsorted intents': v1([intent({ intentId: id(9), state: 'cancelled' }), intent({ intentId: id(1), state: 'cancelled' })]),
    'two open intents': v1([intent({ intentId: id(1) }), intent({ intentId: id(9) })].sort((a, b) => a.intentId < b.intentId ? -1 : 1)),
    'too many intents': v1(Array.from({ length: 33 }, (_, n) => intent({ intentId: id(n), state: 'cancelled' }))
      .sort((a, b) => a.intentId < b.intentId ? -1 : 1), 40),
    'duplicate key': JSON.stringify(v1()).replace('"revision":6', '"revision":6,"revision":6'),
    'truncated JSON': JSON.stringify(v1()).slice(0, -1), 'array': [v1()], 'null': 'null',
  };
  for (const [label, data] of Object.entries(cases)) refuses(wrap(data), 'INVALID_INPUT', label);
  for (const payload of ['', 'not base64!', wrap(v1()).payload.slice(0, -3), 7, null]) refuses({ ...wrap(v1()), payload }, 'INVALID_INPUT');
});

test('near-miss v2 aggregates and future outer versions stay unsupported', () => {
  const dropped = { ...prepared, intentId: id(1), state: 'dropped' }, ref = { originProfileId: dropped.originProfileId, intentId: id(1), generation: 1 };
  const next = { ...prepared, intentId: id(9), replacementOf: id(1) };
  const pair = (first, second) => v2([first, second].sort((a, b) => a.intent.intentId < b.intent.intentId ? -1 : 1));
  assert.equal(classifyJournalRecord(wrap(pair(entry(dropped, 1), entry(next, 2, ref)), 2)).kind, 'native-solana');
  const cases = {
    'v1 aggregate': v1(), 'extra key': { ...v2(), records: [] }, 'empty with advanced revision': v2([], 2), 'empty at revision zero': v2([], 0),
    'zero generation': v2([entry(prepared, 0)]), 'generation past revision': v2([entry(prepared, 7)]),
    'entry extra key': v2([{ ...entry(), extra: 1 }]), 'dangling predecessor': v2([entry(next, 2, ref)]),
    'live predecessor': pair(entry({ ...dropped, state: 'cancelled' }, 1), entry(next, 2, ref)),
    'duplicate generation': pair(entry(dropped, 2), entry(next, 2, { ...ref, generation: 2 })),
    'wrong predecessor origin': pair(entry(dropped, 1), entry(next, 2, { ...ref, originProfileId: 'f'.repeat(32) })),
    'shared intent': evm,
  };
  for (const [label, data] of Object.entries(cases)) refuses(wrap(data, 2), 'UNSUPPORTED_VERSION', label);
  for (const version of [0, 3, '1', '2', null, undefined, 1.5, Number.NaN]) for (const data of [v1(), v2(), evm]) refuses({ ...wrap(data), schemaVersion: version }, 'UNSUPPORTED_VERSION', String(version));
});

test('no payload satisfies both shapes: every union of the two key sets is refused', () => {
  for (const mixed of [{ ...evm, ...v1() }, { ...v1(), ...evm }, { ...v1(), version: 1 }, { ...v1(), version: 2 }, { ...evm, format: SOLANA_VAULT_JOURNAL_FORMAT }])
    assert.throws(() => classifyJournalRecord(wrap(mixed)), error => error.name === 'IntentSchemaError');
  for (const mixed of [{ ...v2(), version: 2 }, { ...evm, ...v2() }]) refuses(wrap(mixed, 2), 'UNSUPPORTED_VERSION');
});

test('hostile outer records are refused without running accessors', () => {
  const trap = () => { throw Error('SECRET accessor'); };
  for (const record of [null, 7, [], { ...wrap(v1()), extra: 1 }, { ...wrap(v1()), kind: 'trade' }, { ...wrap(v1()), id: 'AB'.repeat(16) },
    Object.defineProperty(wrap(v1()), 'payload', { get: trap }), new Proxy(wrap(v1()), { ownKeys: trap })]) refuses(record, 'INVALID_INPUT');
});
