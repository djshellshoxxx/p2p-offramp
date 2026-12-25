/** L11-2: the shared EVM journal admits no Solana intent. Ones stored before stay listed, unresolved, unchanged and blocking. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createIntentJournal, createLifecycleJournal } from '../src/intent-journal.ts';
import { encodeIntentPayload } from '../../schemas/index.ts';
import { EncryptedVaultService } from '../../storage/src/vault-service.ts';

const binding = { chain: 'solana', networkId: 'local-sol', deploymentId: 'escrow-v1', tradeId: 'c'.repeat(64) }, account = '1'.repeat(32);
const HASH = `0x${'11'.repeat(32)}`, RECORD = 'ab'.repeat(16);
let counter = 0;
const intent = (originProfileId, change = {}) => ({ version: 2, intentId: Buffer.alloc(32, ++counter).toString('base64url'), binding, account,
  action: 'fund', state: 'prepared', walletGeneration: 0, expectedEscrowState: 'absent', preparedRequest: '{"x":1}',
  submission: { chain: 'solana', signature: null, blockhash: '1'.repeat(32), lastValidBlockHeight: '5' },
  replacementOf: null, createdAt: 1, updatedAt: 1, sendMarkedAt: null, originProfileId, ...change });
const ok = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const refused = (result, code) => { assert.equal(result.ok, false, JSON.stringify(result)); assert.equal(result.error.code, code); };
async function setup(t, create, stored) {
  const rows = new Map(), store = { subscribeInvalidation: () => () => {}, async get(id) { return structuredClone(rows.get(id)); },
    async add(row) { rows.set(row.profileId, structuredClone(row)); }, async compareAndSwap(before, next) { rows.set(next.profileId, structuredClone(next)); } };
  const vault = new EncryptedVaultService(store, crypto, { lifecycle: false }); t.after(() => vault.dispose());
  const session = ok(await vault.create('synthetic shared journal chain passphrase')), item = stored?.(session.profileId);
  if (item) ok(await vault.commit(session.sessionId, 0, [{ op: 'put', record: { id: RECORD, kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(item) } }]));
  const calls = { commits: 0, puts: 0, validated: 0, native: 0, setAside: 0 };
  const port = { captureSession: vault.captureSession.bind(vault), read: vault.read.bind(vault), list: vault.list.bind(vault),
    commit(...input) { calls.commits++; calls.puts += input[2].length; return vault.commit(...input); } };
  const journal = create({ vault: port, session, validateCanonical: () => { calls.validated++; return { ok: true, value: undefined }; },
    readNative: async () => { calls.native++; throw Error('a Solana intent has no EVM reader'); },
    isSetAside: () => { calls.setAside++; return true; } });
  t.after(() => journal.dispose());
  return { journal, session, calls, item, row: () => structuredClone(rows.get(session.profileId)), revision: () => rows.get(session.profileId).revision, stored: async () => ok(await vault.read(session.sessionId, RECORD)) };
}

for (const [mode, create] of [['reservation', createIntentJournal], ['lifecycle', createLifecycleJournal]]) {
  test(`${mode}: reserve refuses a Solana intent before any vault commit or validation`, async t => {
    const s = await setup(t, create), empty = s.row();
    for (const change of [{}, { action: 'release', expectedEscrowState: 'funded' }]) refused(await s.journal.reserve(intent(s.session.profileId, change), 0), 'UNSUPPORTED_PROVIDER');
    const { sendMarkedAt, originProfileId, ...legacy } = intent(s.session.profileId);
    refused(await s.journal.reserve({ ...legacy, version: 1 }, 0), 'UNSUPPORTED_PROVIDER');
    // A binding and submission that disagree about the chain never parse, so neither half can carry the other in.
    const evm = { chain: 'evm', hash: null, nonce: null };
    for (const mixed of [{ submission: evm }, { binding: { ...binding, chain: 'evm' } }]) refused(await s.journal.reserve(intent(s.session.profileId, mixed), 0), 'INVALID_INPUT');
    assert.deepEqual(s.calls, { commits: 0, puts: 0, validated: 0, native: 0, setAside: 0 }); assert.equal(s.revision(), 0); assert.deepEqual(s.row(), empty);
    ok(await s.journal.reserve(intent(s.session.profileId, { binding: { ...binding, chain: 'evm' }, account: `0x${'12'.repeat(20)}`, submission: evm }), 0));
  });

  // A never-marked local approval is the one shape a set-aside EVM trade may cancel; a Solana one must not reach that path.
  for (const [action, state] of [['fund', 'prepared'], ['approve', 'prepared'], ['approve', 'failed'], ['fund', 'broadcast-unknown'], ['release', 'finalized']]) test(`${mode}: a stored ${state} Solana ${action} stays visible, unresolved and unwritable`, async t => {
    const s = await setup(t, create, origin => intent(origin, { action, state, sendMarkedAt: ['prepared', 'failed'].includes(state) ? null : 1 })), before = await s.stored(), row = s.row();
    const { journal, item } = s;
    // One active slot per journal: each call must settle before the next.
    for (const call of [() => journal.markSending(item.intentId), () => journal.recordBroadcast(item.intentId, HASH), () => journal.reconcileNative(item.intentId)])
      refused(await call(), 'UNSUPPORTED_PROVIDER');
    if (journal.observe) refused(await journal.observe(item.intentId, { state: 'failed', hash: null, from: 'prepared' }), 'UNSUPPORTED_PROVIDER');
    if (journal.observe) for (const next of ['pending', 'failed', 'expired'])
      refused(await journal.observe(item.intentId, { state: next, hash: next === 'pending' ? HASH : null }), 'UNSUPPORTED_PROVIDER');
    if (journal.authorizeTerminal) { assert.equal((await journal.authorizeTerminal(item.intentId, { state, hash: null })).ok, false); assert.equal(journal.isTerminalVerified(item.intentId), false); }
    refused(await journal.reserve(intent(s.session.profileId), s.revision()), 'UNSUPPORTED_PROVIDER');
    assert.deepEqual(ok(await journal.unresolved(binding, account)), [item]);
    if (journal.list) assert.deepEqual(ok(await journal.list()), [item]);
    assert.deepEqual(await s.stored(), before); assert.equal(s.calls.puts, 0); assert.equal(s.calls.validated, 0); assert.equal(s.calls.native, 0);
    assert.equal(s.calls.setAside, 0); assert.equal(s.revision(), 1); assert.deepEqual(s.row(), row, 'the encrypted profile row is byte-identical');
  });
}
