import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EncryptedVaultService } from '../../../packages/storage/src/vault-service.ts';
import { VaultStorageError } from '../../../packages/storage/src/idb-vault-store.ts';
import {
  LIFECYCLE_TRANSITIONS,
  createIntentJournal,
  createLifecycleJournal,
} from '../../../packages/domain/src/intent-journal.ts';
import {
  evmFinalityPolicy,
  createEvmTxLifecycle,
} from '../../../packages/domain/src/tx-lifecycle.ts';
import { encodeIntentPayload, MAX_REVISION } from '../../../packages/schemas/index.ts';

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randBytes(rng, length) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = Math.floor(rng() * 256);
  return out;
}

function toHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function randHex(rng, bytes) {
  return toHex(randBytes(rng, bytes));
}

function randAddress(rng) {
  const b = randBytes(rng, 20);
  if (b.every(x => x === 0)) b[19] = 1;
  return `0x${toHex(b)}`;
}

function b64url(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

function sha256Hex(label) {
  return `0x${createHash('sha256').update(String(label)).digest('hex')}`;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class MemoryVaultStore {
  rows = new Map();
  listeners = new Set();
  writes = 0;
  nextFailure = null;
  onAfterCommit = null;
  async get(id) {
    const row = this.rows.get(id);
    return row === undefined ? undefined : structuredClone(row);
  }
  async listProfileIds() {
    return { profileIds: [...this.rows.keys()], truncated: false };
  }
  async add(row) {
    this.rows.set(row.profileId, structuredClone(row));
    this.writes++;
  }
  async compareAndSwap(expected, next, options) {
    options?.assertCurrent?.();
    if (options?.signal?.aborted) throw new VaultStorageError('CANCELLED');
    if (JSON.stringify(this.rows.get(expected.profileId)) !== JSON.stringify(expected)) {
      throw new VaultStorageError('CONFLICT');
    }
    if (this.nextFailure) {
      const code = this.nextFailure;
      this.nextFailure = null;
      throw new VaultStorageError(code);
    }
    this.rows.set(next.profileId, structuredClone(next));
    this.writes++;
    if (this.onAfterCommit) {
      const fn = this.onAfterCommit;
      this.onAfterCommit = null;
      fn();
    }
  }
  async addWithSource(source, next) {
    if (JSON.stringify(this.rows.get(source.profileId)) !== JSON.stringify(source)) {
      throw new VaultStorageError('CONFLICT');
    }
    this.rows.set(next.profileId, structuredClone(next));
    this.writes++;
  }
  subscribeInvalidation(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

const PASS = 'tx-lifecycle-pbt-passphrase';

function makeFaultVaultProxy(vault) {
  let nextWriteFault = null;
  return {
    armWriteFault(code) { nextWriteFault = code; },
    captureSession: (session, onRevoked) => vault.captureSession(session, onRevoked),
    read: (sessionId, id) => vault.read(sessionId, id),
    list: (sessionId, filter) => vault.list(sessionId, filter),
    commit: async (sessionId, rev, mutations, signal, assertCurrent) => {
      if (nextWriteFault !== null && mutations.length > 0) {
        const code = nextWriteFault;
        nextWriteFault = null;
        return { ok: false, error: { code, retryable: false, message: 'injected fault' } };
      }
      return vault.commit(sessionId, rev, mutations, signal, assertCurrent);
    },
  };
}

const deterministicRetry = async (operation, opts) => {
  if (opts.signal.aborted || (opts.isCurrent && !opts.isCurrent())) {
    return { ok: false, error: { code: 'CANCELLED', operationId: opts.operationId, readOnly: true, message: 'cancelled', retryable: false } };
  }
  const first = await operation(opts.signal);
  if (
    !first.ok &&
    first.error?.code === 'UNAVAILABLE' &&
    first.error?.readOnly !== false &&
    !opts.signal.aborted &&
    (!opts.isCurrent || opts.isCurrent())
  ) {
    return operation(opts.signal);
  }
  return first;
};

class ScriptedEvmChain {
  constructor(escrow, account) {
    this.escrow = escrow;
    this.account = account;
    this.chainId = '31337';
    this.blocks = [{ number: 0, hash: sha256Hex('b0') }];
    this.escrowStates = ['absent'];
    this.finalized = 0;
    this.nonces = new Map();
    this.txs = new Map();
    this.pool = [];
    this.fork = 0;
    this.seq = 0;
    this.reads = 0;
    this.staleReceiptHash = null;
    this.overrides = {};
    this.includeReceiptDetails = false;
  }
  latest() {
    return this.blocks.at(-1);
  }
  nonce(account) {
    return this.nonces.get(account) ?? 0;
  }
  broadcast(tx) {
    const hash = sha256Hex(`tx-${this.account}-${++this.seq}-${this.fork}`);
    this.txs.set(hash, { gas: 1, ...tx, hash, block: null, status: null, txIndex: null });
    this.pool.push(hash);
    return hash;
  }
  mine(count = 1, { fundData = '0xf00d', revertData = '0xdead', releaseData = '0xbeef', refundData = '0xcafe' } = {}) {
    for (let i = 0; i < count; i++) {
      const number = this.blocks.length;
      let state = this.escrowStates.at(-1);
      const ordered = this.pool.map(hash => this.txs.get(hash)).sort((a, b) => a.nonce - b.nonce || b.gas - a.gas);
      let idx = 0;
      for (const tx of ordered) {
        if (tx.block !== null || tx.nonce !== this.nonce(tx.from)) continue;
        tx.block = number;
        tx.txIndex = String(idx++);
        this.nonces.set(tx.from, tx.nonce + 1);
        if (tx.input === revertData || (tx.input === fundData && state !== 'absent')) {
          tx.status = 'reverted';
        } else {
          tx.status = 'success';
          if (tx.input === fundData && tx.to === this.escrow) state = 'funded';
          else if (tx.input === releaseData && tx.to === this.escrow) state = 'released';
          else if (tx.input === refundData && tx.to === this.escrow) state = 'refunded';
        }
      }
      for (const hash of [...this.pool]) {
        const tx = this.txs.get(hash);
        if (tx.block !== null) this.pool.splice(this.pool.indexOf(hash), 1);
        else if (tx.nonce < this.nonce(tx.from)) {
          this.pool.splice(this.pool.indexOf(hash), 1);
          this.txs.delete(hash);
        }
      }
      this.blocks.push({ number, hash: sha256Hex(`b${number}-${this.fork}`) });
      this.escrowStates.push(state);
    }
  }
  reorg(depth) {
    this.fork++;
    const cut = this.blocks.length - depth;
    for (const tx of this.txs.values()) {
      if (tx.block !== null && tx.block >= cut) {
        tx.block = null;
        tx.status = null;
        tx.txIndex = null;
        this.pool.push(tx.hash);
        this.nonces.set(tx.from, Math.min(this.nonce(tx.from), tx.nonce));
      }
    }
    this.blocks.length = cut;
    this.escrowStates.length = cut;
    this.finalized = Math.min(this.finalized, cut - 1);
  }
  drop(hash) {
    this.pool = this.pool.filter(h => h !== hash);
    this.txs.delete(hash);
  }
  reader() {
    const okVal = value => ({ ok: true, value });
    const wrap = async (name, args, fn) => {
      this.reads++;
      if (this.overrides[name]) {
        const out = await this.overrides[name](...args);
        if (out !== undefined) return out;
      }
      return okVal(fn());
    };
    const txView = tx => {
      if (!tx) return null;
      const base = {
        hash: tx.hash,
        from: tx.from,
        to: tx.to,
        nonce: String(tx.nonce),
        input: tx.input,
        value: tx.value,
        blockNumber: tx.block === null ? null : String(tx.block),
      };
      if (this.includeReceiptDetails && tx.block !== null) {
        base.blockHash = this.blocks[tx.block].hash;
        base.transactionIndex = tx.txIndex ?? '0';
      }
      return Object.freeze(base);
    };
    const recView = tx => {
      if (!tx || tx.block === null) return null;
      const base = {
        transactionHash: tx.hash,
        blockNumber: String(tx.block),
        blockHash: this.staleReceiptHash ?? this.blocks[tx.block].hash,
        status: tx.status,
      };
      if (this.includeReceiptDetails) {
        base.transactionIndex = tx.txIndex ?? '0';
        base.from = tx.from;
        base.to = tx.to;
      }
      return Object.freeze(base);
    };
    return {
      chainId: signal => wrap('chainId', [signal], () => this.chainId),
      head: (tag, signal) => wrap('head', [tag, signal], () => {
        const b = tag === 'latest' ? this.latest() : this.blocks[this.finalized];
        return b ? { number: String(b.number), hash: b.hash } : null;
      }),
      blockHashAt: (number, signal) => wrap('blockHashAt', [number, signal], () => this.blocks[Number(number)]?.hash ?? null),
      transactionCount: (account, tag, signal) => wrap('transactionCount', [account, tag, signal], () => {
        let count = this.nonce(account);
        if (tag === 'pending') {
          while ([...this.txs.values()].some(tx => tx.block === null && tx.from === account && tx.nonce === count)) count++;
        }
        return String(count);
      }),
      transaction: (hash, signal) => wrap('transaction', [hash, signal], () => txView(this.txs.get(hash))),
      receipt: (hash, signal) => wrap('receipt', [hash, signal], () => recView(this.txs.get(hash))),
      escrowState: (binding, number, signal, expectedHash) => wrap('escrowState', [binding, number, signal, expectedHash], () => this.escrowStates[Number(number)]),
      escrowObservation: (target, request) => wrap('escrowObservation', [target, request], () => ({
        binding: target,
        generation: request.generation,
        requestSequence: request.requestSequence,
        anchor: { height: String(this.latest().number), hash: this.latest().hash },
        state: this.escrowStates.at(-1),
        finality: 'pending',
        observedAt: 1_000,
      })),
    };
  }
}

function makeFakeWallet(chain, account) {
  const wallet = {
    account,
    chainHex: '0x7a69',
    sends: 0,
    sentParams: [],
    onRequest: null,
    onSend: null,
    request: async ({ method, params }) => {
      if (wallet.onRequest) {
        const out = await wallet.onRequest({ method, params });
        if (out !== undefined) return out;
      }
      if (method === 'eth_accounts') return [wallet.account];
      if (method === 'eth_chainId') return wallet.chainHex;
      if (method === 'eth_sendTransaction') {
        wallet.sends++;
        wallet.sentParams.push(params[0]);
        const p = params[0];
        const tx = {
          from: p.from,
          to: p.to,
          input: p.data,
          value: BigInt(p.value).toString(),
          nonce: Number(BigInt(p.nonce)),
        };
        return wallet.onSend ? wallet.onSend(tx) : chain.broadcast(tx);
      }
      throw Object.assign(new Error('unsupported'), { code: 4200 });
    },
  };
  return wallet;
}

// ============================================================================
// TEST 1: packages/domain/src/intent-journal.ts (createIntentJournal reservation mode)
// ============================================================================
test('PBT: createIntentJournal reservation-only guards, D9 markSending, recordBroadcast, reconcileNative & unresolved', async () => {
  const seed = 0x51a7d001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=intent-journal-reservation`;

  assert.deepEqual(
    Object.keys(LIFECYCLE_TRANSITIONS).sort(),
    ['broadcast-unknown', 'confirmed', 'expired', 'failed', 'finalized', 'pending', 'prepared', 'reorged', 'replaced'],
    `${tag}: LIFECYCLE_TRANSITIONS covers exact 9 states`,
  );

  const account = randAddress(rng);
  const escrow = randAddress(rng);
  const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-v1', tradeId: randHex(rng, 32) };
  const otherBinding = { ...binding, tradeId: randHex(rng, 32) };
  const txHash1 = `0x${randHex(rng, 32)}`;
  const txHash2 = `0x${randHex(rng, 32)}`;
  const anchorHash = `0x${randHex(rng, 32)}`;

  const mkPreparedReq = (nonce = '0') =>
    JSON.stringify({ v: 1, chainId: '31337', from: account, to: escrow, data: '0xf00d', value: '1000', nonce, preparedAtBlock: '0' });

  const mkIntent = (profileId, { nonce = '0', ...rest } = {}) => ({
    version: 2,
    sendMarkedAt: null,
    originProfileId: profileId,
    intentId: b64url(randBytes(rng, 32)),
    binding,
    account,
    action: 'fund',
    state: 'prepared',
    walletGeneration: 0,
    expectedEscrowState: 'absent',
    preparedRequest: mkPreparedReq(nonce),
    submission: { chain: 'evm', hash: null, nonce },
    replacementOf: null,
    createdAt: 500,
    updatedAt: 500,
    ...rest,
  });

  // 1. Reservation-only guards, validation, vault error mapping, reserve discoverability & D9 markSending!
  {
    const store = new MemoryVaultStore();
    const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
    const created = await vault.create(PASS);
    assert.equal(created.ok, true, `${tag}: vault.create succeeds`);
    const sess = created.value;

    // Missing validateCanonical -> UNSUPPORTED_PROVIDER!
    const jNoVal = createIntentJournal({ vault, session: sess });
    try {
      const r = await jNoVal.reserve(mkIntent(sess.profileId), sess.revision);
      assert.equal(r.ok === false && r.error.code === 'UNSUPPORTED_PROVIDER', true, `${tag}: missing validateCanonical -> UNSUPPORTED_PROVIDER`);
    } finally {
      jNoVal.dispose();
    }

    // Invalid/hostile validateCanonical returns!
    for (const [label, fn, code] of [
      ['non-undef-val', () => ({ ok: true, value: 'bad' }), 'INTEGRITY_FAILURE'],
      ['non-bool-ok', () => ({ ok: 'yes' }), 'INTEGRITY_FAILURE'],
      ['typed-err', () => ({ ok: false, error: { code: 'WRONG_CHAIN' } }), 'WRONG_CHAIN'],
    ]) {
      const jBad = createIntentJournal({ vault, session: sess, validateCanonical: fn });
      try {
        const r = await jBad.reserve(mkIntent(sess.profileId), sess.revision);
        assert.equal(r.ok === false && r.error.code === code, true, `${tag} val:${label} -> ${code}`);
      } finally {
        jBad.dispose();
      }
    }

    let nowMs = 400; // intentionally < createdAt (500) first to test monotonic updatedAt!
    let nativeObs = null;
    const faultVault = makeFaultVaultProxy(vault);
    const j = createIntentJournal({
      vault: faultVault,
      session: sess,
      now: () => nowMs,
      validateCanonical: () => ({ ok: true, value: undefined }),
      readNative: async () => nativeObs,
    });
    try {
      // Input/revision/state/replacementOf/profileId guards!
      const i0 = mkIntent(sess.profileId);
      assert.equal((await j.reserve(i0, -1)).error.code, 'INVALID_INPUT', `${tag}: negative expectedRevision -> INVALID_INPUT`);
      assert.equal((await j.reserve(i0, MAX_REVISION + 1)).error.code, 'INVALID_INPUT', `${tag}: expectedRevision > MAX_REVISION -> INVALID_INPUT`);
      assert.equal((await j.reserve(i0, sess.revision + 1)).error.code, 'CONFLICT', `${tag}: stale expectedRevision -> CONFLICT`);
      assert.equal((await j.reserve({ ...i0, state: 'pending', submission: { chain: 'evm', hash: txHash1, nonce: '0' } }, sess.revision)).error.code, 'CONFLICT', `${tag}: non-prepared reserve -> CONFLICT`);
      assert.equal((await j.reserve({ ...i0, replacementOf: b64url(randBytes(rng, 32)) }, sess.revision)).error.code, 'UNSUPPORTED_PROVIDER', `${tag}: reservation-only refuses replacementOf`);
      assert.equal((await j.reserve({ ...i0, originProfileId: randHex(rng, 16) }, sess.revision)).error.code, 'CONFLICT', `${tag}: mismatched originProfileId -> CONFLICT`);
      assert.equal((await j.reserve({ ...i0, sendMarkedAt: 500 }, sess.revision)).error.code, 'INVALID_INPUT', `${tag}: non-null sendMarkedAt on prepared reserve -> INVALID_INPUT`);

      const preAc = new AbortController();
      preAc.abort();
      assert.equal((await j.reserve(i0, sess.revision, preAc.signal)).error.code, 'CANCELLED', `${tag}: pre-aborted reserve -> CANCELLED`);

      // Vault storage error mappings on reserve!
      for (const [vErr, expectedCode] of [
        ['QUOTA_EXCEEDED', 'LIMIT_EXCEEDED'],
        ['REKEY_REQUIRED', 'LIMIT_EXCEEDED'],
        ['UNSUPPORTED_ENVIRONMENT', 'UNSUPPORTED_PROVIDER'],
        ['STORAGE_UNAVAILABLE', 'UNAVAILABLE'],
      ]) {
        faultVault.armWriteFault(vErr);
        const r = await j.reserve(i0, sess.revision);
        assert.equal(r.ok === false && r.error.code === expectedCode, true, `${tag} vaultErr:${vErr} -> ${expectedCode}`);
      }

      // Happy reserve!
      const res1 = await j.reserve(i0, sess.revision);
      assert.equal(res1.ok && /^[0-9a-f]{32}$/.test(res1.value), true, `${tag}: reserve succeeds with 32-hex recordId`);
      const rev1 = sess.revision + 1;

      // Duplicate intentId, same-binding active, and cross-binding same-nonce active all fail CONFLICT!
      assert.equal((await j.reserve(i0, rev1)).error.code, 'CONFLICT', `${tag}: duplicate intentId -> CONFLICT`);
      assert.equal((await j.reserve(mkIntent(sess.profileId, { nonce: '1' }), rev1)).error.code, 'CONFLICT', `${tag}: second active intent same binding -> CONFLICT`);
      assert.equal((await j.reserve(mkIntent(sess.profileId, { binding: otherBinding, nonce: '0' }), rev1)).error.code, 'CONFLICT', `${tag}: cross-binding same nonce -> CONFLICT`);

      // reconcileNative refuses prepared!
      assert.equal((await j.reconcileNative(i0.intentId)).error.code, 'CONFLICT', `${tag}: reconcileNative refuses prepared`);

      // markSending: missing intentId -> CONFLICT; invalid now() -> INVALID_INPUT; STORAGE_UNAVAILABLE -> BROADCAST_UNKNOWN!
      assert.equal((await j.markSending(b64url(randBytes(rng, 32)))).error.code, 'CONFLICT', `${tag}: markSending missing id -> CONFLICT`);
      nowMs = -1;
      assert.equal((await j.markSending(i0.intentId)).error.code, 'INVALID_INPUT', `${tag}: markSending invalid now -> INVALID_INPUT`);
      nowMs = 400; // < updatedAt (500) -> monotonic pin!
      faultVault.armWriteFault('STORAGE_UNAVAILABLE');
      assert.equal((await j.markSending(i0.intentId)).error.code, 'BROADCAST_UNKNOWN', `${tag}: storage error on markSending -> BROADCAST_UNKNOWN`);

      // Happy markSending!
      assert.equal((await j.markSending(i0.intentId)).ok, true, `${tag}: markSending transitions prepared -> broadcast-unknown`);
      assert.equal((await j.markSending(i0.intentId)).error.code, 'CONFLICT', `${tag}: second markSending -> CONFLICT`);

      const unresAfterMark = await j.unresolved(binding, account);
      assert.equal(unresAfterMark.ok && unresAfterMark.value.length === 1, true, `${tag}: marked intent appears in unresolved`);
      assert.equal(unresAfterMark.value[0].state, 'broadcast-unknown', `${tag}: marked state is broadcast-unknown`);
      assert.equal(unresAfterMark.value[0].sendMarkedAt, 500, `${tag}: sendMarkedAt monotonic >= updatedAt (500)`);
      assert.equal(unresAfterMark.value[0].updatedAt, 500, `${tag}: updatedAt never moves backwards`);

      // recordBroadcast: invalid hash, happy path, idempotent repeat, conflicting hash!
      assert.equal((await j.recordBroadcast(i0.intentId, '0x123')).error.code, 'INVALID_INPUT', `${tag}: bad hash on recordBroadcast -> INVALID_INPUT`);
      nowMs = 650;
      assert.equal((await j.recordBroadcast(i0.intentId, txHash1)).ok, true, `${tag}: recordBroadcast writes pending + hash`);
      assert.equal((await j.recordBroadcast(i0.intentId, txHash1)).ok, true, `${tag}: identical recordBroadcast is idempotent`);
      assert.equal((await j.recordBroadcast(i0.intentId, txHash2)).error.code, 'CONFLICT', `${tag}: mismatched hash on pending -> CONFLICT`);

      // reconcileNative integrity matrix!
      const baseNative = {
        binding,
        account,
        action: 'fund',
        state: 'confirmed',
        hash: txHash1,
        nonce: '0',
        replacementHash: null,
        anchor: { height: '10', hash: anchorHash },
        canonical: true,
        finalized: false,
      };
      const badNativeCases = [
        ['wrong-binding', { ok: true, value: { ...baseNative, binding: otherBinding } }],
        ['wrong-account', { ok: true, value: { ...baseNative, account: randAddress(rng) } }],
        ['wrong-action', { ok: true, value: { ...baseNative, action: 'release' } }],
        ['bad-state', { ok: true, value: { ...baseNative, state: 'prepared' } }],
        ['wrong-hash', { ok: true, value: { ...baseNative, hash: txHash2 } }],
        ['wrong-nonce', { ok: true, value: { ...baseNative, nonce: '1' } }],
        ['replaced-no-replHash', { ok: true, value: { ...baseNative, state: 'replaced', replacementHash: null } }],
        ['replaced-same-replHash', { ok: true, value: { ...baseNative, state: 'replaced', replacementHash: txHash1 } }],
        ['non-replaced-with-replHash', { ok: true, value: { ...baseNative, state: 'confirmed', replacementHash: txHash2 } }],
        ['confirmed-noncanonical', { ok: true, value: { ...baseNative, state: 'confirmed', canonical: false } }],
        ['finalized-noncanonical', { ok: true, value: { ...baseNative, state: 'finalized', canonical: false, finalized: true } }],
        ['finalized-state-flag-false', { ok: true, value: { ...baseNative, state: 'finalized', finalized: false } }],
        ['finalized-flag-on-pending', { ok: true, value: { ...baseNative, state: 'pending', finalized: true } }],
        ['non-bool-ok', { ok: 'yes', value: baseNative }],
      ];
      for (const [label, obs] of badNativeCases) {
        nativeObs = obs;
        const r = await j.reconcileNative(i0.intentId);
        assert.equal(r.ok === false && r.error.code === 'INTEGRITY_FAILURE', true, `${tag} native:${label} -> INTEGRITY_FAILURE`);
      }

      // Non-canonical pending -> maps to 'reorged'!
      nowMs = 700;
      nativeObs = { ok: true, value: { ...baseNative, state: 'pending', canonical: false, finalized: false } };
      const reorged = await j.reconcileNative(i0.intentId);
      assert.equal(reorged.ok && reorged.value.state === 'reorged' && reorged.value.updatedAt === 700, true, `${tag}: noncanonical native observation maps to reorged`);

      // Finalized canonical -> transitions to 'finalized' AND releases unresolved() so a new reserve succeeds!
      nowMs = 800;
      nativeObs = { ok: true, value: { ...baseNative, state: 'finalized', canonical: true, finalized: true } };
      const fin = await j.reconcileNative(i0.intentId);
      assert.equal(fin.ok && fin.value.state === 'finalized', true, `${tag}: canonical finalized observation persisted`);
      const unresAfterFin = await j.unresolved(binding, account);
      assert.equal(unresAfterFin.ok && unresAfterFin.value.length === 0, true, `${tag}: natively finalized record released from unresolved`);

      // Now a new intent for the same binding/account succeeds!
      const i1 = mkIntent(sess.profileId, { nonce: '1' });
      const resNext = await j.reserve(i1, rev1 + 4); // rev1 + mark + broadcast + reorg + fin
      assert.equal(resNext.ok, true, `${tag}: new reserve allowed after native finalized verification`);

      // Without readNative, persisted 'finalized' stays unresolved!
      const jNoRead = createIntentJournal({ vault, session: sess, validateCanonical: () => ({ ok: true, value: undefined }) });
      try {
        const u = await jNoRead.unresolved(binding, account);
        assert.equal(u.ok && u.value.length === 2, true, `${tag}: without readNative, persisted finalized stays unresolved`);
        assert.equal((await jNoRead.reconcileNative(i0.intentId)).error.code, 'UNSUPPORTED_PROVIDER', `${tag}: missing readNative -> UNSUPPORTED_PROVIDER`);
      } finally {
        jNoRead.dispose();
      }
      // Single-flight #active CONFLICT & in-flight AbortSignal cancellation!
      const entered = deferred();
      const gate = deferred();
      const jGate = createIntentJournal({
        vault,
        session: sess,
        validateCanonical: async () => {
          entered.resolve();
          return gate.promise;
        },
      });
      try {
        const ac = new AbortController();
        const inFlight = jGate.reserve(mkIntent(sess.profileId, { binding: otherBinding, nonce: '9' }), rev1 + 5, ac.signal);
        await entered.promise;
        const concurrent = await jGate.unresolved(binding, account);
        assert.equal(concurrent.ok === false && concurrent.error.code === 'CONFLICT', true, `${tag}: concurrent op during active job -> CONFLICT`);
        ac.abort();
        gate.resolve({ ok: true, value: undefined });
        const abortedRes = await inFlight;
        assert.equal(abortedRes.ok === false && abortedRes.error.code === 'CANCELLED', true, `${tag}: in-flight abort during validateCanonical -> CANCELLED`);
      } finally {
        gate.resolve({ ok: true, value: undefined });
        jGate.dispose();
      }
    } finally {
      j.dispose();
    }
    assert.equal((await j.unresolved(binding, account)).error.code, 'LOCKED', `${tag}: disposed journal returns LOCKED`);
  }

  // 2. Durable reserve discoverability across post-commit vault lock + foreign/restored markSending -> BROADCAST_UNKNOWN!
  {
    const store = new MemoryVaultStore();
    const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
    const s1 = (await vault.create(PASS)).value;
    const j1 = createIntentJournal({ vault, session: s1, validateCanonical: () => ({ ok: true, value: undefined }) });
    const intent = mkIntent(s1.profileId);
    // Lock vault synchronously right after compareAndSwap commits!
    store.onAfterCommit = () => vault.lock(s1.sessionId);
    const committedThenLocked = await j1.reserve(intent, s1.revision);
    assert.equal(committedThenLocked.ok && /^[0-9a-f]{32}$/.test(committedThenLocked.value), true, `${tag}: committed reserve still returns recordId after post-commit lock`);
    j1.dispose();

    // Unlock fresh session and mutate stored intent to simulate restored foreign originProfileId -> markSending refuses BROADCAST_UNKNOWN!
    const s2 = (await vault.unlock(s1.profileId, PASS)).value;
    const foreignIntent = { ...mkIntent(randHex(rng, 16), { nonce: '2' }), version: 1 };
    delete foreignIntent.sendMarkedAt;
    delete foreignIntent.originProfileId;
    const putForeign = await vault.commit(s2.sessionId, s2.revision, [
      { op: 'put', record: { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(foreignIntent) } },
    ]);
    assert.equal(putForeign.ok, true, `${tag}: seed foreign v1 intent in vault`);
    const j2 = createIntentJournal({ vault, session: s2, validateCanonical: () => ({ ok: true, value: undefined }) });
    try {
      const markForeign = await j2.markSending(foreignIntent.intentId);
      assert.equal(markForeign.ok === false && markForeign.error.code === 'BROADCAST_UNKNOWN', true, `${tag}: markSending refuses non-local v1 preparation with BROADCAST_UNKNOWN`);
    } finally {
      j2.dispose();
    }
  }
});

// ============================================================================
// TEST 2: packages/domain/src/intent-journal.ts (createLifecycleJournal 9x9 matrix & reservability)
// ============================================================================
test('PBT: createLifecycleJournal 9x9 observe() transition matrix, authorizeTerminal, lifecycleReservable & scan integrity', async () => {
  const seed = 0x51a7d002;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=lifecycle-journal`;

  const account = randAddress(rng);
  const escrow = randAddress(rng);
  const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-v1', tradeId: randHex(rng, 32) };
  const hashA = `0x${randHex(rng, 32)}`;
  const hashB = `0x${randHex(rng, 32)}`;
  const mkReq = nonce => JSON.stringify({ v: 1, chainId: '31337', from: account, to: escrow, data: '0xf00d', value: '1000', nonce, preparedAtBlock: '0' });
  const mkIntent = (profileId, nonce = '0', overrides = {}) => ({
    version: 2,
    sendMarkedAt: null,
    originProfileId: profileId,
    intentId: b64url(randBytes(rng, 32)),
    binding,
    account,
    action: 'fund',
    state: 'prepared',
    walletGeneration: 0,
    expectedEscrowState: 'absent',
    preparedRequest: mkReq(nonce),
    submission: { chain: 'evm', hash: null, nonce },
    replacementOf: null,
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  });

  // 1. Exhaustive 9x9 LIFECYCLE_TRANSITIONS enforcement via observe()!
  {
    const allStates = Object.keys(LIFECYCLE_TRANSITIONS);
    const store = new MemoryVaultStore();
    const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
    const sess = (await vault.create(PASS)).value;
    const j = createLifecycleJournal({ vault, session: sess, now: () => 200, validateCanonical: () => ({ ok: true, value: undefined }) });
    try {
      const recId = randHex(rng, 16);
      for (const fromState of allStates) {
        for (const toState of allStates) {
          const startHash = fromState === 'prepared' ? null : hashA;
          const startIntent = mkIntent(sess.profileId, '0', {
            state: fromState,
            sendMarkedAt: fromState === 'prepared' ? null : 100,
            submission: { chain: 'evm', hash: startHash, nonce: '0' },
          });
          const seeded = await vault.commit(sess.sessionId, j.currentRevision(), [
            { op: 'put', record: { id: recId, kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(startIntent) } },
          ]);
          assert.equal(seeded.ok, true, `${tag} ${fromState}->${toState}: seed single record succeeds`);
          const legal = LIFECYCLE_TRANSITIONS[fromState].includes(toState) && !(fromState === 'pending' && toState === 'pending');
          const res = await j.observe(startIntent.intentId, { state: toState, hash: startHash, from: fromState });
          if (legal) {
            assert.equal(res.ok && res.value.state === toState, true, `${tag} ${fromState}->${toState}: legal transition succeeds`);
          } else {
            assert.equal(res.ok === false && res.error.code === 'CONFLICT', true, `${tag} ${fromState}->${toState}: illegal transition refused CONFLICT`);
          }
        }
      }
    } finally {
      j.dispose();
    }
  }

  // 2. observe() input/CAS/hash-immutability guards + authorizeTerminal + lifecycleReservable (expired same-nonce vs replaced next-nonce)!
  {
    const store = new MemoryVaultStore();
    const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
    const sess = (await vault.create(PASS)).value;
    const faultVault = makeFaultVaultProxy(vault);
    const j = createLifecycleJournal({ vault: faultVault, session: sess, now: () => 300, validateCanonical: () => ({ ok: true, value: undefined }) });
    try {
      assert.equal(j.currentProfileId(), sess.profileId, `${tag}: currentProfileId matches unlocked profile`);
      assert.equal(j.currentRevision(), 0, `${tag}: initial currentRevision === 0`);

      const i1 = mkIntent(sess.profileId, '0');
      assert.equal(j.hasLocalPreparation(i1), true, `${tag}: local v2 unmarked intent hasLocalPreparation=true`);
      assert.equal(j.hasLocalPreparation({ ...i1, sendMarkedAt: 100 }), false, `${tag}: marked intent hasLocalPreparation=false`);
      assert.equal((await j.reserve(i1, j.currentRevision())).ok, true, `${tag}: reserve i1 succeeds`);

      // observe input & hash guards on prepared!
      assert.equal((await j.observe(i1.intentId, { state: 'bogus', hash: null })).error.code, 'INVALID_INPUT', `${tag}: bogus state -> INVALID_INPUT`);
      assert.equal((await j.observe(i1.intentId, { state: 'failed', hash: null, from: 'bogus' })).error.code, 'INVALID_INPUT', `${tag}: bogus from -> INVALID_INPUT`);
      assert.equal((await j.observe(i1.intentId, { state: 'failed', hash: '0x123' })).error.code, 'INVALID_INPUT', `${tag}: malformed hash -> INVALID_INPUT`);
      assert.equal((await j.observe(i1.intentId, { state: 'failed', hash: hashA })).error.code, 'CONFLICT', `${tag}: prepared->failed refuses non-null hash`);
      assert.equal((await j.observe(i1.intentId, { state: 'failed', hash: null, from: 'pending' })).error.code, 'CONFLICT', `${tag}: CAS from mismatch -> CONFLICT`);

      // Storage error on prepared->failed stays UNAVAILABLE (pre-send), NOT BROADCAST_UNKNOWN!
      faultVault.armWriteFault('STORAGE_UNAVAILABLE');
      assert.equal((await j.observe(i1.intentId, { state: 'failed', hash: null, from: 'prepared' })).error.code, 'UNAVAILABLE', `${tag}: storage fail on prepared cancel -> UNAVAILABLE`);

      // Local prepared->failed automatically verifies terminal!
      assert.equal((await j.observe(i1.intentId, { state: 'failed', hash: null, from: 'prepared' })).ok, true, `${tag}: prepared->failed succeeds`);
      assert.equal(j.isTerminalVerified(i1.intentId), true, `${tag}: live prepared cancel sets isTerminalVerified`);
      j.revokeTerminalVerification(i1.intentId);
      assert.equal(j.isTerminalVerified(i1.intentId), false, `${tag}: revokeTerminalVerification clears verified status`);
      assert.equal((await j.authorizeTerminal(i1.intentId, { state: 'failed', hash: null })).ok, true, `${tag}: authorizeTerminal re-verifies failed`);
      assert.equal(j.isTerminalVerified(i1.intentId), true, `${tag}: authorizeTerminal sets isTerminalVerified`);

      // Now i2 follows verified failed intent -> markSending -> broadcast -> expired!
      const i2 = mkIntent(sess.profileId, '0');
      assert.equal((await j.reserve(i2, j.currentRevision())).ok, true, `${tag}: reserve i2 after verified failed succeeds`);
      assert.equal((await j.markSending(i2.intentId)).ok, true, `${tag}: markSending i2 succeeds`);
      assert.equal((await j.observe(i2.intentId, { state: 'pending', hash: null, from: 'broadcast-unknown' })).error.code, 'INVALID_INPUT', `${tag}: pending requires non-null hash`);
      assert.equal((await j.observe(i2.intentId, { state: 'pending', hash: hashA, from: 'broadcast-unknown' })).ok, true, `${tag}: broadcast-unknown -> pending with hashA`);
      assert.equal((await j.observe(i2.intentId, { state: 'confirmed', hash: hashB, from: 'pending' })).error.code, 'CONFLICT', `${tag}: recorded hash is immutable`);
      assert.equal((await j.authorizeTerminal(i2.intentId, { state: 'pending', hash: hashA })).error.code, 'CONFLICT', `${tag}: authorizeTerminal refuses non-terminal pending`);

      // Storage error on post-send observe -> BROADCAST_UNKNOWN!
      faultVault.armWriteFault('STORAGE_UNAVAILABLE');
      assert.equal((await j.observe(i2.intentId, { state: 'expired', hash: hashA, from: 'pending' })).error.code, 'BROADCAST_UNKNOWN', `${tag}: storage fail on post-send observe -> BROADCAST_UNKNOWN`);

      assert.equal((await j.observe(i2.intentId, { state: 'expired', hash: hashA, from: 'pending' })).ok, true, `${tag}: pending -> expired succeeds`);
      // Unverified expired blocks successor!
      const i3Same = mkIntent(sess.profileId, '0', { replacementOf: i2.intentId });
      assert.equal((await j.reserve(i3Same, j.currentRevision())).error.code, 'CONFLICT', `${tag}: unverified expired blocks successor`);
      assert.equal((await j.authorizeTerminal(i2.intentId, { state: 'expired', hash: hashB })).error.code, 'CONFLICT', `${tag}: authorizeTerminal refuses wrong hash`);
      assert.equal((await j.authorizeTerminal(i2.intentId, { state: 'expired', hash: hashA })).ok, true, `${tag}: authorizeTerminal verifies expired`);

      // Verified expired refuses missing replacementOf or wrong nonce!
      assert.equal((await j.reserve(mkIntent(sess.profileId, '0'), j.currentRevision())).error.code, 'CONFLICT', `${tag}: expired requires explicit replacementOf`);
      assert.equal((await j.reserve(mkIntent(sess.profileId, '1', { replacementOf: i2.intentId }), j.currentRevision())).error.code, 'CONFLICT', `${tag}: expired successor requires exact same nonce`);
      assert.equal((await j.reserve(i3Same, j.currentRevision())).ok, true, `${tag}: same-nonce successor of expired reserves cleanly`);
      // Second successor naming same expired i2 refused CONFLICT!
      assert.equal((await j.markSending(i3Same.intentId)).ok, true, `${tag}: markSending i3Same succeeds`);
      assert.equal((await j.observe(i3Same.intentId, { state: 'replaced', hash: null, from: 'broadcast-unknown' })).ok, true, `${tag}: i3Same -> replaced`);
      assert.equal((await j.authorizeTerminal(i3Same.intentId, { state: 'replaced', hash: null })).ok, true, `${tag}: authorizeTerminal verifies replaced`);
      assert.equal((await j.reserve(mkIntent(sess.profileId, '0', { replacementOf: i2.intentId }), j.currentRevision())).error.code, 'CONFLICT', `${tag}: second successor for same original refused CONFLICT`);

      // Successor of verified 'replaced' at next nonce ('1') succeeds!
      const i4Next = mkIntent(sess.profileId, '1', { replacementOf: i3Same.intentId });
      assert.equal((await j.reserve(i4Next, j.currentRevision())).ok, true, `${tag}: next-nonce successor of replaced reserves cleanly`);
      const listed = await j.list();
      assert.equal(listed.ok && listed.value.length === 4, true, `${tag}: list() returns all 4 journal records`);
    } finally {
      j.dispose();
    }
    assert.equal(j.currentProfileId(), null, `${tag}: currentProfileId === null after dispose`);
    assert.equal(j.currentRevision(), null, `${tag}: currentRevision === null after dispose`);
  }

  // 3. #scan integrity guards: unknown schemaVersion -> UNSUPPORTED_VERSION, duplicate intentId -> INTEGRITY_FAILURE!
  {
    const store = new MemoryVaultStore();
    const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
    const sess = (await vault.create(PASS)).value;
    const dup = mkIntent(sess.profileId, '0');
    await vault.commit(sess.sessionId, sess.revision, [
      { op: 'put', record: { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(dup) } },
      { op: 'put', record: { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(dup) } },
    ]);
    const jDup = createLifecycleJournal({ vault, session: sess, validateCanonical: () => ({ ok: true, value: undefined }) });
    try {
      assert.equal((await jDup.list()).error.code, 'INTEGRITY_FAILURE', `${tag}: duplicate intentId in vault -> INTEGRITY_FAILURE`);
    } finally {
      jDup.dispose();
    }

    const storeV = new MemoryVaultStore();
    const vaultV = new EncryptedVaultService(storeV, crypto, { lifecycle: false });
    const sessV = (await vaultV.create(PASS)).value;
    await vaultV.commit(sessV.sessionId, sessV.revision, [
      { op: 'put', record: { id: randHex(rng, 16), kind: 'journal', schemaVersion: 2, payload: encodeIntentPayload(dup) } },
    ]);
    const jVer = createLifecycleJournal({ vault: vaultV, session: sessV, validateCanonical: () => ({ ok: true, value: undefined }) });
    try {
      assert.equal((await jVer.list()).error.code, 'UNSUPPORTED_VERSION', `${tag}: schemaVersion !== 1 -> UNSUPPORTED_VERSION`);
    } finally {
      jVer.dispose();
    }
  }
});

// ============================================================================
// TEST 3: packages/domain/src/tx-lifecycle.ts (policy, walletChanged, prepare & submit)
// ============================================================================
test('PBT: evmFinalityPolicy, walletChanged cancellation, prepare guards & submit D9 BROADCAST_UNKNOWN barrier', async () => {
  const seed = 0x51a7d003;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=tx-lifecycle-prepare-submit`;

  // 1. evmFinalityPolicy validation!
  const goodNet = { chain: 'evm', finality: { kind: 'evm-finalized-tag' } };
  const pMin = evmFinalityPolicy(goodNet, 1, 1);
  const pMax = evmFinalityPolicy(goodNet, 10_000, 1_000_000);
  assert.equal(pMin.confirmations === 1 && pMin.dropAfterBlocks === 1 && Object.isFrozen(pMin), true, `${tag}: min evmFinalityPolicy accepted & frozen`);
  assert.equal(pMax.confirmations === 10_000 && pMax.dropAfterBlocks === 1_000_000, true, `${tag}: max evmFinalityPolicy accepted`);

  const hostileNet = Object.create({});
  hostileNet.chain = 'evm';
  hostileNet.finality = { kind: 'evm-finalized-tag' };
  const getterNet = { finality: { kind: 'evm-finalized-tag' } };
  Object.defineProperty(getterNet, 'chain', { get() { throw new Error('boom'); } });
  for (const badNet of [null, [], hostileNet, getterNet, { chain: 'solana', finality: { kind: 'evm-finalized-tag' } }, { chain: 'evm', finality: { kind: 'confirmations' } }, { chain: 'evm', finality: null }]) {
    assert.throws(() => evmFinalityPolicy(badNet, 2, 5), TypeError, `${tag}: invalid network throws TypeError`);
  }
  for (const [c, d] of [[0, 5], [10_001, 5], [1.5, 5], [2, 0], [2, 1_000_001], [2, 2.5]]) {
    assert.throws(() => evmFinalityPolicy(goodNet, c, d), RangeError, `${tag} conf=${c},drop=${d}: out of range throws RangeError`);
  }

  const otherAccount = randAddress(rng);
  const escrow = randAddress(rng);
  const policy = evmFinalityPolicy(goodNet, 2, 4);
  const sharedStore = new MemoryVaultStore();
  const sharedVault = new EncryptedVaultService(sharedStore, crypto, { lifecycle: false });
  const sharedSession = (await sharedVault.create(PASS)).value;

  function setupEnv(overrides = {}) {
    const account = randAddress(rng);
    const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-v1', tradeId: randHex(rng, 32) };
    const chain = new ScriptedEvmChain(escrow, account);
    const wallet = makeFakeWallet(chain, account);
    let nowMs = 1_000;
    const journal = createLifecycleJournal({
      vault: sharedVault,
      session: sharedSession,
      now: () => nowMs,
      validateCanonical: () => ({ ok: true, value: undefined }),
    });
    const life = createEvmTxLifecycle({
      journal: overrides.journal ?? journal,
      reader: chain.reader(),
      wallet: wallet.request,
      policy,
      now: () => nowMs,
      retry: deterministicRetry,
    });
    const fundInput = (over = {}) => ({
      binding,
      action: 'fund',
      expectedEscrowState: 'absent',
      call: { to: escrow, data: '0xf00d', value: '1000' },
      ...over,
    });
    return { account, binding, fundInput, chain, wallet, journal, life, setNow: v => { nowMs = v; } };
  }

  // Constructor guards!
  {
    const env = setupEnv();
    try {
      for (const bad of [null, [], { journal: null, reader: env.chain.reader(), wallet: env.wallet.request, policy }, { journal: env.journal, reader: null, wallet: env.wallet.request, policy }, { journal: env.journal, reader: env.chain.reader(), wallet: 'bad', policy }]) {
        assert.throws(() => createEvmTxLifecycle(bad), TypeError, `${tag}: invalid createEvmTxLifecycle options throws TypeError`);
      }
    } finally {
      env.life.dispose();
      env.journal.dispose();
    }
  }

  // 2. walletChanged invalidation + prepare validation matrix!
  {
    const env = setupEnv();
    try {
      assert.equal((await env.life.prepare(env.fundInput())).error.code, 'LOCKED', `${tag}: prepare before walletChanged -> LOCKED`);
      await assert.rejects(() => env.life.walletChanged({ account: 'bad', chainId: '31337', generation: 0 }), TypeError, `${tag}: invalid wallet account throws TypeError`);
      await assert.rejects(() => env.life.walletChanged({ account: env.account, chainId: '31337', generation: -1 }), TypeError, `${tag}: negative wallet generation throws TypeError`);

      await env.life.walletChanged({ account: env.account, chainId: '31337', generation: 1 });
      // Same context is a no-op; prepare succeeds!
      const prep = await env.life.prepare(env.fundInput());
      assert.equal(prep.ok, true, `${tag}: prepare succeeds with valid context`);
      assert.equal(prep.value.request.nonce, '0', `${tag}: prepared request nonce === 0`);
      await env.life.walletChanged({ account: env.account, chainId: '31337', generation: 1 });

      // Changing wallet account invalidates prepared intent and durably cancels it (prepared -> failed)!
      await env.life.walletChanged({ account: otherAccount, chainId: '31337', generation: 2 });
      const submitStale = await env.life.submit(prep.value);
      assert.equal(submitStale.ok === false && submitStale.error.code === 'CONFLICT', true, `${tag}: invalidated prepare refused CONFLICT on submit`);
      const afterSwitch = await env.journal.list();
      assert.equal(afterSwitch.ok && afterSwitch.value.find(r => r.intentId === prep.value.intentId)?.state === 'failed', true, `${tag}: walletChanged durably cancelled prepared intent to failed`);

      // Switch back and verify all prepare failure codes!
      await env.life.walletChanged({ account: env.account, chainId: '31337', generation: 3 });
      const preAc = new AbortController();
      preAc.abort();
      assert.equal((await env.life.prepare(env.fundInput(), preAc.signal)).error.code, 'CANCELLED', `${tag}: pre-aborted prepare -> CANCELLED`);
      assert.equal((await env.life.prepare(env.fundInput({ binding: { ...env.binding, chain: 'solana' } }))).error.code, 'INVALID_INPUT', `${tag}: non-evm binding -> INVALID_INPUT`);
      assert.equal((await env.life.prepare(env.fundInput({ action: 'payout' }))).error.code, 'INVALID_INPUT', `${tag}: invalid action -> INVALID_INPUT`);
      assert.equal((await env.life.prepare(env.fundInput({ expectedEscrowState: 'released' }))).error.code, 'INVALID_INPUT', `${tag}: invalid expectedEscrowState -> INVALID_INPUT`);
      assert.equal((await env.life.prepare(env.fundInput({ call: { to: 'bad', data: '0xf00d', value: '0' } }))).error.code, 'INVALID_INPUT', `${tag}: bad call.to -> INVALID_INPUT`);
      assert.equal((await env.life.prepare(env.fundInput({ call: { to: escrow, data: '0xf00', value: '0' } }))).error.code, 'INVALID_INPUT', `${tag}: odd hex call.data -> INVALID_INPUT`);
      assert.equal((await env.life.prepare(env.fundInput({ supersedes: 123 }))).error.code, 'INVALID_INPUT', `${tag}: non-string supersedes -> INVALID_INPUT`);

      env.chain.chainId = '1';
      assert.equal((await env.life.prepare(env.fundInput())).error.code, 'WRONG_CHAIN', `${tag}: reader chainId !== wallet chainId -> WRONG_CHAIN`);
      env.chain.chainId = '31337';

      assert.equal((await env.life.prepare(env.fundInput({ expectedEscrowState: 'funded' }))).error.code, 'CONFLICT', `${tag}: escrow state !== expectedEscrowState -> CONFLICT`);

      env.chain.overrides.head = () => ({ ok: true, value: null });
      assert.equal((await env.life.prepare(env.fundInput())).error.code, 'UNAVAILABLE', `${tag}: null latest head -> UNAVAILABLE`);
      env.chain.overrides.head = tagArg => tagArg === 'latest' ? { ok: true, value: { number: '0', hash: sha256Hex('fork-head') } } : undefined;
      assert.equal((await env.life.prepare(env.fundInput())).error.code, 'INTEGRITY_FAILURE', `${tag}: head hash mismatch with observation anchor -> INTEGRITY_FAILURE`);
      env.chain.overrides = {};

      env.setNow(-1);
      assert.equal((await env.life.prepare(env.fundInput())).error.code, 'INVALID_INPUT', `${tag}: negative now() on prepare -> INVALID_INPUT`);
      env.setNow(1_000);
    } finally {
      env.life.dispose();
      env.journal.dispose();
    }
  }

  // 3. submit() preflight refusals, post-marker D9 BROADCAST_UNKNOWN barrier, single-send & happy path!
  {
    // Wallet preflight drift (account changed -> LOCKED, chain changed -> WRONG_CHAIN, preflight throws -> UNAVAILABLE; 0 sends!)
    for (const [label, mut, expectedCode] of [
      ['account-drift', w => { w.account = otherAccount; }, 'LOCKED'],
      ['chain-drift', w => { w.chainHex = '0x1'; }, 'WRONG_CHAIN'],
      ['preflight-throws', w => { w.onRequest = ({ method }) => { if (method === 'eth_accounts') throw new Error('rpc down'); return undefined; }; }, 'UNAVAILABLE'],
    ]) {
      const env = setupEnv();
      try {
        await env.life.walletChanged({ account: env.account, chainId: '31337', generation: 1 });
        const prep = (await env.life.prepare(env.fundInput())).value;
        mut(env.wallet);
        const res = await env.life.submit(prep);
        assert.equal(res.ok === false && res.error.code === expectedCode, true, `${tag} preflight:${label} -> ${expectedCode}`);
        assert.equal(env.wallet.sends, 0, `${tag} preflight:${label}: never reaches eth_sendTransaction`);
      } finally {
        env.life.dispose();
        env.journal.dispose();
      }
    }

    // D9 post-marker failures: wallet throw 4001, malformed hash -> ALL BROADCAST_UNKNOWN!
    for (const [label, onSend, expectedSends] of [
      ['wallet-4001', () => { throw Object.assign(new Error('rejected'), { code: 4001 }); }, 1],
      ['malformed-hash', () => '0x1234', 1],
    ]) {
      const env = setupEnv();
      try {
        await env.life.walletChanged({ account: env.account, chainId: '31337', generation: 1 });
        const prep = (await env.life.prepare(env.fundInput())).value;
        env.wallet.onSend = onSend;
        const res = await env.life.submit(prep);
        assert.equal(res.ok === false && res.error.code === 'BROADCAST_UNKNOWN', true, `${tag} sendFail:${label} -> BROADCAST_UNKNOWN`);
        assert.equal(env.wallet.sends, expectedSends, `${tag} sendFail:${label}: send called strictly ${expectedSends} time`);
        // Re-submitting same prepared refused CONFLICT (never auto-resent)!
        assert.equal((await env.life.submit(prep)).error.code, 'CONFLICT', `${tag} sendFail:${label}: replay submit refused CONFLICT`);
      } finally {
        env.life.dispose();
        env.journal.dispose();
      }
    }

    // Happy submit -> exact hex params, lowercased hash, pending state!
    const env = setupEnv();
    try {
      await env.life.walletChanged({ account: env.account, chainId: '31337', generation: 1 });
      const prep = (await env.life.prepare(env.fundInput())).value;
      const upperHash = `0x${randHex(rng, 32).toUpperCase()}`;
      env.wallet.onSend = () => upperHash;
      const sub = await env.life.submit(prep);
      assert.equal(sub.ok && sub.value.hash === upperHash.toLowerCase() && sub.value.intent.state === 'pending', true, `${tag}: happy submit lowercases hash and records pending`);
      assert.deepEqual(
        env.wallet.sentParams,
        [{ from: env.account, to: escrow, data: '0xf00d', value: '0x3e8', nonce: '0x0', chainId: '0x7a69' }],
        `${tag}: exact eth_sendTransaction hex payload`,
      );
      // Foreign / wrong-generation PreparedEvmIntent refused CONFLICT!
      assert.equal((await env.life.submit({ intentId: prep.intentId, request: prep.request, generation: 99 })).error.code, 'CONFLICT', `${tag}: wrong generation prepared -> CONFLICT`);
    } finally {
      env.life.dispose();
      env.journal.dispose();
    }
  }
});

// ============================================================================
// TEST 4: packages/domain/src/tx-lifecycle.ts (reconcile: finality, reverts, reorgs, drops, replaces, escrow-effect)
// ============================================================================
test('PBT: createEvmTxLifecycle reconcile state machine (receipt, finality, revert, reorg, drop/replace supersedes & escrow-effect)', async () => {
  const seed = 0x51a7d004;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=tx-lifecycle-reconcile`;

  const escrow = randAddress(rng);
  const policy = evmFinalityPolicy({ chain: 'evm', finality: { kind: 'evm-finalized-tag' } }, 2, 3);
  const sharedStore = new MemoryVaultStore();
  const sharedVault = new EncryptedVaultService(sharedStore, crypto, { lifecycle: false });
  const sharedSession = (await sharedVault.create(PASS)).value;

  async function setupEnv() {
    const account = randAddress(rng);
    const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-v1', tradeId: randHex(rng, 32) };
    const fundCall = { binding, action: 'fund', expectedEscrowState: 'absent', call: { to: escrow, data: '0xf00d', value: '1000' } };
    const chain = new ScriptedEvmChain(escrow, account);
    const wallet = makeFakeWallet(chain, account);
    const journal = createLifecycleJournal({ vault: sharedVault, session: sharedSession, now: () => 2_000, validateCanonical: () => ({ ok: true, value: undefined }) });
    const life = createEvmTxLifecycle({ journal, reader: chain.reader(), wallet: wallet.request, policy, now: () => 2_000, retry: deterministicRetry });
    await life.walletChanged({ account, chainId: '31337', generation: 1 });
    return { account, binding, fundCall, chain, wallet, journal, life };
  }

  // 1. Happy receipt progression: prepared -> pending -> confirmed -> finalized -> release next action!
  {
    const env = await setupEnv();
    try {
      const prep = (await env.life.prepare(env.fundCall)).value;
      const rPrep = await env.life.reconcile(prep.intentId);
      assert.equal(rPrep.ok && rPrep.value.outcome === 'prepared' && rPrep.value.evidence === 'none', true, `${tag}: live prepared reconciles as prepared/none`);

      const sub = (await env.life.submit(prep)).value;
      // Still in mempool -> pending!
      assert.equal((await env.life.reconcile(sub.intent.intentId)).value.outcome, 'pending', `${tag}: mempool tx reconciles pending`);
      // Mine 1 block (depth 1 < confirmations 2) -> still pending!
      env.chain.mine(1);
      const r1 = (await env.life.reconcile(sub.intent.intentId)).value;
      assert.equal(r1.outcome === 'pending' && r1.evidence === 'receipt', true, `${tag}: depth 1 < 2 stays pending`);
      // Mine 2nd block (depth 2 === confirmations 2) -> confirmed!
      env.chain.mine(1);
      const r2 = (await env.life.reconcile(sub.intent.intentId)).value;
      assert.equal(r2.outcome === 'confirmed' && r2.intent.state === 'confirmed', true, `${tag}: depth 2 transitions to confirmed`);
      // Advance finalized head -> finalized & authorizeTerminal!
      env.chain.finalized = 1;
      const r3 = (await env.life.reconcile(sub.intent.intentId)).value;
      assert.equal(r3.outcome === 'finalized' && r3.intent.state === 'finalized', true, `${tag}: finalized head transitions to finalized`);
      assert.equal(env.journal.isTerminalVerified(sub.intent.intentId), true, `${tag}: finalized intent authorized as terminal`);

      // Now preparing a 'release' on funded escrow succeeds cleanly!
      const relPrep = await env.life.prepare({ binding: env.binding, action: 'release', expectedEscrowState: 'funded', call: { to: escrow, data: '0xbeef', value: '0' } });
      assert.equal(relPrep.ok && relPrep.value.request.nonce === '1', true, `${tag}: next release action reserves nonce 1 after finalized fund`);
    } finally {
      env.life.dispose();
      env.journal.dispose();
    }
  }

  // 2. Reverted receipt (depth 1 stays pending -> depth 2 reverted -> finalized reverted authorizes terminal)!
  {
    const env = await setupEnv();
    try {
      const prep = (await env.life.prepare({ binding: env.binding, action: 'fund', expectedEscrowState: 'absent', call: { to: escrow, data: '0xdead', value: '1000' } })).value;
      const sub = (await env.life.submit(prep)).value;
      env.chain.mine(1);
      assert.equal((await env.life.reconcile(sub.intent.intentId)).value.outcome, 'pending', `${tag}: shallow reverted stays pending`);
      env.chain.mine(1);
      const rev = (await env.life.reconcile(sub.intent.intentId)).value;
      assert.equal(rev.outcome === 'reverted' && rev.intent.state === 'failed', true, `${tag}: deep reverted transitions to failed`);
      assert.equal(env.journal.isTerminalVerified(sub.intent.intentId), false, `${tag}: unfinalized revert not yet terminal-verified`);
      env.chain.finalized = 1;
      await env.life.reconcile(sub.intent.intentId);
      assert.equal(env.journal.isTerminalVerified(sub.intent.intentId), true, `${tag}: finalized revert authorizes terminal`);
    } finally {
      env.life.dispose();
      env.journal.dispose();
    }
  }

  // 3. Reorg detection (latched confirmed -> reorged -> re-mined & finalized) + non-canonical receipt!
  {
    const env = await setupEnv();
    try {
      const prep = (await env.life.prepare(env.fundCall)).value;
      const sub = (await env.life.submit(prep)).value;
      env.chain.mine(2);
      assert.equal((await env.life.reconcile(sub.intent.intentId)).value.outcome, 'confirmed', `${tag}: confirmed before reorg`);
      // Non-canonical stale receipt -> reorged!
      env.chain.staleReceiptHash = sha256Hex('orphan-block');
      const nonCanon = (await env.life.reconcile(sub.intent.intentId)).value;
      assert.equal(nonCanon.outcome === 'reorged' && nonCanon.intent.state === 'reorged' && nonCanon.evidence === 'receipt', true, `${tag}: non-canonical receipt transitions confirmed -> reorged`);
      env.chain.staleReceiptHash = null;

      // Reorg the chain back to genesis, mine 2 blocks on new fork, finalize -> recovers to finalized!
      env.chain.reorg(2);
      env.chain.mine(2);
      env.chain.finalized = 1;
      // First reconcile after chain fork triggers authority contradiction (authority-conflict -> reorged); second consistent read recovers!
      const conflictRec = (await env.life.reconcile(sub.intent.intentId)).value;
      assert.equal(conflictRec.outcome === 'reorged' && conflictRec.evidence === 'authority-conflict', true, `${tag}: fork height/hash contradiction reports authority-conflict/reorged`);
      const recovered = (await env.life.reconcile(sub.intent.intentId)).value;
      assert.equal(recovered.outcome === 'finalized' && recovered.intent.state === 'finalized', true, `${tag}: consistent forward read recovers reorged -> finalized`);
    } finally {
      env.life.dispose();
      env.journal.dispose();
    }
  }

  // 4. Dropped intent after dropAfterBlocks -> moving-tip refusal -> exact drop -> same-nonce supersedes rebuild!
  {
    const env = await setupEnv();
    try {
      const prep = (await env.life.prepare(env.fundCall)).value;
      const sub = (await env.life.submit(prep)).value;
      // Drop tx from mempool!
      env.chain.drop(sub.hash);
      // Mine dropAfterBlocks - 1 (2 blocks) -> still pending!
      env.chain.mine(2);
      assert.equal((await env.life.reconcile(sub.intent.intentId)).value.outcome, 'pending', `${tag}: before dropAfterBlocks stays pending`);

      // Mine 3rd block (height 3 === preparedAtBlock 0 + dropAfterBlocks 3), but simulate moving tip on 2nd head('latest')!
      env.chain.mine(1);
      let latestReads = 0;
      env.chain.overrides.head = tagArg => {
        if (tagArg === 'latest') {
          latestReads++;
          if (latestReads === 2) return { ok: true, value: { number: '4', hash: sha256Hex('moved-tip') } };
        }
        return undefined;
      };
      const moving = await env.life.reconcile(sub.intent.intentId);
      assert.equal(moving.ok === false && moving.error.code === 'UNAVAILABLE', true, `${tag}: moving tip refuses premature drop with UNAVAILABLE`);
      env.chain.overrides = {};

      // Stable tip -> dropped (expired) + authorizeTerminal!
      const dropped = (await env.life.reconcile(sub.intent.intentId)).value;
      assert.equal(dropped.outcome === 'dropped' && dropped.intent.state === 'expired', true, `${tag}: stable tip past dropAfterBlocks transitions to expired`);

      // Explicit same-nonce supersedes rebuild!
      const rebuild = (await env.life.prepare({ ...env.fundCall, supersedes: sub.intent.intentId })).value;
      assert.equal(rebuild.request.nonce, '0', `${tag}: supersedes of dropped intent reuses exact nonce 0`);
      const sub2 = (await env.life.submit(rebuild)).value;
      // Re-reconciling dropped original while same-nonce successor is pending in pool stays 'dropped'!
      const stillDropped = (await env.life.reconcile(sub.intent.intentId)).value;
      assert.equal(stillDropped.outcome === 'dropped', true, `${tag}: dropped original stays dropped while same-nonce successor is in pool`);
      env.chain.mine(2);
      env.chain.finalized = 4;
      assert.equal((await env.life.reconcile(sub2.intent.intentId)).value.outcome, 'finalized', `${tag}: same-nonce successor finalizes cleanly`);
    } finally {
      env.life.dispose();
      env.journal.dispose();
    }
  }

  // 5. Replaced intent (nonce consumed elsewhere, no escrow effect) -> next-nonce supersedes rebuild!
  {
    const env = await setupEnv();
    try {
      const prep = (await env.life.prepare(env.fundCall)).value;
      const sub = (await env.life.submit(prep)).value;
      // Competing unrelated tx consumes nonce 0!
      env.chain.drop(sub.hash);
      env.chain.broadcast({ from: env.account, to: randAddress(rng), input: '0x00', value: '0', nonce: 0 });
      env.chain.mine(1);
      const rep = (await env.life.reconcile(sub.intent.intentId)).value;
      assert.equal(rep.outcome === 'replaced' && rep.intent.state === 'replaced', true, `${tag}: consumed nonce without escrow effect transitions to replaced`);
      const nextPrep = (await env.life.prepare({ ...env.fundCall, supersedes: sub.intent.intentId })).value;
      assert.equal(nextPrep.request.nonce, '1', `${tag}: supersedes of replaced intent advances to nonce 1`);
    } finally {
      env.life.dispose();
      env.journal.dispose();
    }
  }

  // 6. Hashless broadcast-unknown -> escrow-effect progression (pending -> confirmed -> finalized) & unexplained-effect safety!
  {
    const env = await setupEnv();
    try {
      const prep = (await env.life.prepare(env.fundCall)).value;
      // Wallet broadcasts into chain BUT throws before returning hash -> hashless broadcast-unknown!
      env.wallet.onSend = tx => {
        env.chain.broadcast(tx);
        throw Object.assign(new Error('timeout'), { code: -32603 });
      };
      const sub = await env.life.submit(prep);
      assert.equal(sub.ok === false && sub.error.code === 'BROADCAST_UNKNOWN', true, `${tag}: thrown send after broadcast -> BROADCAST_UNKNOWN`);

      env.chain.mine(1);
      const eff1 = (await env.life.reconcile(prep.intentId)).value;
      assert.equal(eff1.outcome === 'pending' && eff1.evidence === 'escrow-effect', true, `${tag}: hashless depth 1 -> pending/escrow-effect`);
      env.chain.mine(1);
      const eff2 = (await env.life.reconcile(prep.intentId)).value;
      assert.equal(eff2.outcome === 'confirmed' && eff2.evidence === 'escrow-effect' && eff2.intent.state === 'confirmed', true, `${tag}: hashless depth 2 -> confirmed/escrow-effect`);
      env.chain.finalized = 1;
      const eff3 = (await env.life.reconcile(prep.intentId)).value;
      assert.equal(eff3.outcome === 'finalized' && eff3.evidence === 'escrow-effect' && eff3.intent.state === 'finalized', true, `${tag}: hashless finalized -> finalized/escrow-effect`);
    } finally {
      env.life.dispose();
      env.journal.dispose();
    }

    // Known-hash missing receipt + visible escrow effect MUST stay pending (never falsely replaced)!
    const envUnexp = await setupEnv();
    try {
      const prep = (await envUnexp.life.prepare(envUnexp.fundCall)).value;
      const sub = (await envUnexp.life.submit(prep)).value;
      envUnexp.chain.drop(sub.hash);
      envUnexp.chain.broadcast({ from: envUnexp.account, to: escrow, input: '0xf00d', value: '1000', nonce: 0 });
      envUnexp.chain.mine(1);
      const rec = (await envUnexp.life.reconcile(sub.intent.intentId)).value;
      assert.equal(rec.outcome === 'pending', true, `${tag}: known-hash missing receipt with unexplained escrow effect stays pending`);
    } finally {
      envUnexp.life.dispose();
      envUnexp.journal.dispose();
    }
  }

  // 7. Receipt/tx/escrow integrity refusals on reconcile!
  {
    const env = await setupEnv();
    try {
      const prep = (await env.life.prepare(env.fundCall)).value;
      const sub = (await env.life.submit(prep)).value;
      env.chain.mine(1);

      // Finalized head > latest head -> INTEGRITY_FAILURE!
      env.chain.overrides.head = t => t === 'finalized' ? { ok: true, value: { number: '9', hash: sha256Hex('future-fin') } } : undefined;
      assert.equal((await env.life.reconcile(sub.intent.intentId)).error.code, 'INTEGRITY_FAILURE', `${tag}: finalized > latest -> INTEGRITY_FAILURE`);

      // Receipt transactionHash mismatch -> INTEGRITY_FAILURE!
      env.chain.overrides = { receipt: () => ({ ok: true, value: { transactionHash: sha256Hex('wrong'), blockNumber: '1', blockHash: env.chain.blocks[1].hash, status: 'success' } }) };
      assert.equal((await env.life.reconcile(sub.intent.intentId)).error.code, 'INTEGRITY_FAILURE', `${tag}: receipt hash mismatch -> INTEGRITY_FAILURE`);

      // Tx body input mismatch -> INTEGRITY_FAILURE!
      env.chain.overrides = { transaction: () => ({ ok: true, value: { hash: sub.hash, from: env.account, to: escrow, nonce: '0', input: '0x00', value: '1000', blockNumber: '1' } }) };
      assert.equal((await env.life.reconcile(sub.intent.intentId)).error.code, 'INTEGRITY_FAILURE', `${tag}: tx input mismatch -> INTEGRITY_FAILURE`);

      env.chain.overrides = {};
    } finally {
      env.life.dispose();
      env.journal.dispose();
    }

    // Successful receipt contradicting escrow state (escrow still 'absent') -> INTEGRITY_FAILURE!
    const envContra = await setupEnv();
    try {
      const prep = (await envContra.life.prepare(envContra.fundCall)).value;
      const sub = (await envContra.life.submit(prep)).value;
      envContra.chain.mine(1);
      envContra.chain.overrides = {
        escrowObservation: (target, r) => ({
          ok: true,
          value: { binding: target, generation: r.generation, requestSequence: r.requestSequence, anchor: { height: '1', hash: envContra.chain.blocks[1].hash }, state: 'absent', finality: 'pending', observedAt: 1_000 },
        }),
      };
      assert.equal((await envContra.life.reconcile(sub.intent.intentId)).error.code, 'INTEGRITY_FAILURE', `${tag}: success receipt contradicting absent escrow -> INTEGRITY_FAILURE`);
    } finally {
      envContra.life.dispose();
      envContra.journal.dispose();
    }
  }
});

// ============================================================================
// TEST 5: packages/domain/src/tx-lifecycle.ts (recoverApproval, restart recover() & dispose())
// ============================================================================
test('PBT: createEvmTxLifecycle recoverApproval native proof, restart recover() lease rules & dispose()', async () => {
  const seed = 0x51a7d005;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=tx-lifecycle-recover`;

  const otherAccount = randAddress(rng);
  const escrow = randAddress(rng);
  const token = randAddress(rng);
  const policy = evmFinalityPolicy({ chain: 'evm', finality: { kind: 'evm-finalized-tag' } }, 2, 3);
  const sharedStore = new MemoryVaultStore();
  const sharedVault = new EncryptedVaultService(sharedStore, crypto, { lifecycle: false });
  const sharedSession = (await sharedVault.create(PASS)).value;

  async function setupApprovalEnv(isolated = false) {
    const account = randAddress(rng);
    const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-v1', tradeId: randHex(rng, 32) };
    const otherBinding = { ...binding, tradeId: randHex(rng, 32) };
    const approveCall = { binding, action: 'approve', expectedEscrowState: 'absent', call: { to: token, data: '0x095ea7b3', value: '0' } };
    const fundCall = { binding: otherBinding, action: 'fund', expectedEscrowState: 'absent', call: { to: escrow, data: '0xf00d', value: '1000' } };
    const vault = isolated ? new EncryptedVaultService(new MemoryVaultStore(), crypto, { lifecycle: false }) : sharedVault;
    const session = isolated ? (await vault.create(PASS)).value : sharedSession;
    const chain = new ScriptedEvmChain(escrow, account);
    chain.includeReceiptDetails = true;
    const wallet = makeFakeWallet(chain, account);
    const journal = createLifecycleJournal({ vault, session, now: () => 3_000, validateCanonical: () => ({ ok: true, value: undefined }) });
    const life = createEvmTxLifecycle({ journal, reader: chain.reader(), wallet: wallet.request, policy, now: () => 3_000, retry: deterministicRetry });
    await life.walletChanged({ account, chainId: '31337', generation: 1 });
    return { account, approveCall, fundCall, vault, session, chain, wallet, journal, life };
  }

  // 1. recoverApproval: happy finalized success & reverted + full refusal matrix!
  {
    const env = await setupApprovalEnv();
    try {
      const prep = (await env.life.prepare(env.approveCall)).value;
      let broadcastHash = null;
      env.wallet.onSend = tx => {
        broadcastHash = env.chain.broadcast(tx);
        throw new Error('dropped reply');
      };
      assert.equal((await env.life.submit(prep)).error.code, 'BROADCAST_UNKNOWN', `${tag}: approve submit throws -> BROADCAST_UNKNOWN`);

      // Invalid hash -> INVALID_INPUT!
      assert.equal((await env.life.recoverApproval(prep.intentId, '0x123')).error.code, 'INVALID_INPUT', `${tag}: bad candidate hash -> INVALID_INPUT`);

      // Wrong wallet account / chain -> UNAUTHORIZED / WRONG_CHAIN!
      await env.life.walletChanged({ account: otherAccount, chainId: '31337', generation: 2 });
      assert.equal((await env.life.recoverApproval(prep.intentId, broadcastHash)).error.code, 'UNAUTHORIZED', `${tag}: wrong account -> UNAUTHORIZED`);
      await env.life.walletChanged({ account: env.account, chainId: '1', generation: 3 });
      assert.equal((await env.life.recoverApproval(prep.intentId, broadcastHash)).error.code, 'WRONG_CHAIN', `${tag}: wrong chain -> WRONG_CHAIN`);
      await env.life.walletChanged({ account: env.account, chainId: '31337', generation: 4 });

      // Mine approval into block 1 and finalize!
      env.chain.mine(2);
      env.chain.finalized = 1;

      // Missing finalizedHead -> UNAVAILABLE!
      env.chain.overrides.head = t => t === 'finalized' ? { ok: true, value: null } : undefined;
      assert.equal((await env.life.recoverApproval(prep.intentId, broadcastHash)).error.code, 'UNAVAILABLE', `${tag}: missing finalized head -> UNAVAILABLE`);

      // Receipt missing detailed fields (from/to/transactionIndex) -> INTEGRITY_FAILURE!
      env.chain.overrides = {};
      env.chain.includeReceiptDetails = false;
      assert.equal((await env.life.recoverApproval(prep.intentId, broadcastHash)).error.code, 'INTEGRITY_FAILURE', `${tag}: receipt lacking full proof fields -> INTEGRITY_FAILURE`);
      env.chain.includeReceiptDetails = true;

      // Consumed nonce <= request.nonce -> INTEGRITY_FAILURE!
      env.chain.overrides.transactionCount = () => ({ ok: true, value: '0' });
      assert.equal((await env.life.recoverApproval(prep.intentId, broadcastHash)).error.code, 'INTEGRITY_FAILURE', `${tag}: unconsumed nonce -> INTEGRITY_FAILURE`);

      // Final chainId drift -> WRONG_CHAIN!
      let cidCalls = 0;
      env.chain.overrides = { chainId: () => ({ ok: true, value: ++cidCalls === 1 ? '31337' : '1' }) };
      assert.equal((await env.life.recoverApproval(prep.intentId, broadcastHash)).error.code, 'WRONG_CHAIN', `${tag}: final chainId drift on recoverApproval -> WRONG_CHAIN`);
      env.chain.overrides = {};

      // Happy finalized recovery!
      const recovered = await env.life.recoverApproval(prep.intentId, broadcastHash);
      assert.equal(recovered.ok && recovered.value.outcome === 'finalized' && recovered.value.evidence === 'receipt' && recovered.value.intent.submission.hash === broadcastHash, true, `${tag}: recoverApproval finalizes hashless approve with native proof`);
      assert.equal(env.journal.isTerminalVerified(prep.intentId), true, `${tag}: recoverApproval authorizes terminal`);
    } finally {
      env.life.dispose();
      env.journal.dispose();
    }

    // Reverted approval recovery: shallow (< confirmations) -> UNAVAILABLE; deep (>= confirmations) -> reverted/failed!
    const envRev = await setupApprovalEnv();
    try {
      const prepRev = (await envRev.life.prepare({ ...envRev.approveCall, call: { to: token, data: '0xdead', value: '0' } })).value;
      let revHash = null;
      envRev.wallet.onSend = tx => {
        revHash = envRev.chain.broadcast(tx);
        throw new Error('dropped reply');
      };
      assert.equal((await envRev.life.submit(prepRev)).error.code, 'BROADCAST_UNKNOWN', `${tag}: reverted approve submit -> BROADCAST_UNKNOWN`);
      envRev.chain.mine(1);
      envRev.chain.finalized = 1;
      // Depth 1 < confirmations 2 -> UNAVAILABLE!
      assert.equal((await envRev.life.recoverApproval(prepRev.intentId, revHash)).error.code, 'UNAVAILABLE', `${tag}: shallow reverted approval -> UNAVAILABLE`);
      envRev.chain.mine(1);
      const revRes = await envRev.life.recoverApproval(prepRev.intentId, revHash);
      assert.equal(revRes.ok && revRes.value.outcome === 'reverted' && revRes.value.intent.state === 'failed', true, `${tag}: deep reverted approval recovers to failed`);
    } finally {
      envRev.life.dispose();
      envRev.journal.dispose();
    }
  }

  // 2. Session restart recover() semantics: local prepared approve cancelled immediately; non-live prepared fund obeys dropAfterBlocks lease!
  {
    const env = await setupApprovalEnv(true);
    let life2 = null;
    let journal2 = null;
    try {
      const appPrepRes = await env.life.prepare(env.approveCall);
      assert.equal(appPrepRes.ok, true, `${tag}: prepare approve at nonce 0 succeeds`);
      const appPrep = appPrepRes.value;
      // Reserve fund on distinct nonce 1 so both prepared intents coexist in the same profile!
      env.chain.nonces.set(env.account, 1);
      const fundPrepRes = await env.life.prepare(env.fundCall);
      assert.equal(fundPrepRes.ok, true, `${tag}: prepare fund at nonce 1 succeeds`);
      const fundPrep = fundPrepRes.value;

      // Simulate restart: dispose old lifecycle/journal, open fresh instances over the SAME durable store!
      env.life.dispose();
      env.journal.dispose();
      journal2 = createLifecycleJournal({ vault: env.vault, session: env.session, now: () => 4_000, validateCanonical: () => ({ ok: true, value: undefined }) });
      life2 = createEvmTxLifecycle({ journal: journal2, reader: env.chain.reader(), wallet: env.wallet.request, policy, now: () => 4_000, retry: deterministicRetry });
      await life2.walletChanged({ account: env.account, chainId: '31337', generation: 2 });

      const rec = await life2.recover();
      assert.equal(rec.ok, true, `${tag}: restart recover() succeeds`);
      // Local prepared approve was immediately cancelled & verified, so ONLY fundPrep remains unresolved!
      assert.equal(rec.value.length, 1, `${tag}: recover() cancels local approve immediately and retains non-live fund`);
      assert.equal(rec.value[0].intentId, fundPrep.intentId, `${tag}: non-live prepared fund returned for reconcile`);
      assert.equal(journal2.isTerminalVerified(appPrep.intentId), true, `${tag}: cancelled local approve is terminal-verified`);

      // Before dropAfterBlocks (height 2 < 3), reconcile leaves non-live fund in 'prepared'!
      env.chain.mine(2);
      const beforeLease = (await life2.reconcile(fundPrep.intentId)).value;
      assert.equal(beforeLease.outcome === 'prepared' && beforeLease.intent.state === 'prepared', true, `${tag}: non-live prepared fund kept within dropAfterBlocks lease`);

      // At height 3 === preparedAtBlock(0) + dropAfterBlocks(3), #expirePrepared cancels it (prepared -> failed) and natively classifies as reorged!
      env.chain.mine(1);
      const afterLease = (await life2.reconcile(fundPrep.intentId)).value;
      assert.equal(afterLease.outcome === 'reorged' && afterLease.intent.state === 'reorged', true, `${tag}: expired non-live fund re-classified natively via #expirePrepared`);
    } finally {
      life2?.dispose();
      journal2?.dispose();
      env.life.dispose();
      env.journal.dispose();
    }

    // 3. dispose() locks every lifecycle method!
    assert.equal((await life2.prepare(env.approveCall)).error.code, 'LOCKED', `${tag}: disposed prepare -> LOCKED`);
    assert.equal((await life2.reconcile('any')).error.code, 'LOCKED', `${tag}: disposed reconcile -> LOCKED`);
    assert.equal((await life2.recoverApproval('any', `0x${randHex(rng, 32)}`)).error.code, 'LOCKED', `${tag}: disposed recoverApproval -> LOCKED`);
    assert.equal((await life2.recover()).error.code, 'LOCKED', `${tag}: disposed recover -> LOCKED`);
  }
});
