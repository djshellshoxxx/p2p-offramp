// Regressions for B1b open items: 151-height boundary, non-cancellable signed intents, separate non-retrying sendRpc.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSolanaEscrowClient } from '../src/compose.ts';
import { SOLANA_TRANSITIONS, transitionIntent } from '../src/intent.ts';
import { BLOCKHASH_VALIDITY_BLOCKS } from '../src/policy.ts';
import { cancelIntent, MAX_PROCESSING_AGE, SEND_CONFIG } from '../src/submit.ts';
import { SolanaVaultJournal } from '../src/vaultjournal.ts';
import { EncryptedVaultService } from '../../storage/src/vault-service.ts';
import { VaultStorageError } from '../../storage/src/idb-vault-store.ts';
import {
  BUYER, connected, makeCluster, makeJournal, makeWallet, MARGINS, SELLER, setupClient,
} from './lifecycle-support.mjs';
import { bindingOf, enc, error, makeRegistry, makeTerms, ok, sha } from './support.mjs';

const onlyRecord = env => {
  const records = env.journalFake.records(env.binding);
  assert.equal(records.length, 1);
  return records[0];
};
const expire = (env, record) => {
  env.cluster.advance(Number(record.lastValidBlockHeight) + 1 - env.cluster.height);
};

class VaultStore {
  rows = new Map();
  subscribeInvalidation() { return () => {}; }
  async get(id) { return structuredClone(this.rows.get(id)); }
  async add(row, options) { options?.assertCurrent?.(); this.rows.set(row.profileId, structuredClone(row)); }
  async compareAndSwap(expected, next, options) {
    options?.assertCurrent?.();
    if (JSON.stringify(this.rows.get(expected.profileId)) !== JSON.stringify(expected)) {
      throw new VaultStorageError('CONFLICT');
    }
    this.rows.set(next.profileId, structuredClone(next));
  }
}

function makeSignedEnv() {
  return setupClient('native', {
    journal: { hooks: { before: record => (record.state === 'sendMarked' ? 'conflict' : undefined) } },
  });
}

test('item-1-and-2: signed intent stays live across 151 inclusive block heights; refuses cancel', async () => {
  assert.equal(BLOCKHASH_VALIDITY_BLOCKS, MAX_PROCESSING_AGE);
  const env = makeSignedEnv();
  const seller = await connected(env, 'seller');
  error(await env.client.release(env.trade, seller), 'CONFLICT');
  const signed = onlyRecord(env);
  assert.equal(signed.state, 'signed');
  assert.ok(signed.signature !== null);
  assert.equal(signed.sendMarkedAt, null);
  const anchorHeight = Number(signed.lastValidBlockHeight) - 150;
  assert.equal(env.cluster.height, anchorHeight);

  // Transition table, cancelIntent, and same-profile recover all refuse cancelling signed intents.
  assert.ok(!SOLANA_TRANSITIONS.signed.includes('cancelled'));
  assert.throws(() => transitionIntent(signed, 'cancelled', signed.updatedAt + 1), e => e?.code === 'CONFLICT');
  const ctx = {
    rpc: env.cluster.rpc, sendRpc: env.cluster.sendRpc, journal: env.journalFake.journal,
    clock: { now: () => 2000 }, random: n => new Uint8Array(n).fill(1), timeoutMs: 2000, floors: new Map(),
  };
  await assert.rejects(
    cancelIntent(ctx, env.trade, { record: signed, revision: 2 }),
    e => e?.code === 'CONFLICT',
  );

  env.journalFake.hooks.before = undefined;
  // Still at anchorHeight (offset 0) and at lastValidBlockHeight (offset 150): recover & reconcile keep it signed.
  assert.equal(ok(await env.client.recover(env.trade))[0].state, 'signed');
  error(await env.client.release(env.trade, seller), 'CONFLICT');
  env.cluster.advance(150);
  assert.equal(env.cluster.height, Number(signed.lastValidBlockHeight));
  assert.equal(ok(await env.client.recover(env.trade))[0].state, 'signed');
  assert.equal(ok(await env.client.reconcile(env.trade))[0].state, 'signed');
  error(await env.client.release(env.trade, seller), 'CONFLICT');

  // Past lastValidBlockHeight (offset 151): reconcile transitions signed -> dropped, allowing explicit rebuild.
  expire(env, signed);
  const [dropped] = ok(await env.client.reconcile(env.trade));
  assert.equal(dropped.state, 'dropped');
  error(await env.client.release(env.trade, seller), 'CONFLICT');
  const rebuilt = ok(await env.client.release(env.trade, seller, { rebuildOf: dropped.intentId }));
  assert.equal(rebuilt.state, 'sent');
  assert.equal(env.cluster.sent.length, 1);
});

test('item-2: same-profile signed intent settles to finalized when externally broadcast', async () => {
  const env = makeSignedEnv();
  const seller = await connected(env, 'seller');
  error(await env.client.release(env.trade, seller), 'CONFLICT');
  const signed = onlyRecord(env);
  env.journalFake.hooks.before = undefined;
  assert.equal(ok(await env.client.recover(env.trade))[0].state, 'signed');
  // External observer submits the signed bytes and they land finalized.
  env.cluster.advance(2);
  env.cluster.land(signed.signature);
  env.cluster.setEscrow({ state: 1 });
  env.cluster.advance(1);
  const [finalized] = ok(await env.client.reconcile(env.trade));
  assert.equal(finalized.state, 'finalized');
  assert.equal(finalized.signature, signed.signature);
  assert.equal(finalized.sendMarkedAt, null);
  assert.equal(env.cluster.sent.length, 0);
});

test('item-2: vault journal refuses direct signed -> cancelled write even on the same profile', async t => {
  const vault = new EncryptedVaultService(new VaultStore(), crypto, { lifecycle: false });
  t.after(() => vault.dispose());
  const session = ok(await vault.create('synthetic-signed-cancel-passphrase'));
  const journal = new SolanaVaultJournal(vault, session);
  t.after(() => journal.dispose());
  const base = setupClient('native', {
    journalFake: { journal: {
      profileId: () => journal.profileId(),
      read: (...args) => journal.read(...args),
      write: (...args) => args[2].state === 'sendMarked'
        ? { ok: false, error: { code: 'UNAVAILABLE' } } : journal.write(...args),
    } },
  });
  t.after(() => base.client.dispose());
  error(await base.client.release(base.trade, await connected(base, 'seller')), 'UNAVAILABLE');
  const { revision, records } = ok(await journal.read(base.binding));
  assert.equal(records[0].state, 'signed');
  error(await journal.write(base.binding, revision, {
    ...records[0], state: 'cancelled', updatedAt: records[0].updatedAt + 1,
  }), 'CONFLICT');
  assert.equal(ok(await journal.read(base.binding)).records[0].state, 'signed');
});

test('item-2: prepared (unsigned) remains locally cancellable via cancel() and recover()', async () => {
  const env = setupClient('native');
  const seller = await connected(env, 'seller');
  const handle = ok(await env.client.prepare(env.trade, seller, 'release'));
  assert.equal(onlyRecord(env).state, 'prepared');
  ok(await env.client.cancel(handle));
  assert.equal(onlyRecord(env).state, 'cancelled');

  const env2 = setupClient('native', {
    journal: { hooks: { before: record => (record.state === 'signed' ? 'throw' : undefined) } },
  });
  error(await env2.client.release(env2.trade, await connected(env2, 'seller')), 'UNAVAILABLE');
  assert.equal(onlyRecord(env2).state, 'cancelled');
});

test('item-2: cancel() and cancelLocal refuse cancelling after signIntent has persisted signed', async () => {
  let env, handle, cancellation;
  env = setupClient('native', {
    journal: { hooks: { after: record => {
      if (record.state === 'signed') cancellation = env.client.cancel(handle);
    } } },
  });
  const seller = await connected(env, 'seller');
  handle = ok(await env.client.prepare(env.trade, seller, 'release'));
  error(await env.client.confirm(handle, seller), 'CANCELLED');
  error(await cancellation, 'CONFLICT');
  assert.equal(onlyRecord(env).state, 'signed');
  assert.ok(onlyRecord(env).signature !== null);
  assert.equal(onlyRecord(env).sendMarkedAt, null);
  assert.equal(env.cluster.sent.length, 0);

  // Also when post-sign revalidation fails (e.g. escrow changed during prompt), cancelLocal leaves signed intact.
  let env2;
  env2 = setupClient('native', {
    wallet: { output: wire => { env2.cluster.setEscrow({ state: 2 }); return [{ signedTransaction: wire }]; } },
  });
  const seller2 = await connected(env2, 'seller');
  const handle2 = ok(await env2.client.prepare(env2.trade, seller2, 'release'));
  error(await env2.client.confirm(handle2, seller2), 'CONFLICT');
  assert.equal(onlyRecord(env2).state, 'signed');
  assert.equal(onlyRecord(env2).sendMarkedAt, null);
  assert.equal(env2.cluster.sent.length, 0);
});

test('item-3: sendTransaction uses separate non-retrying sendRpc even when readRpc retries', async () => {
  const terms = makeTerms('native', { seller: SELLER.address, buyer: BUYER.address });
  const cluster = makeCluster(terms);
  const journalFake = makeJournal();
  const walletFake = makeWallet([SELLER, BUYER]);
  let readAttempts = 0, readSendAttempts = 0, sendCalls = 0, lastSendArgs = null;
  const retryingReadRpc = {
    async request(input) {
      if (input.method === 'sendTransaction') {
        readSendAttempts++;
        throw new Error('sendTransaction must never route through SolanaReadRpc');
      }
      // Retry read calls twice before forwarding to simulate a retrying read transport.
      readAttempts++;
      if (readAttempts % 2 === 1) {
        try { await cluster.rpc.request(input); } catch { /* simulated transient drop */ }
      }
      return cluster.rpc.request(input);
    },
  };
  const sendRpc = {
    async sendTransaction(wireBase64, options) {
      sendCalls++;
      lastSendArgs = { wireBase64, options };
      assert.equal(typeof wireBase64, 'string');
      assert.equal(options.encoding, SEND_CONFIG.encoding);
      assert.equal(options.skipPreflight, SEND_CONFIG.skipPreflight);
      assert.equal(options.maxRetries, SEND_CONFIG.maxRetries);
      return cluster.sendRpc.sendTransaction(wireBase64, options);
    },
  };
  let now = 1000, ids = 0;
  const client = createSolanaEscrowClient({
    rpc: retryingReadRpc, sendRpc, wallet: walletFake.wallet, journal: journalFake.journal,
    registry: makeRegistry(), clock: { now: () => now++ }, margins: MARGINS, walletChain: 'solana:localnet',
    random: n => sha(enc.encode(`sep-${ids++}`)).slice(0, n), timeoutMs: 2000,
  });
  const trade = ok(client.bind(bindingOf(terms), terms));
  const seller = ok(await client.connect(trade, 'seller'));
  const submission = ok(await client.release(trade, seller));
  assert.equal(submission.state, 'sent');
  assert.equal(readSendAttempts, 0, 'read RPC must never receive sendTransaction');
  assert.equal(sendCalls, 1, 'sendRpc must be called exactly once');
  assert.equal(lastSendArgs.options.maxRetries, 0);
  assert.equal(lastSendArgs.options.skipPreflight, true);
  assert.ok(lastSendArgs.options.signal instanceof AbortSignal);

  // Even if sendRpc fails, it must NEVER retry and readRpc must NEVER see sendTransaction.
  const terms2 = makeTerms('native', { seller: SELLER.address, buyer: BUYER.address, sellerNonce: 'cd'.repeat(32) });
  const cluster2 = makeCluster(terms2);
  let failSendCalls = 0, failReadSend = 0;
  const client2 = createSolanaEscrowClient({
    rpc: {
      async request(input) {
        if (input.method === 'sendTransaction') { failReadSend++; throw new Error('forbidden'); }
        return cluster2.rpc.request(input);
      },
    },
    sendRpc: {
      async sendTransaction() { failSendCalls++; throw new Error('SECRET transport failure'); },
    },
    wallet: walletFake.wallet, journal: makeJournal().journal, registry: makeRegistry(),
    clock: { now: () => now++ }, margins: MARGINS, walletChain: 'solana:localnet',
    random: n => sha(enc.encode(`sep2-${ids++}`)).slice(0, n), timeoutMs: 2000,
  });
  const trade2 = ok(client2.bind(bindingOf(terms2), terms2));
  const seller2 = ok(await client2.connect(trade2, 'seller'));
  const unknownSub = ok(await client2.release(trade2, seller2));
  assert.equal(unknownSub.state, 'unknown');
  assert.equal(failSendCalls, 1, 'failing sendRpc must not be retried');
  assert.equal(failReadSend, 0, 'readRpc must not be used as send fallback');
});

test('item-3: createSolanaEscrowClient requires distinct rpc and sendRpc ports', () => {
  const terms = makeTerms('native', { seller: SELLER.address, buyer: BUYER.address });
  const cluster = makeCluster(terms);
  const shared = { request: cluster.rpc.request, sendTransaction: async () => '1'.repeat(88) };
  const base = {
    wallet: makeWallet([SELLER, BUYER]).wallet, journal: makeJournal().journal, registry: makeRegistry(),
    clock: { now: () => 1000 }, margins: MARGINS, walletChain: 'solana:localnet',
  };
  assert.throws(() => createSolanaEscrowClient({ ...base, rpc: cluster.rpc }), e => e?.code === 'INVALID_INPUT');
  assert.throws(() => createSolanaEscrowClient({ ...base, rpc: shared, sendRpc: shared }),
    e => e?.code === 'INVALID_INPUT');
  const inaccessible = { get sendTransaction() { throw Error('private transport details'); } };
  for (const invalidSendRpc of [{}, { sendTransaction: null }, { sendTransaction: 'not-a-function' }, inaccessible]) {
    assert.throws(() => createSolanaEscrowClient({ ...base, rpc: cluster.rpc, sendRpc: invalidSendRpc }),
      e => e?.code === 'INVALID_INPUT');
  }
});

test('direct actions refuse a wallet session from a different or retired client', async t => {
  const other = setupClient(), env = setupClient('native', { journal: { profileId: 'b'.repeat(32) } });
  t.after(() => env.client.dispose());
  const foreign = await connected(other, 'seller');
  other.client.dispose();
  for (const action of ['release', 'fund', 'refund', 'payout']) {
    error(await env.client[action](env.trade, foreign), 'UNAUTHORIZED');
  }
  const current = await connected(env, 'seller');
  env.journalFake.setProfile('c'.repeat(32));
  error(await env.client.release(env.trade, current), 'LOCKED');
  for (const instance of [other, env]) {
    assert.equal(instance.cluster.calls.length, 0);
    assert.equal(instance.walletFake.calls.sign.length, 0);
    assert.equal(instance.cluster.sendCalls.length, 0);
    assert.equal(instance.journalFake.writes.length, 0);
  }
});

test('a direct submission loses authorization if the profile changes during its read', async t => {
  const env = setupClient();
  t.after(() => env.client.dispose());
  const current = await connected(env, 'seller');
  env.cluster.handle = () => { env.journalFake.setProfile('b'.repeat(32)); };
  error(await env.client.release(env.trade, current), 'LOCKED');
  assert.equal(env.walletFake.calls.sign.length, 0);
  assert.equal(env.cluster.sendCalls.length, 0);
  assert.equal(env.journalFake.writes.length, 0);
});

test('legacy signed cancellations stay reserved until signature reconciliation', async t => {
  for (const landed of [true, false]) {
    const env = makeSignedEnv(), seller = await connected(env, 'seller');
    t.after(() => env.client.dispose());
    error(await env.client.release(env.trade, seller), 'CONFLICT');
    const legacy = onlyRecord(env);
    legacy.state = 'cancelled';
    env.journalFake.hooks.before = undefined;
    const writes = env.journalFake.writes.length;
    assert.equal(ok(await env.client.recover(env.trade))[0].state, 'cancelled');
    assert.equal(env.journalFake.writes.length, writes);
    assert.ok(env.cluster.calls.some(c => c.method === 'getSignatureStatuses'));
    error(await env.client.prepare(env.trade, seller, 'release'), 'CONFLICT');
    if (landed) {
      env.cluster.advance(2); env.cluster.land(legacy.signature); env.cluster.setEscrow({ state: 1 });
      env.cluster.advance(1);
    } else expire(env, legacy);
    const [resolved] = ok(await env.client.reconcile(env.trade));
    assert.equal(resolved.state, landed ? 'finalized' : 'dropped');
    assert.equal(resolved.signature, legacy.signature);
    assert.equal(resolved.sendMarkedAt, null);
    assert.equal(env.cluster.sendCalls.length, 0);
    assert.equal(env.walletFake.calls.sign.length, 1);
  }
});

test('reopening a finalized release rejects older or contradictory observations before further wallet action',
  async t => {
  const first = setupClient(), seller = await connected(first, 'seller');
  t.after(() => first.client.dispose());
  const sent = ok(await first.client.release(first.trade, seller));
  first.cluster.advance(3); first.cluster.land(sent.signature); first.cluster.setEscrow({ state: 1 });
  assert.equal(ok(await first.client.reconcile(first.trade))[0].state, 'finalized');
  for (const delta of [1, 6]) {
    const next = setupClient('native', { journal: { store: first.journalFake.backup() }, seed: 'next' });
    t.after(() => next.client.dispose());
    next.cluster.advance(delta);
    const current = await connected(next, 'seller');
    ok(await next.client.recover(next.trade));
    error(await next.client.read(next.trade), 'INTEGRITY_FAILURE');
    error(await next.client.prepare(next.trade, current, 'release'), 'INTEGRITY_FAILURE');
    error(await next.client.release(next.trade, current), 'INTEGRITY_FAILURE');
    assert.equal(next.walletFake.calls.sign.length, 0);
    assert.equal(next.cluster.sendCalls.length, 0);
    assert.equal(next.journalFake.writes.length, 0);
    next.cluster.setEscrow({ state: 1 });
    if (delta < 3) {
      error(await next.client.prepare(next.trade, current, 'payout'), 'INTEGRITY_FAILURE');
      next.cluster.advance(4);
    }
    const payout = ok(await next.client.prepare(next.trade, current, 'payout'));
    assert.equal(payout.action, 'payout');
  }
});

test('a later signature observation in one reconciliation cannot contradict an earlier finalized decision', async t => {
  const env = setupClient(), other = setupClient('native', { seed: 'other' });
  t.after(() => { env.client.dispose(); other.client.dispose(); });
  ok(await env.client.release(env.trade, await connected(env, 'seller')));
  other.cluster.advance(2, 3601);
  ok(await other.client.refund(other.trade, await connected(other, 'seller')));
  const release = onlyRecord(env), refund = onlyRecord(other);
  release.state = 'cancelled'; release.sendMarkedAt = null;
  const journal = env.journalFake.journal;
  ok(await journal.write(env.binding, ok(await journal.read(env.binding)).revision,
    { ...refund, state: 'cancelled', sendMarkedAt: null }));
  env.cluster.advance(3, 3602);
  env.cluster.land(release.signature); env.cluster.land(refund.signature);
  env.cluster.handle = input => {
    if (input.method !== 'getSignatureStatuses') return;
    env.cluster.advance(1);
    env.cluster.setEscrow({ state: input.params[0][0] === release.signature ? 1 : 2 });
  };
  error(await env.client.reconcile(env.trade), 'INTEGRITY_FAILURE');
  const records = env.journalFake.records(env.binding);
  assert.equal(records.filter(r => r.state === 'finalized').length, 1);
  assert.equal(records.filter(r => r.state === 'cancelled').length, 1);
  assert.equal(env.cluster.sendCalls.length, 1);
});
