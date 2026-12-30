import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { EvmChainReader } from '../../chain-evm/src/reader.ts';
import { EncryptedVaultService } from '../../storage/src/vault-service.ts';
import { createEip1193ChainReader } from '../../wallet/src/evm-submit.ts';
import { createLifecycleJournal } from '../src/intent-journal.ts';
import { createReadRetrier } from '../src/read-retry.ts';
import { createEvmTxLifecycle, evmFinalityPolicy } from '../src/tx-lifecycle.ts';

// One JSON-RPC node serves both EVM readers of the client: the lifecycle reader, whose results are journaled, and the
// evidence reader, which binds a receipt below its finalized anchor by walking parent hashes and never journals.
const h = label => `0x${createHash('sha256').update(String(label)).digest('hex')}`;
const q = value => `0x${BigInt(value).toString(16)}`, word = value => BigInt(value).toString(16).padStart(64, '0');
const ESCROW = `0x${'ee'.repeat(20)}`, ACCOUNT = `0x${'a1'.repeat(20)}`, BUYER = `0x${'b2'.repeat(20)}`, CODE = '0x60006000';
const SELECTOR = '0x12345678', FIRST = 'ab'.repeat(32), SECOND = 'cd'.repeat(32);
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
class Node {
  blocks = [{ number: 0, hash: h('b0'), parentHash: h('none') }]; finalized = 0; txs = new Map(); calls = [];
  /** Per-test provider behaviour: `undefined` leaves the honest answer in place. */
  answer = () => undefined;
  latest() { return this.blocks.at(-1); }
  mine(count = 1) {
    for (let i = 0; i < count; i++) {
      const number = this.blocks.length;
      this.blocks.push({ number, hash: h(`b${number}`), parentHash: this.latest().hash });
      for (const tx of this.txs.values()) tx.block ??= number;
    }
  }
  header(number) { const block = this.blocks[number]; return block ? { number: q(number), hash: block.hash, parentHash: block.parentHash, timestamp: q(100 + number) } : null; }
  at(anchor) {
    assert.deepEqual(Object.keys(anchor), ['blockHash', 'requireCanonical']); assert.equal(anchor.requireCanonical, true);
    return this.blocks.find(block => block.hash === anchor.blockHash)?.number ?? refuse(-32000, 'hash is not currently canonical');
  }
  honest(method, params) {
    const tx = this.txs.get(params[0]);
    switch (method) {
      case 'eth_chainId': return '0x7a69';
      case 'eth_getBlockByNumber': return this.header(params[0] === 'latest' ? this.latest().number : params[0] === 'finalized' ? this.finalized : Number(params[0]));
      case 'eth_getCode': this.at(params[1]); return CODE;
      case 'eth_call': {
        const number = this.at(params[1]), tradeId = params[0].data.slice(10);
        const funded = [...this.txs.values()].some(entry => entry.input.endsWith(tradeId) && entry.block !== null && entry.block <= number);
        return `0x${(funded ? [ACCOUNT, 9000, 1, BUYER, 0, 1000] : [0, 0, 0, 0, 0, 0]).map(word).join('')}`;
      }
      case 'eth_getTransactionCount': {
        const number = params[1] === 'pending' ? Infinity : this.at(params[1]);
        return q([...this.txs.values()].filter(entry => number === Infinity || entry.block !== null && entry.block <= number).length);
      }
      case 'eth_getTransactionByHash': return tx ? { hash: params[0], from: ACCOUNT, to: ESCROW, nonce: q(tx.nonce), input: tx.input, value: tx.value,
        blockNumber: tx.block === null ? null : q(tx.block), blockHash: tx.block === null ? null : this.blocks[tx.block].hash } : null;
      case 'eth_getTransactionReceipt': return tx && tx.block !== null ? { transactionHash: params[0], from: ACCOUNT, to: ESCROW, status: '0x1',
        blockNumber: q(tx.block), blockHash: this.blocks[tx.block].hash } : null;
      default: return refuse(4200, 'unsupported');
    }
  }
  request(from) {
    return async ({ method, params = [] }) => {
      this.calls.push({ from, method, params });
      const answer = this.answer({ from, method, params });
      return answer === undefined ? this.honest(method, params) : answer;
    };
  }
  asked(from, method) { return this.calls.filter(call => call.from === from && call.method === method).map(call => call.params); }
}

class Store {
  rows = new Map(); writes = 0;
  async get(id) { return structuredClone(this.rows.get(id)); }
  async add(row) { this.rows.set(row.profileId, structuredClone(row)); this.writes++; }
  async compareAndSwap(expected, next, options) {
    options?.assertCurrent?.();
    assert.deepEqual(this.rows.get(expected.profileId), expected);
    this.rows.set(next.profileId, structuredClone(next)); this.writes++;
  }
  subscribeInvalidation() { return () => {}; }
}
const val = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const err = (result, code) => { assert.equal(result.ok, false, JSON.stringify(result)); assert.equal(result.error.code, code); return result.error; };
const retry = createReadRetrier({ now: () => performance.now(), random: () => 0, schedule(callback, delay) { const timer = setTimeout(callback, delay); return () => clearTimeout(timer); } });
const policy = evmFinalityPolicy({ chain: 'evm', finality: { kind: 'evm-finalized-tag' } }, 2, 5);
const binding = tradeId => ({ chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-local-v1', tradeId });

async function setup(t) {
  const node = new Node(), store = new Store(), vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
  const session = val(await vault.create('receipt walk fixture passphrase')), authorized = [];
  const native = createLifecycleJournal({ vault, session, validateCanonical: () => ({ ok: true, value: undefined }) });
  const journal = { ...native, authorizeTerminal: (intentId, transition, signal) => { authorized.push([intentId, transition.state]); return native.authorizeTerminal(intentId, transition, signal); } };
  const env = { node, store, journal, authorized, sends: 0, loseReply: false };
  const wallet = async ({ method, params }) => {
    if (method === 'eth_accounts') return [ACCOUNT];
    if (method === 'eth_chainId') return '0x7a69';
    assert.equal(method, 'eth_sendTransaction');
    const hash = env.lastHash = h(`tx-${++env.sends}`);
    node.txs.set(hash, { nonce: Number(params[0].nonce), input: params[0].data, value: params[0].value, block: null });
    if (env.loseReply) throw new Error('lost reply');
    return hash;
  };
  env.life = createEvmTxLifecycle({ journal, reader: createEip1193ChainReader({ request: node.request('lifecycle'), escrow: ESCROW }), wallet, policy, retry });
  await env.life.walletChanged({ account: ACCOUNT, chainId: '31337', generation: 1 });
  const network = { id: 'local-evm', chain: 'evm', chainIdentity: '31337', genesisHash: node.blocks[0].hash, finality: { kind: 'evm-finalized-tag' }, assets: [{ id: 'native', kind: 'native', address: null }] };
  const deployment = { id: 'escrow-local-v1', address: ESCROW, supportedAssetIds: ['native'],
    runtime: { kind: 'evm-code', keccak256: Buffer.from(keccak_256(Buffer.from(CODE.slice(2), 'hex'))).toString('hex'), upgradeable: false } };
  const evidence = new EvmChainReader({ rpc: { request: node.request('evidence') }, registry: { network: () => network, deployment: () => deployment } });
  t.after(() => { evidence.dispose(); env.life.dispose(); native.dispose(); vault.dispose(); });
  /** Prepares and sends one fund. Exactly one wallet send; a lost reply leaves no recorded hash. */
  env.fund = async tradeId => {
    const prepared = val(await env.life.prepare({ binding: binding(tradeId), action: 'fund', expectedEscrowState: 'absent', call: { to: ESCROW, data: SELECTOR + tradeId, value: '1000' } }));
    const sent = await env.life.submit(prepared);
    if (env.loseReply) err(sent, 'BROADCAST_UNKNOWN'); else val(sent);
    return { intentId: prepared.intentId, tradeId, hash: env.lastHash };
  };
  env.walk = sent => evidence.receipt(binding(sent.tradeId), { hash: sent.hash, from: ACCOUNT, to: ESCROW, data: SELECTOR + sent.tradeId, value: '1000' });
  env.stored = async sent => val(await journal.list()).find(intent => intent.intentId === sent.intentId);
  return env;
}
const observedTip = node => [ACCOUNT, { blockHash: node.latest().hash, requireCanonical: true }];

/** The intent, the vault and terminal authority are exactly as before the read. */
async function unchanged(env, sent, before, writes, label) {
  assert.deepEqual(await env.stored(sent), before, label); assert.equal(env.store.writes, writes, `${label}: no journal write`);
  assert.deepEqual(env.authorized, [], label); assert.equal(env.journal.isTerminalVerified(sent.intentId), false, label);
}

test('one refresh: a receipt above the observed head records nothing while a receipt below the anchor is proven by the walk', async t => {
  const env = await setup(t), { node } = env;
  const below = await env.fund(FIRST);
  node.mine(5);
  assert.equal(val(await env.life.reconcile(below.intentId)).outcome, 'confirmed');
  const above = await env.fund(SECOND), before = await env.stored(above);
  node.finalized = 4;
  // Mined between the head read and the receipt read of its own reconcile.
  let advance = true;
  node.answer = ({ from, method, params }) => {
    if (advance && from === 'lifecycle' && method === 'eth_getTransactionReceipt' && params[0] === above.hash) { advance = false; node.mine(); }
  };
  assert.equal(val(await env.life.reconcile(below.intentId)).outcome, 'finalized', 'settled by its own receipt at or below finality');
  const writes = env.store.writes; node.calls.length = 0;
  assert.equal(err(await env.life.reconcile(above.intentId), 'UNAVAILABLE').retryable, true);
  assert.equal(advance, false); assert.deepEqual(node.asked('lifecycle', 'eth_getTransactionCount'), [], 'a moving tip never becomes a nonce question');
  assert.deepEqual(await env.stored(above), before); assert.equal(env.store.writes, writes);
  assert.deepEqual(env.authorized, [[below.intentId, 'finalized']]); assert.equal(env.journal.isTerminalVerified(above.intentId), false);

  node.calls.length = 0;
  const proven = val(await env.walk(below));
  assert.deepEqual([proven.kind, proven.succeeded, proven.anchor.height], ['finalized', true, '1']);
  assert.deepEqual(node.asked('evidence', 'eth_getBlockByNumber').map(([tag]) => tag), ['0x0', 'finalized', '0x3', '0x2', '0x1', '0x4'], 'every link from the anchor down');
  assert.equal(val(await env.walk(above)).kind, 'pending', 'above the anchor nothing is final');

  assert.equal(val(await env.life.reconcile(above.intentId)).outcome, 'pending', 'one stable tip, one confirmation');
  node.mine(2); node.finalized = 7;
  assert.equal(val(await env.life.reconcile(above.intentId)).outcome, 'finalized');
  assert.equal(val(await env.walk(above)).kind, 'finalized'); assert.equal(env.sends, 2, 'nothing is resent');
});

test('a refused block-anchored nonce read records nothing even when the parent walk proves the receipt', async t => {
  for (const known of [true, false]) await t.test(known ? 'recorded hash, receipt omitted' : 'lost wallet reply', async t => {
    const env = await setup(t), { node } = env, label = known ? 'known hash' : 'hashless';
    env.loseReply = !known;
    const sent = await env.fund(FIRST);
    node.mine(5); node.finalized = 4;
    const omitted = ({ from, method }) => from === 'lifecycle' && (method === 'eth_getTransactionReceipt' || method === 'eth_getTransactionByHash') ? null : undefined;
    node.answer = input => input.method === 'eth_getTransactionCount' && typeof input.params[1] === 'object' ? refuse(-32602, 'invalid argument 1') : omitted(input);
    const before = await env.stored(sent), writes = env.store.writes; node.calls.length = 0;
    assert.equal(val(await env.walk(sent)).kind, 'finalized', 'the walk alone succeeds');
    assert.equal(err(await env.life.reconcile(sent.intentId), 'UNAVAILABLE').retryable, true);
    const asked = node.asked('lifecycle', 'eth_getTransactionCount');
    assert.ok(asked.length > 0); for (const params of asked) assert.deepEqual(params, observedTip(node), 'no tag fallback');
    await unchanged(env, sent, before, writes, label);

    // With the anchored read answered, the visible effect keeps a missing receipt from ever meaning "replaced".
    node.answer = omitted;
    const result = val(await env.life.reconcile(sent.intentId));
    assert.deepEqual([result.outcome, result.evidence], known ? ['pending', 'nonce'] : ['finalized', 'escrow-effect']);
    assert.equal(env.sends, 1, 'nothing is resent');
  });
});

test('a parent walk that fails closed stays without terminal authority when the anchored nonce read succeeds', async t => {
  const fork = number => ({ number: q(number), hash: h(`fork${number}`), parentHash: h('fork'), timestamp: q(100 + number) });
  for (const [label, broken, code, height] of [
    ['a link below the anchor is missing', tag => tag === '0x2' ? null : undefined, 'INTEGRITY_FAILURE', 4],
    ['a link comes from another fork', tag => tag === '0x2' ? fork(2) : undefined, 'INTEGRITY_FAILURE', 4],
    ['the receipt lies deeper than the walk bound', () => undefined, 'UNAVAILABLE', 258],
  ]) await t.test(label, async t => {
    const env = await setup(t), { node } = env, sent = await env.fund(FIRST);
    node.mine(height + 1); node.finalized = height;
    const link = ({ method, params }) => method === 'eth_getBlockByNumber' ? broken(params[0]) : undefined;
    node.answer = input => input.from === 'lifecycle' && (input.method === 'eth_getTransactionReceipt' || input.method === 'eth_getTransactionByHash') ? null : link(input);
    const before = await env.stored(sent), writes = env.store.writes; node.calls.length = 0;
    err(await env.walk(sent), code);
    const result = val(await env.life.reconcile(sent.intentId));
    assert.deepEqual([result.outcome, result.evidence, result.escrowState], ['pending', 'nonce', 'funded'], 'consumed nonce and no receipt, but the fund is visible');
    assert.deepEqual(node.asked('lifecycle', 'eth_getTransactionCount'), [observedTip(node)]);
    await unchanged(env, sent, before, writes, label);
  });

  await t.test('the header at the receipt height comes from another fork', async t => {
    const env = await setup(t), { node } = env, sent = await env.fund(FIRST);
    node.mine(5); node.finalized = 4;
    node.answer = ({ method, params }) => method === 'eth_getBlockByNumber' && params[0] === '0x1' ? fork(1) : undefined;
    err(await env.walk(sent), 'INTEGRITY_FAILURE');
    const result = val(await env.life.reconcile(sent.intentId));
    assert.deepEqual([result.outcome, result.intent.state, result.intent.submission.hash], ['reorged', 'reorged', sent.hash], 'an unresolved state that keeps the hash');
    assert.deepEqual(env.authorized, []); assert.equal(env.journal.isTerminalVerified(sent.intentId), false);
    node.answer = () => undefined;
    assert.equal(val(await env.walk(sent)).kind, 'finalized');
    assert.equal(val(await env.life.reconcile(sent.intentId)).outcome, 'finalized', 'complete canonical proof settles it');
    assert.deepEqual(env.authorized, [[sent.intentId, 'finalized']]); assert.equal(env.sends, 1);
  });
});

// Characterization: the two readers prove inclusion differently. The lifecycle asks for the canonical header at the receipt
// height and at the finalized head; it does not walk the links between them, so a broken link there does not hold a served receipt.
test('a served receipt whose parent walk fails is still settled by its own canonical header and the finalized head', async t => {
  const env = await setup(t), { node } = env, sent = await env.fund(FIRST);
  node.mine(5); node.finalized = 4;
  node.answer = ({ method, params }) => method === 'eth_getBlockByNumber' && params[0] === '0x2' ? null : undefined;
  node.calls.length = 0;
  err(await env.walk(sent), 'INTEGRITY_FAILURE');
  const result = val(await env.life.reconcile(sent.intentId));
  assert.deepEqual([result.outcome, result.evidence, result.intent.submission.hash], ['finalized', 'receipt', sent.hash]);
  const headers = node.asked('lifecycle', 'eth_getBlockByNumber').map(([tag]) => tag);
  assert.ok(headers.includes('0x1') && headers.includes('0x4'), 'receipt height and finalized head are both read back');
  assert.equal(headers.includes('0x2'), false, 'the missing link was never consulted');
  assert.deepEqual(env.authorized, [[sent.intentId, 'finalized']]); assert.equal(env.sends, 1);
});
