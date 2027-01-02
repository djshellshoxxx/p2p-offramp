import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import { encodeSolanaTerms } from '../../../packages/domain/index.ts';
import { encodeBase64url } from '../../../packages/schemas/index.ts';
import { base58Encode, decodeKey, findProgramAddress } from '../../../contracts/solana/vectors/derive.mjs';
import {
  associatedTokenAddress,
  ATA_PROGRAM_ID,
  CLOCK_SYSVAR_ID,
  LOADER_V3_ID,
  RENT_SYSVAR_ID,
  SPL_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  SYSVAR_OWNER_ID,
} from '../../../packages/chain-solana/src/address.ts';
import { buildSystemTransfer } from '../../../packages/chain-solana/src/auxiliary.ts';
import { bindSolanaTrade } from '../../../packages/chain-solana/src/bind.ts';
import { SolanaFailure } from '../../../packages/chain-solana/src/codec.ts';
import { createSolanaEscrowClient } from '../../../packages/chain-solana/src/compose.ts';
import {
  parseSolanaIntent,
  SOLANA_INTENT_FORMAT,
  transitionIntent,
  UNKNOWN_ORIGIN,
} from '../../../packages/chain-solana/src/intent.ts';
import { MAX_INTENTS_PER_TRADE } from '../../../packages/chain-solana/src/journal.ts';
import {
  compileLegacyMessage,
  encodeBase64,
} from '../../../packages/chain-solana/src/message.ts';
import {
  compilePlan,
  isSolanaMessagePlan,
  isTrustedSnapshot,
  parseMargins,
  planFund,
  planPayout,
  planRefund,
  planRelease,
  readTrustedSnapshot,
  roleKey,
  shapeInstructions,
  verifyPlanMessage,
} from '../../../packages/chain-solana/src/plan.ts';
import {
  isSolanaEscrowSnapshot,
  MAX_RPC_READS,
  payoutRegressed,
  SolanaChainReader,
} from '../../../packages/chain-solana/src/reader.ts';
import { MAX_RESERVATION_REVISION } from '../../../packages/chain-solana/src/reservation.ts';
import { MAX_PROCESSING_AGE } from '../../../packages/chain-solana/src/submit.ts';
import {
  SOLANA_VAULT_JOURNAL_FORMAT,
  SOLANA_VAULT_JOURNAL_FORMAT_V2,
  solanaJournalRecordId,
  SolanaVaultJournal,
} from '../../../packages/chain-solana/src/vaultjournal.ts';

const ENC = new TextEncoder();
const sha = bytes => new Uint8Array(createHash('sha256').update(bytes).digest());
const shaHex = bytes => createHash('sha256').update(bytes).digest('hex');
const b64 = bytes => Buffer.from(bytes).toString('base64');
const intentIdFor = label => Buffer.from(sha(ENC.encode(label))).toString('base64url');
const fromHex = value => Uint8Array.from(Buffer.from(value, 'hex'));
const key = label => base58Encode(sha(ENC.encode(label)));
const ascii = text => base58Encode(ENC.encode(text));

const PROGRAM = '7q2EChqznfQea58ZfUvBzRd97Bc28kwHaey1tYy7ADjq';
const COMPILED_GENESIS = ascii('genesis-hash:p2p-offramp:localv1');
const MINT = ascii('mint-6dp-open:p2p-offramp:local1');
const FREEZE_AUTH = key('pbt-freeze-authority');
const PROGRAM_DATA = base58Encode(findProgramAddress([decodeKey(PROGRAM)], decodeKey(LOADER_V3_ID)).address);
const NETWORK_ID = 'solana-localnet';
const DEPLOYMENT_ID = 'escrow-v1';
const CHAIN = 'solana:localnet';
const CHAIN_TIME = 1_793_782_800;
const SLOT = 400;
const HEIGHT_OFFSET = 200;
const RENT_MIN = 2_436_000;
const ELF = ENC.encode('\x7fELF synthetic sbpf v3 test program bytes');
const PROGRAM_DATA_LENGTH = 45 + ELF.length + 7;
const MARGINS = Object.freeze({ submitMarginSeconds: '60', releaseMarginSeconds: '300' });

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
  const b = randBytes(rng, bytes);
  if (b.every(x => x === 0)) b[bytes - 1] = 1;
  return toHex(b);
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

function u64(value) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value), true);
  return out;
}

function i64(value) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigInt64(0, BigInt(value), true);
  return out;
}

function u32(value) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, true);
  return out;
}

const cat = (...parts) => Uint8Array.from(parts.flatMap(part => [...part]));

function keypairFromSeed(seedBytes) {
  const publicKey = ed25519.getPublicKey(seedBytes);
  const pair = { address: base58Encode(publicKey), publicKey };
  Object.defineProperty(pair, 'seed', { value: new Uint8Array(seedBytes), enumerable: false });
  return pair;
}

function keypair(label) {
  return keypairFromSeed(sha(ENC.encode(`pbt-solana-rpv:${label}`)));
}

function randKeypair(rng) {
  return keypairFromSeed(randBytes(rng, 32));
}

function escrowPda(seller, nonceHex, program = PROGRAM) {
  const found = findProgramAddress(
    [ENC.encode('p2p-offramp-escrow-v1'), decodeKey(seller), fromHex(nonceHex)],
    decodeKey(program),
  );
  return { address: base58Encode(found.address), bump: found.bump };
}

function vaultPda(escrow, program = PROGRAM) {
  const found = findProgramAddress([ENC.encode('p2p-offramp-vault-v1'), decodeKey(escrow)], decodeKey(program));
  return { address: base58Encode(found.address), bump: found.bump };
}

function makeTerms(kind = 'native', changes = {}) {
  const spl = kind === 'spl';
  return {
    genesisHash: COMPILED_GENESIS,
    programId: PROGRAM,
    orderId: shaHex(ENC.encode(`pbt-rpv-order-${kind}`)),
    seller: key('rpv-seller-default'),
    buyer: key('rpv-buyer-default'),
    assetKind: kind,
    mint: spl ? MINT : null,
    tokenProgram: spl ? SPL_PROGRAM_ID : null,
    privateAgreementHash: shaHex(ENC.encode('pbt-rpv-agreement')),
    capabilitiesHash: shaHex(new Uint8Array([0])),
    sellerNonce: shaHex(ENC.encode(`pbt-rpv-nonce-${kind}`)),
    revision: '1',
    amountBaseUnits: spl ? '25000000' : '500000000',
    acceptBeforeSeconds: String(CHAIN_TIME + 600),
    escrowExpirySeconds: String(CHAIN_TIME + 3600),
    ...changes,
  };
}

const tradeIdOf = terms => shaHex(encodeSolanaTerms(terms));
const bindingOf = (terms, changes = {}) => ({
  chain: 'solana',
  networkId: NETWORK_ID,
  deploymentId: DEPLOYMENT_ID,
  tradeId: tradeIdOf(terms),
  ...changes,
});

function escrowBytes(terms, o = {}) {
  const spl = terms.assetKind === 'spl';
  const pda = escrowPda(terms.seller, terms.sellerNonce);
  const out = new Uint8Array(222);
  out.set(fromHex('1a5ac1dabcfb8bd3'), 0);
  out[8] = o.layout ?? 1;
  out[9] = o.escrowBump ?? pda.bump;
  out[10] = o.vaultBump ?? (spl ? vaultPda(pda.address).bump : 0);
  out[11] = o.state ?? 0;
  out[12] = o.paid ?? 0;
  out[13] = o.kind ?? (spl ? 2 : 0);
  out.set(decodeKey(o.seller ?? terms.seller), 14);
  out.set(decodeKey(o.buyer ?? terms.buyer), 46);
  const mint = o.mint !== undefined ? o.mint : terms.mint;
  const tokenProgram = o.tokenProgram !== undefined ? o.tokenProgram : terms.tokenProgram;
  if (mint) out.set(decodeKey(mint), 78);
  if (tokenProgram) out.set(decodeKey(tokenProgram), 110);
  out.set(u64(o.amount ?? terms.amountBaseUnits), 142);
  out.set(u64(o.deadline ?? terms.escrowExpirySeconds), 150);
  out.set(fromHex(o.termsHash ?? tradeIdOf(terms)), 158);
  out.set(fromHex(o.sellerNonce ?? terms.sellerNonce), 190);
  return out;
}

function tokenBytes({ mint = MINT, owner, amount = 0, state = 1 }) {
  const out = new Uint8Array(165);
  out.set(decodeKey(mint), 0);
  out.set(decodeKey(owner), 32);
  out.set(u64(amount), 64);
  out[108] = state;
  return out;
}

function mintBytes({ decimals = 6, initialized = 1, freezeAuthority = null } = {}) {
  const out = new Uint8Array(82);
  out.set(u32(1), 0);
  out.set(decodeKey(key('mint-authority')), 4);
  out.set(u64(1_000_000_000), 36);
  out[44] = decimals;
  out[45] = initialized;
  if (freezeAuthority !== null) {
    out.set(u32(1), 46);
    out.set(decodeKey(freezeAuthority), 50);
  }
  return out;
}

const clockBytes = (slot, ts = CHAIN_TIME) => cat(u64(slot), u64(0), u64(1), u64(1), i64(ts));
const rentBytes = (lpb = 6960, threshold = '000000000000f03f') => cat(u64(lpb), fromHex(threshold), [50]);
const programBytes = (pointer = PROGRAM_DATA, tag = 2) => cat(u32(tag), decodeKey(pointer));

function programDataBytes(deploySlot = 10) {
  const out = new Uint8Array(PROGRAM_DATA_LENGTH);
  out.set(u32(3), 0);
  out.set(u64(deploySlot), 4);
  out[12] = 0;
  out.set(decodeKey(key('stale-authority')), 13);
  out.set(ELF, 45);
  return out;
}

const PIN = shaHex(programDataBytes().subarray(45));

function account(data, owner, o = {}) {
  return {
    data: [b64(data), 'base64'],
    executable: o.executable ?? false,
    lamports: o.lamports ?? 1_000_000,
    owner,
    rentEpoch: 18446744073709551615,
    space: o.space ?? data.length,
  };
}

function makeRegistry(changes = {}) {
  const network = {
    id: NETWORK_ID,
    chain: 'solana',
    chainIdentity: COMPILED_GENESIS,
    genesisHash: COMPILED_GENESIS,
    endpoints: [],
    finality: { kind: 'solana-commitment', commitment: 'finalized' },
    assets: [
      { id: 'sol', kind: 'native', address: null, decimals: 9, transferPolicy: 'exact-transfer' },
      { id: 'usd6', kind: 'spl', address: MINT, decimals: 6, transferPolicy: 'exact-transfer' },
    ],
    deployments: [],
    environment: 'local',
    ...changes.network,
  };
  const deployment = {
    id: DEPLOYMENT_ID,
    address: PROGRAM,
    protocolVersion: 1,
    artifactSha256: '0'.repeat(64),
    runtime: { kind: 'solana-program', programDataSha256: PIN, upgradeAuthority: null },
    supportedAssetIds: ['sol', 'usd6'],
    ...changes.deployment,
  };
  const altDeployment = changes.extraDeploymentId
    ? { ...deployment, id: changes.extraDeploymentId, address: changes.extraDeploymentAddress ?? deployment.address }
    : null;
  const altNetwork = changes.extraNetworkId
    ? { ...network, id: changes.extraNetworkId }
    : null;
  return {
    network: id => {
      if (id === NETWORK_ID) return network;
      if (altNetwork !== null && id === altNetwork.id) return altNetwork;
      return null;
    },
    deployment: (networkId, id) => {
      if (networkId !== NETWORK_ID && (altNetwork === null || networkId !== altNetwork.id)) return null;
      if (id === DEPLOYMENT_ID) return deployment;
      if (altDeployment !== null && id === altDeployment.id) return altDeployment;
      return null;
    },
  };
}

function makeCluster(terms, o = {}) {
  const pda = escrowPda(terms.seller, terms.sellerNonce);
  const spl = terms.assetKind === 'spl';
  const vault = spl ? vaultPda(pda.address).address : null;
  const accounts = new Map([
    [PROGRAM, account(programBytes(), LOADER_V3_ID, { executable: true })],
    [PROGRAM_DATA, account(programDataBytes(o.deploySlot ?? 10), LOADER_V3_ID)],
    [CLOCK_SYSVAR_ID, account(clockBytes(o.slot ?? SLOT, o.time ?? CHAIN_TIME), SYSVAR_OWNER_ID)],
    [RENT_SYSVAR_ID, account(rentBytes(), SYSVAR_OWNER_ID)],
  ]);
  if (spl) accounts.set(MINT, account(mintBytes(o.mintOptions), SPL_PROGRAM_ID));

  const world = {
    genesis: COMPILED_GENESIS,
    slot: o.slot ?? SLOT,
    accounts,
    escrow: pda,
  };
  const hashSlots = new Map();
  const cluster = {
    world,
    escrow: pda,
    vault,
    slot: o.slot ?? SLOT,
    time: o.time ?? CHAIN_TIME,
    statuses: new Map(),
    firstAvailableBlock: 0,
    sent: [],
    calls: [],
    sendCalls: [],
    handle: o.handle ?? null,
    heightOf: slot => Math.max(0, slot - HEIGHT_OFFSET),
    hashOf(slot) {
      const hash = key(`pbt-rpv-block-${slot}`);
      hashSlots.set(hash, slot);
      return hash;
    },
    get height() {
      return cluster.heightOf(cluster.slot);
    },
    sync() {
      world.slot = cluster.slot;
      world.accounts.set(CLOCK_SYSVAR_ID, account(clockBytes(cluster.slot, cluster.time), SYSVAR_OWNER_ID));
      cluster.hashOf(cluster.slot);
    },
    advance(slots = 1, seconds = 0) {
      cluster.slot += slots;
      cluster.time += seconds;
      cluster.sync();
    },
    setEscrow(changes = {}, lamports) {
      const bytes = escrowBytes(terms, changes);
      const amount = Number(terms.amountBaseUnits);
      const paid = changes.paid ?? 0;
      const native = lamports ?? (spl ? RENT_MIN : paid ? RENT_MIN : amount + RENT_MIN);
      world.accounts.set(pda.address, account(bytes, PROGRAM, { lamports: native }));
      if (spl && vault) {
        const vAmt = changes.vaultAmount ?? (paid ? 0 : amount);
        const vState = changes.vaultFrozen ? 2 : 1;
        world.accounts.set(vault, account(tokenBytes({ owner: pda.address, amount: vAmt, state: vState }), SPL_PROGRAM_ID));
      }
    },
    land(signature, { err = null, level = 'finalized', slot } = {}) {
      cluster.statuses.set(signature, {
        slot: slot ?? cluster.slot,
        confirmations: level === 'finalized' ? null : 1,
        err,
        status: err === null ? { Ok: null } : { Err: err },
        confirmationStatus: level,
      });
    },
    lastSentSignature() {
      const wire = Uint8Array.from(Buffer.from(cluster.sent.at(-1)[0], 'base64'));
      return base58Encode(wire.slice(1, 65));
    },
    rpc: {
      async request(input) {
        if (input.method === 'sendTransaction') throw new Error('sendTransaction must not use SolanaReadRpc');
        cluster.calls.push(input);
        if (cluster.handle) {
          const v = await cluster.handle(input, cluster);
          if (v !== undefined) return v;
        }
        const { method, params = [] } = input;
        switch (method) {
          case 'getGenesisHash':
            return world.genesis;
          case 'getMultipleAccounts': {
            const val = params[0].map(address =>
              world.accounts.has(address) ? structuredClone(world.accounts.get(address)) : null,
            );
            return { context: { apiVersion: '4.1.2', slot: world.slot }, value: val };
          }
          case 'getBlock': {
            const s = params[0];
            return { blockhash: cluster.hashOf(s), blockHeight: cluster.heightOf(s), parentSlot: s === 0 ? 0 : s - 1 };
          }
          case 'getLatestBlockhash':
            return {
              context: { slot: cluster.slot },
              value: { blockhash: cluster.hashOf(cluster.slot), lastValidBlockHeight: cluster.height + MAX_PROCESSING_AGE },
            };
          case 'getSignatureStatuses':
            return {
              context: { slot: cluster.slot },
              value: params[0].map(sig => structuredClone(cluster.statuses.get(sig) ?? null)),
            };
          case 'getBlockHeight':
            return cluster.height;
          case 'getFirstAvailableBlock':
            return cluster.firstAvailableBlock;
          case 'isBlockhashValid': {
            const s = hashSlots.get(params[0]);
            return {
              context: { slot: cluster.slot },
              value: s !== undefined && cluster.heightOf(s) + MAX_PROCESSING_AGE >= cluster.height,
            };
          }
          default:
            throw new Error(`unexpected ${method}`);
        }
      },
    },
    sendRpc: {
      async sendTransaction(wireBase64, options) {
        const rpcOpts = {
          encoding: options.encoding,
          skipPreflight: options.skipPreflight,
          maxRetries: options.maxRetries,
        };
        cluster.sendCalls.push({ wireBase64, options });
        const params = [wireBase64, rpcOpts];
        cluster.sent.push(params);
        return cluster.lastSentSignature();
      },
    },
  };
  if (!o.absent) cluster.setEscrow(o.escrow ?? {});
  cluster.sync();
  return cluster;
}

function splitWire(wire) {
  const count = wire[0];
  return { count, signatures: wire.slice(1, 1 + 64 * count), message: wire.slice(1 + 64 * count) };
}

function makeWallet(pairs) {
  const wallet = {
    features: {
      'standard:connect': {
        version: '1.0.0',
        async connect() {
          return {
            accounts: pairs.map(pair => ({
              address: pair.address,
              publicKey: pair.publicKey,
              chains: [CHAIN],
              features: ['standard:connect', 'solana:signTransaction'],
            })),
          };
        },
      },
      'solana:signTransaction': {
        version: '1.0.0',
        supportedTransactionVersions: ['legacy', 0],
        async signTransaction(...inputs) {
          const [input] = inputs;
          const { message } = splitWire(input.transaction);
          const signer = pairs.find(pair => pair.address === input.account.address);
          const signature = ed25519.sign(message, signer.seed);
          return [{ signedTransaction: Uint8Array.from([1, ...signature, ...message]) }];
        },
      },
    },
  };
  return wallet;
}

function makeVaultPort(o = {}) {
  const records = new Map();
  const session = {
    sessionId: o.sessionId ?? 'sess-1',
    profileId: o.profileId ?? 'a'.repeat(32),
    revision: o.revision ?? 1,
  };
  let liveSession = { ...session };
  let revokeFn = null;
  let leaseDisposed = false;
  const calls = { read: 0, commit: 0 };
  const hooks = {
    onCapture: o.onCapture ?? null,
    onRead: o.onRead ?? null,
    onCommit: o.onCommit ?? null,
  };

  const vault = {
    captureSession(input, onRevoke) {
      if (hooks.onCapture) return hooks.onCapture(input, onRevoke);
      revokeFn = onRevoke;
      return {
        ok: true,
        value: {
          current: () => (leaseDisposed ? null : liveSession === null ? null : { ...liveSession }),
          dispose: () => { leaseDisposed = true; },
        },
      };
    },
    async read(sessionId, id) {
      calls.read++;
      if (hooks.onRead) {
        const v = await hooks.onRead(sessionId, id);
        if (v !== undefined) return v;
      }
      if (liveSession === null || liveSession.sessionId !== sessionId) {
        return { ok: false, error: { code: 'LOCKED' } };
      }
      const found = records.get(id) ?? null;
      return { ok: true, value: found === null ? null : structuredClone(found) };
    },
    async commit(sessionId, expectedRevision, ops, signal, guard) {
      calls.commit++;
      if (hooks.onCommit) {
        const v = await hooks.onCommit(sessionId, expectedRevision, ops, signal, guard);
        if (v !== undefined) return v;
      }
      if (guard) guard();
      if (liveSession === null || liveSession.sessionId !== sessionId) {
        return { ok: false, error: { code: 'LOCKED' } };
      }
      if (liveSession.revision !== expectedRevision) {
        return { ok: false, error: { code: 'CONFLICT' } };
      }
      for (const op of ops) {
        if (op.op === 'put') records.set(op.record.id, structuredClone(op.record));
      }
      if (ops.length > 0) liveSession = { ...liveSession, revision: liveSession.revision + 1 };
      return { ok: true, value: { revision: liveSession.revision } };
    },
  };

  return {
    vault,
    session,
    records,
    calls,
    hooks,
    setSession(next) { liveSession = next === null ? null : { ...next }; },
    getSession() { return liveSession === null ? null : { ...liveSession }; },
    triggerRevoke() { revokeFn?.(); },
    isLeaseDisposed() { return leaseDisposed; },
  };
}

function makeIntentRecord(trade, plan, {
  intentId,
  blockhash,
  blockhashSlot = SLOT,
  lastValidBlockHeight = SLOT - HEIGHT_OFFSET + MAX_PROCESSING_AGE,
  profileId = 'a'.repeat(32),
  createdAt = 1_000,
  updatedAt = createdAt,
  replacementOf = null,
}) {
  const msg = compilePlan(plan, blockhash);
  return parseSolanaIntent({
    format: SOLANA_INTENT_FORMAT,
    intentId,
    binding: { ...trade.binding },
    genesisHash: trade.network.genesisHash,
    programId: trade.deployment.address,
    programDataSha256: trade.deployment.runtime.programDataSha256,
    escrow: trade.escrow.address,
    action: plan.action,
    role: plan.role,
    feePayer: plan.feePayer,
    expectedEscrowState: plan.expectedEscrowState,
    message: encodeBase64(msg),
    blockhash,
    blockhashSlot: String(blockhashSlot),
    lastValidBlockHeight: String(lastValidBlockHeight),
    signature: null,
    state: 'prepared',
    sendMarkedAt: null,
    outcome: null,
    replacementOf,
    originProfileId: profileId,
    createdAt,
    updatedAt,
  });
}

function putRawVaultRecord(vf, binding, payloadObj, outerOverrides = {}) {
  const id = solanaJournalRecordId(binding);
  const bytes = ENC.encode(JSON.stringify(payloadObj));
  const rec = {
    id,
    kind: 'journal',
    schemaVersion: payloadObj.format === SOLANA_VAULT_JOURNAL_FORMAT_V2 ? 2 : 1,
    payload: encodeBase64url(bytes),
    ...outerOverrides,
  };
  vf.records.set(id, rec);
  return rec;
}

async function expectSolanaFailure(work, expectedCode, msg) {
  let caught = null;
  try {
    await work();
  } catch (err) {
    caught = err;
  }
  assert.equal(caught instanceof SolanaFailure, true, `${msg} (expected SolanaFailure, got ${String(caught)})`);
  assert.equal(caught.code, expectedCode, `${msg} (code)`);
  return caught;
}

// ============================================================================
// TEST 1: reader.ts Part 1 — Constructor, #run, Concurrency, Signal/Abort/Timeout, #anchor, #confirm & checkIdentity
// ============================================================================
test('PBT: SolanaChainReader constructor, concurrency, signal/abort/timeout, anchor, confirm & identity invariants', async () => {
  const seed = 0x71a8e001;
  const tag = `seed=0x${seed.toString(16)} tag=solana-reader-core`;

  const seller = keypair('r1-seller');
  const buyer = keypair('r1-buyer');
  const terms = makeTerms('native', { seller: seller.address, buyer: buyer.address });
  const registry = makeRegistry();
  const cluster = makeCluster(terms);

  // 1. MAX_RPC_READS & constructor timeout boundaries!
  assert.equal(MAX_RPC_READS, 4, `${tag}: MAX_RPC_READS === 4`);
  for (const badTimeout of [0, -1, 1.5, 60_001, Number.NaN]) {
    assert.throws(
      () => new SolanaChainReader({ rpc: cluster.rpc, registry, timeoutMs: badTimeout }),
      /Invalid Solana reader timeout/,
      `${tag}: timeoutMs=${String(badTimeout)} refused`,
    );
  }
  for (const okTimeout of [1, 60_000]) {
    let r = null;
    try {
      r = new SolanaChainReader({ rpc: cluster.rpc, registry, timeoutMs: okTimeout });
    } finally {
      r?.dispose();
    }
  }
  // Bad freezeAuthorityPermits refused by constructor!
  assert.throws(
    () => new SolanaChainReader({ rpc: cluster.rpc, registry, freezeAuthorityPermits: [{ mint: 'bad', freezeAuthority: 'bad' }] }),
    /Invalid Solana freeze-authority permits/,
    `${tag}: invalid freezeAuthorityPermits throws Error`,
  );

  // 2. #run signal validation, addEventListener throw cleanup, pre-aborted, mid-flight abort, timeout, concurrency cap, thenable boxing, disposal!
  const reader = new SolanaChainReader({ rpc: cluster.rpc, registry, timeoutMs: 2_000, now: () => 5_000 });
  try {
    // Non-AbortSignal (including duck-typed fake AbortSignals) & throwing signal getter -> INVALID_INPUT with 0 RPC calls!
    const calls0 = cluster.calls.length;
    const duckFalse = { aborted: false, addEventListener() {}, removeEventListener() {} };
    const duckTrue = { aborted: true, addEventListener() {}, removeEventListener() {} };
    assert.equal((await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID, {})).error.code, 'INVALID_INPUT', `${tag}: non-AbortSignal -> INVALID_INPUT`);
    assert.equal((await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID, 'sig')).error.code, 'INVALID_INPUT', `${tag}: string signal -> INVALID_INPUT`);
    assert.equal((await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID, duckFalse)).error.code, 'INVALID_INPUT', `${tag}: duck-typed non-aborted signal -> INVALID_INPUT`);
    assert.equal((await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID, duckTrue)).error.code, 'INVALID_INPUT', `${tag}: duck-typed aborted signal -> INVALID_INPUT`);
    const badReq = { generation: 0, requestSequence: 1 };
    Object.defineProperty(badReq, 'signal', { get() { throw new Error('signal-trap'); } });
    assert.equal((await reader.read(bindingOf(terms), badReq, terms)).error.code, 'INVALID_INPUT', `${tag}: throwing request.signal getter -> INVALID_INPUT`);
    // Pre-aborted signal -> CANCELLED with 0 RPC calls!
    const preAb = new AbortController();
    preAb.abort();
    assert.equal((await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID, preAb.signal)).error.code, 'CANCELLED', `${tag}: pre-aborted signal -> CANCELLED`);
    assert.equal(cluster.calls.length, calls0, `${tag}: invalid/pre-aborted signals made 0 RPC calls`);

    // Signal whose addEventListener throws: returns INVALID_INPUT, detaches listener, and does NOT leak a job slot!
    const throwSig = new AbortController().signal;
    let removedCount = 0;
    Object.defineProperty(throwSig, 'addEventListener', {
      value() { throw new Error('add-trap'); },
    });
    Object.defineProperty(throwSig, 'removeEventListener', {
      value() { removedCount++; },
    });
    assert.equal((await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID, throwSig)).error.code, 'INVALID_INPUT', `${tag}: throwing addEventListener -> INVALID_INPUT`);
    assert.equal(removedCount, 1, `${tag}: throwing addEventListener still invokes removeEventListener detach`);

    // Exact MAX_RPC_READS = 4 concurrency cap -> 5th returns LIMIT_EXCEEDED; releasing unblocks!
    const gateIn = [deferred(), deferred(), deferred(), deferred()];
    const gateOut = deferred();
    let inFlight = 0;
    cluster.handle = async inp => {
      if (inp.method === 'getGenesisHash') {
        const idx = inFlight++;
        if (idx < 4) gateIn[idx].resolve();
        await gateOut.promise;
      }
      return undefined;
    };
    const p4 = Array.from({ length: 4 }, () => reader.validateLive(NETWORK_ID, DEPLOYMENT_ID));
    await Promise.all(gateIn.map(d => d.promise));
    const fifth = await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID);
    assert.equal(fifth.ok === false && fifth.error.code === 'LIMIT_EXCEEDED', true, `${tag}: 5th concurrent read -> LIMIT_EXCEEDED (and prior throwing listener leaked 0 slots)`);
    cluster.handle = null;
    gateOut.resolve();
    const res4 = await Promise.all(p4);
    assert.equal(res4.every(r => r.ok), true, `${tag}: all 4 concurrent reads complete ok`);

    // Mid-flight external abort -> CANCELLED and aborts inner controller signal!
    const midAc = new AbortController();
    const midHold = deferred();
    let innerAbSig = null;
    cluster.handle = async inp => {
      innerAbSig = inp.signal;
      midAc.abort();
      await midHold.promise;
      return COMPILED_GENESIS;
    };
    const midRes = await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID, midAc.signal);
    midHold.resolve();
    assert.equal(midRes.ok === false && midRes.error.code === 'CANCELLED' && innerAbSig?.aborted === true, true, `${tag}: mid-flight external abort -> CANCELLED & aborts inner signal`);

    // Timeout (timeoutMs: 1) -> TIMEOUT and aborts inner controller signal!
    const rTo = new SolanaChainReader({ rpc: cluster.rpc, registry, timeoutMs: 1, now: () => 5_000 });
    try {
      const toHold = deferred();
      let toSig = null;
      cluster.handle = async inp => {
        toSig = inp.signal;
        await toHold.promise;
        return COMPILED_GENESIS;
      };
      const toRes = await rTo.validateLive(NETWORK_ID, DEPLOYMENT_ID);
      toHold.resolve();
      assert.equal(toRes.ok === false && toRes.error.code === 'TIMEOUT' && toSig?.aborted === true, true, `${tag}: timeout -> TIMEOUT & aborts inner signal`);
    } finally {
      rTo.dispose();
    }

    // RPC transport throw -> UNAVAILABLE; provider reply is boxed inside call() so its .then is not looked up again on async return!
    cluster.handle = async () => { throw new Error('rpc-boom'); };
    assert.equal((await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID)).error.code, 'UNAVAILABLE', `${tag}: RPC throw -> UNAVAILABLE`);
    let thenLookups = 0;
    const spyReply = {};
    Object.defineProperty(spyReply, 'then', {
      get() {
        thenLookups++;
        return undefined;
      },
    });
    const rBox = new SolanaChainReader({ rpc: { request: () => spyReply }, registry, timeoutMs: 2_000, now: () => 5_000 });
    try {
      const thenRes = await rBox.validateLive(NETWORK_ID, DEPLOYMENT_ID);
      assert.equal(thenRes.ok === false && thenRes.error.code === 'WRONG_CHAIN' && thenLookups === 1, true, `${tag}: provider reply boxed so async call() does not re-read .then`);
    } finally {
      rBox.dispose();
    }

    // 3. #anchor, #confirm, checkIdentity, block & own/ownArray/readAccount integrity matrix!
    // Leading genesis mismatch -> WRONG_CHAIN; trailing genesis mismatch -> INTEGRITY_FAILURE & floor unchanged!
    cluster.handle = async inp => inp.method === 'getGenesisHash' ? key('wrong-genesis-1') : undefined;
    assert.equal((await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID)).error.code, 'WRONG_CHAIN', `${tag}: leading genesis mismatch -> WRONG_CHAIN`);

    cluster.advance(10); // slot 410 (current floor from res4 is 400)
    let gCalls = 0;
    cluster.handle = async inp => {
      if (inp.method === 'getGenesisHash') return ++gCalls === 1 ? COMPILED_GENESIS : key('wrong-genesis-2');
      return undefined;
    };
    assert.equal((await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID)).error.code, 'INTEGRITY_FAILURE', `${tag}: trailing genesis mismatch in #confirm -> INTEGRITY_FAILURE`);
    // Floor MUST still be 400 (NOT raised to 410): verify minContextSlot on next call is 400!
    cluster.handle = null;
    const callsBeforeFloorCheck = cluster.calls.length;
    const ok410 = await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID);
    assert.equal(
      ok410.ok && Object.isFrozen(ok410.value) && ok410.value.height === '410' &&
        ok410.value.hash === cluster.hashOf(410) && ok410.value.programDataSha256 === PIN,
      true,
      `${tag}: valid validateLive returns frozen SolanaLiveAnchor with exact hash & programDataSha256`,
    );
    const gmaCall = cluster.calls.slice(callsBeforeFloorCheck).find(c => c.method === 'getMultipleAccounts');
    assert.equal(gmaCall.params[1].minContextSlot, 400, `${tag}: failed trailing genesis did not advance floor beyond 400`);

    const acc0 = structuredClone(cluster.world.accounts.get(PROGRAM));
    const acc1 = structuredClone(cluster.world.accounts.get(PROGRAM_DATA));
    const acc2 = structuredClone(cluster.world.accounts.get(CLOCK_SYSVAR_ID));

    // Valid account omitting optional `space` field succeeds at exact slot === floor (410)!
    const { space: _omittedSpace, ...noSpaceAcc0 } = acc0;
    cluster.handle = async inp => inp.method === 'getMultipleAccounts' ? { context: { slot: 410 }, value: [noSpaceAcc0, acc1, acc2] } : undefined;
    assert.equal((await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID)).ok, true, `${tag}: valid account omitting optional space field succeeds`);

    // Floor regression (slot < 410) with otherwise 100% VALID accounts at slot 409 -> INTEGRITY_FAILURE with 0 getBlock calls!
    const callsBeforeFloorReg = cluster.calls.length;
    const valid409 = [acc0, acc1, account(clockBytes(409, CHAIN_TIME), SYSVAR_OWNER_ID)];
    cluster.handle = async inp => inp.method === 'getMultipleAccounts' ? { context: { slot: 409 }, value: valid409 } : undefined;
    assert.equal((await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID)).error.code, 'INTEGRITY_FAILURE', `${tag}: context.slot < floor with valid accounts -> INTEGRITY_FAILURE`);
    assert.equal(cluster.calls.slice(callsBeforeFloorReg).filter(c => c.method === 'getBlock').length, 0, `${tag}: slot < floor fails before getBlock`);

    // getMultipleAccounts structural faults: fn resp, array context, proto-array non-array, extra-prop value array, subclass array, wrong length, getter element, Proxy len-4 short-circuit!
    class SubArr extends Array {}
    const valid3 = [acc0, acc1, acc2];
    const extraProp3 = Object.assign([...valid3], { extra: 1 });
    const sub3 = new SubArr(...valid3);
    const protoArr3 = Object.assign(Object.create(Array.prototype), { 0: acc0, 1: acc1, 2: acc2, length: 3 });
    const getterElem3 = [acc0, acc1];
    Object.defineProperty(getterElem3, '2', { enumerable: true, get() { return acc2; } });
    for (const [label, badGma] of [
      ['fn-resp', Object.assign(() => {}, { context: { slot: 410 }, value: valid3 })],
      ['array-ctx', { context: Object.assign([], { slot: 410 }), value: valid3 }],
      ['non-array-val', { context: { slot: 410 }, value: {} }],
      ['proto-arr-non-array', { context: { slot: 410 }, value: protoArr3 }],
      ['extra-prop-val', { context: { slot: 410 }, value: extraProp3 }],
      ['subarray-val', { context: { slot: 410 }, value: sub3 }],
      ['getter-elem-val', { context: { slot: 410 }, value: getterElem3 }],
      ['short-val', { context: { slot: 410 }, value: [acc0, acc1] }],
      ['non-obj-entry', { context: { slot: 410 }, value: ['bad', acc1, acc2] }],
      ['non-bool-exec', { context: { slot: 410 }, value: [{ ...acc0, executable: 'yes' }, acc1, acc2] }],
      ['bad-data-enc', { context: { slot: 410 }, value: [{ ...acc0, data: [acc0.data[0], 'utf8'] }, acc1, acc2] }],
      ['bad-space', { context: { slot: 410 }, value: [{ ...acc0, space: acc0.space + 1 }, acc1, acc2] }],
      ['getter-space', { context: { slot: 410 }, value: [Object.defineProperty({ ...acc0 }, 'space', { enumerable: true, get() { return acc0.space; } }), acc1, acc2] }],
    ]) {
      cluster.handle = async inp => inp.method === 'getMultipleAccounts' ? badGma : undefined;
      assert.equal((await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID)).error.code, 'INTEGRITY_FAILURE', `${tag}: getMultipleAccounts fault (${label}) -> INTEGRITY_FAILURE`);
    }
    let ownKeysCalls = 0;
    const len4Proxy = new Proxy([acc0, acc1, acc2, acc0], {
      ownKeys(target) {
        ownKeysCalls++;
        return Reflect.ownKeys(target);
      },
    });
    cluster.handle = async inp => inp.method === 'getMultipleAccounts' ? { context: { slot: 410 }, value: len4Proxy } : undefined;
    assert.equal((await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID)).error.code, 'INTEGRITY_FAILURE', `${tag}: length > maximum array refused`);
    assert.equal(ownKeysCalls, 0, `${tag}: length > maximum rejected before Reflect.ownKeys`);

    // checkIdentity faults: non-exec program, wrong program pointer, wrong programData owner/hash/deploySlot > slot, increased & decreased deploySlot, wrong clock slot/negative ts!
    const badPtr = account(programBytes(key('wrong-progdata')), LOADER_V3_ID, { executable: true });
    const badProgDataSlot = account(programDataBytes(411), LOADER_V3_ID);
    const badProgDataChangedDeploy = account(programDataBytes(11), LOADER_V3_ID);
    const badProgDataDecreasedDeploy = account(programDataBytes(9), LOADER_V3_ID);
    const badProgDataBytes = programDataBytes(10);
    badProgDataBytes[50] ^= 0xff;
    const badProgDataHash = account(badProgDataBytes, LOADER_V3_ID);
    const badClockSlot = account(clockBytes(409, CHAIN_TIME), SYSVAR_OWNER_ID);
    const badClockNegTs = account(clockBytes(410, -1), SYSVAR_OWNER_ID);
    for (const [label, vals] of [
      ['program-missing', [null, acc1, acc2]],
      ['program-not-exec', [{ ...acc0, executable: false }, acc1, acc2]],
      ['program-wrong-owner', [{ ...acc0, owner: SYSTEM_PROGRAM_ID }, acc1, acc2]],
      ['program-wrong-ptr', [badPtr, acc1, acc2]],
      ['progdata-deploy-gt-slot', [acc0, badProgDataSlot, acc2]],
      ['progdata-changed-deploy-slot', [acc0, badProgDataChangedDeploy, acc2]],
      ['progdata-decreased-deploy-slot', [acc0, badProgDataDecreasedDeploy, acc2]],
      ['progdata-wrong-sha', [acc0, badProgDataHash, acc2]],
      ['clock-slot-mismatch', [acc0, acc1, badClockSlot]],
      ['clock-neg-ts', [acc0, acc1, badClockNegTs]],
    ]) {
      cluster.handle = async inp => inp.method === 'getMultipleAccounts' ? { context: { slot: 410 }, value: vals } : undefined;
      assert.equal((await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID)).error.code, 'INTEGRITY_FAILURE', `${tag}: checkIdentity fault (${label}) -> INTEGRITY_FAILURE`);
    }
    // Fresh reader (no pinned deploySlot) MUST still reject deploySlot > slot inside checkIdentity before getBlock!
    const rFreshDeploy = new SolanaChainReader({ rpc: cluster.rpc, registry, timeoutMs: 2_000, now: () => 5_000 });
    try {
      const callsBeforeFreshDeploy = cluster.calls.length;
      cluster.handle = async inp => inp.method === 'getMultipleAccounts' ? { context: { slot: 410 }, value: [acc0, badProgDataSlot, acc2] } : undefined;
      assert.equal((await rFreshDeploy.validateLive(NETWORK_ID, DEPLOYMENT_ID)).error.code, 'INTEGRITY_FAILURE', `${tag}: fresh reader rejects deploySlot > slot`);
      assert.equal(cluster.calls.slice(callsBeforeFreshDeploy).filter(c => c.method === 'getBlock').length, 0, `${tag}: deploySlot > slot fails before getBlock`);
    } finally {
      cluster.handle = null;
      rFreshDeploy.dispose();
    }

    // Multi-network & multi-program #deploySlots + #floors domain separation!
    const altProgram2 = key('pbt-alt-program-2');
    const altProgramData2 = base58Encode(findProgramAddress([decodeKey(altProgram2)], decodeKey(LOADER_V3_ID)).address);
    const altProgAcc2 = account(programBytes(altProgramData2), LOADER_V3_ID, { executable: true });
    const multiReg = makeRegistry({
      extraNetworkId: 'solana-localnet-alt',
      extraDeploymentId: 'escrow-v2',
      extraDeploymentAddress: altProgram2,
    });
    const rMultiNet = new SolanaChainReader({ rpc: cluster.rpc, registry: multiReg, timeoutMs: 2_000, now: () => 5_000 });
    try {
      cluster.handle = null;
      assert.equal((await rMultiNet.validateLive(NETWORK_ID, DEPLOYMENT_ID)).ok, true, `${tag}: multi-network reader pins deploySlot=10 & floor=410 for primary network`);
      // Distinct program address on the SAME primary network MUST pin deploySlot independently!
      const altDeploy19 = account(programDataBytes(19), LOADER_V3_ID);
      const altDeploy20 = account(programDataBytes(20), LOADER_V3_ID);
      const altDeploy21 = account(programDataBytes(21), LOADER_V3_ID);
      cluster.handle = async inp => inp.method === 'getMultipleAccounts' ? { context: { slot: 410 }, value: [altProgAcc2, altDeploy20, acc2] } : undefined;
      assert.equal((await rMultiNet.validateLive(NETWORK_ID, 'escrow-v2')).ok, true, `${tag}: same network pins distinct program escrow-v2 at deploySlot=20`);
      cluster.handle = async inp => inp.method === 'getMultipleAccounts' ? { context: { slot: 410 }, value: [altProgAcc2, altDeploy19, acc2] } : undefined;
      assert.equal((await rMultiNet.validateLive(NETWORK_ID, 'escrow-v2')).error.code, 'INTEGRITY_FAILURE', `${tag}: same network rejects decreased deploySlot=19 on escrow-v2`);
      cluster.handle = async inp => inp.method === 'getMultipleAccounts' ? { context: { slot: 410 }, value: [altProgAcc2, altDeploy21, acc2] } : undefined;
      assert.equal((await rMultiNet.validateLive(NETWORK_ID, 'escrow-v2')).error.code, 'INTEGRITY_FAILURE', `${tag}: same network rejects increased deploySlot=21 on escrow-v2`);
      // Distinct network with SAME PROGRAM address MUST pin both #deploySlots (20) AND #floors (300 < primary's 410) independently!
      const callsBeforeAltNet = cluster.calls.length;
      const clock300 = account(clockBytes(300, CHAIN_TIME), SYSVAR_OWNER_ID);
      cluster.handle = async inp => inp.method === 'getMultipleAccounts' ? { context: { slot: 300 }, value: [acc0, altDeploy20, clock300] } : undefined;
      const altNetRes = await rMultiNet.validateLive('solana-localnet-alt', DEPLOYMENT_ID);
      const altNetGma = cluster.calls.slice(callsBeforeAltNet).find(c => c.method === 'getMultipleAccounts');
      assert.equal(altNetRes.ok && altNetRes.value.height === '300' && !('minContextSlot' in altNetGma.params[1]), true, `${tag}: alt network uses independent floor=300 (no minContextSlot) & deploySlot=20`);
      const clock299 = account(clockBytes(299, CHAIN_TIME), SYSVAR_OWNER_ID);
      cluster.handle = async inp => inp.method === 'getMultipleAccounts' ? { context: { slot: 299 }, value: [acc0, altDeploy20, clock299] } : undefined;
      assert.equal((await rMultiNet.validateLive('solana-localnet-alt', DEPLOYMENT_ID)).error.code, 'INTEGRITY_FAILURE', `${tag}: alt network rejects slot=299 < its own floor=300`);
      cluster.handle = async inp => inp.method === 'getMultipleAccounts' ? { context: { slot: 300 }, value: [acc0, altDeploy19, clock300] } : undefined;
      assert.equal((await rMultiNet.validateLive('solana-localnet-alt', DEPLOYMENT_ID)).error.code, 'INTEGRITY_FAILURE', `${tag}: alt network rejects decreased deploySlot=19`);
      cluster.handle = async inp => inp.method === 'getMultipleAccounts' ? { context: { slot: 300 }, value: [acc0, altDeploy21, clock300] } : undefined;
      assert.equal((await rMultiNet.validateLive('solana-localnet-alt', DEPLOYMENT_ID)).error.code, 'INTEGRITY_FAILURE', `${tag}: alt network rejects increased deploySlot=21`);
    } finally {
      cluster.handle = null;
      rMultiNet.dispose();
    }

    // Post-trailing-genesis abort right before #confirm mutates #deploySlots/#floors MUST throw at context.guard() without poisoning state!
    const cluster500 = makeCluster(terms, { slot: 500, deploySlot: 20 });
    const cluster400 = makeCluster(terms, { slot: 400, deploySlot: 10 });
    const trailIn = deferred();
    const trailDef = deferred();
    const guardAc = new AbortController();
    let trailGenesisCount = 0;
    let useAlt400 = false;
    const guardRpc = {
      request(input) {
        if (!useAlt400 && input.method === 'getGenesisHash') {
          trailGenesisCount++;
          if (trailGenesisCount === 2) {
            trailDef.promise.then(async () => {
              await trailDef.promise;
              guardAc.abort();
            });
            trailIn.resolve();
            return trailDef.promise;
          }
        }
        return (useAlt400 ? cluster400 : cluster500).rpc.request(input);
      },
    };
    const rCancelGuard = new SolanaChainReader({ rpc: guardRpc, registry, timeoutMs: 2_000, now: () => 5_000 });
    try {
      const pCancelled = rCancelGuard.validateLive(NETWORK_ID, DEPLOYMENT_ID, guardAc.signal);
      await trailIn.promise;
      trailDef.resolve(COMPILED_GENESIS);
      const resCancelled = await pCancelled;
      assert.equal(resCancelled.ok === false && resCancelled.error.code === 'CANCELLED', true, `${tag}: abort after trailing getGenesisHash returns CANCELLED`);
      await trailDef.promise;
      await trailDef.promise;
      await trailDef.promise;
      useAlt400 = true;
      const resAfterCancel = await rCancelGuard.validateLive(NETWORK_ID, DEPLOYMENT_ID);
      assert.equal(resAfterCancel.ok && resAfterCancel.value.height === '400', true, `${tag}: cancelled #confirm did not poison #deploySlots or #floors`);
    } finally {
      rCancelGuard.dispose();
    }

    // #confirm block faults: null block, height > slot, parent >= slot, 2nd getBlock hash/height/parent mismatch!
    for (const [label, fn] of [
      ['null-block', () => null],
      ['height-gt-slot', () => ({ blockhash: cluster.hashOf(410), blockHeight: 411, parentSlot: 409 })],
      ['parent-eq-slot', () => ({ blockhash: cluster.hashOf(410), blockHeight: 210, parentSlot: 410 })],
    ]) {
      cluster.handle = async inp => inp.method === 'getBlock' ? fn() : undefined;
      assert.equal((await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID)).error.code, 'INTEGRITY_FAILURE', `${tag}: block fault (${label}) -> INTEGRITY_FAILURE`);
    }
    for (const [label, diff] of [
      ['hash-diff', { blockhash: key('other-blockhash') }],
      ['height-diff', { blockHeight: 209 }],
      ['parent-diff', { parentSlot: 408 }],
    ]) {
      let bCount = 0;
      cluster.handle = async inp => {
        if (inp.method === 'getBlock') {
          bCount++;
          const base = { blockhash: cluster.hashOf(410), blockHeight: 210, parentSlot: 409 };
          return bCount === 1 ? base : { ...base, ...diff };
        }
        return undefined;
      };
      assert.equal((await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID)).error.code, 'INTEGRITY_FAILURE', `${tag}: 2nd getBlock disagreement (${label}) -> INTEGRITY_FAILURE`);
    }

    // Overlapping concurrent reads: older Read A completing after newer Read B must NOT regress floor below 420!
    const readAIn = deferred();
    const readAHold = deferred();
    let pausedA = false;
    cluster.handle = async inp => {
      if (inp.method === 'getBlock' && inp.params[0] === 410 && !pausedA) {
        pausedA = true;
        readAIn.resolve();
        await readAHold.promise;
      }
      return undefined;
    };
    const readAP = reader.validateLive(NETWORK_ID, DEPLOYMENT_ID);
    await readAIn.promise;
    cluster.advance(10); // slot 420
    const readB = await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID);
    assert.equal(readB.ok && readB.value.height === '420', true, `${tag}: overlapping Read B completes at slot 420`);
    readAHold.resolve();
    const readA = await readAP;
    assert.equal(readA.ok && readA.value.height === '410', true, `${tag}: overlapping Read A completes at slot 410`);
    cluster.handle = null;
    const callsBeforeC = cluster.calls.length;
    const readC = await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID);
    const gmaC = cluster.calls.slice(callsBeforeC).find(c => c.method === 'getMultipleAccounts');
    assert.equal(readC.ok && gmaC.params[1].minContextSlot === 420, true, `${tag}: older concurrent read did not regress floor below 420`);

    // Exact slot=0 && parent=0 && time=0 genesis-slot boundary accepted, and slot=0 with parent=1 rejected!
    const clusterZero = makeCluster(terms, { slot: 0, deploySlot: 0, time: 0 });
    const readerZero = new SolanaChainReader({ rpc: clusterZero.rpc, registry, timeoutMs: 2_000, now: () => 5_000 });
    try {
      const zRes = await readerZero.validateLive(NETWORK_ID, DEPLOYMENT_ID);
      assert.equal(
        zRes.ok && zRes.value.height === '0' && zRes.value.blockHeight === '0' &&
          zRes.value.timestampSeconds === '0' && zRes.value.hash === clusterZero.hashOf(0) &&
          zRes.value.programDataSha256 === PIN,
        true,
        `${tag}: slot=0 && parent=0 && time=0 boundary accepted with exact hash & programDataSha256`,
      );
      // First read must NOT pass minContextSlot!
      const zGma = clusterZero.calls.find(c => c.method === 'getMultipleAccounts');
      assert.equal('minContextSlot' in zGma.params[1], false, `${tag}: initial read before floor omits minContextSlot`);
      // At slot=0, parentSlot=1 MUST fail!
      clusterZero.handle = async inp => inp.method === 'getBlock' ? { blockhash: clusterZero.hashOf(0), blockHeight: 0, parentSlot: 1 } : undefined;
      assert.equal((await readerZero.validateLive(NETWORK_ID, DEPLOYMENT_ID)).error.code, 'INTEGRITY_FAILURE', `${tag}: slot=0 with parentSlot=1 -> INTEGRITY_FAILURE`);
    } finally {
      readerZero.dispose();
    }

    // dispose() aborts in-flight jobs and refuses subsequent calls (even with invalid signal) as CANCELLED with 0 RPC calls!
    const dispIn = deferred();
    const dispHold = deferred();
    let dispSig = null;
    cluster.handle = async inp => {
      dispSig = inp.signal;
      dispIn.resolve();
      await dispHold.promise;
      return COMPILED_GENESIS;
    };
    const inFlightP = reader.validateLive(NETWORK_ID, DEPLOYMENT_ID);
    await dispIn.promise;
    reader.dispose();
    reader.dispose(); // idempotent!
    assert.equal(dispSig?.aborted, true, `${tag}: dispose() aborts in-flight controller signal`);
    dispHold.resolve();
    assert.equal((await inFlightP).error.code, 'CANCELLED', `${tag}: in-flight job on dispose() -> CANCELLED`);
    const callsAfterDisp = cluster.calls.length;
    assert.equal((await reader.validateLive(NETWORK_ID, DEPLOYMENT_ID, {})).error.code, 'CANCELLED', `${tag}: post-dispose validateLive with invalid signal still -> CANCELLED`);
    assert.equal(cluster.calls.length, callsAfterDisp, `${tag}: post-dispose made 0 RPC calls`);
  } finally {
    reader.dispose();
  }
});

// ============================================================================
// TEST 2: reader.ts Part 2 — read, readValidated, readPayout, classifyEscrow, native/spl custody, shallowAccount & payoutRegressed
// ============================================================================
test('PBT: SolanaChainReader classifyEscrow, native/SPL custody, freeze permits, readPayout, shallowAccount & payoutRegressed invariants', async () => {
  const seed = 0x71a8e002;
  const tag = `seed=0x${seed.toString(16)} tag=solana-reader-custody`;

  const seller = keypair('r2-seller');
  const buyer = keypair('r2-buyer');
  const natTerms = makeTerms('native', { seller: seller.address, buyer: buyer.address });
  const splTerms = makeTerms('spl', { seller: seller.address, buyer: buyer.address });
  const registry = makeRegistry();
  const req = (seq = 1, gen = 0) => ({ generation: gen, requestSequence: seq, signal: new AbortController().signal });

  // 1. Native read: requestCounter guards, classifyEscrow (none, system-prefunded, CONFLICT, field mismatches), nativeCustody (rent-unknown, rent-shortfall, surplus, paidOut), readValidated, readPayout & payoutRegressed!
  const natCluster = makeCluster(natTerms, { absent: true });
  const natReader = new SolanaChainReader({ rpc: natCluster.rpc, registry, timeoutMs: 2_000, now: () => 5_000 });
  try {
    // requestCounter faults (throwing getter, negative, float, string) -> INVALID_INPUT!
    const badGenReq = { requestSequence: 1, signal: new AbortController().signal };
    Object.defineProperty(badGenReq, 'generation', { get() { throw new Error('gen-trap'); } });
    assert.equal((await natReader.read(bindingOf(natTerms), badGenReq, natTerms)).error.code, 'INVALID_INPUT', `${tag}: throwing generation getter -> INVALID_INPUT`);
    assert.equal((await natReader.read(bindingOf(natTerms), req(-1, 0), natTerms)).error.code, 'INVALID_INPUT', `${tag}: negative requestSequence -> INVALID_INPUT`);
    assert.equal((await natReader.read(bindingOf(natTerms), req(1.5, 0), natTerms)).error.code, 'INVALID_INPUT', `${tag}: float requestSequence -> INVALID_INPUT`);

    // Absent escrow -> occupant 'none', payout 'not-applicable', deeply frozen branded snapshot with exact anchor hash & PIN!
    const absentRes = await natReader.read(bindingOf(natTerms), req(1), natTerms);
    assert.equal(
      absentRes.ok && isSolanaEscrowSnapshot(absentRes.value) &&
        Object.isFrozen(absentRes.value) && Object.isFrozen(absentRes.value.observation) &&
        Object.isFrozen(absentRes.value.live) && absentRes.value.occupant === 'none' &&
        absentRes.value.live.hash === natCluster.hashOf(natCluster.slot) &&
        absentRes.value.live.programDataSha256 === PIN &&
        absentRes.value.observation.anchor.hash === natCluster.hashOf(natCluster.slot) &&
        absentRes.value.escrow === null && absentRes.value.custody === null && absentRes.value.payout === 'not-applicable',
      true,
      `${tag}: absent native escrow read ok, exact hash/PIN & deeply frozen`,
    );
    assert.equal(isSolanaEscrowSnapshot({ ...absentRes.value }), false, `${tag}: cloned snapshot not branded`);
    assert.equal(isSolanaEscrowSnapshot(null), false, `${tag}: null not branded`);

    // Invalid reader clock (now: () => -1) -> INVALID_INPUT!
    const rNegNow = new SolanaChainReader({ rpc: natCluster.rpc, registry, timeoutMs: 2_000, now: () => -1 });
    try {
      assert.equal((await rNegNow.read(bindingOf(natTerms), req(1), natTerms)).error.code, 'INVALID_INPUT', `${tag}: negative reader now() -> INVALID_INPUT`);
    } finally {
      rNegNow.dispose();
    }

    // readValidated returns ChainObservation directly and propagates errors!
    const valOk = await natReader.readValidated(bindingOf(natTerms), req(2), natTerms);
    assert.equal(valOk.ok && valOk.value.state === 'absent' && valOk.value.finality === 'finalized', true, `${tag}: readValidated ok`);
    natCluster.handle = async inp => inp.method === 'getGenesisHash' ? key('bad-g') : undefined;
    assert.equal((await natReader.readValidated(bindingOf(natTerms), req(3), natTerms)).error.code, 'WRONG_CHAIN', `${tag}: readValidated propagates error`);
    natCluster.handle = null;

    // Pre-init system-prefunded donation (0-byte non-executable SystemProgram account) -> occupant 'system-prefunded', escrow null; executable 0-byte SystemProgram -> INTEGRITY_FAILURE!
    natCluster.world.accounts.set(natCluster.escrow.address, account(new Uint8Array(0), SYSTEM_PROGRAM_ID, { lamports: 50_000 }));
    const sysPre = await natReader.read(bindingOf(natTerms), req(4), natTerms);
    assert.equal(sysPre.ok && sysPre.value.occupant === 'system-prefunded' && sysPre.value.escrow === null, true, `${tag}: system-prefunded occupant classified`);
    natCluster.world.accounts.set(natCluster.escrow.address, account(new Uint8Array(0), SYSTEM_PROGRAM_ID, { executable: true, lamports: 50_000 }));
    assert.equal((await natReader.read(bindingOf(natTerms), req(4), natTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: executable 0-byte SystemProgram escrow -> INTEGRITY_FAILURE`);

    // classifyEscrow faults: wrong owner, executable, non-boolean executable=0, wrong length, wrong seller/nonce/bump, CONFLICT (same seat different termsHash), buyer/assetKind/amount/deadline mismatch!
    const amountNum = Number(natTerms.amountBaseUnits);
    const putEsc = (data, opts = {}) => {
      natCluster.world.accounts.set(natCluster.escrow.address, account(data, opts.owner ?? PROGRAM, {
        executable: opts.executable ?? false,
        lamports: opts.lamports ?? amountNum + RENT_MIN,
      }));
    };
    putEsc(escrowBytes(natTerms), { owner: SYSTEM_PROGRAM_ID });
    assert.equal((await natReader.read(bindingOf(natTerms), req(5), natTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: escrow wrong owner -> INTEGRITY_FAILURE`);
    putEsc(escrowBytes(natTerms), { executable: true });
    assert.equal((await natReader.read(bindingOf(natTerms), req(6), natTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: executable escrow -> INTEGRITY_FAILURE`);
    natCluster.world.accounts.set(natCluster.escrow.address, {
      ...account(escrowBytes(natTerms), PROGRAM, { lamports: amountNum + RENT_MIN }),
      executable: 0,
    });
    assert.equal((await natReader.read(bindingOf(natTerms), req(6), natTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: non-boolean executable=0 escrow -> INTEGRITY_FAILURE`);
    putEsc(new Uint8Array(221));
    assert.equal((await natReader.read(bindingOf(natTerms), req(7), natTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: 221-byte escrow -> INTEGRITY_FAILURE`);
    putEsc(escrowBytes(natTerms, { seller: key('other-seller') }));
    assert.equal((await natReader.read(bindingOf(natTerms), req(8), natTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: escrow wrong seller -> INTEGRITY_FAILURE`);
    putEsc(escrowBytes(natTerms, { sellerNonce: 'e'.repeat(64) }));
    assert.equal((await natReader.read(bindingOf(natTerms), req(8), natTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: escrow wrong sellerNonce -> INTEGRITY_FAILURE`);
    putEsc(escrowBytes(natTerms, { escrowBump: (natCluster.escrow.bump + 1) & 0xff }));
    assert.equal((await natReader.read(bindingOf(natTerms), req(9), natTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: escrow wrong bump -> INTEGRITY_FAILURE`);
    // Same seller + sellerNonce + bump, different termsHash -> CONFLICT!
    putEsc(escrowBytes(natTerms, { termsHash: 'f'.repeat(64) }));
    assert.equal((await natReader.read(bindingOf(natTerms), req(10), natTerms)).error.code, 'CONFLICT', `${tag}: PDA consumed by different termsHash -> CONFLICT`);
    for (const [label, mut] of [
      ['buyer', { buyer: key('wrong-buyer') }],
      ['assetKind', { kind: 2, mint: MINT, tokenProgram: SPL_PROGRAM_ID, vaultBump: 0 }],
      ['amount', { amount: String(amountNum + 1) }],
      ['deadline', { deadline: String(Number(natTerms.escrowExpirySeconds) + 1) }],
    ]) {
      putEsc(escrowBytes(natTerms, mut));
      assert.equal((await natReader.read(bindingOf(natTerms), req(11), natTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: escrow ${label} mismatch -> INTEGRITY_FAILURE`);
    }

    // nativeCustody: unpaid lamports <= principal (=== and <) -> INTEGRITY_FAILURE!
    putEsc(escrowBytes(natTerms, { state: 0, paid: 0 }), { lamports: amountNum });
    assert.equal((await natReader.read(bindingOf(natTerms), req(12), natTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: unpaid lamports === principal -> INTEGRITY_FAILURE`);
    putEsc(escrowBytes(natTerms, { state: 0, paid: 0 }), { lamports: amountNum - 1 });
    assert.equal((await natReader.read(bindingOf(natTerms), req(13), natTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: unpaid lamports < principal -> INTEGRITY_FAILURE`);

    // nativeCustody: rent-shortfall (unpaid -> blocked, surplus '0') vs paidOut (shortfall NOT reported!) vs surplus!
    natCluster.setEscrow({ state: 1, paid: 0 }, amountNum + RENT_MIN - 250);
    const shortRes = await natReader.read(bindingOf(natTerms), req(14), natTerms);
    assert.equal(
      shortRes.ok && shortRes.value.payout === 'pending' && shortRes.value.custody.surplus === '0' &&
        shortRes.value.custody.payoutBlockedBy.length === 1 && shortRes.value.custody.payoutBlockedBy[0] === 'rent-shortfall',
      true,
      `${tag}: native rent-shortfall reported while unpaid with surplus=0`,
    );

    // Unknown rent threshold (3.0 f64 LE -> '0000000000000840') -> rent-unknown reported even when paidOut!
    natCluster.world.accounts.set(RENT_SYSVAR_ID, account(rentBytes(6960, '0000000000000840'), SYSVAR_OWNER_ID));
    natCluster.setEscrow({ state: 1, paid: 1 }, RENT_MIN - 100);
    const unkRentPaid = await natReader.read(bindingOf(natTerms), req(15), natTerms);
    assert.equal(
      unkRentPaid.ok && unkRentPaid.value.payout === 'complete' && unkRentPaid.value.custody.rentExemptMinimum === null &&
        unkRentPaid.value.custody.surplus === null && unkRentPaid.value.custody.payoutBlockedBy.includes('rent-unknown') &&
        !unkRentPaid.value.custody.payoutBlockedBy.includes('rent-shortfall'),
      true,
      `${tag}: unknown rent reported even when paidOut, rent-shortfall not reported`,
    );
    // Restore standard rent; paidOut with lamports < RENT_MIN has payoutBlockedBy = []!
    natCluster.world.accounts.set(RENT_SYSVAR_ID, account(rentBytes(), SYSVAR_OWNER_ID));
    const paidShort = await natReader.read(bindingOf(natTerms), req(16), natTerms);
    assert.equal(paidShort.ok && paidShort.value.custody.principalHeld === '0' && paidShort.value.custody.payoutBlockedBy.length === 0, true, `${tag}: paidOut native escrow clears rent-shortfall`);

    // Surplus calculation when unpaid lamports = principal + RENT_MIN + 777 & deepFreeze on custody!
    natCluster.setEscrow({ state: 1, paid: 0 }, amountNum + RENT_MIN + 777);
    const surpRes = await natReader.read(bindingOf(natTerms), req(17), natTerms);
    assert.equal(
      surpRes.ok && Object.isFrozen(surpRes.value) && Object.isFrozen(surpRes.value.custody) &&
        Object.isFrozen(surpRes.value.custody.payoutBlockedBy) && surpRes.value.custody.surplus === '777' &&
        surpRes.value.custody.payoutBlockedBy.length === 0,
      true,
      `${tag}: native surplus computed exactly & custody deeply frozen`,
    );

    // readPayout (native): released unpaid -> pending===buyer; refunded unpaid -> pending===seller; paidOut -> all null; shallowAccount validation & lamports clamping (1e21 -> MAX_SAFE_INTEGER)!
    natCluster.world.accounts.set(buyer.address, account(new Uint8Array(1), SYSTEM_PROGRAM_ID, { lamports: 1e21 })); // 1 byte -> '==' padding; 1e21 ('1e+21') MUST be clamped to MAX_SAFE_INTEGER!
    natCluster.world.accounts.set(seller.address, account(new Uint8Array(2), SYSTEM_PROGRAM_ID, { lamports: 500_000 })); // 2 bytes -> '=' padding!
    const rpRel = await natReader.readPayout(bindingOf(natTerms), req(18), natTerms);
    assert.equal(
      rpRel.ok && Object.isFrozen(rpRel.value) && Object.isFrozen(rpRel.value.snapshot) &&
        Object.isFrozen(rpRel.value.buyer) && Object.isFrozen(rpRel.value.seller) &&
        isSolanaEscrowSnapshot(rpRel.value.snapshot) && rpRel.value.pending === rpRel.value.buyer &&
        rpRel.value.buyer !== null && rpRel.value.seller !== null,
      true,
      `${tag}: native readPayout released sets pending===buyer, clamps 1e21 & deeply freezes result`,
    );

    natCluster.setEscrow({ state: 2, paid: 0 });
    const rpRef = await natReader.readPayout(bindingOf(natTerms), req(19), natTerms);
    assert.equal(rpRef.ok && rpRef.value.pending === rpRef.value.seller && rpRef.value.pending !== rpRef.value.buyer, true, `${tag}: native readPayout refunded sets pending===seller`);

    natCluster.setEscrow({ state: 0, paid: 0 });
    const rpFund = await natReader.readPayout(bindingOf(natTerms), req(20), natTerms);
    assert.equal(
      rpFund.ok && rpFund.value.snapshot.payout === 'not-applicable' && rpFund.value.pending === null &&
        rpFund.value.buyer !== null && rpFund.value.seller !== null,
      true,
      `${tag}: native readPayout funded has payout=not-applicable & pending=null`,
    );

    // shallowAccount boundary accepts: lamports === 0 and exact MAX_ACCOUNT_BYTES (10 MiB)!
    natCluster.world.accounts.set(buyer.address, account(new Uint8Array(0), SYSTEM_PROGRAM_ID, { lamports: 0 }));
    assert.equal((await natReader.readPayout(bindingOf(natTerms), req(20), natTerms)).ok, true, `${tag}: shallowAccount accepts lamports === 0`);
    natCluster.world.accounts.set(buyer.address, {
      ...account(new Uint8Array(0), SYSTEM_PROGRAM_ID),
      data: [`${'A'.repeat(13_981_014)}==`, 'base64'],
      space: 10 * 1024 * 1024,
    });
    assert.equal((await natReader.readPayout(bindingOf(natTerms), req(20), natTerms)).ok, true, `${tag}: shallowAccount accepts exact MAX_ACCOUNT_BYTES (10 MiB)`);

    // shallowAccount refusal matrix on buyer wallet!
    for (const [label, badAcc] of [
      ['non-obj', 'bad'],
      ['non-bool-exec', { ...account(new Uint8Array(0), SYSTEM_PROGRAM_ID), executable: 0 }],
      ['neg-lamports', { ...account(new Uint8Array(0), SYSTEM_PROGRAM_ID), lamports: -1 }],
      ['float-lamports', { ...account(new Uint8Array(0), SYSTEM_PROGRAM_ID), lamports: 1.5 }],
      ['bad-enc', { ...account(new Uint8Array(0), SYSTEM_PROGRAM_ID), data: ['', 'utf8'], space: 0 }],
      ['short-data', { ...account(new Uint8Array(0), SYSTEM_PROGRAM_ID), data: [''], space: 0 }],
      ['non-str-data', { ...account(new Uint8Array(0), SYSTEM_PROGRAM_ID), data: [123, 'base64'], space: 0 }],
      ['space-over-10m-matching-b64', { ...account(new Uint8Array(0), SYSTEM_PROGRAM_ID), data: [`${'A'.repeat(13_981_015)}=`, 'base64'], space: 10 * 1024 * 1024 + 1 }],
      ['bad-b64-mod4', { ...account(new Uint8Array(0), SYSTEM_PROGRAM_ID), data: ['abc', 'base64'], space: 2 }],
      ['space-b64-mismatch', { ...account(new Uint8Array(3), SYSTEM_PROGRAM_ID), space: 2 }],
    ]) {
      natCluster.world.accounts.set(buyer.address, badAcc);
      assert.equal((await natReader.readPayout(bindingOf(natTerms), req(21), natTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: shallowAccount fault (${label}) -> INTEGRITY_FAILURE`);
    }
    natCluster.world.accounts.delete(buyer.address); // null recipient account -> ok!
    natCluster.setEscrow({ state: 2, paid: 1 });
    const rpPaid = await natReader.readPayout(bindingOf(natTerms), req(22), natTerms);
    assert.equal(rpPaid.ok && rpPaid.value.buyer === null && rpPaid.value.seller === null && rpPaid.value.pending === null, true, `${tag}: readPayout paidOut returns all null plans`);

    // On paidOut readPayout (where payoutPlans skips accounts[5..6]), #anchor MUST still reject truncated value array (5 vs 7) and getter at unread index 5!
    natCluster.handle = async inp => {
      if (inp.method !== 'getMultipleAccounts') return undefined;
      const full = inp.params[0].map(a => natCluster.world.accounts.has(a) ? structuredClone(natCluster.world.accounts.get(a)) : null);
      return { context: { slot: natCluster.world.slot }, value: full.slice(0, 5) };
    };
    assert.equal((await natReader.readPayout(bindingOf(natTerms), req(22), natTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: paidOut readPayout rejects truncated accounts array (5 vs 7)`);

    let idx5GetterHits = 0;
    natCluster.handle = async inp => {
      if (inp.method !== 'getMultipleAccounts') return undefined;
      const full = inp.params[0].map(a => natCluster.world.accounts.has(a) ? structuredClone(natCluster.world.accounts.get(a)) : null);
      Object.defineProperty(full, '5', { enumerable: true, configurable: true, get() { idx5GetterHits++; return null; } });
      return { context: { slot: natCluster.world.slot }, value: full };
    };
    assert.equal((await natReader.readPayout(bindingOf(natTerms), req(22), natTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: paidOut readPayout rejects getter at unread index 5`);
    assert.equal(idx5GetterHits, 0, `${tag}: unread index 5 getter never invoked`);
    natCluster.handle = null;

    // payoutRegressed exact matrix!
    natCluster.advance(5);
    const snapLaterUnpaid = (await natReader.read(bindingOf(natTerms), req(23), natTerms)).value; // paidOut=true at slot+5
    natCluster.setEscrow({ state: 2, paid: 0 });
    natCluster.advance(1);
    const snapUnpaidAfterPaid = (await natReader.read(bindingOf(natTerms), req(24), natTerms)).value;
    assert.equal(payoutRegressed(snapLaterUnpaid, rpPaid.value.snapshot), true, `${tag}: payoutRegressed true when height regresses`);
    assert.equal(payoutRegressed(snapLaterUnpaid, snapUnpaidAfterPaid), true, `${tag}: payoutRegressed true when paidOut flips true -> false`);
    assert.equal(payoutRegressed(rpPaid.value.snapshot, snapLaterUnpaid), false, `${tag}: payoutRegressed false when height advances & paidOut stays true`);
    assert.equal(payoutRegressed(surpRes.value, surpRes.value), false, `${tag}: payoutRegressed false at same height unpaid -> unpaid`);
  } finally {
    natReader.dispose();
  }

  // 2. SPL read & readPayout: decimals mismatch, freezeAuthority pre-funding policy vs existing escrow exit, vault absent/system-empty/corrupt/frozen/paidOut, canonical ATA decode!
  const splCluster = makeCluster(splTerms, { absent: true, mintOptions: { decimals: 6, freezeAuthority: FREEZE_AUTH } });
  let splReaderNoPermit = null;
  let splReaderPermitted = null;
  try {
    splReaderNoPermit = new SolanaChainReader({ rpc: splCluster.rpc, registry, timeoutMs: 2_000, now: () => 5_000 });
    splReaderPermitted = new SolanaChainReader({
      rpc: splCluster.rpc,
      registry,
      timeoutMs: 2_000,
      now: () => 5_000,
      freezeAuthorityPermits: [{ mint: MINT, freezeAuthority: FREEZE_AUTH }],
    });
    // Absent escrow + mint with unpermitted freezeAuthority -> UNSUPPORTED_PROVIDER without permit, OK with exact permit!
    assert.equal((await splReaderNoPermit.read(bindingOf(splTerms), req(1), splTerms)).error.code, 'UNSUPPORTED_PROVIDER', `${tag}: absent SPL mint freezeAuthority without permit -> UNSUPPORTED_PROVIDER`);
    const permittedAbsent = await splReaderPermitted.read(bindingOf(splTerms), req(1), splTerms);
    assert.equal(permittedAbsent.ok && permittedAbsent.value.mint.freezeAuthority === FREEZE_AUTH && permittedAbsent.value.custody === null, true, `${tag}: absent SPL mint freezeAuthority with exact permit succeeds`);

    // Absent escrow + system-empty vault ok; SPL-owned pre-existing vault -> INTEGRITY_FAILURE!
    splCluster.world.accounts.set(splCluster.vault, account(new Uint8Array(0), SYSTEM_PROGRAM_ID));
    assert.equal((await splReaderPermitted.read(bindingOf(splTerms), req(2), splTerms)).ok, true, `${tag}: absent SPL escrow allows system-empty vault PDA`);
    splCluster.world.accounts.set(splCluster.vault, account(tokenBytes({ owner: splCluster.escrow.address, amount: 0 }), SPL_PROGRAM_ID));
    assert.equal((await splReaderPermitted.read(bindingOf(splTerms), req(3), splTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: absent SPL escrow rejects occupied non-system vault`);
    splCluster.world.accounts.delete(splCluster.vault); // restore clean absent vault before testing mint decimals mismatch!

    // Mint decimals mismatch -> INTEGRITY_FAILURE (with clean absent vault so ONLY mint.decimals check fires)!
    splCluster.world.accounts.set(MINT, account(mintBytes({ decimals: 9 }), SPL_PROGRAM_ID));
    assert.equal((await splReaderPermitted.read(bindingOf(splTerms), req(4), splTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: SPL mint decimals mismatch -> INTEGRITY_FAILURE`);
    splCluster.world.accounts.set(MINT, account(mintBytes({ decimals: 6, freezeAuthority: FREEZE_AUTH }), SPL_PROGRAM_ID));

    // Existing funded SPL escrow with freezeAuthority SUCCEEDS even on splReaderNoPermit (exits remain available)!
    splCluster.setEscrow({ state: 1, paid: 0, vaultFrozen: true, vaultAmount: Number(splTerms.amountBaseUnits) + 50 });
    const frozenRes = await splReaderNoPermit.read(bindingOf(splTerms), req(5), splTerms);
    assert.equal(
      frozenRes.ok && frozenRes.value.custody.kind === 'spl' && frozenRes.value.custody.vaultFrozen === true &&
        frozenRes.value.custody.surplus === '50' && frozenRes.value.custody.payoutBlockedBy[0] === 'vault-frozen',
      true,
      `${tag}: existing frozen SPL escrow allowed without permit & reports vault-frozen blocker`,
    );

    // PaidOut frozen SPL escrow clears payoutBlockedBy!
    splCluster.setEscrow({ state: 1, paid: 1, vaultFrozen: true, vaultAmount: 50 });
    const paidFrozen = await splReaderNoPermit.read(bindingOf(splTerms), req(6), splTerms);
    assert.equal(paidFrozen.ok && paidFrozen.value.custody.payoutBlockedBy.length === 0 && paidFrozen.value.custody.surplus === '50', true, `${tag}: paidOut frozen SPL escrow clears vault-frozen blocker`);

    // SPL escrow mint mismatch (with vault ALSO matching otherMint so ONLY classifyEscrow escrow.mint !== terms.mint fires)!
    const otherMint = key('other-escrow-mint');
    splCluster.setEscrow({ state: 0, paid: 0, mint: otherMint });
    splCluster.world.accounts.set(splCluster.vault, account(tokenBytes({ mint: otherMint, owner: splCluster.escrow.address, amount: Number(splTerms.amountBaseUnits) }), SPL_PROGRAM_ID));
    assert.equal((await splReaderNoPermit.read(bindingOf(splTerms), req(6), splTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: SPL escrow wrong mint (even with matching vault mint) -> INTEGRITY_FAILURE`);

    // SPL vault integrity faults: missing vault, wrong mint, wrong owner, underfunded vault, wrong vaultBump!
    splCluster.setEscrow({ state: 0, paid: 0 });
    splCluster.world.accounts.delete(splCluster.vault);
    assert.equal((await splReaderNoPermit.read(bindingOf(splTerms), req(7), splTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: SPL missing vault -> INTEGRITY_FAILURE`);
    splCluster.world.accounts.set(splCluster.vault, account(tokenBytes({ mint: key('other-mint'), owner: splCluster.escrow.address, amount: Number(splTerms.amountBaseUnits) }), SPL_PROGRAM_ID));
    assert.equal((await splReaderNoPermit.read(bindingOf(splTerms), req(8), splTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: SPL vault wrong mint -> INTEGRITY_FAILURE`);
    splCluster.world.accounts.set(splCluster.vault, account(tokenBytes({ owner: seller.address, amount: Number(splTerms.amountBaseUnits) }), SPL_PROGRAM_ID));
    assert.equal((await splReaderNoPermit.read(bindingOf(splTerms), req(9), splTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: SPL vault wrong owner -> INTEGRITY_FAILURE`);
    splCluster.world.accounts.set(splCluster.vault, account(tokenBytes({ owner: splCluster.escrow.address, amount: Number(splTerms.amountBaseUnits) - 1 }), SPL_PROGRAM_ID));
    assert.equal((await splReaderNoPermit.read(bindingOf(splTerms), req(10), splTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: SPL vault underfunded -> INTEGRITY_FAILURE`);
    splCluster.setEscrow({ state: 0, paid: 0, vaultBump: (vaultPda(splCluster.escrow.address).bump + 1) & 0xff });
    assert.equal((await splReaderNoPermit.read(bindingOf(splTerms), req(11), splTerms)).error.code, 'INTEGRITY_FAILURE', `${tag}: SPL escrow wrong vaultBump -> INTEGRITY_FAILURE`);

    // SPL readPayout with buyer ATA present (165-byte SPL token account) & seller ATA absent; unknown rent -> rentLamports === null; executable 165-byte SPL seller ATA skips decodeBase64!
    splCluster.setEscrow({ state: 1, paid: 0 });
    const buyerAta = associatedTokenAddress(buyer.address, MINT).address;
    const sellerAta = associatedTokenAddress(seller.address, MINT).address;
    splCluster.world.accounts.set(buyerAta, account(tokenBytes({ owner: buyer.address, amount: 0 }), SPL_PROGRAM_ID));
    const splRp = await splReaderNoPermit.readPayout(bindingOf(splTerms), req(12), splTerms);
    assert.equal(
      splRp.ok && splRp.value.pending === splRp.value.buyer && splRp.value.buyer.kind === 'ready' &&
        splRp.value.buyer.destination === buyerAta && splRp.value.seller.kind === 'create-ata-idempotent' &&
        typeof splRp.value.seller.rentLamports === 'string',
      true,
      `${tag}: SPL readPayout classifies existing buyer ATA & missing seller ATA with rentLamports`,
    );

    // Unknown Rent sysvar threshold -> SPL seller create-ata-idempotent reports rentLamports === null!
    splCluster.world.accounts.set(RENT_SYSVAR_ID, account(rentBytes(6960, '0000000000000840'), SYSVAR_OWNER_ID));
    const splRpUnkRent = await splReaderNoPermit.readPayout(bindingOf(splTerms), req(13), splTerms);
    assert.equal(
      splRpUnkRent.ok && splRpUnkRent.value.seller.kind === 'create-ata-idempotent' && splRpUnkRent.value.seller.rentLamports === null,
      true,
      `${tag}: SPL readPayout unknown rent threshold sets seller.rentLamports === null`,
    );
    splCluster.world.accounts.set(RENT_SYSVAR_ID, account(rentBytes(), SYSVAR_OWNER_ID));

    // Executable 165-byte SPL-owned seller ATA with non-base64 payload MUST NOT invoke decodeBase64 (classified blocked destination-not-spl-token)!
    splCluster.world.accounts.set(sellerAta, {
      ...account(new Uint8Array(165), SPL_PROGRAM_ID, { executable: true }),
      data: ['!'.repeat(220), 'base64'],
      space: 165,
    });
    const splRpExecAta = await splReaderNoPermit.readPayout(bindingOf(splTerms), req(14), splTerms);
    assert.equal(
      splRpExecAta.ok && splRpExecAta.value.seller.kind === 'blocked' && splRpExecAta.value.seller.reason === 'destination-not-spl-token',
      true,
      `${tag}: executable 165-byte SPL seller ATA skips decodeBase64 and reports destination-not-spl-token`,
    );
  } finally {
    splReaderNoPermit?.dispose();
    splReaderPermitted?.dispose();
  }
});

// ============================================================================
// TEST 3: plan.ts Complete Matrix — readTrustedSnapshot, parseMargins, plan*, compilePlan & verifyPlanMessage
// ============================================================================
test('PBT: plan.ts readTrustedSnapshot, parseMargins, planFund/Release/Refund/Payout, compilePlan & verifyPlanMessage invariants', async () => {
  const seed = 0x71a8e003;
  const tag = `seed=0x${seed.toString(16)} tag=solana-plan`;

  const seller = keypair('p-seller');
  const buyer = keypair('p-buyer');
  const registry = makeRegistry({ extraDeploymentId: 'escrow-v1-alt', extraNetworkId: 'solana-localnet-alt' });
  const natTerms = makeTerms('native', { seller: seller.address, buyer: buyer.address });
  const splTerms = makeTerms('spl', { seller: seller.address, buyer: buyer.address });
  const natTrade = bindSolanaTrade(registry, bindingOf(natTerms), natTerms).value;
  const splTrade = bindSolanaTrade(registry, bindingOf(splTerms), splTerms).value;
  const req = (seq = 1) => ({ generation: 0, requestSequence: seq, signal: new AbortController().signal });

  // 1. roleKey & parseMargins strict matrix!
  assert.equal(roleKey(natTrade, 'seller'), seller.address, `${tag}: roleKey seller`);
  assert.equal(roleKey(natTrade, 'buyer'), buyer.address, `${tag}: roleKey buyer`);
  await expectSolanaFailure(() => roleKey(natTrade, 'arbiter'), 'INVALID_INPUT', `${tag}: roleKey invalid -> INVALID_INPUT`);

  const okMargins = parseMargins({ submitMarginSeconds: '60', releaseMarginSeconds: '300' });
  assert.equal(Object.isFrozen(okMargins) && okMargins.submitMarginSeconds === '60' && okMargins.releaseMarginSeconds === '300', true, `${tag}: parseMargins frozen exact`);
  const getterMargins = { submitMarginSeconds: '60' };
  Object.defineProperty(getterMargins, 'releaseMarginSeconds', { enumerable: true, get() { return '300'; } });
  for (const [label, bad] of [
    ['null', null],
    ['array', ['60', '300']],
    ['1-key', { submitMarginSeconds: '60' }],
    ['3-keys', { submitMarginSeconds: '60', releaseMarginSeconds: '300', extra: '1' }],
    ['getter', getterMargins],
    ['negative', { submitMarginSeconds: '-1', releaseMarginSeconds: '300' }],
    ['leading-zero', { submitMarginSeconds: '01', releaseMarginSeconds: '300' }],
    ['over-u64', { submitMarginSeconds: '18446744073709551616', releaseMarginSeconds: '300' }],
  ]) {
    await expectSolanaFailure(() => parseMargins(bad), 'INVALID_INPUT', `${tag}: parseMargins bad (${label}) -> INVALID_INPUT`);
  }

  // 2. readTrustedSnapshot prototype enforcement & checkedSnapshot cross-trade/untrusted refusals!
  const natCluster = makeCluster(natTerms, { absent: true });
  const natReader = new SolanaChainReader({ rpc: natCluster.rpc, registry, timeoutMs: 2_000, now: () => 5_000 });
  try {
    assert.equal((await readTrustedSnapshot(natReader, { ...natTrade }, req(1))).error.code, 'INVALID_INPUT', `${tag}: readTrustedSnapshot refuses unbranded trade`);
    const fakeReader = { async read() { return { ok: true, value: {} }; } };
    assert.equal((await readTrustedSnapshot(fakeReader, natTrade, req(2))).error.code, 'INVALID_INPUT', `${tag}: readTrustedSnapshot refuses look-alike reader`);

    // Raw reader.read() snapshot is NOT trusted by planFund!
    const rawSnap = (await natReader.read(natTrade.binding, req(3), natTrade.terms)).value;
    assert.equal(isTrustedSnapshot(rawSnap), false, `${tag}: raw reader.read snapshot not trusted`);
    assert.equal(isTrustedSnapshot(null), false, `${tag}: null not trusted`);
    assert.equal(planFund(natTrade, rawSnap, 'seller', MARGINS).error.code, 'INVALID_INPUT', `${tag}: planFund refuses untrusted raw snapshot`);

    // Own shadowing `read` property on real reader instance is ignored (prototype runs)!
    let shadowCalled = false;
    Object.defineProperty(natReader, 'read', {
      configurable: true,
      value: async () => { shadowCalled = true; return { ok: true, value: {} }; },
    });
    const trustAbsent = await readTrustedSnapshot(natReader, natTrade, req(4));
    delete natReader.read;
    assert.equal(trustAbsent.ok && isTrustedSnapshot(trustAbsent.value) && shadowCalled === false, true, `${tag}: readTrustedSnapshot invokes prototype.read, not own shadow`);

    // Cross-trade trusted snapshot (alt deploymentId, alt networkId, other tradeId) refused INVALID_INPUT!
    const altDepTrade = bindSolanaTrade(registry, bindingOf(natTerms, { deploymentId: 'escrow-v1-alt' }), natTerms).value;
    const altNetTrade = bindSolanaTrade(registry, bindingOf(natTerms, { networkId: 'solana-localnet-alt' }), natTerms).value;
    const otherTerms = makeTerms('native', { seller: seller.address, buyer: buyer.address, orderId: shaHex(ENC.encode('other-order')) });
    const otherTrade = bindSolanaTrade(registry, bindingOf(otherTerms), otherTerms).value;
    assert.equal(planFund(altDepTrade, trustAbsent.value, 'seller', MARGINS).error.code, 'INVALID_INPUT', `${tag}: checkedSnapshot refuses different deploymentId`);
    assert.equal(planFund(altNetTrade, trustAbsent.value, 'seller', MARGINS).error.code, 'INVALID_INPUT', `${tag}: checkedSnapshot refuses different networkId`);
    assert.equal(planFund(otherTrade, trustAbsent.value, 'seller', MARGINS).error.code, 'INVALID_INPUT', `${tag}: checkedSnapshot refuses different tradeId`);
    assert.equal(planFund({ ...natTrade }, trustAbsent.value, 'seller', MARGINS).error.code, 'INVALID_INPUT', `${tag}: checkedSnapshot refuses unbranded trade`);
    assert.equal(planFund({ ...natTrade }, trustAbsent.value, 'buyer', MARGINS).error.code, 'INVALID_INPUT', `${tag}: checkedSnapshot refuses unbranded trade before payer UNAUTHORIZED`);

    // 3. planFund matrix: buyer UNAUTHORIZED, system-prefunded ALLOWED, D4 non-core capabilitiesHash UNSUPPORTED_PROVIDER, EXPIRED window, CONFLICT when funded!
    assert.equal(planFund(natTrade, trustAbsent.value, 'buyer', MARGINS).error.code, 'UNAUTHORIZED', `${tag}: planFund buyer -> UNAUTHORIZED`);
    const fundPlanRes = planFund(natTrade, trustAbsent.value, 'seller', MARGINS);
    assert.equal(
      fundPlanRes.ok && isSolanaMessagePlan(fundPlanRes.value) && Object.isFrozen(fundPlanRes.value) &&
        Object.isFrozen(fundPlanRes.value.shape) && Object.isFrozen(fundPlanRes.value.instructions) &&
        fundPlanRes.value.instructions.length === 1 && fundPlanRes.value.shape.sellerTokenAccount === null,
      true,
      `${tag}: native planFund ok & frozen`,
    );
    assert.equal(isSolanaMessagePlan({ ...fundPlanRes.value }), false, `${tag}: cloned plan not branded`);
    assert.equal(isSolanaMessagePlan(null), false, `${tag}: null plan not branded`);

    // System-prefunded donation STILL allows planFund!
    natCluster.world.accounts.set(natCluster.escrow.address, account(new Uint8Array(0), SYSTEM_PROGRAM_ID, { lamports: 1_000 }));
    const sysSnap = (await readTrustedSnapshot(natReader, natTrade, req(5))).value;
    assert.equal(planFund(natTrade, sysSnap, 'seller', MARGINS).ok, true, `${tag}: planFund allows system-prefunded PDA`);
    natCluster.world.accounts.delete(natCluster.escrow.address);

    // D4 non-core capabilitiesHash refused UNSUPPORTED_PROVIDER on planFund!
    const nonCoreTerms = makeTerms('native', {
      seller: seller.address,
      buyer: buyer.address,
      capabilitiesHash: shaHex(new Uint8Array([1, 2, 3])),
    });
    const nonCoreTrade = bindSolanaTrade(registry, bindingOf(nonCoreTerms), nonCoreTerms).value;
    const ncCluster = makeCluster(nonCoreTerms, { absent: true });
    const ncReader = new SolanaChainReader({ rpc: ncCluster.rpc, registry, timeoutMs: 2_000, now: () => 5_000 });
    try {
      const ncSnap = (await readTrustedSnapshot(ncReader, nonCoreTrade, req(1))).value;
      assert.equal(planFund(nonCoreTrade, ncSnap, 'seller', MARGINS).error.code, 'UNSUPPORTED_PROVIDER', `${tag}: D4 non-core capabilitiesHash -> UNSUPPORTED_PROVIDER`);
    } finally {
      ncReader.dispose();
    }

    // Expired funding window -> EXPIRED!
    natCluster.advance(1, 600); // at acceptBeforeSeconds -> window closed!
    const expFundSnap = (await readTrustedSnapshot(natReader, natTrade, req(6))).value;
    assert.equal(planFund(natTrade, expFundSnap, 'seller', MARGINS).error.code, 'EXPIRED', `${tag}: planFund past acceptBefore -> EXPIRED`);

    // 4. planRelease & planRefund matrix + planPayout native (rent-unknown, rent-shortfall, exact top-up, normal)!
    assert.equal(planRelease(natTrade, expFundSnap, 'seller', MARGINS).error.code, 'CONFLICT', `${tag}: planRelease on absent -> CONFLICT`);
    assert.equal(planRefund(natTrade, expFundSnap, 'seller', MARGINS).error.code, 'CONFLICT', `${tag}: planRefund on absent -> CONFLICT`);
    assert.equal(planPayout(natTrade, expFundSnap, 'buyer').error.code, 'CONFLICT', `${tag}: planPayout on absent -> CONFLICT`);

    natCluster.setEscrow({ state: 0, paid: 0 });
    const fundedSnap = (await readTrustedSnapshot(natReader, natTrade, req(7))).value;
    assert.equal(planFund(natTrade, fundedSnap, 'seller', MARGINS).error.code, 'CONFLICT', `${tag}: planFund on funded -> CONFLICT`);
    assert.equal(planRelease(natTrade, fundedSnap, 'buyer', MARGINS).error.code, 'UNAUTHORIZED', `${tag}: planRelease buyer -> UNAUTHORIZED`);
    assert.equal(planRefund(natTrade, fundedSnap, 'buyer', MARGINS).error.code, 'UNAUTHORIZED', `${tag}: planRefund buyer -> UNAUTHORIZED`);
    assert.equal(planRefund(natTrade, fundedSnap, 'seller', MARGINS).error.code, 'EXPIRED', `${tag}: planRefund before deadline -> EXPIRED`);
    const relPlan = planRelease(natTrade, fundedSnap, 'seller', MARGINS).value;
    assert.equal(relPlan.action === 'release' && relPlan.instructions.length === 1, true, `${tag}: planRelease ok`);

    // Advance past escrowExpirySeconds -> release EXPIRED, refund OK!
    natCluster.advance(1, 3_100);
    const pastDeadlineSnap = (await readTrustedSnapshot(natReader, natTrade, req(8))).value;
    assert.equal(planRelease(natTrade, pastDeadlineSnap, 'seller', MARGINS).error.code, 'EXPIRED', `${tag}: planRelease past deadline -> EXPIRED`);
    const refPlan = planRefund(natTrade, pastDeadlineSnap, 'seller', MARGINS).value;
    assert.equal(refPlan.action === 'refund' && refPlan.instructions.length === 1, true, `${tag}: planRefund at/past deadline ok`);

    // Native planPayout: rent-unknown -> CONFLICT; rent-shortfall -> LIMIT_EXCEEDED (< shortfall), OK (=== shortfall) with 2 ix; paidOut -> CONFLICT!
    const amountNum = Number(natTerms.amountBaseUnits);
    natCluster.world.accounts.set(RENT_SYSVAR_ID, account(rentBytes(6960, '0000000000000840'), SYSVAR_OWNER_ID));
    natCluster.setEscrow({ state: 1, paid: 0 });
    const unkRentSnap = (await readTrustedSnapshot(natReader, natTrade, req(9))).value;
    assert.equal(planPayout(natTrade, unkRentSnap, 'buyer', { maxRentTopUpLamports: '9999999' }).error.code, 'CONFLICT', `${tag}: planPayout native rent-unknown -> CONFLICT`);

    natCluster.world.accounts.set(RENT_SYSVAR_ID, account(rentBytes(), SYSVAR_OWNER_ID));
    natCluster.setEscrow({ state: 1, paid: 0 }, amountNum + RENT_MIN - 333);
    const shortSnap = (await readTrustedSnapshot(natReader, natTrade, req(10))).value;
    assert.equal(planPayout(natTrade, shortSnap, 'buyer').error.code, 'LIMIT_EXCEEDED', `${tag}: planPayout shortfall with default max=0 -> LIMIT_EXCEEDED`);
    assert.equal(planPayout(natTrade, shortSnap, 'buyer', { maxRentTopUpLamports: '332' }).error.code, 'LIMIT_EXCEEDED', `${tag}: planPayout max=shortfall-1 -> LIMIT_EXCEEDED`);
    const topUpPlan = planPayout(natTrade, shortSnap, 'buyer', { maxRentTopUpLamports: '333' }).value;
    assert.equal(topUpPlan.shape.rentTopUpLamports === '333' && topUpPlan.instructions.length === 2, true, `${tag}: planPayout exact shortfall adds SystemTransfer top-up`);

    natCluster.setEscrow({ state: 2, paid: 0 });
    const refOutSnap = (await readTrustedSnapshot(natReader, natTrade, req(11))).value;
    const natPayPlan = planPayout(natTrade, refOutSnap, 'seller').value;
    assert.equal(natPayPlan.shape.outcome === 'refunded' && natPayPlan.shape.rentTopUpLamports === null && natPayPlan.instructions.length === 1, true, `${tag}: native refunded payout ok (1 ix)`);
    assert.equal(planPayout(natTrade, refOutSnap, 'arbiter').error.code, 'UNAUTHORIZED', `${tag}: planPayout invalid role -> UNAUTHORIZED`);

    natCluster.setEscrow({ state: 2, paid: 1 });
    const paidSnap = (await readTrustedSnapshot(natReader, natTrade, req(12))).value;
    assert.equal(planPayout(natTrade, paidSnap, 'seller').error.code, 'CONFLICT', `${tag}: planPayout already paidOut -> CONFLICT`);

    // 5. shapeInstructions guards, compilePlan brand guard & verifyPlanMessage complete round-trip + tamper matrix!
    await expectSolanaFailure(() => shapeInstructions(splTrade, seller.address, { action: 'fund', sellerTokenAccount: null }), 'INVALID_INPUT', `${tag}: shapeInstructions SPL fund null source -> INVALID_INPUT`);
    await expectSolanaFailure(() => shapeInstructions(natTrade, buyer.address, { action: 'payout', outcome: 'released', createAta: true, rentTopUpLamports: null }), 'INVALID_INPUT', `${tag}: shapeInstructions native createAta -> INVALID_INPUT`);
    await expectSolanaFailure(() => shapeInstructions(splTrade, buyer.address, { action: 'payout', outcome: 'released', createAta: false, rentTopUpLamports: '100' }), 'INVALID_INPUT', `${tag}: shapeInstructions SPL rentTopUp -> INVALID_INPUT`);
    await expectSolanaFailure(() => shapeInstructions(natTrade, seller.address, { action: 'unknown' }), 'INVALID_INPUT', `${tag}: shapeInstructions unknown action -> INVALID_INPUT`);

    const bh = natCluster.hashOf(natCluster.slot);
    await expectSolanaFailure(() => compilePlan({ ...relPlan }, bh), 'INVALID_INPUT', `${tag}: compilePlan rejects unbranded plan clone`);

    // Round-trip verifyPlanMessage for fund, release, refund, native payout (no top-up), native payout (with top-up)!
    for (const [label, planObj] of [
      ['fund-native', fundPlanRes.value],
      ['release', relPlan],
      ['refund', refPlan],
      ['payout-native-topup', topUpPlan],
      ['payout-native-plain', natPayPlan],
    ]) {
      const msg = compilePlan(planObj, bh);
      const verified = verifyPlanMessage(natTrade, planObj.action, planObj.expectedEscrowState, planObj.feePayer, msg);
      assert.deepEqual(verified, planObj.shape, `${tag}: verifyPlanMessage round-trip (${label})`);
    }

    // verifyPlanMessage tamper refusals!
    const relMsg = compilePlan(relPlan, bh);
    await expectSolanaFailure(() => verifyPlanMessage({ ...natTrade }, 'release', 'funded', seller.address, relMsg), 'INVALID_INPUT', `${tag}: verifyPlanMessage unbranded trade -> INVALID_INPUT`);
    await expectSolanaFailure(() => verifyPlanMessage({ ...natTrade }, 'release', 'funded', seller.address, new Uint8Array([0x80])), 'INVALID_INPUT', `${tag}: verifyPlanMessage unbranded trade with malformed bytes -> INVALID_INPUT before parseLegacyMessage`);
    await expectSolanaFailure(() => verifyPlanMessage(natTrade, 'release', 'funded', buyer.address, relMsg), 'INVALID_INPUT', `${tag}: verifyPlanMessage wrong feePayer -> INVALID_INPUT`);
    await expectSolanaFailure(() => verifyPlanMessage(natTrade, 'refund', 'funded', seller.address, relMsg), 'INVALID_INPUT', `${tag}: verifyPlanMessage swapped action -> INVALID_INPUT`);
    await expectSolanaFailure(() => verifyPlanMessage(natTrade, 'payout', 'funded', seller.address, relMsg), 'INVALID_INPUT', `${tag}: verifyPlanMessage payout with funded expected -> INVALID_INPUT`);
    // Combine release + payout in one message (forbidden by C-L2!) -> INVALID_INPUT!
    const comboMsg = compileLegacyMessage(seller.address, [...relPlan.instructions, ...natPayPlan.instructions], bh);
    await expectSolanaFailure(() => verifyPlanMessage(natTrade, 'release', 'funded', seller.address, comboMsg), 'INVALID_INPUT', `${tag}: verifyPlanMessage rejects multi-instruction release+payout`);
    // Extra SystemTransfer with non-12-byte data -> INVALID_INPUT!
    const badTransferIx = { ...buildSystemTransfer(buyer.address, natTrade.escrow.address, 100n), data: new Uint8Array(8) };
    const badPayMsg = compileLegacyMessage(buyer.address, [badTransferIx, topUpPlan.instructions[1]], bh);
    await expectSolanaFailure(() => verifyPlanMessage(natTrade, 'payout', 'released', buyer.address, badPayMsg), 'INVALID_INPUT', `${tag}: verifyPlanMessage rejects malformed SystemTransfer`);
    // Genuine 2-signer co-signed message (buyer feePayer + seller instruction signer -> identical rebuilt bytes, numRequiredSignatures=2) -> INVALID_INPUT!
    const coSignMsg = compileLegacyMessage(buyer.address, [...relPlan.instructions], bh);
    await expectSolanaFailure(() => verifyPlanMessage(natTrade, 'release', 'funded', buyer.address, coSignMsg), 'INVALID_INPUT', `${tag}: verifyPlanMessage rejects co-signed 2-signer release message`);
    const twoSignerIx = { ...relPlan.instructions[0], accounts: [...relPlan.instructions[0].accounts, { pubkey: buyer.address, isWritable: false, isSigner: true }] };
    const twoSignerMsg = compileLegacyMessage(seller.address, [twoSignerIx], bh);
    await expectSolanaFailure(() => verifyPlanMessage(natTrade, 'release', 'funded', seller.address, twoSignerMsg), 'INVALID_INPUT', `${tag}: verifyPlanMessage rejects extra-signer message`);
  } finally {
    natReader.dispose();
  }

  // 6. SPL planFund (default canonical ATA & custom source) + SPL planPayout (vaultFrozen CONFLICT, createAta true/false for BOTH released->buyer & refunded->seller) + verifyPlanMessage round-trip!
  const splCluster = makeCluster(splTerms, { absent: true });
  const splReader = new SolanaChainReader({ rpc: splCluster.rpc, registry, timeoutMs: 2_000, now: () => 5_000 });
  try {
    const splAbs = (await readTrustedSnapshot(splReader, splTrade, req(1))).value;
    const splFundDef = planFund(splTrade, splAbs, 'seller', MARGINS).value;
    const customSrc = key('custom-seller-token-acc');
    const splFundCust = planFund(splTrade, splAbs, 'seller', MARGINS, { sellerTokenAccount: customSrc }).value;
    assert.equal(splFundDef.shape.sellerTokenAccount, associatedTokenAddress(seller.address, MINT).address, `${tag}: SPL planFund defaults to canonical seller ATA`);
    assert.equal(splFundCust.shape.sellerTokenAccount, customSrc, `${tag}: SPL planFund honors custom sellerTokenAccount`);

    // Frozen vault blocks planPayout -> CONFLICT!
    splCluster.setEscrow({ state: 1, paid: 0, vaultFrozen: true });
    const splFroz = (await readTrustedSnapshot(splReader, splTrade, req(2))).value;
    assert.equal(planPayout(splTrade, splFroz, 'buyer').error.code, 'CONFLICT', `${tag}: SPL frozen vault blocks planPayout -> CONFLICT`);

    // Unfrozen released SPL payout: createAta default true (2 ix, targets buyer ATA) vs explicit false (1 ix)!
    splCluster.setEscrow({ state: 1, paid: 0, vaultFrozen: false });
    const splUnf = (await readTrustedSnapshot(splReader, splTrade, req(3))).value;
    const splPayAta = planPayout(splTrade, splUnf, 'buyer').value;
    const splPayNoAta = planPayout(splTrade, splUnf, 'buyer', { createAta: false }).value;
    assert.equal(
      splPayAta.shape.createAta === true && splPayAta.instructions.length === 2 &&
        splPayAta.instructions[0].programId === ATA_PROGRAM_ID &&
        splPayAta.instructions[0].accounts[2].pubkey === buyer.address &&
        splPayAta.instructions[0].accounts[1].pubkey === associatedTokenAddress(buyer.address, MINT).address,
      true,
      `${tag}: SPL released planPayout createAta=true targets buyer & buyer canonical ATA`,
    );
    assert.equal(splPayNoAta.shape.createAta === false && splPayNoAta.instructions.length === 1, true, `${tag}: SPL planPayout createAta=false (1 ix)`);

    // Unfrozen refunded SPL payout: createAta default true (2 ix, targets seller ATA)!
    splCluster.setEscrow({ state: 2, paid: 0, vaultFrozen: false });
    const splRefSnap = (await readTrustedSnapshot(splReader, splTrade, req(4))).value;
    const splRefAta = planPayout(splTrade, splRefSnap, 'seller').value;
    assert.equal(
      splRefAta.shape.outcome === 'refunded' && splRefAta.shape.createAta === true &&
        splRefAta.instructions.length === 2 && splRefAta.instructions[0].programId === ATA_PROGRAM_ID &&
        splRefAta.instructions[0].accounts[2].pubkey === seller.address &&
        splRefAta.instructions[0].accounts[1].pubkey === associatedTokenAddress(seller.address, MINT).address,
      true,
      `${tag}: SPL refunded planPayout createAta=true targets seller & seller canonical ATA`,
    );

    const bhSpl = splCluster.hashOf(splCluster.slot);
    for (const [label, p] of [
      ['spl-fund-default', splFundDef],
      ['spl-fund-custom', splFundCust],
      ['spl-payout-released-ata', splPayAta],
      ['spl-payout-released-no-ata', splPayNoAta],
      ['spl-payout-refunded-ata', splRefAta],
    ]) {
      const m = compilePlan(p, bhSpl);
      assert.deepEqual(verifyPlanMessage(splTrade, p.action, p.expectedEscrowState, p.feePayer, m), p.shape, `${tag}: verifyPlanMessage round-trip (${label})`);
    }
  } finally {
    splReader.dispose();
  }
});

// ============================================================================
// TEST 4: vaultjournal.ts Part 1 — solanaJournalRecordId, Lease/Session, Decode/Encode, Vault Error Mapping & v1 Read/Write
// ============================================================================
test('PBT: SolanaVaultJournal recordId, lease/session guards, decode/encode integrity, error mapping & v1 CAS invariants', async () => {
  const seed = 0x71a8e004;
  const tag = `seed=0x${seed.toString(16)} tag=solana-vaultjournal-v1`;

  const seller = keypair('vj1-seller');
  const buyer = keypair('vj1-buyer');
  const registry = makeRegistry({ extraDeploymentId: 'escrow-v1-alt', extraNetworkId: 'solana-localnet-alt' });
  const terms = makeTerms('native', { seller: seller.address, buyer: buyer.address });
  const binding = bindingOf(terms);
  const trade = bindSolanaTrade(registry, binding, terms).value;
  const cluster = makeCluster(terms);
  const reader = new SolanaChainReader({ rpc: cluster.rpc, registry, timeoutMs: 2_000, now: () => 5_000 });

  try {
    const snap = (await readTrustedSnapshot(reader, trade, { generation: 0, requestSequence: 1, signal: new AbortController().signal })).value;
    const plan = planRelease(trade, snap, 'seller', MARGINS).value;
    const bh = cluster.hashOf(SLOT);
    const mkRec = (label, opts = {}) => makeIntentRecord(trade, plan, {
      intentId: intentIdFor(`vj1:${label}`),
      blockhash: bh,
      ...opts,
    });

    // 1. solanaJournalRecordId domain separation (networkId, deploymentId & tradeId) & invalid binding refusal!
    const rid1 = solanaJournalRecordId(binding);
    const rid2 = solanaJournalRecordId(bindingOf(terms, { deploymentId: 'escrow-v1-alt' }));
    const rid3 = solanaJournalRecordId(bindingOf(terms, { networkId: 'solana-localnet-alt' }));
    const rid4 = solanaJournalRecordId(bindingOf(terms, { tradeId: 'f'.repeat(64) }));
    assert.equal(
      /^[0-9a-f]{32}$/.test(rid1) && new Set([rid1, rid2, rid3, rid4]).size === 4,
      true,
      `${tag}: solanaJournalRecordId 32-hex domain-separated across deploymentId, networkId & tradeId`,
    );
    await expectSolanaFailure(() => solanaJournalRecordId({ ...binding, chain: 'evm' }), 'INVALID_INPUT', `${tag}: solanaJournalRecordId refuses non-solana binding`);

    // 2. Constructor vaultValue error mapping across ALL mapped codes + QUOTA_EXCEEDED/REKEY_REQUIRED -> LIMIT_EXCEEDED + unknown -> UNAVAILABLE!
    for (const [vaultCode, expectedCode] of [
      ['LOCKED', 'LOCKED'],
      ['CONFLICT', 'CONFLICT'],
      ['CANCELLED', 'CANCELLED'],
      ['LIMIT_EXCEEDED', 'LIMIT_EXCEEDED'],
      ['UNSUPPORTED_VERSION', 'UNSUPPORTED_VERSION'],
      ['INVALID_INPUT', 'INVALID_INPUT'],
      ['QUOTA_EXCEEDED', 'LIMIT_EXCEEDED'],
      ['REKEY_REQUIRED', 'LIMIT_EXCEEDED'],
      ['STORAGE_CORRUPT', 'UNAVAILABLE'],
    ]) {
      const vfErr = makeVaultPort({ onCapture: () => ({ ok: false, error: { code: vaultCode } }) });
      await expectSolanaFailure(() => new SolanaVaultJournal(vfErr.vault, vfErr.session), expectedCode, `${tag}: vaultValue maps ${vaultCode} -> ${expectedCode}`);
    }

    // 3. Lease revocation, profileId validation & dispose()!
    const vf = makeVaultPort();
    const vj = new SolanaVaultJournal(vf.vault, vf.session);
    try {
      assert.equal(vj.profileId(), 'a'.repeat(32), `${tag}: valid profileId`);
      for (const badProf of [UNKNOWN_ORIGIN, 'A'.repeat(32), 'short', null]) {
        vf.setSession(badProf === null ? null : { ...vf.session, profileId: badProf });
        await expectSolanaFailure(() => vj.profileId(), 'LOCKED', `${tag}: bad/null profileId -> LOCKED`);
      }
      vf.setSession(vf.session);

      // Concurrent #busy refusal -> CONFLICT!
      const readIn = deferred();
      const readHold = deferred();
      vf.hooks.onRead = async () => {
        readIn.resolve();
        await readHold.promise;
        return undefined;
      };
      const firstP = vj.read(binding);
      await readIn.promise;
      assert.equal((await vj.read(binding)).error.code, 'CONFLICT', `${tag}: concurrent #busy read -> CONFLICT`);
      vf.hooks.onRead = null;
      readHold.resolve();
      const firstR = await firstP;
      assert.equal(firstR.ok && firstR.value.revision === 0 && firstR.value.records.length === 0 && Object.isFrozen(firstR.value), true, `${tag}: empty vault read -> v1 rev 0 frozen`);

      // Signal checks: non-AbortSignal -> INVALID_INPUT, pre-aborted -> CANCELLED (0 vault reads), mid-read abort -> CANCELLED (0 commits)!
      const rBeforeSig = vf.calls.read;
      assert.equal((await vj.read(binding, {})).error.code, 'INVALID_INPUT', `${tag}: non-AbortSignal -> INVALID_INPUT`);
      const preAb = new AbortController();
      preAb.abort();
      assert.equal((await vj.read(binding, preAb.signal)).error.code, 'CANCELLED', `${tag}: pre-aborted signal -> CANCELLED`);
      assert.equal(vf.calls.read, rBeforeSig, `${tag}: pre-aborted/invalid signal made 0 vault reads`);

      const midAb = new AbortController();
      const cBeforeMid = vf.calls.commit;
      vf.hooks.onRead = async () => { midAb.abort(); return undefined; };
      assert.equal((await vj.read(binding, midAb.signal)).error.code, 'CANCELLED', `${tag}: mid-read abort -> CANCELLED`);
      assert.equal(vf.calls.commit, cBeforeMid, `${tag}: mid-read abort prevented commit`);
      vf.hooks.onRead = null;

      // Session change (sessionId/profileId/revision) mid-read -> CONFLICT caught by post-read guard() BEFORE vault.commit is invoked!
      for (const [label, patch] of [
        ['sessionId', { sessionId: 'sess-2' }],
        ['profileId', { profileId: 'b'.repeat(32) }],
        ['revision', { revision: 99 }],
      ]) {
        const prevSess = vf.getSession();
        const commitsBefore = vf.calls.commit;
        vf.hooks.onRead = async () => {
          vf.setSession({ ...prevSess, ...patch });
          return { ok: true, value: null };
        };
        assert.equal((await vj.read(binding)).error.code, 'CONFLICT', `${tag}: mid-read session ${label} drift -> CONFLICT`);
        assert.equal(vf.calls.commit, commitsBefore, `${tag}: mid-read ${label} drift aborted before vault.commit`);
        vf.hooks.onRead = null;
        vf.setSession(prevSess);
      }

      // Vault commit receives a live guard function that throws CONFLICT if session profileId drifts at commit boundary!
      const prevGuardSess = vf.getSession();
      let sawGuardFn = false;
      vf.hooks.onCommit = async (_sid, exp, _ops, _sig, guard) => {
        sawGuardFn = typeof guard === 'function';
        vf.setSession({ ...prevGuardSess, profileId: 'b'.repeat(32) });
        guard?.();
        return { ok: true, value: { revision: exp + 1 } };
      };
      try {
        assert.equal((await vj.write(binding, 0, mkRec('guard-probe', { createdAt: 95 }))).error.code, 'CONFLICT', `${tag}: commit guard rejects session drift -> CONFLICT`);
        assert.equal(sawGuardFn && !vf.records.has(rid1), true, `${tag}: commit received live guard function and wrote nothing on guard refusal`);
      } finally {
        vf.hooks.onCommit = null;
        vf.setSession(prevGuardSess);
      }

      // Post-commit abort on READ (commit succeeds first, changed === null -> committed === false) -> CANCELLED;
      // Post-commit abort/lock on WRITE (committed === true) -> UNAVAILABLE (never claim write didn't happen)!
      const postReadAb = new AbortController();
      vf.hooks.onCommit = async (_sid, exp, _ops, _sig, guard) => {
        if (guard) guard();
        postReadAb.abort();
        return { ok: true, value: { revision: exp } };
      };
      assert.equal((await vj.read(binding, postReadAb.signal)).error.code, 'CANCELLED', `${tag}: post-commit abort on read (after commit returns) -> CANCELLED`);
      vf.hooks.onCommit = null;

      // Post-commit vault lock (#current() fails after commit returns): read -> LOCKED, write -> UNAVAILABLE!
      const vfLock = makeVaultPort();
      const vjLock = new SolanaVaultJournal(vfLock.vault, vfLock.session);
      try {
        const lockSess = vfLock.getSession();
        vfLock.hooks.onCommit = async (_sid, exp, _ops, _sig, guard) => {
          if (guard) guard();
          vfLock.setSession(null);
          return { ok: true, value: { revision: exp } };
        };
        assert.equal((await vjLock.read(binding)).error.code, 'LOCKED', `${tag}: post-commit lock on read -> LOCKED`);
        vfLock.setSession(lockSess);
        vfLock.hooks.onCommit = async (_sid, exp, ops, _sig, guard) => {
          if (guard) guard();
          for (const op of ops) if (op.op === 'put') vfLock.records.set(op.record.id, structuredClone(op.record));
          vfLock.setSession(null);
          return { ok: true, value: { revision: exp + 1 } };
        };
        assert.equal((await vjLock.write(binding, 0, mkRec('lock-after-write', { createdAt: 96 }))).error.code, 'UNAVAILABLE', `${tag}: post-commit lock on write -> UNAVAILABLE`);
      } finally {
        vjLock.dispose();
      }

      const rec1 = mkRec('r1', { createdAt: 100 });
      const postWriteAb = new AbortController();
      vf.hooks.onCommit = async (_sid, exp, ops, _sig, guard) => {
        if (guard) guard();
        for (const op of ops) if (op.op === 'put') vf.records.set(op.record.id, structuredClone(op.record));
        vf.setSession({ ...vf.getSession(), revision: exp + 1 });
        postWriteAb.abort();
        return { ok: true, value: { revision: exp + 1 } };
      };
      const wPostAb = await vj.write(binding, 0, rec1, postWriteAb.signal);
      vf.hooks.onCommit = null;
      assert.equal(wPostAb.ok === false && wPostAb.error.code === 'UNAVAILABLE', true, `${tag}: post-commit abort on write returns UNAVAILABLE (not CANCELLED)`);
      // Confirm write actually committed durably (revision === 1)!
      const afterW1 = await vj.read(binding);
      assert.equal(afterW1.ok && afterW1.value.revision === 1 && afterW1.value.records.length === 1, true, `${tag}: post-commit write actually committed durably`);

      // v1 upsert MUST enforce admitIntent: second open intent while rec1 is prepared -> CONFLICT!
      assert.equal((await vj.write(binding, 1, mkRec('concurrent-open', { createdAt: 105 }))).error.code, 'CONFLICT', `${tag}: v1 upsert refuses concurrent open intent -> CONFLICT`);

      // 4. decode() corruption & version refusal matrix!
      const savedGoodRec = structuredClone(vf.records.get(rid1));
      const recA = mkRec('aa', { createdAt: 100 });
      const recB = mkRec('zz', { createdAt: 110 });
      const sortedAB = recA.intentId < recB.intentId ? [recA, recB] : [recB, recA];
      const unsortedBA = [sortedAB[1], sortedAB[0]];
      const termA = transitionIntent(sortedAB[0], 'cancelled', 101);
      const termB = transitionIntent(sortedAB[1], 'cancelled', 111);
      const over32 = Array.from({ length: MAX_INTENTS_PER_TRADE + 1 }, (_, i) =>
        transitionIntent(mkRec(`over-${String(i).padStart(2, '0')}`, { createdAt: 100 + i }), 'cancelled', 101 + i),
      ).sort((a, b) => (a.intentId < b.intentId ? -1 : 1));

      for (const [label, expectedErr, setup] of [
        ['outer-extra-key', 'INTEGRITY_FAILURE', () => putRawVaultRecord(vf, binding, { format: SOLANA_VAULT_JOURNAL_FORMAT, binding, revision: 1, records: [termA] }, { extra: 1 })],
        ['outer-wrong-id', 'INTEGRITY_FAILURE', () => putRawVaultRecord(vf, binding, { format: SOLANA_VAULT_JOURNAL_FORMAT, binding, revision: 1, records: [termA] }, { id: '0'.repeat(32) })],
        ['outer-wrong-kind', 'INTEGRITY_FAILURE', () => putRawVaultRecord(vf, binding, { format: SOLANA_VAULT_JOURNAL_FORMAT, binding, revision: 1, records: [termA] }, { kind: 'note' })],
        ['outer-schema-v3', 'UNSUPPORTED_VERSION', () => putRawVaultRecord(vf, binding, { format: SOLANA_VAULT_JOURNAL_FORMAT, binding, revision: 1, records: [termA] }, { schemaVersion: 3 })],
        ['bad-b64url', 'INTEGRITY_FAILURE', () => vf.records.set(rid1, { id: rid1, kind: 'journal', schemaVersion: 1, payload: '!!!not-b64!!!' })],
        ['bad-json', 'INTEGRITY_FAILURE', () => vf.records.set(rid1, { id: rid1, kind: 'journal', schemaVersion: 1, payload: encodeBase64url(ENC.encode('{broken')) })],
        ['v1-bad-format', 'UNSUPPORTED_VERSION', () => putRawVaultRecord(vf, binding, { format: 'p2p-offramp/solana/vault-journal/v99', binding, revision: 1, records: [termA] })],
        ['v1-wrong-binding', 'INTEGRITY_FAILURE', () => putRawVaultRecord(vf, binding, { format: SOLANA_VAULT_JOURNAL_FORMAT, binding: { ...binding, tradeId: 'f'.repeat(64) }, revision: 1, records: [termA] })],
        ['v1-float-rev', 'INTEGRITY_FAILURE', () => putRawVaultRecord(vf, binding, { format: SOLANA_VAULT_JOURNAL_FORMAT, binding, revision: 1.5, records: [termA] })],
        ['v1-empty-records', 'INTEGRITY_FAILURE', () => putRawVaultRecord(vf, binding, { format: SOLANA_VAULT_JOURNAL_FORMAT, binding, revision: 1, records: [] })],
        ['v1-over-32', 'INTEGRITY_FAILURE', () => putRawVaultRecord(vf, binding, { format: SOLANA_VAULT_JOURNAL_FORMAT, binding, revision: 33, records: over32 })],
        ['v1-rev-lt-len', 'INTEGRITY_FAILURE', () => putRawVaultRecord(vf, binding, { format: SOLANA_VAULT_JOURNAL_FORMAT, binding, revision: 1, records: [termA, termB] })],
        ['v1-dup-intent', 'INTEGRITY_FAILURE', () => putRawVaultRecord(vf, binding, { format: SOLANA_VAULT_JOURNAL_FORMAT, binding, revision: 2, records: [termA, termA] })],
        ['v1-unsorted', 'INTEGRITY_FAILURE', () => putRawVaultRecord(vf, binding, { format: SOLANA_VAULT_JOURNAL_FORMAT, binding, revision: 2, records: unsortedBA.map(r => transitionIntent(r, 'cancelled', 120)) })],
        ['v1-two-open', 'INTEGRITY_FAILURE', () => putRawVaultRecord(vf, binding, { format: SOLANA_VAULT_JOURNAL_FORMAT, binding, revision: 2, records: sortedAB })],
        ['v1-foreign-rec-binding', 'INTEGRITY_FAILURE', () => putRawVaultRecord(vf, binding, { format: SOLANA_VAULT_JOURNAL_FORMAT, binding, revision: 1, records: [{ ...termA, binding: { ...binding, tradeId: 'e'.repeat(64) } }] })],
        ['v2-bad-format', 'UNSUPPORTED_VERSION', () => putRawVaultRecord(vf, binding, { format: 'wrong-v2', binding, revision: 1, entries: [] }, { schemaVersion: 2 })],
        ['v2-extra-key', 'INTEGRITY_FAILURE', () => putRawVaultRecord(vf, binding, { format: SOLANA_VAULT_JOURNAL_FORMAT_V2, binding, revision: 1, entries: [], extra: 1 }, { schemaVersion: 2 })],
        ['v2-wrong-binding', 'INTEGRITY_FAILURE', () => putRawVaultRecord(vf, binding, { format: SOLANA_VAULT_JOURNAL_FORMAT_V2, binding: { ...binding, tradeId: 'd'.repeat(64) }, revision: 1, entries: [] }, { schemaVersion: 2 })],
      ]) {
        setup();
        assert.equal((await vj.read(binding)).error.code, expectedErr, `${tag}: decode fault (${label}) -> ${expectedErr}`);
      }
      vf.records.set(rid1, savedGoodRec);

      // 5. v1 write pre-await validation, upsert & checkTransition matrix!
      const rBeforePre = vf.calls.read;
      assert.equal((await vj.write({ ...binding, chain: 'evm' }, 1, rec1)).error.code, 'INVALID_INPUT', `${tag}: write invalid binding -> INVALID_INPUT`);
      assert.equal((await vj.write(binding, -1, rec1)).error.code, 'INVALID_INPUT', `${tag}: write negative rev -> INVALID_INPUT`);
      assert.equal((await vj.write(binding, 1.5, rec1)).error.code, 'INVALID_INPUT', `${tag}: write float rev -> INVALID_INPUT`);
      assert.equal((await vj.write(binding, 1, { ...rec1, binding: { ...binding, tradeId: 'e'.repeat(64) } })).error.code, 'CONFLICT', `${tag}: write mismatched record binding -> CONFLICT`);
      assert.equal(vf.calls.read, rBeforePre, `${tag}: write pre-await checks made 0 vault reads`);

      // Revision mismatch -> CONFLICT!
      assert.equal((await vj.write(binding, 99, transitionIntent(rec1, 'cancelled', 105))).error.code, 'CONFLICT', `${tag}: write wrong expectedRevision -> CONFLICT`);

      // Cancelling under foreign profile -> CONFLICT!
      vf.setSession({ ...vf.getSession(), profileId: 'b'.repeat(32) });
      assert.equal((await vj.write(binding, 1, transitionIntent(rec1, 'cancelled', 105))).error.code, 'CONFLICT', `${tag}: v1 cancel under foreign profile -> CONFLICT`);
      vf.setSession({ ...vf.getSession(), profileId: 'a'.repeat(32) });

      // Valid transition chain prepared -> signed -> sendMarked -> sent -> finalized (with outcome) + tampered transition field -> CONFLICT!
      const sig1 = base58Encode(ed25519.sign(compilePlan(plan, bh), seller.seed));
      const signed1 = transitionIntent(rec1, 'signed', 101, { signature: sig1 });
      // Tamper createdAt on signed1 -> checkTransition rejects CONFLICT!
      const tamperedSigned = parseSolanaIntent({ ...signed1, createdAt: 99, updatedAt: 101 });
      assert.equal((await vj.write(binding, 1, tamperedSigned)).error.code, 'CONFLICT', `${tag}: checkTransition rejects mutated immutable field -> CONFLICT`);

      assert.equal((await vj.write(binding, 1, signed1)).value, 2, `${tag}: v1 write prepared -> signed (rev 2)`);
      const marked1 = transitionIntent(signed1, 'sendMarked', 102);
      assert.equal((await vj.write(binding, 2, marked1)).value, 3, `${tag}: v1 write signed -> sendMarked (rev 3)`);
      const sent1 = transitionIntent(marked1, 'sent', 103);
      assert.equal((await vj.write(binding, 3, sent1)).value, 4, `${tag}: v1 write sendMarked -> sent (rev 4)`);
      const fin1 = transitionIntent(sent1, 'finalized', 104, { outcome: { slot: String(SLOT + 1), err: null } });
      assert.equal((await vj.write(binding, 4, fin1)).value, 5, `${tag}: v1 write sent -> finalized (rev 5)`);

      // New intent guards: non-prepared (with updatedAt === createdAt === 200!), foreign originProfileId, updatedAt !== createdAt -> CONFLICT!
      const rec2 = mkRec('r2', { createdAt: 200 });
      assert.equal((await vj.write(binding, 5, transitionIntent(rec2, 'cancelled', 200))).error.code, 'CONFLICT', `${tag}: new v1 intent non-prepared (updatedAt===createdAt) -> CONFLICT`);
      assert.equal((await vj.write(binding, 5, mkRec('r2-for', { createdAt: 200, profileId: 'b'.repeat(32) }))).error.code, 'CONFLICT', `${tag}: new v1 intent foreign originProfileId -> CONFLICT`);
      assert.equal((await vj.write(binding, 5, mkRec('r2-upd', { createdAt: 200, updatedAt: 205 }))).error.code, 'CONFLICT', `${tag}: new v1 intent updatedAt !== createdAt -> CONFLICT`);

      // Revision capacity boundaries in v1 upsert: exact MAX_RESERVATION_REVISION succeeds, > MAX_RESERVATION_REVISION & MAX_SAFE_INTEGER -> LIMIT_EXCEEDED!
      const savedRev5 = structuredClone(vf.records.get(rid1));
      putRawVaultRecord(vf, binding, { format: SOLANA_VAULT_JOURNAL_FORMAT, binding, revision: MAX_RESERVATION_REVISION, records: [fin1] });
      assert.equal((await vj.write(binding, MAX_RESERVATION_REVISION, rec2)).value, MAX_RESERVATION_REVISION + 1, `${tag}: new v1 intent at exact MAX_RESERVATION_REVISION succeeds`);
      putRawVaultRecord(vf, binding, { format: SOLANA_VAULT_JOURNAL_FORMAT, binding, revision: MAX_RESERVATION_REVISION + 1, records: [fin1] });
      assert.equal((await vj.write(binding, MAX_RESERVATION_REVISION + 1, rec2)).error.code, 'LIMIT_EXCEEDED', `${tag}: new v1 intent rev > MAX_RESERVATION_REVISION -> LIMIT_EXCEEDED`);
      putRawVaultRecord(vf, binding, { format: SOLANA_VAULT_JOURNAL_FORMAT, binding, revision: Number.MAX_SAFE_INTEGER, records: [rec1] });
      assert.equal((await vj.write(binding, Number.MAX_SAFE_INTEGER, transitionIntent(rec1, 'cancelled', 105))).error.code, 'LIMIT_EXCEEDED', `${tag}: v1 update at MAX_SAFE_INTEGER -> LIMIT_EXCEEDED`);
      vf.records.set(rid1, savedRev5);

      // Vault lease revocation callback locks journal immediately!
      vf.triggerRevoke();
      await expectSolanaFailure(() => vj.profileId(), 'LOCKED', `${tag}: vault onRevoke locks SolanaVaultJournal`);
    } finally {
      vj.dispose();
    }
    assert.equal(vf.isLeaseDisposed(), true, `${tag}: dispose() disposes underlying vault lease`);

    // dispose() sets internal #closed even if underlying lease.dispose() is a no-op!
    const vfSticky = makeVaultPort({
      onCapture: (input) => ({
        ok: true,
        value: {
          current: () => ({ ...input }),
          dispose: () => {},
        },
      }),
    });
    const vjSticky = new SolanaVaultJournal(vfSticky.vault, vfSticky.session);
    try {
      assert.equal(vjSticky.profileId(), 'a'.repeat(32), `${tag}: sticky lease active before dispose`);
      vjSticky.dispose();
      await expectSolanaFailure(() => vjSticky.profileId(), 'LOCKED', `${tag}: dispose() sets #closed independently of lease.dispose()`);
      assert.equal((await vjSticky.read(binding)).error.code, 'LOCKED', `${tag}: post-dispose read -> LOCKED even with sticky lease`);
    } finally {
      vjSticky.dispose();
    }
  } finally {
    reader.dispose();
  }
});

// ============================================================================
// TEST 5: vaultjournal.ts Part 2 — migrate (v1->v2), reserve (Predecessor & Retirement) & update (v2 CAS & Provenance)
// ============================================================================
test('PBT: SolanaVaultJournal v1->v2 migrate, v2 reserve (predecessor/retirement) & v2 update invariants', async () => {
  const seed = 0x71a8e005;
  const tag = `seed=0x${seed.toString(16)} tag=solana-vaultjournal-v2`;

  const seller = keypair('vj2-seller');
  const buyer = keypair('vj2-buyer');
  const registry = makeRegistry();
  const terms = makeTerms('native', { seller: seller.address, buyer: buyer.address });
  const binding = bindingOf(terms);
  const trade = bindSolanaTrade(registry, binding, terms).value;
  const cluster = makeCluster(terms);
  const reader = new SolanaChainReader({ rpc: cluster.rpc, registry, timeoutMs: 2_000, now: () => 5_000 });

  try {
    const snap = (await readTrustedSnapshot(reader, trade, { generation: 0, requestSequence: 1, signal: new AbortController().signal })).value;
    const plan = planRelease(trade, snap, 'seller', MARGINS).value;
    const bh = cluster.hashOf(SLOT);
    const mkRec = (label, opts = {}) => makeIntentRecord(trade, plan, {
      intentId: intentIdFor(`vj2:${label}`),
      blockhash: bh,
      ...opts,
    });

    // 1. Empty v1 journal migrates cleanly to v2 rev=1, entries=[]!
    const vfEmpty = makeVaultPort();
    const vjEmpty = new SolanaVaultJournal(vfEmpty.vault, vfEmpty.session);
    try {
      const rBeforeBad = vfEmpty.calls.read;
      assert.equal((await vjEmpty.migrate({ ...binding, chain: 'evm' }, 0)).error.code, 'INVALID_INPUT', `${tag}: migrate invalid binding -> INVALID_INPUT`);
      assert.equal((await vjEmpty.migrate(binding, -1)).error.code, 'INVALID_INPUT', `${tag}: migrate negative rev -> INVALID_INPUT`);
      assert.equal(vfEmpty.calls.read, rBeforeBad, `${tag}: migrate pre-await check made 0 vault reads`);
      // v2 reserve/update refused on v1 journal -> UNSUPPORTED_VERSION!
      const pTmp = mkRec('tmp');
      assert.equal((await vjEmpty.reserve(binding, 0, pTmp, null, null)).error.code, 'UNSUPPORTED_VERSION', `${tag}: reserve on v1 -> UNSUPPORTED_VERSION`);
      assert.equal((await vjEmpty.update(binding, 0, { binding, originProfileId: 'a'.repeat(32), intentId: pTmp.intentId, generation: 1 }, pTmp)).error.code, 'UNSUPPORTED_VERSION', `${tag}: update on v1 -> UNSUPPORTED_VERSION`);

      const emptyMig = await vjEmpty.migrate(binding, 0);
      assert.equal(emptyMig.ok && Object.isFrozen(emptyMig.value) && emptyMig.value.version === 2 && emptyMig.value.revision === 1 && emptyMig.value.entries.length === 0, true, `${tag}: empty v1 migrates to v2 rev=1`);
      // v1 write refused on v2 journal -> UNSUPPORTED_VERSION!
      assert.equal((await vjEmpty.write(binding, 1, pTmp)).error.code, 'UNSUPPORTED_VERSION', `${tag}: v1 write on v2 -> UNSUPPORTED_VERSION`);
      // Second migrate on v2 -> CONFLICT!
      assert.equal((await vjEmpty.migrate(binding, 1)).error.code, 'CONFLICT', `${tag}: migrate on already-v2 -> CONFLICT`);
    } finally {
      vjEmpty.dispose();
    }

    // 2. Populated v1 with dropped + replacement pair migrates cleanly; broken replacementOf -> INTEGRITY_FAILURE; capacity overflow -> LIMIT_EXCEEDED!
    const vf = makeVaultPort();
    const vj = new SolanaVaultJournal(vf.vault, vf.session);
    try {
      const rDropBase = mkRec('drop0', { createdAt: 100 });
      assert.equal((await vj.write(binding, 0, rDropBase)).value, 1, `${tag}: write rDropBase`);
      const rDrop = transitionIntent(rDropBase, 'dropped', 101);
      assert.equal((await vj.write(binding, 1, rDrop)).value, 2, `${tag}: mark rDrop dropped`);
      const rRepBase = mkRec('rep0', { createdAt: 120, replacementOf: rDrop.intentId });
      assert.equal((await vj.write(binding, 2, rRepBase)).value, 3, `${tag}: write rRepBase replacing rDrop`);
      const rRepCanc = transitionIntent(rRepBase, 'cancelled', 121);
      assert.equal((await vj.write(binding, 3, rRepCanc)).value, 4, `${tag}: cancel rRepBase`);

      // Wrong expectedRevision -> CONFLICT!
      assert.equal((await vj.migrate(binding, 99)).error.code, 'CONFLICT', `${tag}: migrate rev mismatch -> CONFLICT`);

      // Broken replacementOf pointing to missing predecessor -> INTEGRITY_FAILURE!
      const rid = solanaJournalRecordId(binding);
      const savedV1 = structuredClone(vf.records.get(rid));
      putRawVaultRecord(vf, binding, { format: SOLANA_VAULT_JOURNAL_FORMAT, binding, revision: 4, records: [rRepCanc] });
      assert.equal((await vj.migrate(binding, 4)).error.code, 'INTEGRITY_FAILURE', `${tag}: migrate broken replacementOf -> INTEGRITY_FAILURE`);
      // Capacity overflow at MAX_SAFE_INTEGER - 2 with 2 records -> LIMIT_EXCEEDED!
      const sorted2 = [rDrop, rRepCanc].sort((a, b) => (a.intentId < b.intentId ? -1 : 1));
      putRawVaultRecord(vf, binding, { format: SOLANA_VAULT_JOURNAL_FORMAT, binding, revision: Number.MAX_SAFE_INTEGER - 2, records: sorted2 });
      assert.equal((await vj.migrate(binding, Number.MAX_SAFE_INTEGER - 2)).error.code, 'LIMIT_EXCEEDED', `${tag}: migrate capacity overflow -> LIMIT_EXCEEDED`);
      vf.records.set(rid, savedV1);

      // Happy populated migration (rev 4, 2 records -> rev 7, gens 5 & 6, replaces linked)!
      const migOk = await vj.migrate(binding, 4);
      assert.equal(migOk.ok && migOk.value.version === 2 && migOk.value.revision === 7 && migOk.value.entries.length === 2, true, `${tag}: populated v1 migrates to v2 rev=7`);
      const repEntry = migOk.value.entries.find(e => e.intent.intentId === rRepCanc.intentId);
      const dropEntry = migOk.value.entries.find(e => e.intent.intentId === rDrop.intentId);
      assert.equal(repEntry.replaces !== null && repEntry.replaces.intentId === rDrop.intentId && repEntry.replaces.generation === dropEntry.generation, true, `${tag}: migration preserves predecessor ref & generation`);

      // 3. v2 reserve matrix: pre-await guards, rev mismatch, revision > MAX_RESERVATION_REVISION, bad state/profile/updatedAt, predecessor mismatches, premature retire -> CONFLICT, exact capacity 32 retirement!
      const rPre = mkRec('v2-pre', { createdAt: 200 });
      const rBeforeRes = vf.calls.read;
      assert.equal((await vj.reserve({ ...binding, chain: 'evm' }, 7, rPre, null, null)).error.code, 'INVALID_INPUT', `${tag}: reserve bad binding -> INVALID_INPUT`);
      assert.equal((await vj.reserve(binding, 7, rPre, { originProfileId: 'a'.repeat(32), intentId: rPre.intentId, generation: 0 }, null)).error.code, 'INVALID_INPUT', `${tag}: reserve bad replaces -> INVALID_INPUT`);
      assert.equal((await vj.reserve(binding, 7, rPre, null, { originProfileId: 'a'.repeat(32), intentId: rPre.intentId, generation: 0 })).error.code, 'INVALID_INPUT', `${tag}: reserve bad retire -> INVALID_INPUT`);
      assert.equal((await vj.reserve(binding, 7, { ...rPre, binding: { ...binding, tradeId: 'c'.repeat(64) } }, null, null)).error.code, 'CONFLICT', `${tag}: reserve mismatched record binding -> CONFLICT`);
      assert.equal(vf.calls.read, rBeforeRes, `${tag}: reserve pre-await guards made 0 vault reads`);

      assert.equal((await vj.reserve(binding, 99, rPre, null, null)).error.code, 'CONFLICT', `${tag}: reserve rev mismatch -> CONFLICT`);
      assert.equal((await vj.reserve(binding, 7, transitionIntent(rPre, 'cancelled', 200), null, null)).error.code, 'CONFLICT', `${tag}: reserve non-prepared (updatedAt===createdAt) -> CONFLICT`);
      assert.equal((await vj.reserve(binding, 7, mkRec('v2-for', { createdAt: 200, profileId: 'b'.repeat(32) }), null, null)).error.code, 'CONFLICT', `${tag}: reserve foreign profile -> CONFLICT`);
      assert.equal((await vj.reserve(binding, 7, mkRec('v2-upd', { createdAt: 200, updatedAt: 205 }), null, null)).error.code, 'CONFLICT', `${tag}: reserve updatedAt !== createdAt -> CONFLICT`);
      // Retire supplied when entries.length < MAX_INTENTS_PER_TRADE -> CONFLICT!
      assert.equal((await vj.reserve(binding, 7, rPre, null, { originProfileId: 'a'.repeat(32), intentId: rRepCanc.intentId, generation: repEntry.generation })).error.code, 'CONFLICT', `${tag}: premature retire below capacity 32 -> CONFLICT`);

      // Predecessor mismatch & admitIntentWithoutCapacity checks!
      const drop2Res = await vj.reserve(binding, 7, mkRec('drop2', { createdAt: 210 }), null, null);
      assert.equal(drop2Res.ok && Object.isFrozen(drop2Res.value) && drop2Res.value.revision === 8 && drop2Res.value.identity.generation === 8, true, `${tag}: v2 reserve drop2 -> rev 8`);
      assert.equal((await vj.update(binding, 8, drop2Res.value.identity, transitionIntent(drop2Res.value.record, 'dropped', 211))).value, 9, `${tag}: v2 update drop2 -> dropped (rev 9)`);
      // Bypassing unreplaced dropped intent (replacementOf=null, replaces=null) -> CONFLICT via admitIntentWithoutCapacity!
      assert.equal((await vj.reserve(binding, 9, mkRec('bypass-drop', { createdAt: 220 }), null, null)).error.code, 'CONFLICT', `${tag}: reserve bypassing unreplaced dropped intent -> CONFLICT`);
      const rep2Rec = mkRec('rep2', { createdAt: 220, replacementOf: drop2Res.value.record.intentId });
      // replacementOf set with replaces=null -> CONFLICT; replacementOf=null with non-null replaces -> CONFLICT!
      assert.equal((await vj.reserve(binding, 9, rep2Rec, null, null)).error.code, 'CONFLICT', `${tag}: replacementOf set with null replaces -> CONFLICT`);
      assert.equal((await vj.reserve(binding, 9, mkRec('no-rep', { createdAt: 220 }), { originProfileId: 'a'.repeat(32), intentId: rRepCanc.intentId, generation: repEntry.generation }, null)).error.code, 'CONFLICT', `${tag}: null replacementOf with non-null replaces -> CONFLICT`);
      // replaces pointing to wrong generation -> CONFLICT; replaces pointing to wrong existing dropped entry (rDrop instead of drop2) -> CONFLICT!
      assert.equal((await vj.reserve(binding, 9, rep2Rec, { originProfileId: 'a'.repeat(32), intentId: drop2Res.value.record.intentId, generation: 1 }, null)).error.code, 'CONFLICT', `${tag}: replaces wrong generation -> CONFLICT`);
      assert.equal((await vj.reserve(binding, 9, rep2Rec, { originProfileId: 'a'.repeat(32), intentId: rDrop.intentId, generation: dropEntry.generation }, null)).error.code, 'CONFLICT', `${tag}: replaces pointing to different dropped entry -> CONFLICT`);
      // Valid replaces ref -> succeeds!
      const rep2Ref = { originProfileId: 'a'.repeat(32), intentId: drop2Res.value.record.intentId, generation: drop2Res.value.identity.generation };
      const rep2Res = await vj.reserve(binding, 9, rep2Rec, rep2Ref, null);
      assert.equal(rep2Res.ok && rep2Res.value.revision === 10, true, `${tag}: v2 reserve with valid dropped predecessor ref succeeds`);
      // Second concurrent open intent while rep2 is prepared -> CONFLICT via admitIntentWithoutCapacity!
      assert.equal((await vj.reserve(binding, 10, mkRec('concurrent-open-v2', { createdAt: 225 }), null, null)).error.code, 'CONFLICT', `${tag}: v2 reserve refuses concurrent open intent -> CONFLICT`);

      // 4. v2 update matrix: pre-await guards, rev mismatch, missing entry, foreign-profile signed/sendMarked/cancelled refused CONFLICT while foreign reconcile dropped SUCCEEDS!
      const rBeforeUpd = vf.calls.read;
      assert.equal((await vj.update({ ...binding, chain: 'evm' }, 10, rep2Res.value.identity, rep2Res.value.record)).error.code, 'INVALID_INPUT', `${tag}: update bad binding -> INVALID_INPUT`);
      assert.equal((await vj.update(binding, 10, { ...rep2Res.value.identity, intentId: intentIdFor('other-id') }, rep2Res.value.record)).error.code, 'CONFLICT', `${tag}: update identity intentId mismatch -> CONFLICT`);
      assert.equal((await vj.update(binding, 10, { ...rep2Res.value.identity, originProfileId: 'b'.repeat(32) }, rep2Res.value.record)).error.code, 'CONFLICT', `${tag}: update identity profile mismatch -> CONFLICT`);
      assert.equal((await vj.update(binding, 10, { ...rep2Res.value.identity, binding: { ...binding, tradeId: 'b'.repeat(64) } }, rep2Res.value.record)).error.code, 'CONFLICT', `${tag}: update identity binding mismatch -> CONFLICT`);
      assert.equal((await vj.update(binding, 10, rep2Res.value.identity, { ...rep2Res.value.record, binding: { ...binding, tradeId: 'd'.repeat(64) } })).error.code, 'CONFLICT', `${tag}: update record binding mismatch -> CONFLICT`);
      assert.equal(vf.calls.read, rBeforeUpd, `${tag}: update pre-await guards made 0 vault reads`);

      assert.equal((await vj.update(binding, 99, rep2Res.value.identity, transitionIntent(rep2Res.value.record, 'cancelled', 221))).error.code, 'CONFLICT', `${tag}: update rev mismatch -> CONFLICT`);
      assert.equal((await vj.update(binding, 10, { ...rep2Res.value.identity, generation: 1 }, transitionIntent(rep2Res.value.record, 'cancelled', 221))).error.code, 'CONFLICT', `${tag}: update missing generation -> CONFLICT`);

      // Foreign profile cannot sign, sendMark, or cancel another profile's intent, BUT CAN reconcile it to 'dropped'!
      const rep2Sig = base58Encode(ed25519.sign(compilePlan(plan, bh), seller.seed));
      const rep2Signed = transitionIntent(rep2Res.value.record, 'signed', 221, { signature: rep2Sig });
      vf.setSession({ ...vf.getSession(), profileId: 'b'.repeat(32) });
      assert.equal((await vj.update(binding, 10, rep2Res.value.identity, rep2Signed)).error.code, 'CONFLICT', `${tag}: foreign profile cannot sign v2 intent -> CONFLICT`);
      assert.equal((await vj.update(binding, 10, rep2Res.value.identity, transitionIntent(rep2Res.value.record, 'cancelled', 221))).error.code, 'CONFLICT', `${tag}: foreign profile cannot cancel v2 intent -> CONFLICT`);
      // Own profile signs -> foreign profile cannot sendMark!
      vf.setSession({ ...vf.getSession(), profileId: 'a'.repeat(32) });
      assert.equal((await vj.update(binding, 10, rep2Res.value.identity, rep2Signed)).value, 11, `${tag}: own profile signs v2 intent -> rev 11`);
      vf.setSession({ ...vf.getSession(), profileId: 'b'.repeat(32) });
      assert.equal((await vj.update(binding, 11, rep2Res.value.identity, transitionIntent(rep2Signed, 'sendMarked', 222))).error.code, 'CONFLICT', `${tag}: foreign profile cannot sendMark v2 intent -> CONFLICT`);
      // Foreign profile CAN reconcile signed intent to 'dropped'!
      assert.equal((await vj.update(binding, 11, rep2Res.value.identity, transitionIntent(rep2Signed, 'dropped', 223))).value, 12, `${tag}: foreign profile reconciles signed intent to dropped -> rev 12`);
      vf.setSession({ ...vf.getSession(), profileId: 'a'.repeat(32) });

      // 5. Fill v2 journal to exact MAX_INTENTS_PER_TRADE = 32, test LIMIT_EXCEEDED (null retire), CONFLICT (ineligible retire), and SUCCESS (eligible retire)!
      // Replace the dropped rep2 first so latest same-action is cancelled!
      const rep3Rec = mkRec('rep3', { createdAt: 230, replacementOf: rep2Res.value.record.intentId });
      const rep3Res = await vj.reserve(binding, 12, rep3Rec, { originProfileId: 'a'.repeat(32), intentId: rep2Res.value.record.intentId, generation: rep2Res.value.identity.generation }, null);
      let rev = (await vj.update(binding, rep3Res.value.revision, rep3Res.value.identity, transitionIntent(rep3Res.value.record, 'cancelled', 231))).value;
      // Now we have 5 entries; add 27 more cancelled local unsigned entries to reach exact 32!
      let oldestEligibleRef = null;
      for (let i = 6; i <= MAX_INTENTS_PER_TRADE; i++) {
        const recI = mkRec(`fill-${String(i).padStart(2, '0')}`, { createdAt: 300 + i * 10 });
        const rI = await vj.reserve(binding, rev, recI, null, null);
        if (i === 6) {
          oldestEligibleRef = { originProfileId: 'a'.repeat(32), intentId: recI.intentId, generation: rI.value.identity.generation };
        }
        rev = (await vj.update(binding, rI.value.revision, rI.value.identity, transitionIntent(recI, 'cancelled', 301 + i * 10))).value;
      }
      const fullSnap = (await vj.read(binding)).value;
      assert.equal(fullSnap.entries.length, MAX_INTENTS_PER_TRADE, `${tag}: v2 journal at exact capacity 32`);

      const rec33 = mkRec('cap-33', { createdAt: 9_000 });
      // Null retire at capacity 32 -> LIMIT_EXCEEDED (checked BEFORE admitIntentWithoutCapacity even for duplicate intentId)!
      assert.equal((await vj.reserve(binding, rev, rec33, null, null)).error.code, 'LIMIT_EXCEEDED', `${tag}: reserve at capacity 32 with null retire -> LIMIT_EXCEEDED`);
      const dupAtCap = makeIntentRecord(trade, plan, { intentId: rDrop.intentId, blockhash: bh, createdAt: 9_000 });
      assert.equal((await vj.reserve(binding, rev, dupAtCap, null, null)).error.code, 'LIMIT_EXCEEDED', `${tag}: capacity-32 null-retire check precedes admitIntentWithoutCapacity (LIMIT_EXCEEDED not CONFLICT)`);
      // Ineligible retire (rDrop is a dropped predecessor!) -> CONFLICT!
      assert.equal((await vj.reserve(binding, rev, rec33, null, { originProfileId: 'a'.repeat(32), intentId: rDrop.intentId, generation: dropEntry.generation })).error.code, 'CONFLICT', `${tag}: reserve with ineligible retire target -> CONFLICT`);
      // Missing retire target -> CONFLICT!
      assert.equal((await vj.reserve(binding, rev, rec33, null, { originProfileId: 'a'.repeat(32), intentId: intentIdFor('nonexistent-retire'), generation: 1 })).error.code, 'CONFLICT', `${tag}: reserve with missing retire target -> CONFLICT`);
      // Eligible retire succeeds and keeps entries.length === 32!
      const res33 = await vj.reserve(binding, rev, rec33, null, oldestEligibleRef);
      assert.equal(res33.ok && res33.value.revision === rev + 1, true, `${tag}: reserve 33rd with eligible retirement succeeds`);
      const after33 = (await vj.read(binding)).value;
      assert.equal(after33.entries.length === MAX_INTENTS_PER_TRADE && !after33.entries.some(e => e.intent.intentId === oldestEligibleRef.intentId), true, `${tag}: retired entry removed & capacity stays 32`);

      // v2 revision capacity checks: exact MAX_RESERVATION_REVISION succeeds, > MAX_RESERVATION_REVISION & update at MAX_SAFE_INTEGER -> LIMIT_EXCEEDED!
      const entry33 = after33.entries.find(e => e.intent.intentId === rec33.intentId);
      const cancEntry = after33.entries.find(e => e.intent.state === 'cancelled');
      putRawVaultRecord(vf, binding, {
        format: SOLANA_VAULT_JOURNAL_FORMAT_V2,
        binding,
        revision: MAX_RESERVATION_REVISION,
        entries: [{ generation: cancEntry.generation, intent: cancEntry.intent, replaces: null }],
      }, { schemaVersion: 2 });
      const atMaxV2 = await vj.reserve(binding, MAX_RESERVATION_REVISION, mkRec('at-max-v2', { createdAt: 9_400 }), null, null);
      assert.equal(atMaxV2.ok && atMaxV2.value.revision === MAX_RESERVATION_REVISION + 1, true, `${tag}: v2 reserve at exact MAX_RESERVATION_REVISION succeeds`);
      putRawVaultRecord(vf, binding, {
        format: SOLANA_VAULT_JOURNAL_FORMAT_V2,
        binding,
        revision: MAX_RESERVATION_REVISION + 1,
        entries: [{ generation: cancEntry.generation, intent: cancEntry.intent, replaces: null }],
      }, { schemaVersion: 2 });
      assert.equal((await vj.reserve(binding, MAX_RESERVATION_REVISION + 1, mkRec('over-max', { createdAt: 9_500 }), null, null)).error.code, 'LIMIT_EXCEEDED', `${tag}: v2 reserve rev > MAX_RESERVATION_REVISION -> LIMIT_EXCEEDED`);
      putRawVaultRecord(vf, binding, {
        format: SOLANA_VAULT_JOURNAL_FORMAT_V2,
        binding,
        revision: Number.MAX_SAFE_INTEGER,
        entries: [{ generation: entry33.generation, intent: entry33.intent, replaces: null }],
      }, { schemaVersion: 2 });
      assert.equal((await vj.update(binding, Number.MAX_SAFE_INTEGER, res33.value.identity, transitionIntent(entry33.intent, 'cancelled', 9_005))).error.code, 'LIMIT_EXCEEDED', `${tag}: v2 update at MAX_SAFE_INTEGER -> LIMIT_EXCEEDED`);
    } finally {
      vj.dispose();
    }
  } finally {
    reader.dispose();
  }
});

// ============================================================================
// TEST 6: Seeded End-to-End Integration Loop (SolanaChainReader + plan.ts + SolanaVaultJournal + createSolanaEscrowClient)
// ============================================================================
test('PBT: seeded 8-scenario end-to-end integration across SolanaChainReader, plan.ts, SolanaVaultJournal & SolanaEscrowClient', async () => {
  const seed = 0x71a8e006;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=solana-rpv-e2e`;

  const schedule = [];
  for (const kind of ['native', 'spl']) {
    for (const migrate of [false, true]) {
      for (const path of ['release', 'refund']) {
        schedule.push({ kind, migrate, path });
      }
    }
  }
  const executed = new Set();

  for (let round = 0; round < schedule.length; round++) {
    const { kind, migrate, path } = schedule[round];
    const rTag = `${tag} round=${round} ${kind}/${migrate ? 'v2-mig' : 'v1'}/${path}`;
    const seller = randKeypair(rng);
    const buyer = randKeypair(rng);
    const orderId = randHex(rng, 32);
    const sellerNonce = randHex(rng, 32);
    const profileId = randHex(rng, 16);
    const amountBaseUnits = kind === 'spl'
      ? String(2_000_000 + Math.floor(rng() * 30_000_000))
      : String(100_000_000 + Math.floor(rng() * 800_000_000));

    const terms = makeTerms(kind, { seller: seller.address, buyer: buyer.address, orderId, sellerNonce, amountBaseUnits });
    const registry = makeRegistry();
    const cluster = makeCluster(terms, { absent: true });
    const wallet = makeWallet([seller, buyer]);
    const vf = makeVaultPort({ profileId });
    let vj = null;
    let reader = null;
    let client = null;
    try {
      vj = new SolanaVaultJournal(vf.vault, vf.session);
      reader = new SolanaChainReader({ rpc: cluster.rpc, registry, timeoutMs: 2_000, now: () => 5_000 });
      let clockNow = 1_000;
      client = createSolanaEscrowClient({
        rpc: cluster.rpc,
        sendRpc: cluster.sendRpc,
        wallet,
        journal: vj,
        registry,
        clock: { now: () => clockNow++ },
        margins: MARGINS,
        walletChain: CHAIN,
        random: n => randBytes(rng, n),
        timeoutMs: 2_000,
      });
      const trade = client.bind(bindingOf(terms), terms).value;
      const sellerSess = (await client.connect(trade, 'seller')).value;
      const buyerSess = (await client.connect(trade, 'buyer')).value;

      // Fund via real SolanaVaultJournal + verifyPlanMessage on persisted bytes!
      const fundSub = await client.fund(trade, sellerSess);
      assert.equal(fundSub.ok && fundSub.value.state === 'sent', true, `${rTag}: fund ok`);
      cluster.advance(2, 5);
      cluster.setEscrow({ state: 0, paid: 0 });
      cluster.land(fundSub.value.signature, { level: 'finalized', err: null });
      const recFund = await client.reconcile(trade);
      assert.equal(recFund.ok && recFund.value.find(r => r.intentId === fundSub.value.intentId)?.state === 'finalized', true, `${rTag}: fund finalized`);

      // Optional explicit v1 -> v2 migration backed by real SolanaVaultJournal!
      if (migrate) {
        const mp = await client.prepareJournalMigration(trade);
        assert.equal(mp.ok, true, `${rTag}: prepareJournalMigration ok`);
        const mc = await client.confirmJournalMigration(mp.value);
        assert.equal(mc.ok && mc.value.version === 2 && mc.value.entries.length === 1, true, `${rTag}: SolanaVaultJournal migrated to v2`);
      }

      // Release or Refund!
      if (path === 'refund') cluster.advance(10, 3_700);
      const exitSub = path === 'release'
        ? await client.release(trade, sellerSess)
        : await client.refund(trade, sellerSess);
      assert.equal(exitSub.ok && exitSub.value.state === 'sent', true, `${rTag}: ${path} ok`);
      cluster.advance(2, 5);
      cluster.setEscrow({ state: path === 'release' ? 1 : 2, paid: 0 });
      cluster.land(exitSub.value.signature, { level: 'finalized', err: null });
      const recExit = await client.reconcile(trade);
      assert.equal(recExit.ok && recExit.value.find(r => r.intentId === exitSub.value.intentId)?.state === 'finalized', true, `${rTag}: ${path} finalized`);

      // Check readPayout readiness before payout!
      const rpPre = await reader.readPayout(trade.binding, { generation: 0, requestSequence: 1, signal: new AbortController().signal }, trade.terms);
      assert.equal(rpPre.ok && rpPre.value.pending === (path === 'release' ? rpPre.value.buyer : rpPre.value.seller), true, `${rTag}: readPayout pending matches recipient`);

      // Payout!
      const payoutSess = path === 'release' ? buyerSess : sellerSess;
      const paySub = await client.payout(trade, payoutSess, kind === 'spl' ? { createAta: true } : {});
      assert.equal(paySub.ok && paySub.value.state === 'sent', true, `${rTag}: payout ok`);
      cluster.advance(2, 5);
      cluster.setEscrow({ state: path === 'release' ? 1 : 2, paid: 1 });
      cluster.land(paySub.value.signature, { level: 'finalized', err: null });
      const recPay = await client.reconcile(trade);
      assert.equal(recPay.ok && recPay.value.find(r => r.intentId === paySub.value.intentId)?.state === 'finalized', true, `${rTag}: payout finalized`);

      // Post-payout readiness & payoutRegressed monotonicity + verifyPlanMessage on EVERY persisted intent in SolanaVaultJournal!
      const rpPost = await reader.readPayout(trade.binding, { generation: 0, requestSequence: 2, signal: new AbortController().signal }, trade.terms);
      assert.equal(rpPost.ok && rpPost.value.pending === null && rpPost.value.buyer === null && rpPost.value.seller === null, true, `${rTag}: post-payout readPayout plans null`);
      assert.equal(payoutRegressed(rpPre.value.snapshot, rpPost.value.snapshot), false, `${rTag}: payoutRegressed false across finalized payout`);
      assert.equal(payoutRegressed(rpPost.value.snapshot, rpPre.value.snapshot), true, `${rTag}: payoutRegressed true if reverting to pre-payout snapshot`);

      const finalJs = (await client.journalState(trade)).value;
      assert.equal(finalJs.entries.length === 3 && finalJs.version === (migrate ? 2 : 1), true, `${rTag}: exact 3 persisted intents in SolanaVaultJournal`);
      for (const entry of finalJs.entries) {
        const msgBytes = Uint8Array.from(Buffer.from(entry.record.message, 'base64'));
        const shape = verifyPlanMessage(trade, entry.record.action, entry.record.expectedEscrowState, entry.record.feePayer, msgBytes);
        assert.equal(shape.action, entry.record.action, `${rTag}: verifyPlanMessage passes for persisted ${entry.record.action} intent`);
      }
      assert.equal(cluster.sendCalls.length, 3, `${rTag}: exact 3 single broadcasts (D9)`);
      executed.add(`${kind}/${migrate ? 'v2' : 'v1'}/${path}`);
    } finally {
      client?.dispose();
      reader?.dispose();
      vj?.dispose();
    }
  }

  assert.equal(executed.size, 8, `${tag}: all 8 end-to-end integration scenarios executed`);
});
