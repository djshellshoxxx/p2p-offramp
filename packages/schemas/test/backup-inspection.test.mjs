/** W17-3: counts-only inspection projection and its exact wire shape. */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as schemas from '../index.ts';
import { solanaJournalRecordId, SOLANA_VAULT_JOURNAL_FORMAT } from '../../chain-solana/src/vaultjournal.ts';
import { connected, setupClient } from '../../chain-solana/test/lifecycle-support.mjs';
import { ok } from '../../chain-solana/test/support.mjs';
const { encodeBase64url, encodeIdentityPayload, encodeIntentPayload, encodeSavedReviewPayload, encodeTradeDraftLibraryPayload,
  parseRuntimeCommand, parseRuntimeMessage, parsePrivateSnapshot, MAX_BACKUP_BYTES } = schemas;
const project = (...args) => schemas.projectBackupInspection(...args), parse = value => schemas.parseBackupInspection(value);

const PROFILE = 'a'.repeat(32), id = n => n.toString(16).padStart(32, '0'), token = n => encodeBase64url(new Uint8Array(32).fill(n));
const encode = value => encodeBase64url(new TextEncoder().encode(JSON.stringify(value)));
const hash = n => `0x${n.toString(16).padStart(2, '0').repeat(32)}`;
const intent = (n, change = {}) => ({ version: 2, intentId: token(n), binding: { chain: 'evm', networkId: 'evm-local', deploymentId: 'escrow-v1', tradeId: `trade-${n}` },
  account: `0x${'12'.repeat(20)}`, action: 'fund', state: 'prepared', walletGeneration: 0, expectedEscrowState: 'absent',
  preparedRequest: '{"PRIVATE":"calldata"}', submission: { chain: 'evm', hash: null, nonce: '7' }, replacementOf: null, createdAt: 1, updatedAt: 5,
  sendMarkedAt: null, originProfileId: PROFILE, ...change });
const evm = (n, change) => ({ id: id(n), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(intent(n, change)) });
const snapshot = records => parsePrivateSnapshot({ format: 'p2p-offramp-private-records', version: 1, profileId: PROFILE, keyId: 'b'.repeat(32), revision: 4,
  records: [...records].sort((a, b) => a.id < b.id ? -1 : 1) });
const rows = [], fixture = setupClient('native', { journal: { hooks: { after: row => rows.push(structuredClone(row)) } } });
try { ok(await fixture.client.release(fixture.trade, await connected(fixture, 'seller'))); } finally { fixture.client.dispose(); }
const [prepared, , marked] = rows;
const solana = record => ({ id: solanaJournalRecordId(fixture.binding), kind: 'journal', schemaVersion: 1,
  payload: encode({ format: SOLANA_VAULT_JOURNAL_FORMAT, binding: fixture.binding, revision: 6, records: [record] }) });

test('transactions are counted by chain and a missing marker never makes one settled', async () => {
  const value = await project(snapshot([
    evm(1), // prepared, unmarked: unresolved, not marked
    evm(2, { state: 'broadcast-unknown', sendMarkedAt: 3 }),
    evm(3, { state: 'finalized', sendMarkedAt: 3, submission: { chain: 'evm', hash: hash(3), nonce: '8' } }),
    evm(4, { state: 'pending', sendMarkedAt: 3, submission: { chain: 'evm', hash: hash(4), nonce: '9' }, binding: { ...intent(1).binding } }),
    // A cancelled preparation is closed only inside its own profile; in a copied file it lost its never-sent proof.
    evm(5, { state: 'failed' }),
    solana(marked),
  ]), 'absent');
  assert.deepEqual(value.chains.evm, { savedTrades: 0, journalTrades: 4, transactions: 5, unresolved: 4, unresolvedMarked: 2, deployments: 1, chainReferences: 2 });
  assert.deepEqual(value.chains.solana, { savedTrades: 0, journalTrades: 1, transactions: 1, unresolved: 1, unresolvedMarked: 1, deployments: 1, chainReferences: 1 });
  assert.deepEqual(value.records.journal, { total: 6, readable: 6, unchecked: 0, unsupportedVersion: 0, damaged: 0 });
  assert.equal(value.recoverability, 'readable');
  assert.equal((await project(snapshot([solana(prepared)]), 'absent')).chains.solana.unresolvedMarked, 0);
});

test('legacy intents without provenance stay unresolved without a marker', async () => {
  const { sendMarkedAt: _a, originProfileId: _b, ...legacy } = intent(1, { version: 1 });
  const value = await project(snapshot([{ id: id(1), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(legacy) }]), 'absent');
  assert.equal(value.chains.evm.unresolved, 1); assert.equal(value.chains.evm.unresolvedMarked, 0);
});

test('unsupported, damaged, repeated and mislocated records are never counted as recoverable', async () => {
  const repeated = evm(1), moved = { ...solana(marked), id: id(9) };
  const value = await project(snapshot([
    repeated, { ...repeated, id: id(2) }, moved,
    { id: id(3), kind: 'journal', schemaVersion: 3, payload: 'e30' }, { id: id(4), kind: 'journal', schemaVersion: 1, payload: 'e30' },
    { id: id(5), kind: 'journal', schemaVersion: 1, payload: encode({ ...intent(5), version: 3 }) },
    { id: id(6), kind: 'chat', schemaVersion: 2, payload: 'e30' }, { id: id(7), kind: 'identity', schemaVersion: 1, payload: 'e30' },
    { id: id(8), kind: 'trade', schemaVersion: 1, payload: 'SGVsbG8' }, { id: id(10), kind: 'preference', schemaVersion: 3, payload: 'e30' },
  ]), 'absent');
  assert.equal(value.recoverability, 'incomplete');
  assert.deepEqual(value.records.journal, { total: 6, readable: 1, unchecked: 0, unsupportedVersion: 2, damaged: 3 });
  assert.equal(value.records.chat.unsupportedVersion, 1); assert.equal(value.records.identity.damaged, 1);
  assert.equal(value.records.trade.damaged, 1); assert.equal(value.records.preference.unsupportedVersion, 1);
  assert.equal(value.chains.solana.transactions, 0, 'a mislocated aggregate contributes no transaction count');
  assert.equal(value.chains.evm.transactions, 1);
});

test('content that this module cannot validate is unchecked, never readable', async () => {
  const value = await project(snapshot([
    { id: id(1), kind: 'chat', schemaVersion: 1, payload: encode({ PRIVATE: 'message' }) },
    { id: id(2), kind: 'preference', schemaVersion: 2, payload: 'SGVsbG8' },
    { id: id(3), kind: 'trade', schemaVersion: 1, payload: encode({ format: 'p2p-offramp/localnet-private-trade/v1', terms: 'AQID',
      ownPublicKey: '1'.repeat(64), counterpartyPublicKey: '2'.repeat(64), role: 'buyer' }) },
    { id: id(4), kind: 'trade', schemaVersion: 1, payload: encode({ format: 'p2p-offramp/solana-local-recovery/v1',
      document: { termsHash: '3'.repeat(64), network: { networkId: 'solana-local', deploymentId: 'escrow-sol' } }, role: 'seller', originProfileId: PROFILE }) },
    { id: id(5), kind: 'trade', schemaVersion: 1, payload: encodeSavedReviewPayload('file', new Uint8Array([1, 2])) },
  ]), 'absent');
  assert.equal(value.recoverability, 'unchecked');
  assert.deepEqual(value.records.trade, { total: 3, readable: 1, unchecked: 2, unsupportedVersion: 0, damaged: 0 });
  assert.equal(value.records.chat.unchecked, 1); assert.equal(value.records.preference.unchecked, 1);
  assert.equal(value.chains.evm.savedTrades, 1, 'a buyer without any transaction still has a visible saved trade');
  assert.equal(value.chains.evm.deployments, 0, 'undecoded EVM terms are not claimed as a deployment reference');
  assert.equal(value.chains.solana.savedTrades, 1); assert.equal(value.chains.solana.deployments, 1);
});

test('one trade ID under two Solana deployments is two saved trades and never refuses the whole file', async () => {
  const proposal = (n, deploymentId) => ({ id: id(n), kind: 'trade', schemaVersion: 1, payload: encode({ format: 'p2p-offramp/solana-local-funding-proposal-record/v1',
    proposal: {}, binding: { chain: 'solana', networkId: 'solana-local', deploymentId, tradeId: '3'.repeat(64) }, role: 'seller', originProfileId: PROFILE, configuration: {} }) });
  const value = await project(snapshot([proposal(1, 'escrow-a'), proposal(2, 'escrow-b'), proposal(3, 'escrow-b')]), 'absent');
  assert.equal(value.chains.solana.savedTrades, 2); assert.equal(value.chains.solana.deployments, 2);
});

test('no private value of any record reaches the projection', async () => {
  const secret = token(9);
  const identity = { format: 'p2p-offramp-messaging-identity', version: 1, profileId: PROFILE, identityRecordId: id(1), purpose: 'messaging',
    providerId: schemas.IDENTITY_PROVIDER_ID, publicKey: 'c'.repeat(64), secretKey: secret, state: 'active' };
  const library = { format: schemas.TRADE_DRAFT_LIBRARY_FORMAT, version: 1, templates: [], repeatDefaultSlot: null };
  const drafts = encodeTradeDraftLibraryPayload(library);
  const value = await project(snapshot([{ id: id(1), kind: 'identity', schemaVersion: 1, payload: encodeIdentityPayload(identity) },
    evm(2, { state: 'pending', sendMarkedAt: 3, submission: { chain: 'evm', hash: hash(2), nonce: '7' } }),
    { id: id(3), kind: 'chat', schemaVersion: 1, payload: encode({ body: 'PRIVATE pay to IBAN' }) },
    { id: id(4), kind: 'preference', schemaVersion: 1, payload: drafts }]), 'absent');
  assert.equal(value.records.preference.readable, 1);
  assert.equal(value.records.identity.readable, 1);
  const wire = JSON.stringify(value);
  for (const text of [secret, 'c'.repeat(64), 'PRIVATE', 'IBAN', hash(2), '12'.repeat(20), 'trade-2', 'escrow-v1', 'evm-local', 'b'.repeat(32), token(2)]) assert.equal(wire.includes(text), false, text);
  assert.equal(value.externalWalletKeysIncluded, false); assert.equal(value.exported, true); assert.equal(value.authenticated, true);
});

test('a lost authority stops the projection before the next record', async () => {
  let calls = 0;
  await assert.rejects(project(snapshot([evm(1), evm(2), evm(3)]), 'absent', () => { if (++calls === 2) throw new Error('stop'); }), /stop/);
  assert.equal(calls, 2);
});

test('the wire shape is exact, consistent and bounded', async () => {
  const value = await project(snapshot([evm(1)]), 'file-older');
  assert.deepEqual(parse(structuredClone(value)), value); assert.ok(Object.isFrozen(value.records.journal)); assert.ok(Object.isFrozen(value.chains.evm));
  const change = edit => { const copy = structuredClone(value); edit(copy); return copy; };
  for (const edit of [v => { v.extra = 1; }, v => { v.authenticated = false; }, v => { v.exported = false; }, v => { v.externalWalletKeysIncluded = true; },
    v => { v.storedCopy = 'current'; }, v => { v.recoverability = 'complete'; }, v => { v.recordCount = 2; }, v => { v.formatVersion = 2; }, v => { v.revision = -1; },
    v => { v.records.journal.readable = 0; v.records.journal.damaged = 1; }, v => { v.records.chat.note = 'x'; }, v => { v.sourceProfileId = 'BAD'; },
    v => { v.chains.evm.unresolvedMarked = 2; }, v => { v.chains.evm.unresolved = 2; }, v => { v.chains.solana.deployments = 1; }, v => { delete v.chains.solana; },
    v => { v.chains.evm.account = '0x'; }]) assert.throws(() => parse(change(edit)), error => error.code === 'INVALID_INPUT');
  let touched = 0; const hostile = structuredClone(value); Object.defineProperty(hostile, 'revision', { get() { touched++; return 1; } });
  assert.throws(() => parse(hostile)); assert.equal(touched, 0);
});

test('runtime command and reply accept only the bounded inspection shape', async () => {
  const command = { version: 1, requestId: 1, generation: 0, operation: 'inspectBackup', bytes: new Uint8Array([1]), passphrase: 'synthetic inspection passphrase' };
  const parsed = parseRuntimeCommand(command); command.bytes[0] = 2; assert.equal(parsed.bytes[0], 1);
  assert.throws(() => parseRuntimeCommand({ ...command, profileId: PROFILE })); assert.throws(() => parseRuntimeCommand({ ...command, passphrase: 'short' }));
  assert.throws(() => parseRuntimeCommand({ ...command, bytes: new Uint8Array(MAX_BACKUP_BYTES + 1) }), error => error.code === 'LIMIT_EXCEEDED');
  const value = await project(snapshot([]), 'absent'); assert.equal(value.recoverability, 'empty');
  const reply = { version: 1, requestId: 1, generation: 0, operation: 'inspectBackup', kind: 'response', result: { ok: true, value } };
  assert.deepEqual(parseRuntimeMessage(reply).result.value, value);
  assert.throws(() => parseRuntimeMessage({ ...reply, result: { ok: true, value: { ...value, payload: 'x' } } }));
});
