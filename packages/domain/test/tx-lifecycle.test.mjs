import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EncryptedVaultService } from '../../storage/src/vault-service.ts';
import { createLifecycleJournal } from '../src/intent-journal.ts';
import { createReadRetrier } from '../src/read-retry.ts';
import { createEvmTxLifecycle, evmFinalityPolicy } from '../src/tx-lifecycle.ts';

// ---------- simulated durable store (same shape as the G02 IndexedDB adapter) ----------
const clone = value => structuredClone(value), pass = 'lifecycle fixture passphrase';
class Store {
  rows = new Map(); listeners = new Set(); writes = 0; failure;
  async get(id) { return clone(this.rows.get(id)); }
  async add(row) { this.rows.set(row.profileId, clone(row)); this.writes++; }
  async compareAndSwap(expected, next, options) {
    options?.assertCurrent?.();
    if (JSON.stringify(this.rows.get(expected.profileId)) !== JSON.stringify(expected)) { const { VaultStorageError } = await import('../../storage/src/idb-vault-store.ts'); throw new VaultStorageError('CONFLICT'); }
    if (this.failure) { const { VaultStorageError } = await import('../../storage/src/idb-vault-store.ts'); throw new VaultStorageError(this.failure); }
    this.rows.set(next.profileId, clone(next)); this.writes++;
  }
  subscribeInvalidation(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
}

// ---------- fake chain ----------
const h = label => `0x${createHash('sha256').update(String(label)).digest('hex')}`;
const ESCROW = `0x${'ee'.repeat(20)}`, ACCOUNT = `0x${'a1'.repeat(20)}`, OTHER = `0x${'b2'.repeat(20)}`;
const FUND = '0xf00d', REVERTS = '0xdead', NOOP = '0x00';
const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-local-v1', tradeId: 'ab'.repeat(32) };
const ok = value => ({ ok: true, value });
class FakeChain {
  chainId = '31337'; blocks = [{ number: 0, hash: h('b0') }]; escrow = ['absent']; finalized = 0; nonces = new Map(); txs = new Map(); pool = []; fork = 0; seq = 0; fail = new Map(); reads = 0;
  latest() { return this.blocks.at(-1); }
  nonce(account) { return this.nonces.get(account) ?? 0; }
  broadcast(tx) { const hash = h(`tx-${++this.seq}`); this.txs.set(hash, { gas: 1, ...tx, hash, block: null, status: null }); this.pool.push(hash); return hash; }
  mine(count = 1) {
    for (let i = 0; i < count; i++) {
      const number = this.blocks.length; let state = this.escrow.at(-1);
      const ordered = this.pool.map(hash => this.txs.get(hash)).sort((a, b) => a.nonce - b.nonce || b.gas - a.gas);
      for (const tx of ordered) {
        if (tx.block !== null || tx.nonce !== this.nonce(tx.from)) continue;
        tx.block = number; this.nonces.set(tx.from, tx.nonce + 1);
        if (tx.input === REVERTS || (tx.input === FUND && state !== 'absent')) tx.status = 'reverted';
        else { tx.status = 'success'; if (tx.input === FUND && tx.to === ESCROW) state = 'funded'; }
      }
      for (const hash of [...this.pool]) {
        const tx = this.txs.get(hash);
        if (tx.block !== null) this.pool.splice(this.pool.indexOf(hash), 1);
        else if (tx.nonce < this.nonce(tx.from)) { this.pool.splice(this.pool.indexOf(hash), 1); this.txs.delete(hash); } // same-nonce loser is gone
      }
      this.blocks.push({ number, hash: h(`b${number}-${this.fork}`) }); this.escrow.push(state);
    }
  }
  /** Removes the last `depth` blocks; their transactions return to the pool and the nonces roll back. */
  reorg(depth) {
    this.fork++;
    const cut = this.blocks.length - depth;
    for (const tx of this.txs.values()) if (tx.block !== null && tx.block >= cut) { tx.block = null; tx.status = null; this.pool.push(tx.hash); this.nonces.set(tx.from, Math.min(this.nonce(tx.from), tx.nonce)); }
    this.blocks.length = cut; this.escrow.length = cut; this.finalized = Math.min(this.finalized, cut - 1);
  }
  drop(hash) { this.pool = this.pool.filter(entry => entry !== hash); this.txs.delete(hash); }
  #call(method, value) {
    this.reads++;
    const remaining = this.fail.get(method) ?? 0;
    if (remaining > 0) { this.fail.set(method, remaining - 1); return { ok: false, error: { code: 'UNAVAILABLE' } }; }
    return ok(value());
  }
  reader() {
    const view = tx => tx && Object.freeze({ hash: tx.hash, from: tx.from, to: tx.to, nonce: String(tx.nonce), input: tx.input, value: tx.value, blockNumber: tx.block === null ? null : String(tx.block) });
    return {
      chainId: async () => this.#call('chainId', () => this.chainId),
      head: async tag => this.#call('head', () => { const block = tag === 'latest' ? this.latest() : this.blocks[this.finalized]; return block ? { number: String(block.number), hash: block.hash } : null; }),
      blockHashAt: async number => this.#call('blockHashAt', () => this.blocks[Number(number)]?.hash ?? null),
      transactionCount: async (account, at) => this.#call('transactionCount', () => {
        let count = this.nonce(account);
        if (typeof at === 'object') {
          const block = this.blocks.find(entry => entry.hash === at.blockHash);
          assert.ok(block, 'the anchored block is canonical');
          return String(count - [...this.txs.values()].filter(tx => tx.from === account && tx.block !== null && tx.block > block.number).length);
        }
        if (at === 'pending') while ([...this.txs.values()].some(tx => tx.block === null && tx.from === account && tx.nonce === count)) count++;
        return String(count);
      }),
      transaction: async hash => this.#call('transaction', () => view(this.txs.get(hash)) ?? null),
      receipt: async hash => this.#call('receipt', () => { const tx = this.txs.get(hash); return tx?.block == null ? null : { transactionHash: hash, blockNumber: String(tx.block), blockHash: this.staleReceiptHash ?? this.blocks[tx.block].hash, status: tx.status }; }),
      escrowState: async (_binding, number) => this.#call('escrowState', () => this.escrow[Number(number)]),
      escrowObservation: async (target, request) => this.#call('escrowObservation', () => ({ binding: target, generation: request.generation, requestSequence: request.requestSequence,
        anchor: { height: String(this.latest().number), hash: this.latest().hash }, state: this.escrow.at(-1), finality: 'pending', observedAt: 1000 })),
    };
  }
}
/** EIP-1193 fake wallet that broadcasts into the fake chain. `onSend` overrides the send behavior per test. */
function fakeWallet(chain) {
  const wallet = {
    account: ACCOUNT, chainHex: '0x7a69', sends: 0, params: [], onSend: undefined,
    request: async ({ method, params }) => {
      if (method === 'eth_accounts') return [wallet.account];
      if (method === 'eth_chainId') return wallet.chainHex;
      if (method === 'eth_sendTransaction') {
        wallet.sends++; wallet.params.push(params[0]);
        const p = params[0], tx = { from: p.from, to: p.to, input: p.data, value: BigInt(p.value).toString(), nonce: Number(BigInt(p.nonce)) };
        return wallet.onSend ? wallet.onSend(tx) : chain.broadcast(tx);
      }
      throw Object.assign(new Error('unsupported'), { code: 4200 });
    },
  };
  return wallet;
}

const retry = createReadRetrier({ now: () => performance.now(), random: () => 0, schedule(callback, delay) { const timer = setTimeout(callback, delay); return () => clearTimeout(timer); } });
const policy = evmFinalityPolicy({ chain: 'evm', finality: { kind: 'evm-finalized-tag' } }, 2, 5);
const val = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const err = (result, code) => { assert.equal(result.ok, false, JSON.stringify(result)); assert.equal(result.error.code, code); return result.error; };
const fund = (over = {}) => ({ binding, action: 'fund', expectedEscrowState: 'absent', call: { to: ESCROW, data: FUND, value: '1000' }, ...over });

async function setup() {
  const store = new Store(), vault = new EncryptedVaultService(store, crypto, { lifecycle: false }), session = val(await vault.create(pass));
  const chain = new FakeChain(), wallet = fakeWallet(chain), env = { store, vault, session, chain, wallet };
  await start(env);
  return env;
}
/** A fresh process: new journal and lifecycle over the same durable store; nothing in memory survives. */
async function start(env) {
  env.life?.dispose(); env.journal?.dispose();
  env.journal = createLifecycleJournal({ vault: env.vault, session: env.session, validateCanonical: () => ({ ok: true, value: undefined }) });
  env.life = createEvmTxLifecycle({ journal: env.journal, reader: env.chain.reader(), wallet: env.wallet.request, policy, retry });
  await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 1 });
}
const stored = async (env, intentId) => val(await env.journal.list()).find(intent => intent.intentId === intentId);
const outcome = async (env, intentId) => val(await env.life.reconcile(intentId));
const close = env => { env.life.dispose(); env.journal.dispose(); env.vault.dispose(); };
const never = () => new Promise(() => {});

// A lost wallet reply leaves a durable marker and no hash. Reopen the journal with a reader
// exposing the full inclusion fields returned by the native adapter. Recovery has no wallet.
async function lostApproval(t) {
  const env = await setup();
  t.after(() => close(env));
  const data = '0x095ea7b3' + ESCROW.slice(2).padStart(64, '0') + '1'.padStart(64, '0');
  const prepared = val(await env.life.prepare(fund({ action: 'approve', call: { to: OTHER, data, value: '0' } })));
  const { intentId } = prepared;
  let hash;
  env.wallet.onSend = async tx => {
    hash = env.chain.broadcast(tx);
    await env.life.walletChanged(null);
    throw Error('reply invalidated');
  };
  err(await env.life.submit(prepared), 'BROADCAST_UNKNOWN');
  err(await env.life.recoverApproval(intentId, hash), 'LOCKED');
  env.life.dispose(); env.journal.dispose();
  env.canonical = true;
  env.journal = createLifecycleJournal({ vault: env.vault, session: env.session,
    validateCanonical: () => env.canonical ? ok(undefined) : { ok: false, error: { code: 'INTEGRITY_FAILURE' } } });
  const native = env.chain.reader();
  const reader = {
    ...native,
    async receipt(hash) {
      const body = val(await native.receipt(hash)), tx = env.chain.txs.get(hash);
      return ok(body && { ...body, from: tx.from, to: tx.to, transactionIndex: '0' });
    },
    async transaction(hash) {
      const tx = val(await native.transaction(hash));
      return ok(tx?.blockNumber == null ? tx : { ...tx, blockHash: env.chain.blocks[Number(tx.blockNumber)].hash, transactionIndex: '0' });
    },
  };
  const journal = { ...env.journal };
  let calls = 0;
  env.life = createEvmTxLifecycle({ journal, reader, policy, retry, wallet: async () => { calls++; throw Error('wallet unavailable'); } });
  await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 2 });
  t.after(() => { assert.equal(calls, 0); assert.equal(env.wallet.sends, 1); });
  const original = await stored(env, intentId);
  assert.equal(original.state, 'broadcast-unknown'); assert.equal(original.submission.hash, null);
  assert.notEqual(original.sendMarkedAt, null);
  return { env, hash, intentId, original, reader, journal, writes: env.store.writes,
    recover: signal => env.life.recoverApproval(intentId, hash, signal) };
}

test('approval recovery verifies an exact finalized transaction once after wallet invalidation and restart', async t => {
  const { env, hash, intentId, original, recover, writes } = await lostApproval(t);
  for (const malformed of [hash.toUpperCase(), hash + '\n', hash.slice(1), null]) {
    err(await env.life.recoverApproval(intentId, malformed), 'INVALID_INPUT');
  }
  err(await recover(), 'INTEGRITY_FAILURE'); // still pending
  env.chain.mine(2);
  err(await recover(), 'INTEGRITY_FAILURE'); // not finalized
  env.chain.finalized = 1;
  err(await env.life.recoverApproval(intentId, h('unrelated')), 'INTEGRITY_FAILURE');
  assert.deepEqual(await stored(env, intentId), original); assert.equal(env.store.writes, writes);
  env.chain.mine(); env.chain.escrow[3] = 'funded'; // later escrow activity cannot prove or disprove the approval
  const result = val(await recover());
  assert.equal(result.outcome, 'finalized'); assert.equal(result.evidence, 'receipt'); assert.equal(result.escrowState, 'funded');
  assert.equal(result.intent.state, 'finalized'); assert.equal(result.intent.submission.hash, hash);
  assert.equal(result.intent.sendMarkedAt, original.sendMarkedAt); assert.equal(env.journal.isTerminalVerified(intentId), true);
  assert.deepEqual(await stored(env, intentId), result.intent);
  err(await recover(), 'INVALID_INPUT');
  assert.equal(env.store.writes, writes + 1);
});

test('approval recovery requires both finality and the existing depth before recording a proven revert', async t => {
  const { env, hash, intentId, original, recover, writes } = await lostApproval(t);
  env.chain.mine(); env.chain.finalized = 1; env.chain.txs.get(hash).status = 'reverted';
  err(await recover(), 'UNAVAILABLE');
  assert.equal(env.store.writes, writes);
  env.chain.mine();
  const result = val(await recover());
  assert.equal(result.outcome, 'reverted'); assert.equal(result.intent.state, 'failed');
  assert.equal(result.intent.sendMarkedAt, original.sendMarkedAt); assert.equal(result.intent.submission.hash, hash);
  assert.equal(env.journal.isTerminalVerified(intentId), true); assert.equal(env.store.writes, writes + 1);
});

test('approval recovery refuses missing or inconsistent native evidence without learning a hash', async t => {
  const { env, reader, recover, intentId, original, writes } = await lostApproval(t);
  env.chain.mine(3); env.chain.finalized = 2;
  const native = { ...reader };
  for (const [method, fields] of [
    ['receipt', { from: OTHER, to: ESCROW, transactionHash: h('wrong'), blockHash: h('fork'), blockNumber: '2', status: 'unknown', transactionIndex: '1' }],
    ['transaction', { hash: h('wrong'), from: OTHER, to: ESCROW, input: NOOP, value: '1', nonce: '1', blockNumber: null, blockHash: h('fork'), transactionIndex: '1' }],
  ]) {
    reader[method] = async () => ok(null);
    err(await recover(), 'INTEGRITY_FAILURE');
    for (const [field, changed] of Object.entries(fields)) {
      for (const omit of [true, false]) {
        reader[method] = async hash => {
          const view = { ...val(await native[method](hash)) };
          if (omit) delete view[field]; else view[field] = changed;
          return ok(view);
        };
        err(await recover(), 'INTEGRITY_FAILURE');
      }
    }
    reader[method] = native[method];
  }
  for (const overrides of [
    { transactionCount: async () => ok('0') },
    { blockHashAt: async number => number === '1' ? ok(h('fork')) : native.blockHashAt(number) },
    { blockHashAt: async number => number === '2' ? ok(null) : native.blockHashAt(number) },
    { blockHashAt: async number => number === '3' ? ok(h('moved')) : native.blockHashAt(number) },
    { escrowObservation: async (...args) => ok({ ...val(await native.escrowObservation(...args)), state: 'funded' }) },
  ]) {
    Object.assign(reader, overrides);
    err(await recover(), 'INTEGRITY_FAILURE');
    Object.assign(reader, native);
  }
  assert.equal(env.store.writes, writes); assert.deepEqual(await stored(env, intentId), original);
  assert.equal(env.journal.isTerminalVerified(intentId), false);
});

test('approval recovery checks eligibility, distinct native nonce ownership across aliases, and canonical validation', async t => {
  const { env, journal, hash, original, recover, writes } = await lostApproval(t);
  env.chain.mine(2); env.chain.finalized = 1;
  const request = changes => JSON.stringify({ ...JSON.parse(original.preparedRequest), ...changes });
  const submission = changes => ({ ...original.submission, ...changes });
  for (const change of [
    { version: 1 }, { sendMarkedAt: null }, { action: 'fund' }, { state: 'reorged' }, { expectedEscrowState: 'funded' },
    { submission: submission({ hash: h('known') }) }, { submission: submission({ nonce: null }) },
    { submission: submission({ nonce: '1' }) }, { preparedRequest: request({ value: '1' }) }, { preparedRequest: request({ preparedAtBlock: '1' }) },
  ]) {
    journal.list = async () => ok([{ ...original, ...change }]);
    assert.equal((await recover()).ok, false);
  }
  const alias = { ...original, intentId: 'cd'.repeat(32), binding: { ...binding, networkId: 'other-alias' } };
  for (const change of [
    {}, { preparedRequest: 'invalid' }, { submission: submission({ nonce: '1' }) }, { submission: submission({ nonce: null }) },
    { preparedRequest: request({ nonce: '1' }) }, { account: OTHER }, { preparedRequest: request({ from: OTHER }) },
    { preparedRequest: request({ nonce: '1' }), submission: submission({ nonce: '1', hash }) },
    { sendMarkedAt: null, state: 'failed', originProfileId: 'other' },
  ]) {
    journal.list = async () => ok([original, { ...alias, ...change }]);
    err(await recover(), 'INTEGRITY_FAILURE');
  }
  journal.list = env.journal.list;
  env.canonical = false;
  assert.equal((await recover()).ok, false);
  assert.equal(env.store.writes, writes);
  env.canonical = true;
  journal.list = async () => ok([original,
    { ...alias, sendMarkedAt: null, state: 'failed' },
    { ...alias, intentId: 'de'.repeat(32), preparedRequest: request({ chainId: '1' }), submission: submission({ nonce: null }) },
    { ...alias, intentId: 'ef'.repeat(32), account: OTHER, preparedRequest: request({ from: OTHER }) },
  ]);
  assert.equal(val(await recover()).intent.submission.hash, hash);
  assert.equal(env.store.writes, writes + 1);
});

test('approval recovery fences session, generation, cancellation, disposal and concurrent journal changes', async t => {
  const { env, reader, journal, recover, writes } = await lostApproval(t);
  env.chain.mine(2); env.chain.finalized = 1;
  const connect = (generation, account = ACCOUNT, chainId = '31337') => env.life.walletChanged({ account, chainId, generation });
  await connect(3, OTHER); err(await recover(), 'UNAUTHORIZED');
  await connect(4, ACCOUNT, '1'); err(await recover(), 'WRONG_CHAIN');
  await connect(5);
  const native = { ...reader };
  reader.chainId = async () => ok('1'); err(await recover(), 'WRONG_CHAIN');
  reader.chainId = native.chainId;
  const cancel = new AbortController();
  reader.transaction = async hash => { cancel.abort(); return native.transaction(hash); };
  err(await recover(cancel.signal), 'CANCELLED');
  reader.transaction = async hash => { await connect(6); return native.transaction(hash); };
  err(await recover(), 'CANCELLED');
  reader.transaction = async hash => {
    journal.currentRevision = () => env.journal.currentRevision() + 1;
    return native.transaction(hash);
  };
  err(await recover(), 'CONFLICT');
  journal.currentRevision = env.journal.currentRevision;
  reader.transaction = async hash => { env.life.dispose(); return native.transaction(hash); };
  assert.equal((await recover()).ok, false); err(await recover(), 'LOCKED');
  assert.equal(env.store.writes, writes);
});

test('unknown-broadcast reconciliation keeps the finalized hash when asking for its escrow effect', async () => {
  const env=await setup();
  try {
    env.chain.mine(2);env.chain.finalized=1;
    const prepared=val(await env.life.prepare(fund()));
    env.wallet.onSend=tx=>{env.chain.broadcast(tx);throw Error('lost broadcast result');};
    err(await env.life.submit(prepared),'BROADCAST_UNKNOWN');env.chain.mine(2);
    env.life.dispose();
    const reader=env.chain.reader(),readState=reader.escrowState;
    reader.escrowState=async(target,number,signal,expectedHash)=>{
      // A height-only lookup can select the funded fork. The finalized header actually precedes
      // funding; an anchor-aware read must retain that hash and observe the original absent state.
      if(number==='1'&&expectedHash===undefined)return ok('funded');
      if(number==='1')assert.equal(expectedHash,env.chain.blocks[1].hash);
      return readState(target,number,signal,expectedHash);
    };
    env.life=createEvmTxLifecycle({journal:env.journal,reader,wallet:env.wallet.request,policy,retry});
    await env.life.walletChanged({account:ACCOUNT,chainId:'31337',generation:1});
    const result=await outcome(env,prepared.intentId);
    assert.equal(result.outcome,'confirmed','fork-only funding must not receive finalized authority');
    assert.equal(result.intent.state,'confirmed');assert.equal(env.wallet.sends,1);
  }finally{close(env);}
});

test('happy path: reserve, send-started before the wallet, one send, hash recorded, confirmations then finalized', async () => {
  const env = await setup(), prepared = val(await env.life.prepare(fund()));
  assert.equal((await stored(env, prepared.intentId)).state, 'prepared');
  assert.deepEqual(prepared.request, { v: 1, chainId: '31337', from: ACCOUNT, to: ESCROW, data: FUND, value: '1000', nonce: '0', preparedAtBlock: '0' });
  let stateAtSend;
  env.wallet.onSend = async tx => { stateAtSend = (await stored(env, prepared.intentId)).state; return env.chain.broadcast(tx); };
  const sent = val(await env.life.submit(prepared));
  assert.equal(stateAtSend, 'broadcast-unknown', 'send-started is durable before the wallet is invoked');
  assert.equal(env.wallet.sends, 1);
  assert.deepEqual(env.wallet.params[0], { from: ACCOUNT, to: ESCROW, data: FUND, value: '0x3e8', nonce: '0x0', chainId: '0x7a69' });
  assert.equal(sent.intent.state, 'pending'); assert.equal((await stored(env, prepared.intentId)).submission.hash, sent.hash);
  let result = await outcome(env, prepared.intentId);
  assert.equal(result.outcome, 'pending'); assert.equal(result.intent.state, 'pending');
  env.chain.mine();
  result = await outcome(env, prepared.intentId);
  assert.deepEqual([result.outcome, result.evidence, result.intent.state], ['pending', 'receipt', 'pending'], 'one block is below the two-confirmation policy');
  env.chain.mine();
  result = await outcome(env, prepared.intentId);
  assert.deepEqual([result.outcome, result.intent.state, result.escrowState], ['confirmed', 'confirmed', 'funded']);
  env.chain.finalized = 1;
  result = await outcome(env, prepared.intentId);
  assert.deepEqual([result.outcome, result.intent.state], ['finalized', 'finalized']);
  assert.equal(env.wallet.sends, 1, 'reconciliation never resends');
  close(env);
});

test('duplicate submit: concurrent, sequential and after restart make exactly one wallet send', async () => {
  const env = await setup(), prepared = val(await env.life.prepare(fund()));
  const results = await Promise.all([env.life.submit(prepared), env.life.submit(prepared)]);
  assert.equal(results.filter(result => result.ok).length, 1);
  err(results.find(result => !result.ok), 'CONFLICT');
  err(await env.life.submit(prepared), 'CONFLICT');
  err(await env.journal.markSending(prepared.intentId), 'CONFLICT');
  await start(env);
  err(await env.life.submit(prepared), 'CONFLICT');
  err(await env.life.submit({ ...prepared, generation: 1 }), 'CONFLICT');
  err(await env.life.prepare(fund()), 'CONFLICT', 'the unresolved intent blocks a fresh reservation');
  assert.equal(env.wallet.sends, 1);
  close(env);
});

test('crash before approval send marker: same-profile restart cancels the provably unsent approval', async () => {
  const env = await setup(), prepared = val(await env.life.prepare(fund({action:'approve',call:{to:ESCROW,data:NOOP,value:'0'}})));
  await start(env);
  const recovered = val(await env.life.recover());
  assert.deepEqual(recovered, []);
  assert.equal((await stored(env, prepared.intentId)).state, 'failed');
  assert.equal((await outcome(env, prepared.intentId)).outcome, 'reverted');
  const fresh = val(await env.life.prepare(fund()));
  assert.equal(fresh.request.nonce, '0');
  val(await env.life.submit(fresh)); assert.equal(env.wallet.sends, 1);
  close(env);
});

test('external cancellation after the durable send marker prevents the wallet call and preserves unknown recovery', async () => {
  const env = await setup(), controller = new AbortController();
  env.life.dispose();
  const journal = Object.freeze({ ...env.journal, async markSending(...args) {
    const result = await env.journal.markSending(...args);
    assert.equal(result.ok, true);
    controller.abort();
    return result;
  } });
  env.life = createEvmTxLifecycle({ journal, reader: env.chain.reader(), wallet: env.wallet.request, policy, retry });
  try {
    await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 1 });
    const prepared = val(await env.life.prepare(fund()));
    err(await env.life.submit(prepared, controller.signal), 'BROADCAST_UNKNOWN');
    assert.equal(env.wallet.sends, 0);
    const record = await stored(env, prepared.intentId);
    assert.equal(record.state, 'broadcast-unknown'); assert.equal(record.submission.hash, null);
    assert.equal(val(await env.life.recover())[0].intentId, prepared.intentId);
    err(await env.life.submit(prepared), 'CONFLICT'); assert.equal(env.wallet.sends, 0);
  } finally { close(env); }
});

test('crash after send-started, before the wallet broadcast: pending until expiry, then dropped; re-prepare needs an explicit same-nonce successor', async () => {
  const env = await setup(), prepared = val(await env.life.prepare(fund()));
  const reachedWallet = Promise.withResolvers();
  env.wallet.onSend = () => { reachedWallet.resolve(); return never(); }; // dies inside wallet; nothing reached chain
  const submission = env.life.submit(prepared);
  await Promise.race([reachedWallet.promise, submission.then(result => assert.fail(`wallet was not reached: ${JSON.stringify(result)}`))]);
  await start(env);
  const recovered = val(await env.life.recover());
  assert.deepEqual(recovered.map(intent => intent.state), ['broadcast-unknown']);
  let result = await outcome(env, prepared.intentId);
  assert.deepEqual([result.outcome, result.intent.state], ['pending', 'broadcast-unknown'], 'a null receipt and an unused nonce are not yet proof of dropping');
  env.chain.mine(4);
  assert.equal((await outcome(env, prepared.intentId)).outcome, 'pending');
  env.chain.mine(1);
  result = await outcome(env, prepared.intentId);
  assert.deepEqual([result.outcome, result.intent.state], ['dropped', 'expired']);
  err(await env.life.prepare(fund()), 'CONFLICT', 'a dropped intent is not silently replaced');
  err(await env.life.prepare(fund({ binding: {...binding,tradeId:'cd'.repeat(32)} })), 'CONFLICT', 'a dropped nonce cannot be silently reused by a different trade');
  env.wallet.onSend = undefined;
  const successor = val(await env.life.prepare(fund({ supersedes: prepared.intentId })));
  assert.equal(successor.request.nonce, prepared.request.nonce, 'successor reuses the dropped nonce');
  assert.equal((await stored(env, successor.intentId)).replacementOf, prepared.intentId);
  err(await env.life.prepare(fund({ supersedes: prepared.intentId })), 'CONFLICT', 'only one successor');
  val(await env.life.submit(successor)); env.chain.mine(2);
  assert.equal((await outcome(env, successor.intentId)).outcome, 'confirmed');
  assert.equal(env.wallet.sends, 2);
  close(env);
});

test('crash during the wallet call after broadcast (hash never returned): reconcile resolves confirmed from nonce and escrow effect', async () => {
  const env = await setup(), prepared = val(await env.life.prepare(fund()));
  const broadcast = Promise.withResolvers();
  env.wallet.onSend = tx => { env.chain.broadcast(tx); broadcast.resolve(); return never(); };
  const submission = env.life.submit(prepared);
  await Promise.race([broadcast.promise, submission.then(result => assert.fail(`broadcast was not reached: ${JSON.stringify(result)}`))]);
  await start(env);
  assert.equal((await outcome(env, prepared.intentId)).outcome, 'pending');
  env.chain.mine();
  let result = await outcome(env, prepared.intentId);
  assert.deepEqual([result.outcome, result.intent.state], ['pending', 'broadcast-unknown'], 'effect visible but below confirmation depth');
  env.chain.mine();
  result = await outcome(env, prepared.intentId);
  assert.deepEqual([result.outcome, result.evidence, result.intent.state, result.intent.submission.hash], ['confirmed', 'escrow-effect', 'confirmed', null]);
  env.chain.finalized = 2;
  assert.equal((await outcome(env, prepared.intentId)).intent.state, 'finalized');
  env.chain.reorg(2);
  result = await outcome(env, prepared.intentId);
  assert.deepEqual([result.outcome, result.intent.state], ['reorged', 'reorged'], 'an effect-only confirmation also unlatches when the nonce becomes unused');
  assert.equal(env.wallet.sends, 1);
  close(env);
});

test('crash after the hash returned but before it was persisted: BROADCAST_UNKNOWN, then confirmed by reconciliation', async () => {
  const env = await setup(), prepared = val(await env.life.prepare(fund()));
  env.wallet.onSend = tx => { const hash = env.chain.broadcast(tx); env.store.failure = 'QUOTA_EXCEEDED'; return hash; };
  const failure = err(await env.life.submit(prepared), 'BROADCAST_UNKNOWN');
  assert.equal(failure.action, 'reconcile'); assert.equal(failure.retryable, false);
  env.store.failure = undefined;
  await start(env);
  assert.equal((await stored(env, prepared.intentId)).state, 'broadcast-unknown');
  env.chain.mine(2);
  assert.equal((await outcome(env, prepared.intentId)).outcome, 'confirmed');
  assert.equal(env.wallet.sends, 1);
  close(env);
});

test('crash after the hash was recorded: restart reconciles the receipt to confirmed', async () => {
  const env = await setup(), prepared = val(await env.life.prepare(fund())), sent = val(await env.life.submit(prepared));
  await start(env);
  assert.deepEqual(val(await env.life.recover()).map(intent => intent.submission.hash), [sent.hash]);
  env.chain.mine(3);
  const result = await outcome(env, prepared.intentId);
  assert.deepEqual([result.outcome, result.evidence], ['confirmed', 'receipt']);
  close(env);
});

test('replaced: the recorded nonce was used by a different transaction; a successor must name it', async () => {
  for (const speedUp of [false, true]) {
    const env = await setup(), prepared = val(await env.life.prepare(fund())), sent = val(await env.life.submit(prepared));
    env.chain.broadcast({ from: ACCOUNT, to: speedUp ? ESCROW : OTHER, input: speedUp ? FUND : NOOP, value: speedUp ? '1000' : '0', nonce: 0, gas: 10 });
    env.chain.mine(2);
    const result = await outcome(env, prepared.intentId);
    // Owner decision F1 (2026-12-16, option a): an out-of-journal speed-up that produced this intent's escrow
    // effect is indistinguishable from a provider withholding our receipt, so it stays non-terminal until a
    // journal successor with a canonical receipt explains it.
    assert.deepEqual([result.outcome, result.intent.state, result.intent.submission.hash, result.escrowState],
      speedUp ? ['pending', 'pending', sent.hash, 'funded'] : ['replaced', 'replaced', sent.hash, 'absent']);
    if (!speedUp) {
      err(await env.life.prepare(fund()), 'CONFLICT');
      const successor = val(await env.life.prepare(fund({ supersedes: prepared.intentId })));
      assert.equal(successor.request.nonce, '1');
    }
    assert.equal(env.wallet.sends, 1);
    close(env);
  }
});

test('dropped with a known hash, reverted, and still-pending classifications', async () => {
  const env = await setup(), prepared = val(await env.life.prepare(fund())), sent = val(await env.life.submit(prepared));
  env.chain.mine(10);
  assert.equal((await outcome(env, prepared.intentId)).outcome, 'confirmed');
  close(env);

  const pendingEnv = await setup(), p2 = val(await pendingEnv.life.prepare(fund())), s2 = val(await pendingEnv.life.submit(p2));
  pendingEnv.chain.blocks.push(...Array.from({ length: 6 }, (_, i) => ({ number: i + 1, hash: h(`empty-${i}`) }))); pendingEnv.chain.escrow.push(...Array(6).fill('absent'));
  assert.equal((await outcome(pendingEnv, p2.intentId)).outcome, 'pending', 'still in the pool past expiry: not dropped');
  pendingEnv.chain.drop(s2.hash);
  const dropped = await outcome(pendingEnv, p2.intentId);
  assert.deepEqual([dropped.outcome, dropped.intent.state], ['dropped', 'expired']);
  close(pendingEnv);

  const revertEnv = await setup(), p3 = val(await revertEnv.life.prepare(fund({ call: { to: ESCROW, data: REVERTS, value: '0' } })));
  val(await revertEnv.life.submit(p3)); revertEnv.chain.mine();
  assert.equal((await outcome(revertEnv, p3.intentId)).outcome, 'pending', 'shallow revert is not final');
  revertEnv.chain.mine();
  const reverted = await outcome(revertEnv, p3.intentId);
  assert.deepEqual([reverted.outcome, reverted.intent.state], ['reverted', 'failed']);
  err(await revertEnv.life.prepare(fund()), 'CONFLICT', 'a confirmed reverted label does not release before native finality');
  revertEnv.chain.finalized = 1;
  val(await revertEnv.life.prepare(fund()), 'a natively finalized failed intent releases the reservation');
  close(revertEnv);
  assert.ok(sent.hash);
});

test('reorg: a confirmed receipt that disappears unlatches to reorged, then re-confirms on the new chain', async () => {
  const env = await setup(), prepared = val(await env.life.prepare(fund())), sent = val(await env.life.submit(prepared));
  env.chain.mine(2);
  assert.equal((await outcome(env, prepared.intentId)).intent.state, 'confirmed');
  env.chain.reorg(2);
  let result = await outcome(env, prepared.intentId);
  assert.deepEqual([result.outcome, result.intent.state], ['reorged', 'reorged']);
  err(await env.life.prepare(fund()), 'CONFLICT', 'a reorged intent stays reserved');
  env.chain.mine(1);
  result = await outcome(env, prepared.intentId);
  assert.deepEqual([result.outcome, result.intent.state], ['pending', 'pending']);
  env.chain.mine(2);
  result = await outcome(env, prepared.intentId);
  assert.deepEqual([result.outcome, result.intent.state, result.intent.submission.hash], ['confirmed', 'confirmed', sent.hash]);
  // Receipt still present but its block hash no longer canonical at that height: unlatched as well.
  env.chain.staleReceiptHash = h('forked');
  assert.equal((await outcome(env, prepared.intentId)).intent.state, 'reorged');
  env.chain.staleReceiptHash = undefined;
  assert.equal((await outcome(env, prepared.intentId)).intent.state, 'confirmed');
  assert.equal(env.wallet.sends, 1);
  close(env);
});

test('account or chain change cancels un-sent intents and invalidates prepare results', async () => {
  const env = await setup(), prepared = val(await env.life.prepare(fund()));
  await env.life.walletChanged({ account: OTHER, chainId: '31337', generation: 2 });
  assert.equal((await stored(env, prepared.intentId)).state, 'failed');
  err(await env.life.submit(prepared), 'CONFLICT');
  assert.equal(env.wallet.sends, 0);

  // A change while prepare is reading cancels its reservation too.
  await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 3 });
  const reader = env.chain.reader(), slow = env.chain.reader;
  let release; const gate = new Promise(resolve => { release = resolve; });
  env.chain.reader = () => ({ ...reader, head: async (...args) => { await gate; return reader.head(...args); } });
  await start(env); await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 3 });
  const pending = env.life.prepare(fund());
  await new Promise(resolve => setTimeout(resolve, 20));
  await env.life.walletChanged(null);
  release();
  err(await pending, 'CANCELLED');
  env.chain.reader = slow;
  await start(env);
  assert.equal(val(await env.journal.list()).filter(intent => intent.state === 'prepared').length, 0);

  // The wallet itself moved without an adapter event: preflight refuses before the marker.
  err(await env.life.prepare(fund()), 'CONFLICT', 'restored failed labels have no live never-sent proof');
  env.chain.mine(5);
  assert.equal((await outcome(env, prepared.intentId)).outcome, 'dropped');
  const second = val(await env.life.prepare(fund({ supersedes: prepared.intentId })));
  env.wallet.account = OTHER;
  err(await env.life.submit(second), 'LOCKED');
  assert.equal((await stored(env, second.intentId)).state, 'failed');
  env.wallet.account = ACCOUNT;
  await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 4 });
  const third = val(await env.life.prepare(fund()));
  env.wallet.chainHex = '0x1';
  err(await env.life.submit(third), 'WRONG_CHAIN');
  assert.equal((await stored(env, third.intentId)).state, 'failed');
  assert.equal(env.wallet.sends, 0);
  env.chain.chainId = '1';
  await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 5 });
  err(await env.life.prepare(fund()), 'WRONG_CHAIN');
  close(env);
});

test('4001 after the send marker cannot authorize a fresh attempt, including after restart', async () => {
  for (const broadcast of [true, false]) {
    const env = await setup();
    try {
      const prepared = val(await env.life.prepare(fund()));
      env.wallet.onSend = tx => {
        if (broadcast) env.chain.broadcast(tx);
        throw Object.assign(new Error('SECRET wallet response https://wallet.invalid'), { code: 4001 });
      };
      const submitted = await env.life.submit(prepared);
      // A wallet may broadcast and then report 4001. Its response cannot release the reservation.
      err(await env.life.prepare(fund()), 'CONFLICT');
      const failure = err(submitted, 'BROADCAST_UNKNOWN');
      assert.equal(failure.action, 'reconcile'); assert.equal(failure.retryable, false);
      assert.doesNotMatch(JSON.stringify(failure), /SECRET|https/);
      const record = await stored(env, prepared.intentId);
      assert.equal(record.state, 'broadcast-unknown'); assert.equal(record.submission.hash, null);
      assert.equal(env.journal.isTerminalVerified(prepared.intentId), false);
      assert.equal(env.wallet.sends, 1);

      await start(env);
      assert.deepEqual(val(await env.life.recover()).map(intent => intent.state), ['broadcast-unknown']);
      err(await env.life.submit(prepared), 'CONFLICT');
      err(await env.life.prepare(fund()), 'CONFLICT');
      assert.equal((await outcome(env, prepared.intentId)).outcome, 'pending');
      env.chain.mine(broadcast ? 2 : 5);
      assert.equal((await outcome(env, prepared.intentId)).outcome, broadcast ? 'confirmed' : 'dropped');
      assert.equal(env.wallet.sends, 1, 'recovery and native reconciliation never send again');
      if (!broadcast) err(await env.life.prepare(fund()), 'CONFLICT', 'a dropped attempt still requires an explicit successor');
    } finally { close(env); }
  }
});

test('4001 during wallet preflight still cancels the unsent intent and permits fresh explicit preparation', async () => {
  const env = await setup();
  try {
    env.life.dispose();
    let reject = true;
    env.life = createEvmTxLifecycle({ journal: env.journal, reader: env.chain.reader(), policy, retry, wallet: args => {
      if (args.method === 'eth_accounts' && reject) { reject = false; throw Object.assign(new Error('rejected'), { code: 4001 }); }
      return env.wallet.request(args);
    } });
    await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 1 });
    const prepared = val(await env.life.prepare(fund()));
    err(await env.life.submit(prepared), 'UNAVAILABLE');
    assert.equal(env.wallet.sends, 0);
    assert.equal((await stored(env, prepared.intentId)).state, 'failed');
    assert.equal(env.journal.isTerminalVerified(prepared.intentId), true);
    val(await env.life.submit(val(await env.life.prepare(fund()))));
    assert.equal(env.wallet.sends, 1);
  } finally { close(env); }
});

test('reads retry through read-retry; sends never retry; integrity failures remain pending', async () => {
  const env = await setup();
  env.chain.fail.set('chainId', 2);
  const prepared = val(await env.life.prepare(fund()));
  env.wallet.onSend = tx => { env.chain.broadcast(tx); throw Object.assign(new Error('SECRET node https://rpc.invalid'), { code: -32603 }); };
  const failure = err(await env.life.submit(prepared), 'BROADCAST_UNKNOWN');
  assert.doesNotMatch(JSON.stringify(failure), /SECRET|https/);
  assert.equal(env.wallet.sends, 1, 'an ambiguous send error is never retried');
  env.chain.fail.set('chainId', 3);
  err(await env.life.reconcile(prepared.intentId), 'UNAVAILABLE');
  env.chain.mine(2);
  assert.equal((await outcome(env, prepared.intentId)).outcome, 'confirmed');
  close(env);

  const integrityEnv = await setup();
  const p3 = val(await integrityEnv.life.prepare(fund()));
  const sent = val(await integrityEnv.life.submit(p3));
  integrityEnv.chain.txs.get(sent.hash).input = '0xbeef'; // provider reports a different body for the recorded hash
  integrityEnv.chain.mine(2);
  err(await integrityEnv.life.reconcile(p3.intentId), 'INTEGRITY_FAILURE');
  assert.equal((await stored(integrityEnv, p3.intentId)).state, 'pending', 'a contradiction is not written');
  close(integrityEnv);
});

for (const status of ['success', 'reverted']) {
  for (const blockNumber of [null, '0', '3']) {
    test(`${status} receipt cannot authorize a transaction body at ${blockNumber ?? 'pending'} instead of its receipt block`, async () => {
      const env = await setup();
      try {
        const prepared = val(await env.life.prepare(status === 'success' ? fund() : fund({ call: { to: ESCROW, data: REVERTS, value: '0' } })));
        val(await env.life.submit(prepared)); env.chain.mine(2); env.chain.finalized = 2;
        const pending = await stored(env, prepared.intentId), native = env.chain.reader();
        let inconsistent = true;
        env.life.dispose();
        env.life = createEvmTxLifecycle({ journal: env.journal, reader: { ...native, transaction: async (...args) => {
          const result = await native.transaction(...args);
          return inconsistent && result.ok && result.value ? ok({ ...result.value, blockNumber }) : result;
        } }, wallet: env.wallet.request, policy, retry });
        await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 1 });

        err(await env.life.reconcile(prepared.intentId), 'INTEGRITY_FAILURE');
        assert.deepEqual(await stored(env, prepared.intentId), pending, 'contradictory evidence cannot rewrite the durable intent');
        assert.equal(env.journal.isTerminalVerified(prepared.intentId), false);
        const next = status === 'success'
          ? fund({ action: 'release', expectedEscrowState: 'funded', call: { to: ESCROW, data: NOOP, value: '0' } }) : fund();
        err(await env.life.prepare(next), 'CONFLICT', 'the unresolved intent retains its reservation');
        assert.equal(val(await env.journal.list()).length, 1);

        inconsistent = false;
        const accepted = await outcome(env, prepared.intentId);
        assert.equal(accepted.outcome, status === 'success' ? 'finalized' : 'reverted');
        assert.equal(env.journal.isTerminalVerified(prepared.intentId), true, 'matching native inclusion still qualifies');
        inconsistent = true;
        err(await env.life.reconcile(prepared.intentId), 'INTEGRITY_FAILURE');
        assert.equal(env.journal.isTerminalVerified(prepared.intentId), false, 'a later contradiction revokes prior terminal authority');
        err(await env.life.prepare(next), 'INTEGRITY_FAILURE', 'a terminal label alone cannot release the reservation');
        assert.equal(val(await env.journal.list()).length, 1);
        assert.equal(env.wallet.sends, 1, 'qualification and failed preparation never resend');
      } finally { close(env); }
    });
  }
}

test('lifecycle journal transitions are validated: no backwards, no hash rewrite, terminal is final', async () => {
  const env = await setup(), prepared = val(await env.life.prepare(fund())), sent = val(await env.life.submit(prepared));
  err(await env.journal.observe(prepared.intentId, { state: 'prepared', hash: null }), 'CONFLICT');
  err(await env.journal.observe(prepared.intentId, { state: 'confirmed', hash: h('other') }), 'CONFLICT');
  err(await env.journal.observe(prepared.intentId, { state: 'confirmed', hash: 'SECRET' }), 'INVALID_INPUT');
  err(await env.journal.observe(prepared.intentId, { state: 'nonsense', hash: sent.hash }), 'INVALID_INPUT');
  val(await env.journal.observe(prepared.intentId, { state: 'replaced', hash: sent.hash }));
  err(await env.journal.observe(prepared.intentId, { state: 'pending', hash: sent.hash }), 'CONFLICT');
  close(env);
});

test('restart never lets a restored finalized label authorize a new intent after native rollback', async () => {
  const env = await setup();
  try {
    const prepared = val(await env.life.prepare(fund()));
    val(await env.life.submit(prepared)); env.chain.mine(2); env.chain.finalized = 2;
    assert.equal((await outcome(env, prepared.intentId)).intent.state, 'finalized');
    await start(env); env.chain.reorg(2);
    err(await env.life.prepare(fund()), 'CONFLICT');
    assert.equal(env.wallet.sends, 1, 'a reappearing original must not be silently replaced');
    assert.equal((await stored(env, prepared.intentId)).state, 'reorged');
  } finally { close(env); }
});

test('restored stable finalized intent is re-read before a new explicit action, without resending it', async () => {
  const env = await setup();
  try {
    const prepared = val(await env.life.prepare(fund()));
    val(await env.life.submit(prepared)); env.chain.mine(2); env.chain.finalized = 2;
    assert.equal((await outcome(env, prepared.intentId)).intent.state, 'finalized');
    await start(env);
    assert.equal(env.journal.isTerminalVerified(prepared.intentId), false, 'verification capability is not restored');
    const recovered = val(await env.life.recover());
    assert.equal(recovered.some(record => record.intentId === prepared.intentId), true);
    const reads = env.chain.reads;
    const next = val(await env.life.prepare(fund({ action: 'release', expectedEscrowState: 'funded', call: {to:ESCROW,data:NOOP,value:'0'} })));
    assert.notEqual(next.intentId, prepared.intentId);
    assert.ok(env.chain.reads > reads, 'current native evidence was obtained');
    assert.equal(env.journal.isTerminalVerified(prepared.intentId), true);
    assert.equal(env.wallet.sends, 1, 'preparation never resends or spends');
  } finally { close(env); }
});

test('D9 writes a permanent v2 marker in the same durable transition before wallet entry',async()=>{
 const env=await setup();
 try{
  const prepared=val(await env.life.prepare(fund()));
  const before=await stored(env,prepared.intentId);
  assert.equal(before.version,2);assert.equal(before.sendMarkedAt,null);assert.equal(before.originProfileId,env.session.profileId);
  env.wallet.onSend=async tx=>{
   const marked=await stored(env,prepared.intentId);
   assert.equal(marked.state,'broadcast-unknown');assert.equal(typeof marked.sendMarkedAt,'number');
   assert.equal(marked.sendMarkedAt,marked.updatedAt);return env.chain.broadcast(tx);
  };
  const sent=val(await env.life.submit(prepared));
  const marker=sent.intent.sendMarkedAt;assert.equal(typeof marker,'number');
  env.chain.mine(2);env.chain.finalized=2;
  const finalized=await outcome(env,prepared.intentId);
  assert.equal(finalized.intent.sendMarkedAt,marker);
  assert.equal(finalized.intent.originProfileId,env.session.profileId);
 }finally{close(env);}
});

test('a set-aside trade only lets its own never-marked approval be cancelled',async()=>{
 const refuse=()=>({ok:false,error:{code:'INTEGRITY_FAILURE'}}),approval=fund({action:'approve',call:{to:ESCROW,data:NOOP,value:'0'}});
 const reopen=async(env,isSetAside)=>{
  env.life.dispose();env.journal.dispose();
  env.journal=createLifecycleJournal({vault:env.vault,session:env.session,validateCanonical:refuse,isSetAside});
  env.life=createEvmTxLifecycle({journal:env.journal,reader:env.chain.reader(),wallet:env.wallet.request,policy,retry});
  await env.life.walletChanged({account:ACCOUNT,chainId:'31337',generation:1});
 };
 const cancel={state:'failed',hash:null,from:'prepared'};
 const unsent=await setup();
 try{
  const {intentId}=val(await unsent.life.prepare(approval));
  for(const known of [undefined,()=>false]){await reopen(unsent,known);err(await unsent.life.recover(),'INTEGRITY_FAILURE');}
  assert.equal((await stored(unsent,intentId)).state,'prepared');
  await reopen(unsent,()=>true);
  err(await unsent.journal.markSending(intentId),'INTEGRITY_FAILURE');
  err(await unsent.life.prepare({...approval,binding:{...binding,tradeId:'cd'.repeat(32)}}),'INTEGRITY_FAILURE');
  assert.deepEqual(val(await unsent.life.recover()),[]);
  const cancelled=await stored(unsent,intentId);
  assert.deepEqual([cancelled.state,cancelled.sendMarkedAt,cancelled.submission.hash],['failed',null,null]);
  assert.equal(unsent.wallet.sends,0);
 }finally{close(unsent);}
 // A value-moving preparation and a marked approval keep their record and their nonce.
 const funding=await setup();
 try{
  const {intentId}=val(await funding.life.prepare(fund()));await reopen(funding,()=>true);
  assert.deepEqual(val(await funding.life.recover()).map(intent=>intent.intentId),[intentId]);
  err(await funding.journal.observe(intentId,cancel),'INTEGRITY_FAILURE');
  assert.equal((await stored(funding,intentId)).state,'prepared');
 }finally{close(funding);}
 const marked=await setup();
 try{
  const {intentId}=val(await marked.life.prepare(approval));val(await marked.journal.markSending(intentId));await reopen(marked,()=>true);
  err(await marked.journal.observe(intentId,cancel),'CONFLICT');
  err(await marked.journal.observe(intentId,{state:'failed',hash:null}),'INTEGRITY_FAILURE');
  assert.equal((await stored(marked,intentId)).state,'broadcast-unknown');
 }finally{close(marked);}
});

test('D9 cancelled local approvals remain skippable after later funding and a restart beyond the scan window',async()=>{
 for(const [differentNonce,differentCalldata] of [[false,false],[false,true],[true,false],[true,true]]){
  const env=await setup();
  try{
   const approval=fund({action:'approve',call:{to:ESCROW,data:NOOP,value:'0'}});
   const cancelled=val(await env.life.prepare(approval));
   await start(env);assert.deepEqual(val(await env.life.recover()),[]);
   if(differentNonce)env.chain.nonces.set(ACCOUNT,3);
   const fresh=val(await env.life.prepare({...approval,call:{...approval.call,data:differentCalldata?'0x01':NOOP}}));
   assert.notEqual(fresh.intentId,cancelled.intentId,'fresh approval has a distinct durable identity');
   assert.equal(fresh.request.nonce===cancelled.request.nonce,!differentNonce,'nonce variant is actually exercised');
   assert.equal(fresh.request.data===cancelled.request.data,!differentCalldata,'calldata variant is actually exercised');
   val(await env.life.submit(fresh));env.chain.mine(2);env.chain.finalized=env.chain.latest().number;
   assert.equal((await outcome(env,fresh.intentId)).outcome,'finalized');
   const funding=val(await env.life.prepare(fund()));val(await env.life.submit(funding));
   env.chain.mine(100);env.chain.finalized=env.chain.latest().number;
   await start(env);
   const recovered=val(await env.life.recover());
   assert.equal(recovered.some(record=>record.intentId===cancelled.intentId),false);
   const skipped=await outcome(env,cancelled.intentId);assert.equal(skipped.evidence,'none');
   assert.equal(skipped.intent.sendMarkedAt,null);
   assert.equal(skipped.intent.state,'failed');
   assert.equal(skipped.intent.submission.hash,null);
   assert.equal((await outcome(env,funding.intentId)).escrowState,'funded');
   assert.equal(env.wallet.sends,2,'restart never resends either transaction');
  }finally{close(env);}
 }
});

test('D9 restart does not skip prepared value-moving actions on marker metadata alone',async()=>{
 const env=await setup();
 try{
  const prepared=val(await env.life.prepare(fund()));await start(env);
  assert.equal(val(await env.life.recover())[0].intentId,prepared.intentId);
  // Within its block lease it may be another tab's live preparation: left prepared, still holding the trade.
  const record=await stored(env,prepared.intentId);assert.equal(record.state,'prepared');assert.equal(record.sendMarkedAt,null);
  assert.equal((await outcome(env,prepared.intentId)).outcome,'prepared');
  env.chain.mine(policy.dropAfterBlocks); // lease over: reconcile cancels it for native classification, never as never-sent
  assert.equal(env.journal.isTerminalVerified(prepared.intentId),false);
  err(await env.life.prepare(fund()),'CONFLICT');assert.equal(env.wallet.sends,0);
  assert.notEqual((await outcome(env,prepared.intentId)).evidence,'none','a value-moving cancellation is re-read natively, never skipped');
  assert.notEqual((await stored(env,prepared.intentId)).state,'prepared','cancelled after its lease and classified from native nonce evidence only');
 }finally{close(env);}
});

test('D9 legacy and fresh-key-restored prepared approvals keep their nonce hold and cannot acquire never-sent authority',async()=>{
 const {EncryptedBackupService}=await import('../../storage/src/backup-service.ts');
 const {encodeIntentPayload}=await import('../../schemas/src/intent.ts');
 for(const legacy of [false,true]){
  const env=await setup();let backup,restoredVault;
  try{
   const prepared=val(await env.life.prepare(fund({action:'approve',call:{to:ESCROW,data:NOOP,value:'0'}})));
   if(legacy){
    const original=await stored(env,prepared.intentId);
    const {sendMarkedAt,originProfileId,...old}=original;old.version=1;
    const rows=val(await env.vault.list(env.session.sessionId,'journal'));
    val(await env.vault.commit(env.session.sessionId,env.journal.currentRevision(),[{op:'put',record:{...rows[0],payload:encodeIntentPayload(old)}}]));
    await start(env);
   }else{
    backup=new EncryptedBackupService(env.store,crypto);
    const bytes=await backup.export(env.session.profileId);
    // The original profile sends after the backup. The old snapshot is still prepared/null.
    val(await env.life.submit(prepared));
    const restored=await backup.restore(bytes,pass,pass);bytes.fill(0);
    env.life.dispose();env.journal.dispose();
    restoredVault=new EncryptedVaultService(env.store,crypto,{lifecycle:false});
    const session=val(await restoredVault.unlock(restored.newProfileId,pass));
    env.vault.dispose();env.vault=restoredVault;env.session=session;await start(env);
   }
   const recovered=val(await env.life.recover());assert.equal(recovered.length,1);
   assert.equal(recovered[0].state,'prepared');assert.equal(env.journal.isTerminalVerified(prepared.intentId),false);
   err(await env.journal.markSending(prepared.intentId),'BROADCAST_UNKNOWN');
   env.chain.mine(policy.dropAfterBlocks); // block lease over: reconcile cancels; the cancel grants no never-sent proof
   assert.notEqual((await outcome(env,prepared.intentId)).evidence,'none','imported/legacy cancellation is never skipped');
   err(await env.life.prepare(fund()),'CONFLICT');
   assert.equal(env.wallet.sends,legacy?0:1,'no send from the restored snapshot');
  }finally{backup?.dispose();close(env);}
 }
});

test('D9 review: a crash before a release marker on a funded escrow keeps the timeout refund reachable without resending', async () => {
  const env = await setup();
  try {
    const funding = val(await env.life.prepare(fund())); val(await env.life.submit(funding));
    env.chain.mine(2); env.chain.finalized = env.chain.latest().number;
    assert.equal((await outcome(env, funding.intentId)).outcome, 'finalized');
    const settle = action => ({ binding, action, expectedEscrowState: 'funded', call: { to: ESCROW, data: NOOP, value: '0' } });
    const release = val(await env.life.prepare(settle('release')));
    await start(env); // process dies after the reservation, before the durable marker
    val(await env.life.recover());
    assert.equal((await stored(env, release.intentId)).sendMarkedAt, null);
    assert.equal(env.journal.isTerminalVerified(release.intentId), false, 'a value-moving action never gains never-sent proof from metadata');
    err(await env.life.prepare(settle('refund')), 'CONFLICT', 'the unresolved release still holds the trade');
    env.chain.mine(policy.dropAfterBlocks + 1);
    let last;
    for (let i = 0; i < 3 && last?.outcome !== 'dropped'; i++) last = await outcome(env, release.intentId);
    assert.equal(last.outcome, 'dropped', 'native reconciliation must be able to classify the never-broadcast release');
    const refund = val(await env.life.prepare({ ...settle('refund'), supersedes: release.intentId }));
    assert.equal(refund.request.nonce, release.request.nonce, 'the explicit successor reuses the held nonce');
    val(await env.life.submit(refund));
    assert.equal(env.wallet.sends, 2, 'recovery never sent the cancelled release');
  } finally { close(env); }
});

test('D9 restored cancelled releases require finalized exact-nonce evidence before a fresh funded exit', async () => {
  const { EncryptedBackupService } = await import('../../storage/src/backup-service.ts');
  const env = await setup(); let backup;
  const release = () => fund({ action: 'release', expectedEscrowState: 'funded', call: { to: ESCROW, data: NOOP, value: '0' } });
  try {
    const funding = val(await env.life.prepare(fund())); val(await env.life.submit(funding));
    env.chain.mine(2); env.chain.finalized = env.chain.latest().number;
    assert.equal((await outcome(env, funding.intentId)).outcome, 'finalized');
    const fundingFinality = env.chain.finalized, originalProfile = env.session.profileId, cancelled = [];
    for (let index = 0; index < 3; index++) {
      cancelled.push(val(await env.life.prepare(release())));
      await env.life.walletChanged(null);
      await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: index + 2 });
    }
    const consumer = val(await env.life.prepare(fund({ binding: { ...binding, tradeId: 'cd'.repeat(32) }, action: 'approve',
      expectedEscrowState: 'funded', call: { to: ESCROW, data: '0x01', value: '0' } })));
    assert.ok(cancelled.every(item => item.request.nonce === consumer.request.nonce));
    const sent = val(await env.life.submit(consumer)); env.chain.mine(2); env.chain.finalized = env.chain.latest().number;
    assert.equal((await outcome(env, consumer.intentId)).outcome, 'finalized');
    backup = new EncryptedBackupService(env.store, crypto);
    const bytes = await backup.export(env.session.profileId), restored = await backup.restore(bytes, pass, pass); bytes.fill(0);
    env.life.dispose(); env.journal.dispose(); env.vault.dispose();
    env.vault = new EncryptedVaultService(env.store, crypto, { lifecycle: false });
    env.session = val(await env.vault.unlock(restored.newProfileId, pass));
    assert.notEqual(env.session.profileId, originalProfile);
    const reader = env.chain.reader.bind(env.chain); let proof = 'valid';
    env.chain.reader = () => {
      const native = reader();
      return { ...native,
        chainId: async () => proof === 'wrong-chain' ? ok('1') : native.chainId(),
        receipt: async hash => {
          const result = await native.receipt(hash);
          if (hash !== sent.hash || !result.ok || result.value === null) return result;
          if (proof === 'missing-receipt') return ok(null);
          return proof === 'noncanonical-receipt' ? ok({ ...result.value, blockHash: h('different-fork') }) : result;
        },
        transaction: async hash => {
          const result = await native.transaction(hash);
          if (hash !== sent.hash || !result.ok || result.value === null) return result;
          if (proof === 'missing-body') return ok(null);
          if (proof === 'wrong-account') return ok({ ...result.value, from: OTHER });
          if (proof === 'pending-body') return ok({ ...result.value, blockNumber: null });
          if (proof === 'wrong-body-height') return ok({ ...result.value, blockNumber: '999' });
          return proof === 'wrong-nonce' ? ok({ ...result.value, nonce: '999' }) : result;
        },
      };
    };
    const sends = env.wallet.sends;
    for (proof of ['unfinalized', 'wrong-chain', 'wrong-account', 'wrong-nonce', 'missing-hash', 'missing-receipt', 'missing-body', 'noncanonical-receipt', 'pending-body', 'wrong-body-height']) {
      env.chain.finalized = proof === 'unfinalized' ? fundingFinality : env.chain.latest().number;
      await start(env);
      if (proof === 'missing-hash') {
        // A nonce count alone cannot recover a consumer whose wallet response was never recorded.
        const journal = env.journal;
        env.life.dispose();
        env.life = createEvmTxLifecycle({ journal: { ...journal, list: async signal => {
          const result = await journal.list(signal);
          return result.ok ? ok(result.value.map(item => item.intentId === consumer.intentId
            ? { ...item, submission: { ...item.submission, hash: null } } : item)) : result;
        } }, reader: env.chain.reader(), wallet: env.wallet.request, policy, retry });
        await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 1 });
      }
      for (const item of cancelled) {
        if (proof === 'wrong-chain') err(await env.life.reconcile(item.intentId), 'WRONG_CHAIN');
        else {
          await outcome(env, item.intentId); await outcome(env, item.intentId);
          assert.notEqual((await stored(env, item.intentId)).state, 'failed', `${proof} cannot release a restored reservation`);
        }
      }
      err(await env.life.prepare(release()), proof === 'wrong-chain' ? 'WRONG_CHAIN' : 'CONFLICT');
      assert.equal(env.wallet.sends, sends, 'recovery cannot send');
    }
    proof = 'valid'; env.chain.finalized = env.chain.latest().number; await start(env);
    for (const item of cancelled) {
      await outcome(env, item.intentId); await outcome(env, item.intentId);
      const record = await stored(env, item.intentId);
      assert.equal(record.state, 'failed', 'a finalized different transaction proves this nonce cannot be submitted again');
      assert.equal(record.submission.hash, null); assert.equal(record.sendMarkedAt, null);
      assert.equal(record.originProfileId, originalProfile); assert.equal(env.journal.isTerminalVerified(item.intentId), true);
    }
    const prepared = val(await env.life.prepare(release()));
    assert.equal(prepared.request.nonce, String(BigInt(consumer.request.nonce) + 1n));
    assert.equal(env.wallet.sends, sends, 'a fresh explicit review still does not send');
  } finally { backup?.dispose(); close(env); }
});

test('reconcile rejects mismatched blockHash, transactionIndex, receipt sender/recipient, and corrupt inPool bodies', async () => {
  const otherHash = h('other-block'), otherTxIndex = '1';
  const cases = [
    ['tx.blockHash', native => ({ ...native, transaction: async hash => { const r = await native.transaction(hash); return r.ok && r.value ? ok({ ...r.value, blockHash: otherHash }) : r; } })],
    ['tx.transactionIndex', native => ({ ...native, receipt: async hash => { const r = await native.receipt(hash); return r.ok && r.value ? ok({ ...r.value, transactionIndex: '0' }) : r; },
      transaction: async hash => { const r = await native.transaction(hash); return r.ok && r.value ? ok({ ...r.value, transactionIndex: otherTxIndex }) : r; } })],
    ['receipt.from', native => ({ ...native, receipt: async hash => { const r = await native.receipt(hash); return r.ok && r.value ? ok({ ...r.value, from: OTHER }) : r; } })],
    ['receipt.to', native => ({ ...native, receipt: async hash => { const r = await native.receipt(hash); return r.ok && r.value ? ok({ ...r.value, to: OTHER }) : r; } })],
  ];
  for (const [label, wrap] of cases) {
    const env = await setup();
    try {
      const prepared = val(await env.life.prepare(fund()));
      val(await env.life.submit(prepared)); env.chain.mine(2); env.chain.finalized = 2;
      const before = await stored(env, prepared.intentId), native = env.chain.reader();
      env.life.dispose();
      env.life = createEvmTxLifecycle({ journal: env.journal, reader: wrap(native), wallet: env.wallet.request, policy, retry });
      await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 1 });
      err(await env.life.reconcile(prepared.intentId), 'INTEGRITY_FAILURE', label);
      assert.deepEqual(await stored(env, prepared.intentId), before);
      assert.equal(env.journal.isTerminalVerified(prepared.intentId), false);
    } finally { close(env); }
  }
  const poolEnv = await setup();
  try {
    const prepared = val(await poolEnv.life.prepare(fund()));
    val(await poolEnv.life.submit(prepared));
    poolEnv.chain.mine(0);
    const native = poolEnv.chain.reader();
    poolEnv.life.dispose();
    poolEnv.life = createEvmTxLifecycle({ journal: poolEnv.journal, reader: { ...native,
      transaction: async hash => { const r = await native.transaction(hash); return r.ok && r.value ? ok({ ...r.value, blockNumber: '0' }) : r; },
    }, wallet: poolEnv.wallet.request, policy, retry });
    await poolEnv.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 1 });
    err(await poolEnv.life.reconcile(prepared.intentId), 'INTEGRITY_FAILURE', 'pending pool view cannot claim mined at <= latest');
    const before = await stored(poolEnv, prepared.intentId);
    // Advance without mining the local pool transaction. The latest escrow now shows funding.
    const waiting = poolEnv.chain.pool.splice(0);
    poolEnv.chain.mine();
    poolEnv.chain.pool.push(...waiting);
    poolEnv.chain.escrow[poolEnv.chain.escrow.length - 1] = 'funded';
    err(await poolEnv.life.reconcile(prepared.intentId), 'INTEGRITY_FAILURE', 'a visible effect cannot excuse contradictory pool evidence');
    assert.deepEqual(await stored(poolEnv, prepared.intentId), before);
    assert.equal(poolEnv.journal.isTerminalVerified(prepared.intentId), false);
  } finally { close(poolEnv); }
});

test('reconcile rejects finalized > latest, non-canonical finalized header, and anchor rollback/fork', async () => {
  const cases = [
    ['finalized>latest', native => ({ ...native, head: async tag => tag === 'finalized' ? ok({ number: '99', hash: h('future') }) : native.head(tag) })],
    ['noncanonical-finalized', native => ({ ...native, blockHashAt: async n => n === '1' ? ok(h('wrong-fin')) : native.blockHashAt(n) })],
    ['anchor-fork', (native, chain) => ({ ...native, head: async tag => tag === 'latest' ? ok({ number: String(chain.latest().number), hash: h('fork-latest') }) : native.head(tag) })],
  ];
  for (const [label, wrap] of cases) {
    const env = await setup();
    try {
      const prepared = val(await env.life.prepare(fund()));
      val(await env.life.submit(prepared)); env.chain.mine(2); env.chain.finalized = 1;
      const native = env.chain.reader();
      env.life.dispose();
      env.life = createEvmTxLifecycle({ journal: env.journal, reader: wrap(native, env.chain), wallet: env.wallet.request, policy, retry });
      await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 1 });
      err(await env.life.reconcile(prepared.intentId), 'INTEGRITY_FAILURE', label);
      assert.equal(env.journal.isTerminalVerified(prepared.intentId), false);
    } finally { close(env); }
  }
});

test('persistent stale non-canonical receipt never retires an unlatched or reorged intent to replaced', async () => {
  const env = await setup();
  try {
    const prepared = val(await env.life.prepare(fund()));
    val(await env.life.submit(prepared));
    env.chain.mine(2);
    assert.equal((await outcome(env, prepared.intentId)).intent.state, 'confirmed');
    env.chain.staleReceiptHash = h('forked');
    assert.equal((await outcome(env, prepared.intentId)).intent.state, 'reorged');
    // Second reconcile while stale receipt persists must stay reorged, never declare replaced.
    const second = await outcome(env, prepared.intentId);
    assert.deepEqual([second.outcome, second.intent.state], ['reorged', 'reorged']);
    assert.equal(env.journal.isTerminalVerified(prepared.intentId), false);
    err(await env.life.prepare(fund({ action: 'release', expectedEscrowState: 'funded', call: { to: ESCROW, data: NOOP, value: '0' } })), 'CONFLICT');
    env.chain.staleReceiptHash = undefined;
    assert.equal((await outcome(env, prepared.intentId)).intent.state, 'confirmed');
  } finally { close(env); }
});

test('superseded expired and replaced intents do not flip to reorged and never block release or refund', async () => {
  for (const mode of ['expired-unknown', 'expired-hash', 'replaced-unknown', 'replaced-hash']) {
    const env = await setup();
    try {
      const first = val(await env.life.prepare(fund()));
      if (mode === 'expired-unknown') {
        const entered = new Promise(resolve => { env.wallet.onSend = () => { resolve(); return new Promise(() => {}); }; });
        const pending = env.life.submit(first);
        await entered;
        void pending;
        await start(env);
        env.chain.mine(policy.dropAfterBlocks);
        assert.equal((await outcome(env, first.intentId)).outcome, 'dropped');
      } else if (mode === 'expired-hash') {
        const sent = val(await env.life.submit(first));
        env.chain.blocks.push(...Array.from({ length: policy.dropAfterBlocks }, (_, i) => ({ number: i + 1, hash: h(`empty-${i}`) })));
        env.chain.escrow.push(...Array(policy.dropAfterBlocks).fill('absent'));
        env.chain.drop(sent.hash);
        assert.equal((await outcome(env, first.intentId)).outcome, 'dropped');
      } else {
        if (mode === 'replaced-unknown') {
          const entered = new Promise(resolve => { env.wallet.onSend = () => { resolve(); return new Promise(() => {}); }; });
          const pending = env.life.submit(first);
          await entered;
          void pending;
        } else val(await env.life.submit(first));
        await start(env);
        env.chain.broadcast({ from: ACCOUNT, to: OTHER, input: NOOP, value: '0', nonce: 0, gas: 10 });
        env.chain.mine(2);
        assert.equal((await outcome(env, first.intentId)).outcome, 'replaced');
      }
      env.wallet.onSend = undefined;
      const successor = val(await env.life.prepare(fund({ supersedes: first.intentId })));
      val(await env.life.submit(successor));
      // Reconciling first while successor is in pool must not corrupt first to reorged.
      const whilePending = await outcome(env, first.intentId);
      assert.equal(whilePending.intent.state, mode.startsWith('replaced') ? 'replaced' : 'expired');
      env.chain.mine(2); env.chain.finalized = env.chain.latest().number;
      assert.equal((await outcome(env, successor.intentId)).outcome, 'finalized');
      if (mode === 'replaced-hash') await start(env);
      const afterFinal = await outcome(env, first.intentId);
      assert.equal(afterFinal.intent.state, mode.startsWith('replaced') ? 'replaced' : 'expired');
      assert.equal(env.journal.isTerminalVerified(first.intentId), true);
      const release = val(await env.life.prepare({ binding, action: 'release', expectedEscrowState: 'funded', call: { to: ESCROW, data: NOOP, value: '0' } }));
      assert.equal(release.request.nonce, String(BigInt(successor.request.nonce) + 1n));
      await env.life.walletChanged(null);
      await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 2 });
      const refund = val(await env.life.prepare({ binding, action: 'refund', expectedEscrowState: 'funded', call: { to: ESCROW, data: NOOP, value: '0' } }));
      assert.equal(refund.request.nonce, String(BigInt(successor.request.nonce) + 1n));
    } finally { close(env); }
  }
});

test('numeric bounds, NaN/negative wallet context, prototype pollution, and restored exclusion re-verification', async () => {
  const env = await setup();
  try {
    // Oversized > 256-bit value rejected.
    err(await env.life.prepare(fund({ call: { to: ESCROW, data: FUND, value: (1n << 256n).toString() } })), 'INVALID_INPUT');
    // Prototype-polluted or getter-trapped prepare input rejected without invoking getter.
    let getterCalled = 0;
    const pollutedCall = Object.defineProperty({ to: ESCROW, data: FUND }, 'value', { get() { getterCalled++; return '1000'; }, enumerable: true });
    err(await env.life.prepare({ binding, action: 'fund', expectedEscrowState: 'absent', call: pollutedCall }), 'INVALID_INPUT');
    assert.equal(getterCalled, 0);
    // Invalid walletChanged locks context cleanly rather than storing NaN/negative generation.
    await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: Number.NaN }).catch(() => {});
    err(await env.life.prepare(fund()), 'LOCKED');
    await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 2 });
    // Mismatched tx.to/tx.blockHash in #nonceFinalizedElsewhere cannot retire a restored cancelled release.
    const { EncryptedBackupService } = await import('../../storage/src/backup-service.ts');
    // Fund first so we can prepare a release to cancel.
    const f = val(await env.life.prepare(fund())); val(await env.life.submit(f)); env.chain.mine(2); env.chain.finalized = env.chain.latest().number;
    assert.equal((await outcome(env, f.intentId)).outcome, 'finalized');
    const rel = val(await env.life.prepare(fund({ action: 'release', expectedEscrowState: 'funded', call: { to: ESCROW, data: NOOP, value: '0' } })));
    await env.life.walletChanged(null);
    await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 4 });
    const consumer = val(await env.life.prepare(fund({ binding: { ...binding, tradeId: 'cd'.repeat(32) }, action: 'approve', expectedEscrowState: 'funded', call: { to: ESCROW, data: '0x01', value: '0' } })));
    const sent = val(await env.life.submit(consumer)); env.chain.mine(2); env.chain.finalized = env.chain.latest().number;
    assert.equal((await outcome(env, consumer.intentId)).outcome, 'finalized');
    const backup = new EncryptedBackupService(env.store, crypto);
    const bytes = await backup.export(env.session.profileId), restored = await backup.restore(bytes, pass, pass); bytes.fill(0);
    env.life.dispose(); env.journal.dispose(); env.vault.dispose();
    env.vault = new EncryptedVaultService(env.store, crypto, { lifecycle: false });
    env.session = val(await env.vault.unlock(restored.newProfileId, pass));
    let mismatch = true;
    const baseReader = env.chain.reader.bind(env.chain);
    env.chain.reader = () => {
      const native = baseReader();
      return { ...native, transaction: async hash => {
        const r = await native.transaction(hash);
        return mismatch && hash === sent.hash && r.ok && r.value ? ok({ ...r.value, blockHash: h('wrong-block-hash') }) : r;
      } };
    };
    await start(env);
    await outcome(env, rel.intentId);
    assert.notEqual((await stored(env, rel.intentId)).state, 'failed', 'contradictory consumer blockHash cannot settle restored cancellation');
    mismatch = false;
    await outcome(env, rel.intentId); await outcome(env, rel.intentId);
    assert.equal((await stored(env, rel.intentId)).state, 'failed');
    // If consumer becomes inconsistent later, a restored record must not short-circuit on cached isTerminalVerified.
    mismatch = true;
    await outcome(env, rel.intentId);
    assert.notEqual((await stored(env, rel.intentId)).state, 'failed');
    assert.equal(env.journal.isTerminalVerified(rel.intentId), false);
    backup.dispose();
  } finally { close(env); }
});


/** Restarts the lifecycle over a provider that omits receipts for `hidden` and a journal whose terminal authorizations are recorded. */
async function omittingReceipts(env, hidden) {
  env.life.dispose();
  const reader = env.chain.reader(), readReceipt = reader.receipt, authorized = [];
  reader.receipt = async (hash, signal) => hash === hidden ? ok(null) : readReceipt(hash, signal);
  const journal = { ...env.journal, authorizeTerminal: (intentId, transition, signal) => { authorized.push([intentId, transition.state]); return env.journal.authorizeTerminal(intentId, transition, signal); } };
  env.life = createEvmTxLifecycle({ journal, reader, wallet: env.wallet.request, policy, retry });
  await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 1 });
  return authorized;
}

test('F1: an omitted receipt never retires a fund, release or refund to replaced while the escrow shows its effect', async () => {
  for (const action of ['fund', 'release', 'refund']) {
    const env = await setup();
    try {
      let target;
      if (action === 'fund') {
        target = val(await env.life.prepare(fund()));
      } else {
        const funding = val(await env.life.prepare(fund()));
        val(await env.life.submit(funding)); env.chain.mine(2); env.chain.finalized = env.chain.latest().number;
        assert.equal((await outcome(env, funding.intentId)).outcome, 'finalized');
        target = val(await env.life.prepare({ binding, action, expectedEscrowState: 'funded', call: { to: ESCROW, data: NOOP, value: '0' } }));
      }
      const sent = val(await env.life.submit(target));
      env.chain.mine(2);
      if (action !== 'fund') env.chain.escrow.fill(action === 'release' ? 'released' : 'refunded', -2);
      const authorized = await omittingReceipts(env, sent.hash);
      const result = await outcome(env, target.intentId);
      assert.notEqual(result.outcome, 'replaced', `${action}: contradictory evidence must not resolve optimistically`);
      assert.deepEqual([result.outcome, result.intent.state, result.intent.submission.hash], ['pending', 'pending', sent.hash], action);
      assert.deepEqual(authorized, [], `${action}: no terminal authority from an omitted receipt`);
      assert.equal(env.journal.isTerminalVerified(target.intentId), false);
      assert.equal((await stored(env, target.intentId)).state, 'pending');
      // Once the provider serves the canonical receipt again, the inclusion is classified normally.
      await start(env);
      assert.equal((await outcome(env, target.intentId)).outcome, 'confirmed');
    } finally { close(env); }
  }
});

test('F1 control: an omitted receipt with a consumed nonce and no escrow effect still resolves to replaced', async () => {
  const env = await setup();
  try {
    const funding = val(await env.life.prepare(fund()));
    val(await env.life.submit(funding)); env.chain.mine(2); env.chain.finalized = env.chain.latest().number;
    assert.equal((await outcome(env, funding.intentId)).outcome, 'finalized');
    const release = val(await env.life.prepare({ binding, action: 'release', expectedEscrowState: 'funded', call: { to: ESCROW, data: NOOP, value: '0' } }));
    const sent = val(await env.life.submit(release));
    env.chain.mine(2); // escrow stays funded: the release effect is absent
    const authorized = await omittingReceipts(env, sent.hash);
    const result = await outcome(env, release.intentId);
    assert.deepEqual([result.outcome, result.intent.state, result.escrowState], ['replaced', 'replaced', 'funded']);
    assert.deepEqual(authorized, [[release.intentId, 'replaced']]);
  } finally { close(env); }
});

test('F1: a visible escrow effect prevents dropping a known hash when the nonce appears unused', async () => {
  const env = await setup();
  try {
    const prepared = val(await env.life.prepare(fund()));
    const sent = val(await env.life.submit(prepared));
    env.chain.drop(sent.hash);
    env.chain.mine(policy.dropAfterBlocks);
    env.chain.escrow[env.chain.escrow.length - 1] = 'funded';
    const authorized = await omittingReceipts(env, sent.hash);
    const result = await outcome(env, prepared.intentId);
    assert.deepEqual([result.outcome, result.intent.state, result.intent.submission.hash, result.escrowState],
      ['pending', 'pending', sent.hash, 'funded']);
    assert.deepEqual(authorized, []);
    assert.equal(env.journal.isTerminalVerified(prepared.intentId), false);
    assert.equal(env.wallet.sends, 1);
  } finally { close(env); }
});

test('F1: a linked successor alone cannot explain a visible effect without canonical proof', async () => {
  for (const dropped of [true, false]) {
    const env = await setup();
    try {
      const first = val(await env.life.prepare(fund()));
      const original = val(await env.life.submit(first));
      if (dropped) env.chain.drop(original.hash);
      else env.chain.broadcast({ from: ACCOUNT, to: OTHER, input: NOOP, value: '0', nonce: 0, gas: 10 });
      env.chain.mine(policy.dropAfterBlocks);
      assert.equal((await outcome(env, first.intentId)).outcome, dropped ? 'dropped' : 'replaced');
      const successor = val(await env.life.prepare(fund({ supersedes: first.intentId })));
      const next = val(await env.life.submit(successor));
      env.chain.mine(2);
      env.chain.finalized = env.chain.latest().number;
      const authorized = await omittingReceipts(env, next.hash);
      await outcome(env, first.intentId);
      assert.equal(env.journal.isTerminalVerified(first.intentId), false);
      assert.deepEqual(authorized, []);
      await start(env);
      assert.equal((await outcome(env, successor.intentId)).outcome, 'finalized');
      await outcome(env, first.intentId);
      assert.equal(env.journal.isTerminalVerified(first.intentId), true);
      assert.equal((await outcome(env, first.intentId)).intent.state, dropped ? 'expired' : 'replaced');
      assert.equal(env.wallet.sends, 2);
    } finally { close(env); }
  }
});

test('a block mined between receipt and nonce reads cannot retire an included fund to replaced', async () => {
  const env = await setup();
  try {
    const prepared = val(await env.life.prepare(fund()));
    val(await env.life.submit(prepared));
    const reader = env.chain.reader(), transactionCount = reader.transactionCount;
    let advance = true;
    reader.transactionCount = async (...args) => {
      if (advance) { advance = false; env.chain.mine(); }
      return transactionCount(...args);
    };
    env.life.dispose();
    env.life = createEvmTxLifecycle({ journal: env.journal, reader, wallet: env.wallet.request, policy, retry });
    const before = await stored(env, prepared.intentId);
    const error = err(await env.life.reconcile(prepared.intentId), 'UNAVAILABLE');
    assert.equal(error.retryable, true, 'a moving tip needs a new read, not a vault reload');
    assert.deepEqual(await stored(env, prepared.intentId), before);
    assert.equal(env.journal.isTerminalVerified(prepared.intentId), false);
    env.chain.finalized = env.chain.latest().number;
    assert.equal((await outcome(env, prepared.intentId)).outcome, 'finalized');
    assert.equal(env.wallet.sends, 1);
  } finally { close(env); }
});

// A block can be mined between the head read and the receipt read. The receipt is then newer than the observed head.
test('a receipt newer than the observed head is a moving tip that records nothing', async () => {
  for (const [label, wrap] of [
    ['canonical header already visible', native => native],
    ['header read still lags behind the receipt', native => ({ ...native, blockHashAt: async number => number === '1' ? ok(null) : native.blockHashAt(number) })],
    ['header read answers from another fork', native => ({ ...native, blockHashAt: async number => number === '1' ? ok(h('other fork')) : native.blockHashAt(number) })],
  ]) {
    const env = await setup();
    try {
      const prepared = val(await env.life.prepare(fund()));
      val(await env.life.submit(prepared));
      const native = env.chain.reader();
      let advance = true;
      const reader = { ...wrap(native), async receipt(...args) {
        if (advance) { advance = false; env.chain.mine(); }
        return native.receipt(...args);
      } };
      env.life.dispose();
      env.life = createEvmTxLifecycle({ journal: env.journal, reader, wallet: env.wallet.request, policy, retry });
      const before = await stored(env, prepared.intentId), writes = env.store.writes;
      const error = err(await env.life.reconcile(prepared.intentId), 'UNAVAILABLE');
      assert.equal(error.retryable, true, label);
      assert.deepEqual(await stored(env, prepared.intentId), before, label);
      assert.equal(env.store.writes, writes, `${label}: no journal write`);
      assert.equal(env.journal.isTerminalVerified(prepared.intentId), false);
      await start(env);
      assert.deepEqual([(await outcome(env, prepared.intentId)).outcome, (await stored(env, prepared.intentId)).state], ['pending', 'pending']);
      env.chain.mine(); env.chain.finalized = env.chain.latest().number;
      assert.equal((await outcome(env, prepared.intentId)).outcome, 'finalized', 'the next explicit reconcile sees one stable tip');
      assert.equal(env.wallet.sends, 1, 'nothing is resent');
    } finally { close(env); }
  }
});

test('a receipt newer than the observed head does not excuse a contradictory transaction body', async () => {
  const env = await setup();
  try {
    const prepared = val(await env.life.prepare(fund()));
    val(await env.life.submit(prepared));
    const native = env.chain.reader();
    const reader = { ...native,
      async receipt(...args) { if (env.chain.blocks.length === 1) env.chain.mine(); return native.receipt(...args); },
      transaction: async hash => ok({ ...val(await native.transaction(hash)), value: '1' }),
    };
    env.life.dispose();
    env.life = createEvmTxLifecycle({ journal: env.journal, reader, wallet: env.wallet.request, policy, retry });
    const before = await stored(env, prepared.intentId);
    err(await env.life.reconcile(prepared.intentId), 'INTEGRITY_FAILURE');
    assert.deepEqual(await stored(env, prepared.intentId), before);
  } finally { close(env); }
});

/** Every answer comes from one lagging backend, except that nonce tags are served by a node one block ahead. */
function laggingReader(env) {
  const native = env.chain.reader(), block = env.chain.blocks[0], asked = [];
  return { asked, reader: { ...native, head: async () => ok({ number: '0', hash: block.hash }), receipt: async () => ok(null), transaction: async () => ok(null),
    transactionCount: async (account, at, signal) => { asked.push(at); return native.transactionCount(account, at, signal); },
    escrowObservation: async (target, request) => ok({ binding: target, generation: request.generation, requestSequence: request.requestSequence,
      anchor: { height: '0', hash: block.hash }, state: 'absent', finality: 'pending', observedAt: 1000 }) } };
}
test('a nonce backend ahead of the observed block cannot retire an included fund to replaced', async () => {
  for (const known of [true, false]) {
    const env = await setup();
    try {
      const prepared = val(await env.life.prepare(fund()));
      if (known) val(await env.life.submit(prepared));
      else {
        env.wallet.onSend = tx => { env.chain.broadcast(tx); throw Error('lost reply'); };
        err(await env.life.submit(prepared), 'BROADCAST_UNKNOWN');
      }
      env.chain.mine();
      const { reader, asked } = laggingReader(env), before = await stored(env, prepared.intentId), writes = env.store.writes;
      env.life.dispose();
      env.life = createEvmTxLifecycle({ journal: env.journal, reader, wallet: env.wallet.request, policy, retry });
      const result = await outcome(env, prepared.intentId);
      assert.equal(result.outcome, 'pending', known ? 'known hash' : 'hashless');
      assert.deepEqual(await stored(env, prepared.intentId), before); assert.equal(env.store.writes, writes);
      assert.equal(env.journal.isTerminalVerified(prepared.intentId), false);
      assert.deepEqual(asked, [{ blockHash: env.chain.blocks[0].hash }, 'pending'], 'consumed nonce at the observed block, pool nonce by tag');
      env.chain.mine(2); env.chain.finalized = env.chain.latest().number;
      await start(env);
      assert.deepEqual([(await outcome(env, prepared.intentId)).outcome, (await stored(env, prepared.intentId)).state], ['finalized', 'finalized']);
      assert.equal(env.wallet.sends, 1);
    } finally { close(env); }
  }
});

test('a provider that refuses a block-anchored nonce read leaves the intent unchanged and never falls back to a tag', async () => {
  for (const known of [true, false]) {
    const env = await setup();
    try {
      const prepared = val(await env.life.prepare(fund()));
      if (known) {
        // Dropped locally while another wallet transaction uses the nonce: anchored evidence says replaced.
        const sent = val(await env.life.submit(prepared)); env.chain.drop(sent.hash);
      } else {
        env.wallet.onSend = () => { throw Error('lost reply'); };
        err(await env.life.submit(prepared), 'BROADCAST_UNKNOWN');
      }
      env.chain.broadcast({ from: ACCOUNT, to: OTHER, input: NOOP, value: '0', nonce: Number(prepared.request.nonce) }); env.chain.mine(2);
      const native = env.chain.reader(), asked = [];
      const reader = { ...native, transactionCount: async (account, at, signal) => {
        asked.push(at);
        return typeof at === 'object' ? { ok: false, error: { code: 'UNAVAILABLE' } } : native.transactionCount(account, at, signal);
      } };
      const before = await stored(env, prepared.intentId), writes = env.store.writes;
      env.life.dispose();
      env.life = createEvmTxLifecycle({ journal: env.journal, reader, wallet: env.wallet.request, policy, retry });
      await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 1 });
      const error = err(await env.life.reconcile(prepared.intentId), 'UNAVAILABLE');
      assert.equal(error.retryable, true, 'nothing was written; a new explicit read may succeed');
      assert.ok(asked.length > 0 && asked.every(at => at?.blockHash === env.chain.latest().hash), 'no tag fallback');
      assert.deepEqual(await stored(env, prepared.intentId), before); assert.equal(env.store.writes, writes);
      assert.equal(env.journal.isTerminalVerified(prepared.intentId), false);
      await start(env);
      assert.equal((await outcome(env, prepared.intentId)).outcome, 'replaced', 'a provider that supports the form still classifies');
      // The successor's consumed-nonce admission has the same rule.
      env.life.dispose(); asked.length = 0;
      env.life = createEvmTxLifecycle({ journal: env.journal, reader, wallet: env.wallet.request, policy, retry });
      await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 1 });
      err(await env.life.prepare(fund({ supersedes: prepared.intentId })), 'UNAVAILABLE');
      assert.ok(asked.length > 0 && asked.every(at => typeof at === 'object'));
      assert.equal(env.wallet.sends, 1, 'nothing is resent');
    } finally { close(env); }
  }
});

test('approval recovery reads the consumed nonce at the observed block and fails closed when that is refused', async t => {
  const { env, reader, recover, intentId, original, writes } = await lostApproval(t);
  env.chain.mine(3); env.chain.finalized = 2;
  const transactionCount = reader.transactionCount, asked = [];
  reader.transactionCount = async (account, at) => { asked.push(at); return { ok: false, error: { code: 'UNAVAILABLE' } }; };
  assert.equal(err(await recover(), 'UNAVAILABLE').retryable, true);
  assert.ok(asked.length > 0 && asked.every(at => at?.blockHash === env.chain.latest().hash), 'no tag fallback');
  assert.deepEqual(await stored(env, intentId), original); assert.equal(env.store.writes, writes);
  reader.transactionCount = transactionCount;
  assert.equal(val(await recover()).outcome, 'finalized');
});

test('different hashes for a single height cannot supply both inclusion and finality', async () => {
  for (const mismatch of ['finalized', 'receipt']) {
    const env = await setup();
    try {
      const prepared = val(await env.life.prepare(fund()));
      val(await env.life.submit(prepared));
      env.chain.mine();
      const native = env.chain.reader(), other = h('contradictory header');
      if (mismatch === 'receipt') env.chain.staleReceiptHash = other;
      const reader = { ...native,
        blockHashAt: async n => n === '1' ? ok(other) : native.blockHashAt(n),
        head: async tag => mismatch === 'finalized' && tag === 'finalized' ? ok({ number: '1', hash: other }) : native.head(tag),
      };
      env.life.dispose();
      env.life = createEvmTxLifecycle({ journal: env.journal, reader, wallet: env.wallet.request, policy, retry });
      const before = await stored(env, prepared.intentId);
      err(await env.life.reconcile(prepared.intentId), 'INTEGRITY_FAILURE');
      assert.deepEqual(await stored(env, prepared.intentId), before);
      assert.equal(env.journal.isTerminalVerified(prepared.intentId), false);
      assert.equal(env.wallet.sends, 1);
    } finally { close(env); }
  }
});

test('successive explicit replacements preserve the entire nonce history across restart and allow a funded exit', async () => {
  for (const sequence of ['drop-drop', 'replace-replace', 'drop-replace', 'replace-drop', 'identical-drop', 'unknown-replace']) {
    const env = await setup();
    try {
      const history = [];
      let prior;
      for (const kind of sequence.split('-')) {
        const attempt = val(await env.life.prepare(fund(prior ? { supersedes: prior.intentId } : {})));
        if (sequence === 'identical-drop') env.chain.seq = 0; // a deterministic wallet resubmits identical bytes
        let sent;
        if (kind === 'unknown') {
          env.wallet.onSend = () => { throw new Error('broadcast interrupted'); };
          err(await env.life.submit(attempt), 'BROADCAST_UNKNOWN');
          env.wallet.onSend = undefined;
          sent = { hash: null };
        } else sent = val(await env.life.submit(attempt));
        if (prior && sequence === 'identical-drop') {
          assert.equal(sent.hash, history[0].hash);
          assert.equal((await outcome(env, prior.intentId)).intent.state, 'expired');
        }
        if (kind === 'replace') {
          env.chain.broadcast({ from: ACCOUNT, to: OTHER, input: NOOP, value: '0', nonce: Number(attempt.request.nonce), gas: 10 });
        } else if (sent.hash !== null) env.chain.drop(sent.hash);
        env.chain.mine(policy.dropAfterBlocks);
        const state = kind === 'replace' ? 'replaced' : 'expired';
        assert.equal((await outcome(env, attempt.intentId)).intent.state, state);
        history.push({ id: attempt.intentId, state, hash: sent.hash });
        prior = attempt;
      }
      const final = val(await env.life.prepare(fund({ supersedes: prior.intentId })));
      val(await env.life.submit(final));
      for (const item of history) assert.equal((await outcome(env, item.id)).intent.state, item.state, sequence);
      env.chain.mine(2);
      env.chain.finalized = env.chain.latest().number;
      await start(env);
      for (const item of history) {
        const result = await outcome(env, item.id);
        assert.equal(result.intent.state, item.state, sequence);
        assert.equal(result.intent.submission.hash, item.hash);
        assert.equal(env.journal.isTerminalVerified(item.id), true);
      }
      assert.equal((await outcome(env, final.intentId)).outcome, 'finalized');
      const exit = val(await env.life.prepare(fund({ action: 'release', expectedEscrowState: 'funded', call: { to: ESCROW, data: NOOP, value: '0' } })));
      assert.equal(BigInt(exit.request.nonce), BigInt(final.request.nonce) + 1n);
      assert.equal(env.wallet.sends, 3, 'no implicit retries');
    } finally { close(env); }
  }
});

test('restored successor paths reject ambiguous links, crossed bindings, nonce changes and hash reuse for different calls', async () => {
  const env = await setup();
  try {
    const history = [];
    for (let i = 0; i < 3; i++) {
      const attempt = val(await env.life.prepare(fund(i ? { supersedes: history.at(-1).intentId } : {})));
      const sent = val(await env.life.submit(attempt));
      if (i !== 2) env.chain.drop(sent.hash);
      env.chain.mine(policy.dropAfterBlocks);
      env.chain.finalized = env.chain.latest().number;
      history.push((await outcome(env, attempt.intentId)).intent);
    }
    const [first, second, last] = history;
    const change = (entry, fields) => ({ ...entry, preparedRequest: JSON.stringify({ ...JSON.parse(entry.preparedRequest), ...fields }) });
    for (const altered of [
      [{ ...first, replacementOf: last.intentId }, second, last],
      [first, second, { ...last, replacementOf: first.intentId }],
      [first, second, { ...last, binding: { ...binding, tradeId: 'cd'.repeat(32) } }],
      [first, second, { ...last, account: OTHER }],
      [first, second, change(last, { chainId: '1' })],
      [first, second, { ...change(last, { nonce: '1' }), submission: { ...last.submission, nonce: '1' } }],
      [first, { ...change(second, { value: '2000' }), submission: first.submission }, last],
      [first, { ...second, action: 'approve', submission: first.submission }, last],
    ]) {
      env.life.dispose();
      const journal = { ...env.journal, list: async () => ok(altered) };
      env.life = createEvmTxLifecycle({ journal, reader: env.chain.reader(), wallet: env.wallet.request, policy, retry });
      err(await env.life.reconcile(first.intentId), 'INTEGRITY_FAILURE');
      assert.equal(env.journal.isTerminalVerified(first.intentId), false);
      assert.deepEqual(await stored(env, first.intentId), first);
    }
    assert.equal(env.wallet.sends, 3);
  } finally { close(env); }
});

test('a moving escrow anchor defers drop verification while a real journal conflict still requires reload', async () => {
  const env = await setup();
  try {
    const first = val(await env.life.prepare(fund()));
    const sent = val(await env.life.submit(first));
    env.chain.drop(sent.hash); env.chain.mine(policy.dropAfterBlocks);
    const original = await stored(env, first.intentId), native = env.chain.reader();
    let advance = true, writes = 0;
    const reader = { ...native, async escrowObservation(...args) {
      const result = await native.escrowObservation(...args);
      if (advance) env.chain.mine();
      return result;
    } };
    const journal = { ...env.journal, async observe() {
      writes++;
      return { ok: false, error: { code: 'CONFLICT' } };
    } };
    env.life.dispose();
    env.life = createEvmTxLifecycle({ journal, reader, wallet: env.wallet.request, policy, retry });
    const transient = err(await env.life.reconcile(first.intentId), 'UNAVAILABLE');
    assert.deepEqual([transient.retryable, writes], [true, 0]);
    assert.equal(env.journal.isTerminalVerified(first.intentId), false);
    advance = false;
    const conflict = err(await env.life.reconcile(first.intentId), 'CONFLICT');
    assert.deepEqual([conflict.retryable, conflict.action, writes], [false, 'reload', 1]);
    assert.deepEqual(await stored(env, first.intentId), original);
    assert.equal(env.journal.isTerminalVerified(first.intentId), false);
    assert.equal(env.wallet.sends, 1);
  } finally { close(env); }
});

test('expiration of a restored preparation consumes retry permission before a later tip change', async () => {
  const env = await setup();
  try {
    const first = val(await env.life.prepare(fund()));
    await start(env);
    env.chain.mine(policy.dropAfterBlocks);
    const native = env.chain.reader();
    const reader = { ...native, async escrowObservation(...args) {
      const result = await native.escrowObservation(...args);
      env.chain.mine();
      return result;
    } };
    env.life.dispose();
    env.life = createEvmTxLifecycle({ journal: env.journal, reader, wallet: env.wallet.request, policy, retry });
    const before = env.store.writes;
    const result = err(await env.life.reconcile(first.intentId), 'UNAVAILABLE');
    assert.equal((await stored(env, first.intentId)).state, 'failed');
    assert.equal(env.store.writes, before + 1, 'the abandoned preparation was already cancelled');
    assert.equal(result.retryable, false, 'an invocation that writes is never automatically retried');
    assert.equal(env.journal.isTerminalVerified(first.intentId), false);
    assert.equal(env.wallet.sends, 0);
  } finally { close(env); }
});
