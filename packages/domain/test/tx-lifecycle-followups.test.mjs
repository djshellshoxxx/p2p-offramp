import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EncryptedVaultService } from '../../storage/src/vault-service.ts';
import { createLifecycleJournal } from '../src/intent-journal.ts';
import { encodeIntentPayload } from '../../schemas/index.ts';
import { decodeIntentPayload } from '../../schemas/src/intent.ts';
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

void never; void REVERTS;
// Follow-ups of the lifecycle reviews. The harness above is copied verbatim from tx-lifecycle.test.mjs.
const approve = (over = {}) => fund({ action: 'approve', call: { to: OTHER, data: '0x01', value: '0' }, ...over });
const settle = (action, over = {}) => ({ binding, action, expectedEscrowState: 'funded', call: { to: ESCROW, data: NOOP, value: '0' }, ...over });
const trade2 = { ...binding, tradeId: 'cd'.repeat(32) };
/** Same journal, another reader. */
async function withReader(env, reader) {
  env.life.dispose();
  env.life = createEvmTxLifecycle({ journal: env.journal, reader, wallet: env.wallet.request, policy, retry });
  await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 1 });
}
async function withEnv(t, work) { const env = await setup(); t.after(() => close(env)); return work(env); }
/** A send whose reply was lost before the wallet broadcast anything. */
async function lostSend(env, input) {
  const prepared = val(await env.life.prepare(input));
  env.wallet.onSend = () => { throw Error('lost reply'); };
  err(await env.life.submit(prepared), 'BROADCAST_UNKNOWN');
  env.wallet.onSend = undefined;
  return prepared;
}
/** Another transaction of the same account, unknown to the journal. */
const spendElsewhere = (env, nonce) => { env.chain.broadcast({ from: ACCOUNT, to: OTHER, input: NOOP, value: '0', nonce: Number(nonce) }); env.chain.mine(2); };

// ---------- L03-1: the caller's last synchronous check ----------
test('L03-1 a refusal before the marker cancels the preparation without a marker or a send', async t => {
  for (const [label, guard] of [['false', () => false], ['throw', () => { throw Error('expired'); }], ['a promise', async () => true], ['not a function', null]]) {
    await t.test(label, t => withEnv(t, async env => {
      const prepared = val(await env.life.prepare(fund()));
      err(await env.life.submit(prepared, undefined, guard), 'CANCELLED');
      const record = await stored(env, prepared.intentId);
      assert.deepEqual([record.state, record.sendMarkedAt, record.submission.hash], ['failed', null, null]);
      assert.equal(env.wallet.sends, 0);
      err(await env.life.submit(prepared, undefined, () => true), 'CONFLICT');
      val(await env.life.prepare(fund())); // a fresh explicit review is free to go
    }));
  }
});
test('L03-1 a refusal after the marker sends nothing and never clears the marker', async t => {
  for (const [label, refuse] of [['false', () => false], ['throw', () => { throw Error('expired'); }]]) await t.test(label, t => withEnv(t, async env => {
    const prepared = val(await env.life.prepare(fund()));
    let calls = 0;
    err(await env.life.submit(prepared, undefined, () => ++calls === 1 || refuse()), 'BROADCAST_UNKNOWN');
    assert.equal(calls, 2); assert.equal(env.wallet.sends, 0);
    const record = await stored(env, prepared.intentId);
    assert.equal(record.state, 'broadcast-unknown'); assert.equal(typeof record.sendMarkedAt, 'number');
    err(await env.life.submit(prepared, undefined, () => true), 'CONFLICT');
    assert.equal(env.wallet.sends, 0);
  }));
});
test('L03-1 the check runs after the wallet preflight and the queue wait, then right before the send', t => withEnv(t, async env => {
  const events = []; let hold = null, current = true;
  const journal = { ...env.journal,
    list: async signal => { const gate = hold; if (gate) { events.push('held'); await gate; } return env.journal.list(signal); },
    markSending: (...args) => { events.push('mark'); return env.journal.markSending(...args); } };
  env.life.dispose();
  env.life = createEvmTxLifecycle({ journal, reader: env.chain.reader(), policy, retry,
    wallet: async args => { events.push(args.method); return env.wallet.request(args); } });
  await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 1 });
  const check = () => { events.push('check'); return current; };
  const waiting = val(await env.life.prepare(fund()));
  let release; hold = new Promise(resolve => { release = resolve; });
  const recovering = env.life.recover();
  const submitting = env.life.submit(waiting, undefined, check);
  while (!events.includes('eth_chainId')) await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(events.includes('check'), false, 'not evaluated before the queue wait is over');
  current = false; hold = null; release(); // the review expires while the send waits its turn
  err(await submitting, 'CANCELLED'); val(await recovering);
  assert.deepEqual([events.includes('mark'), env.wallet.sends, (await stored(env, waiting.intentId)).sendMarkedAt], [false, 0, null]);
  current = true;
  const live = val(await env.life.prepare(fund()));
  events.length = 0;
  val(await env.life.submit(live, undefined, check));
  assert.deepEqual(events, ['eth_accounts', 'eth_chainId', 'check', 'mark', 'check', 'eth_sendTransaction']);
}));
test('L03-1 a check that itself moves the wallet, aborts or disposes after the marker still prevents the send', async t => {
  for (const how of ['wallet', 'abort', 'dispose']) await t.test(how, t => withEnv(t, async env => {
    const prepared = val(await env.life.prepare(fund())), controller = new AbortController(); let calls = 0;
    err(await env.life.submit(prepared, controller.signal, () => {
      if (++calls === 2) { if (how === 'wallet') void env.life.walletChanged(null); else if (how === 'abort') controller.abort(); else env.life.dispose(); }
      return true;
    }), 'BROADCAST_UNKNOWN');
    assert.equal(env.wallet.sends, 0);
    assert.equal(typeof (await stored(env, prepared.intentId)).sendMarkedAt, 'number');
  }));
});
test('a cancel that could not be stored does not wedge the preparation in this instance', t => withEnv(t, async env => {
  let refuse = true;
  const observe = async (...args) => refuse ? { ok: false, error: { code: 'CONFLICT' } } : env.journal.observe(...args); // another tab moved the vault revision
  env.life.dispose();
  env.life = createEvmTxLifecycle({ journal: { ...env.journal, observe }, reader: env.chain.reader(), wallet: env.wallet.request, policy, retry });
  await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 1 });
  const prepared = val(await env.life.prepare(approve()));
  env.wallet.chainHex = '0x1'; err(await env.life.submit(prepared), 'WRONG_CHAIN'); env.wallet.chainHex = '0x7a69';
  refuse = false;
  assert.equal((await stored(env, prepared.intentId)).state, 'prepared');
  assert.deepEqual(val(await env.life.recover()), []);
  assert.equal((await stored(env, prepared.intentId)).state, 'failed');
  err(await env.life.submit(prepared), 'CONFLICT'); assert.equal(env.wallet.sends, 0);
}));

// ---------- FU-01-2 ----------
async function putIntent(env, intent) {
  const id = createHash('sha256').update(intent.intentId).digest('hex').slice(0, 32);
  val(await env.vault.commit(env.session.sessionId, env.journal.currentRevision(), [{ op: 'put', record: { id, kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(intent) } }]));
}
const solana = (env, action, seed) => ({ version: 2, intentId: Buffer.alloc(32, seed).toString('base64url'), account: '1'.repeat(32), action, state: 'prepared',
  binding: { chain: 'solana', networkId: 'local-sol', deploymentId: 'escrow-v1', tradeId: 'c'.repeat(64) }, walletGeneration: 0, expectedEscrowState: 'absent', preparedRequest: '{"x":1}',
  submission: { chain: 'solana', signature: null, blockhash: '1'.repeat(32), lastValidBlockHeight: '5' }, replacementOf: null, createdAt: 1, updatedAt: 1, sendMarkedAt: null, originProfileId: env.session.profileId });
test('FU-01-2 recover leaves stored Solana preparations listed and untouched and still cancels an unsent EVM approval', t => withEnv(t, async env => {
  const evm = val(await env.life.prepare(approve()));
  const foreign = [solana(env, 'approve', 1), solana(env, 'fund', 2)];
  for (const intent of foreign) await putIntent(env, intent);
  await start(env);
  assert.deepEqual(val(await env.life.recover()).map(intent => intent.intentId).sort(), foreign.map(intent => intent.intentId).sort());
  for (const intent of foreign) assert.deepEqual(await stored(env, intent.intentId), intent);
  assert.equal((await stored(env, evm.intentId)).state, 'failed');
  val(await env.life.prepare(fund()));
}));
test('FU-01-2 a damaged EVM record still fails recovery closed beside a Solana record', t => withEnv(t, async env => {
  const evm = val(await env.life.prepare(approve()));
  await putIntent(env, solana(env, 'approve', 1));
  env.life.dispose(); env.journal.dispose();
  env.journal = createLifecycleJournal({ vault: env.vault, session: env.session, validateCanonical: () => ({ ok: false, error: { code: 'INTEGRITY_FAILURE' } }) });
  env.life = createEvmTxLifecycle({ journal: env.journal, reader: env.chain.reader(), wallet: env.wallet.request, policy, retry });
  await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 1 });
  err(await env.life.recover(), 'INTEGRITY_FAILURE');
  assert.equal((await stored(env, evm.intentId)).state, 'prepared');
}));

// ---------- FU-01-1 ----------
test('FU-01-1 a missing body is retryable above the observed head and an integrity failure at or below it', async t => {
  for (const above of [true, false]) await t.test(above ? 'above' : 'at the head', t => withEnv(t, async env => {
    const prepared = val(await env.life.prepare(fund())); val(await env.life.submit(prepared));
    if (!above) env.chain.mine();
    const native = env.chain.reader();
    await withReader(env, { ...native, transaction: async () => ok(null),
      receipt: async hash => { if (env.chain.blocks.length === 1) env.chain.mine(); return native.receipt(hash); } });
    const before = await stored(env, prepared.intentId), writes = env.store.writes;
    const error = err(await env.life.reconcile(prepared.intentId), above ? 'UNAVAILABLE' : 'INTEGRITY_FAILURE');
    assert.equal(error.retryable, above);
    assert.deepEqual(await stored(env, prepared.intentId), before); assert.equal(env.store.writes, writes);
    assert.equal(env.journal.isTerminalVerified(prepared.intentId), false);
  }));
});
test('FU-01-1 a refused anchored nonce read is retryable only when the same call wrote nothing', t => withEnv(t, async env => {
  const prepared = val(await env.life.prepare(fund())); await start(env);
  env.chain.mine(policy.dropAfterBlocks);
  const native = env.chain.reader(), writes = env.store.writes;
  await withReader(env, { ...native, transactionCount: async (account, at) => typeof at === 'object' ? { ok: false, error: { code: 'UNAVAILABLE' } } : native.transactionCount(account, at) });
  assert.equal(err(await env.life.reconcile(prepared.intentId), 'UNAVAILABLE').retryable, false, 'this call cancelled the preparation');
  assert.equal((await stored(env, prepared.intentId)).state, 'failed'); assert.equal(env.store.writes, writes + 1);
  assert.equal(err(await env.life.reconcile(prepared.intentId), 'UNAVAILABLE').retryable, true, 'this call only read');
  assert.equal(env.store.writes, writes + 1);
}));

// ---------- FU-01-3 ----------
/** Every state the journal durably wrote for one intent. */
function recordStates(env, intentId) {
  const states = [], journal = { ...env.journal, observe: async (id, next, signal) => { const result = await env.journal.observe(id, next, signal); if (result.ok && id === intentId) states.push(result.value.state); return result; } };
  env.life.dispose();
  env.life = createEvmTxLifecycle({ journal, reader: env.chain.reader(), wallet: env.wallet.request, policy, retry });
  return states;
}
test('FU-01-3 an expired send whose nonce something else used reads replaced, not reorged', async t => {
  for (const known of [false, true]) await t.test(known ? 'recorded hash' : 'no hash', t => withEnv(t, async env => {
    let prepared;
    if (known) { prepared = val(await env.life.prepare(fund())); env.chain.drop(val(await env.life.submit(prepared)).hash); }
    else prepared = await lostSend(env, fund());
    env.chain.mine(policy.dropAfterBlocks);
    assert.equal((await outcome(env, prepared.intentId)).intent.state, 'expired');
    const marker = (await stored(env, prepared.intentId)).sendMarkedAt;
    spendElsewhere(env, prepared.request.nonce);
    const states = recordStates(env, prepared.intentId);
    await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 1 });
    const result = await outcome(env, prepared.intentId);
    assert.deepEqual([result.outcome, result.intent.state, result.intent.sendMarkedAt], ['replaced', 'replaced', marker]);
    assert.deepEqual(states, ['reorged', 'replaced'], 'the reviewed transition table is not widened');
    assert.equal(env.journal.isTerminalVerified(prepared.intentId), false, 'no authority from the pass that changed the label');
    err(await env.life.prepare(fund()), 'CONFLICT'); // still only an explicit successor
    val(await env.life.prepare(fund({ supersedes: prepared.intentId })));
    assert.equal(env.wallet.sends, 1);
  }));
});
test('FU-01-3 an expired hashless approval keeps its label but no authority when an unknown transaction used its nonce', t => withEnv(t, async env => {
  const prepared = await lostSend(env, approve());
  env.chain.mine(policy.dropAfterBlocks);
  assert.equal((await outcome(env, prepared.intentId)).intent.state, 'expired');
  assert.equal(env.journal.isTerminalVerified(prepared.intentId), true);
  spendElsewhere(env, prepared.request.nonce); // could be this approval: its allowance effect is not observable here
  const before = await stored(env, prepared.intentId), result = await outcome(env, prepared.intentId);
  assert.deepEqual([result.outcome, result.intent.state], ['pending', 'expired']);
  assert.deepEqual(await stored(env, prepared.intentId), before);
  assert.equal(env.journal.isTerminalVerified(prepared.intentId), false);
  err(await env.life.prepare(approve()), 'CONFLICT');
  err(await env.life.prepare(approve({ supersedes: prepared.intentId })), 'CONFLICT');
}));
test('FU-01-3 a cancelled value-moving preparation is classified after a restart without reading reorged', async t => {
  for (const used of [false, true]) await t.test(used ? 'nonce used elsewhere' : 'nonce unused', t => withEnv(t, async env => {
    const prepared = val(await env.life.prepare(fund()));
    await env.life.walletChanged(null); await start(env);
    if (used) spendElsewhere(env, prepared.request.nonce);
    else {
      const early = await outcome(env, prepared.intentId);
      assert.deepEqual([early.outcome, early.intent.state], ['pending', 'failed']);
      assert.equal(env.journal.isTerminalVerified(prepared.intentId), false, 'never-sent metadata grants a value-moving action nothing');
      err(await env.life.prepare(fund()), 'CONFLICT');
      env.chain.mine(policy.dropAfterBlocks);
    }
    const result = await outcome(env, prepared.intentId);
    assert.deepEqual([result.outcome, result.intent.state], used ? ['replaced', 'replaced'] : ['dropped', 'expired']);
  }));
});
test('FU-01-3 canonical contradictions still read reorged: a visible effect, a receipt and a nonce that rolled back', async t => {
  await t.test('visible effect', t => withEnv(t, async env => {
    const prepared = await lostSend(env, fund());
    env.chain.mine(policy.dropAfterBlocks); await outcome(env, prepared.intentId);
    spendElsewhere(env, prepared.request.nonce); env.chain.escrow.fill('funded', -2);
    assert.equal((await outcome(env, prepared.intentId)).intent.state, 'reorged');
    assert.equal(env.journal.isTerminalVerified(prepared.intentId), false);
  }));
  await t.test('receipt of the dropped transaction', t => withEnv(t, async env => {
    const prepared = val(await env.life.prepare(fund())), sent = val(await env.life.submit(prepared)), tx = { ...env.chain.txs.get(sent.hash) };
    env.chain.drop(sent.hash); env.chain.mine(policy.dropAfterBlocks); await outcome(env, prepared.intentId);
    env.chain.txs.set(sent.hash, tx); env.chain.pool.push(sent.hash); env.chain.mine(2);
    assert.equal((await outcome(env, prepared.intentId)).intent.state, 'reorged');
    assert.equal((await outcome(env, prepared.intentId)).intent.state, 'confirmed');
  }));
  await t.test('nonce rolled back', t => withEnv(t, async env => {
    const prepared = await lostSend(env, fund());
    env.chain.mine(policy.dropAfterBlocks); spendElsewhere(env, prepared.request.nonce);
    assert.equal((await outcome(env, prepared.intentId)).intent.state, 'replaced');
    env.chain.reorg(2); env.chain.pool.length = 0; env.chain.txs.clear(); env.chain.mine(3);
    assert.equal((await outcome(env, prepared.intentId)).intent.state, 'reorged');
  }));
});

// ---------- L05-2 ----------
/** Rewrites one stored record the way another profile or an older build could have left it, then restarts. */
async function rewriteStored(env, intentId, change) {
  for (const row of val(await env.vault.list(env.session.sessionId, 'journal'))) {
    const intent = decodeIntentPayload(row.payload);
    if (intent.intentId === intentId) val(await env.vault.commit(env.session.sessionId, env.journal.currentRevision(), [{ op: 'put', record: { ...row, payload: encodeIntentPayload(change(intent)) } }]));
  }
  await start(env);
}
test('L05-2 a finalized transaction with the same call and nonce never proves a marked or legacy hashless approval was not included', async t => {
  for (const [label, data, change, settled] of [
    ['marked, same call', '0x01', item => ({ ...item, state: 'broadcast-unknown', sendMarkedAt: item.updatedAt }), false],
    ['legacy, same call', '0x01', ({ sendMarkedAt, originProfileId, ...item }) => ({ ...item, version: 1 }), false],
    ['restored without a marker, same call', '0x01', item => ({ ...item, originProfileId: 'ab'.repeat(16) }), true],
    ['marked, other call', '0x02', item => ({ ...item, state: 'broadcast-unknown', sendMarkedAt: item.updatedAt }), true],
  ]) await t.test(label, t => withEnv(t, async env => {
    const ours = val(await env.life.prepare(approve()));
    await start(env); val(await env.life.recover());
    const other = val(await env.life.prepare(approve({ binding: trade2, call: { to: OTHER, data, value: '0' } })));
    assert.equal(other.request.nonce, ours.request.nonce);
    val(await env.life.submit(other)); env.chain.mine(2);
    await rewriteStored(env, ours.intentId, change);
    const before = await stored(env, ours.intentId);
    assert.equal((await outcome(env, ours.intentId)).outcome === 'replaced', false, 'not settled before finality');
    env.chain.finalized = env.chain.latest().number;
    for (let i = 0; i < 2; i++) await outcome(env, ours.intentId);
    const record = await stored(env, ours.intentId);
    assert.equal(record.state === 'failed' && env.journal.isTerminalVerified(ours.intentId), settled);
    assert.deepEqual([record.submission.hash, record.sendMarkedAt], [null, before.sendMarkedAt]);
    const next = await env.life.prepare(approve());
    if (settled) val(next); else err(next, 'CONFLICT');
  }));
});

// ---------- F1 for calls without an escrow effect ----------
test('F1 an approval whose body is served as mined is never replaced because its receipt is missing', async t => {
  for (const mined of [true, false]) await t.test(mined ? 'body served as mined' : 'no body', t => withEnv(t, async env => {
    const prepared = val(await env.life.prepare(approve())), sent = val(await env.life.submit(prepared));
    env.chain.mine(2); env.chain.finalized = env.chain.latest().number;
    const native = env.chain.reader();
    await withReader(env, { ...native, receipt: async () => ok(null), transaction: async hash => mined ? native.transaction(hash) : ok(null) });
    const result = await outcome(env, prepared.intentId);
    assert.deepEqual([result.outcome, result.intent.submission.hash], [mined ? 'pending' : 'replaced', sent.hash]);
    assert.equal(env.journal.isTerminalVerified(prepared.intentId), !mined);
    await start(env);
    if (mined) assert.equal((await outcome(env, prepared.intentId)).outcome, 'finalized');
  }));
});

// ---------- D9: why an unmarked value-moving preparation keeps its nonce hold ----------
test('D9 a rolled-back local row shows an unmarked local release that was in fact sent, so its nonce stays held', t => withEnv(t, async env => {
  env.chain.escrow = ['funded'];
  const prepared = val(await env.life.prepare(settle('release')));
  const rows = structuredClone([...env.store.rows]);
  env.wallet.onSend = () => h('accepted by the wallet, not visible to this node');
  val(await env.life.submit(prepared)); env.wallet.onSend = undefined;
  // The same profile row comes back from before the marker (a browser-profile or disk snapshot). The profile ID is unchanged.
  env.life.dispose(); env.journal.dispose(); env.vault.dispose();
  env.store.rows = new Map(rows);
  env.vault = new EncryptedVaultService(env.store, crypto, { lifecycle: false });
  env.session = val(await env.vault.unlock(env.session.profileId, pass)); await start(env);
  val(await env.life.recover());
  const record = await stored(env, prepared.intentId);
  assert.deepEqual([record.state, record.sendMarkedAt, env.journal.hasLocalPreparation(record)], ['prepared', null, true], 'the record alone looks never sent');
  err(await env.life.prepare(settle('release', { binding: trade2 })), 'CONFLICT');
  assert.equal(env.wallet.sends, 1);
}));

// ---------- Review: a refined label must stay readable beside its successor ----------
test('review: a lost fund superseded by an approval at its nonce never blocks the exit once a later fund is visible', t => withEnv(t, async env => {
  const lost = await lostSend(env, fund());
  env.chain.mine(policy.dropAfterBlocks);
  assert.equal((await outcome(env, lost.intentId)).intent.state, 'expired');
  const approval = val(await env.life.prepare(approve({ supersedes: lost.intentId })));
  assert.equal(approval.request.nonce, lost.request.nonce);
  val(await env.life.submit(approval)); env.chain.mine(2); env.chain.finalized = env.chain.latest().number;
  assert.equal((await outcome(env, approval.intentId)).outcome, 'finalized');
  const funding = val(await env.life.prepare(fund()));
  val(await env.life.submit(funding)); env.chain.mine(2); env.chain.finalized = env.chain.latest().number;
  assert.equal((await outcome(env, funding.intentId)).outcome, 'finalized');
  for (let i = 0; i < 3; i++) {
    const result = await outcome(env, lost.intentId);
    assert.deepEqual([result.outcome, result.intent.state], ['dropped', 'expired']);
    assert.equal(env.journal.isTerminalVerified(lost.intentId), true);
  }
  val(await env.life.prepare(settle('release')));
}));
test('review: a replaced send whose nonce rolled back never reads expired beside a successor at a later nonce', t => withEnv(t, async env => {
  const lost = await lostSend(env, fund());
  spendElsewhere(env, lost.request.nonce);
  assert.equal((await outcome(env, lost.intentId)).intent.state, 'replaced');
  const next = val(await env.life.prepare(fund({ supersedes: lost.intentId }))), sent = val(await env.life.submit(next));
  env.chain.reorg(2);
  for (const hash of [...env.chain.pool]) if (hash !== sent.hash) env.chain.drop(hash); // the other transaction left the chain and the pool
  env.chain.mine(policy.dropAfterBlocks + 1);
  for (let i = 0; i < 3; i++) {
    const result = await outcome(env, lost.intentId);
    assert.equal(result.intent.state, 'reorged');
    assert.equal(env.journal.isTerminalVerified(lost.intentId), false);
  }
  err(await env.life.prepare(fund()), 'CONFLICT');
  spendElsewhere(env, lost.request.nonce); env.chain.mine(2); env.chain.finalized = env.chain.latest().number;
  assert.equal(env.chain.escrow.at(-1), 'funded');
  assert.equal((await outcome(env, next.intentId)).outcome, 'finalized');
  await outcome(env, lost.intentId);
  assert.equal((await outcome(env, lost.intentId)).intent.state, 'replaced');
  val(await env.life.prepare(settle('release')));
  assert.equal(env.wallet.sends, 2);
}));
test('review: an expired hashless fund does not keep its settled label while something is pending at its nonce', t => withEnv(t, async env => {
  const lost = await lostSend(env, fund());
  env.chain.mine(policy.dropAfterBlocks);
  assert.equal((await outcome(env, lost.intentId)).intent.state, 'expired');
  // The lost send was broadcast after all. State-only readers must not treat it as settled: it can still fund the escrow.
  env.chain.broadcast({ from: ACCOUNT, to: ESCROW, input: FUND, value: '1000', nonce: Number(lost.request.nonce) });
  assert.equal((await outcome(env, lost.intentId)).intent.state, 'reorged');
  assert.equal(env.journal.isTerminalVerified(lost.intentId), false);
  env.chain.mine(2); env.chain.finalized = env.chain.latest().number;
  assert.equal((await outcome(env, lost.intentId)).intent.state, 'finalized');
  val(await env.life.prepare(settle('release')));
  assert.equal(env.wallet.sends, 1);
}));
