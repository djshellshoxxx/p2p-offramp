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
import { encodeIntentPayload, MAX_REVISION, MAX_SNAPSHOT_JSON_BYTES } from '../../../packages/schemas/index.ts';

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

function mixedCaseAddress(lowerAddr) {
  let out = '0x';
  for (let i = 2; i < lowerAddr.length; i++) {
    const ch = lowerAddr[i];
    out += i % 2 === 0 ? ch.toUpperCase() : ch;
  }
  return out;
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
  let nextWriteThrow = false;
  let nextSyncDrift = false;
  let nextListOverride = null;
  let nextReadCollision = null;
  let captureError = null;
  const proxy = {
    readCalls: 0,
    writeCalls: 0,
    armWriteFault(code) { nextWriteFault = code; },
    armWriteThrow() { nextWriteThrow = true; },
    armSyncDrift() { nextSyncDrift = true; },
    armListOverride(value) { nextListOverride = value; },
    armReadCollision(record) { nextReadCollision = record; },
    armCaptureError(code) { captureError = code; },
    captureSession: (session, onRevoked) => {
      if (captureError !== null) {
        const code = captureError;
        captureError = null;
        return { ok: false, error: { code, retryable: false, message: 'capture fault' } };
      }
      return vault.captureSession(session, onRevoked);
    },
    read: async (sessionId, id) => {
      proxy.readCalls++;
      if (nextReadCollision !== null) {
        const rec = nextReadCollision;
        nextReadCollision = null;
        return { ok: true, value: rec };
      }
      return vault.read(sessionId, id);
    },
    list: async (sessionId, filter) => {
      if (nextListOverride !== null) {
        const val = nextListOverride;
        nextListOverride = null;
        return { ok: true, value: val };
      }
      return vault.list(sessionId, filter);
    },
    commit: async (sessionId, rev, mutations, signal, assertCurrent) => {
      if (mutations.length === 0 && nextSyncDrift) {
        nextSyncDrift = false;
        return { ok: true, value: rev + 1 };
      }
      if (mutations.length > 0) {
        proxy.writeCalls++;
        if (nextWriteThrow) {
          nextWriteThrow = false;
          throw new Error('injected commit io crash');
        }
        if (nextWriteFault !== null) {
          const code = nextWriteFault;
          nextWriteFault = null;
          return { ok: false, error: { code, retryable: false, message: 'injected fault' } };
        }
      }
      return vault.commit(sessionId, rev, mutations, signal, assertCurrent);
    },
  };
  return proxy;
}

async function clearVault(vault, session) {
  const lease = vault.captureSession(session, () => {});
  if (!lease.ok) return;
  try {
    const cur = lease.value.current();
    const existing = await vault.list(session.sessionId);
    if (cur && existing.ok && existing.value.length > 0) {
      await vault.commit(session.sessionId, cur.revision, existing.value.map(r => ({ op: 'delete', id: r.id })));
    }
  } finally {
    lease.value.dispose();
  }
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

    // Invalid/hostile validateCanonical returns (including non-bool ok WITH error payload to unshadow IJ-66)!
    for (const [label, fn, code] of [
      ['non-undef-val', () => ({ ok: true, value: 'bad' }), 'INTEGRITY_FAILURE'],
      ['non-bool-ok-with-error', () => ({ ok: 'yes', error: { code: 'WRONG_CHAIN' } }), 'INTEGRITY_FAILURE'],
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

    // Constructor captureSession initialError preservation (IJ-42)!
    {
      const capProxy = makeFaultVaultProxy(vault);
      capProxy.armCaptureError('UNSUPPORTED_ENVIRONMENT');
      const jCap = createIntentJournal({ vault: capProxy, session: sess, validateCanonical: () => ({ ok: true, value: undefined }) });
      try {
        assert.equal((await jCap.unresolved(binding, account)).error.code, 'UNSUPPORTED_PROVIDER', `${tag}: captureSession error surfaces UNSUPPORTED_PROVIDER`);
      } finally {
        jCap.dispose();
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
      // CoreSchemaError classification on invalid binding in unresolved() (IJ-02)!
      assert.equal((await j.unresolved({ chain: 'bad' }, account)).error.code, 'INVALID_INPUT', `${tag}: invalid binding CoreSchemaError -> INVALID_INPUT`);

      // Input/revision/state/replacementOf/profileId guards!
      const i0 = mkIntent(sess.profileId);
      assert.equal((await j.reserve(i0, -1)).error.code, 'INVALID_INPUT', `${tag}: negative expectedRevision -> INVALID_INPUT`);
      assert.equal((await j.reserve(i0, MAX_REVISION + 1)).error.code, 'INVALID_INPUT', `${tag}: expectedRevision > MAX_REVISION -> INVALID_INPUT`);
      assert.equal((await j.reserve(i0, sess.revision + 1)).error.code, 'CONFLICT', `${tag}: stale expectedRevision -> CONFLICT`);
      assert.equal((await j.reserve({ ...i0, state: 'pending', submission: { chain: 'evm', hash: txHash1, nonce: '0' } }, sess.revision)).error.code, 'CONFLICT', `${tag}: non-prepared reserve -> CONFLICT`);
      assert.equal((await j.reserve({ ...i0, replacementOf: b64url(randBytes(rng, 32)) }, sess.revision)).error.code, 'UNSUPPORTED_PROVIDER', `${tag}: reservation-only refuses replacementOf`);
      assert.equal((await j.reserve({ ...i0, originProfileId: randHex(rng, 16) }, sess.revision)).error.code, 'CONFLICT', `${tag}: mismatched originProfileId -> CONFLICT`);
      assert.equal((await j.reserve({ ...i0, sendMarkedAt: 500 }, sess.revision)).error.code, 'INVALID_INPUT', `${tag}: non-null sendMarkedAt on prepared reserve -> INVALID_INPUT`);

      // Legacy v1 prepared intent carrying non-null hash hits preparedOnly -> CONFLICT (IJ-17)!
      const v1WithHash = { ...mkIntent(sess.profileId, { nonce: '0', submission: { chain: 'evm', hash: txHash1, nonce: '0' } }), version: 1 };
      delete v1WithHash.sendMarkedAt;
      delete v1WithHash.originProfileId;
      assert.equal((await j.reserve(v1WithHash, sess.revision)).error.code, 'CONFLICT', `${tag}: legacy v1 prepared with non-null hash -> CONFLICT`);

      const preAc = new AbortController();
      preAc.abort();
      assert.equal((await j.reserve(i0, sess.revision, preAc.signal)).error.code, 'CANCELLED', `${tag}: pre-aborted reserve -> CANCELLED`);

      // Full vaultValue error mappings on reserve (IJ-06..09)!
      for (const [vErr, expectedCode] of [
        ['LOCKED', 'LOCKED'],
        ['CANCELLED', 'CANCELLED'],
        ['CONFLICT', 'CONFLICT'],
        ['LIMIT_EXCEEDED', 'LIMIT_EXCEEDED'],
        ['QUOTA_EXCEEDED', 'LIMIT_EXCEEDED'],
        ['REKEY_REQUIRED', 'LIMIT_EXCEEDED'],
        ['UNSUPPORTED_ENVIRONMENT', 'UNSUPPORTED_PROVIDER'],
        ['STORAGE_UNAVAILABLE', 'UNAVAILABLE'],
      ]) {
        faultVault.armWriteFault(vErr);
        const r = await j.reserve(i0, sess.revision);
        assert.equal(r.ok === false && r.error.code === expectedCode, true, `${tag} vaultErr:${vErr} -> ${expectedCode}`);
      }

      // recordId collision on vault.read -> CONFLICT (IJ-77)!
      faultVault.armReadCollision({ id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: 'x' });
      assert.equal((await j.reserve(i0, sess.revision)).error.code, 'CONFLICT', `${tag}: vault.read recordId collision -> CONFLICT`);

      // #synchronize revision drift -> CONFLICT (IJ-54)!
      faultVault.armSyncDrift();
      assert.equal((await j.unresolved(binding, account)).error.code, 'CONFLICT', `${tag}: synchronize revision drift -> CONFLICT`);

      // #scan integrity checks: array extra prop (IJ-55), bad kind/id (IJ-56), byte limit (IJ-58), dup recordId (IJ-60)!
      faultVault.armListOverride(Object.assign([], { extra: 1 }));
      assert.equal((await j.unresolved(binding, account)).error.code, 'INTEGRITY_FAILURE', `${tag}: #scan extra array prop -> INTEGRITY_FAILURE`);
      faultVault.armListOverride([{ id: randHex(rng, 16), kind: 'trade', schemaVersion: 1, payload: encodeIntentPayload(i0) }]);
      assert.equal((await j.unresolved(binding, account)).error.code, 'INTEGRITY_FAILURE', `${tag}: #scan wrong kind -> INTEGRITY_FAILURE`);
      faultVault.armListOverride([{ id: 'bad-id', kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(i0) }]);
      assert.equal((await j.unresolved(binding, account)).error.code, 'INTEGRITY_FAILURE', `${tag}: #scan non-32-hex id -> INTEGRITY_FAILURE`);
      const hugePayload = 'A'.repeat(MAX_SNAPSHOT_JSON_BYTES + 64);
      faultVault.armListOverride([
        { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: hugePayload },
      ]);
      assert.equal((await j.unresolved(binding, account)).error.code, 'LIMIT_EXCEEDED', `${tag}: #scan aggregate bytes > MAX_SNAPSHOT_JSON_BYTES -> LIMIT_EXCEEDED`);
      const dupRecId = randHex(rng, 16);
      faultVault.armListOverride([
        { id: dupRecId, kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(i0) },
        { id: dupRecId, kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(mkIntent(sess.profileId, { nonce: '7' })) },
      ]);
      assert.equal((await j.unresolved(binding, account)).error.code, 'INTEGRITY_FAILURE', `${tag}: #scan duplicate recordId -> INTEGRITY_FAILURE`);

      // Happy reserve with mixed-case EVM address to test EVM case folding (IJ-14)!
      const mixedAcct = mixedCaseAddress(account);
      const i0Mixed = { ...i0, account: mixedAcct };
      const res1 = await j.reserve(i0Mixed, sess.revision);
      assert.equal(res1.ok && /^[0-9a-f]{32}$/.test(res1.value), true, `${tag}: reserve succeeds with 32-hex recordId`);
      let rev = sess.revision + 1;

      // Same-binding active with lowercase EVM address -> CONFLICT, and unresolved(binding, lower) finds it (IJ-14)!
      assert.equal((await j.reserve(mkIntent(sess.profileId, { nonce: '1' }), rev)).error.code, 'CONFLICT', `${tag}: EVM case-insensitive same binding -> CONFLICT`);
      assert.equal((await j.unresolved(binding, account)).value.length, 1, `${tag}: EVM case-insensitive unresolved lookup finds mixed-case intent`);
      // Cross-binding same nonce on SAME network -> CONFLICT; on DIFFERENT network -> succeeds (IJ-74)!
      assert.equal((await j.reserve(mkIntent(sess.profileId, { binding: otherBinding, nonce: '0' }), rev)).error.code, 'CONFLICT', `${tag}: cross-binding same nonce same network -> CONFLICT`);
      const sepoliaBinding = { ...otherBinding, networkId: 'sepolia' };
      const resSepolia = await j.reserve(mkIntent(sess.profileId, { binding: sepoliaBinding, nonce: '0' }), rev);
      assert.equal(resSepolia.ok, true, `${tag}: cross-binding same nonce different networkId succeeds`);
      rev++;

      // Solana sameAccount is case-sensitive: distinct base58 accounts differing only in ASCII case both reserve on same binding (IJ-15)!
      const solBinding = { chain: 'solana', networkId: 'solana-localnet', deploymentId: 'sol-escrow-v1', tradeId: randHex(rng, 32) };
      const solA = 'So11111111111111111111111111111111111111112';
      const solB = 'so11111111111111111111111111111111111111112';
      const mkSol = acct => ({
        version: 2, sendMarkedAt: null, originProfileId: sess.profileId, intentId: b64url(randBytes(rng, 32)),
        binding: solBinding, account: acct, action: 'fund', state: 'prepared', walletGeneration: 0, expectedEscrowState: 'absent',
        preparedRequest: 'sol-req', submission: { chain: 'solana', signature: null, blockhash: '11111111111111111111111111111111', lastValidBlockHeight: '100' },
        replacementOf: null, createdAt: 500, updatedAt: 500,
      });
      assert.equal((await j.reserve(mkSol(solA), rev++)).ok, true, `${tag}: reserve Solana account A succeeds`);
      assert.equal((await j.reserve(mkSol(solB), rev++)).ok, true, `${tag}: reserve distinct-case Solana account B on same binding succeeds`);
      const solUnresB = await j.unresolved(solBinding, solB);
      assert.equal(solUnresB.ok && solUnresB.value.length === 1 && solUnresB.value[0].account === solB, true, `${tag}: Solana unresolved is case-sensitive`);

      // recordBroadcast refuses prepared directly (IJ-100) AND validates hash pre-scan on missing id (IJ-98)!
      assert.equal((await j.recordBroadcast(i0Mixed.intentId, txHash1)).error.code, 'CONFLICT', `${tag}: recordBroadcast refuses prepared intent`);
      assert.equal((await j.recordBroadcast(b64url(randBytes(rng, 32)), '0x123')).error.code, 'INVALID_INPUT', `${tag}: bad hash on missing id -> INVALID_INPUT before scan`);

      // reconcileNative refuses prepared!
      assert.equal((await j.reconcileNative(i0Mixed.intentId)).error.code, 'CONFLICT', `${tag}: reconcileNative refuses prepared`);

      // markSending: missing id -> CONFLICT; invalid now -> INVALID_INPUT; CONFLICT pass-through; STORAGE_UNAVAILABLE & raw throw -> BROADCAST_UNKNOWN (IJ-08, 53)!
      assert.equal((await j.markSending(b64url(randBytes(rng, 32)))).error.code, 'CONFLICT', `${tag}: markSending missing id -> CONFLICT`);
      nowMs = -1;
      assert.equal((await j.markSending(i0Mixed.intentId)).error.code, 'INVALID_INPUT', `${tag}: markSending invalid now -> INVALID_INPUT`);
      nowMs = 400; // < updatedAt (500) -> monotonic pin!
      faultVault.armWriteFault('CONFLICT');
      assert.equal((await j.markSending(i0Mixed.intentId)).error.code, 'CONFLICT', `${tag}: CONFLICT on markSending passes through (not BROADCAST_UNKNOWN)`);
      faultVault.armWriteFault('STORAGE_UNAVAILABLE');
      assert.equal((await j.markSending(i0Mixed.intentId)).error.code, 'BROADCAST_UNKNOWN', `${tag}: storage error on markSending -> BROADCAST_UNKNOWN`);
      faultVault.armWriteThrow();
      assert.equal((await j.markSending(i0Mixed.intentId)).error.code, 'BROADCAST_UNKNOWN', `${tag}: raw throw on markSending -> BROADCAST_UNKNOWN`);

      // Happy markSending with now < updatedAt (monotonic pin = 500)!
      assert.equal((await j.markSending(i0Mixed.intentId)).ok, true, `${tag}: markSending transitions prepared -> broadcast-unknown`);
      rev++;
      assert.equal((await j.markSending(i0Mixed.intentId)).error.code, 'CONFLICT', `${tag}: second markSending -> CONFLICT`);

      const unresAfterMark = await j.unresolved(binding, account);
      assert.equal(unresAfterMark.ok && unresAfterMark.value.length === 1, true, `${tag}: marked intent appears in unresolved`);
      assert.equal(unresAfterMark.value[0].state, 'broadcast-unknown', `${tag}: marked state is broadcast-unknown`);
      assert.equal(unresAfterMark.value[0].sendMarkedAt, 500, `${tag}: sendMarkedAt monotonic >= updatedAt (500)`);
      assert.equal(unresAfterMark.value[0].updatedAt, 500, `${tag}: updatedAt never moves backwards`);

      // Also verify markSending with now > createdAt sets sendMarkedAt === updatedAt === 650 (IJ-83)!
      const iClock = mkIntent(sess.profileId, { binding: { ...otherBinding, tradeId: randHex(rng, 32) }, nonce: '55', createdAt: 500, updatedAt: 500 });
      assert.equal((await j.reserve(iClock, rev++)).ok, true, `${tag}: reserve iClock succeeds`);
      nowMs = 650;
      assert.equal((await j.markSending(iClock.intentId)).ok, true, `${tag}: markSending iClock at now=650 succeeds`);
      rev++;
      const clockUnres = await j.unresolved(iClock.binding, account);
      assert.equal(clockUnres.ok && clockUnres.value[0].sendMarkedAt === 650 && clockUnres.value[0].updatedAt === 650, true, `${tag}: sendMarkedAt tracks updatedAt (650), not createdAt (500)`);

      // #native requires hash & nonce on terminal states even when intent itself is hashless/nonceless (IJ-93)!
      const iNull = mkIntent(sess.profileId, {
        binding: { ...otherBinding, tradeId: randHex(rng, 32) },
        submission: { chain: 'evm', hash: null, nonce: null },
      });
      assert.equal((await j.reserve(iNull, rev++)).ok, true, `${tag}: reserve hashless/nonceless intent succeeds`);
      assert.equal((await j.markSending(iNull.intentId)).ok, true, `${tag}: markSending hashless/nonceless intent succeeds`);
      rev++;
      nativeObs = {
        ok: true,
        value: { binding: iNull.binding, account, action: 'fund', state: 'finalized', hash: null, nonce: '0', replacementHash: null, anchor: { height: '10', hash: anchorHash }, canonical: true, finalized: true },
      };
      assert.equal((await j.reconcileNative(iNull.intentId)).error.code, 'INTEGRITY_FAILURE', `${tag}: finalized native obs missing hash -> INTEGRITY_FAILURE`);
      nativeObs = {
        ok: true,
        value: { binding: iNull.binding, account, action: 'fund', state: 'finalized', hash: txHash1, nonce: null, replacementHash: null, anchor: { height: '10', hash: anchorHash }, canonical: true, finalized: true },
      };
      assert.equal((await j.reconcileNative(iNull.intentId)).error.code, 'INTEGRITY_FAILURE', `${tag}: finalized native obs missing nonce -> INTEGRITY_FAILURE`);
      // IJ-N03 & IJ-N04: reconcileNative on hashless/nonceless intent populates BOTH submission.hash AND submission.nonce!
      nativeObs = {
        ok: true,
        value: { binding: iNull.binding, account, action: 'fund', state: 'pending', hash: txHash2, nonce: '5', replacementHash: null, anchor: { height: '10', hash: anchorHash }, canonical: true, finalized: false },
      };
      const learnedNull = await j.reconcileNative(iNull.intentId);
      assert.equal(learnedNull.ok && learnedNull.value.state === 'pending' && learnedNull.value.submission.hash === txHash2 && learnedNull.value.submission.nonce === '5', true, `${tag}: reconcileNative populates missing hash & nonce on hashless/nonceless intent`);
      rev++;

      // IJ-N02: broadcast-unknown record already carrying a non-null hash refuses recordBroadcast with CONFLICT!
      const iBuHashed = mkIntent(sess.profileId, {
        binding: { ...otherBinding, tradeId: randHex(rng, 32) },
        state: 'broadcast-unknown',
        sendMarkedAt: 500,
        submission: { chain: 'evm', hash: txHash1, nonce: '77' },
      });
      const putBuHashed = await vault.commit(sess.sessionId, rev++, [
        { op: 'put', record: { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(iBuHashed) } },
      ]);
      assert.equal(putBuHashed.ok, true, `${tag}: seed broadcast-unknown record already carrying hash`);
      assert.equal((await j.recordBroadcast(iBuHashed.intentId, txHash2)).error.code, 'CONFLICT', `${tag}: recordBroadcast refuses broadcast-unknown with existing hash -> CONFLICT`);

      // recordBroadcast: happy path, idempotent repeat, conflicting hash!
      nowMs = 650;
      assert.equal((await j.recordBroadcast(i0Mixed.intentId, txHash1)).ok, true, `${tag}: recordBroadcast writes pending + hash`);
      rev++;
      assert.equal((await j.recordBroadcast(i0Mixed.intentId, txHash1)).ok, true, `${tag}: identical recordBroadcast is idempotent`);
      assert.equal((await j.recordBroadcast(i0Mixed.intentId, txHash2)).error.code, 'CONFLICT', `${tag}: mismatched hash on pending -> CONFLICT`);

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
        ['bad-anchor-height', { ok: true, value: { ...baseNative, anchor: { height: 'bad', hash: anchorHash } } }],
        ['bad-anchor-hash', { ok: true, value: { ...baseNative, anchor: { height: '10', hash: '0x123' } } }],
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
        const r = await j.reconcileNative(i0Mixed.intentId);
        assert.equal(r.ok === false && r.error.code === 'INTEGRITY_FAILURE', true, `${tag} native:${label} -> INTEGRITY_FAILURE`);
      }

      // Non-canonical pending -> maps to 'reorged'!
      nowMs = 700;
      nativeObs = { ok: true, value: { ...baseNative, state: 'pending', canonical: false, finalized: false } };
      const reorged = await j.reconcileNative(i0Mixed.intentId);
      assert.equal(reorged.ok && reorged.value.state === 'reorged' && reorged.value.updatedAt === 700, true, `${tag}: noncanonical native observation maps to reorged`);
      rev++;

      // Finalized canonical -> transitions to 'finalized' AND releases unresolved() so a new reserve succeeds!
      nowMs = 800;
      nativeObs = { ok: true, value: { ...baseNative, state: 'finalized', canonical: true, finalized: true } };
      const fin = await j.reconcileNative(i0Mixed.intentId);
      assert.equal(fin.ok && fin.value.state === 'finalized', true, `${tag}: canonical finalized observation persisted`);
      rev++;
      const unresAfterFin = await j.unresolved(binding, account);
      assert.equal(unresAfterFin.ok && unresAfterFin.value.length === 0, true, `${tag}: natively finalized record released from unresolved`);

      // Unshadowed duplicate intentId check on a DIFFERENT binding & distinct nonce after i0Mixed finalized (IJ-72)!
      const dupIdOther = mkIntent(sess.profileId, { intentId: i0Mixed.intentId, binding: otherBinding, nonce: '99' });
      assert.equal((await j.reserve(dupIdOther, rev)).error.code, 'CONFLICT', `${tag}: duplicate intentId on otherBinding/resolved -> CONFLICT`);

      // Now a new intent for the same binding/account succeeds!
      const i1 = mkIntent(sess.profileId, { nonce: '1' });
      const resNext = await j.reserve(i1, rev++);
      assert.equal(resNext.ok, true, `${tag}: new reserve allowed after native finalized verification`);

      // Without readNative, persisted 'finalized' stays unresolved!
      const jNoRead = createIntentJournal({ vault, session: sess, validateCanonical: () => ({ ok: true, value: undefined }) });
      try {
        const u = await jNoRead.unresolved(binding, account);
        assert.equal(u.ok && u.value.length === 2, true, `${tag}: without readNative, persisted finalized stays unresolved`);
        assert.equal((await jNoRead.reconcileNative(i0Mixed.intentId)).error.code, 'UNSUPPORTED_PROVIDER', `${tag}: missing readNative -> UNSUPPORTED_PROVIDER`);
      } finally {
        jNoRead.dispose();
      }

      // Single-flight #active CONFLICT, pre-aborted entry check while #active (IJ-48), and unshadowed #guard abort (IJ-45)!
      const entered = deferred();
      const gate = deferred();
      const gateProxy = makeFaultVaultProxy(vault);
      const jGate = createIntentJournal({
        vault: gateProxy,
        session: sess,
        validateCanonical: async () => {
          entered.resolve();
          return gate.promise;
        },
      });
      try {
        const ac = new AbortController();
        const inFlight = jGate.reserve(mkIntent(sess.profileId, { binding: otherBinding, nonce: '9' }), rev, ac.signal);
        await entered.promise;
        const concurrent = await jGate.unresolved(binding, account);
        assert.equal(concurrent.ok === false && concurrent.error.code === 'CONFLICT', true, `${tag}: concurrent op during active job -> CONFLICT`);
        // Pre-aborted signal MUST fail CANCELLED even while #active is held (IJ-48)!
        const preAbortedRes = await jGate.unresolved(binding, account, preAc.signal);
        assert.equal(preAbortedRes.ok === false && preAbortedRes.error.code === 'CANCELLED', true, `${tag}: pre-aborted op during active job -> CANCELLED`);
        const readsBeforeAbort = gateProxy.readCalls;
        const writesBeforeAbort = gateProxy.writeCalls;
        ac.abort();
        gate.resolve({ ok: true, value: undefined });
        const abortedRes = await inFlight;
        assert.equal(abortedRes.ok === false && abortedRes.error.code === 'CANCELLED', true, `${tag}: in-flight abort during validateCanonical -> CANCELLED`);
        assert.equal(gateProxy.readCalls === readsBeforeAbort && gateProxy.writeCalls === writesBeforeAbort, true, `${tag}: #guard stops before vault.read/commit on in-flight abort`);
      } finally {
        gate.resolve({ ok: true, value: undefined });
        jGate.dispose();
      }

      // Unshadowed #guard session.revision !== job.revision check mid-validateCanonical (IJ-46)!
      const revEntered = deferred();
      const revGate = deferred();
      const revProxy = makeFaultVaultProxy(vault);
      const jRev = createIntentJournal({
        vault: revProxy,
        session: sess,
        validateCanonical: async () => {
          revEntered.resolve();
          return revGate.promise;
        },
      });
      try {
        const inFlightRev = jRev.reserve(mkIntent(sess.profileId, { binding: otherBinding, nonce: '10' }), rev);
        await revEntered.promise;
        // Concurrently advance vault revision while validateCanonical is suspended!
        const bumped = await vault.commit(sess.sessionId, rev, [
          { op: 'put', record: { id: randHex(rng, 16), kind: 'preference', schemaVersion: 1, payload: b64url(Buffer.from('bumped')) } },
        ]);
        assert.equal(bumped.ok, true, `${tag}: concurrent vault commit bumps revision`);
        rev++;
        const readsBeforeRev = revProxy.readCalls;
        const writesBeforeRev = revProxy.writeCalls;
        revGate.resolve({ ok: true, value: undefined });
        const revConflict = await inFlightRev;
        assert.equal(revConflict.ok === false && revConflict.error.code === 'CONFLICT', true, `${tag}: mid-op revision bump triggers #guard CONFLICT`);
        assert.equal(revProxy.readCalls === readsBeforeRev && revProxy.writeCalls === writesBeforeRev, true, `${tag}: #guard stops before vault.read/commit on revision bump`);
      } finally {
        revGate.resolve({ ok: true, value: undefined });
        jRev.dispose();
      }
    } finally {
      j.dispose();
    }
    assert.equal((await j.unresolved(binding, account)).error.code, 'LOCKED', `${tag}: disposed journal returns LOCKED`);
  }

  // 2. Durable reserve discoverability across post-commit lock, post-commit lock on markSending (IJ-51),
  //    onRevoked abort signal propagation (IJ-41) & foreign v1 markSending -> BROADCAST_UNKNOWN!
  {
    const store = new MemoryVaultStore();
    const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
    const s1 = (await vault.create(PASS)).value;
    const j1 = createIntentJournal({ vault, session: s1, validateCanonical: () => ({ ok: true, value: undefined }) });
    const intent = mkIntent(s1.profileId);
    try {
      const writesBefore = store.writes;
      // Lock vault synchronously right after compareAndSwap commits!
      store.onAfterCommit = () => vault.lock(s1.sessionId);
      const committedThenLocked = await j1.reserve(intent, s1.revision);
      assert.equal(committedThenLocked.ok && /^[0-9a-f]{32}$/.test(committedThenLocked.value), true, `${tag}: committed reserve still returns recordId after post-commit lock`);
      assert.equal(store.writes, writesBefore + 1, `${tag}: durable reserve performed 1 CAS write`);
    } finally {
      j1.dispose();
    }

    // Unlock fresh session: test post-commit lock during markSending -> BROADCAST_UNKNOWN (IJ-51) & onRevoked abort (IJ-41)!
    const s2 = (await vault.unlock(s1.profileId, PASS)).value;
    const foreignIntent = { ...mkIntent(randHex(rng, 16), { nonce: '2' }), version: 1 };
    delete foreignIntent.sendMarkedAt;
    delete foreignIntent.originProfileId;
    const putForeign = await vault.commit(s2.sessionId, s2.revision, [
      { op: 'put', record: { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(foreignIntent) } },
    ]);
    assert.equal(putForeign.ok, true, `${tag}: seed foreign v1 intent in vault`);

    const j2 = createIntentJournal({
      vault,
      session: s2,
      validateCanonical: () => ({ ok: true, value: undefined }),
    });
    const iMark = mkIntent(s2.profileId, { binding: otherBinding, nonce: '3' });
    try {
      const markForeign = await j2.markSending(foreignIntent.intentId);
      assert.equal(markForeign.ok === false && markForeign.error.code === 'BROADCAST_UNKNOWN', true, `${tag}: markSending refuses non-local v1 preparation with BROADCAST_UNKNOWN`);

      // Post-commit vault lock during markSending on a locally reserved intent MUST return BROADCAST_UNKNOWN (IJ-51)!
      assert.equal((await j2.reserve(iMark, s2.revision + 1)).ok, true, `${tag}: reserve iMark for post-commit lock test`);
      store.onAfterCommit = () => vault.lock(s2.sessionId);
      const lockedAfterMark = await j2.markSending(iMark.intentId);
      assert.equal(lockedAfterMark.ok === false && lockedAfterMark.error.code === 'BROADCAST_UNKNOWN', true, `${tag}: post-commit lock on markSending -> BROADCAST_UNKNOWN (not LOCKED)`);
    } finally {
      j2.dispose();
    }

    // Unlock s3 and verify captureSession onRevoked synchronously aborts in-flight readNative signal (IJ-41)!
    const s3 = (await vault.unlock(s1.profileId, PASS)).value;
    const revGate3 = deferred();
    const revEntered3 = deferred();
    let sig3 = null;
    const j3 = createIntentJournal({
      vault,
      session: s3,
      validateCanonical: () => ({ ok: true, value: undefined }),
      readNative: async (_intent, signal) => {
        sig3 = signal;
        revEntered3.resolve();
        return revGate3.promise;
      },
    });
    try {
      const recInFlight = j3.reconcileNative(iMark.intentId);
      await revEntered3.promise;
      assert.equal(sig3.aborted, false, `${tag}: readNative signal active before vault.lock`);
      vault.lock(s3.sessionId);
      assert.equal(sig3.aborted, true, `${tag}: vault.lock synchronously aborts active journal signal via onRevoked`);
      revGate3.resolve({ ok: false, error: { code: 'UNAVAILABLE', operationId: 'op', readOnly: true, message: 'locked', retryable: false } });
      const lockedRec = await recInFlight;
      assert.equal(lockedRec.ok === false && lockedRec.error.code === 'LOCKED', true, `${tag}: revoked reconcileNative returns LOCKED`);
    } finally {
      revGate3.resolve({ ok: false, error: { code: 'CANCELLED', operationId: 'op', readOnly: true, message: 'done', retryable: false } });
      j3.dispose();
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

  // 1. Independent hardcoded 9x9 transition matrix oracle (no circular LIFECYCLE_TRANSITIONS lookup!) — kills IJ-20..30!
  const EXPECTED_TRANSITIONS = {
    prepared: ['failed'],
    'broadcast-unknown': ['pending', 'confirmed', 'finalized', 'replaced', 'expired', 'failed'],
    pending: ['pending', 'confirmed', 'finalized', 'replaced', 'expired', 'failed', 'reorged'],
    confirmed: ['finalized', 'reorged'],
    finalized: ['reorged'],
    reorged: ['pending', 'confirmed', 'finalized', 'replaced', 'expired', 'failed'],
    failed: ['reorged'],
    expired: ['reorged'],
    replaced: ['reorged'],
  };
  {
    const allStates = Object.keys(EXPECTED_TRANSITIONS);
    assert.deepEqual(Object.keys(LIFECYCLE_TRANSITIONS).sort(), [...allStates].sort(), `${tag}: LIFECYCLE_TRANSITIONS exact 9 state keys`);
    for (const s of allStates) {
      assert.deepEqual([...LIFECYCLE_TRANSITIONS[s]].sort(), [...EXPECTED_TRANSITIONS[s]].sort(), `${tag} ${s}: LIFECYCLE_TRANSITIONS matches independent expected set`);
    }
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
          const legal = EXPECTED_TRANSITIONS[fromState].includes(toState) && !(fromState === 'pending' && toState === 'pending');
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

  // 2. observe() input/CAS/hash/monotonicity + authorizeTerminal + lifecycleReservable + lock revocation (IJ-31,33,36,37,39,76,80,103,105,113,116)!
  {
    const otherAccount = randAddress(rng);
    const otherBinding = { ...binding, tradeId: randHex(rng, 32) };
    const store = new MemoryVaultStore();
    const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
    const sess = (await vault.create(PASS)).value;
    const faultVault = makeFaultVaultProxy(vault);
    let nowMs = 300;
    const j = createLifecycleJournal({ vault: faultVault, session: sess, now: () => nowMs, validateCanonical: () => ({ ok: true, value: undefined }) });
    try {
      assert.equal(j.currentProfileId(), sess.profileId, `${tag}: currentProfileId matches unlocked profile`);
      assert.equal(j.currentRevision(), 0, `${tag}: initial currentRevision === 0`);

      const i1 = mkIntent(sess.profileId, '0', { createdAt: 100, updatedAt: 300 });
      assert.equal(j.hasLocalPreparation(i1), true, `${tag}: local v2 unmarked intent hasLocalPreparation=true`);
      assert.equal(j.hasLocalPreparation({ ...i1, sendMarkedAt: 100 }), false, `${tag}: marked intent hasLocalPreparation=false`);
      assert.equal(j.hasLocalPreparation({ ...i1, originProfileId: randHex(rng, 16) }), false, `${tag}: foreign originProfileId hasLocalPreparation=false`);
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

      // Monotonic updatedAt on observe when now < current.updatedAt (IJ-113)!
      nowMs = 200;
      const cancelled1 = await j.observe(i1.intentId, { state: 'failed', hash: null, from: 'prepared' });
      assert.equal(cancelled1.ok && cancelled1.value.updatedAt === 300, true, `${tag}: observe preserves monotonic updatedAt=300 when now=200`);
      nowMs = 300;
      assert.equal(j.isTerminalVerified(i1.intentId), true, `${tag}: live prepared cancel sets isTerminalVerified`);

      // Unverified RELEASED_STATE blocks fresh reserve (IJ-37)!
      j.revokeTerminalVerification(i1.intentId);
      assert.equal(j.isTerminalVerified(i1.intentId), false, `${tag}: revokeTerminalVerification clears verified status`);
      assert.equal((await j.reserve(mkIntent(sess.profileId, '0'), j.currentRevision())).error.code, 'CONFLICT', `${tag}: unverified failed record blocks fresh reserve`);
      // IJ-N05: authorizeTerminal refuses mismatched terminal state even when record is terminal & hash matches!
      assert.equal((await j.authorizeTerminal(i1.intentId, { state: 'finalized', hash: null })).error.code, 'CONFLICT', `${tag}: authorizeTerminal refuses mismatched terminal state on failed -> CONFLICT`);
      assert.equal((await j.authorizeTerminal(i1.intentId, { state: 'failed', hash: null })).ok, true, `${tag}: authorizeTerminal re-verifies failed`);
      assert.equal(j.isTerminalVerified(i1.intentId), true, `${tag}: authorizeTerminal sets isTerminalVerified`);

      // IJ-N06: observe() on non-EVM (Solana) intent refuses UNSUPPORTED_PROVIDER!
      const solIntent = mkIntent(sess.profileId, '0', {
        binding: { chain: 'solana', networkId: 'solana-localnet', deploymentId: 'sol-escrow-v1', tradeId: randHex(rng, 32) },
        account: '11111111111111111111111111111111',
        submission: { chain: 'solana', signature: null, blockhash: '11111111111111111111111111111111', lastValidBlockHeight: '100' },
      });
      assert.equal((await j.reserve(solIntent, j.currentRevision())).ok, true, `${tag}: reserve Solana intent in LifecycleJournal succeeds`);
      assert.equal((await j.observe(solIntent.intentId, { state: 'failed', hash: null })).error.code, 'UNSUPPORTED_PROVIDER', `${tag}: observe refuses non-EVM Solana intent -> UNSUPPORTED_PROVIDER`);

      // Verified RELEASED_STATE refuses replacementOf naming it (IJ-33)!
      assert.equal((await j.reserve(mkIntent(sess.profileId, '0', { replacementOf: i1.intentId }), j.currentRevision())).error.code, 'CONFLICT', `${tag}: replacementOf naming failed (non-successor) -> CONFLICT`);

      // Cross-binding same nonce bypass when prior binding record is verified RELEASED_STATE in lifecycle mode (IJ-76)!
      const iOtherBind = mkIntent(sess.profileId, '0', { binding: otherBinding });
      assert.equal((await j.reserve(iOtherBind, j.currentRevision())).ok, true, `${tag}: cross-binding same nonce succeeds after verified failed release`);

      // lifecycleReservable sameAccount separation: otherAccount can reserve on SAME otherBinding while account is active (IJ-31)!
      const iOtherAcct = mkIntent(sess.profileId, '0', { binding: otherBinding, account: otherAccount });
      assert.equal((await j.reserve(iOtherAcct, j.currentRevision())).ok, true, `${tag}: distinct account reserves on same binding cleanly`);
      // Cancel iOtherBind so account's nonce 0 is free again for i2!
      assert.equal((await j.observe(iOtherBind.intentId, { state: 'failed', hash: null, from: 'prepared' })).ok, true, `${tag}: cancel iOtherBind cleanly`);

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
      assert.equal((await j.authorizeTerminal(i2.intentId, { state: 'finalized', hash: hashA })).error.code, 'CONFLICT', `${tag}: authorizeTerminal refuses mismatched terminal state on expired -> CONFLICT`);
      assert.equal((await j.authorizeTerminal(i2.intentId, { state: 'expired', hash: hashB })).error.code, 'CONFLICT', `${tag}: authorizeTerminal refuses wrong hash`);
      assert.equal((await j.authorizeTerminal(i2.intentId, { state: 'expired', hash: hashA })).ok, true, `${tag}: authorizeTerminal verifies expired`);

      // Different account naming account's expired i2 in replacementOf -> CONFLICT (IJ-31)!
      assert.equal((await j.reserve(mkIntent(sess.profileId, '0', { account: otherAccount, replacementOf: i2.intentId }), j.currentRevision())).error.code, 'CONFLICT', `${tag}: otherAccount cannot supersede account's expired intent`);

      // Verified expired refuses missing replacementOf or wrong nonce!
      assert.equal((await j.reserve(mkIntent(sess.profileId, '0'), j.currentRevision())).error.code, 'CONFLICT', `${tag}: expired requires explicit replacementOf`);
      assert.equal((await j.reserve(mkIntent(sess.profileId, '1', { replacementOf: i2.intentId }), j.currentRevision())).error.code, 'CONFLICT', `${tag}: expired successor requires exact same nonce`);
      assert.equal((await j.reserve(i3Same, j.currentRevision())).ok, true, `${tag}: same-nonce successor of expired reserves cleanly`);

      // markSending rechecks replacementOf lifecycleReservable if original verification was revoked (IJ-80)!
      j.revokeTerminalVerification(i2.intentId);
      assert.equal((await j.markSending(i3Same.intentId)).error.code, 'CONFLICT', `${tag}: markSending refuses successor after original verification revoked`);
      assert.equal((await j.authorizeTerminal(i2.intentId, { state: 'expired', hash: hashA })).ok, true, `${tag}: re-authorize i2 succeeds`);

      assert.equal((await j.markSending(i3Same.intentId)).ok, true, `${tag}: markSending i3Same succeeds`);
      assert.equal((await j.observe(i3Same.intentId, { state: 'replaced', hash: null, from: 'broadcast-unknown' })).ok, true, `${tag}: i3Same -> replaced`);
      assert.equal((await j.authorizeTerminal(i3Same.intentId, { state: 'replaced', hash: null })).ok, true, `${tag}: authorizeTerminal verifies replaced`);
      // Verified 'replaced' refuses fresh reserve with replacementOf: null (IJ-39)!
      assert.equal((await j.reserve(mkIntent(sess.profileId, '1'), j.currentRevision())).error.code, 'CONFLICT', `${tag}: replaced requires explicit replacementOf`);

      // Successor of verified 'replaced' at next nonce ('1') succeeds!
      const i4Next = mkIntent(sess.profileId, '1', { replacementOf: i3Same.intentId });
      assert.equal((await j.reserve(i4Next, j.currentRevision())).ok, true, `${tag}: next-nonce successor of replaced reserves cleanly`);

      // Unshadowed duplicate-successor check (IJ-36) AND observe deleting #verifiedTerminals on finalized->reorged (IJ-116)!
      const bDupSucc = { ...binding, tradeId: randHex(rng, 32) };
      const origExp = mkIntent(sess.profileId, '5', { binding: bDupSucc });
      assert.equal((await j.reserve(origExp, j.currentRevision())).ok, true, `${tag}: reserve origExp on bDupSucc`);
      assert.equal((await j.markSending(origExp.intentId)).ok, true, `${tag}: markSending origExp`);
      assert.equal((await j.observe(origExp.intentId, { state: 'expired', hash: null, from: 'broadcast-unknown' })).ok, true, `${tag}: origExp -> expired`);
      assert.equal((await j.authorizeTerminal(origExp.intentId, { state: 'expired', hash: null })).ok, true, `${tag}: verify origExp`);
      const succ1 = mkIntent(sess.profileId, '5', { binding: bDupSucc, replacementOf: origExp.intentId });
      assert.equal((await j.reserve(succ1, j.currentRevision())).ok, true, `${tag}: reserve first successor succ1`);
      assert.equal((await j.markSending(succ1.intentId)).ok, true, `${tag}: markSending succ1`);
      assert.equal((await j.observe(succ1.intentId, { state: 'finalized', hash: hashA, from: 'broadcast-unknown' })).ok, true, `${tag}: succ1 -> finalized`);
      assert.equal((await j.authorizeTerminal(succ1.intentId, { state: 'finalized', hash: hashA })).ok, true, `${tag}: verify succ1 finalized`);
      // Now succ1 is in RELEASED_STATES and verified, so ONLY line 101 blocks a second successor naming origExp (IJ-36)!
      assert.equal((await j.reserve(mkIntent(sess.profileId, '5', { binding: bDupSucc, replacementOf: origExp.intentId }), j.currentRevision())).error.code, 'CONFLICT', `${tag}: second successor for same expired origExp refused CONFLICT after succ1 finalized`);
      // Transitioning finalized -> reorged MUST delete #verifiedTerminals (IJ-116)!
      assert.equal(j.isTerminalVerified(succ1.intentId), true, `${tag}: succ1 terminal verified before reorg`);
      assert.equal((await j.observe(succ1.intentId, { state: 'reorged', hash: hashA, from: 'finalized' })).ok, true, `${tag}: succ1 finalized -> reorged`);
      assert.equal(j.isTerminalVerified(succ1.intentId), false, `${tag}: observe clears verified terminal on finalized -> reorged`);

      const listed = await j.list();
      assert.equal(listed.ok && listed.value.length === 9, true, `${tag}: list() returns all 9 journal records`);

      // vault.lock (without j.dispose()) immediately revokes isTerminalVerified (IJ-103)!
      assert.equal(j.isTerminalVerified(i1.intentId), true, `${tag}: i1 verified before vault.lock`);
      vault.lock(sess.sessionId);
      assert.equal(j.isTerminalVerified(i1.intentId), false, `${tag}: vault.lock clears isTerminalVerified even before dispose`);
    } finally {
      j.dispose();
    }
    assert.equal(j.currentProfileId(), null, `${tag}: currentProfileId === null after dispose`);
    assert.equal(j.currentRevision(), null, `${tag}: currentRevision === null after dispose`);
  }

  // 3. #scan integrity & auto-verify guards: schemaVersion, dup intentId, local vs marked/foreign failed approve (IJ-62, IJ-63)!
  {
    const storeA = new MemoryVaultStore();
    const vaultA = new EncryptedVaultService(storeA, crypto, { lifecycle: false });
    const sessA = (await vaultA.create(PASS)).value;
    const localApprove = mkIntent(sessA.profileId, '0', {
      binding: { ...binding, tradeId: randHex(rng, 32) }, action: 'approve', state: 'failed', sendMarkedAt: null,
    });
    const markedApprove = mkIntent(sessA.profileId, '1', {
      binding: { ...binding, tradeId: randHex(rng, 32) }, action: 'approve', state: 'failed', sendMarkedAt: 100,
    });
    const foreignApprove = mkIntent(randHex(rng, 16), '2', {
      binding: { ...binding, tradeId: randHex(rng, 32) }, action: 'approve', state: 'failed', sendMarkedAt: null,
    });
    const seededA = await vaultA.commit(sessA.sessionId, sessA.revision, [
      { op: 'put', record: { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(localApprove) } },
      { op: 'put', record: { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(markedApprove) } },
      { op: 'put', record: { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(foreignApprove) } },
    ]);
    assert.equal(seededA.ok, true, `${tag}: seed local/marked/foreign failed approve records`);
    const jAuto = createLifecycleJournal({ vault: vaultA, session: sessA, validateCanonical: () => ({ ok: true, value: undefined }) });
    try {
      assert.equal((await jAuto.list()).ok, true, `${tag}: #scan reads seeded approve records`);
      assert.equal(jAuto.isTerminalVerified(localApprove.intentId), true, `${tag}: #scan auto-verifies local unmarked failed approve`);
      assert.equal(jAuto.isTerminalVerified(markedApprove.intentId), false, `${tag}: #scan never auto-verifies marked failed approve`);
      assert.equal(jAuto.isTerminalVerified(foreignApprove.intentId), false, `${tag}: #scan never auto-verifies foreign-profile failed approve`);
    } finally {
      jAuto.dispose();
    }

    // Duplicate intentId -> INTEGRITY_FAILURE & schemaVersion !== 1 -> UNSUPPORTED_VERSION (reuse fault proxy on same vault)!
    const dupProxy = makeFaultVaultProxy(vaultA);
    const dup = mkIntent(sessA.profileId, '0');
    const jScan = createLifecycleJournal({ vault: dupProxy, session: sessA, validateCanonical: () => ({ ok: true, value: undefined }) });
    try {
      dupProxy.armListOverride([
        { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(dup) },
        { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(dup) },
      ]);
      assert.equal((await jScan.list()).error.code, 'INTEGRITY_FAILURE', `${tag}: duplicate intentId in vault -> INTEGRITY_FAILURE`);
      dupProxy.armListOverride([
        { id: randHex(rng, 16), kind: 'journal', schemaVersion: 2, payload: encodeIntentPayload(dup) },
      ]);
      assert.equal((await jScan.list()).error.code, 'UNSUPPORTED_VERSION', `${tag}: schemaVersion !== 1 -> UNSUPPORTED_VERSION`);
    } finally {
      jScan.dispose();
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
  const hostileFin = Object.assign(Object.create({}), { kind: 'evm-finalized-tag' }); // TX-02
  const getterNet = { finality: { kind: 'evm-finalized-tag' } };
  Object.defineProperty(getterNet, 'chain', { get() { throw new Error('boom'); } });
  for (const badNet of [null, [], hostileNet, getterNet, { chain: 'evm', finality: hostileFin }, { chain: 'solana', finality: { kind: 'evm-finalized-tag' } }, { chain: 'evm', finality: { kind: 'confirmations' } }, { chain: 'evm', finality: null }]) {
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
    const baseJournal = createLifecycleJournal({
      vault: sharedVault,
      session: sharedSession,
      now: () => nowMs,
      validateCanonical: () => ({ ok: true, value: undefined }),
    });
    const hooks = {
      onList: null,
      onReserve: null,
      onMarkSending: null,
      onObserve: null,
      overrideProfileId: undefined,
    };
    const journal = overrides.journal ?? {
      currentProfileId: () => (hooks.overrideProfileId !== undefined ? hooks.overrideProfileId : baseJournal.currentProfileId()),
      hasLocalPreparation: intent => baseJournal.hasLocalPreparation(intent),
      isTerminalVerified: id => baseJournal.isTerminalVerified(id),
      revokeTerminalVerification: id => baseJournal.revokeTerminalVerification(id),
      authorizeTerminal: (id, tr, sig) => baseJournal.authorizeTerminal(id, tr, sig),
      reserve: async (intent, rev, sig) => hooks.onReserve ? hooks.onReserve(() => baseJournal.reserve(intent, rev, sig)) : baseJournal.reserve(intent, rev, sig),
      markSending: async (id, sig) => hooks.onMarkSending ? hooks.onMarkSending(() => baseJournal.markSending(id, sig)) : baseJournal.markSending(id, sig),
      recordBroadcast: (id, h, sig) => baseJournal.recordBroadcast(id, h, sig),
      reconcileNative: (id, sig) => baseJournal.reconcileNative(id, sig),
      unresolved: (b, a, sig) => baseJournal.unresolved(b, a, sig),
      observe: async (id, tr, sig) => hooks.onObserve ? hooks.onObserve(() => baseJournal.observe(id, tr, sig), id, tr) : baseJournal.observe(id, tr, sig),
      list: async sig => hooks.onList ? hooks.onList(() => baseJournal.list(sig)) : baseJournal.list(sig),
      currentRevision: () => baseJournal.currentRevision(),
      dispose: () => baseJournal.dispose(),
    };
    const life = createEvmTxLifecycle({
      journal,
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
    return { account, binding, fundInput, chain, wallet, journal, baseJournal, hooks, life, setNow: v => { nowMs = v; } };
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

  // 2. walletChanged invalidation (null, invalid catch, same-context no-op, mid-flight gen++) + prepare validation matrix!
  {
    const env = setupEnv();
    try {
      assert.equal((await env.life.prepare(env.fundInput())).error.code, 'LOCKED', `${tag}: prepare before walletChanged -> LOCKED`);
      await assert.rejects(() => env.life.walletChanged({ account: 'bad', chainId: '31337', generation: 0 }), TypeError, `${tag}: invalid wallet account throws TypeError`);
      await assert.rejects(() => env.life.walletChanged({ account: env.account, chainId: '31337', generation: -1 }), TypeError, `${tag}: negative wallet generation throws TypeError`);

      await env.life.walletChanged({ account: env.account, chainId: '31337', generation: 1 });
      // Invalid hex chainId throws TypeError AND invalidates active context + cancels live prep (TX-29, TX-31)!
      const prepInv = (await env.life.prepare(env.fundInput())).value;
      await assert.rejects(() => env.life.walletChanged({ account: env.account, chainId: '0x7a69', generation: 2 }), TypeError, `${tag}: hex chainId throws TypeError`);
      assert.equal((await env.life.prepare(env.fundInput())).error.code, 'LOCKED', `${tag}: invalid walletChanged clears context to LOCKED`);
      assert.equal((await env.journal.list()).value.find(r => r.intentId === prepInv.intentId)?.state, 'failed', `${tag}: invalid walletChanged cancels prepared intent`);

      // walletChanged(null) clears context & cancels prepared intent (TX-28)!
      await env.life.walletChanged({ account: env.account, chainId: '31337', generation: 2 });
      const prepNull = (await env.life.prepare(env.fundInput())).value;
      await env.life.walletChanged(null);
      assert.equal((await env.life.prepare(env.fundInput())).error.code, 'LOCKED', `${tag}: walletChanged(null) locks lifecycle`);
      assert.equal((await env.life.submit(prepNull)).error.code, 'CONFLICT', `${tag}: walletChanged(null) invalidates submit`);
      assert.equal((await env.journal.list()).value.find(r => r.intentId === prepNull.intentId)?.state, 'failed', `${tag}: walletChanged(null) durably cancels prepared intent`);

      // Unshadowed same-context walletChanged no-op: submit(prepSame) STILL succeeds (TX-32)!
      await env.life.walletChanged({ account: env.account, chainId: '31337', generation: 3 });
      const prepSame = (await env.life.prepare(env.fundInput())).value;
      await env.life.walletChanged({ account: env.account, chainId: '31337', generation: 3 });
      const subSame = await env.life.submit(prepSame);
      assert.equal(subSame.ok && subSame.value.intent.state === 'pending', true, `${tag}: same-context walletChanged is no-op and preserves live prepare`);
      // Mine & finalize so binding is clean; switch to fresh env for validation matrix!
    } finally {
      env.life.dispose();
      env.journal.dispose();
    }

    const env2 = setupEnv();
    try {
      await env2.life.walletChanged({ account: env2.account, chainId: '31337', generation: 1 });
      const prep = await env2.life.prepare(env2.fundInput());
      assert.equal(prep.ok && prep.value.request.nonce === '0', true, `${tag}: prepare succeeds with nonce 0`);

      // Changing wallet account invalidates prepared intent and durably cancels it!
      await env2.life.walletChanged({ account: otherAccount, chainId: '31337', generation: 2 });
      assert.equal((await env2.life.submit(prep.value)).error.code, 'CONFLICT', `${tag}: invalidated prepare refused CONFLICT on submit`);
      assert.equal((await env2.journal.list()).value.find(r => r.intentId === prep.value.intentId)?.state, 'failed', `${tag}: walletChanged durably cancelled prepared intent to failed`);

      await env2.life.walletChanged({ account: env2.account, chainId: '31337', generation: 3 });
      // Pre-aborted prepare with INVALID input MUST return CANCELLED before input validation (TX-34)!
      const preAc = new AbortController();
      preAc.abort();
      assert.equal((await env2.life.prepare(env2.fundInput({ action: 'payout' }), preAc.signal)).error.code, 'CANCELLED', `${tag}: pre-aborted prepare returns CANCELLED even with invalid input`);
      assert.equal((await env2.life.prepare(env2.fundInput({ binding: { ...env2.binding, chain: 'solana' } }))).error.code, 'INVALID_INPUT', `${tag}: non-evm binding -> INVALID_INPUT`);
      assert.equal((await env2.life.prepare(env2.fundInput({ action: 'payout' }))).error.code, 'INVALID_INPUT', `${tag}: invalid action -> INVALID_INPUT`);
      assert.equal((await env2.life.prepare(env2.fundInput({ expectedEscrowState: 'released' }))).error.code, 'INVALID_INPUT', `${tag}: invalid expectedEscrowState -> INVALID_INPUT`);
      assert.equal((await env2.life.prepare(env2.fundInput({ call: { to: 'bad', data: '0xf00d', value: '0' } }))).error.code, 'INVALID_INPUT', `${tag}: bad call.to -> INVALID_INPUT`);
      assert.equal((await env2.life.prepare(env2.fundInput({ call: { to: escrow, data: '0xf00', value: '0' } }))).error.code, 'INVALID_INPUT', `${tag}: odd hex call.data -> INVALID_INPUT`);
      assert.equal((await env2.life.prepare(env2.fundInput({ supersedes: 123 }))).error.code, 'INVALID_INPUT', `${tag}: non-string supersedes -> INVALID_INPUT`);

      env2.chain.chainId = '1';
      assert.equal((await env2.life.prepare(env2.fundInput())).error.code, 'WRONG_CHAIN', `${tag}: reader chainId !== wallet chainId -> WRONG_CHAIN`);
      env2.chain.chainId = '31337';

      assert.equal((await env2.life.prepare(env2.fundInput({ expectedEscrowState: 'funded' }))).error.code, 'CONFLICT', `${tag}: escrow state !== expectedEscrowState -> CONFLICT`);

      env2.chain.overrides.head = () => ({ ok: true, value: null });
      assert.equal((await env2.life.prepare(env2.fundInput())).error.code, 'UNAVAILABLE', `${tag}: null latest head -> UNAVAILABLE`);
      // TX-N01: unshadowed readBlock validation at headHeight(1) > anchorHeight(0) (avoids L396 hash comparison shadowing)!
      for (const [label, badHead] of [
        ['bad-hash-short', { number: '1', hash: '0xbad' }],
        ['bad-hash-upper', { number: '1', hash: `0x${'A'.repeat(64)}` }],
        ['bad-number', { number: 'abc', hash: sha256Hex('bad-num') }],
      ]) {
        env2.chain.overrides.head = tagArg => tagArg === 'latest' ? { ok: true, value: badHead } : undefined;
        assert.equal((await env2.life.prepare(env2.fundInput())).error.code, 'INTEGRITY_FAILURE', `${tag} readBlock:${label} -> INTEGRITY_FAILURE`);
      }
      env2.chain.overrides.head = tagArg => tagArg === 'latest' ? { ok: true, value: { number: '0', hash: sha256Hex('fork-head') } } : undefined;
      assert.equal((await env2.life.prepare(env2.fundInput())).error.code, 'INTEGRITY_FAILURE', `${tag}: head hash mismatch with observation anchor -> INTEGRITY_FAILURE`);
      // headHeight < anchorHeight -> INTEGRITY_FAILURE (TX-38)!
      env2.chain.mine(2);
      env2.chain.overrides.head = tagArg => tagArg === 'latest' ? { ok: true, value: { number: '1', hash: env2.chain.blocks[1].hash } } : undefined;
      assert.equal((await env2.life.prepare(env2.fundInput())).error.code, 'INTEGRITY_FAILURE', `${tag}: headHeight < anchorHeight -> INTEGRITY_FAILURE`);
      env2.chain.overrides = {};

      // Pending mempool tx at nonce 0 makes prepare() pick pending nonce '1' (TX-45)!
      env2.chain.broadcast({ from: env2.account, to: randAddress(rng), input: '0x00', value: '0', nonce: 0 });
      const prepPending = await env2.life.prepare(env2.fundInput());
      assert.equal(prepPending.ok && prepPending.value.request.nonce === '1', true, `${tag}: prepare reads pending nonce 1 when nonce 0 is in mempool`);
      await env2.life.walletChanged({ account: env2.account, chainId: '31337', generation: 4 });

      // negative now() checked BEFORE currentProfileId() -> INVALID_INPUT even when profileId is null (TX-49)!
      env2.setNow(-1);
      env2.hooks.overrideProfileId = null;
      assert.equal((await env2.life.prepare(env2.fundInput())).error.code, 'INVALID_INPUT', `${tag}: negative now() checked before currentProfileId() -> INVALID_INPUT`);
      env2.hooks.overrideProfileId = undefined;
      env2.setNow(1_000);
    } finally {
      env2.life.dispose();
      env2.journal.dispose();
    }

    // Mid-flight walletChanged A -> B -> A increments #generation++ (TX-25), pre-reserve !current() (TX-48), post-reserve !current() (TX-50)!
    const envRace = setupEnv();
    try {
      await envRace.life.walletChanged({ account: envRace.account, chainId: '31337', generation: 1 });
      const enteredCid = deferred();
      const gateCid = deferred();
      envRace.chain.overrides.chainId = async () => {
        enteredCid.resolve();
        await gateCid.promise;
        return { ok: true, value: '31337' };
      };
      const inFlightPrep = envRace.life.prepare(envRace.fundInput());
      await enteredCid.promise;
      // Switch to otherAccount AND back to identical { account, chainId, generation: 1 }!
      await envRace.life.walletChanged({ account: otherAccount, chainId: '31337', generation: 2 });
      await envRace.life.walletChanged({ account: envRace.account, chainId: '31337', generation: 1 });
      gateCid.resolve();
      const abPrep = await inFlightPrep;
      assert.equal(abPrep.ok === false && abPrep.error.code === 'CANCELLED', true, `${tag}: A->B->A walletChanged mid-prepare increments #generation -> CANCELLED`);
      envRace.chain.overrides = {};

      // TX-48: walletChanged during journal.list() -> CANCELLED with 0 vault writes!
      const listEntered = deferred();
      const listGate = deferred();
      envRace.hooks.onList = async orig => {
        listEntered.resolve();
        await listGate.promise;
        return orig();
      };
      const writesBeforeList = sharedStore.writes;
      const pList = envRace.life.prepare(envRace.fundInput());
      await listEntered.promise;
      await envRace.life.walletChanged({ account: envRace.account, chainId: '31337', generation: 9 });
      envRace.hooks.onList = null;
      listGate.resolve();
      const pListRes = await pList;
      assert.equal(pListRes.ok === false && pListRes.error.code === 'CANCELLED', true, `${tag}: walletChanged during journal.list -> CANCELLED`);
      assert.equal(sharedStore.writes, writesBeforeList, `${tag}: pre-reserve !current() prevents vault write`);

      // TX-50: walletChanged while journal.reserve() commits -> CANCELLED + durable cancel of reserved record!
      const resBefore = (await envRace.journal.list()).value.length;
      envRace.hooks.onReserve = async orig => {
        const out = await orig();
        await envRace.life.walletChanged({ account: envRace.account, chainId: '31337', generation: 10 });
        return out;
      };
      const pPostRes = await envRace.life.prepare(envRace.fundInput());
      envRace.hooks.onReserve = null;
      assert.equal(pPostRes.ok === false && pPostRes.error.code === 'CANCELLED', true, `${tag}: walletChanged during reserve -> CANCELLED`);
      const afterPostRes = (await envRace.journal.list()).value;
      assert.equal(afterPostRes.length, resBefore + 1, `${tag}: post-reserve cancel leaves newly reserved record durably persisted`);
      assert.equal(afterPostRes.find(r => r.binding.tradeId === envRace.binding.tradeId && r.state === 'failed') !== undefined, true, `${tag}: post-reserve !current() durably cancels newly reserved intent`);
    } finally {
      envRace.life.dispose();
      envRace.journal.dispose();
    }

    // Supersedes guards (TX-40, 41, 43, 44) & pre-reserve reconciliation loop (TX-46, TX-47)!
    const envSup = setupEnv();
    try {
      await envSup.life.walletChanged({ account: envSup.account, chainId: '31337', generation: 1 });
      const prep0 = (await envSup.life.prepare(envSup.fundInput())).value;
      const sub0 = (await envSup.life.submit(prep0)).value;
      // TX-40: supersedes naming 'pending' refuses CONFLICT immediately with zero nonce reads!
      let nonceCalls = 0;
      envSup.chain.overrides.transactionCount = () => {
        nonceCalls++;
        return { ok: false, error: { code: 'UNAVAILABLE', operationId: 'op', readOnly: true, message: 'err', retryable: false } };
      };
      assert.equal((await envSup.life.prepare(envSup.fundInput({ supersedes: sub0.intent.intentId }))).error.code, 'CONFLICT', `${tag}: supersedes on pending -> immediate CONFLICT`);
      assert.equal(nonceCalls, 0, `${tag}: supersedes on pending issues zero transactionCount reads`);
      envSup.chain.overrides = {};

      // Drop & expire sub0 -> TX-41: expired supersedes refuses CONFLICT if latest !== original.nonce BEFORE pre-reserve reconcile (0 vault writes, sub0 stays 'expired')!
      envSup.chain.drop(sub0.hash);
      envSup.chain.mine(4);
      assert.equal((await envSup.life.reconcile(sub0.intent.intentId)).value.outcome, 'dropped', `${tag}: sub0 dropped at height 4`);
      envSup.chain.nonces.set(envSup.account, 1);
      const supWritesBefore = sharedStore.writes;
      assert.equal((await envSup.life.prepare(envSup.fundInput({ supersedes: sub0.intent.intentId }))).error.code, 'CONFLICT', `${tag}: expired supersedes when latest=1 !== 0 -> CONFLICT`);
      assert.equal(sharedStore.writes, supWritesBefore, `${tag}: TX-41 expired supersedes guard rejects before reconcile (0 vault writes)`);
      assert.equal((await envSup.journal.list()).value.find(r => r.intentId === sub0.intent.intentId)?.state, 'expired', `${tag}: TX-41 sub0 remains expired without reconcile mutation`);
      envSup.chain.nonces.set(envSup.account, 0);
    } finally {
      envSup.life.dispose();
      envSup.journal.dispose();
    }

    const envRep = setupEnv();
    try {
      await envRep.life.walletChanged({ account: envRep.account, chainId: '31337', generation: 1 });
      const prep0 = (await envRep.life.prepare(envRep.fundInput())).value;
      const sub0 = (await envRep.life.submit(prep0)).value;
      envRep.chain.drop(sub0.hash);
      envRep.chain.broadcast({ from: envRep.account, to: randAddress(rng), input: '0x00', value: '0', nonce: 0 });
      envRep.chain.mine(1);
      assert.equal((await envRep.life.reconcile(sub0.intent.intentId)).value.outcome, 'replaced', `${tag}: sub0 replaced`);
      // TX-43: replaced supersedes refuses when latest <= original.nonce BEFORE pre-reserve reconcile (0 vault writes, sub0 stays 'replaced')!
      envRep.chain.overrides.transactionCount = (_a, t) => ({ ok: true, value: t === 'latest' ? '0' : '1' });
      const repWritesBefore = sharedStore.writes;
      assert.equal((await envRep.life.prepare(envRep.fundInput({ supersedes: sub0.intent.intentId }))).error.code, 'CONFLICT', `${tag}: replaced supersedes with latest=0 <= 0 -> CONFLICT`);
      assert.equal(sharedStore.writes, repWritesBefore, `${tag}: TX-43 replaced supersedes guard rejects before reconcile (0 vault writes)`);
      assert.equal((await envRep.journal.list()).value.find(r => r.intentId === sub0.intent.intentId)?.state, 'replaced', `${tag}: TX-43 sub0 remains replaced without reconcile mutation`);
      // TX-44: replaced supersedes refuses when pending < latest!
      envRep.chain.overrides.transactionCount = (_a, t) => ({ ok: true, value: t === 'latest' ? '2' : '1' });
      assert.equal((await envRep.life.prepare(envRep.fundInput({ supersedes: sub0.intent.intentId }))).error.code, 'CONFLICT', `${tag}: replaced supersedes with pending=1 < latest=2 -> CONFLICT`);
      envRep.chain.overrides = {};
    } finally {
      envRep.life.dispose();
      envRep.journal.dispose();
    }

    // TX-46: pre-reserve reconciliation loop reconciles unverified finalized fund automatically!
    const envLoop = setupEnv();
    let lifeFresh = null;
    let journalFresh = null;
    try {
      await envLoop.life.walletChanged({ account: envLoop.account, chainId: '31337', generation: 1 });
      const prep0 = (await envLoop.life.prepare(envLoop.fundInput())).value;
      const sub0 = (await envLoop.life.submit(prep0)).value;
      envLoop.chain.mine(2);
      envLoop.chain.finalized = 1;
      assert.equal((await envLoop.life.reconcile(sub0.intent.intentId)).value.outcome, 'finalized', `${tag}: fund finalized`);
      // Simulate restart with fresh journal (unverified finalized fund) and call prepare(release) directly!
      journalFresh = createLifecycleJournal({ vault: sharedVault, session: sharedSession, now: () => 2_000, validateCanonical: () => ({ ok: true, value: undefined }) });
      lifeFresh = createEvmTxLifecycle({ journal: journalFresh, reader: envLoop.chain.reader(), wallet: envLoop.wallet.request, policy, now: () => 2_000, retry: deterministicRetry });
      await lifeFresh.walletChanged({ account: envLoop.account, chainId: '31337', generation: 2 });
      assert.equal(journalFresh.isTerminalVerified(sub0.intent.intentId), false, `${tag}: fresh journal has unverified finalized fund`);
      const relPrep = await lifeFresh.prepare({ binding: envLoop.binding, action: 'release', expectedEscrowState: 'funded', call: { to: escrow, data: '0xbeef', value: '0' } });
      assert.equal(relPrep.ok && relPrep.value.request.nonce === '1', true, `${tag}: prepare auto-reconciles unverified finalized fund and reserves release`);
    } finally {
      lifeFresh?.dispose();
      journalFresh?.dispose();
      envLoop.life.dispose();
      envLoop.journal.dispose();
    }

    // TX-47: verified non-local (marked, hasLocalPreparation=false) hashless failed record MUST be re-reconciled during prepare()!
    const envNonLocal = setupEnv();
    try {
      await envNonLocal.life.walletChanged({ account: envNonLocal.account, chainId: '31337', generation: 1 });
      const markedFailedId = b64url(randBytes(rng, 32));
      const markedFailed = {
        version: 2, sendMarkedAt: 900, originProfileId: sharedSession.profileId, intentId: markedFailedId,
        binding: envNonLocal.binding, account: envNonLocal.account, action: 'fund', state: 'failed',
        walletGeneration: 1, expectedEscrowState: 'absent',
        preparedRequest: JSON.stringify({ v: 1, chainId: '31337', from: envNonLocal.account, to: escrow, data: '0xf00d', value: '1000', nonce: '0', preparedAtBlock: '0' }),
        submission: { chain: 'evm', hash: null, nonce: '0' }, replacementOf: null, createdAt: 800, updatedAt: 900,
      };
      const putRes = await sharedVault.commit(sharedSession.sessionId, envNonLocal.journal.currentRevision(), [
        { op: 'put', record: { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(markedFailed) } },
      ]);
      assert.equal(putRes.ok, true, `${tag}: seed marked hashless failed intent`);
      assert.equal((await envNonLocal.journal.authorizeTerminal(markedFailedId, { state: 'failed', hash: null })).ok, true, `${tag}: pre-verify marked failed intent`);
      // Chain has unused nonce 0 (contradicting 'failed'!), so prepare MUST re-reconcile it (moving it to reorged) and refuse CONFLICT!
      const prepRefused = await envNonLocal.life.prepare(envNonLocal.fundInput());
      assert.equal(prepRefused.ok === false && prepRefused.error.code === 'CONFLICT', true, `${tag}: non-local verified failed record re-reconciled and blocks prepare`);
      assert.equal((await envNonLocal.journal.list()).value.find(r => r.intentId === markedFailedId)?.state, 'reorged', `${tag}: contradicted non-local failed record transitioned to reorged`);
    } finally {
      envNonLocal.life.dispose();
      envNonLocal.journal.dispose();
    }
  }

  // 3. submit() preflight refusals, slot/generation/abort/D9 BROADCAST_UNKNOWN barrier, single-send & happy path!
  {
    // Wallet preflight drift (account changed -> LOCKED + #invalidate cancels ALL preps TX-58, chain changed -> WRONG_CHAIN, preflight throws -> UNAVAILABLE + cancels prep TX-55)!
    for (const [label, mut, expectedCode, checksInvalidateAll] of [
      ['account-drift', w => { w.account = otherAccount; }, 'LOCKED', true],
      ['chain-drift', w => { w.chainHex = '0x1'; }, 'WRONG_CHAIN', true],
      ['preflight-throws', w => { w.onRequest = ({ method }) => { if (method === 'eth_accounts') throw new Error('rpc down'); return undefined; }; }, 'UNAVAILABLE', false],
    ]) {
      const env = setupEnv();
      try {
        await env.life.walletChanged({ account: env.account, chainId: '31337', generation: 1 });
        const prep1 = (await env.life.prepare(env.fundInput())).value;
        const binding2 = { ...env.binding, tradeId: randHex(rng, 32) };
        env.chain.nonces.set(env.account, 1);
        const prep2 = (await env.life.prepare(env.fundInput({ binding: binding2 }))).value;
        env.chain.nonces.set(env.account, 0);
        mut(env.wallet);
        const res = await env.life.submit(prep1);
        assert.equal(res.ok === false && res.error.code === expectedCode, true, `${tag} preflight:${label} -> ${expectedCode}`);
        assert.equal(env.wallet.sends, 0, `${tag} preflight:${label}: never reaches eth_sendTransaction`);
        const recs = (await env.journal.list()).value;
        assert.equal(recs.find(r => r.intentId === prep1.intentId)?.state, 'failed', `${tag} preflight:${label}: prep1 durably cancelled to failed`);
        if (checksInvalidateAll) {
          assert.equal(recs.find(r => r.intentId === prep2.intentId)?.state, 'failed', `${tag} preflight:${label}: #invalidate cancels sibling prep2 too`);
          assert.equal((await env.life.prepare(env.fundInput())).error.code, 'LOCKED', `${tag} preflight:${label}: #invalidate clears wallet context to LOCKED`);
        }
      } finally {
        env.life.dispose();
        env.journal.dispose();
      }
    }

    // TX-51 (entry.generation !== this.#generation while walletChanged cancels prep1), TX-52 (unshadowed preparedGen mismatch), TX-54 (pre-aborted submit preserves slot)!
    {
      const env = setupEnv();
      try {
        await env.life.walletChanged({ account: env.account, chainId: '31337', generation: 1 });
        const prep1 = (await env.life.prepare(env.fundInput())).value;
        const binding2 = { ...env.binding, tradeId: randHex(rng, 32) };
        env.chain.nonces.set(env.account, 1);
        const prep2 = (await env.life.prepare(env.fundInput({ binding: binding2 }))).value;
        env.chain.nonces.set(env.account, 0);

        // TX-52: wrong generation on LIVE un-submitted prep2 -> CONFLICT, without consuming prep2!
        assert.equal((await env.life.submit({ intentId: prep2.intentId, request: prep2.request, generation: prep2.generation + 1 })).error.code, 'CONFLICT', `${tag}: wrong generation on live prep -> CONFLICT`);

        // TX-54: pre-aborted submit returns CANCELLED with 0 sends AND preserves live prep1!
        const preAc = new AbortController();
        preAc.abort();
        assert.equal((await env.life.submit(prep1, preAc.signal)).error.code, 'CANCELLED', `${tag}: pre-aborted submit -> CANCELLED`);
        assert.equal(env.wallet.sends, 0, `${tag}: pre-aborted submit makes 0 wallet calls`);

        // TX-51: start walletChanged (suspending while cancelling prep1), then concurrently submit prep2 (still in #prepared map, stale entry.generation)!
        const obsEntered = deferred();
        const obsGate = deferred();
        env.hooks.onObserve = async (orig, id) => {
          if (id === prep1.intentId) {
            obsEntered.resolve();
            await obsGate.promise;
          }
          return orig();
        };
        const changing = env.life.walletChanged({ account: env.account, chainId: '31337', generation: 2 });
        await obsEntered.promise;
        const staleConcurrent = await env.life.submit(prep2);
        assert.equal(staleConcurrent.ok === false && staleConcurrent.error.code === 'CONFLICT', true, `${tag}: concurrent submit during walletChanged sees stale entry.generation -> CONFLICT`);
        assert.equal(env.wallet.sends, 0, `${tag}: stale generation submit makes 0 sends`);
        env.hooks.onObserve = null;
        obsGate.resolve();
        await changing;
      } finally {
        env.life.dispose();
        env.journal.dispose();
      }
    }

    // TX-60: abort during eth_chainId preflight -> CANCELLED (not BROADCAST_UNKNOWN), sendMarkedAt remains null!
    {
      const env = setupEnv();
      try {
        await env.life.walletChanged({ account: env.account, chainId: '31337', generation: 1 });
        const prep = (await env.life.prepare(env.fundInput())).value;
        const cidEntered = deferred();
        const cidGate = deferred();
        env.wallet.onRequest = ({ method }) => {
          if (method === 'eth_chainId') {
            cidEntered.resolve();
            return cidGate.promise;
          }
          return undefined;
        };
        const ac = new AbortController();
        const subP = env.life.submit(prep, ac.signal);
        await cidEntered.promise;
        ac.abort();
        cidGate.resolve('0x7a69');
        const res = await subP;
        assert.equal(res.ok === false && res.error.code === 'CANCELLED', true, `${tag}: abort during preflight -> CANCELLED`);
        const rec = (await env.journal.list()).value.find(r => r.intentId === prep.intentId);
        assert.equal(rec?.state === 'failed' && rec?.sendMarkedAt === null, true, `${tag}: preflight abort cancels without writing sendMarkedAt`);
      } finally {
        env.life.dispose();
        env.journal.dispose();
      }
    }

    // TX-61 (pre-marker CONFLICT restores #prepared slot so explicit retry succeeds) & TX-62 (BROADCAST_UNKNOWN markSending does NOT restore slot)!
    {
      const env = setupEnv();
      try {
        await env.life.walletChanged({ account: env.account, chainId: '31337', generation: 1 });
        const prep = (await env.life.prepare(env.fundInput())).value;
        env.hooks.onMarkSending = async () => ({ ok: false, error: { code: 'CONFLICT', operationId: 'op', readOnly: false, message: 'retry', retryable: false } });
        assert.equal((await env.life.submit(prep)).error.code, 'CONFLICT', `${tag}: pre-marker markSending CONFLICT returned`);
        env.hooks.onMarkSending = null;
        const retried = await env.life.submit(prep);
        assert.equal(retried.ok && retried.value.intent.state === 'pending', true, `${tag}: restored #prepared slot allows explicit retry after non-BROADCAST_UNKNOWN markSending refusal`);
      } finally {
        env.life.dispose();
        env.journal.dispose();
      }

      const envB = setupEnv();
      try {
        await envB.life.walletChanged({ account: envB.account, chainId: '31337', generation: 1 });
        const prep = (await envB.life.prepare(envB.fundInput())).value;
        envB.hooks.onMarkSending = async () => ({ ok: false, error: { code: 'BROADCAST_UNKNOWN', operationId: 'op', readOnly: false, message: 'uncertain', retryable: false } });
        assert.equal((await envB.life.submit(prep)).error.code, 'BROADCAST_UNKNOWN', `${tag}: markSending BROADCAST_UNKNOWN returned`);
        envB.hooks.onMarkSending = null;
        assert.equal((await envB.life.submit(prep)).error.code, 'CONFLICT', `${tag}: BROADCAST_UNKNOWN markSending does NOT restore #prepared slot`);
        assert.equal(envB.wallet.sends, 0, `${tag}: zero sends after BROADCAST_UNKNOWN markSending`);
      } finally {
        envB.life.dispose();
        envB.journal.dispose();
      }
    }

    // TX-63: post-marker abort / walletChanged before eth_sendTransaction -> BROADCAST_UNKNOWN with 0 sends!
    for (const mode of ['abort', 'walletChanged']) {
      const env = setupEnv();
      try {
        await env.life.walletChanged({ account: env.account, chainId: '31337', generation: 1 });
        const prep = (await env.life.prepare(env.fundInput())).value;
        const ac = new AbortController();
        env.hooks.onMarkSending = async orig => {
          const out = await orig();
          if (mode === 'abort') ac.abort();
          else await env.life.walletChanged({ account: otherAccount, chainId: '31337', generation: 2 });
          return out;
        };
        const res = await env.life.submit(prep, ac.signal);
        assert.equal(res.ok === false && res.error.code === 'BROADCAST_UNKNOWN', true, `${tag} postMarker:${mode} -> BROADCAST_UNKNOWN`);
        assert.equal(env.wallet.sends, 0, `${tag} postMarker:${mode}: stops before eth_sendTransaction`);
      } finally {
        env.life.dispose();
        env.journal.dispose();
      }
    }

    // D9 post-marker failures: wallet throw 4001, malformed hash, and post-send observe throw (TX-70) -> ALL BROADCAST_UNKNOWN!
    for (const [label, setupFail, expectedSends] of [
      ['wallet-4001', env => { env.wallet.onSend = () => { throw Object.assign(new Error('rejected'), { code: 4001 }); }; }, 1],
      ['malformed-hash', env => { env.wallet.onSend = () => '0x1234'; }, 1],
      ['post-send-observe-throw', env => { env.hooks.onObserve = async () => { throw new Error('unexpected observe crash'); }; }, 1],
    ]) {
      const env = setupEnv();
      try {
        await env.life.walletChanged({ account: env.account, chainId: '31337', generation: 1 });
        const prep = (await env.life.prepare(env.fundInput())).value;
        setupFail(env);
        const res = await env.life.submit(prep);
        assert.equal(res.ok === false && res.error.code === 'BROADCAST_UNKNOWN', true, `${tag} sendFail:${label} -> BROADCAST_UNKNOWN`);
        assert.equal(env.wallet.sends, expectedSends, `${tag} sendFail:${label}: send called strictly ${expectedSends} time`);
        assert.equal((await env.life.submit(prep)).error.code, 'CONFLICT', `${tag} sendFail:${label}: replay submit refused CONFLICT`);
      } finally {
        env.life.dispose();
        env.journal.dispose();
      }
    }

    // Happy submit -> pre-aborted submit preserves slot (TX-54), then real submit records exact hex params & lowercased hash!
    const env = setupEnv();
    try {
      await env.life.walletChanged({ account: env.account, chainId: '31337', generation: 1 });
      const prep = (await env.life.prepare(env.fundInput())).value;
      const preAcHappy = new AbortController();
      preAcHappy.abort();
      assert.equal((await env.life.submit(prep, preAcHappy.signal)).error.code, 'CANCELLED', `${tag}: pre-aborted submit -> CANCELLED without consuming slot`);
      assert.equal(env.wallet.sends, 0, `${tag}: pre-aborted submit issues 0 wallet sends`);
      const upperHash = `0x${randHex(rng, 32).toUpperCase()}`;
      env.wallet.onSend = () => upperHash;
      const sub = await env.life.submit(prep);
      assert.equal(sub.ok && sub.value.hash === upperHash.toLowerCase() && sub.value.intent.state === 'pending', true, `${tag}: happy submit after pre-aborted submit succeeds, lowercases hash and records pending`);
      assert.deepEqual(
        env.wallet.sentParams,
        [{ from: env.account, to: escrow, data: '0xf00d', value: '0x3e8', nonce: '0x0', chainId: '0x7a69' }],
        `${tag}: exact eth_sendTransaction hex payload`,
      );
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
    await clearVault(sharedVault, sharedSession);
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

  // 7. Full #readAnchors, readReceipt, readTransaction, parsePreparedRequest & receipt/tx/escrow integrity matrix (TX-10..13, 71, 73..78, 83, 85..86, 88..92, 94..97)!
  {
    const env = await setupEnv();
    try {
      env.chain.includeReceiptDetails = true;
      const prep = (await env.life.prepare(env.fundCall)).value;
      const sub = (await env.life.submit(prep)).value;
      env.chain.mine(1);

      // TX-71: wrong chainId on reconcile -> WRONG_CHAIN!
      env.chain.chainId = '1';
      assert.equal((await env.life.reconcile(sub.intent.intentId)).error.code, 'WRONG_CHAIN', `${tag}: reconcile chainId mismatch -> WRONG_CHAIN`);
      env.chain.chainId = '31337';

      // TX-73 (unshadowed): finalized head > latest head WITH matching blockHashAt('9') -> INTEGRITY_FAILURE!
      const h9 = sha256Hex('future-fin-9');
      env.chain.overrides = {
        head: t => t === 'finalized' ? { ok: true, value: { number: '9', hash: h9 } } : undefined,
        blockHashAt: n => n === '9' ? { ok: true, value: h9 } : undefined,
      };
      assert.equal((await env.life.reconcile(sub.intent.intentId)).error.code, 'INTEGRITY_FAILURE', `${tag}: finalized > latest (unshadowed) -> INTEGRITY_FAILURE`);

      // TX-75 (unshadowed): finalized === latest ('1'), blockHashAt('1') returns null -> INTEGRITY_FAILURE!
      env.chain.finalized = 1;
      env.chain.overrides = { blockHashAt: n => n === '1' ? { ok: true, value: null } : undefined };
      assert.equal((await env.life.reconcile(sub.intent.intentId)).error.code, 'INTEGRITY_FAILURE', `${tag}: canonicalAt null contradicting remembered height -> INTEGRITY_FAILURE`);
      env.chain.finalized = 0;

      // Receipt integrity matrix: hash mismatch, bad status (TX-11), bad optional fields (TX-12), mismatched from/to/null to (TX-85, 86)!
      const goodRec = { transactionHash: sub.hash, blockNumber: '1', blockHash: env.chain.blocks[1].hash, status: 'success', transactionIndex: '0', from: env.account, to: escrow };
      const goodTx = { hash: sub.hash, from: env.account, to: escrow, nonce: '0', input: '0xf00d', value: '1000', blockNumber: '1', blockHash: env.chain.blocks[1].hash, transactionIndex: '0' };
      const { transactionIndex: _omitTxIdx, ...goodTxNoIdx } = goodTx;
      const { transactionIndex: _omitRecIdx, ...goodRecNoIdx } = goodRec;
      for (const [label, recOver] of [
        ['hash', { transactionHash: sha256Hex('wrong') }],
        ['bad-status', { status: 'bogus' }],
        ['bad-txIndex', { transactionIndex: 'abc' }],
        ['bad-from-fmt', { from: 'not-addr' }],
        ['bad-to-fmt', { to: 'not-addr' }],
        ['wrong-from', { from: randAddress(rng) }],
        ['wrong-to', { to: randAddress(rng) }],
        ['null-to', { to: null }],
      ]) {
        env.chain.overrides = {
          receipt: () => ({ ok: true, value: { ...goodRec, ...recOver } }),
          // TX-12 unshadowed: omit transaction.transactionIndex so L679 cannot shadow readReceipt L190!
          transaction: () => ({ ok: true, value: goodTxNoIdx }),
        };
        assert.equal((await env.life.reconcile(sub.intent.intentId)).error.code, 'INTEGRITY_FAILURE', `${tag} receipt:${label} -> INTEGRITY_FAILURE`);
      }

      // Mined tx body integrity matrix: input, blockNumber (2 & null), hash, from, to (wrong & null), nonce, value, blockHash (bad fmt & mismatch), txIndex (TX-13, TX-N02, 88..92, 94..96)!
      for (const [label, txOver, omitRecIdx = false] of [
        ['input', { input: '0x00' }],
        ['blockNumber-diff', { blockNumber: '2' }],
        ['blockNumber-null', { blockNumber: null, blockHash: null, transactionIndex: null }],
        ['hash', { hash: sha256Hex('other-tx') }],
        ['from', { from: randAddress(rng) }],
        ['to-wrong', { to: randAddress(rng) }],
        ['to-null', { to: null }],
        ['nonce', { nonce: '1' }],
        ['value', { value: '999' }],
        ['blockHash-mismatch', { blockHash: sha256Hex('wrong-bh') }],
        ['blockHash-malformed', { blockHash: '0x123' }],
        ['txIndex-mismatch', { transactionIndex: '7' }],
        // TX-N02 mined branch unshadowed: receipt omits transactionIndex so ONLY readTransaction L218 rejects 'abc'!
        ['txIndex-malformed-mined', { transactionIndex: 'abc' }, true],
      ]) {
        env.chain.overrides = {
          ...(omitRecIdx ? { receipt: () => ({ ok: true, value: goodRecNoIdx }) } : {}),
          transaction: () => ({ ok: true, value: { ...goodTx, ...txOver } }),
        };
        assert.equal((await env.life.reconcile(sub.intent.intentId)).error.code, 'INTEGRITY_FAILURE', `${tag} txBody:${label} -> INTEGRITY_FAILURE`);
      }

      // TX-97: receipt at block '5' > latestNumber '1' with canonical blockHashAt('5') and matching tx -> INTEGRITY_FAILURE!
      const h5 = sha256Hex('future-b5');
      env.chain.overrides = {
        receipt: () => ({ ok: true, value: { ...goodRec, blockNumber: '5', blockHash: h5 } }),
        blockHashAt: n => n === '5' ? { ok: true, value: h5 } : undefined,
        transaction: () => ({ ok: true, value: { ...goodTx, blockNumber: '5', blockHash: h5 } }),
      };
      assert.equal((await env.life.reconcile(sub.intent.intentId)).error.code, 'INTEGRITY_FAILURE', `${tag}: receipt block > latestNumber -> INTEGRITY_FAILURE`);
      env.chain.overrides = {};
    } finally {
      env.life.dispose();
      env.journal.dispose();
    }

    // #readAnchors isolated fresh-authority checks: TX-74 (same-height hash conflict), TX-76 (obs height > latest), TX-77 (obs behind latest orphan), TX-78 (finalized orphan), and receipt/escrow contradiction!
    for (const [label, emptyBlockAfterPrepare, setupBadAnchor] of [
      ['remember-same-height-conflict', false, env => {
        env.chain.overrides = {
          escrowObservation: (target, r) => ({
            ok: true,
            value: { binding: target, generation: r.generation, requestSequence: r.requestSequence, anchor: { height: '1', hash: sha256Hex('conflict-at-1') }, state: 'funded', finality: 'pending', observedAt: 1_000 },
          }),
        };
      }],
      ['obs-height-gt-latest', false, env => {
        env.chain.overrides = {
          escrowObservation: (target, r) => ({
            ok: true,
            value: { binding: target, generation: r.generation, requestSequence: r.requestSequence, anchor: { height: '5', hash: sha256Hex('obs-at-5') }, state: 'funded', finality: 'pending', observedAt: 1_000 },
          }),
        };
      }],
      // TX-77 unshadowed: prepare at block 0 (authority only saw 0), mine empty block 1, submit -> mined in block 2, latest=3; orphan obs at height 1 passes authority and hits ONLY L546!
      ['obs-behind-latest-orphan', true, env => {
        env.chain.mine(1); // latest=3, receipt at block 2
        env.chain.overrides = {
          escrowObservation: (target, r) => ({
            ok: true,
            value: { binding: target, generation: r.generation, requestSequence: r.requestSequence, anchor: { height: '1', hash: sha256Hex('orphan-obs-1') }, state: 'funded', finality: 'pending', observedAt: 1_000 },
          }),
        };
      }],
      // TX-78 unshadowed: prepare at block 0, mine empty block 1, submit -> mined in block 2, latest=3; orphan finalizedHead at height 1 hits ONLY L550!
      ['finalized-head-orphan', true, env => {
        env.chain.mine(1); // latest=3, receipt at block 2
        env.chain.overrides = {
          head: t => t === 'finalized' ? { ok: true, value: { number: '1', hash: sha256Hex('orphan-fin-1') } } : undefined,
        };
      }],
      ['success-receipt-contradicts-absent-escrow', false, env => {
        env.chain.overrides = {
          escrowObservation: (target, r) => ({
            ok: true,
            value: { binding: target, generation: r.generation, requestSequence: r.requestSequence, anchor: { height: '1', hash: env.chain.blocks[1].hash }, state: 'absent', finality: 'pending', observedAt: 1_000 },
          }),
        };
      }],
    ]) {
      const envA = await setupEnv();
      try {
        const prep = (await envA.life.prepare(envA.fundCall)).value;
        if (emptyBlockAfterPrepare) envA.chain.mine(1); // empty block 1 (authority only observed block 0)
        const sub = (await envA.life.submit(prep)).value;
        envA.chain.mine(1);
        setupBadAnchor(envA);
        assert.equal((await envA.life.reconcile(sub.intent.intentId)).error.code, 'INTEGRITY_FAILURE', `${tag} anchor:${label} -> INTEGRITY_FAILURE`);
      } finally {
        envA.life.dispose();
        envA.journal.dispose();
      }
    }

    // TX-10 (non-canonical preparedRequest JSON) & TX-83 (preparedRequest.nonce !== submission.nonce / from !== account BEFORE any chain reads)!
    const envSeed = await setupEnv();
    try {
      const mkRaw = (over = {}) => ({
        version: 2, sendMarkedAt: 1_500, originProfileId: sharedSession.profileId, intentId: b64url(randBytes(rng, 32)),
        binding: { ...envSeed.binding, tradeId: randHex(rng, 32) }, account: envSeed.account, action: 'fund', state: 'broadcast-unknown',
        walletGeneration: 1, expectedEscrowState: 'absent',
        preparedRequest: JSON.stringify({ v: 1, chainId: '31337', from: envSeed.account, to: escrow, data: '0xf00d', value: '1000', nonce: '0', preparedAtBlock: '0' }),
        submission: { chain: 'evm', hash: null, nonce: '0' }, replacementOf: null, createdAt: 1_000, updatedAt: 1_500, ...over,
      });
      const badNonCanon = mkRaw({ preparedRequest: `{ "v":1,"chainId":"31337","from":"${envSeed.account}","to":"${escrow}","data":"0xf00d","value":"1000","nonce":"0","preparedAtBlock":"0"}` });
      const badNonce = mkRaw({ submission: { chain: 'evm', hash: null, nonce: '1' } });
      const badFrom = mkRaw({ account: randAddress(rng) });
      for (const [label, rec] of [['non-canonical-json', badNonCanon], ['nonce-mismatch', badNonce], ['from-mismatch', badFrom]]) {
        const put = await sharedVault.commit(sharedSession.sessionId, envSeed.journal.currentRevision(), [
          { op: 'put', record: { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(rec) } },
        ]);
        assert.equal(put.ok, true, `${tag} seed:${label}`);
        const readsBefore = envSeed.chain.reads;
        assert.equal((await envSeed.life.reconcile(rec.intentId)).error.code, 'INTEGRITY_FAILURE', `${tag} seed:${label} -> INTEGRITY_FAILURE`);
        assert.equal(envSeed.chain.reads, readsBefore, `${tag} seed:${label} rejects before any chain reads (unshadowed TX-83)`);
      }
    } finally {
      envSeed.life.dispose();
      envSeed.journal.dispose();
    }
  }

  // 8. Fast-return local cancelled (TX-81), revokeTerminalVerification before reads (TX-82), vanished receipt on confirmed (TX-103),
  //    non-canonical receipt on broadcast-unknown (TX-104), backwards latched unlatching (TX-135) & hashless reorg (TX-117)!
  {
    const env = await setupEnv();
    try {
      // TX-81: local cancelled prepared intent fast-returns without calling reader!
      const prepC = (await env.life.prepare(env.fundCall)).value;
      await env.life.walletChanged({ account: env.account, chainId: '31337', generation: 2 });
      const readsBefore = env.chain.reads;
      env.chain.overrides.chainId = () => { throw new Error('reader must not be called'); };
      const fast = await env.life.reconcile(prepC.intentId);
      assert.equal(fast.ok && fast.value.outcome === 'reverted' && fast.value.evidence === 'none', true, `${tag}: local cancelled prepared fast-returns reverted/none`);
      assert.equal(env.chain.reads, readsBefore, `${tag}: local cancelled fast-return makes 0 chain reads`);
      assert.equal(env.journal.isTerminalVerified(prepC.intentId), true, `${tag}: local cancelled fast-return keeps terminal verified`);
      env.chain.overrides = {};

      // TX-82: reconcile revokes terminal verification BEFORE failing on chain read!
      const prepF = (await env.life.prepare(env.fundCall)).value;
      const subF = (await env.life.submit(prepF)).value;
      env.chain.mine(2);
      env.chain.finalized = 1;
      assert.equal((await env.life.reconcile(subF.intent.intentId)).value.outcome, 'finalized', `${tag}: finalize subF`);
      assert.equal(env.journal.isTerminalVerified(subF.intent.intentId), true, `${tag}: subF terminal-verified before failing reconcile`);
      env.chain.overrides.chainId = () => ({ ok: false, error: { code: 'UNAVAILABLE', operationId: 'op', readOnly: true, message: 'down', retryable: false } });
      assert.equal((await env.life.reconcile(subF.intent.intentId)).error.code, 'UNAVAILABLE', `${tag}: failing reconcile returns UNAVAILABLE`);
      assert.equal(env.journal.isTerminalVerified(subF.intent.intentId), false, `${tag}: reconcile revoked terminal verification prior to chain reads`);
      env.chain.overrides = {};
    } finally {
      env.life.dispose();
      env.journal.dispose();
    }

    // TX-103: vanished receipt on latched 'confirmed' intent -> outcome 'reorged', evidence 'receipt'!
    const envVan = await setupEnv();
    try {
      const prep = (await envVan.life.prepare(envVan.fundCall)).value;
      const sub = (await envVan.life.submit(prep)).value;
      envVan.chain.mine(2);
      assert.equal((await envVan.life.reconcile(sub.intent.intentId)).value.outcome, 'confirmed', `${tag}: confirmed before receipt vanishes`);
      envVan.chain.overrides.receipt = () => ({ ok: true, value: null });
      const vanished = (await envVan.life.reconcile(sub.intent.intentId)).value;
      assert.equal(vanished.outcome === 'reorged' && vanished.evidence === 'receipt' && vanished.intent.state === 'reorged', true, `${tag}: vanished receipt on confirmed -> reorged/receipt`);
    } finally {
      envVan.life.dispose();
      envVan.journal.dispose();
    }

    // TX-104: non-canonical receipt on broadcast-unknown WITH hash -> outcome 'pending', state transitions to 'pending'!
    const envBu = await setupEnv();
    try {
      const buHash = sha256Hex('bu-noncanon');
      const buId = b64url(randBytes(rng, 32));
      const buRec = {
        version: 2, sendMarkedAt: 1_500, originProfileId: sharedSession.profileId, intentId: buId,
        binding: envBu.binding, account: envBu.account, action: 'fund', state: 'broadcast-unknown',
        walletGeneration: 1, expectedEscrowState: 'absent',
        preparedRequest: JSON.stringify({ v: 1, chainId: '31337', from: envBu.account, to: escrow, data: '0xf00d', value: '1000', nonce: '0', preparedAtBlock: '0' }),
        submission: { chain: 'evm', hash: buHash, nonce: '0' }, replacementOf: null, createdAt: 1_000, updatedAt: 1_500,
      };
      await sharedVault.commit(sharedSession.sessionId, envBu.journal.currentRevision(), [
        { op: 'put', record: { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(buRec) } },
      ]);
      envBu.chain.mine(1);
      envBu.chain.overrides.receipt = () => ({ ok: true, value: { transactionHash: buHash, blockNumber: '1', blockHash: sha256Hex('orphan-bu'), status: 'success' } });
      const resBu = (await envBu.life.reconcile(buId)).value;
      assert.equal(resBu.outcome === 'pending' && resBu.intent.state === 'pending' && resBu.evidence === 'receipt', true, `${tag}: non-canonical receipt on broadcast-unknown yields pending`);
    } finally {
      envBu.life.dispose();
      envBu.journal.dispose();
    }

    // TX-135: backwards latched unlatching (confirmed at block 1 depth 2 -> reorged & re-included at block 3 depth 1 without authority conflict -> reorged)!
    const envBack = await setupEnv();
    try {
      const prep = (await envBack.life.prepare(envBack.fundCall)).value;
      const sub = (await envBack.life.submit(prep)).value;
      envBack.chain.mine(2); // tx in block 1, latest=2 (depth 2 -> confirmed)
      assert.equal((await envBack.life.reconcile(sub.intent.intentId)).value.outcome, 'confirmed', `${tag}: confirmed at depth 2`);
      // Reorg back to genesis, pull tx out temporarily, mine 2 empty blocks, put tx back & mine block 3 (latest=3 > old 2, depth=1 < 2, state='funded')!
      envBack.chain.reorg(2);
      const savedTx = envBack.chain.txs.get(sub.hash);
      envBack.chain.drop(sub.hash);
      envBack.chain.mine(2); // blocks 1 & 2 empty
      envBack.chain.txs.set(sub.hash, savedTx);
      envBack.chain.pool.push(sub.hash);
      envBack.chain.mine(1); // block 3 mines savedTx -> depth 1 < 2, escrow='funded', latest=3 > 2 (no authority conflict!)
      const unlatched = (await envBack.life.reconcile(sub.intent.intentId)).value;
      assert.equal(unlatched.outcome === 'reorged' && unlatched.intent.state === 'reorged' && unlatched.evidence === 'receipt', true, `${tag}: shallow canonical receipt for confirmed intent unlatches to reorged`);
    } finally {
      envBack.life.dispose();
      envBack.journal.dispose();
    }

    // TX-117: hashless fund latched 'confirmed' via escrow-effect, then reorg makes latestCount <= nonce -> reorged/nonce!
    const envHReorg = await setupEnv();
    try {
      const prep = (await envHReorg.life.prepare(envHReorg.fundCall)).value;
      envHReorg.wallet.onSend = tx => { envHReorg.chain.broadcast(tx); throw new Error('dropped'); };
      assert.equal((await envHReorg.life.submit(prep)).error.code, 'BROADCAST_UNKNOWN', `${tag}: hashless fund -> BROADCAST_UNKNOWN`);
      envHReorg.chain.mine(2);
      assert.equal((await envHReorg.life.reconcile(prep.intentId)).value.outcome, 'confirmed', `${tag}: hashless fund confirmed via escrow-effect`);
      envHReorg.chain.reorg(2); // latest=0, nonce=0 unused, drop from pool so latestCount=0
      envHReorg.chain.pool = [];
      envHReorg.chain.mine(3); // new fork latest=3 > 2 with absent escrow & nonce 0 unused (avoid height conflict -> wait: state funded->absent at height 3 triggers conflict, so keep escrowState='funded' via override? Wait: TX-117 wants unused nonce WITHOUT authority conflict!)
      // Use fresh lifecycle over the persisted 'confirmed' hashless intent so authority has no prior conflict!
      const lifeClean = createEvmTxLifecycle({ journal: envHReorg.journal, reader: envHReorg.chain.reader(), wallet: envHReorg.wallet.request, policy, now: () => 2_000, retry: deterministicRetry });
      try {
        const reorgNonce = (await lifeClean.reconcile(prep.intentId)).value;
        assert.equal(reorgNonce.outcome === 'reorged' && reorgNonce.evidence === 'nonce' && reorgNonce.intent.state === 'reorged', true, `${tag}: latched hashless intent with unused nonce reorgs via nonce evidence`);
      } finally {
        lifeClean.dispose();
      }
    } finally {
      envHReorg.life.dispose();
      envHReorg.journal.dispose();
    }
  }

  // 9. Unused-nonce pool/pending/visibleEffect/moving-tip guards (TX-13 pending, 118, 119, 122..124, 126, 127, 129) & #pendingSuccessorInPool (TX-158) + mined same-nonce successor (TX-108)!
  {
    const envPool = await setupEnv();
    try {
      const prep = (await envPool.life.prepare(envPool.fundCall)).value;
      const sub = (await envPool.life.submit(prep)).value;
      const basePending = { hash: sub.hash, from: envPool.account, to: escrow, nonce: '0', input: '0xf00d', value: '1000', blockNumber: null };
      // TX-13 pending blockHash !== null -> INTEGRITY_FAILURE; TX-118 bad inPool fields -> INTEGRITY_FAILURE; TX-119 inPool blockNumber <= latest -> INTEGRITY_FAILURE!
      for (const [label, txOver] of [
        ['pending-with-blockHash', { blockHash: sha256Hex('bad-pending-bh') }],
        ['pending-with-txIndex', { transactionIndex: '0' }],
        ['pool-wrong-to', { to: randAddress(rng) }],
        ['pool-wrong-input', { input: '0x00' }],
        ['pool-wrong-value', { value: '1' }],
        ['pool-wrong-nonce', { nonce: '1' }],
        ['pool-wrong-from', { from: randAddress(rng) }],
        ['pool-mined-blockNumber', { blockNumber: '0' }],
      ]) {
        envPool.chain.overrides = { receipt: () => ({ ok: true, value: null }), transaction: () => ({ ok: true, value: { ...basePending, ...txOver } }) };
        assert.equal((await envPool.life.reconcile(sub.intent.intentId)).error.code, 'INTEGRITY_FAILURE', `${tag} inPool:${label} -> INTEGRITY_FAILURE`);
      }

      // Mine 3 blocks while tx stays hidden from mining (drop from pool, keep copy to mock inPool)!
      envPool.chain.drop(sub.hash);
      envPool.chain.mine(3); // latest=3 >= preparedAtBlock(0) + dropAfterBlocks(3)
      // TX-123: inPool !== null even when pendingCount === 0 -> MUST stay pending!
      envPool.chain.overrides = {
        transaction: () => ({ ok: true, value: basePending }),
        transactionCount: () => ({ ok: true, value: '0' }),
      };
      assert.equal((await envPool.life.reconcile(sub.intent.intentId)).value.outcome, 'pending', `${tag}: tx still inPool stays pending even if pendingCount=0`);

      // TX-122: inPool === null but pendingCount = 1 > nonce(0) -> MUST stay pending!
      envPool.chain.overrides = {
        transaction: () => ({ ok: true, value: null }),
        transactionCount: (_a, t) => ({ ok: true, value: t === 'pending' ? '1' : '0' }),
      };
      assert.equal((await envPool.life.reconcile(sub.intent.intentId)).value.outcome, 'pending', `${tag}: pendingCount > nonce stays pending even if inPool=null`);

      // TX-124: known-hash dropped candidate (inPool=null, pendingCount=0) YET escrow is already 'funded' -> MUST stay pending!
      envPool.chain.overrides = {
        escrowObservation: (target, r) => ({
          ok: true,
          value: { binding: target, generation: r.generation, requestSequence: r.requestSequence, anchor: { height: '3', hash: envPool.chain.blocks[3].hash }, state: 'funded', finality: 'pending', observedAt: 1_000 },
        }),
      };
      const lifeVis = createEvmTxLifecycle({ journal: envPool.journal, reader: envPool.chain.reader(), wallet: envPool.wallet.request, policy, now: () => 2_000, retry: deterministicRetry });
      try {
        assert.equal((await lifeVis.reconcile(sub.intent.intentId)).value.outcome, 'pending', `${tag}: unused nonce with visible escrow effect stays pending`);
      } finally {
        lifeVis.dispose();
      }

      // Fresh lifecycle on clean 'absent' authority for moving-tip & reorg rechecks on drop candidate (TX-126, TX-127, TX-129)!
      envPool.chain.overrides = {};
      const lifeTip = createEvmTxLifecycle({ journal: envPool.journal, reader: envPool.chain.reader(), wallet: envPool.wallet.request, policy, now: () => 2_000, retry: deterministicRetry });
      try {
        // TX-126: observed.anchor.height ('2') !== latest.number ('3') -> UNAVAILABLE!
        envPool.chain.overrides = {
          escrowObservation: (target, r) => ({
            ok: true,
            value: { binding: target, generation: r.generation, requestSequence: r.requestSequence, anchor: { height: '2', hash: envPool.chain.blocks[2].hash }, state: 'absent', finality: 'pending', observedAt: 1_000 },
          }),
        };
        assert.equal((await lifeTip.reconcile(sub.intent.intentId)).error.code, 'UNAVAILABLE', `${tag}: obs anchor height !== latest on drop -> UNAVAILABLE`);

        // TX-127: 2nd head('latest') moves backwards ('2' < '3') -> INTEGRITY_FAILURE!
        let hReads = 0;
        envPool.chain.overrides = {
          head: t => t === 'latest' && ++hReads === 2 ? { ok: true, value: { number: '2', hash: envPool.chain.blocks[2].hash } } : undefined,
        };
        assert.equal((await lifeTip.reconcile(sub.intent.intentId)).error.code, 'INTEGRITY_FAILURE', `${tag}: backwards tip height on drop recheck -> INTEGRITY_FAILURE`);

        // TX-129: 2nd head('latest') same height '3' with DIFFERENT hash -> INTEGRITY_FAILURE!
        hReads = 0;
        envPool.chain.overrides = {
          head: t => t === 'latest' && ++hReads === 2 ? { ok: true, value: { number: '3', hash: sha256Hex('reorg-tip-3') } } : undefined,
        };
        assert.equal((await lifeTip.reconcile(sub.intent.intentId)).error.code, 'INTEGRITY_FAILURE', `${tag}: same-height hash flip on drop recheck -> INTEGRITY_FAILURE`);
        envPool.chain.overrides = {};

        // Now settle drop -> create same-nonce successor sub2 -> test TX-158 (#pendingSuccessorInPool) & TX-108 (mined sub2)!
        assert.equal((await lifeTip.reconcile(sub.intent.intentId)).value.outcome, 'dropped', `${tag}: sub dropped cleanly`);
        await lifeTip.walletChanged({ account: envPool.account, chainId: '31337', generation: 2 });
        const rebuild = (await lifeTip.prepare({ ...envPool.fundCall, supersedes: sub.intent.intentId })).value;
        const sub2 = (await lifeTip.submit(rebuild)).value;

        // TX-158: #pendingSuccessorInPool refuses succTx.blockNumber <= latest (INTEGRITY_FAILURE) and > latest (UNAVAILABLE)!
        envPool.chain.overrides = {
          transaction: h => h === sub2.hash ? { ok: true, value: { hash: sub2.hash, from: envPool.account, to: escrow, nonce: '0', input: '0xf00d', value: '1000', blockNumber: '1' } } : undefined,
        };
        assert.equal((await lifeTip.reconcile(sub.intent.intentId)).error.code, 'INTEGRITY_FAILURE', `${tag}: pendingSuccessorInPool blockNumber <= latest -> INTEGRITY_FAILURE`);
        envPool.chain.overrides = {
          transaction: h => h === sub2.hash ? { ok: true, value: { hash: sub2.hash, from: envPool.account, to: escrow, nonce: '0', input: '0xf00d', value: '1000', blockNumber: '99' } } : undefined,
        };
        assert.equal((await lifeTip.reconcile(sub.intent.intentId)).error.code, 'UNAVAILABLE', `${tag}: pendingSuccessorInPool blockNumber > latest -> UNAVAILABLE`);
        envPool.chain.overrides = {};

        // TX-108: mine sub2 (latestCount = 1 > 0, escrow = funded), re-reconcile dropped original -> MUST stay dropped/expired!
        envPool.chain.mine(1);
        const origAfterMine = (await lifeTip.reconcile(sub.intent.intentId)).value;
        assert.equal(origAfterMine.outcome === 'dropped' && origAfterMine.intent.state === 'expired', true, `${tag}: dropped original stays dropped/expired after same-nonce successor mines`);
      } finally {
        lifeTip.dispose();
      }
    } finally {
      envPool.life.dispose();
      envPool.journal.dispose();
    }
  }

  // 10. Consumed-nonce explained/sameCall (TX-14..16, 105, 106), authority-conflict (TX-107), hashless replaced (TX-109),
  //     hashless approve (TX-112), #nonceFinalizedElsewhere -> failed (TX-110, 130) & escrow-effect monotonicity (TX-114)!
  {
    // TX-105 & TX-14/15/16/106: known-hash missing-receipt fund + visible escrow effect from external fund tx, with non-explaining successor -> MUST stay 'pending' (contradicting 'expired' -> 'reorged')!
    for (const [label, succCall, fundBeforeMine] of [
      // TX-105 unshadowed: EXACT same call (sameCall === true), but mined while escrow is already funded so receipt.status === 'reverted'!
      ['reverted-succ', { to: escrow, data: '0xf00d', value: '1000' }, true],
      // TX-14/15/16 unshadowed: mined while escrow is absent so receipt.status === 'success', THEN external fund sets escrow funded!
      ['diff-data', { to: escrow, data: '0x1234', value: '1000' }, false],
      ['diff-value', { to: escrow, data: '0xf00d', value: '999' }, false],
      ['diff-to', { to: randAddress(rng), data: '0xf00d', value: '1000' }, false],
    ]) {
      const envEx = await setupEnv();
      try {
        const prep = (await envEx.life.prepare(envEx.fundCall)).value;
        const sub = (await envEx.life.submit(prep)).value;
        envEx.chain.drop(sub.hash);
        envEx.chain.mine(3);
        assert.equal((await envEx.life.reconcile(sub.intent.intentId)).value.outcome, 'dropped', `${tag} exp:${label}: drop orig`);
        const reb = (await envEx.life.prepare({ ...envEx.fundCall, call: succCall, supersedes: sub.intent.intentId })).value;
        const rebSub = (await envEx.life.submit(reb)).value;
        if (fundBeforeMine) envEx.chain.escrowStates[envEx.chain.escrowStates.length - 1] = 'funded';
        envEx.chain.mine(1);
        assert.equal(envEx.chain.txs.get(rebSub.hash)?.status, fundBeforeMine ? 'reverted' : 'success', `${tag} exp:${label}: successor mines with exact expected status`);
        if (!fundBeforeMine) envEx.chain.escrowStates[envEx.chain.escrowStates.length - 1] = 'funded';
        // Orig is 'expired', successor did NOT explain the escrow effect -> reconciling orig sees 'pending' (contradicting 'expired' -> 'reorged', NOT 'dropped'!)
        const recOrig = (await envEx.life.reconcile(sub.intent.intentId)).value;
        assert.equal(recOrig.outcome === 'reorged', true, `${tag} exp:${label}: non-explaining successor cannot preserve dropped under visible escrow effect`);
      } finally {
        envEx.life.dispose();
        envEx.journal.dispose();
      }
    }

    // TX-107: consumed-nonce missing-receipt intent + authority.readConflict() -> evidence 'authority-conflict'!
    const envConf = await setupEnv();
    try {
      const prep = (await envConf.life.prepare(envConf.fundCall)).value;
      const sub = (await envConf.life.submit(prep)).value;
      envConf.chain.drop(sub.hash);
      envConf.chain.broadcast({ from: envConf.account, to: randAddress(rng), input: '0x00', value: '0', nonce: 0 });
      envConf.chain.mine(2); // latest=2, escrow='absent'
      // Latch authority at block 2 ('absent') via a reconcile with receipt=null? Use prepare on a sibling or observe once first!
      envConf.chain.overrides.escrowObservation = (t, r) => ({
        ok: true,
        value: { binding: t, generation: r.generation, requestSequence: r.requestSequence, anchor: { height: '2', hash: envConf.chain.blocks[2].hash }, state: 'funded', finality: 'pending', observedAt: 1_000 },
      });
      assert.equal((await envConf.life.reconcile(sub.intent.intentId)).value.outcome, 'pending', `${tag}: latch authority funded at height 2`);
      // Now regress to 'absent' at SAME height 2 -> authority.readConflict() triggers!
      envConf.chain.overrides = {};
      const confRes = (await envConf.life.reconcile(sub.intent.intentId)).value;
      assert.equal(confRes.outcome === 'pending' && confRes.evidence === 'authority-conflict', true, `${tag}: consumed-nonce authority conflict reports pending/authority-conflict`);
    } finally {
      envConf.life.dispose();
      envConf.journal.dispose();
    }

    // TX-109: hashless replaced fund (nonce 0) superseded by successful next-nonce fund (nonce 1) -> re-reconciling orig preserves replaced!
    const envHR = await setupEnv();
    try {
      const prep = (await envHR.life.prepare(envHR.fundCall)).value;
      envHR.wallet.onSend = () => { throw new Error('dropped before broadcast'); };
      assert.equal((await envHR.life.submit(prep)).error.code, 'BROADCAST_UNKNOWN', `${tag}: hashless fund -> BROADCAST_UNKNOWN`);
      envHR.wallet.onSend = null;
      envHR.chain.broadcast({ from: envHR.account, to: randAddress(rng), input: '0x00', value: '0', nonce: 0 });
      envHR.chain.mine(1);
      assert.equal((await envHR.life.reconcile(prep.intentId)).value.outcome, 'replaced', `${tag}: hashless fund replaced at nonce 0`);
      const nextP = (await envHR.life.prepare({ ...envHR.fundCall, supersedes: prep.intentId })).value;
      assert.equal(nextP.request.nonce, '1', `${tag}: next-nonce successor gets nonce 1`);
      const nextS = (await envHR.life.submit(nextP)).value;
      envHR.chain.mine(2);
      envHR.chain.finalized = 2;
      assert.equal((await envHR.life.reconcile(nextS.intent.intentId)).value.outcome, 'finalized', `${tag}: next-nonce successor finalizes`);
      // Re-reconciling hashless replaced original now has visible escrow effect explained by next-nonce successor -> stays replaced!
      const recheckOrig = (await envHR.life.reconcile(prep.intentId)).value;
      assert.equal(recheckOrig.outcome === 'replaced' && recheckOrig.intent.state === 'replaced', true, `${tag}: hashless replaced original stays replaced after next-nonce successor succeeds`);
    } finally {
      envHR.life.dispose();
      envHR.journal.dispose();
    }

    // TX-112 (hashless approve with consumed external nonce stays pending) & TX-110/130 (#nonceFinalizedElsewhere promotes to 'failed')!
    const envApp = await setupEnv();
    try {
      const appCall = { binding: envApp.binding, action: 'approve', expectedEscrowState: 'absent', call: { to: randAddress(rng), data: '0x095ea7b3', value: '0' } };
      const prepA = (await envApp.life.prepare(appCall)).value;
      envApp.wallet.onSend = () => { throw new Error('dropped'); };
      assert.equal((await envApp.life.submit(prepA)).error.code, 'BROADCAST_UNKNOWN', `${tag}: hashless approve -> BROADCAST_UNKNOWN`);
      envApp.wallet.onSend = null;
      // Consume nonce 0 via external tx (NOT in journal) -> TX-112 MUST stay pending!
      const extHash = envApp.chain.broadcast({ from: envApp.account, to: randAddress(rng), input: '0x00', value: '0', nonce: 0 });
      envApp.chain.mine(1);
      assert.equal((await envApp.life.reconcile(prepA.intentId)).value.outcome, 'pending', `${tag}: hashless approve with external consumed nonce stays pending`);

      // Now seed another finalized journal intent on another binding for the SAME account/chain/nonce 0 carrying extHash -> TX-110 & TX-130!
      envApp.chain.finalized = 1;
      const extTx = envApp.chain.txs.get(extHash);
      const otherIntent = {
        version: 2, sendMarkedAt: 1_500, originProfileId: sharedSession.profileId, intentId: b64url(randBytes(rng, 32)),
        binding: { ...envApp.binding, tradeId: randHex(rng, 32) }, account: envApp.account, action: 'fund', state: 'finalized',
        walletGeneration: 1, expectedEscrowState: 'absent',
        preparedRequest: JSON.stringify({ v: 1, chainId: '31337', from: envApp.account, to: extTx.to, data: '0x00', value: '0', nonce: '0', preparedAtBlock: '0' }),
        submission: { chain: 'evm', hash: extHash, nonce: '0' }, replacementOf: null, createdAt: 1_000, updatedAt: 1_500,
      };
      await sharedVault.commit(sharedSession.sessionId, envApp.journal.currentRevision(), [
        { op: 'put', record: { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(otherIntent) } },
      ]);
      const resolvedElsewhere = (await envApp.life.reconcile(prepA.intentId)).value;
      assert.equal(resolvedElsewhere.outcome === 'replaced' && resolvedElsewhere.intent.state === 'failed', true, `${tag}: #nonceFinalizedElsewhere promotes hashless approve to state=failed`);
      // Because state became 'failed' (released), fresh prepare on same binding succeeds WITHOUT supersedes!
      const freshAfter = await envApp.life.prepare(appCall);
      assert.equal(freshAfter.ok && freshAfter.value.request.nonce === '1', true, `${tag}: fresh prepare succeeds without supersedes after nonceFinalizedElsewhere failed`);
    } finally {
      envApp.life.dispose();
      envApp.journal.dispose();
    }

    // TX-114: hashless escrow-effect monotonicity contradiction (atDepth='funded' while atFinalized='absent' with finalized >= depthBlock) -> INTEGRITY_FAILURE!
    const envMono = await setupEnv();
    try {
      const prep = (await envMono.life.prepare(envMono.fundCall)).value;
      envMono.wallet.onSend = tx => { envMono.chain.broadcast(tx); throw new Error('dropped'); };
      assert.equal((await envMono.life.submit(prep)).error.code, 'BROADCAST_UNKNOWN', `${tag}: hashless fund -> BROADCAST_UNKNOWN`);
      envMono.chain.mine(2);
      envMono.chain.finalized = 2; // finalized(2) >= depthBlock(1)
      envMono.chain.overrides.escrowState = (_b, num) => ({ ok: true, value: num === '2' ? 'absent' : 'funded' });
      assert.equal((await envMono.life.reconcile(prep.intentId)).error.code, 'INTEGRITY_FAILURE', `${tag}: hashless escrow-effect absent at finalized >= depthBlock -> INTEGRITY_FAILURE`);
    } finally {
      envMono.life.dispose();
      envMono.journal.dispose();
    }
  }

  // 11. successorPath integrity guards (TX-17..22) & multi-hop expired -> replaced -> finalized chain (TX-23)!
  {
    // TX-23: multi-hop chain orig (expired, nonce 0) -> retry1 (replaced, nonce 0) -> retry2 (finalized, nonce 1) preserves orig 'dropped'!
    const envHop = await setupEnv();
    try {
      const p0 = (await envHop.life.prepare(envHop.fundCall)).value;
      const s0 = (await envHop.life.submit(p0)).value;
      envHop.chain.drop(s0.hash);
      envHop.chain.mine(3);
      assert.equal((await envHop.life.reconcile(s0.intent.intentId)).value.outcome, 'dropped', `${tag} hop: p0 dropped`);

      const p1 = (await envHop.life.prepare({ ...envHop.fundCall, supersedes: s0.intent.intentId })).value;
      const s1 = (await envHop.life.submit(p1)).value;
      envHop.chain.drop(s1.hash);
      envHop.chain.broadcast({ from: envHop.account, to: randAddress(rng), input: '0x00', value: '0', nonce: 0 });
      envHop.chain.mine(1);
      assert.equal((await envHop.life.reconcile(s1.intent.intentId)).value.outcome, 'replaced', `${tag} hop: p1 replaced`);

      const p2 = (await envHop.life.prepare({ ...envHop.fundCall, supersedes: s1.intent.intentId })).value;
      const s2 = (await envHop.life.submit(p2)).value;
      envHop.chain.mine(2);
      envHop.chain.finalized = 5;
      assert.equal((await envHop.life.reconcile(s2.intent.intentId)).value.outcome, 'finalized', `${tag} hop: p2 finalized`);

      const recheckP0 = (await envHop.life.reconcile(s0.intent.intentId)).value;
      assert.equal(recheckP0.outcome === 'dropped' && recheckP0.intent.state === 'expired', true, `${tag} hop: multi-hop preserves original reusesNonce=true -> dropped`);
    } finally {
      envHop.life.dispose();
      envHop.journal.dispose();
    }

    // TX-17..22: seeded corrupt successorPath graphs -> INTEGRITY_FAILURE!
    const mkNode = (account, bind, over = {}) => {
      const nonce = over.nonce ?? '0';
      const data = over.data ?? '0xf00d';
      const { nonce: _n, data: _d, ...rest } = over;
      return {
        version: 2, sendMarkedAt: 1_500, originProfileId: sharedSession.profileId, intentId: b64url(randBytes(rng, 32)),
        binding: bind, account, action: 'fund', state: 'expired', walletGeneration: 1, expectedEscrowState: 'absent',
        preparedRequest: JSON.stringify({ v: 1, chainId: '31337', from: account, to: escrow, data, value: '1000', nonce, preparedAtBlock: '0' }),
        submission: { chain: 'evm', hash: sha256Hex(`node-${randHex(rng, 8)}`), nonce }, replacementOf: null, createdAt: 1_000, updatedAt: 1_500, ...rest,
      };
    };
    const pathCases = [
      ['branching-dup-parent', (acct, bind) => {
        const orig = mkNode(acct, bind, { nonce: '0', state: 'expired' });
        const c1 = mkNode(acct, bind, { nonce: '0', state: 'pending', replacementOf: orig.intentId });
        const c2 = mkNode(acct, bind, { nonce: '0', state: 'pending', replacementOf: orig.intentId });
        return [orig, [orig, c1, c2]];
      }],
      ['mismatched-binding', (acct, bind) => {
        const orig = mkNode(acct, bind, { nonce: '0', state: 'expired' });
        const c1 = mkNode(acct, { ...bind, tradeId: randHex(rng, 32) }, { nonce: '0', state: 'pending', replacementOf: orig.intentId });
        return [orig, [orig, c1]];
      }],
      ['dup-hash-diff-call', (acct, bind) => {
        const h = sha256Hex('same-hash-diff-call');
        const orig = mkNode(acct, bind, { nonce: '0', state: 'expired', submission: { chain: 'evm', hash: h, nonce: '0' } });
        const c1 = mkNode(acct, bind, { nonce: '0', data: '0xabcd', state: 'pending', submission: { chain: 'evm', hash: h, nonce: '0' }, replacementOf: orig.intentId });
        return [orig, [orig, c1]];
      }],
      ['lower-nonce-succ', (acct, bind) => {
        const orig = mkNode(acct, bind, { nonce: '1', state: 'replaced' });
        const c1 = mkNode(acct, bind, { nonce: '0', state: 'pending', replacementOf: orig.intentId });
        return [orig, [orig, c1]];
      }],
      ['expired-diff-nonce', (acct, bind) => {
        const orig = mkNode(acct, bind, { nonce: '0', state: 'expired' });
        const c1 = mkNode(acct, bind, { nonce: '1', state: 'pending', replacementOf: orig.intentId });
        return [orig, [orig, c1]];
      }],
      ['replaced-same-nonce', (acct, bind) => {
        const orig = mkNode(acct, bind, { nonce: '0', state: 'replaced' });
        const c1 = mkNode(acct, bind, { nonce: '0', state: 'pending', replacementOf: orig.intentId });
        return [orig, [orig, c1]];
      }],
    ];
    for (const [label, buildNodes] of pathCases) {
      const envP = await setupEnv();
      try {
        const [orig, nodes] = buildNodes(envP.account, envP.binding);
        const put = await sharedVault.commit(sharedSession.sessionId, envP.journal.currentRevision(),
          nodes.map(n => ({ op: 'put', record: { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(n) } })));
        assert.equal(put.ok, true, `${tag} path:${label}: seed nodes`);
        assert.equal((await envP.life.reconcile(orig.intentId)).error.code, 'INTEGRITY_FAILURE', `${tag} path:${label} -> INTEGRITY_FAILURE`);
      } finally {
        envP.life.dispose();
        envP.journal.dispose();
      }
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
    if (!isolated) await clearVault(sharedVault, sharedSession);
    const account = randAddress(rng);
    const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-v1', tradeId: randHex(rng, 32) };
    const otherBinding = { ...binding, tradeId: randHex(rng, 32) };
    const approveCall = { binding, action: 'approve', expectedEscrowState: 'absent', call: { to: token, data: '0x095ea7b3', value: '0' } };
    const fundCall = { binding: otherBinding, action: 'fund', expectedEscrowState: 'absent', call: { to: escrow, data: '0xf00d', value: '1000' } };
    const store = isolated ? new MemoryVaultStore() : sharedStore;
    const vault = isolated ? new EncryptedVaultService(store, crypto, { lifecycle: false }) : sharedVault;
    const session = isolated ? (await vault.create(PASS)).value : sharedSession;
    const chain = new ScriptedEvmChain(escrow, account);
    chain.includeReceiptDetails = true;
    const wallet = makeFakeWallet(chain, account);
    const journal = createLifecycleJournal({ vault, session, now: () => 3_000, validateCanonical: () => ({ ok: true, value: undefined }) });
    const life = createEvmTxLifecycle({ journal, reader: chain.reader(), wallet: wallet.request, policy, now: () => 3_000, retry: deterministicRetry });
    await life.walletChanged({ account, chainId: '31337', generation: 1 });
    return { account, approveCall, fundCall, store, vault, session, chain, wallet, journal, life };
  }

  // 1. recoverApproval: happy finalized success & reverted + complete refusal/proof/CAS/abort matrix (TX-26, 136, 138..140, 143..144, 147, 150, 152..153, 155..157, 164, TX-N04..N09)!
  {
    const env = await setupApprovalEnv();
    try {
      const prep = (await env.life.prepare(env.approveCall)).value;
      // prepared (sendMarkedAt === null) -> INVALID_INPUT!
      assert.equal((await env.life.recoverApproval(prep.intentId, sha256Hex('any'))).error.code, 'INVALID_INPUT', `${tag}: recoverApproval on prepared -> INVALID_INPUT`);

      let broadcastHash = null;
      env.wallet.onSend = tx => {
        broadcastHash = env.chain.broadcast(tx);
        throw new Error('dropped reply');
      };
      assert.equal((await env.life.submit(prep)).error.code, 'BROADCAST_UNKNOWN', `${tag}: approve submit throws -> BROADCAST_UNKNOWN`);

      // Invalid hash -> INVALID_INPUT!
      assert.equal((await env.life.recoverApproval(prep.intentId, '0x123')).error.code, 'INVALID_INPUT', `${tag}: bad candidate hash -> INVALID_INPUT`);

      // TX-136: walletChanged(null) -> LOCKED!
      await env.life.walletChanged(null);
      assert.equal((await env.life.recoverApproval(prep.intentId, broadcastHash)).error.code, 'LOCKED', `${tag}: recoverApproval without wallet context -> LOCKED`);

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

      // TX-155: receipt.blockNumber (1) > finalizedNumber (0) -> INTEGRITY_FAILURE!
      env.chain.overrides = {};
      env.chain.finalized = 0;
      assert.equal((await env.life.recoverApproval(prep.intentId, broadcastHash)).error.code, 'INTEGRITY_FAILURE', `${tag}: receipt block > finalized head -> INTEGRITY_FAILURE`);
      env.chain.finalized = 1;

      // TX-156 unshadowed: BOTH receipt.blockHash AND transaction.blockHash match orphanHash (so L838 passes and ONLY #otherInclusion L832 canonicalAt rejects)!
      const orphanAppHash = sha256Hex('orphan-app');
      const goodAppRec = { transactionHash: broadcastHash, blockNumber: '1', blockHash: env.chain.blocks[1].hash, status: 'success', transactionIndex: '0', from: env.account, to: token };
      const goodAppTx = { hash: broadcastHash, from: env.account, to: token, nonce: '0', input: '0x095ea7b3', value: '0', blockNumber: '1', blockHash: env.chain.blocks[1].hash, transactionIndex: '0' };
      env.chain.overrides = {
        receipt: () => ({ ok: true, value: { ...goodAppRec, blockHash: orphanAppHash } }),
        transaction: () => ({ ok: true, value: { ...goodAppTx, blockHash: orphanAppHash } }),
      };
      assert.equal((await env.life.recoverApproval(prep.intentId, broadcastHash)).error.code, 'INTEGRITY_FAILURE', `${tag}: TX-156 orphan blockHash on both receipt & tx -> INTEGRITY_FAILURE`);

      // TX-N09 unshadowed: #otherInclusion L829-831 rejects mismatched receipt.from / receipt.to / receipt.to=null / receipt.transactionHash while tx stays canonical!
      for (const [label, recOver] of [
        ['wrong-from', { from: randAddress(rng) }],
        ['wrong-to', { to: randAddress(rng) }],
        ['null-to', { to: null }],
        ['wrong-txHash', { transactionHash: sha256Hex('wrong-app-rec-hash') }],
      ]) {
        env.chain.overrides = { receipt: () => ({ ok: true, value: { ...goodAppRec, ...recOver } }) };
        assert.equal((await env.life.recoverApproval(prep.intentId, broadcastHash)).error.code, 'INTEGRITY_FAILURE', `${tag} appRec:${label} -> INTEGRITY_FAILURE`);
      }
      env.chain.overrides = {};

      // TX-157: tx.input mismatch -> INTEGRITY_FAILURE!
      const origTx = env.chain.txs.get(broadcastHash);
      env.chain.overrides.transaction = () => ({
        ok: true,
        value: { hash: broadcastHash, from: env.account, to: token, nonce: '0', input: '0xdeadbeef', value: '0', blockNumber: '1', blockHash: env.chain.blocks[1].hash, transactionIndex: '0' },
      });
      assert.equal((await env.life.recoverApproval(prep.intentId, broadcastHash)).error.code, 'INTEGRITY_FAILURE', `${tag}: tx input mismatch on recoverApproval -> INTEGRITY_FAILURE`);
      env.chain.overrides = {};
      assert.equal(origTx.input, '0x095ea7b3', `${tag}: chain tx input unchanged`);

      // Receipt missing detailed fields (from/to/transactionIndex) -> INTEGRITY_FAILURE!
      env.chain.includeReceiptDetails = false;
      assert.equal((await env.life.recoverApproval(prep.intentId, broadcastHash)).error.code, 'INTEGRITY_FAILURE', `${tag}: receipt lacking full proof fields -> INTEGRITY_FAILURE`);
      env.chain.includeReceiptDetails = true;

      // Consumed nonce <= request.nonce -> INTEGRITY_FAILURE!
      env.chain.overrides.transactionCount = () => ({ ok: true, value: '0' });
      assert.equal((await env.life.recoverApproval(prep.intentId, broadcastHash)).error.code, 'INTEGRITY_FAILURE', `${tag}: unconsumed nonce -> INTEGRITY_FAILURE`);

      // TX-150: final canonicalAt(height) loop detects blockHashAt flip AFTER transactionCount!
      let postNonce = false;
      env.chain.overrides = {
        transactionCount: () => { postNonce = true; return { ok: true, value: '1' }; },
        blockHashAt: n => postNonce && n === '1' ? { ok: true, value: sha256Hex('late-reorg-1') } : undefined,
      };
      assert.equal((await env.life.recoverApproval(prep.intentId, broadcastHash)).error.code, 'INTEGRITY_FAILURE', `${tag}: final canonicalAt re-check detects late blockHash flip`);

      // Final chainId drift -> WRONG_CHAIN!
      let cidCalls = 0;
      env.chain.overrides = { chainId: () => ({ ok: true, value: ++cidCalls === 1 ? '31337' : '1' }) };
      assert.equal((await env.life.recoverApproval(prep.intentId, broadcastHash)).error.code, 'WRONG_CHAIN', `${tag}: final chainId drift on recoverApproval -> WRONG_CHAIN`);
      env.chain.overrides = {};

      // TX-153: concurrent journal revision bump while recoverApproval awaits RPC -> CONFLICT!
      const casEntered = deferred();
      const casGate = deferred();
      env.chain.overrides.transactionCount = async () => {
        casEntered.resolve();
        await casGate.promise;
        return { ok: true, value: '1' };
      };
      const inFlightCas = env.life.recoverApproval(prep.intentId, broadcastHash);
      await casEntered.promise;
      const casBump = await sharedVault.commit(sharedSession.sessionId, env.journal.currentRevision(), [
        { op: 'put', record: { id: randHex(rng, 16), kind: 'preference', schemaVersion: 1, payload: b64url(Buffer.from('cas-bump')) } },
      ]);
      assert.equal(casBump.ok, true, `${tag}: concurrent CAS bump commit succeeds`);
      casGate.resolve();
      assert.equal((await inFlightCas).error.code, 'CONFLICT', `${tag}: concurrent journal revision change during recoverApproval -> CONFLICT`);
      env.chain.overrides = {};

      // TX-152: concurrent authority.readConflict() while recoverApproval awaits RPC -> INTEGRITY_FAILURE!
      const confEntered = deferred();
      const confGate = deferred();
      let confOnce = true;
      env.chain.overrides.transactionCount = async () => {
        if (confOnce) {
          confOnce = false;
          confEntered.resolve();
          await confGate.promise;
        }
        return { ok: true, value: '1' };
      };
      const inFlightConf = env.life.recoverApproval(prep.intentId, broadcastHash);
      await confEntered.promise;
      // Trigger authority contradiction at height 2 ('absent' -> 'funded' -> 'absent' at same height 2 via reconcile)!
      env.chain.overrides.escrowObservation = (t, r) => ({
        ok: true,
        value: { binding: t, generation: r.generation, requestSequence: r.requestSequence, anchor: { height: '2', hash: env.chain.blocks[2].hash }, state: 'funded', finality: 'pending', observedAt: 1_000 },
      });
      await env.life.reconcile(prep.intentId);
      env.chain.overrides.escrowObservation = (t, r) => ({
        ok: true,
        value: { binding: t, generation: r.generation, requestSequence: r.requestSequence, anchor: { height: '2', hash: env.chain.blocks[2].hash }, state: 'absent', finality: 'pending', observedAt: 1_000 },
      });
      await env.life.reconcile(prep.intentId);
      confGate.resolve();
      assert.equal((await inFlightConf).error.code, 'INTEGRITY_FAILURE', `${tag}: authority.readConflict() before recoverApproval write -> INTEGRITY_FAILURE`);
      env.chain.overrides = {};
    } finally {
      env.life.dispose();
      env.journal.dispose();
    }

    // Happy recovery + TX-26 (walletChanged aborts recoverApproval signal) + TX-164 (dispose aborts recoverApproval signal)!
    {
      const envOk = await setupApprovalEnv();
      try {
        const prep = (await envOk.life.prepare(envOk.approveCall)).value;
        let broadcastHash = null;
        envOk.wallet.onSend = tx => { broadcastHash = envOk.chain.broadcast(tx); throw new Error('dropped'); };
        assert.equal((await envOk.life.submit(prep)).error.code, 'BROADCAST_UNKNOWN', `${tag}: approve submit -> BROADCAST_UNKNOWN`);
        envOk.chain.mine(2);
        envOk.chain.finalized = 1;

        // TX-26: walletChanged synchronously aborts in-flight recoverApproval signal!
        const wEntered = deferred();
        const wGate = deferred();
        let wSig = null;
        envOk.chain.overrides.chainId = async sig => {
          wSig = sig;
          wEntered.resolve();
          await wGate.promise;
          return { ok: true, value: '31337' };
        };
        const recAbortW = envOk.life.recoverApproval(prep.intentId, broadcastHash);
        await wEntered.promise;
        assert.equal(wSig.aborted, false, `${tag}: recoverApproval signal active before walletChanged`);
        await envOk.life.walletChanged({ account: envOk.account, chainId: '31337', generation: 5 });
        assert.equal(wSig.aborted, true, `${tag}: walletChanged synchronously aborts recoverApproval signal`);
        wGate.resolve();
        assert.equal((await recAbortW).error.code, 'CANCELLED', `${tag}: walletChanged cancels in-flight recoverApproval`);
        envOk.chain.overrides = {};

        // Positive control (TX-144 boundary): an unmarked DIFFERENT-call record at same nonce does NOT block happy recovery!
        const diffUnmarked = {
          version: 2, sendMarkedAt: null, originProfileId: randHex(rng, 16), intentId: b64url(randBytes(rng, 32)),
          binding: { ...envOk.approveCall.binding, tradeId: randHex(rng, 32) }, account: envOk.account, action: 'approve', state: 'prepared',
          walletGeneration: 1, expectedEscrowState: 'absent',
          preparedRequest: JSON.stringify({ v: 1, chainId: '31337', from: envOk.account, to: token, data: '0x11223344', value: '0', nonce: '0', preparedAtBlock: '0' }),
          submission: { chain: 'evm', hash: null, nonce: '0' }, replacementOf: null, createdAt: 1_000, updatedAt: 1_000,
        };
        await sharedVault.commit(sharedSession.sessionId, envOk.journal.currentRevision(), [
          { op: 'put', record: { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(diffUnmarked) } },
        ]);

        // Happy finalized recovery!
        const recovered = await envOk.life.recoverApproval(prep.intentId, broadcastHash);
        assert.equal(recovered.ok && recovered.value.outcome === 'finalized' && recovered.value.evidence === 'receipt' && recovered.value.intent.submission.hash === broadcastHash, true, `${tag}: recoverApproval finalizes hashless approve with native proof`);
        assert.equal(envOk.journal.isTerminalVerified(prep.intentId), true, `${tag}: recoverApproval authorizes terminal`);
      } finally {
        envOk.life.dispose();
        envOk.journal.dispose();
      }

      // TX-164: dispose() synchronously aborts in-flight recoverApproval signal!
      const envDisp = await setupApprovalEnv();
      try {
        const prep = (await envDisp.life.prepare(envDisp.approveCall)).value;
        let bh = null;
        envDisp.wallet.onSend = tx => { bh = envDisp.chain.broadcast(tx); throw new Error('dropped'); };
        await envDisp.life.submit(prep);
        const dEntered = deferred();
        const dGate = deferred();
        let dSig = null;
        envDisp.chain.overrides.chainId = async sig => {
          dSig = sig;
          dEntered.resolve();
          await dGate.promise;
          return { ok: true, value: '31337' };
        };
        const recDisp = envDisp.life.recoverApproval(prep.intentId, bh);
        await dEntered.promise;
        assert.equal(dSig.aborted, false, `${tag}: recoverApproval signal active before dispose`);
        envDisp.life.dispose();
        assert.equal(dSig.aborted, true, `${tag}: dispose synchronously aborts recoverApproval signal`);
        dGate.resolve();
        assert.equal((await recDisp).error.code, 'CANCELLED', `${tag}: disposed in-flight recoverApproval aborts with CANCELLED`);
      } finally {
        envDisp.life.dispose();
        envDisp.journal.dispose();
      }
    }

    // TX-138 (non-approve value:'0' fund), TX-140 (approve value:'1'), TX-143 (duplicate hash), TX-144 (competing same-nonce record), TX-147 (block <= preparedAtBlock)!
    {
      // TX-138: hashless fund with value:'0' -> INVALID_INPUT!
      const envFund0 = await setupApprovalEnv();
      try {
        const prep = (await envFund0.life.prepare({ ...envFund0.fundCall, call: { to: escrow, data: '0xf00d', value: '0' } })).value;
        let bh = null;
        envFund0.wallet.onSend = tx => { bh = envFund0.chain.broadcast(tx); throw new Error('dropped'); };
        await envFund0.life.submit(prep);
        envFund0.chain.mine(2);
        envFund0.chain.finalized = 1;
        assert.equal((await envFund0.life.recoverApproval(prep.intentId, bh)).error.code, 'INVALID_INPUT', `${tag}: recoverApproval refuses non-approve fund action`);
      } finally {
        envFund0.life.dispose();
        envFund0.journal.dispose();
      }

      // TX-140: approve with non-zero call.value -> INTEGRITY_FAILURE!
      const envVal1 = await setupApprovalEnv();
      try {
        const prep = (await envVal1.life.prepare({ ...envVal1.approveCall, call: { to: token, data: '0x095ea7b3', value: '1' } })).value;
        let bh = null;
        envVal1.wallet.onSend = tx => { bh = envVal1.chain.broadcast(tx); throw new Error('dropped'); };
        await envVal1.life.submit(prep);
        envVal1.chain.mine(2);
        envVal1.chain.finalized = 1;
        assert.equal((await envVal1.life.recoverApproval(prep.intentId, bh)).error.code, 'INTEGRITY_FAILURE', `${tag}: recoverApproval refuses non-zero value approve`);
      } finally {
        envVal1.life.dispose();
        envVal1.journal.dispose();
      }

      // TX-143 (candidate hash already used by another record) & TX-144 (competing marked / same-call record at same nonce)!
      const envCol = await setupApprovalEnv();
      try {
        const prep = (await envCol.life.prepare(envCol.approveCall)).value;
        let bh = null;
        envCol.wallet.onSend = tx => { bh = envCol.chain.broadcast(tx); throw new Error('dropped'); };
        await envCol.life.submit(prep);
        envCol.chain.mine(2);
        envCol.chain.finalized = 1;

        // Seed another record with a DIFFERENT account carrying the exact candidate hash bh (TX-143)!
        const otherAcctHash = randAddress(rng);
        const dupHashRec = {
          version: 2, sendMarkedAt: 2_000, originProfileId: sharedSession.profileId, intentId: b64url(randBytes(rng, 32)),
          binding: { ...envCol.approveCall.binding, tradeId: randHex(rng, 32) }, account: otherAcctHash, action: 'fund', state: 'finalized',
          walletGeneration: 1, expectedEscrowState: 'absent',
          preparedRequest: JSON.stringify({ v: 1, chainId: '31337', from: otherAcctHash, to: escrow, data: '0xf00d', value: '1000', nonce: '0', preparedAtBlock: '0' }),
          submission: { chain: 'evm', hash: bh, nonce: '0' }, replacementOf: null, createdAt: 1_000, updatedAt: 2_000,
        };
        await sharedVault.commit(sharedSession.sessionId, envCol.journal.currentRevision(), [
          { op: 'put', record: { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(dupHashRec) } },
        ]);
        assert.equal((await envCol.life.recoverApproval(prep.intentId, bh)).error.code, 'INTEGRITY_FAILURE', `${tag}: candidate hash already owned by another record -> INTEGRITY_FAILURE`);
      } finally {
        envCol.life.dispose();
        envCol.journal.dispose();
      }

      const envComp = await setupApprovalEnv();
      try {
        const prep = (await envComp.life.prepare(envComp.approveCall)).value;
        let bh = null;
        envComp.wallet.onSend = tx => { bh = envComp.chain.broadcast(tx); throw new Error('dropped'); };
        await envComp.life.submit(prep);
        envComp.chain.mine(2);
        envComp.chain.finalized = 1;

        // Competing unmarked SAME-CALL restored record at same nonce (TX-144)!
        const sameCallUnmarked = {
          version: 2, sendMarkedAt: null, originProfileId: randHex(rng, 16), intentId: b64url(randBytes(rng, 32)),
          binding: { ...envComp.approveCall.binding, tradeId: randHex(rng, 32) }, account: envComp.account, action: 'approve', state: 'prepared',
          walletGeneration: 1, expectedEscrowState: 'absent',
          preparedRequest: JSON.stringify({ v: 1, chainId: '31337', from: envComp.account, to: token, data: '0x095ea7b3', value: '0', nonce: '0', preparedAtBlock: '0' }),
          submission: { chain: 'evm', hash: null, nonce: '0' }, replacementOf: null, createdAt: 1_000, updatedAt: 1_000,
        };
        await sharedVault.commit(sharedSession.sessionId, envComp.journal.currentRevision(), [
          { op: 'put', record: { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(sameCallUnmarked) } },
        ]);
        assert.equal((await envComp.life.recoverApproval(prep.intentId, bh)).error.code, 'INTEGRITY_FAILURE', `${tag}: competing identical-call unmarked record at same nonce -> INTEGRITY_FAILURE`);
      } finally {
        envComp.life.dispose();
        envComp.journal.dispose();
      }

      // TX-139, TX-N04, TX-N05, TX-N06: unshadowed recoverApproval eligibility guards (each failing ONLY its single target clause on L570-572, with 0 chain reads)!
      const envElig = await setupApprovalEnv();
      try {
        const bhElig = envElig.chain.broadcast({ from: envElig.account, to: token, input: '0x095ea7b3', value: '0', nonce: 0 });
        envElig.chain.mine(2);
        envElig.chain.finalized = 1;
        const basePrepReq = JSON.stringify({ v: 1, chainId: '31337', from: envElig.account, to: token, data: '0x095ea7b3', value: '0', nonce: '0', preparedAtBlock: '0' });
        const mkElig = (over = {}) => ({
          version: 2, sendMarkedAt: 2_000, originProfileId: sharedSession.profileId, intentId: b64url(randBytes(rng, 32)),
          binding: { ...envElig.approveCall.binding, tradeId: randHex(rng, 32) }, account: envElig.account, action: 'approve', state: 'broadcast-unknown',
          walletGeneration: 1, expectedEscrowState: 'absent', preparedRequest: basePrepReq,
          submission: { chain: 'evm', hash: null, nonce: '0' }, replacementOf: null, createdAt: 1_000, updatedAt: 2_000, ...over,
        });
        const v1Rec = {
          version: 1, intentId: b64url(randBytes(rng, 32)),
          binding: { ...envElig.approveCall.binding, tradeId: randHex(rng, 32) }, account: envElig.account, action: 'approve', state: 'broadcast-unknown',
          walletGeneration: 1, expectedEscrowState: 'absent', preparedRequest: basePrepReq,
          submission: { chain: 'evm', hash: null, nonce: '0' }, replacementOf: null, createdAt: 1_000, updatedAt: 2_000,
        };
        for (const [label, rec] of [
          // TX-139: marked (sendMarkedAt !== null) non-broadcast-unknown ('failed' & 'expired')!
          ['TX-139-marked-failed', mkElig({ state: 'failed' })],
          ['TX-139-marked-expired', mkElig({ state: 'expired' })],
          // TX-N04: legacy v1 broadcast-unknown approve (sendMarkedAt is undefined, NOT null)!
          ['TX-N04-v1-approve', v1Rec],
          // TX-N05: v2 broadcast-unknown approve with expectedEscrowState='funded'!
          ['TX-N05-funded-escrow-state', mkElig({ expectedEscrowState: 'funded' })],
          // TX-N06: v2 broadcast-unknown approve already carrying submission.hash!
          ['TX-N06-existing-hash', mkElig({ submission: { chain: 'evm', hash: bhElig, nonce: '0' } })],
        ]) {
          const putElig = await sharedVault.commit(sharedSession.sessionId, envElig.journal.currentRevision(), [
            { op: 'put', record: { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(rec) } },
          ]);
          assert.equal(putElig.ok, true, `${tag} elig:${label}: seed`);
          const readsBefore = envElig.chain.reads;
          assert.equal((await envElig.life.recoverApproval(rec.intentId, bhElig)).error.code, 'INVALID_INPUT', `${tag} elig:${label} -> INVALID_INPUT`);
          assert.equal(envElig.chain.reads, readsBefore, `${tag} elig:${label} issues 0 chain reads`);
        }
      } finally {
        envElig.life.dispose();
        envElig.journal.dispose();
      }

      // TX-N07: unshadowed competing-record integrity checks on L585 (!sameSender & competing.nonce !== other.submission.nonce) at a DIFFERENT nonce ('9' !== '0')!
      for (const [label, buildBadOther] of [
        ['competing-nonce-mismatch', (acct, bind) => ({
          version: 2, sendMarkedAt: 2_000, originProfileId: sharedSession.profileId, intentId: b64url(randBytes(rng, 32)),
          binding: { ...bind, tradeId: randHex(rng, 32) }, account: acct, action: 'fund', state: 'finalized',
          walletGeneration: 1, expectedEscrowState: 'absent',
          preparedRequest: JSON.stringify({ v: 1, chainId: '31337', from: acct, to: escrow, data: '0xf00d', value: '1000', nonce: '9', preparedAtBlock: '0' }),
          submission: { chain: 'evm', hash: null, nonce: '8' }, replacementOf: null, createdAt: 1_000, updatedAt: 2_000,
        })],
        ['competing-sender-mismatch', (acct, bind) => ({
          version: 2, sendMarkedAt: 2_000, originProfileId: sharedSession.profileId, intentId: b64url(randBytes(rng, 32)),
          binding: { ...bind, tradeId: randHex(rng, 32) }, account: otherAccount, action: 'fund', state: 'finalized',
          walletGeneration: 1, expectedEscrowState: 'absent',
          preparedRequest: JSON.stringify({ v: 1, chainId: '31337', from: acct, to: escrow, data: '0xf00d', value: '1000', nonce: '9', preparedAtBlock: '0' }),
          submission: { chain: 'evm', hash: null, nonce: '9' }, replacementOf: null, createdAt: 1_000, updatedAt: 2_000,
        })],
      ]) {
        const envN7 = await setupApprovalEnv();
        try {
          const prep = (await envN7.life.prepare(envN7.approveCall)).value;
          let bh = null;
          envN7.wallet.onSend = tx => { bh = envN7.chain.broadcast(tx); throw new Error('dropped'); };
          await envN7.life.submit(prep);
          envN7.chain.mine(2);
          envN7.chain.finalized = 1;
          const badOther = buildBadOther(envN7.account, envN7.approveCall.binding);
          const putN7 = await sharedVault.commit(sharedSession.sessionId, envN7.journal.currentRevision(), [
            { op: 'put', record: { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(badOther) } },
          ]);
          assert.equal(putN7.ok, true, `${tag} TX-N07:${label}: seed`);
          assert.equal((await envN7.life.recoverApproval(prep.intentId, bh)).error.code, 'INTEGRITY_FAILURE', `${tag} TX-N07:${label} -> INTEGRITY_FAILURE`);
        } finally {
          envN7.life.dispose();
          envN7.journal.dispose();
        }
      }

      // TX-147: tx mined at block <= preparedAtBlock -> INTEGRITY_FAILURE!
      const envPre = await setupApprovalEnv();
      try {
        // Mine tx at block 2 FIRST, then prepare approval at block 2 (preparedAtBlock='2') and try to recover block 2 tx!
        envPre.chain.mine(1); // block 1
        const earlyHash = envPre.chain.broadcast({ from: envPre.account, to: token, input: '0x095ea7b3', value: '0', nonce: 0 });
        envPre.chain.mine(1); // block 2 mines earlyHash (nonce becomes 1); reset chain.nonces to 0 temporarily to prepare at block 2 nonce 0!
        envPre.chain.nonces.set(envPre.account, 0);
        const prepAt2 = (await envPre.life.prepare(envPre.approveCall)).value;
        assert.equal(prepAt2.request.preparedAtBlock, '2', `${tag}: preparedAtBlock === 2`);
        envPre.wallet.onSend = () => { throw new Error('dropped'); };
        await envPre.life.submit(prepAt2);
        envPre.chain.nonces.set(envPre.account, 1);
        envPre.chain.mine(1); // latest=3
        envPre.chain.finalized = 2;
        assert.equal((await envPre.life.recoverApproval(prepAt2.intentId, earlyHash)).error.code, 'INTEGRITY_FAILURE', `${tag}: receipt block (2) <= preparedAtBlock (2) -> INTEGRITY_FAILURE`);
      } finally {
        envPre.life.dispose();
        envPre.journal.dispose();
      }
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

  // 2. Session restart recover() semantics: local prepared approve cancelled immediately, foreign prepared approve retained (TX-162),
  //    non-live prepared fund obeys dropAfterBlocks lease, TX-N08 WRONG_CHAIN check before cancel write, & non-retryable movingTip after #expirePrepared write (TX-80)!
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

      // Seed a FOREIGN/RESTORED prepared approve intent at nonce 2 (originProfileId !== session.profileId) — TX-162!
      const foreignApproveId = b64url(randBytes(rng, 32));
      const foreignApprove = {
        version: 2, sendMarkedAt: null, originProfileId: randHex(rng, 16), intentId: foreignApproveId,
        binding: { ...env.approveCall.binding, tradeId: randHex(rng, 32) }, account: env.account, action: 'approve', state: 'prepared',
        walletGeneration: 1, expectedEscrowState: 'absent',
        preparedRequest: JSON.stringify({ v: 1, chainId: '31337', from: env.account, to: token, data: '0x095ea7b3', value: '0', nonce: '2', preparedAtBlock: '0' }),
        submission: { chain: 'evm', hash: null, nonce: '2' }, replacementOf: null, createdAt: 2_000, updatedAt: 2_000,
      };
      const putFor = await env.vault.commit(env.session.sessionId, env.journal.currentRevision(), [
        { op: 'put', record: { id: randHex(rng, 16), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(foreignApprove) } },
      ]);
      assert.equal(putFor.ok, true, `${tag}: seed foreign prepared approve`);

      // Simulate restart: dispose old lifecycle/journal, open fresh instances over the SAME durable store!
      env.life.dispose();
      env.journal.dispose();
      journal2 = createLifecycleJournal({ vault: env.vault, session: env.session, now: () => 4_000, validateCanonical: () => ({ ok: true, value: undefined }) });
      life2 = createEvmTxLifecycle({ journal: journal2, reader: env.chain.reader(), wallet: env.wallet.request, policy, now: () => 4_000, retry: deterministicRetry });
      await life2.walletChanged({ account: env.account, chainId: '31337', generation: 2 });

      const rec = await life2.recover();
      assert.equal(rec.ok, true, `${tag}: restart recover() succeeds`);
      // Local prepared approve was immediately cancelled & verified; BOTH fundPrep AND foreignApprove MUST remain unresolved (TX-162)!
      assert.equal(rec.value.length, 2, `${tag}: recover() cancels only local approve and retains fundPrep + foreignApprove`);
      assert.equal(rec.value.some(r => r.intentId === fundPrep.intentId), true, `${tag}: non-live prepared fund returned for reconcile`);
      assert.equal(rec.value.some(r => r.intentId === foreignApproveId && r.state === 'prepared'), true, `${tag}: foreign prepared approve NOT auto-cancelled by recover()`);
      assert.equal(journal2.isTerminalVerified(appPrep.intentId), true, `${tag}: cancelled local approve is terminal-verified`);

      // Before dropAfterBlocks (height 2 < 3), reconcile leaves non-live fund in 'prepared'!
      env.chain.mine(2);
      const beforeLease = (await life2.reconcile(fundPrep.intentId)).value;
      assert.equal(beforeLease.outcome === 'prepared' && beforeLease.intent.state === 'prepared', true, `${tag}: non-live prepared fund kept within dropAfterBlocks lease`);

      // TX-N08: At height 3 >= dropAfterBlocks, #expirePrepared checks chainId BEFORE writing prepared -> failed (0 vault writes, state stays 'prepared')!
      env.chain.mine(1);
      env.chain.chainId = '1';
      const expireWritesBefore = env.store.writes;
      assert.equal((await life2.reconcile(fundPrep.intentId)).error.code, 'WRONG_CHAIN', `${tag}: TX-N08 #expirePrepared refuses wrong chainId -> WRONG_CHAIN`);
      assert.equal(env.store.writes, expireWritesBefore, `${tag}: TX-N08 #expirePrepared wrong chainId performs 0 vault writes`);
      assert.equal((await journal2.list()).value.find(r => r.intentId === fundPrep.intentId)?.state, 'prepared', `${tag}: TX-N08 fundPrep stays prepared on wrong chainId`);
      env.chain.chainId = '31337';

      // TX-80: At height 3 === preparedAtBlock(0) + dropAfterBlocks(3), #expirePrepared writes failed; a moving tip afterwards MUST be non-retryable (readOnly: false -> retryable: false)!
      let tipReads = 0;
      env.chain.overrides.head = t => {
        if (t === 'latest') {
          tipReads++;
          // Call 1 is inside #expirePrepared, call 2 is #readAnchors, call 3 is moving-tip recheck!
          if (tipReads === 3) return { ok: true, value: { number: '4', hash: sha256Hex('moved-after-expire') } };
        }
        return undefined;
      };
      const movedAfterExpire = await life2.reconcile(fundPrep.intentId);
      assert.equal(movedAfterExpire.ok === false && movedAfterExpire.error.code === 'UNAVAILABLE' && movedAfterExpire.error.retryable === false, true, `${tag}: movingTip after #expirePrepared write is non-retryable`);
      env.chain.overrides = {};

      // Clean reconcile now completes classification of the expired fundPrep (state became 'failed', native sees dropped -> 'reorged')!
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

// ============================================================================
// TEST 6: Seeded multi-step state-machine PBT loop (D9 single-send, reorg/drop/replace & restart invariants)
// ============================================================================
test('PBT: seeded multi-step EVM lifecycle state-machine invariants across drops, replacements, reorgs & restarts', async () => {
  const seed = 0x51a7d006;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=tx-lifecycle-pbt-loop`;

  const policy = evmFinalityPolicy({ chain: 'evm', finality: { kind: 'evm-finalized-tag' } }, 2, 2);
  const store = new MemoryVaultStore();
  const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
  const session = (await vault.create(PASS)).value;
  const escrow = randAddress(rng);

  for (let trial = 0; trial < 12; trial++) {
    await clearVault(vault, session);
    const account = randAddress(rng);
    const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-v1', tradeId: randHex(rng, 32) };
    const chain = new ScriptedEvmChain(escrow, account);
    const wallet = makeFakeWallet(chain, account);
    let nowMs = 10_000 + trial * 100;
    const journal = createLifecycleJournal({ vault, session, now: () => nowMs, validateCanonical: () => ({ ok: true, value: undefined }) });
    const life = createEvmTxLifecycle({ journal, reader: chain.reader(), wallet: wallet.request, policy, now: () => nowMs, retry: deterministicRetry });
    try {
      await life.walletChanged({ account, chainId: '31337', generation: 1 });
      const mode = trial % 4; // 0: happy fund+release, 1: drop+same-nonce rebuild, 2: replace+next-nonce rebuild, 3: reorg+recovery
      const fundCall = { binding, action: 'fund', expectedEscrowState: 'absent', call: { to: escrow, data: '0xf00d', value: String(1_000 + trial) } };
      const p0 = (await life.prepare(fundCall)).value;
      const sendsBefore = wallet.sends;
      const s0 = (await life.submit(p0)).value;
      assert.equal(wallet.sends, sendsBefore + 1, `${tag} trial=${trial}: exactly 1 wallet send on submit`);
      // D9: re-submitting same prepared NEVER sends again!
      assert.equal((await life.submit(p0)).error.code, 'CONFLICT', `${tag} trial=${trial}: replay submit refused CONFLICT`);
      assert.equal(wallet.sends, sendsBefore + 1, `${tag} trial=${trial}: 0 extra sends on replay`);

      if (mode === 0) {
        chain.mine(2);
        chain.finalized = 1;
        assert.equal((await life.reconcile(s0.intent.intentId)).value.outcome, 'finalized', `${tag} trial=${trial}: fund finalized`);
        const pRel = (await life.prepare({ binding, action: 'release', expectedEscrowState: 'funded', call: { to: escrow, data: '0xbeef', value: '0' } })).value;
        const sRel = (await life.submit(pRel)).value;
        chain.mine(2);
        chain.finalized = 3;
        assert.equal((await life.reconcile(sRel.intent.intentId)).value.outcome, 'finalized', `${tag} trial=${trial}: release finalized`);
      } else if (mode === 1) {
        chain.drop(s0.hash);
        chain.mine(2);
        assert.equal((await life.reconcile(s0.intent.intentId)).value.outcome, 'dropped', `${tag} trial=${trial}: dropped after 2 blocks`);
        const p1 = (await life.prepare({ ...fundCall, supersedes: s0.intent.intentId })).value;
        assert.equal(p1.request.nonce, p0.request.nonce, `${tag} trial=${trial}: same-nonce supersedes after drop`);
        const s1 = (await life.submit(p1)).value;
        chain.mine(2);
        chain.finalized = 3;
        assert.equal((await life.reconcile(s1.intent.intentId)).value.outcome, 'finalized', `${tag} trial=${trial}: same-nonce rebuild finalized`);
      } else if (mode === 2) {
        chain.drop(s0.hash);
        chain.broadcast({ from: account, to: randAddress(rng), input: '0x00', value: '0', nonce: 0 });
        chain.mine(1);
        assert.equal((await life.reconcile(s0.intent.intentId)).value.outcome, 'replaced', `${tag} trial=${trial}: replaced by external tx`);
        const p1 = (await life.prepare({ ...fundCall, supersedes: s0.intent.intentId })).value;
        assert.equal(BigInt(p1.request.nonce), BigInt(p0.request.nonce) + 1n, `${tag} trial=${trial}: next-nonce supersedes after replace`);
        const s1 = (await life.submit(p1)).value;
        chain.mine(2);
        chain.finalized = 2;
        assert.equal((await life.reconcile(s1.intent.intentId)).value.outcome, 'finalized', `${tag} trial=${trial}: next-nonce rebuild finalized`);
      } else {
        chain.mine(2);
        assert.equal((await life.reconcile(s0.intent.intentId)).value.outcome, 'confirmed', `${tag} trial=${trial}: confirmed before reorg`);
        chain.reorg(2);
        chain.mine(2);
        chain.finalized = 1;
        assert.equal((await life.reconcile(s0.intent.intentId)).value.outcome, 'reorged', `${tag} trial=${trial}: reorg triggers authority-conflict reorged`);
        assert.equal((await life.reconcile(s0.intent.intentId)).value.outcome, 'finalized', `${tag} trial=${trial}: reorg recovers to finalized`);
      }

      // Check monotonic timestamps across every record of this binding!
      const all = (await journal.list()).value.filter(r => r.binding.tradeId === binding.tradeId);
      for (const rec of all) {
        assert.equal(rec.updatedAt >= rec.createdAt, true, `${tag} trial=${trial}: updatedAt >= createdAt`);
        if (rec.sendMarkedAt !== null) {
          assert.equal(rec.sendMarkedAt >= rec.createdAt && rec.sendMarkedAt <= rec.updatedAt, true, `${tag} trial=${trial}: sendMarkedAt within [createdAt, updatedAt]`);
        }
      }
    } finally {
      life.dispose();
      journal.dispose();
    }
  }
});
