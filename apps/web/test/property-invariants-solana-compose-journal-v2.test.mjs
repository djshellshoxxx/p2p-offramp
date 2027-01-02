import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import { encodeSolanaTerms } from '../../../packages/domain/index.ts';
import { base58Encode, decodeKey, findProgramAddress } from '../../../contracts/solana/vectors/derive.mjs';
import {
  bindSolanaTrade,
} from '../../../packages/chain-solana/src/bind.ts';
import { SolanaFailure } from '../../../packages/chain-solana/src/codec.ts';
import {
  createSolanaEscrowClient,
} from '../../../packages/chain-solana/src/compose.ts';
import {
  parseSolanaIntent,
  SOLANA_INTENT_FORMAT,
  transitionIntent,
  UNKNOWN_ORIGIN,
} from '../../../packages/chain-solana/src/intent.ts';
import {
  admitIntent,
  admitIntentWithoutCapacity,
  checkedProfileId,
  checkMigrationCapacity,
  chooseRetirementCandidate,
  identityForRecord,
  loadIntents,
  MAX_INTENTS_PER_TRADE,
  migrateIntents,
  reserveIntentV2,
  storeIntent,
  storeIntentV2,
  supportsJournalMigration,
  UncertainWrite,
} from '../../../packages/chain-solana/src/journal.ts';
import { encodeBase64 } from '../../../packages/chain-solana/src/message.ts';
import {
  compilePlan,
  planRefund,
  planRelease,
  readTrustedSnapshot,
} from '../../../packages/chain-solana/src/plan.ts';
import { SolanaChainReader } from '../../../packages/chain-solana/src/reader.ts';
import {
  intentOrder,
  MAX_RESERVATION_REVISION,
} from '../../../packages/chain-solana/src/reservation.ts';
import {
  anchorBlockhash,
  applyObservation,
  cancelIntent,
  failureOf,
  isSolanaSendRpc,
  isUncertainWrite,
  markAndSend,
  MAX_PROCESSING_AGE,
  observeIntent,
  prepareIntent,
  recheckPreparedBlockhash,
  SEND_CONFIG,
  signIntent,
  summarizeTransactionError,
} from '../../../packages/chain-solana/src/submit.ts';
import { connectWalletRole } from '../../../packages/chain-solana/src/wallet.ts';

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
const SPL_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';
const SYSVAR = 'Sysvar1111111111111111111111111111111111111';
const CLOCK = 'SysvarC1ock11111111111111111111111111111111';
const RENT = 'SysvarRent111111111111111111111111111111111';
const PROGRAM_DATA = base58Encode(findProgramAddress([decodeKey(PROGRAM)], decodeKey(LOADER)).address);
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
  return keypairFromSeed(sha(ENC.encode(`pbt-solana-keypair:${label}`)));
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
    orderId: shaHex(ENC.encode(`pbt-order-${kind}`)),
    seller: key('seller-default'),
    buyer: key('buyer-default'),
    assetKind: kind,
    mint: spl ? MINT : null,
    tokenProgram: spl ? SPL_PROGRAM : null,
    privateAgreementHash: shaHex(ENC.encode('pbt-agreement')),
    capabilitiesHash: shaHex(new Uint8Array([0])),
    sellerNonce: shaHex(ENC.encode(`pbt-nonce-${kind}`)),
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

function mintBytes({ decimals = 6, initialized = 1 } = {}) {
  const out = new Uint8Array(82);
  out.set(u32(1), 0);
  out.set(decodeKey(key('mint-authority')), 4);
  out.set(u64(1_000_000_000), 36);
  out[44] = decimals;
  out[45] = initialized;
  return out;
}

const clockBytes = (slot, ts = CHAIN_TIME) => cat(u64(slot), u64(0), u64(1), u64(1), i64(ts));
const rentBytes = (lpb = 6960, threshold = '000000000000f03f') => cat(u64(lpb), fromHex(threshold), [50]);
const programBytes = (pointer = PROGRAM_DATA, tag = 2) => cat(u32(tag), decodeKey(pointer));

function programDataBytes() {
  const out = new Uint8Array(PROGRAM_DATA_LENGTH);
  out.set(u32(3), 0);
  out.set(u64(10), 4);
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
    space: data.length,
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
    ? { ...deployment, id: changes.extraDeploymentId }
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

function splitWire(wire) {
  const count = wire[0];
  return { count, signatures: wire.slice(1, 1 + 64 * count), message: wire.slice(1 + 64 * count) };
}

function makeWallet(pairs, o = {}) {
  const calls = { connect: 0, sign: [] };
  const hooks = {
    onConnect: o.onConnect ?? null,
    onSign: o.onSign ?? null,
    rejectSign: o.rejectSign ?? false,
    chains: o.chains ?? [CHAIN],
  };
  const wallet = {
    features: {
      'standard:connect': {
        version: '1.0.0',
        async connect(input) {
          calls.connect++;
          if (hooks.onConnect) await hooks.onConnect(input);
          return {
            accounts: pairs.map(pair => ({
              address: pair.address,
              publicKey: pair.publicKey,
              chains: hooks.chains,
              features: ['standard:connect', 'solana:signTransaction'],
            })),
            input,
          };
        },
      },
      'solana:signTransaction': {
        version: '1.0.0',
        supportedTransactionVersions: ['legacy', 0],
        async signTransaction(...inputs) {
          calls.sign.push(inputs);
          if (hooks.onSign) await hooks.onSign(inputs);
          if (hooks.rejectSign) throw Object.assign(new Error('declined'), { code: 4001 });
          const [input] = inputs;
          const { message } = splitWire(input.transaction);
          const signer = pairs.find(pair => pair.address === input.account.address);
          const signature = ed25519.sign(message, signer.seed);
          const wire = Uint8Array.from([1, ...signature, ...message]);
          return [{ signedTransaction: wire }];
        },
      },
    },
  };
  return { wallet, calls, hooks };
}

const keyOf = binding => `${binding.networkId}|${binding.deploymentId}|${binding.tradeId}`;
const portFailure = code => ({
  ok: false,
  error: { code, retryable: false, action: 'none', correlationId: '0', messageKey: '' },
});

/** Dual-mode v1/v2 CAS in-memory journal port supporting reserve/update/migrate + injectable hooks. */
function makeJournal(o = {}) {
  let profile = o.profileId ?? 'a'.repeat(32);
  let profileThrow = false;
  const initialVersion = o.version ?? 1;
  const store = new Map();
  const writes = [];
  const hooks = {
    onRead: o.onRead ?? null,
    onWrite: o.onWrite ?? null,
    onReserve: o.onReserve ?? null,
    onUpdate: o.onUpdate ?? null,
    onMigrate: o.onMigrate ?? null,
  };
  const slotOf = binding => {
    const k = keyOf(binding);
    let cur = store.get(k);
    if (!cur) {
      cur = initialVersion === 2
        ? { version: 2, revision: 1, entries: new Map() }
        : { version: 1, revision: 0, records: new Map() };
      store.set(k, cur);
    }
    return cur;
  };
  const sortedV2Entries = cur =>
    [...cur.entries.values()]
      .sort((a, b) => intentOrder(a.intent, b.intent))
      .map(e => structuredClone(e));

  const journal = {
    profileId() {
      if (profileThrow) throw new Error('locked');
      return profile;
    },
    async read(binding, signal) {
      if (hooks.onRead) {
        const res = await hooks.onRead(binding, signal);
        if (res !== undefined) return res;
      }
      const cur = slotOf(binding);
      if (cur.version === 2) {
        return { ok: true, value: { version: 2, revision: cur.revision, entries: sortedV2Entries(cur) } };
      }
      return {
        ok: true,
        value: { revision: cur.revision, records: [...cur.records.values()].map(r => structuredClone(r)) },
      };
    },
    async write(binding, expectedRevision, record, signal) {
      writes.push({ op: 'write', state: record.state, expectedRevision, intentId: record.intentId });
      if (hooks.onWrite) {
        const res = await hooks.onWrite(binding, expectedRevision, record, signal);
        if (res !== undefined) return res;
      }
      const cur = slotOf(binding);
      if (cur.version !== 1) return portFailure('UNSUPPORTED_VERSION');
      if (cur.revision !== expectedRevision) return portFailure('CONFLICT');
      cur.records.set(record.intentId, structuredClone(record));
      cur.revision++;
      return { ok: true, value: cur.revision };
    },
  };

  if (o.withV2 !== false) {
    journal.reserve = async (binding, expectedRevision, prepared, replaces, retire, signal) => {
      writes.push({ op: 'reserve', state: prepared.state, expectedRevision, intentId: prepared.intentId, replaces, retire });
      if (hooks.onReserve) {
        const res = await hooks.onReserve(binding, expectedRevision, prepared, replaces, retire, signal);
        if (res !== undefined) return res;
      }
      const cur = slotOf(binding);
      if (cur.version !== 2) return portFailure('UNSUPPORTED_VERSION');
      if (cur.revision !== expectedRevision) return portFailure('CONFLICT');
      if (retire !== null) {
        const found = cur.entries.get(retire.intentId);
        if (!found || found.generation !== retire.generation || found.intent.originProfileId !== retire.originProfileId) {
          return portFailure('CONFLICT');
        }
        cur.entries.delete(retire.intentId);
      }
      const list = [...cur.entries.values()].map(e => e.intent);
      admitIntent(list, prepared);
      cur.revision++;
      const generation = cur.revision;
      const storedRecord = structuredClone(prepared);
      cur.entries.set(storedRecord.intentId, {
        generation,
        intent: storedRecord,
        replaces: replaces === null ? null : structuredClone(replaces),
      });
      return {
        ok: true,
        value: {
          identity: {
            binding: structuredClone(binding),
            originProfileId: storedRecord.originProfileId,
            intentId: storedRecord.intentId,
            generation,
          },
          record: structuredClone(storedRecord),
          revision: cur.revision,
        },
      };
    };
    journal.update = async (binding, expectedRevision, identity, next, signal) => {
      writes.push({ op: 'update', state: next.state, expectedRevision, intentId: next.intentId, generation: identity.generation });
      if (hooks.onUpdate) {
        const res = await hooks.onUpdate(binding, expectedRevision, identity, next, signal);
        if (res !== undefined) return res;
      }
      const cur = slotOf(binding);
      if (cur.version !== 2) return portFailure('UNSUPPORTED_VERSION');
      if (cur.revision !== expectedRevision) return portFailure('CONFLICT');
      const existing = cur.entries.get(identity.intentId);
      if (!existing || existing.generation !== identity.generation || existing.intent.originProfileId !== identity.originProfileId) {
        return portFailure('CONFLICT');
      }
      existing.intent = structuredClone(next);
      cur.revision++;
      return { ok: true, value: cur.revision };
    };
  }

  if (o.withMigrate !== false && o.withV2 !== false) {
    journal.migrate = async (binding, expectedRevision, signal) => {
      writes.push({ op: 'migrate', expectedRevision });
      if (hooks.onMigrate) {
        const res = await hooks.onMigrate(binding, expectedRevision, signal);
        if (res !== undefined) return res;
      }
      const cur = slotOf(binding);
      if (cur.version !== 1 || cur.revision !== expectedRevision) return portFailure('CONFLICT');
      const sorted = [...cur.records.values()].sort(intentOrder);
      const entries = new Map();
      const idToGen = new Map();
      let gen = expectedRevision;
      for (const rec of sorted) {
        gen++;
        idToGen.set(rec.intentId, gen);
      }
      for (const rec of sorted) {
        const g = idToGen.get(rec.intentId);
        let replaces = null;
        if (rec.replacementOf !== null) {
          const orig = sorted.find(x => x.intentId === rec.replacementOf);
          if (orig) {
            replaces = {
              originProfileId: orig.originProfileId,
              intentId: orig.intentId,
              generation: idToGen.get(orig.intentId),
            };
          }
        }
        entries.set(rec.intentId, { generation: g, intent: structuredClone(rec), replaces });
      }
      const nextRev = expectedRevision + sorted.length + 1;
      const nextSlot = { version: 2, revision: nextRev, entries };
      store.set(keyOf(binding), nextSlot);
      return { ok: true, value: { version: 2, revision: nextRev, entries: sortedV2Entries(nextSlot) } };
    };
  }

  return {
    journal,
    writes,
    hooks,
    slotOf,
    setProfile(next) { profile = next; },
    setProfileThrow(flag) { profileThrow = flag; },
    records(binding) {
      const cur = slotOf(binding);
      return cur.version === 2 ? sortedV2Entries(cur).map(e => e.intent) : [...cur.records.values()];
    },
  };
}

function makeCluster(terms, o = {}) {
  const pda = escrowPda(terms.seller, terms.sellerNonce);
  const spl = terms.assetKind === 'spl';
  const vault = spl ? vaultPda(pda.address).address : null;
  const accounts = new Map([
    [PROGRAM, account(programBytes(), LOADER, { executable: true })],
    [PROGRAM_DATA, account(programDataBytes(), LOADER)],
    [CLOCK, account(clockBytes(o.slot ?? SLOT, CHAIN_TIME), SYSVAR)],
    [RENT, account(rentBytes(), SYSVAR)],
  ]);
  if (spl) accounts.set(MINT, account(mintBytes(), SPL_PROGRAM));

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
    sendBehavior: o.sendBehavior ?? null,
    heightOf: slot => slot - HEIGHT_OFFSET,
    hashOf(slot) {
      const hash = key(`pbt-block-${slot}`);
      hashSlots.set(hash, slot);
      return hash;
    },
    get height() {
      return cluster.heightOf(cluster.slot);
    },
    sync() {
      world.slot = cluster.slot;
      world.accounts.set(CLOCK, account(clockBytes(cluster.slot, cluster.time), SYSVAR));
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
        const vAmt = paid ? 0 : amount;
        world.accounts.set(vault, account(tokenBytes({ owner: pda.address, amount: vAmt }), SPL_PROGRAM));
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
            return { blockhash: cluster.hashOf(s), blockHeight: cluster.heightOf(s), parentSlot: s - 1 };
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
        cluster.sendCalls.push({ wireBase64, options, rpcOptions: rpcOpts });
        if (cluster.handle) {
          const v = await cluster.handle(
            { method: 'sendTransaction', params: [wireBase64, rpcOpts], signal: options.signal },
            cluster,
          );
          if (v !== undefined) return v;
        }
        const params = [wireBase64, rpcOpts];
        cluster.sent.push(params);
        if (cluster.sendBehavior) return cluster.sendBehavior(params, cluster);
        return cluster.lastSentSignature();
      },
    },
  };
  if (!o.absent) cluster.setEscrow(o.escrow ?? {});
  cluster.sync();
  return cluster;
}

function makeDirectContext(rng, kind = 'native', o = {}) {
  const seller = o.seller ?? keypair('ctx-seller');
  const buyer = o.buyer ?? keypair('ctx-buyer');
  const terms = makeTerms(kind, { seller: seller.address, buyer: buyer.address, ...o.termsChanges });
  const registry = makeRegistry(o.registryChanges);
  const binding = bindingOf(terms);
  const boundRes = bindSolanaTrade(registry, binding, terms);
  assert.equal(boundRes.ok, true, 'seed=0x61a7e000 tag=ctx-setup: bindSolanaTrade');
  const trade = boundRes.value;
  const cluster = makeCluster(terms, o.clusterOptions);
  const jf = makeJournal(o.journalOptions);
  const wf = makeWallet([seller, buyer], o.walletOptions);
  const clock = { now: o.now ?? 1_000 };
  const reader = new SolanaChainReader({ rpc: cluster.rpc, registry, timeoutMs: 2_000, now: () => clock.now });
  const context = {
    rpc: cluster.rpc,
    sendRpc: cluster.sendRpc,
    journal: jf.journal,
    clock: { now: () => clock.now },
    random: n => randBytes(rng, n),
    timeoutMs: o.timeoutMs ?? 2_000,
    floors: new Map(),
    assertActive: o.assertActive,
  };
  return {
    seller,
    buyer,
    terms,
    registry,
    binding,
    trade,
    cluster,
    jf,
    wf,
    clock,
    reader,
    context,
    close() { reader.dispose(); },
  };
}

function setupClientEnv(rng, kind = 'native', o = {}) {
  const seller = o.seller ?? keypair('client-seller');
  const buyer = o.buyer ?? keypair('client-buyer');
  const terms = makeTerms(kind, { seller: seller.address, buyer: buyer.address, ...o.termsChanges });
  const registry = makeRegistry(o.registryChanges);
  const cluster = makeCluster(terms, o.clusterOptions);
  const jf = makeJournal(o.journalOptions);
  const wf = makeWallet([seller, buyer], o.walletOptions);
  const clock = { now: o.now ?? 1_000 };
  const client = createSolanaEscrowClient({
    rpc: o.rpc ?? cluster.rpc,
    sendRpc: o.sendRpc ?? cluster.sendRpc,
    wallet: wf.wallet,
    journal: jf.journal,
    registry,
    clock: { now: () => clock.now++ },
    margins: o.margins ?? MARGINS,
    walletChain: o.walletChain ?? CHAIN,
    random: n => randBytes(rng, n),
    timeoutMs: o.timeoutMs ?? 2_000,
  });
  const bound = client.bind(bindingOf(terms), terms);
  assert.equal(bound.ok, true, 'seed=0x61a7e000 tag=client-setup: client.bind');
  return {
    seller,
    buyer,
    terms,
    registry,
    cluster,
    jf,
    wf,
    clock,
    client,
    trade: bound.value,
    binding: bindingOf(terms),
    close() { client.dispose(); },
  };
}

function makeIntentForPlan(trade, plan, {
  intentId,
  blockhash,
  blockhashSlot = SLOT,
  lastValidBlockHeight = SLOT - HEIGHT_OFFSET + MAX_PROCESSING_AGE,
  profileId = 'a'.repeat(32),
  createdAt = 1_000,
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
    updatedAt: createdAt,
  });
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

async function expectUncertainWrite(work, msg) {
  let caught = null;
  try {
    await work();
  } catch (err) {
    caught = err;
  }
  assert.equal(caught instanceof UncertainWrite, true, `${msg} (expected UncertainWrite, got ${String(caught)})`);
  assert.equal(caught.name, 'UncertainWrite', `${msg} (name UncertainWrite)`);
  assert.equal(isUncertainWrite(caught), true, `${msg} (isUncertainWrite)`);
  assert.equal(caught.code, 'UNAVAILABLE', `${msg} (code UNAVAILABLE)`);
  return caught;
}

// ============================================================================
// TEST 1: journal.ts Complete v1/v2 CAS, Identity, Migration & Admission Matrix
// ============================================================================
test('PBT: journal.ts v1/v2 loadIntents, storeIntent, reserveIntentV2, storeIntentV2, migrateIntents & admission invariants', async () => {
  const seed = 0x61a7e001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=solana-journal`;

  const ctx = makeDirectContext(rng, 'native', { journalOptions: { version: 1 } });
  try {
    // 1. supportsJournalMigration requires reserve + update + migrate functions!
    assert.equal(supportsJournalMigration(ctx.jf.journal), true, `${tag}: full v2+migrate port supported`);
    assert.equal(supportsJournalMigration({ ...ctx.jf.journal, migrate: undefined }), false, `${tag}: missing migrate unsupported`);
    assert.equal(supportsJournalMigration({ ...ctx.jf.journal, reserve: undefined }), false, `${tag}: missing reserve unsupported`);
    assert.equal(supportsJournalMigration({ ...ctx.jf.journal, update: undefined }), false, `${tag}: missing update unsupported`);

    // 2. checkedProfileId accepts valid 32-hex non-zero, refuses invalid/uppercase/zero/throwing -> LOCKED!
    assert.equal(checkedProfileId(ctx.jf.journal), 'a'.repeat(32), `${tag}: valid profileId accepted`);
    for (const badId of [UNKNOWN_ORIGIN, 'A'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), 'g'.repeat(32), 123, null]) {
      ctx.jf.setProfile(badId);
      await expectSolanaFailure(() => checkedProfileId(ctx.jf.journal), 'LOCKED', `${tag}: bad profileId ${String(badId)} -> LOCKED`);
    }
    ctx.jf.setProfileThrow(true);
    await expectSolanaFailure(() => checkedProfileId(ctx.jf.journal), 'LOCKED', `${tag}: throwing profileId -> LOCKED`);
    ctx.jf.setProfileThrow(false);
    ctx.jf.setProfile('a'.repeat(32));

    // Build a genuine release plan & intent for fixtures!
    const snapRes = await readTrustedSnapshot(ctx.reader, ctx.trade, { generation: 0, requestSequence: 1, signal: new AbortController().signal });
    assert.equal(snapRes.ok, true, `${tag}: trusted snapshot read`);
    const planRes = planRelease(ctx.trade, snapRes.value, 'seller', MARGINS);
    assert.equal(planRes.ok, true, `${tag}: release plan built`);
    const plan = planRes.value;
    const mkIntent = (suffix, opts = {}) => makeIntentForPlan(ctx.trade, plan, {
      intentId: intentIdFor(`pbt-j1:${suffix}:${randHex(rng, 8)}`),
      blockhash: ctx.cluster.hashOf(SLOT),
      ...opts,
    });

    // 3. loadIntents v1/v2 error & integrity matrix!
    const emptyV1 = await loadIntents(ctx.jf.journal, ctx.trade);
    assert.equal(emptyV1.version === 1 && emptyV1.revision === 0 && emptyV1.records.length === 0, true, `${tag}: loadIntents v1 revision=0 boundary accepted`);

    ctx.jf.hooks.onRead = async () => { throw new Error('boom'); };
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'UNAVAILABLE', `${tag}: read throw -> UNAVAILABLE`);
    ctx.jf.hooks.onRead = async () => { throw new SolanaFailure('LOCKED'); };
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'LOCKED', `${tag}: read SolanaFailure preserved`);
    ctx.jf.hooks.onRead = async () => portFailure('TIMEOUT');
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'TIMEOUT', `${tag}: read known CoreErrorCode preserved`);
    ctx.jf.hooks.onRead = async () => portFailure('UNKNOWN_CODE');
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'UNAVAILABLE', `${tag}: read unknown code -> UNAVAILABLE`);
    // J11: accessor getter on error.code -> INTEGRITY_FAILURE (not CONFLICT/UNAVAILABLE)!
    const getterErrObj = {};
    Object.defineProperty(getterErrObj, 'code', { enumerable: true, get() { return 'CONFLICT'; } });
    ctx.jf.hooks.onRead = async () => ({ ok: false, error: getterErrObj });
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'INTEGRITY_FAILURE', `${tag}: accessor error.code -> INTEGRITY_FAILURE`);
    ctx.jf.hooks.onRead = async () => ({ ok: false, error: null });
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'INTEGRITY_FAILURE', `${tag}: null error object -> INTEGRITY_FAILURE`);
    // J12 & J13: truthy non-bool ok with valid snapshot & falsy non-bool ok=0 with valid TIMEOUT error -> INTEGRITY_FAILURE!
    ctx.jf.hooks.onRead = async () => ({ ok: 'yes', value: { revision: 0, records: [] } });
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'INTEGRITY_FAILURE', `${tag}: truthy non-bool ok -> INTEGRITY_FAILURE`);
    ctx.jf.hooks.onRead = async () => ({ ok: 0, error: { code: 'TIMEOUT' } });
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'INTEGRITY_FAILURE', `${tag}: falsy non-bool ok=0 -> INTEGRITY_FAILURE`);
    ctx.jf.hooks.onRead = async () => ({ ok: true, value: null });
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'INTEGRITY_FAILURE', `${tag}: null snapshot -> INTEGRITY_FAILURE`);
    ctx.jf.hooks.onRead = async () => ({ ok: true, value: { revision: -1, records: [] } });
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'INTEGRITY_FAILURE', `${tag}: negative revision -> INTEGRITY_FAILURE`);
    ctx.jf.hooks.onRead = async () => ({ ok: true, value: { revision: 1.5, records: [] } });
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'INTEGRITY_FAILURE', `${tag}: float revision -> INTEGRITY_FAILURE`);
    ctx.jf.hooks.onRead = async () => ({ ok: true, value: { version: 3, revision: 1, entries: [] } });
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'UNSUPPORTED_VERSION', `${tag}: version=3 -> UNSUPPORTED_VERSION`);
    ctx.jf.hooks.onRead = async () => ({ ok: true, value: { version: 1, revision: 0, records: [] } });
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'UNSUPPORTED_VERSION', `${tag}: explicit version=1 -> UNSUPPORTED_VERSION`);
    // Getter trap on optionalOwn('version') -> INTEGRITY_FAILURE!
    const getterSnap = { revision: 0, records: [] };
    Object.defineProperty(getterSnap, 'version', { get() { return undefined; } });
    ctx.jf.hooks.onRead = async () => ({ ok: true, value: getterSnap });
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'INTEGRITY_FAILURE', `${tag}: accessor version -> INTEGRITY_FAILURE`);
    // v1 invalid intent, UNSUPPORTED_VERSION intent, duplicate intentId, 33 DISTINCT oversized records (J33), foreign trade & wrong genesis (J35)!
    const recDup = mkIntent('dup');
    ctx.jf.hooks.onRead = async () => ({ ok: true, value: { revision: 1, records: [{ ...recDup, format: 'solana-intent-v99' }] } });
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'UNSUPPORTED_VERSION', `${tag}: unknown intent format -> UNSUPPORTED_VERSION`);
    ctx.jf.hooks.onRead = async () => ({ ok: true, value: { revision: 1, records: [{ format: SOLANA_INTENT_FORMAT, bad: true }] } });
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'INTEGRITY_FAILURE', `${tag}: corrupt v1 intent -> INTEGRITY_FAILURE`);
    ctx.jf.hooks.onRead = async () => ({ ok: true, value: { revision: 1, records: [recDup, recDup] } });
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'INTEGRITY_FAILURE', `${tag}: duplicate v1 intentId -> INTEGRITY_FAILURE`);
    const distinct33 = Array.from({ length: MAX_INTENTS_PER_TRADE + 1 }, (_, i) => mkIntent(`ov_${i}`));
    ctx.jf.hooks.onRead = async () => ({ ok: true, value: { revision: 1, records: distinct33 } });
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'INTEGRITY_FAILURE', `${tag}: >MAX_INTENTS_PER_TRADE distinct v1 records -> INTEGRITY_FAILURE`);
    const wrongGenRec = parseSolanaIntent({ ...recDup, genesisHash: key('wrong-v1-genesis') });
    const foreignTradeRec = parseSolanaIntent({ ...recDup, binding: { ...ctx.trade.binding, tradeId: 'd'.repeat(64) } });
    ctx.jf.hooks.onRead = async () => ({ ok: true, value: { revision: 1, records: [wrongGenRec] } });
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'WRONG_CHAIN', `${tag}: v1 record wrong genesisHash -> WRONG_CHAIN`);
    ctx.jf.hooks.onRead = async () => ({ ok: true, value: { revision: 1, records: [foreignTradeRec] } });
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'CONFLICT', `${tag}: v1 record foreign trade binding -> CONFLICT`);
    // v2 snapshot with extra key (INTEGRITY_FAILURE) & v2 entry with matching binding + wrong genesisHash (J31 -> WRONG_CHAIN)!
    ctx.jf.hooks.onRead = async () => ({ ok: true, value: { version: 2, revision: 1, entries: [], extra: 1 } });
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'INTEGRITY_FAILURE', `${tag}: v2 snapshot extra key -> INTEGRITY_FAILURE`);
    ctx.jf.hooks.onRead = async () => ({
      ok: true,
      value: { version: 2, revision: 2, entries: [{ generation: 1, intent: wrongGenRec, replaces: null }] },
    });
    await expectSolanaFailure(() => loadIntents(ctx.jf.journal, ctx.trade), 'WRONG_CHAIN', `${tag}: v2 entry wrong genesisHash -> WRONG_CHAIN`);
    ctx.jf.hooks.onRead = null;

    // 4. storeIntent (v1 CAS) happy, UncertainWrite (throw + all 4 UNCERTAIN codes), definite refusal, non-increasing revision!
    const rec1 = mkIntent('r1', { createdAt: 100 });
    const rev1 = await storeIntent(ctx.jf.journal, ctx.trade, 0, rec1);
    assert.equal(rev1, 1, `${tag}: v1 storeIntent advances revision 0 -> 1`);

    const loadedV1 = await loadIntents(ctx.jf.journal, ctx.trade);
    assert.equal(loadedV1.version === 1 && loadedV1.revision === 1 && loadedV1.records.length === 1 && loadedV1.reservations.length === 0, true, `${tag}: loadIntents v1 snapshot valid`);
    assert.equal(Object.isFrozen(loadedV1) && Object.isFrozen(loadedV1.records) && Object.isFrozen(loadedV1.reservations), true, `${tag}: loaded v1 snapshot frozen`);
    assert.equal(identityForRecord(loadedV1, loadedV1.records[0]), null, `${tag}: v1 identityForRecord returns null`);
    await expectSolanaFailure(() => identityForRecord(loadedV1, structuredClone(loadedV1.records[0])), 'INTEGRITY_FAILURE', `${tag}: cloned record fails identityForRecord`);
    assert.equal(chooseRetirementCandidate(loadedV1, 'a'.repeat(32)), null, `${tag}: v1 chooseRetirementCandidate always null`);

    ctx.jf.hooks.onWrite = async () => { throw new Error('disk'); };
    await expectUncertainWrite(() => storeIntent(ctx.jf.journal, ctx.trade, 1, rec1), `${tag}: write throw -> UncertainWrite`);
    for (const uCode of ['UNAVAILABLE', 'TIMEOUT', 'CANCELLED', 'BROADCAST_UNKNOWN']) {
      ctx.jf.hooks.onWrite = async () => portFailure(uCode);
      await expectUncertainWrite(() => storeIntent(ctx.jf.journal, ctx.trade, 1, rec1), `${tag}: write ${uCode} -> UncertainWrite`);
    }
    ctx.jf.hooks.onWrite = async () => portFailure('CONFLICT');
    const confErr = await expectSolanaFailure(() => storeIntent(ctx.jf.journal, ctx.trade, 1, rec1), 'CONFLICT', `${tag}: write CONFLICT -> SolanaFailure`);
    assert.equal(isUncertainWrite(confErr), false, `${tag}: definite CONFLICT is not UncertainWrite`);
    ctx.jf.hooks.onWrite = async () => ({ ok: true, value: 1 });
    await expectSolanaFailure(() => storeIntent(ctx.jf.journal, ctx.trade, 1, rec1), 'INTEGRITY_FAILURE', `${tag}: next === expectedRevision -> INTEGRITY_FAILURE`);
    ctx.jf.hooks.onWrite = async () => ({ ok: true, value: 0 });
    await expectSolanaFailure(() => storeIntent(ctx.jf.journal, ctx.trade, 1, rec1), 'INTEGRITY_FAILURE', `${tag}: next < expectedRevision -> INTEGRITY_FAILURE`);
    ctx.jf.hooks.onWrite = null;

    // 5. checkMigrationCapacity exact boundary (unresolved vs terminal records) & migrateIntents refusal + happy path!
    const canc1 = transitionIntent(rec1, 'cancelled', 105);
    const rev1Canc = await storeIntent(ctx.jf.journal, ctx.trade, 1, canc1);
    assert.equal(rev1Canc, 2, `${tag}: cancel rec1 in v1`);
    // 1 terminal record -> needs records.length + 1 + 0 = 2; exact MAX_SAFE_INTEGER - 2 passes, MAX_SAFE_INTEGER - 1 fails!
    checkMigrationCapacity(Number.MAX_SAFE_INTEGER - 2, [canc1]);
    await expectSolanaFailure(() => checkMigrationCapacity(Number.MAX_SAFE_INTEGER - 1, [canc1]), 'LIMIT_EXCEEDED', `${tag}: migration capacity exceeded for 1 terminal record`);
    // 1 unresolved record -> needs records.length + 1 + 1 = 3; exact MAX_SAFE_INTEGER - 3 passes, MAX_SAFE_INTEGER - 2 fails!
    checkMigrationCapacity(Number.MAX_SAFE_INTEGER - 3, [rec1]);
    await expectSolanaFailure(() => checkMigrationCapacity(Number.MAX_SAFE_INTEGER - 2, [rec1]), 'LIMIT_EXCEEDED', `${tag}: migration capacity accounts for unresolved record`);

    // J91: migrateIntents without migrate port fails UNSUPPORTED_VERSION with 0 read calls!
    let migReadCount = 0;
    ctx.jf.hooks.onRead = async () => { migReadCount++; return undefined; };
    await expectSolanaFailure(() => migrateIntents({ ...ctx.jf.journal, migrate: undefined }, ctx.trade, 2), 'UNSUPPORTED_VERSION', `${tag}: migrate without port -> UNSUPPORTED_VERSION`);
    assert.equal(migReadCount, 0, `${tag}: migrate without port performs 0 read calls`);
    ctx.jf.hooks.onRead = null;

    // J73: migrateIntents revision mismatch fails CONFLICT with 0 migrate writes!
    const writesBeforeMigRev = ctx.jf.writes.length;
    await expectSolanaFailure(() => migrateIntents(ctx.jf.journal, ctx.trade, 99), 'CONFLICT', `${tag}: migrate revision mismatch -> CONFLICT`);
    assert.equal(ctx.jf.writes.length, writesBeforeMigRev, `${tag}: migrate revision mismatch performs 0 migrate writes`);

    // J75: migrateIntents checks checkMigrationCapacity before calling migrate (unresolved at MAX_SAFE_INTEGER-2 -> LIMIT_EXCEEDED with 0 writes)!
    ctx.jf.hooks.onRead = async () => ({ ok: true, value: { revision: Number.MAX_SAFE_INTEGER - 2, records: [rec1] } });
    const writesBeforeCap = ctx.jf.writes.length;
    await expectSolanaFailure(() => migrateIntents(ctx.jf.journal, ctx.trade, Number.MAX_SAFE_INTEGER - 2), 'LIMIT_EXCEEDED', `${tag}: migrateIntents unresolved capacity exceeded -> LIMIT_EXCEEDED`);
    assert.equal(ctx.jf.writes.length, writesBeforeCap, `${tag}: migrateIntents capacity refusal performs 0 migrate writes`);
    ctx.jf.hooks.onRead = null;

    // Second supportsJournalMigration check mutated during read -> UNSUPPORTED_VERSION!
    const mutPort = { ...ctx.jf.journal };
    ctx.jf.hooks.onRead = async () => {
      mutPort.migrate = undefined;
      return { ok: true, value: { revision: 2, records: [canc1] } };
    };
    await expectSolanaFailure(() => migrateIntents(mutPort, ctx.trade, 2), 'UNSUPPORTED_VERSION', `${tag}: migrate revoked mid-read -> UNSUPPORTED_VERSION`);
    ctx.jf.hooks.onRead = null;

    // Migrate response integrity faults: wrong version, wrong revision, wrong records, wrong generation, uncertain throw!
    ctx.jf.hooks.onMigrate = async () => { throw new Error('crash'); };
    await expectUncertainWrite(() => migrateIntents(ctx.jf.journal, ctx.trade, 2), `${tag}: migrate throw -> UncertainWrite`);
    ctx.jf.hooks.onMigrate = async () => ({ ok: true, value: { revision: 4, records: [canc1] } });
    await expectSolanaFailure(() => migrateIntents(ctx.jf.journal, ctx.trade, 2), 'INTEGRITY_FAILURE', `${tag}: migrate returning v1 -> INTEGRITY_FAILURE`);
    ctx.jf.hooks.onMigrate = async () => ({ ok: true, value: { version: 2, revision: 5, entries: [{ generation: 3, intent: canc1, replaces: null }] } });
    await expectSolanaFailure(() => migrateIntents(ctx.jf.journal, ctx.trade, 2), 'INTEGRITY_FAILURE', `${tag}: migrate wrong revision -> INTEGRITY_FAILURE`);
    ctx.jf.hooks.onMigrate = async () => ({ ok: true, value: { version: 2, revision: 4, entries: [{ generation: 4, intent: canc1, replaces: null }] } });
    await expectSolanaFailure(() => migrateIntents(ctx.jf.journal, ctx.trade, 2), 'INTEGRITY_FAILURE', `${tag}: migrate wrong generation -> INTEGRITY_FAILURE`);
    ctx.jf.hooks.onMigrate = async () => ({ ok: true, value: { version: 2, revision: 4, entries: [{ generation: 3, intent: { ...canc1, updatedAt: 999 }, replaces: null }] } });
    await expectSolanaFailure(() => migrateIntents(ctx.jf.journal, ctx.trade, 2), 'INTEGRITY_FAILURE', `${tag}: migrate mutated record -> INTEGRITY_FAILURE`);
    ctx.jf.hooks.onMigrate = null;

    // Happy migration v1 (rev 2, 1 record) -> v2 (rev 4, gen 3), frozen (J32)!
    const migrated = await migrateIntents(ctx.jf.journal, ctx.trade, 2);
    assert.equal(migrated.version === 2 && migrated.revision === 4 && migrated.records.length === 1 && migrated.reservations[0].generation === 3, true, `${tag}: migrateIntents v1 -> v2 succeeds`);
    assert.equal(Object.isFrozen(migrated) && Object.isFrozen(migrated.records) && Object.isFrozen(migrated.reservations), true, `${tag}: migrated v2 snapshot deeply frozen`);
    // J74: migrating already-v2 journal -> CONFLICT with 0 migrate writes!
    const writesBeforeMigV2 = ctx.jf.writes.length;
    await expectSolanaFailure(() => migrateIntents(ctx.jf.journal, ctx.trade, 4), 'CONFLICT', `${tag}: migrate on v2 journal -> CONFLICT`);
    assert.equal(ctx.jf.writes.length, writesBeforeMigV2, `${tag}: migrate on v2 journal performs 0 migrate writes`);
    // identityForRecord on v2 returns exact identity; missing reservation entry fails!
    const idMig = identityForRecord(migrated, migrated.records[0]);
    assert.equal(idMig !== null && idMig.generation === 3 && idMig.intentId === canc1.intentId, true, `${tag}: v2 identityForRecord returns exact identity`);
    await expectSolanaFailure(() => identityForRecord({ ...migrated, reservations: [] }, migrated.records[0]), 'INTEGRITY_FAILURE', `${tag}: v2 loaded missing reservation -> INTEGRITY_FAILURE`);

    // 6. reserveIntentV2 & storeIntentV2 exhaustive refusal & happy matrix!
    const rec2 = mkIntent('r2', { createdAt: 200 });
    await expectSolanaFailure(() => reserveIntentV2({ ...ctx.jf.journal, reserve: undefined }, ctx.trade, 4, rec2, null, null), 'UNSUPPORTED_VERSION', `${tag}: reserve without reserve port -> UNSUPPORTED_VERSION`);
    await expectSolanaFailure(() => reserveIntentV2({ ...ctx.jf.journal, update: undefined }, ctx.trade, 4, rec2, null, null), 'UNSUPPORTED_VERSION', `${tag}: reserve without update port -> UNSUPPORTED_VERSION`);
    await expectSolanaFailure(() => reserveIntentV2(ctx.jf.journal, ctx.trade, MAX_RESERVATION_REVISION + 1, rec2, null, null), 'LIMIT_EXCEEDED', `${tag}: reserve expected > MAX_RESERVATION_REVISION -> LIMIT_EXCEEDED`);

    // J50, J97, J98: reserveIntentV2 pre-write verification catches wrong genesis/foreign trade & malformed replaces/retire with 0 writes!
    const writesBeforeResVerify = ctx.jf.writes.length;
    const rec2WrongGen = parseSolanaIntent({ ...rec2, genesisHash: key('wrong-res-genesis') });
    const rec2ForeignTrade = parseSolanaIntent({ ...rec2, binding: { ...ctx.trade.binding, tradeId: 'c'.repeat(64) } });
    ctx.jf.hooks.onReserve = async () => ({
      ok: true,
      value: {
        identity: { binding: ctx.trade.binding, originProfileId: rec2.originProfileId, intentId: rec2.intentId, generation: 5 },
        record: rec2,
        revision: 5,
      },
    });
    await expectSolanaFailure(() => reserveIntentV2(ctx.jf.journal, ctx.trade, 4, rec2WrongGen, null, null), 'WRONG_CHAIN', `${tag}: reserveIntentV2 wrong genesis -> WRONG_CHAIN`);
    await expectSolanaFailure(() => reserveIntentV2(ctx.jf.journal, ctx.trade, 4, rec2ForeignTrade, null, null), 'CONFLICT', `${tag}: reserveIntentV2 foreign trade -> CONFLICT`);
    await expectSolanaFailure(
      () => reserveIntentV2(ctx.jf.journal, ctx.trade, 4, rec2, { originProfileId: 'a'.repeat(32), intentId: rec2.intentId, generation: 0 }, null),
      'INVALID_INPUT',
      `${tag}: J97 reserveIntentV2 malformed replaces ref -> INVALID_INPUT`,
    );
    await expectSolanaFailure(
      () => reserveIntentV2(ctx.jf.journal, ctx.trade, 4, rec2, null, { originProfileId: 'a'.repeat(32), intentId: rec2.intentId, generation: 0 }),
      'INVALID_INPUT',
      `${tag}: J98 reserveIntentV2 malformed retire ref -> INVALID_INPUT`,
    );
    assert.equal(ctx.jf.writes.length, writesBeforeResVerify, `${tag}: reserveIntentV2 pre-write verification performs 0 writes`);
    ctx.jf.hooks.onReserve = null;

    // J51: reserveIntentV2 at exact MAX_RESERVATION_REVISION boundary succeeds!
    ctx.jf.hooks.onReserve = async () => ({
      ok: true,
      value: {
        identity: { binding: ctx.trade.binding, originProfileId: rec2.originProfileId, intentId: rec2.intentId, generation: MAX_RESERVATION_REVISION + 1 },
        record: rec2,
        revision: MAX_RESERVATION_REVISION + 1,
      },
    });
    const maxResOk = await reserveIntentV2(ctx.jf.journal, ctx.trade, MAX_RESERVATION_REVISION, rec2, null, null);
    assert.equal(maxResOk.revision, MAX_RESERVATION_REVISION + 1, `${tag}: reserveIntentV2 succeeds at exact MAX_RESERVATION_REVISION`);
    ctx.jf.hooks.onReserve = null;

    // reserve response integrity faults + J53 post-reserve verifyIntentForTrade + J99 exactData extra key!
    ctx.jf.hooks.onReserve = async () => { throw new Error('boom'); };
    await expectUncertainWrite(() => reserveIntentV2(ctx.jf.journal, ctx.trade, 4, rec2, null, null), `${tag}: reserve throw -> UncertainWrite`);
    ctx.jf.hooks.onReserve = async () => portFailure('TIMEOUT');
    await expectUncertainWrite(() => reserveIntentV2(ctx.jf.journal, ctx.trade, 4, rec2, null, null), `${tag}: reserve TIMEOUT -> UncertainWrite`);
    ctx.jf.hooks.onReserve = async () => portFailure('CONFLICT');
    await expectSolanaFailure(() => reserveIntentV2(ctx.jf.journal, ctx.trade, 4, rec2, null, null), 'CONFLICT', `${tag}: reserve CONFLICT preserved`);
    const goodReserveValue = (overrides = {}) => ({
      identity: { binding: ctx.trade.binding, originProfileId: rec2.originProfileId, intentId: rec2.intentId, generation: 5, ...overrides.identity },
      record: { ...rec2, ...overrides.record },
      revision: overrides.revision ?? 5,
    });
    // J99: extra own key on reserve response rejected by exactData -> INVALID_INPUT!
    ctx.jf.hooks.onReserve = async () => ({ ok: true, value: { ...goodReserveValue(), extra: 1 } });
    await expectSolanaFailure(() => reserveIntentV2(ctx.jf.journal, ctx.trade, 4, rec2, null, null), 'INVALID_INPUT', `${tag}: J99 reserve reply extra key -> INVALID_INPUT`);
    // J53: onReserve returning valid intent with wrong genesisHash -> WRONG_CHAIN, or foreign trade -> CONFLICT (not INTEGRITY_FAILURE)!
    ctx.jf.hooks.onReserve = async () => ({ ok: true, value: goodReserveValue({ record: rec2WrongGen }) });
    await expectSolanaFailure(() => reserveIntentV2(ctx.jf.journal, ctx.trade, 4, rec2, null, null), 'WRONG_CHAIN', `${tag}: reserve reply wrong genesis -> WRONG_CHAIN`);
    ctx.jf.hooks.onReserve = async () => ({ ok: true, value: goodReserveValue({ record: rec2ForeignTrade }) });
    await expectSolanaFailure(() => reserveIntentV2(ctx.jf.journal, ctx.trade, 4, rec2, null, null), 'CONFLICT', `${tag}: reserve reply foreign trade -> CONFLICT`);
    for (const [label, val] of [
      ['wrong-rev', goodReserveValue({ revision: 6, identity: { generation: 6 } })],
      ['wrong-gen', goodReserveValue({ identity: { generation: 4 } })],
      ['wrong-binding', goodReserveValue({ identity: { binding: { ...ctx.trade.binding, tradeId: 'f'.repeat(64) } } })],
      ['wrong-intentId', goodReserveValue({ identity: { intentId: intentIdFor('other-intent-id') } })],
      ['wrong-profile', goodReserveValue({ identity: { originProfileId: 'b'.repeat(32) } })],
      ['mutated-record', goodReserveValue({ record: { updatedAt: 9999 } })],
    ]) {
      ctx.jf.hooks.onReserve = async () => ({ ok: true, value: val });
      await expectSolanaFailure(() => reserveIntentV2(ctx.jf.journal, ctx.trade, 4, rec2, null, null), 'INTEGRITY_FAILURE', `${tag}: reserve integrity fault (${label}) -> INTEGRITY_FAILURE`);
    }
    ctx.jf.hooks.onReserve = null;

    // Happy reserveIntentV2!
    const reserved2 = await reserveIntentV2(ctx.jf.journal, ctx.trade, 4, rec2, null, null);
    assert.equal(reserved2.revision === 5 && reserved2.identity.generation === 5 && Object.isFrozen(reserved2), true, `${tag}: reserveIntentV2 succeeds`);

    // storeIntentV2 guards: missing update, J62 verifyIntentForTrade, J64/J65/J67 identity mismatch (assert 0 writes + permissive hook), MAX_SAFE_INTEGER, uncertain, J101 non-advancing rev (=== expected) & skipping rev (+2)!
    const canc2 = transitionIntent(rec2, 'cancelled', 205);
    await expectSolanaFailure(() => storeIntentV2({ ...ctx.jf.journal, update: undefined }, ctx.trade, 5, reserved2.identity, canc2), 'UNSUPPORTED_VERSION', `${tag}: storeIntentV2 without update -> UNSUPPORTED_VERSION`);
    const writesBeforeUpdVerify = ctx.jf.writes.length;
    ctx.jf.hooks.onUpdate = async () => ({ ok: true, value: 6 });
    const canc2WrongGen = parseSolanaIntent({ ...canc2, genesisHash: key('wrong-upd-genesis') });
    await expectSolanaFailure(() => storeIntentV2(ctx.jf.journal, ctx.trade, 5, reserved2.identity, canc2WrongGen), 'WRONG_CHAIN', `${tag}: storeIntentV2 wrong genesisHash -> WRONG_CHAIN`);
    assert.equal(ctx.jf.writes.length, writesBeforeUpdVerify, `${tag}: storeIntentV2 wrong genesisHash performs 0 writes`);
    for (const [label, badId] of [
      ['binding', { ...reserved2.identity, binding: { ...ctx.trade.binding, tradeId: 'e'.repeat(64) } }],
      ['intentId', { ...reserved2.identity, intentId: intentIdFor('mismatch-intent-id') }],
      ['profile', { ...reserved2.identity, originProfileId: 'b'.repeat(32) }],
      ['future-gen', { ...reserved2.identity, generation: 6 }],
    ]) {
      const before = ctx.jf.writes.length;
      await expectSolanaFailure(() => storeIntentV2(ctx.jf.journal, ctx.trade, 5, badId, canc2), 'CONFLICT', `${tag}: storeIntentV2 identity mismatch (${label}) -> CONFLICT`);
      assert.equal(ctx.jf.writes.length, before, `${tag}: storeIntentV2 identity mismatch (${label}) performs 0 writes`);
    }
    const writesBeforeMaxRev = ctx.jf.writes.length;
    await expectSolanaFailure(() => storeIntentV2(ctx.jf.journal, ctx.trade, Number.MAX_SAFE_INTEGER, reserved2.identity, canc2), 'LIMIT_EXCEEDED', `${tag}: storeIntentV2 at MAX_SAFE_INTEGER -> LIMIT_EXCEEDED`);
    assert.equal(ctx.jf.writes.length, writesBeforeMaxRev, `${tag}: storeIntentV2 MAX_SAFE_INTEGER performs 0 writes`);
    ctx.jf.hooks.onUpdate = async () => { throw new Error('disk'); };
    await expectUncertainWrite(() => storeIntentV2(ctx.jf.journal, ctx.trade, 5, reserved2.identity, canc2), `${tag}: storeIntentV2 throw -> UncertainWrite`);
    ctx.jf.hooks.onUpdate = async () => ({ ok: true, value: 5 });
    await expectSolanaFailure(() => storeIntentV2(ctx.jf.journal, ctx.trade, 5, reserved2.identity, canc2), 'INTEGRITY_FAILURE', `${tag}: J101 storeIntentV2 rev === expected -> INTEGRITY_FAILURE`);
    ctx.jf.hooks.onUpdate = async () => ({ ok: true, value: 7 });
    await expectSolanaFailure(() => storeIntentV2(ctx.jf.journal, ctx.trade, 5, reserved2.identity, canc2), 'INTEGRITY_FAILURE', `${tag}: storeIntentV2 rev !== expected+1 -> INTEGRITY_FAILURE`);
    ctx.jf.hooks.onUpdate = null;
    const revAfterUpd = await storeIntentV2(ctx.jf.journal, ctx.trade, 5, reserved2.identity, canc2);
    assert.equal(revAfterUpd, 6, `${tag}: storeIntentV2 advances 5 -> 6`);

    // 7. chooseRetirementCandidate at exact MAX_INTENTS_PER_TRADE = 32 on v2!
    let revCur = 6;
    for (let i = 3; i <= MAX_INTENTS_PER_TRADE; i++) {
      const r = mkIntent(`cap_${String(i).padStart(2, '0')}`, { createdAt: 300 + i * 10 });
      const res = await reserveIntentV2(ctx.jf.journal, ctx.trade, revCur, r, null, null);
      revCur = await storeIntentV2(ctx.jf.journal, ctx.trade, res.revision, res.identity, transitionIntent(r, 'cancelled', 301 + i * 10));
    }
    const fullV2 = await loadIntents(ctx.jf.journal, ctx.trade);
    assert.equal(fullV2.records.length, MAX_INTENTS_PER_TRADE, `${tag}: v2 journal filled to MAX_INTENTS_PER_TRADE (32)`);
    assert.equal(Object.isFrozen(fullV2) && Object.isFrozen(fullV2.records) && Object.isFrozen(fullV2.reservations), true, `${tag}: loadIntents v2 snapshot frozen`);
    const retireRef = chooseRetirementCandidate(fullV2, 'a'.repeat(32));
    assert.equal(retireRef !== null && retireRef.intentId === canc1.intentId && retireRef.generation === 3, true, `${tag}: chooseRetirementCandidate picks oldest local unsigned cancelled non-head record`);
    // Reserving 33rd with retireRef succeeds and keeps length === 32!
    const rec33 = mkIntent('cap_33', { createdAt: 9_000 });
    const res33 = await reserveIntentV2(ctx.jf.journal, ctx.trade, revCur, rec33, null, retireRef);
    assert.equal(res33.revision, revCur + 1, `${tag}: 33rd v2 reservation with retirement succeeds`);
    const afterRetire = await loadIntents(ctx.jf.journal, ctx.trade);
    assert.equal(afterRetire.records.length === MAX_INTENTS_PER_TRADE && !afterRetire.records.some(x => x.intentId === canc1.intentId), true, `${tag}: retired record removed and length stays 32`);

    // 8. admitIntent & admitIntentWithoutCapacity exhaustive rules!
    const fullList = afterRetire.records.map(r => (r.state === 'prepared' ? transitionIntent(r, 'cancelled', 9_001) : r));
    const freshNext = mkIntent('adm_next', { createdAt: 9_500 });
    await expectSolanaFailure(() => admitIntent(fullList, freshNext), 'LIMIT_EXCEEDED', `${tag}: admitIntent refuses at MAX_INTENTS_PER_TRADE`);
    admitIntentWithoutCapacity(fullList, freshNext); // MUST NOT throw!

    const openRec = mkIntent('open', { createdAt: 100 });
    await expectSolanaFailure(() => admitIntent([openRec], freshNext), 'CONFLICT', `${tag}: non-terminal record blocks admitIntent`);
    const termCanc = transitionIntent(openRec, 'cancelled', 101);
    await expectSolanaFailure(() => admitIntent([termCanc], openRec), 'CONFLICT', `${tag}: duplicate intentId blocks admitIntent`);

    // Dropped replacement rules & createdAt ordering!
    const dropRec = transitionIntent(mkIntent('drop1', { createdAt: 200 }), 'dropped', 201);
    const laterCanc = transitionIntent(mkIntent('canc_late', { createdAt: 300 }), 'cancelled', 301);
    // Latest same-action is cancelled (createdAt 300 > 200) -> replacementOf: null SUCCEEDS!
    admitIntent([dropRec, laterCanc], mkIntent('no_rep_ok', { createdAt: 400 }));
    // Latest same-action is dropped (createdAt 200 > 100) without successor -> replacementOf: null -> CONFLICT!
    await expectSolanaFailure(() => admitIntent([termCanc, dropRec], mkIntent('no_rep_bad', { createdAt: 400 })), 'CONFLICT', `${tag}: unreplaced latest dropped blocks replacementOf=null`);
    // Valid replacementOf naming dropRec SUCCEEDS!
    const rep1 = mkIntent('rep1', { createdAt: 400, replacementOf: dropRec.intentId });
    admitIntent([dropRec], rep1);
    // Already-replaced dropped record cannot take a 2nd successor!
    const rep1Done = transitionIntent(rep1, 'cancelled', 401);
    await expectSolanaFailure(() => admitIntent([dropRec, rep1Done], mkIntent('rep2', { createdAt: 500, replacementOf: dropRec.intentId })), 'CONFLICT', `${tag}: dropped record already has successor -> CONFLICT`);
    // J90: when latest same-action is dropped (equal createdAt=200 after repEq in stable sort) AND already has a successor, replacementOf=null SUCCEEDS!
    const repEqDone = transitionIntent(mkIntent('rep_eq', { createdAt: 200, replacementOf: dropRec.intentId }), 'cancelled', 201);
    admitIntent([repEqDone, dropRec], mkIntent('after_eq_rep', { createdAt: 500 }));
    // replacementOf naming missing id, non-dropped record, or wrong action -> CONFLICT!
    await expectSolanaFailure(() => admitIntent([termCanc], mkIntent('rep_miss', { createdAt: 500, replacementOf: intentIdFor('missing-intent-id') })), 'CONFLICT', `${tag}: replacementOf missing -> CONFLICT`);
    await expectSolanaFailure(() => admitIntent([termCanc], mkIntent('rep_canc', { createdAt: 500, replacementOf: termCanc.intentId })), 'CONFLICT', `${tag}: replacementOf non-dropped -> CONFLICT`);
    ctx.cluster.advance(1, 3700);
    const snapRef = await readTrustedSnapshot(ctx.reader, ctx.trade, { generation: 0, requestSequence: 2, signal: new AbortController().signal });
    const refundPlan = planRefund(ctx.trade, snapRef.value, 'seller', MARGINS).value;
    const refundRep = makeIntentForPlan(ctx.trade, refundPlan, {
      intentId: intentIdFor(`pbt-j1:ref:${randHex(rng, 8)}`),
      blockhash: ctx.cluster.hashOf(ctx.cluster.slot),
      createdAt: 500,
      replacementOf: dropRec.intentId,
    });
    await expectSolanaFailure(() => admitIntent([dropRec], refundRep), 'CONFLICT', `${tag}: replacementOf wrong action (refund replacing release) -> CONFLICT`);
    // J84: cross-action filtering in admitIntentWithoutCapacity!
    // (a) dropped release does NOT block a fresh refund with replacementOf=null;
    const refundFresh = makeIntentForPlan(ctx.trade, refundPlan, {
      intentId: intentIdFor(`pbt-j1:ref-fresh:${randHex(rng, 8)}`),
      blockhash: ctx.cluster.hashOf(ctx.cluster.slot),
      createdAt: 300,
      replacementOf: null,
    });
    admitIntent([dropRec], refundFresh);
    // (b) a later cancelled refund does NOT mask an unreplaced dropped release!
    const laterCancRefund = transitionIntent(refundFresh, 'cancelled', 301);
    await expectSolanaFailure(() => admitIntent([dropRec, laterCancRefund], mkIntent('rel_blocked_by_drop', { createdAt: 400 })), 'CONFLICT', `${tag}: later cancelled refund does not mask unreplaced dropped release`);
  } finally {
    ctx.close();
  }
});

// ============================================================================
// TEST 2: submit.ts Helpers, summarizeTransactionError, anchorBlockhash, prepareIntent & recheckPreparedBlockhash
// ============================================================================
test('PBT: submit.ts error summarizer, anchorBlockhash, prepareIntent & recheckPreparedBlockhash invariants', async () => {
  const seed = 0x61a7e002;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=solana-submit-prep`;

  // 1. SEND_CONFIG, MAX_PROCESSING_AGE, isSolanaSendRpc, isUncertainWrite, failureOf!
  assert.equal(
    Object.isFrozen(SEND_CONFIG) && SEND_CONFIG.encoding === 'base64' && SEND_CONFIG.skipPreflight === true && SEND_CONFIG.maxRetries === 0 && MAX_PROCESSING_AGE === 150,
    true,
    `${tag}: SEND_CONFIG & MAX_PROCESSING_AGE exact`,
  );
  assert.equal(isSolanaSendRpc(null), false, `${tag}: null is not sendRpc`);
  assert.equal(isSolanaSendRpc('x'), false, `${tag}: string is not sendRpc`);
  assert.equal(isSolanaSendRpc({}), false, `${tag}: empty obj is not sendRpc`);
  assert.equal(isSolanaSendRpc({ sendTransaction: 1 }), false, `${tag}: non-fn sendTransaction is false`);
  const throwingRpc = {};
  Object.defineProperty(throwingRpc, 'sendTransaction', { get() { throw new Error('trap'); } });
  assert.equal(isSolanaSendRpc(throwingRpc), false, `${tag}: throwing getter sendRpc is false`);
  assert.equal(isSolanaSendRpc({ sendTransaction: async () => '' }), true, `${tag}: valid sendRpc is true`);
  assert.equal(isUncertainWrite(new UncertainWrite()), true, `${tag}: isUncertainWrite true`);
  assert.equal(isUncertainWrite(new SolanaFailure('UNAVAILABLE')), false, `${tag}: plain SolanaFailure not UncertainWrite`);
  assert.equal(failureOf(new SolanaFailure('CONFLICT')), 'CONFLICT', `${tag}: failureOf extracts SolanaFailure code`);
  assert.equal(failureOf(new Error('plain')), 'UNAVAILABLE', `${tag}: failureOf defaults plain error to UNAVAILABLE`);

  // 2. summarizeTransactionError exhaustive matrix!
  assert.equal(summarizeTransactionError('BlockhashNotFound'), 'BlockhashNotFound', `${tag}: valid short string`);
  assert.equal(summarizeTransactionError('A'.repeat(64)), 'A'.repeat(64), `${tag}: exact 64-char alpha string`);
  for (const badStr of ['', 'A'.repeat(65), 'Bad_Name', 'With Space', 'Num123']) {
    assert.equal(summarizeTransactionError(badStr), 'Unrecognized', `${tag}: invalid string "${badStr.slice(0, 12)}" -> Unrecognized`);
  }
  const symObj = { [Symbol('x')]: 1 };
  const getterErr = {};
  Object.defineProperty(getterErr, 'InstructionError', { enumerable: true, get() { throw new Error('boom'); } });
  for (const badObj of [null, undefined, 42, [], {}, { A: 1, B: 2 }, symObj, { Bad_Key: 1 }, getterErr]) {
    assert.equal(summarizeTransactionError(badObj), 'Unrecognized', `${tag}: malformed error object -> Unrecognized`);
  }
  assert.equal(summarizeTransactionError({ InsufficientFundsForRent: { account_index: 0 } }), 'InsufficientFundsForRent', `${tag}: named top-level error`);
  assert.equal(summarizeTransactionError({ InstructionError: [0, 'InvalidAccountData'] }), 'InstructionError:0:InvalidAccountData', `${tag}: InstructionError string inner`);
  assert.equal(summarizeTransactionError({ InstructionError: [255, 'Bad_Inner'] }), 'InstructionError:255:Unrecognized', `${tag}: InstructionError invalid inner string`);
  assert.equal(summarizeTransactionError({ InstructionError: [1, { Custom: 0 }] }), 'InstructionError:1:Custom:0', `${tag}: InstructionError Custom 0`);
  assert.equal(summarizeTransactionError({ InstructionError: [2, { Custom: 0xffff_ffff }] }), 'InstructionError:2:Custom:4294967295', `${tag}: InstructionError Custom u32 max`);
  for (const badInner of [{ Custom: -1 }, { Custom: 0x1_0000_0000 }, { Custom: 1.5 }, { Custom: 1, extra: 2 }, { Other: 1 }, null, 99]) {
    assert.equal(summarizeTransactionError({ InstructionError: [1, badInner] }), 'InstructionError:1:Unrecognized', `${tag}: InstructionError invalid inner -> Unrecognized`);
  }
  const sparsePair = [];
  sparsePair[0] = 0;
  sparsePair.length = 2;
  class SubArr extends Array {}
  const subPair = new SubArr(0, 'InvalidAccountData');
  // S21: extra own property on dense 2-element pair -> Reflect.ownKeys.length !== length + 1 -> Unrecognized!
  const extraPropPair = Object.assign([0, 'InvalidAccountData'], { extra: 1 });
  const getterElemPair = [0];
  Object.defineProperty(getterElemPair, '1', { enumerable: true, get() { return 'InvalidAccountData'; } });
  for (const badPair of [[-1, 'X'], [256, 'X'], [1.5, 'X'], ['0', 'X'], [0], [0, 'X', 'extra'], sparsePair, subPair, extraPropPair, getterElemPair]) {
    assert.equal(summarizeTransactionError({ InstructionError: badPair }), 'Unrecognized', `${tag}: InstructionError bad pair -> Unrecognized`);
  }
  const getterCustom = {};
  Object.defineProperty(getterCustom, 'Custom', { enumerable: true, get() { return 5; } });
  assert.equal(summarizeTransactionError({ InstructionError: [0, getterCustom] }), 'Unrecognized', `${tag}: InstructionError getter Custom -> Unrecognized`);

  // 3. anchorBlockhash refusal, timeout, abort, assertActive & floor invariants!
  const ctx = makeDirectContext(rng, 'native', { journalOptions: { version: 1 } });
  try {
    const snap = (await readTrustedSnapshot(ctx.reader, ctx.trade, { generation: 0, requestSequence: 1, signal: new AbortController().signal })).value;
    const plan = planRelease(ctx.trade, snap, 'seller', MARGINS).value;

    // Pre-aborted signal -> CANCELLED with 0 RPC calls!
    const preAb = new AbortController();
    preAb.abort();
    const callsBeforePreAb = ctx.cluster.calls.length;
    await expectSolanaFailure(() => anchorBlockhash(ctx.context, ctx.trade, plan, preAb.signal), 'CANCELLED', `${tag}: pre-aborted anchorBlockhash -> CANCELLED`);
    assert.equal(ctx.cluster.calls.length, callsBeforePreAb, `${tag}: pre-aborted anchorBlockhash made 0 RPC calls`);

    // S122: Mid-flight abort -> CANCELLED and aborts inner RPC controller signal!
    const midAb = new AbortController();
    const holdAb = deferred();
    let abortSig = null;
    ctx.cluster.handle = async inp => {
      abortSig = inp.signal;
      midAb.abort();
      await holdAb.promise;
      return {};
    };
    await expectSolanaFailure(() => anchorBlockhash(ctx.context, ctx.trade, plan, midAb.signal), 'CANCELLED', `${tag}: mid-flight abort -> CANCELLED`);
    holdAb.resolve();
    assert.equal(abortSig?.aborted, true, `${tag}: S122 call() mid-flight abort aborted inner controller signal`);

    // S121: Timeout (timeoutMs: 1 with hanging RPC) -> TIMEOUT and aborts inner RPC controller signal!
    const holdTo = deferred();
    let timeoutSig = null;
    ctx.cluster.handle = async inp => {
      timeoutSig = inp.signal;
      await holdTo.promise;
      return {};
    };
    await expectSolanaFailure(() => anchorBlockhash({ ...ctx.context, timeoutMs: 1 }, ctx.trade, plan), 'TIMEOUT', `${tag}: call() timeout -> TIMEOUT`);
    holdTo.resolve();
    assert.equal(timeoutSig?.aborted, true, `${tag}: S121 call() timeout aborted inner controller signal`);

    // RPC throw -> UNAVAILABLE!
    ctx.cluster.handle = async () => { throw new Error('rpc-down'); };
    await expectSolanaFailure(() => anchorBlockhash(ctx.context, ctx.trade, plan), 'UNAVAILABLE', `${tag}: call() RPC throw -> UNAVAILABLE`);

    // S16: assertActive before rpc.request prevents even reading the rpc.request getter; post-getter assertActive prevents invoking request!
    ctx.cluster.handle = null;
    const rpcCallsBeforeAct = ctx.cluster.calls.length;
    let activeOk = false;
    let requestGetterHit = false;
    const spyGetterRpc = {};
    Object.defineProperty(spyGetterRpc, 'request', {
      get() {
        requestGetterHit = true;
        return ctx.cluster.rpc.request;
      },
    });
    await expectSolanaFailure(() => anchorBlockhash({ ...ctx.context, rpc: spyGetterRpc, assertActive: () => { if (!activeOk) throw new SolanaFailure('CANCELLED'); } }, ctx.trade, plan), 'UNAVAILABLE', `${tag}: call() assertActive before rpc.request -> UNAVAILABLE`);
    assert.equal(requestGetterHit === false && ctx.cluster.calls.length === rpcCallsBeforeAct, true, `${tag}: call() pre-request assertActive prevented reading rpc.request getter`);
    activeOk = true;
    const getterRpc = {};
    Object.defineProperty(getterRpc, 'request', {
      get() {
        activeOk = false;
        return ctx.cluster.rpc.request;
      },
    });
    await expectSolanaFailure(() => anchorBlockhash({ ...ctx.context, rpc: getterRpc, assertActive: () => { if (!activeOk) throw new SolanaFailure('LOCKED'); } }, ctx.trade, plan), 'UNAVAILABLE', `${tag}: call() assertActive after rpc.request getter -> UNAVAILABLE`);
    assert.equal(ctx.cluster.calls.length, rpcCallsBeforeAct, `${tag}: call() post-getter assertActive prevented rpc.request`);

    // Blockhash consistency checks: S124 Array.isArray guard in own(), S44 slot < snapshotSlot (0 getBlock calls!), getBlock hash mismatch, lastValid !== height+150, S48 height < snapshotBlockHeight (with matching lastValid!), wrong genesis, floor regression!
    ctx.cluster.handle = async inp => inp.method === 'getBlock' ? Object.assign([], { blockhash: ctx.cluster.hashOf(SLOT), blockHeight: ctx.cluster.height }) : undefined;
    await expectSolanaFailure(() => anchorBlockhash(ctx.context, ctx.trade, plan), 'INTEGRITY_FAILURE', `${tag}: S124 getBlock returning array with named properties -> INTEGRITY_FAILURE`);
    let getBlockHits = 0;
    ctx.cluster.handle = async inp => {
      if (inp.method === 'getLatestBlockhash') {
        return { context: { slot: SLOT - 1 }, value: { blockhash: ctx.cluster.hashOf(SLOT - 1), lastValidBlockHeight: ctx.cluster.height + MAX_PROCESSING_AGE } };
      }
      if (inp.method === 'getBlock') {
        getBlockHits++;
        return { blockhash: ctx.cluster.hashOf(SLOT - 1), blockHeight: ctx.cluster.height, parentSlot: SLOT - 2 };
      }
      return undefined;
    };
    await expectSolanaFailure(() => anchorBlockhash(ctx.context, ctx.trade, plan), 'INTEGRITY_FAILURE', `${tag}: anchor slot < snapshotSlot -> INTEGRITY_FAILURE`);
    assert.equal(getBlockHits, 0, `${tag}: anchor slot < snapshotSlot rejected before getBlock`);
    ctx.cluster.handle = async inp => inp.method === 'getBlock' ? { blockhash: key('wrong-hash'), blockHeight: ctx.cluster.height, parentSlot: SLOT - 1 } : undefined;
    await expectSolanaFailure(() => anchorBlockhash(ctx.context, ctx.trade, plan), 'INTEGRITY_FAILURE', `${tag}: anchor getBlock hash mismatch -> INTEGRITY_FAILURE`);
    ctx.cluster.handle = async inp => inp.method === 'getLatestBlockhash' ? { context: { slot: SLOT }, value: { blockhash: ctx.cluster.hashOf(SLOT), lastValidBlockHeight: ctx.cluster.height + MAX_PROCESSING_AGE + 1 } } : undefined;
    await expectSolanaFailure(() => anchorBlockhash(ctx.context, ctx.trade, plan), 'INTEGRITY_FAILURE', `${tag}: anchor lastValid !== height+150 -> INTEGRITY_FAILURE`);
    // S48: BOTH lastValid === (height - 1) + 150 AND blockHeight === height - 1 so L260 passes and ONLY L261 catches height < snapshotBlockHeight!
    ctx.cluster.handle = async inp => {
      if (inp.method === 'getLatestBlockhash') {
        return { context: { slot: SLOT }, value: { blockhash: ctx.cluster.hashOf(SLOT), lastValidBlockHeight: ctx.cluster.height - 1 + MAX_PROCESSING_AGE } };
      }
      if (inp.method === 'getBlock') {
        return { blockhash: ctx.cluster.hashOf(SLOT), blockHeight: ctx.cluster.height - 1, parentSlot: SLOT - 1 };
      }
      return undefined;
    };
    await expectSolanaFailure(() => anchorBlockhash(ctx.context, ctx.trade, plan), 'INTEGRITY_FAILURE', `${tag}: anchor height < snapshotBlockHeight with matching lastValid -> INTEGRITY_FAILURE`);
    ctx.cluster.handle = async inp => inp.method === 'getGenesisHash' ? key('wrong-genesis') : undefined;
    await expectSolanaFailure(() => anchorBlockhash(ctx.context, ctx.trade, plan), 'WRONG_CHAIN', `${tag}: anchor wrong genesis -> WRONG_CHAIN`);
    ctx.cluster.handle = null;
    ctx.context.floors.set(NETWORK_ID, ctx.cluster.height + 10);
    await expectSolanaFailure(() => anchorBlockhash(ctx.context, ctx.trade, plan), 'INTEGRITY_FAILURE', `${tag}: anchor height < floor -> INTEGRITY_FAILURE`);
    ctx.context.floors.clear();

    // Happy anchorBlockhash raises floor!
    const anchored = await anchorBlockhash(ctx.context, ctx.trade, plan);
    assert.equal(anchored.slot === SLOT && anchored.lastValidBlockHeight === ctx.cluster.height + MAX_PROCESSING_AGE && ctx.context.floors.get(NETWORK_ID) === ctx.cluster.height, true, `${tag}: happy anchorBlockhash raises floor`);

    // 4. prepareIntent guards: S51 checkJournalObservation, S52 MAX_RESERVATION_REVISION exact boundary, revision > MAX, v1/v2 replacement mismatch, S26/S27 clockNow before random, S29 non-zero short random, runtime kind, S57 assertActive, profile switch!
    const finBase = makeIntentForPlan(ctx.trade, plan, {
      intentId: intentIdFor('s51-finalized-rel'),
      blockhash: ctx.cluster.hashOf(SLOT),
      createdAt: 900,
    });
    const finSig = base58Encode(ed25519.sign(compilePlan(plan, ctx.cluster.hashOf(SLOT)), ctx.seller.seed));
    const finRec = transitionIntent(
      transitionIntent(transitionIntent(finBase, 'signed', 901, { signature: finSig }), 'sendMarked', 902),
      'finalized',
      903,
      { outcome: { slot: String(SLOT + 10), err: null } },
    );
    ctx.jf.hooks.onRead = async () => ({ ok: true, value: { revision: 1, records: [finRec] } });
    const rpcBeforeObs = ctx.cluster.calls.length;
    const writesBeforeObs = ctx.jf.writes.length;
    await expectSolanaFailure(() => prepareIntent(ctx.context, ctx.trade, plan, null), 'INTEGRITY_FAILURE', `${tag}: prepareIntent rejects finalized journal inconsistency before RPC/write`);
    assert.equal(ctx.cluster.calls.length === rpcBeforeObs && ctx.jf.writes.length === writesBeforeObs, true, `${tag}: prepareIntent checkJournalObservation rejected before RPC/write`);

    ctx.jf.hooks.onRead = async () => ({ ok: true, value: { revision: MAX_RESERVATION_REVISION + 1, records: [] } });
    await expectSolanaFailure(() => prepareIntent(ctx.context, ctx.trade, plan, null), 'LIMIT_EXCEEDED', `${tag}: prepareIntent revision > MAX_RESERVATION_REVISION -> LIMIT_EXCEEDED`);
    // S52: exact revision === MAX_RESERVATION_REVISION succeeds!
    ctx.jf.hooks.onRead = async () => ({ ok: true, value: { revision: MAX_RESERVATION_REVISION, records: [] } });
    ctx.jf.hooks.onWrite = async () => ({ ok: true, value: MAX_RESERVATION_REVISION + 1 });
    const maxPrepOk = await prepareIntent({ ...ctx.context, clock: { now: () => 0 } }, ctx.trade, plan, null);
    assert.equal(maxPrepOk.revision === MAX_RESERVATION_REVISION + 1 && maxPrepOk.record.createdAt === 0, true, `${tag}: prepareIntent succeeds at exact MAX_RESERVATION_REVISION and clock=0`);
    ctx.jf.hooks.onRead = null;
    ctx.jf.hooks.onWrite = null;

    const fakeIdentity = { binding: ctx.trade.binding, originProfileId: 'a'.repeat(32), intentId: intentIdFor('fake-intent-id'), generation: 1 };
    await expectSolanaFailure(() => prepareIntent(ctx.context, ctx.trade, plan, fakeIdentity), 'INVALID_INPUT', `${tag}: v1 prepareIntent rejects reservation identity -> INVALID_INPUT`);

    await expectSolanaFailure(() => prepareIntent({ ...ctx.context, random: () => { throw new Error('rng'); } }, ctx.trade, plan, null), 'UNAVAILABLE', `${tag}: throwing random -> UNAVAILABLE`);
    // S29: non-zero 16-byte & 33-byte randoms kill length!==32 removal even when all-zero check remains!
    await expectSolanaFailure(() => prepareIntent({ ...ctx.context, random: () => new Uint8Array(16).fill(7) }, ctx.trade, plan, null), 'INTEGRITY_FAILURE', `${tag}: non-zero 16-byte random -> INTEGRITY_FAILURE`);
    await expectSolanaFailure(() => prepareIntent({ ...ctx.context, random: () => new Uint8Array(33).fill(7) }, ctx.trade, plan, null), 'INTEGRITY_FAILURE', `${tag}: non-zero 33-byte random -> INTEGRITY_FAILURE`);
    await expectSolanaFailure(() => prepareIntent({ ...ctx.context, random: () => Array.from({ length: 32 }, () => 7) }, ctx.trade, plan, null), 'INTEGRITY_FAILURE', `${tag}: non-Uint8Array 32-byte random -> INTEGRITY_FAILURE`);
    await expectSolanaFailure(() => prepareIntent({ ...ctx.context, random: () => new Uint8Array(32) }, ctx.trade, plan, null), 'INTEGRITY_FAILURE', `${tag}: all-zero 32-byte random -> INTEGRITY_FAILURE`);
    // S26 & S27: throwing random proves clockNow rejects bad clock values with INVALID_INPUT BEFORE newIntentId runs (0 random calls)!
    let badClockRandomHits = 0;
    const bombRandom = () => { badClockRandomHits++; throw new Error('rng-must-not-run'); };
    await expectSolanaFailure(() => prepareIntent({ ...ctx.context, random: bombRandom, clock: { now() { throw new Error('clk'); } } }, ctx.trade, plan, null), 'INVALID_INPUT', `${tag}: throwing clock -> INVALID_INPUT before random`);
    await expectSolanaFailure(() => prepareIntent({ ...ctx.context, random: bombRandom, clock: { now: () => -5 } }, ctx.trade, plan, null), 'INVALID_INPUT', `${tag}: negative clock -> INVALID_INPUT before random`);
    await expectSolanaFailure(() => prepareIntent({ ...ctx.context, random: bombRandom, clock: { now: () => 1.5 } }, ctx.trade, plan, null), 'INVALID_INPUT', `${tag}: float clock -> INVALID_INPUT before random`);
    await expectSolanaFailure(() => prepareIntent({ ...ctx.context, random: bombRandom, clock: { now: () => '1000' } }, ctx.trade, plan, null), 'INVALID_INPUT', `${tag}: string clock -> INVALID_INPUT before random`);
    assert.equal(badClockRandomHits, 0, `${tag}: clockNow rejected bad timestamps before newIntentId`);

    // Non-solana-program runtime -> UNSUPPORTED_PROVIDER!
    const badRuntimeTrade = { ...ctx.trade, deployment: { ...ctx.trade.deployment, runtime: { kind: 'other' } } };
    await expectSolanaFailure(() => prepareIntent(ctx.context, badRuntimeTrade, plan, null), 'UNSUPPORTED_PROVIDER', `${tag}: non-solana-program runtime -> UNSUPPORTED_PROVIDER`);

    // S57: assertActive revoked after anchorBlockhash (getGenesisHash) -> CANCELLED with 0 journal writes!
    let prepActive = true;
    const writesBeforeS57 = ctx.jf.writes.length;
    ctx.cluster.handle = async inp => {
      if (inp.method === 'getGenesisHash') prepActive = false;
      return undefined;
    };
    await expectSolanaFailure(
      () => prepareIntent({ ...ctx.context, assertActive: () => { if (!prepActive) throw new SolanaFailure('CANCELLED'); } }, ctx.trade, plan, null),
      'CANCELLED',
      `${tag}: prepareIntent assertActive after anchor -> CANCELLED`,
    );
    assert.equal(ctx.jf.writes.length, writesBeforeS57, `${tag}: prepareIntent post-anchor assertActive performed 0 writes`);
    ctx.cluster.handle = null;

    // Mid-prepare profile switch before write -> LOCKED!
    ctx.cluster.handle = async inp => {
      if (inp.method === 'getGenesisHash') ctx.jf.setProfile('b'.repeat(32));
      return undefined;
    };
    await expectSolanaFailure(() => prepareIntent(ctx.context, ctx.trade, plan, null), 'LOCKED', `${tag}: profile switch mid-prepare -> LOCKED`);
    ctx.cluster.handle = null;
    ctx.jf.setProfile('a'.repeat(32));

    // Happy v1 prepareIntent!
    const storedV1 = await prepareIntent(ctx.context, ctx.trade, plan, null);
    assert.equal(storedV1.record.state === 'prepared' && storedV1.identity === null && storedV1.revision === 1, true, `${tag}: happy v1 prepareIntent`);
    assert.equal(/^[A-Za-z0-9_-]{43}$/.test(storedV1.record.intentId), true, `${tag}: base64url intentId format`);

    // S60: second v1 prepareIntent while storedV1 is still prepared fails CONFLICT with 0 writes (admitIntent guard)!
    const writesBeforeS60 = ctx.jf.writes.length;
    ctx.jf.hooks.onWrite = async () => ({ ok: true, value: 2 });
    await expectSolanaFailure(() => prepareIntent(ctx.context, ctx.trade, plan, null), 'CONFLICT', `${tag}: v1 prepareIntent admitIntent blocks second open record -> CONFLICT`);
    assert.equal(ctx.jf.writes.length, writesBeforeS60, `${tag}: v1 prepareIntent admitIntent prevented write`);
    ctx.jf.hooks.onWrite = null;

    // 5. recheckPreparedBlockhash complete matrix (including S64, S65, S66, S69, S74 & signed record acceptance)!
    const cancRec = transitionIntent(storedV1.record, 'cancelled', 1_005);
    await expectSolanaFailure(() => recheckPreparedBlockhash(ctx.context, ctx.trade, cancRec, plan), 'CONFLICT', `${tag}: recheck cancelled record -> CONFLICT`);
    const signedOkRec = transitionIntent(
      storedV1.record,
      'signed',
      1_002,
      { signature: base58Encode(ed25519.sign(compilePlan(plan, storedV1.record.blockhash), ctx.seller.seed)) },
    );
    await recheckPreparedBlockhash(ctx.context, ctx.trade, signedOkRec, plan);
    const sendMarkedRec = transitionIntent(signedOkRec, 'sendMarked', 1_003);
    await expectSolanaFailure(() => recheckPreparedBlockhash(ctx.context, ctx.trade, sendMarkedRec, plan), 'CONFLICT', `${tag}: recheck sendMarked record -> CONFLICT`);

    // Leading genesis mismatch -> WRONG_CHAIN!
    ctx.cluster.handle = async inp => inp.method === 'getGenesisHash' ? key('wrong-g1') : undefined;
    await expectSolanaFailure(() => recheckPreparedBlockhash(ctx.context, ctx.trade, storedV1.record, plan), 'WRONG_CHAIN', `${tag}: recheck leading wrong genesis -> WRONG_CHAIN`);

    // Trailing genesis mismatch -> WRONG_CHAIN and MUST NOT raise floor!
    let genCalls = 0;
    ctx.cluster.advance(5);
    const floorBefore = ctx.context.floors.get(NETWORK_ID);
    ctx.cluster.handle = async inp => {
      if (inp.method === 'getGenesisHash') {
        genCalls++;
        if (genCalls === 2) return key('wrong-g2');
      }
      return undefined;
    };
    await expectSolanaFailure(() => recheckPreparedBlockhash(ctx.context, ctx.trade, storedV1.record, plan), 'WRONG_CHAIN', `${tag}: recheck trailing wrong genesis -> WRONG_CHAIN`);
    assert.equal(ctx.context.floors.get(NETWORK_ID), floorBefore, `${tag}: trailing genesis failure did not raise floor`);

    // S74: assertActive revoked right after trailing genesis -> CANCELLED and MUST NOT raise floor!
    genCalls = 0;
    let recheckActive = true;
    ctx.cluster.handle = async inp => {
      if (inp.method === 'getGenesisHash') {
        genCalls++;
        if (genCalls === 2) recheckActive = false;
      }
      return undefined;
    };
    await expectSolanaFailure(
      () => recheckPreparedBlockhash({ ...ctx.context, assertActive: () => { if (!recheckActive) throw new SolanaFailure('CANCELLED'); } }, ctx.trade, storedV1.record, plan),
      'CANCELLED',
      `${tag}: recheck post-genesis assertActive -> CANCELLED`,
    );
    assert.equal(ctx.context.floors.get(NETWORK_ID), floorBefore, `${tag}: post-genesis assertActive failure did not raise floor`);
    ctx.cluster.handle = null;

    // S64: height < originalHeight (204 < 205) while height >= plan.snapshotBlockHeight (200) and height >= floor (200)!
    const recAt205 = makeIntentForPlan(ctx.trade, plan, {
      intentId: intentIdFor('s64-rec-at-205'),
      blockhash: ctx.cluster.hashOf(SLOT + 5),
      blockhashSlot: SLOT + 5,
      lastValidBlockHeight: 205 + MAX_PROCESSING_AGE,
    });
    ctx.context.floors.set(NETWORK_ID, 200);
    ctx.cluster.handle = async inp => inp.method === 'getBlockHeight' ? 204 : undefined;
    await expectSolanaFailure(() => recheckPreparedBlockhash(ctx.context, ctx.trade, recAt205, plan), 'INTEGRITY_FAILURE', `${tag}: recheck height < originalHeight (isolated) -> INTEGRITY_FAILURE`);
    // Also isolate minimumSlot = max(record.blockhashSlot=405, plan.snapshotSlot=400) -> context.slot=402 fails INTEGRITY_FAILURE!
    ctx.cluster.handle = async inp => {
      if (inp.method === 'getBlockHeight') return 205;
      if (inp.method === 'isBlockhashValid') return { context: { slot: SLOT + 2 }, value: true };
      return undefined;
    };
    await expectSolanaFailure(() => recheckPreparedBlockhash(ctx.context, ctx.trade, recAt205, plan), 'INTEGRITY_FAILURE', `${tag}: recheck isBlockhashValid slot < record.blockhashSlot (isolated) -> INTEGRITY_FAILURE`);

    // S65 & S69: fresh planAt210 (snapshotSlot=410, snapshotBlockHeight=210) against storedV1.record (blockhashSlot=400, originalHeight=200)!
    ctx.cluster.handle = null;
    ctx.cluster.advance(5); // SLOT=410, height=210
    const snapAt210 = (await readTrustedSnapshot(ctx.reader, ctx.trade, { generation: 0, requestSequence: 2, signal: new AbortController().signal })).value;
    const planAt210 = planRelease(ctx.trade, snapAt210, 'seller', MARGINS).value;
    ctx.context.floors.set(NETWORK_ID, 200);
    // S65: height=205 >= originalHeight(200) && >= floor(200), but < planAt210.snapshotBlockHeight(210) -> INTEGRITY_FAILURE!
    ctx.cluster.handle = async inp => inp.method === 'getBlockHeight' ? 205 : undefined;
    await expectSolanaFailure(() => recheckPreparedBlockhash(ctx.context, ctx.trade, storedV1.record, planAt210), 'INTEGRITY_FAILURE', `${tag}: recheck height < plan.snapshotBlockHeight (isolated) -> INTEGRITY_FAILURE`);
    // S69: height=210 valid, isBlockhashValid slot=405 >= record.blockhashSlot(400) but < planAt210.snapshotSlot(410) -> INTEGRITY_FAILURE!
    ctx.cluster.handle = async inp => {
      if (inp.method === 'getBlockHeight') return 210;
      if (inp.method === 'isBlockhashValid') return { context: { slot: SLOT + 5 }, value: true };
      return undefined;
    };
    await expectSolanaFailure(() => recheckPreparedBlockhash(ctx.context, ctx.trade, storedV1.record, planAt210), 'INTEGRITY_FAILURE', `${tag}: recheck isBlockhashValid slot < plan.snapshotSlot (isolated) -> INTEGRITY_FAILURE`);

    // S66: height < floor (210 < 220) while >= originalHeight(200) && >= plan.snapshotBlockHeight(200), with isBlockhashValid=false -> INTEGRITY_FAILURE (not EXPIRED) & 0 isBlockhashValid calls!
    ctx.context.floors.set(NETWORK_ID, 220);
    let validHitsS66 = 0;
    ctx.cluster.handle = async inp => {
      if (inp.method === 'getBlockHeight') return 210;
      if (inp.method === 'isBlockhashValid') {
        validHitsS66++;
        return { context: { slot: ctx.cluster.slot }, value: false };
      }
      return undefined;
    };
    await expectSolanaFailure(() => recheckPreparedBlockhash(ctx.context, ctx.trade, storedV1.record, plan), 'INTEGRITY_FAILURE', `${tag}: recheck height < floor (isolated) -> INTEGRITY_FAILURE`);
    assert.equal(validHitsS66, 0, `${tag}: recheck height < floor refused before isBlockhashValid`);
    ctx.context.floors.set(NETWORK_ID, 200);

    // height > lastValidBlockHeight -> EXPIRED!
    ctx.cluster.handle = async inp => inp.method === 'getBlockHeight' ? Number(storedV1.record.lastValidBlockHeight) + 1 : undefined;
    await expectSolanaFailure(() => recheckPreparedBlockhash(ctx.context, ctx.trade, storedV1.record, plan), 'EXPIRED', `${tag}: recheck height > lastValid -> EXPIRED`);

    // isBlockhashValid non-boolean value, false value!
    ctx.cluster.handle = async inp => inp.method === 'isBlockhashValid' ? { context: { slot: ctx.cluster.slot }, value: 'yes' } : undefined;
    await expectSolanaFailure(() => recheckPreparedBlockhash(ctx.context, ctx.trade, storedV1.record, plan), 'INTEGRITY_FAILURE', `${tag}: recheck non-bool isBlockhashValid -> INTEGRITY_FAILURE`);
    ctx.cluster.handle = async inp => inp.method === 'isBlockhashValid' ? { context: { slot: ctx.cluster.slot }, value: false } : undefined;
    await expectSolanaFailure(() => recheckPreparedBlockhash(ctx.context, ctx.trade, storedV1.record, plan), 'EXPIRED', `${tag}: recheck isBlockhashValid=false -> EXPIRED`);

    // Exact boundary height === lastValidBlockHeight with valid=true SUCCEEDS and raises floor!
    ctx.cluster.handle = null;
    ctx.cluster.advance(Number(storedV1.record.lastValidBlockHeight) - ctx.cluster.height);
    assert.equal(ctx.cluster.height, Number(storedV1.record.lastValidBlockHeight), `${tag}: exact boundary height === lastValidBlockHeight`);
    await recheckPreparedBlockhash(ctx.context, ctx.trade, storedV1.record, plan);
    assert.equal(ctx.context.floors.get(NETWORK_ID), ctx.cluster.height, `${tag}: recheck raised floor to exact lastValidBlockHeight`);

    // v2 prepareIntent string replacement refused INVALID_INPUT; mismatched identity refused CONFLICT; S59 automatic retirement at capacity 32!
    const ctxV2 = makeDirectContext(rng, 'native', { journalOptions: { version: 2 } });
    try {
      const snap2 = (await readTrustedSnapshot(ctxV2.reader, ctxV2.trade, { generation: 0, requestSequence: 1, signal: new AbortController().signal })).value;
      const plan2 = planRelease(ctxV2.trade, snap2, 'seller', MARGINS).value;
      await expectSolanaFailure(() => prepareIntent(ctxV2.context, ctxV2.trade, plan2, intentIdFor('string-replacement-id')), 'INVALID_INPUT', `${tag}: v2 prepareIntent rejects string replacement -> INVALID_INPUT`);
      await expectSolanaFailure(() => prepareIntent(ctxV2.context, ctxV2.trade, plan2, {
        binding: ctxV2.trade.binding, originProfileId: 'a'.repeat(32), intentId: intentIdFor('missing-pred-intent-id'), generation: 1,
      }), 'CONFLICT', `${tag}: v2 prepareIntent missing replacement identity -> CONFLICT`);
      const st2 = await prepareIntent(ctxV2.context, ctxV2.trade, plan2, null);
      assert.equal(st2.identity !== null && st2.identity.generation === 2 && st2.revision === 2, true, `${tag}: v2 prepareIntent allocates reservation identity`);
      // S59: fill ctxV2 to MAX_INTENTS_PER_TRADE=32 cancelled unsigned local records, then prepareIntent retires oldest eligible automatically!
      let rev2 = await storeIntentV2(ctxV2.jf.journal, ctxV2.trade, st2.revision, st2.identity, transitionIntent(st2.record, 'cancelled', 1_001));
      const oldestId = st2.record.intentId;
      for (let i = 2; i <= MAX_INTENTS_PER_TRADE; i++) {
        const r = makeIntentForPlan(ctxV2.trade, plan2, {
          intentId: intentIdFor(`s59-cap-${i}`),
          blockhash: ctxV2.cluster.hashOf(SLOT),
          createdAt: 1_000 + i * 10,
        });
        const res = await reserveIntentV2(ctxV2.jf.journal, ctxV2.trade, rev2, r, null, null);
        rev2 = await storeIntentV2(ctxV2.jf.journal, ctxV2.trade, res.revision, res.identity, transitionIntent(r, 'cancelled', 1_001 + i * 10));
      }
      assert.equal(ctxV2.jf.records(ctxV2.binding).length, MAX_INTENTS_PER_TRADE, `${tag}: ctxV2 at exact MAX_INTENTS_PER_TRADE (32)`);
      const st33 = await prepareIntent(ctxV2.context, ctxV2.trade, plan2, null);
      const after33 = ctxV2.jf.records(ctxV2.binding);
      assert.equal(st33.record.state === 'prepared' && after33.length === MAX_INTENTS_PER_TRADE && !after33.some(r => r.intentId === oldestId), true, `${tag}: v2 prepareIntent automatically retires oldest eligible record at capacity 32`);
    } finally {
      ctxV2.close();
    }
  } finally {
    ctx.close();
  }
});

// ============================================================================
// TEST 3: submit.ts signIntent, markAndSend (D9), observeIntent, applyObservation & cancelIntent
// ============================================================================
test('PBT: submit.ts signIntent, D9 durable markAndSend, genesis-bracketed observeIntent & cancelIntent invariants', async () => {
  const seed = 0x61a7e003;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=solana-submit-send-obs`;

  const ctx = makeDirectContext(rng, 'native', { journalOptions: { version: 2 } });
  try {
    const sellerSess = (await connectWalletRole(ctx.wf.wallet, ctx.trade, 'seller', CHAIN)).value;
    const buyerSess = (await connectWalletRole(ctx.wf.wallet, ctx.trade, 'buyer', CHAIN)).value;
    const snap = (await readTrustedSnapshot(ctx.reader, ctx.trade, { generation: 0, requestSequence: 1, signal: new AbortController().signal })).value;
    const plan = planRelease(ctx.trade, snap, 'seller', MARGINS).value;

    const prepared = await prepareIntent(ctx.context, ctx.trade, plan, null);

    // 1. signIntent guards: S77/S78/S79 isolated address/role/tradeId checks (0 read & 0 sign calls!), S07 pre-read assertActive, S09/S10/S12 assertStoredCurrent (0 sign calls!), wallet USER_REJECTED, post-sign assertActive!
    let signReadHits = 0;
    const origOnReadCount = async () => { signReadHits++; return undefined; };
    ctx.jf.hooks.onRead = origOnReadCount;
    const signCallsBeforeGuards = ctx.wf.calls.sign.length;
    await expectSolanaFailure(() => signIntent(ctx.context, ctx.trade, prepared, buyerSess), 'UNAUTHORIZED', `${tag}: signIntent wrong role+address -> UNAUTHORIZED`);
    // S77: only address wrong (role & tradeId match) -> UNAUTHORIZED with 0 reads & 0 sign calls!
    await expectSolanaFailure(() => signIntent(ctx.context, ctx.trade, prepared, { ...sellerSess, address: ctx.buyer.address }), 'UNAUTHORIZED', `${tag}: signIntent wrong address only -> UNAUTHORIZED`);
    // S78: only role wrong (address & tradeId match) -> UNAUTHORIZED with 0 reads & 0 sign calls!
    await expectSolanaFailure(() => signIntent(ctx.context, ctx.trade, prepared, { ...sellerSess, role: 'buyer' }), 'UNAUTHORIZED', `${tag}: signIntent wrong role only -> UNAUTHORIZED`);
    // S79: genuine wallet session for another trade with SAME seller keypair & role (only tradeId wrong) -> UNAUTHORIZED with 0 reads & 0 sign calls!
    const termsB = makeTerms('native', { seller: ctx.seller.address, buyer: ctx.buyer.address, orderId: shaHex(ENC.encode('s79-other-order')) });
    const tradeB = bindSolanaTrade(ctx.registry, bindingOf(termsB), termsB).value;
    const sellerSessB = (await connectWalletRole(ctx.wf.wallet, tradeB, 'seller', CHAIN)).value;
    await expectSolanaFailure(() => signIntent(ctx.context, ctx.trade, prepared, sellerSessB), 'UNAUTHORIZED', `${tag}: signIntent wrong tradeId only -> UNAUTHORIZED`);
    assert.equal(signReadHits === 0 && ctx.wf.calls.sign.length === signCallsBeforeGuards, true, `${tag}: signIntent session guards rejected before read/sign`);

    // S07: pre-revoked assertActive in assertStoredCurrent fails CANCELLED with 0 journal read calls!
    await expectSolanaFailure(
      () => signIntent({ ...ctx.context, assertActive: () => { throw new SolanaFailure('CANCELLED'); } }, ctx.trade, prepared, sellerSess),
      'CANCELLED',
      `${tag}: assertStoredCurrent pre-read assertActive -> CANCELLED`,
    );
    assert.equal(signReadHits, 0, `${tag}: assertStoredCurrent pre-read assertActive performed 0 journal reads`);
    ctx.jf.hooks.onRead = null;

    // S09, S10, S12: assertStoredCurrent catches stale revision, null/v1 identity, wrong generation, missing record, and mutated record BEFORE wallet sign!
    const signCallsBeforeCurrent = ctx.wf.calls.sign.length;
    await expectSolanaFailure(() => signIntent(ctx.context, ctx.trade, { ...prepared, revision: 99 }, sellerSess), 'CONFLICT', `${tag}: signIntent stale revision -> CONFLICT`);
    await expectSolanaFailure(() => signIntent(ctx.context, ctx.trade, { ...prepared, identity: null }, sellerSess), 'CONFLICT', `${tag}: signIntent v1 null identity against v2 journal -> CONFLICT`);
    await expectSolanaFailure(() => signIntent(ctx.context, ctx.trade, { ...prepared, identity: { ...prepared.identity, generation: 99 } }, sellerSess), 'CONFLICT', `${tag}: signIntent wrong identity generation -> CONFLICT`);
    // S12 reverse direction: v1 loaded snapshot (identity === null) against v2 stored (original !== null) -> CONFLICT!
    ctx.jf.hooks.onRead = async () => ({ ok: true, value: { revision: prepared.revision, records: [prepared.record] } });
    await expectSolanaFailure(() => signIntent(ctx.context, ctx.trade, prepared, sellerSess), 'CONFLICT', `${tag}: signIntent v2 identity against v1 snapshot -> CONFLICT`);
    // S10: same revision & same intentId & same generation, mutated updatedAt -> CONFLICT!
    ctx.jf.hooks.onRead = async () => ({
      ok: true,
      value: {
        version: 2,
        revision: prepared.revision,
        entries: [{ generation: prepared.identity.generation, intent: { ...prepared.record, updatedAt: prepared.record.updatedAt + 1 }, replaces: null }],
      },
    });
    await expectSolanaFailure(() => signIntent(ctx.context, ctx.trade, prepared, sellerSess), 'CONFLICT', `${tag}: signIntent mutated record at same revision -> CONFLICT`);
    // Missing current record at same revision (valid v2 entry with a different intentId) -> CONFLICT!
    ctx.jf.hooks.onRead = async () => ({
      ok: true,
      value: {
        version: 2,
        revision: prepared.revision,
        entries: [{ generation: prepared.identity.generation, intent: { ...prepared.record, intentId: intentIdFor('other-record-same-rev') }, replaces: null }],
      },
    });
    await expectSolanaFailure(() => signIntent(ctx.context, ctx.trade, prepared, sellerSess), 'CONFLICT', `${tag}: signIntent missing record at same revision -> CONFLICT`);
    ctx.jf.hooks.onRead = null;
    assert.equal(ctx.wf.calls.sign.length, signCallsBeforeCurrent, `${tag}: assertStoredCurrent refusals performed 0 wallet sign calls`);

    ctx.wf.hooks.rejectSign = true;
    await expectSolanaFailure(() => signIntent(ctx.context, ctx.trade, prepared, sellerSess), 'USER_REJECTED', `${tag}: wallet rejection -> USER_REJECTED`);
    ctx.wf.hooks.rejectSign = false;

    // S132: assertActive passed into signWithWallet fails on call #3 (after assertStoredCurrent's 2 calls) BEFORE wallet signTransaction is invoked!
    const signBeforeS132 = ctx.wf.calls.sign.length;
    let signActCalls = 0;
    await expectSolanaFailure(
      () => signIntent({
        ...ctx.context,
        assertActive: () => { if (++signActCalls >= 3) throw new SolanaFailure('CANCELLED'); },
      }, ctx.trade, prepared, sellerSess),
      'CANCELLED',
      `${tag}: S132 assertActive inside signWithWallet blocks wallet prompt -> CANCELLED`,
    );
    assert.equal(ctx.wf.calls.sign.length, signBeforeS132, `${tag}: S132 prevented wallet signTransaction prompt`);

    // assertActive fails right AFTER wallet returns -> CANCELLED, signature NOT persisted!
    let blockAfterSign = false;
    ctx.wf.hooks.onSign = async () => { blockAfterSign = true; };
    await expectSolanaFailure(() => signIntent({
      ...ctx.context,
      assertActive: () => { if (blockAfterSign) throw new SolanaFailure('CANCELLED'); },
    }, ctx.trade, prepared, sellerSess), 'CANCELLED', `${tag}: post-sign assertActive blocks persistence`);
    ctx.wf.hooks.onSign = null;
    blockAfterSign = false;
    assert.equal(ctx.jf.records(ctx.binding)[0].state, 'prepared', `${tag}: aborted post-sign left record prepared`);

    // Happy signIntent!
    const signedStored = await signIntent(ctx.context, ctx.trade, prepared, sellerSess);
    assert.equal(signedStored.record.state === 'signed' && signedStored.record.signature === signedStored.signed.signature, true, `${tag}: signIntent transitions prepared -> signed`);
    // Calling signIntent again on signed -> UNAUTHORIZED!
    await expectSolanaFailure(() => signIntent(ctx.context, ctx.trade, signedStored, sellerSess), 'UNAUTHORIZED', `${tag}: signIntent on already-signed -> UNAUTHORIZED`);

    // 2. cancelIntent guards: signed record, S113 unsigned non-prepared while locked -> CONFLICT (not LOCKED), S114 foreign profile -> CONFLICT (0 writes), own unsigned prepared -> cancelled!
    await expectSolanaFailure(() => cancelIntent(ctx.context, ctx.trade, signedStored), 'CONFLICT', `${tag}: cancelIntent refuses signed record -> CONFLICT`);
    const ctxCanc = makeDirectContext(rng, 'native', { journalOptions: { version: 2 } });
    try {
      const snapC = (await readTrustedSnapshot(ctxCanc.reader, ctxCanc.trade, { generation: 0, requestSequence: 1, signal: new AbortController().signal })).value;
      const planC = planRelease(ctxCanc.trade, snapC, 'seller', MARGINS).value;
      const prepC = await prepareIntent(ctxCanc.context, ctxCanc.trade, planC, null);
      // S114: wrong profile on own unsigned prepared -> CONFLICT with 0 writes!
      const writesBeforeWrongProf = ctxCanc.jf.writes.length;
      ctxCanc.jf.setProfile('b'.repeat(32));
      await expectSolanaFailure(() => cancelIntent(ctxCanc.context, ctxCanc.trade, prepC), 'CONFLICT', `${tag}: cancelIntent wrong profile -> CONFLICT`);
      assert.equal(ctxCanc.jf.writes.length, writesBeforeWrongProf, `${tag}: cancelIntent wrong profile performed 0 writes`);
      ctxCanc.jf.setProfile('a'.repeat(32));
      const cancelledC = await cancelIntent(ctxCanc.context, ctxCanc.trade, prepC);
      assert.equal(cancelledC.record.state, 'cancelled', `${tag}: cancelIntent cancels own unsigned prepared`);
      // S113: unsigned 'cancelled' record (signature=null, sendMarkedAt=null) checked BEFORE profileId -> CONFLICT (not LOCKED)!
      ctxCanc.jf.setProfileThrow(true);
      await expectSolanaFailure(() => cancelIntent(ctxCanc.context, ctxCanc.trade, cancelledC), 'CONFLICT', `${tag}: cancelIntent unsigned cancelled record -> CONFLICT before profileId`);
      ctxCanc.jf.setProfileThrow(false);
    } finally {
      ctxCanc.close();
    }

    // 3. markAndSend D9 invariants (including S82, S84, S86, S08, S18, S19, S118)!
    await expectSolanaFailure(() => markAndSend(ctx.context, ctx.trade, prepared, signedStored.signed), 'CONFLICT', `${tag}: markAndSend refuses prepared (non-signed) -> CONFLICT`);
    // S82: signature mismatch checked BEFORE assertActive -> CONFLICT (not CANCELLED)!
    await expectSolanaFailure(
      () => markAndSend({ ...ctx.context, assertActive: () => { throw new SolanaFailure('CANCELLED'); } }, ctx.trade, signedStored, { ...signedStored.signed, signature: key('other-sig') }),
      'CONFLICT',
      `${tag}: markAndSend signature mismatch -> CONFLICT before assertActive`,
    );
    // S84: pre-revoked assertActive on valid signedStored -> CANCELLED with 0 journal writes & 0 broadcasts!
    const writesBeforeS84 = ctx.jf.writes.length;
    await expectSolanaFailure(
      () => markAndSend({ ...ctx.context, assertActive: () => { throw new SolanaFailure('CANCELLED'); } }, ctx.trade, signedStored, signedStored.signed),
      'CANCELLED',
      `${tag}: markAndSend pre-marker assertActive -> CANCELLED`,
    );
    assert.equal(ctx.jf.writes.length === writesBeforeS84 && ctx.cluster.sendCalls.length === 0, true, `${tag}: markAndSend pre-marker assertActive did 0 writes & 0 broadcasts`);

    // Marker write uncertain -> UNAVAILABLE with 0 sendTransaction calls!
    ctx.jf.hooks.onUpdate = async () => { throw new Error('disk-crash'); };
    await expectSolanaFailure(() => markAndSend(ctx.context, ctx.trade, signedStored, signedStored.signed), 'UNAVAILABLE', `${tag}: uncertain marker write -> UNAVAILABLE`);
    assert.equal(ctx.cluster.sendCalls.length, 0, `${tag}: 0 sendTransaction calls on uncertain marker write`);

    // Marker write definite CONFLICT -> CONFLICT with 0 sendTransaction calls!
    ctx.jf.hooks.onUpdate = async () => portFailure('CONFLICT');
    await expectSolanaFailure(() => markAndSend(ctx.context, ctx.trade, signedStored, signedStored.signed), 'CONFLICT', `${tag}: marker write CONFLICT -> CONFLICT`);
    assert.equal(ctx.cluster.sendCalls.length, 0, `${tag}: 0 sendTransaction calls on marker CONFLICT`);
    ctx.jf.hooks.onUpdate = null;

    // assertActive fails AFTER marker write -> marker stays durable, 0 sendTransaction calls!
    let markerDisposed = false;
    ctx.jf.hooks.onUpdate = async (_b, _exp, _id, next) => {
      if (next.state === 'sendMarked') markerDisposed = true;
      return undefined;
    };
    await expectSolanaFailure(() => markAndSend({
      ...ctx.context,
      assertActive: () => { if (markerDisposed) throw new SolanaFailure('CANCELLED'); },
    }, ctx.trade, signedStored, signedStored.signed), 'CANCELLED', `${tag}: disposal after marker write stops broadcast`);
    ctx.jf.hooks.onUpdate = null;
    assert.equal(ctx.cluster.sendCalls.length, 0, `${tag}: 0 sendTransaction calls when disposed after marker`);
    const recAfterMarked = ctx.jf.records(ctx.binding)[0];
    assert.equal(recAfterMarked.state === 'sendMarked' && recAfterMarked.sendMarkedAt !== null, true, `${tag}: durable sendMarked preserved after post-marker disposal`);

    // S82: calling markAndSend on already-'sendMarked' record (same signature!) with revoked assertActive -> CONFLICT (not CANCELLED)!
    const curLoaded = await loadIntents(ctx.jf.journal, ctx.trade);
    const markedStored = { record: curLoaded.records[0], revision: curLoaded.revision, identity: identityForRecord(curLoaded, curLoaded.records[0]) };
    await expectSolanaFailure(
      () => markAndSend({ ...ctx.context, assertActive: () => { throw new SolanaFailure('CANCELLED'); } }, ctx.trade, markedStored, signedStored.signed),
      'CONFLICT',
      `${tag}: markAndSend on sendMarked (same sig) -> CONFLICT before assertActive`,
    );

    // S86, S08, S18, S19, S118: isolated post-marker assertStoredCurrent & sendOnce guards!
    for (const mode of ['S86-stale-read', 'S08-post-read-abort', 'S18-sendOnce-pre-getter', 'S19-sendOnce-post-getter', 'S118-sendOnce-timeout']) {
      const ctxS = makeDirectContext(rng, 'native', { journalOptions: { version: 2 } });
      try {
        const sSess = (await connectWalletRole(ctxS.wf.wallet, ctxS.trade, 'seller', CHAIN)).value;
        const sSnap = (await readTrustedSnapshot(ctxS.reader, ctxS.trade, { generation: 0, requestSequence: 1, signal: new AbortController().signal })).value;
        const sPlan = planRelease(ctxS.trade, sSnap, 'seller', MARGINS).value;
        const sPrep = await prepareIntent(ctxS.context, ctxS.trade, sPlan, null);
        const sSig = await signIntent(ctxS.context, ctxS.trade, sPrep, sSess);
        if (mode === 'S86-stale-read') {
          ctxS.jf.hooks.onRead = async () => ({
            ok: true,
            value: {
              version: 2,
              revision: sSig.revision + 5,
              entries: [{ generation: sSig.identity.generation, intent: sSig.record, replaces: null }],
            },
          });
          await expectSolanaFailure(() => markAndSend(ctxS.context, ctxS.trade, sSig, sSig.signed), 'CONFLICT', `${tag}: post-marker assertStoredCurrent stale revision -> CONFLICT`);
          assert.equal(ctxS.cluster.sendCalls.length, 0, `${tag}: S86 prevented broadcast`);
        } else if (mode === 'S08-post-read-abort') {
          let revokeOnRead = false;
          ctxS.jf.hooks.onRead = async () => { revokeOnRead = true; return undefined; };
          await expectSolanaFailure(
            () => markAndSend({ ...ctxS.context, assertActive: () => { if (revokeOnRead) throw new SolanaFailure('CANCELLED'); } }, ctxS.trade, sSig, sSig.signed),
            'CANCELLED',
            `${tag}: post-marker assertStoredCurrent post-read assertActive -> CANCELLED`,
          );
          assert.equal(ctxS.cluster.sendCalls.length, 0, `${tag}: S08 prevented broadcast`);
        } else if (mode === 'S18-sendOnce-pre-getter') {
          let actCount = 0;
          let getterHit = false;
          const spySendRpc = {};
          Object.defineProperty(spySendRpc, 'sendTransaction', {
            get() {
              getterHit = true;
              return ctxS.cluster.sendRpc.sendTransaction;
            },
          });
          const res18 = await markAndSend({
            ...ctxS.context,
            sendRpc: spySendRpc,
            assertActive: () => {
              actCount++;
              if (actCount >= 5) throw new SolanaFailure('CANCELLED');
            },
          }, ctxS.trade, sSig, sSig.signed);
          assert.equal(res18.record.state === 'unknown' && getterHit === false && ctxS.cluster.sendCalls.length === 0, true, `${tag}: sendOnce pre-getter assertActive blocked sendRpc getter & broadcast`);
        } else if (mode === 'S19-sendOnce-post-getter') {
          let revokedInGetter = false;
          const trapSendRpc = {};
          Object.defineProperty(trapSendRpc, 'sendTransaction', {
            get() {
              revokedInGetter = true;
              return ctxS.cluster.sendRpc.sendTransaction;
            },
          });
          const res19 = await markAndSend({
            ...ctxS.context,
            sendRpc: trapSendRpc,
            assertActive: () => { if (revokedInGetter) throw new SolanaFailure('LOCKED'); },
          }, ctxS.trade, sSig, sSig.signed);
          assert.equal(res19.record.state === 'unknown' && revokedInGetter === true && ctxS.cluster.sendCalls.length === 0, true, `${tag}: sendOnce post-getter assertActive blocked broadcast`);
        } else {
          const holdSend = deferred();
          let sendSignal = null;
          ctxS.cluster.sendBehavior = async () => {
            sendSignal = ctxS.cluster.sendCalls[0].options.signal;
            await holdSend.promise;
            return sSig.signed.signature;
          };
          const res118 = await markAndSend({ ...ctxS.context, timeoutMs: 1 }, ctxS.trade, sSig, sSig.signed);
          holdSend.resolve();
          assert.equal(res118.record.state === 'unknown' && sendSignal?.aborted === true, true, `${tag}: sendOnce timeout aborts signal & marks unknown`);
        }
      } finally {
        ctxS.close();
      }
    }

    // 4. Observe + Drop + Rebuild + Send outcomes ('sent', 'unknown', post-send journal failure)!
    // Genesis bracketing on observeIntent!
    ctx.cluster.handle = async inp => inp.method === 'getGenesisHash' ? key('wrong-obs-1') : undefined;
    await expectSolanaFailure(() => observeIntent(ctx.context, ctx.trade, markedStored.record), 'WRONG_CHAIN', `${tag}: observe leading wrong genesis -> WRONG_CHAIN`);
    // Inner error replaced by WRONG_CHAIN if trailing genesis also fails inside catch!
    let gCount = 0;
    ctx.cluster.handle = async inp => {
      if (inp.method === 'getGenesisHash') return ++gCount === 1 ? COMPILED_GENESIS : key('wrong-obs-catch');
      if (inp.method === 'getSignatureStatuses') throw new Error('rpc-err');
      return undefined;
    };
    await expectSolanaFailure(() => observeIntent(ctx.context, ctx.trade, markedStored.record), 'WRONG_CHAIN', `${tag}: observe catch-path trailing wrong genesis -> WRONG_CHAIN`);
    // Trailing genesis mismatch after successful observeEvidence -> WRONG_CHAIN (floor unchanged)!
    gCount = 0;
    ctx.cluster.advance(10);
    const floorBeforeObs = ctx.context.floors.get(NETWORK_ID) ?? 0;
    ctx.cluster.handle = async inp => {
      if (inp.method === 'getGenesisHash') return ++gCount === 1 ? COMPILED_GENESIS : key('wrong-obs-2');
      return undefined;
    };
    await expectSolanaFailure(() => observeIntent(ctx.context, ctx.trade, markedStored.record), 'WRONG_CHAIN', `${tag}: observe trailing wrong genesis -> WRONG_CHAIN`);
    assert.equal(ctx.context.floors.get(NETWORK_ID) ?? 0, floorBeforeObs, `${tag}: failed trailing genesis did not advance floor`);

    // signatureStatus validation checks!
    ctx.cluster.handle = async inp => inp.method === 'getSignatureStatuses' ? { context: { slot: SLOT - 1 }, value: [null] } : undefined;
    await expectSolanaFailure(() => observeIntent(ctx.context, ctx.trade, markedStored.record), 'INTEGRITY_FAILURE', `${tag}: status contextSlot < minimumSlot -> INTEGRITY_FAILURE`);
    ctx.cluster.handle = async inp => inp.method === 'getSignatureStatuses' ? { context: { slot: ctx.cluster.slot }, value: [] } : undefined;
    await expectSolanaFailure(() => observeIntent(ctx.context, ctx.trade, markedStored.record), 'INTEGRITY_FAILURE', `${tag}: status list length !== 1 -> INTEGRITY_FAILURE`);
    for (const [label, badEntry] of [
      ['bad-level', { slot: SLOT + 1, confirmations: 1, err: null, confirmationStatus: 'bogus' }],
      ['slot-gt-ctx', { slot: ctx.cluster.slot + 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' }],
      ['slot-le-bh', { slot: SLOT, confirmations: 1, err: null, confirmationStatus: 'confirmed' }],
      ['finalized-with-confs', { slot: SLOT + 1, confirmations: 1, err: null, confirmationStatus: 'finalized' }],
      ['confirmed-null-confs', { slot: SLOT + 1, confirmations: null, err: null, confirmationStatus: 'confirmed' }],
      ['neg-confs', { slot: SLOT + 1, confirmations: -1, err: null, confirmationStatus: 'confirmed' }],
    ]) {
      ctx.cluster.handle = async inp => inp.method === 'getSignatureStatuses' ? { context: { slot: ctx.cluster.slot }, value: [badEntry] } : undefined;
      await expectSolanaFailure(() => observeIntent(ctx.context, ctx.trade, markedStored.record), 'INTEGRITY_FAILURE', `${tag}: signatureStatus fault (${label}) -> INTEGRITY_FAILURE`);
    }

    // Confirmed (non-finalized) status -> { kind: 'open' } and applyObservation changes nothing!
    ctx.cluster.handle = null;
    ctx.cluster.land(markedStored.record.signature, { level: 'confirmed', slot: SLOT + 2 });
    const obsConf = await observeIntent(ctx.context, ctx.trade, markedStored.record);
    assert.equal(obsConf.kind, 'open', `${tag}: confirmed status stays open`);
    const writesBeforeOpen = ctx.jf.writes.length;
    const sameOpen = await applyObservation(ctx.context, ctx.trade, markedStored, obsConf);
    assert.equal(sameOpen === markedStored && ctx.jf.writes.length === writesBeforeOpen, true, `${tag}: applyObservation(open) is a 0-write no-op`);

    // Finalized with InstructionError -> landed with summarized err!
    ctx.cluster.land(markedStored.record.signature, { level: 'finalized', slot: SLOT + 3, err: { InstructionError: [0, { Custom: 7 }] } });
    const obsFail = await observeIntent(ctx.context, ctx.trade, markedStored.record);
    assert.equal(obsFail.kind === 'landed' && obsFail.slot === String(SLOT + 3) && obsFail.err === 'InstructionError:0:Custom:7', true, `${tag}: finalized InstructionError summarized`);
    ctx.cluster.statuses.delete(markedStored.record.signature);

    // Expiry proof checks!
    // At exact height === lastValidBlockHeight -> open AND S110 raises floor to exact height!
    ctx.cluster.advance(MAX_PROCESSING_AGE - 10);
    assert.equal(ctx.cluster.height, Number(markedStored.record.lastValidBlockHeight), `${tag}: exact height === lastValidBlockHeight`);
    assert.equal((await observeIntent(ctx.context, ctx.trade, markedStored.record)).kind, 'open', `${tag}: exact lastValidBlockHeight stays open`);
    assert.equal(ctx.context.floors.get(NETWORK_ID), ctx.cluster.height, `${tag}: observeIntent open raises network height floor`);
    // Advance past lastValidBlockHeight (height === lastValid + 5)!
    ctx.cluster.advance(5);
    // S97: floor regression fails INTEGRITY_FAILURE with 0 isBlockhashValid calls!
    ctx.context.floors.set(NETWORK_ID, ctx.cluster.height + 10);
    const callsBeforeFloor = ctx.cluster.calls.filter(c => c.method === 'isBlockhashValid').length;
    await expectSolanaFailure(() => observeIntent(ctx.context, ctx.trade, markedStored.record), 'INTEGRITY_FAILURE', `${tag}: observe height < floor -> INTEGRITY_FAILURE`);
    assert.equal(ctx.cluster.calls.filter(c => c.method === 'isBlockhashValid').length, callsBeforeFloor, `${tag}: observe height < floor stopped before isBlockhashValid`);
    ctx.context.floors.set(NETWORK_ID, ctx.cluster.height - 5);

    // Expiry sub-checks: S99 finalizedSlot < blockhashSlot (with valid getBlock fallback & 0 getBlock calls!), finalized isBlockhashValid true, S101 getBlock height > lastValid AND < height, S102 processed context.slot < finalizedSlot, processed isBlockhashValid true, S106 2nd signatureStatus stale slot & late landing!
    let obsGetBlockHits = 0;
    ctx.cluster.handle = async inp => {
      if (inp.method === 'isBlockhashValid' && inp.params[1].commitment === 'finalized') {
        return { context: { slot: SLOT - 1 }, value: false };
      }
      if (inp.method === 'getBlock') {
        obsGetBlockHits++;
        return { blockhash: ctx.cluster.hashOf(SLOT - 1), blockHeight: ctx.cluster.height, parentSlot: SLOT - 2 };
      }
      return undefined;
    };
    await expectSolanaFailure(() => observeIntent(ctx.context, ctx.trade, markedStored.record), 'INTEGRITY_FAILURE', `${tag}: S99 finalized isBlockhashValid context.slot < blockhashSlot -> INTEGRITY_FAILURE`);
    assert.equal(obsGetBlockHits, 0, `${tag}: S99 finalizedSlot < blockhashSlot rejected before getBlock`);
    ctx.cluster.handle = async inp => inp.method === 'isBlockhashValid' && inp.params[1].commitment === 'finalized' ? { context: { slot: ctx.cluster.slot }, value: true } : undefined;
    await expectSolanaFailure(() => observeIntent(ctx.context, ctx.trade, markedStored.record), 'INTEGRITY_FAILURE', `${tag}: finalized isBlockhashValid=true after expiry -> INTEGRITY_FAILURE`);
    // S101: evidenceHeight = lastValid + 2 (strictly > lastValid, strictly < height = lastValid + 5) -> INTEGRITY_FAILURE!
    ctx.cluster.handle = async inp => inp.method === 'getBlock' ? { blockhash: ctx.cluster.hashOf(ctx.cluster.slot), blockHeight: Number(markedStored.record.lastValidBlockHeight) + 2, parentSlot: ctx.cluster.slot - 1 } : undefined;
    await expectSolanaFailure(() => observeIntent(ctx.context, ctx.trade, markedStored.record), 'INTEGRITY_FAILURE', `${tag}: expiry getBlock height (>lastValid, <height) -> INTEGRITY_FAILURE`);
    // S102: processed isBlockhashValid context.slot < finalizedSlot -> INTEGRITY_FAILURE!
    ctx.cluster.handle = async inp => inp.method === 'isBlockhashValid' && inp.params[1].commitment === 'processed' ? { context: { slot: ctx.cluster.slot - 1 }, value: false } : undefined;
    await expectSolanaFailure(() => observeIntent(ctx.context, ctx.trade, markedStored.record), 'INTEGRITY_FAILURE', `${tag}: processed isBlockhashValid context.slot < finalizedSlot -> INTEGRITY_FAILURE`);
    ctx.cluster.handle = async inp => inp.method === 'isBlockhashValid' && inp.params[1].commitment === 'processed' ? { context: { slot: ctx.cluster.slot }, value: true } : undefined;
    await expectSolanaFailure(() => observeIntent(ctx.context, ctx.trade, markedStored.record), 'INTEGRITY_FAILURE', `${tag}: processed isBlockhashValid=true after expiry -> INTEGRITY_FAILURE`);

    // S106(a): 2nd getSignatureStatuses context.slot < finalizedSlot (even though >= blockhashSlot) -> INTEGRITY_FAILURE!
    let sigStatCalls = 0;
    ctx.cluster.handle = async inp => {
      if (inp.method === 'getSignatureStatuses') {
        sigStatCalls++;
        return { context: { slot: sigStatCalls === 1 ? ctx.cluster.slot : ctx.cluster.slot - 1 }, value: [null] };
      }
      return undefined;
    };
    await expectSolanaFailure(() => observeIntent(ctx.context, ctx.trade, markedStored.record), 'INTEGRITY_FAILURE', `${tag}: 2nd signatureStatus slot < finalizedSlot -> INTEGRITY_FAILURE`);
    // S106(b): 1st getSignatureStatuses null, 2nd returns finalized status -> landed (not dropped)!
    sigStatCalls = 0;
    ctx.cluster.handle = async inp => {
      if (inp.method === 'getSignatureStatuses') {
        sigStatCalls++;
        if (sigStatCalls === 1) return { context: { slot: ctx.cluster.slot }, value: [null] };
        return {
          context: { slot: ctx.cluster.slot },
          value: [{ slot: SLOT + 4, confirmations: null, err: null, status: { Ok: null }, confirmationStatus: 'finalized' }],
        };
      }
      return undefined;
    };
    const lateLanded = await observeIntent(ctx.context, ctx.trade, markedStored.record);
    assert.equal(lateLanded.kind === 'landed' && lateLanded.slot === String(SLOT + 4) && lateLanded.err === null, true, `${tag}: 2nd signatureStatus late landing overrides drop`);
    ctx.cluster.handle = null;

    // Pruned ledger: firstAvailableBlock > blockhashSlot -> stays open!
    ctx.cluster.firstAvailableBlock = SLOT + 1;
    assert.equal((await observeIntent(ctx.context, ctx.trade, markedStored.record)).kind, 'open', `${tag}: pruned ledger (firstAvailableBlock > blockhashSlot) stays open`);
    // Exact firstAvailableBlock === blockhashSlot -> resolves dropped AND S110 raises floor to evidenceHeight!
    ctx.cluster.firstAvailableBlock = SLOT;
    ctx.cluster.advance(2);
    const obsDrop = await observeIntent(ctx.context, ctx.trade, markedStored.record);
    assert.equal(obsDrop.kind, 'dropped', `${tag}: exact firstAvailableBlock===blockhashSlot resolves dropped`);
    assert.equal(ctx.context.floors.get(NETWORK_ID), ctx.cluster.height, `${tag}: observeIntent dropped raises network height floor`);
    // S117: every getSignatureStatuses RPC call carried searchTransactionHistory: true!
    const statusCalls = ctx.cluster.calls.filter(c => c.method === 'getSignatureStatuses');
    assert.equal(statusCalls.length > 0 && statusCalls.every(c => c.params[1]?.searchTransactionHistory === true), true, `${tag}: every getSignatureStatuses sets searchTransactionHistory: true`);
    const droppedStored = await applyObservation(ctx.context, ctx.trade, markedStored, obsDrop);
    assert.equal(droppedStored.record.state, 'dropped', `${tag}: applyObservation writes dropped`);

    // 5. Rebuild dropped intent -> test markAndSend sending 'sent', 'unknown' (bad reply / post-send journal fail)!
    const snap2 = (await readTrustedSnapshot(ctx.reader, ctx.trade, { generation: 0, requestSequence: 2, signal: new AbortController().signal })).value;
    const plan2 = planRelease(ctx.trade, snap2, 'seller', MARGINS).value;
    const prep2 = await prepareIntent(ctx.context, ctx.trade, plan2, droppedStored.identity);
    const sig2 = await signIntent(ctx.context, ctx.trade, prep2, sellerSess);

    // Send returns mismatched signature -> state becomes 'unknown'!
    ctx.cluster.sendBehavior = async () => 'wrong-signature-reply';
    const sentUnk = await markAndSend(ctx.context, ctx.trade, sig2, sig2.signed);
    assert.equal(sentUnk.record.state, 'unknown', `${tag}: mismatched sendTransaction reply -> unknown`);
    assert.equal(ctx.cluster.sendCalls.length === 1 && ctx.cluster.sendCalls[0].rpcOptions.skipPreflight === true && ctx.cluster.sendCalls[0].rpcOptions.maxRetries === 0, true, `${tag}: exact SEND_CONFIG sent once`);
    ctx.cluster.sendBehavior = null;

    // Land failed -> applyObservation writes 'failed'!
    ctx.cluster.advance(2);
    ctx.cluster.land(sentUnk.record.signature, { level: 'finalized', err: 'InsufficientFundsForFee' });
    const failedStored = await applyObservation(ctx.context, ctx.trade, sentUnk, await observeIntent(ctx.context, ctx.trade, sentUnk.record));
    assert.equal(failedStored.record.state === 'failed' && failedStored.record.outcome.err === 'InsufficientFundsForFee', true, `${tag}: landed err writes failed`);

    // Next attempt: post-send journal update fails -> returns markedStored ('sendMarked') cleanly without resending!
    const snap3 = (await readTrustedSnapshot(ctx.reader, ctx.trade, { generation: 0, requestSequence: 3, signal: new AbortController().signal })).value;
    const plan3 = planRelease(ctx.trade, snap3, 'seller', MARGINS).value;
    const prep3 = await prepareIntent(ctx.context, ctx.trade, plan3, null);
    const sig3 = await signIntent(ctx.context, ctx.trade, prep3, sellerSess);
    ctx.jf.hooks.onUpdate = async (_b, _exp, _id, next) => next.state === 'sent' ? portFailure('UNAVAILABLE') : undefined;
    const postSendFail = await markAndSend(ctx.context, ctx.trade, sig3, sig3.signed);
    ctx.jf.hooks.onUpdate = null;
    assert.equal(postSendFail.record.state === 'sendMarked' && ctx.cluster.sendCalls.length === 2, true, `${tag}: post-send journal fail returns markedStored with 1 broadcast`);

    // Land success -> applyObservation writes 'finalized'!
    ctx.cluster.advance(2);
    ctx.cluster.land(postSendFail.record.signature, { level: 'finalized', err: null });
    const finStored = await applyObservation(ctx.context, ctx.trade, postSendFail, await observeIntent(ctx.context, ctx.trade, postSendFail.record));
    assert.equal(finStored.record.state === 'finalized' && finStored.record.outcome.err === null, true, `${tag}: landed success writes finalized`);
  } finally {
    ctx.close();
  }
});

// ============================================================================
// TEST 4: compose.ts Constructor, Sessions, Direct Actions, Prepared Capabilities & Option Capture
// ============================================================================
test('PBT: createSolanaEscrowClient constructor, sessions, direct actions, one-shot capabilities & serialization invariants', async () => {
  const seed = 0x61a7e004;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=solana-compose-core`;

  const env = setupClientEnv(rng, 'native', {
    clusterOptions: { absent: true },
    journalOptions: { version: 1 },
    registryChanges: { extraDeploymentId: 'escrow-v1-alt', extraNetworkId: 'solana-localnet-alt' },
  });
  try {
    // 1. Constructor validation guards!
    const validOpts = {
      rpc: env.cluster.rpc,
      sendRpc: env.cluster.sendRpc,
      wallet: env.wf.wallet,
      journal: env.jf.journal,
      registry: env.registry,
      clock: { now: () => 1_000 },
      margins: MARGINS,
      walletChain: CHAIN,
    };
    await expectSolanaFailure(() => createSolanaEscrowClient(null), 'INVALID_INPUT', `${tag}: null options -> INVALID_INPUT`);
    await expectSolanaFailure(() => createSolanaEscrowClient({ ...validOpts, rpc: null }), 'INVALID_INPUT', `${tag}: null rpc -> INVALID_INPUT`);
    await expectSolanaFailure(() => createSolanaEscrowClient({ ...validOpts, sendRpc: {} }), 'INVALID_INPUT', `${tag}: invalid sendRpc -> INVALID_INPUT`);
    const combinedRpc = { request: env.cluster.rpc.request, sendTransaction: env.cluster.sendRpc.sendTransaction };
    await expectSolanaFailure(() => createSolanaEscrowClient({ ...validOpts, rpc: combinedRpc, sendRpc: combinedRpc }), 'INVALID_INPUT', `${tag}: sendRpc === rpc refused -> INVALID_INPUT`);
    await expectSolanaFailure(() => createSolanaEscrowClient({ ...validOpts, timeoutMs: 0 }), 'INVALID_INPUT', `${tag}: timeoutMs=0 -> INVALID_INPUT`);
    await expectSolanaFailure(() => createSolanaEscrowClient({ ...validOpts, timeoutMs: 60_001 }), 'INVALID_INPUT', `${tag}: timeoutMs=60001 -> INVALID_INPUT`);
    await expectSolanaFailure(() => createSolanaEscrowClient({ ...validOpts, timeoutMs: 1.5 }), 'INVALID_INPUT', `${tag}: float timeoutMs -> INVALID_INPUT`);
    const cMin = createSolanaEscrowClient({ ...validOpts, timeoutMs: 1 });
    try {
      assert.equal(typeof cMin.bind, 'function', `${tag}: timeoutMs=1 boundary client constructed`);
    } finally {
      cMin.dispose();
    }
    const cMax = createSolanaEscrowClient({ ...validOpts, timeoutMs: 60_000 });
    try {
      assert.equal(typeof cMax.bind, 'function', `${tag}: timeoutMs=60000 boundary client constructed`);
    } finally {
      cMax.dispose();
    }

    // C22: Invalid trade (cloned plain object not branded by bind) refused BEFORE journal read across read/intents/journalState!
    let unbrandedReads = 0;
    env.jf.hooks.onRead = async () => { unbrandedReads++; return undefined; };
    assert.equal((await env.client.read({ ...env.trade })).error.code, 'INVALID_INPUT', `${tag}: unbranded trade read -> INVALID_INPUT`);
    assert.equal((await env.client.intents({ ...env.trade })).error.code, 'INVALID_INPUT', `${tag}: unbranded trade intents -> INVALID_INPUT`);
    assert.equal((await env.client.journalState({ ...env.trade })).error.code, 'INVALID_INPUT', `${tag}: unbranded trade journalState -> INVALID_INPUT`);
    assert.equal(unbrandedReads, 0, `${tag}: unbranded trade rejected before journal read`);
    env.jf.hooks.onRead = null;

    // C19 & C95: assertActive checkedProfileId on journalState (0 reads) & prepareJournalMigration (0 reads)!
    let lockedReads = 0;
    env.jf.hooks.onRead = async () => { lockedReads++; return undefined; };
    env.jf.setProfileThrow(true);
    assert.equal((await env.client.journalState(env.trade)).error.code, 'LOCKED', `${tag}: journalState while locked -> LOCKED`);
    assert.equal((await env.client.prepareJournalMigration(env.trade)).error.code, 'LOCKED', `${tag}: prepareJournalMigration while locked -> LOCKED`);
    assert.equal(lockedReads, 0, `${tag}: locked journalState & prepareJournalMigration made 0 reads`);
    assert.equal((await env.client.connect(env.trade, 'seller')).error.code, 'LOCKED', `${tag}: connect while locked -> LOCKED`);
    env.jf.setProfileThrow(false);
    env.jf.hooks.onRead = null;

    // Profile switch mid-connect -> LOCKED!
    env.wf.hooks.onConnect = async () => { env.jf.setProfile('b'.repeat(32)); };
    assert.equal((await env.client.connect(env.trade, 'seller')).error.code, 'LOCKED', `${tag}: profile switch mid-connect -> LOCKED`);
    env.wf.hooks.onConnect = null;
    env.jf.setProfile('a'.repeat(32));

    const sellerRes = await env.client.connect(env.trade, 'seller');
    const buyerRes = await env.client.connect(env.trade, 'buyer');
    assert.equal(sellerRes.ok && buyerRes.ok, true, `${tag}: connect seller & buyer`);
    const sellerSess = sellerRes.value;
    const buyerSess = buyerRes.value;

    // C30, C31, C33: checkSession guards (null session, unbranded wrong-chain -> UNAUTHORIZED not WRONG_CHAIN, genuine wrong-chain -> WRONG_CHAIN, alt deploymentId & alt networkId -> UNAUTHORIZED, foreign client, profile switch)!
    assert.equal((await env.client.fund(env.trade, null)).error.code, 'UNAUTHORIZED', `${tag}: null session -> UNAUTHORIZED`);
    assert.equal((await env.client.fund(env.trade, { ...sellerSess })).error.code, 'UNAUTHORIZED', `${tag}: cloned session -> UNAUTHORIZED`);
    assert.equal((await env.client.fund(env.trade, { ...sellerSess, chain: 'solana:other' })).error.code, 'UNAUTHORIZED', `${tag}: unbranded wrong-chain session -> UNAUTHORIZED before chain check`);
    // C31: genuine wallet session connected on 'solana:devnet' -> WRONG_CHAIN!
    env.wf.hooks.chains = ['solana:devnet'];
    const devnetSess = (await connectWalletRole(env.wf.wallet, env.trade, 'seller', 'solana:devnet')).value;
    env.wf.hooks.chains = [CHAIN];
    assert.equal((await env.client.fund(env.trade, devnetSess)).error.code, 'WRONG_CHAIN', `${tag}: genuine wrong-chain session -> WRONG_CHAIN`);
    // C33: bound trade on alternate deploymentId or alternate networkId (same tradeId) -> UNAUTHORIZED!
    const tradeAltDep = env.client.bind(bindingOf(env.terms, { deploymentId: 'escrow-v1-alt' }), env.terms).value;
    assert.equal((await env.client.fund(tradeAltDep, sellerSess)).error.code, 'UNAUTHORIZED', `${tag}: session bound to different deploymentId -> UNAUTHORIZED`);
    const tradeAltNet = env.client.bind(bindingOf(env.terms, { networkId: 'solana-localnet-alt' }), env.terms).value;
    assert.equal((await env.client.fund(tradeAltNet, sellerSess)).error.code, 'UNAUTHORIZED', `${tag}: session bound to different networkId -> UNAUTHORIZED`);

    const otherClient = createSolanaEscrowClient(validOpts);
    try {
      const otherSess = (await otherClient.connect(env.trade, 'seller')).value;
      assert.equal((await env.client.fund(env.trade, otherSess)).error.code, 'UNAUTHORIZED', `${tag}: session from other client -> UNAUTHORIZED`);
    } finally {
      otherClient.dispose();
    }
    env.jf.setProfile('c'.repeat(32));
    assert.equal((await env.client.fund(env.trade, sellerSess)).error.code, 'LOCKED', `${tag}: profile switch after connect -> LOCKED`);
    env.jf.setProfile('a'.repeat(32));

    // Buyer cannot fund (planned.role='seller' !== session.role='buyer' or planFund UNAUTHORIZED)!
    assert.equal((await env.client.fund(env.trade, buyerSess)).error.code, 'UNAUTHORIZED', `${tag}: buyer cannot fund -> UNAUTHORIZED`);

    // 3. Option capture guards (C04: getter with VALID intentId never invoked; symbol/unknown key/invalid fields) BEFORE any RPC/wallet call!
    const callsBeforeOpts = env.cluster.calls.length;
    let getterInvoked = false;
    const getterOpt = {};
    Object.defineProperty(getterOpt, 'rebuildOf', {
      enumerable: true,
      get() {
        getterInvoked = true;
        return intentIdFor('valid-getter-id');
      },
    });
    assert.equal((await env.client.fund(env.trade, sellerSess, { unknown: 1 })).error.code, 'INVALID_INPUT', `${tag}: fund unknown option -> INVALID_INPUT`);
    assert.equal((await env.client.fund(env.trade, sellerSess, { [Symbol('s')]: 1 })).error.code, 'INVALID_INPUT', `${tag}: fund symbol option -> INVALID_INPUT`);
    assert.equal((await env.client.fund(env.trade, sellerSess, getterOpt)).error.code, 'INVALID_INPUT', `${tag}: fund getter option with valid value -> INVALID_INPUT`);
    assert.equal(getterInvoked, false, `${tag}: exactData rejected getter option without invoking getter`);
    assert.equal((await env.client.fund(env.trade, sellerSess, { sellerTokenAccount: 'not-a-pubkey' })).error.code, 'INVALID_INPUT', `${tag}: fund bad sellerTokenAccount -> INVALID_INPUT`);
    assert.equal((await env.client.prepare(env.trade, sellerSess, 'fund')).error.code, 'INVALID_INPUT', `${tag}: prepare rejects fund (use prepareFunding) -> INVALID_INPUT`);
    assert.equal((await env.client.prepare(env.trade, sellerSess, 'payout', { createAta: 'yes' })).error.code, 'INVALID_INPUT', `${tag}: prepare non-bool createAta -> INVALID_INPUT`);
    assert.equal((await env.client.prepare(env.trade, sellerSess, 'payout', { maxRentTopUpLamports: '-1' })).error.code, 'INVALID_INPUT', `${tag}: prepare negative maxRentTopUpLamports -> INVALID_INPUT`);
    assert.equal((await env.client.release(env.trade, sellerSess, { rebuildOf: '!' })).error.code, 'INVALID_INPUT', `${tag}: release invalid rebuildOf -> INVALID_INPUT`);
    assert.equal((await env.client.release(env.trade, sellerSess, { rebuildOf: { bad: 1 } })).error.code, 'INVALID_INPUT', `${tag}: C100 release invalid object rebuildOf -> INVALID_INPUT`);
    assert.equal(env.cluster.calls.length, callsBeforeOpts, `${tag}: option errors refused before RPC`);

    // 4. prepareFunding -> confirm / cancel one-shot capability invariants!
    const prepFundRes = await env.client.prepareFunding(env.trade, sellerSess);
    assert.equal(prepFundRes.ok, true, `${tag}: prepareFunding succeeds`);
    const prepFund = prepFundRes.value;
    assert.equal(
      Object.isFrozen(prepFund) && Object.isFrozen(prepFund.binding) && Object.isFrozen(prepFund.shape) &&
        prepFund.action === 'fund' && prepFund.role === 'seller' && prepFund.expectedEscrowState === 'absent',
      true,
      `${tag}: PreparedSolanaFunding frozen with exact metadata`,
    );
    assert.equal(env.wf.calls.sign.length === 0 && env.cluster.sendCalls.length === 0, true, `${tag}: prepareFunding makes 0 sign & 0 send calls`);

    // Cloned capability refused UNAUTHORIZED!
    assert.equal((await env.client.confirm({ ...prepFund }, sellerSess)).error.code, 'UNAUTHORIZED', `${tag}: cloned prep confirm -> UNAUTHORIZED`);
    assert.equal((await env.client.cancel({ ...prepFund })).error.code, 'UNAUTHORIZED', `${tag}: cloned prep cancel -> UNAUTHORIZED`);

    // C62: profile switch before cancel() fails LOCKED with 0 journal reads; profile switch inside onRead fails LOCKED with 0 writes!
    let cancReads = 0;
    env.jf.hooks.onRead = async () => { cancReads++; return undefined; };
    env.jf.setProfile('d'.repeat(32));
    assert.equal((await env.client.cancel(prepFund)).error.code, 'LOCKED', `${tag}: cancel with switched profile -> LOCKED`);
    assert.equal(cancReads, 0, `${tag}: cancel pre-read profile check made 0 reads`);
    env.jf.setProfile('a'.repeat(32));
    env.jf.hooks.onRead = null;

    // Prepare a fresh funding review after prepFund was consumed by the locked cancel attempt (wait: prepFund's record is still prepared because cancel returned LOCKED before cancelling it; cancel it cleanly via recover first!).
    await env.client.recover(env.trade);
    const prepFundRevoke = (await env.client.prepareFunding(env.trade, sellerSess)).value;
    // Cancel revokes synchronously while confirm is paused in wallet prompt -> 0 signature persisted, 0 broadcasts!
    const signEntered = deferred();
    const signRelease = deferred();
    env.wf.hooks.onSign = async () => {
      signEntered.resolve();
      await signRelease.promise;
    };
    const confirmP = env.client.confirm(prepFundRevoke, sellerSess);
    // Duplicate concurrent confirm synchronously returns CONFLICT!
    assert.equal((await env.client.confirm(prepFundRevoke, sellerSess)).error.code, 'CONFLICT', `${tag}: duplicate concurrent confirm -> CONFLICT`);
    await signEntered.promise;
    // Cancel while paused in wallet prompt!
    const cancelP = env.client.cancel(prepFundRevoke);
    // Double cancel synchronously returns CONFLICT!
    assert.equal((await env.client.cancel(prepFundRevoke)).error.code, 'CONFLICT', `${tag}: duplicate cancel -> CONFLICT`);
    env.wf.hooks.onSign = null;
    signRelease.resolve();
    const [confR, cancR] = await Promise.all([confirmP, cancelP]);
    assert.equal(confR.ok === false && confR.error.code === 'CANCELLED', true, `${tag}: revoked confirm returns CANCELLED`);
    assert.equal(cancR.ok, true, `${tag}: queued cancel completes cleanly`);
    assert.equal(env.cluster.sendCalls.length, 0, `${tag}: revoked confirm never sent`);
    assert.equal(env.jf.records(env.binding).at(-1).state, 'cancelled', `${tag}: unsigned prepared record cancelled cleanly`);

    // C53: cancel paused in onRead sets revoked=true while status==='prepared' -> confirm synchronously returns CONFLICT (not CANCELLED)!
    const prepC53 = (await env.client.prepareFunding(env.trade, sellerSess)).value;
    const cancReadEntered = deferred();
    const cancReadRelease = deferred();
    env.jf.hooks.onRead = async () => {
      cancReadEntered.resolve();
      await cancReadRelease.promise;
      return undefined;
    };
    const cancC53P = env.client.cancel(prepC53);
    await cancReadEntered.promise;
    assert.equal((await env.client.confirm(prepC53, sellerSess)).error.code, 'CONFLICT', `${tag}: confirm on revoked-while-cancelling prep -> synchronous CONFLICT`);
    env.jf.hooks.onRead = null;
    cancReadRelease.resolve();
    assert.equal((await cancC53P).ok, true, `${tag}: paused cancel completes ok`);

    // C41: while confirm paused in onSign, BOTH cancel(prep) AND setProfile('e'...) -> LOCKED (not CANCELLED), isolating prepareReview L373!
    const prepC41 = (await env.client.prepareFunding(env.trade, sellerSess)).value;
    const c41Entered = deferred();
    const c41Release = deferred();
    env.wf.hooks.onSign = async () => {
      c41Entered.resolve();
      await c41Release.promise;
    };
    const c41ConfP = env.client.confirm(prepC41, sellerSess);
    await c41Entered.promise;
    const c41CancP = env.client.cancel(prepC41);
    env.jf.setProfile('e'.repeat(32));
    env.wf.hooks.onSign = null;
    c41Release.resolve();
    const [c41ConfR, c41CancR] = await Promise.all([c41ConfP, c41CancP]);
    env.jf.setProfile('a'.repeat(32));
    assert.equal(c41ConfR.ok === false && c41ConfR.error.code === 'LOCKED', true, `${tag}: C41 profile switch beats revoke -> LOCKED`);
    assert.equal(c41CancR.ok === false && c41CancR.error.code === 'LOCKED', true, `${tag}: C41 queued cancel also sees LOCKED`);
    await env.client.recover(env.trade);

    // Confirm with wrong session object (same role re-connected!) -> UNAUTHORIZED & auto-cancels prepared record; C58 cancel after consumed -> CONFLICT with 0 reads!
    const prepFund2 = (await env.client.prepareFunding(env.trade, sellerSess)).value;
    const sellerSess2 = (await env.client.connect(env.trade, 'seller')).value;
    assert.equal((await env.client.confirm(prepFund2, sellerSess2)).error.code, 'UNAUTHORIZED', `${tag}: confirm with different session instance -> UNAUTHORIZED`);
    assert.equal(env.jf.records(env.binding).at(-1).state, 'cancelled', `${tag}: failed confirm cleaned up prepared record`);
    let consumedCancReads = 0;
    env.jf.hooks.onRead = async () => { consumedCancReads++; return undefined; };
    assert.equal((await env.client.cancel(prepFund2)).error.code, 'CONFLICT', `${tag}: cancel after confirm consumed -> CONFLICT`);
    assert.equal(consumedCancReads, 0, `${tag}: cancel after consumed made 0 journal reads`);
    env.jf.hooks.onRead = null;

    // 5. Full native lifecycle via prepareFunding+confirm -> C25 read veto -> release -> C49 native rent top-up mismatch -> payout with reconcile!
    const prepFund3 = (await env.client.prepareFunding(env.trade, sellerSess)).value;
    const fundSub = await env.client.confirm(prepFund3, sellerSess);
    assert.equal(fundSub.ok && fundSub.value.state === 'sent' && Object.isFrozen(fundSub.value), true, `${tag}: confirm funding succeeds and returns frozen SolanaSubmission`);
    env.cluster.advance(2);
    env.cluster.setEscrow({ state: 0, paid: 0 });
    env.cluster.land(fundSub.value.signature, { level: 'finalized', err: null });
    const afterFundRec = await env.client.reconcile(env.trade);
    assert.equal(afterFundRec.ok && afterFundRec.value.at(-1).state === 'finalized', true, `${tag}: reconcile finalizes funding`);

    // C25: client.read(trade) rejects absent escrow when journal records finalized funding -> INTEGRITY_FAILURE!
    const savedEscrowAcc = env.cluster.world.accounts.get(env.cluster.escrow.address);
    env.cluster.world.accounts.delete(env.cluster.escrow.address);
    assert.equal((await env.client.read(env.trade)).error.code, 'INTEGRITY_FAILURE', `${tag}: read rejects absent escrow after finalized fund -> INTEGRITY_FAILURE`);
    env.cluster.world.accounts.set(env.cluster.escrow.address, savedEscrowAcc);

    // Direct release with wallet rejection -> auto-cancels prepared record!
    env.wf.hooks.rejectSign = true;
    assert.equal((await env.client.release(env.trade, sellerSess)).error.code, 'USER_REJECTED', `${tag}: direct release USER_REJECTED`);
    env.wf.hooks.rejectSign = false;
    assert.equal(env.jf.records(env.binding).at(-1).state, 'cancelled', `${tag}: rejected direct release cleaned up prepared record`);

    // Direct release happy path!
    const relSub = await env.client.release(env.trade, sellerSess);
    assert.equal(relSub.ok && relSub.value.state === 'sent', true, `${tag}: direct release succeeds`);
    env.cluster.advance(2);
    env.cluster.setEscrow({ state: 1, paid: 0 });
    env.cluster.land(relSub.value.signature, { level: 'finalized', err: null });
    assert.equal((await env.client.reconcile(env.trade)).value.at(-1).state, 'finalized', `${tag}: reconcile finalizes release`);

    // C49: native payout with rent top-up shortfall changing 100 -> 200 between prepare & confirm -> message bytes differ -> CONFLICT with 0 wallet sign calls!
    const amountNum = Number(env.terms.amountBaseUnits);
    env.cluster.advance(1);
    env.cluster.setEscrow({ state: 1, paid: 0 }, amountNum + RENT_MIN - 100);
    const prepRent = (await env.client.prepare(env.trade, buyerSess, 'payout', { maxRentTopUpLamports: '1000000' })).value;
    env.cluster.advance(1);
    env.cluster.setEscrow({ state: 1, paid: 0 }, amountNum + RENT_MIN - 200);
    const signBeforeRent = env.wf.calls.sign.length;
    assert.equal((await env.client.confirm(prepRent, buyerSess)).error.code, 'CONFLICT', `${tag}: C49 changed rent top-up message bytes -> CONFLICT`);
    assert.equal(env.wf.calls.sign.length, signBeforeRent, `${tag}: C49 rejected before wallet sign`);
    env.cluster.setEscrow({ state: 1, paid: 0 });

    // prepare('payout') by buyer -> revalidate detects changed chain state (paidOut=1) -> CONFLICT!
    const prepPay = (await env.client.prepare(env.trade, buyerSess, 'payout')).value;
    env.cluster.advance(1);
    env.cluster.setEscrow({ state: 1, paid: 1 });
    assert.equal((await env.client.confirm(prepPay, buyerSess)).error.code, 'CONFLICT', `${tag}: revalidate rejects changed escrow state -> CONFLICT`);
    // Restore unpaid state, prepare('payout') -> C50 pre-sign blockhash expiry (> MAX_PROCESSING_AGE) -> EXPIRED with 0 sign & 0 send calls!
    env.cluster.advance(1);
    env.cluster.setEscrow({ state: 1, paid: 0 });
    const prepExp = (await env.client.prepare(env.trade, buyerSess, 'payout')).value;
    env.cluster.advance(MAX_PROCESSING_AGE + 1);
    const signBeforeExp = env.wf.calls.sign.length;
    const sendBeforeExp = env.cluster.sendCalls.length;
    assert.equal((await env.client.confirm(prepExp, buyerSess)).error.code, 'EXPIRED', `${tag}: C50 pre-sign recheckPreparedBlockhash expired -> EXPIRED`);
    assert.equal(env.wf.calls.sign.length === signBeforeExp && env.cluster.sendCalls.length === sendBeforeExp, true, `${tag}: C50 pre-sign expiry made 0 sign & 0 send calls`);

    // C36: post-sign revalidation catches blockhash expiry while wallet prompt was open -> EXPIRED with 0 broadcasts!
    const prepPostExp = (await env.client.prepare(env.trade, buyerSess, 'payout')).value;
    const sendBeforePostExp = env.cluster.sendCalls.length;
    env.wf.hooks.onSign = async () => { env.cluster.advance(MAX_PROCESSING_AGE + 2); };
    assert.equal((await env.client.confirm(prepPostExp, buyerSess)).error.code, 'EXPIRED', `${tag}: C36 post-sign revalidation catches expiry -> EXPIRED`);
    env.wf.hooks.onSign = null;
    assert.equal(env.cluster.sendCalls.length, sendBeforePostExp, `${tag}: C36 post-sign expiry prevented broadcast`);
    // Reconcile drops the expired signed record before continuing!
    assert.equal((await env.client.reconcile(env.trade)).ok, true, `${tag}: reconcile drops expired signed payout`);
    const droppedPostExpId = env.jf.records(env.binding).at(-1).intentId;

    // Happy buyer payout rebuild & finalize!
    const prepPay2 = (await env.client.prepare(env.trade, buyerSess, 'payout', { rebuildOf: droppedPostExpId })).value;
    const paySub = await env.client.confirm(prepPay2, buyerSess);
    assert.equal(paySub.ok && paySub.value.state === 'sent', true, `${tag}: buyer confirm payout succeeds`);
    env.cluster.advance(2);
    env.cluster.setEscrow({ state: 1, paid: 1 });
    env.cluster.land(paySub.value.signature, { level: 'finalized', err: null });
    assert.equal((await env.client.reconcile(env.trade)).value.at(-1).state, 'finalized', `${tag}: reconcile finalizes payout`);

    // 6. dispose() idempotency, C21 disposed-before-isBound check, C89 0 connect calls on disposed, & total refusal across all methods!
    const connectBeforeDisp = env.wf.calls.connect;
    env.client.dispose();
    env.client.dispose();
    assert.equal((await env.client.connect(env.trade, 'seller')).error.code, 'CANCELLED', `${tag}: disposed connect -> CANCELLED`);
    assert.equal(env.wf.calls.connect, connectBeforeDisp, `${tag}: C89 disposed connect made 0 wallet connect calls`);
    assert.equal((await env.client.read({ ...env.trade })).error.code, 'CANCELLED', `${tag}: C21 disposed read on unbranded trade -> CANCELLED before INVALID_INPUT`);
    assert.equal((await env.client.read(env.trade)).error.code, 'CANCELLED', `${tag}: disposed read -> CANCELLED`);
    assert.equal((await env.client.intents(env.trade)).error.code, 'CANCELLED', `${tag}: disposed intents -> CANCELLED`);
    assert.equal((await env.client.journalState(env.trade)).error.code, 'CANCELLED', `${tag}: disposed journalState -> CANCELLED`);
    assert.equal((await env.client.reconcile(env.trade)).error.code, 'CANCELLED', `${tag}: disposed reconcile -> CANCELLED`);
    assert.equal((await env.client.recover(env.trade)).error.code, 'CANCELLED', `${tag}: disposed recover -> CANCELLED`);
    assert.equal((await env.client.prepareJournalMigration(env.trade)).error.code, 'CANCELLED', `${tag}: disposed prepareJournalMigration -> CANCELLED`);
  } finally {
    env.close();
  }

  // 7. Isolated compose.ts edge harnesses: C23 serialization lock chaining, C21/C24/C96/C90/C95 disposal races, C43 post-prepare disposal auto-cancel, C08/C26/C47/C48/C63 tamper & C19 post-marker lock!
  // (a) C23 lock chaining + C24 queued dispose + C21 immediate disposed refusal + C96 reader.dispose() aborting in-flight RPC!
  const envSer = setupClientEnv(rng, 'native', { journalOptions: { version: 1 } });
  try {
    const readIn = deferred();
    const readHold = deferred();
    let capturedSignal = null;
    let op2Reads = 0;
    envSer.cluster.handle = async inp => {
      if (inp.method === 'getMultipleAccounts') {
        capturedSignal = inp.signal;
        readIn.resolve();
        await readHold.promise;
      }
      return undefined;
    };
    const op1P = envSer.client.read(envSer.trade);
    await readIn.promise;
    envSer.jf.hooks.onRead = async () => { op2Reads++; return undefined; };
    const op2P = envSer.client.intents(envSer.trade);
    // Execute a genuine unserialized async wallet connect() while op1 holds the per-trade lock;
    // if serialized() failed to chain locks, op2P would run journal.read during these async turns!
    const probeConn = await envSer.client.connect(envSer.trade, 'seller');
    assert.equal(probeConn.ok && op2Reads === 0, true, `${tag}: C23 queued op2 does not start while op1 holds per-trade lock`);
    envSer.cluster.handle = null;
    readHold.resolve();
    const [op1R, op2R] = await Promise.all([op1P, op2P]);
    assert.equal(op1R.ok && op2R.ok && op2Reads === 1, true, `${tag}: C23 queued op2 runs strictly after op1 finishes`);

    // Now test C96 (dispose aborts reader signal), C24 (queued op returns CANCELLED with 0 reads), and C21 (new call after dispose returns CANCELLED immediately without waiting on op1)!
    const readIn2 = deferred();
    const readHold2 = deferred();
    capturedSignal = null;
    op2Reads = 0;
    envSer.jf.hooks.onRead = null;
    envSer.cluster.handle = async inp => {
      if (inp.method === 'getMultipleAccounts') {
        capturedSignal = inp.signal;
        readIn2.resolve();
        await readHold2.promise;
      }
      return undefined;
    };
    const holdOp1 = envSer.client.read(envSer.trade);
    await readIn2.promise;
    envSer.jf.hooks.onRead = async () => { op2Reads++; return undefined; };
    const queuedOp2 = envSer.client.intents(envSer.trade);
    envSer.client.dispose();
    assert.equal(capturedSignal?.aborted, true, `${tag}: C96 dispose aborts in-flight reader RPC signal`);
    // C21: post-dispose call resolves immediately WITHOUT awaiting readHold2!
    const immDisp = await envSer.client.intents(envSer.trade);
    assert.equal(immDisp.ok === false && immDisp.error.code === 'CANCELLED', true, `${tag}: C21 post-dispose call returns CANCELLED immediately without waiting on lock`);
    readHold2.resolve();
    const [holdR, qR] = await Promise.all([holdOp1, queuedOp2]);
    assert.equal(holdR.ok === false && holdR.error.code === 'CANCELLED', true, `${tag}: C96 aborted in-flight read returns CANCELLED`);
    assert.equal(qR.ok === false && qR.error.code === 'CANCELLED' && op2Reads === 0, true, `${tag}: C24 queued op returns CANCELLED with 0 reads after dispose`);
  } finally {
    envSer.close();
  }

  // (b) C90 dispose inside connect + C95 dispose inside journalState + C43 dispose inside prepareFunding write!
  const envConn = setupClientEnv(rng, 'native', { journalOptions: { version: 1 } });
  try {
    envConn.wf.hooks.onConnect = async () => { envConn.client.dispose(); };
    assert.equal((await envConn.client.connect(envConn.trade, 'seller')).error.code, 'CANCELLED', `${tag}: C90 dispose mid-connect -> CANCELLED`);
  } finally {
    envConn.close();
  }
  const envJs = setupClientEnv(rng, 'native', { journalOptions: { version: 1 } });
  try {
    envJs.jf.hooks.onRead = async () => { envJs.client.dispose(); return undefined; };
    assert.equal((await envJs.client.journalState(envJs.trade)).error.code, 'CANCELLED', `${tag}: C95 dispose mid-journalState -> CANCELLED`);
  } finally {
    envJs.close();
  }
  const envC43 = setupClientEnv(rng, 'native', { clusterOptions: { absent: true }, journalOptions: { version: 1 } });
  try {
    const s43 = (await envC43.client.connect(envC43.trade, 'seller')).value;
    envC43.jf.hooks.onWrite = async () => { envC43.client.dispose(); return undefined; };
    const r43 = await envC43.client.prepareFunding(envC43.trade, s43);
    envC43.jf.hooks.onWrite = null;
    assert.equal(r43.ok === false && r43.error.code === 'CANCELLED', true, `${tag}: C43 dispose after prepareFunding write -> CANCELLED`);
    assert.equal(envC43.jf.records(envC43.binding)[0].state, 'cancelled', `${tag}: C43 post-prepare disposal auto-cancelled prepared record`);
  } finally {
    envC43.close();
  }

  // (c) C08, C26, C47, C63 tamper checks (v1 createdAt tamper & v2 generation tamper) + C48 external state change + C19 post-marker lock!
  const envTamperV1 = setupClientEnv(rng, 'native', { journalOptions: { version: 1 } });
  try {
    const sT1 = (await envTamperV1.client.connect(envTamperV1.trade, 'seller')).value;
    const pConfT = (await envTamperV1.client.prepare(envTamperV1.trade, sT1, 'release')).value;
    const slot1 = envTamperV1.jf.slotOf(envTamperV1.binding);
    const origRec1 = slot1.records.get(pConfT.intentId);
    slot1.records.set(pConfT.intentId, { ...origRec1, createdAt: origRec1.createdAt + 5, updatedAt: origRec1.updatedAt + 5 });
    const signBeforeT1 = envTamperV1.wf.calls.sign.length;
    assert.equal((await envTamperV1.client.confirm(pConfT, sT1)).error.code, 'INTEGRITY_FAILURE', `${tag}: C08/C47 tampered createdAt before confirm -> INTEGRITY_FAILURE`);
    assert.equal(envTamperV1.wf.calls.sign.length === signBeforeT1 && slot1.records.get(pConfT.intentId).state === 'prepared', true, `${tag}: C26 cancelLocal refuses to cancel tampered record`);
    // Restore original so we can prepare a fresh one to test cancel() tamper (C63)!
    slot1.records.set(pConfT.intentId, origRec1);
    await envTamperV1.client.recover(envTamperV1.trade);
    const pCancT = (await envTamperV1.client.prepare(envTamperV1.trade, sT1, 'release')).value;
    const origRec2 = slot1.records.get(pCancT.intentId);
    slot1.records.set(pCancT.intentId, { ...origRec2, createdAt: origRec2.createdAt + 5, updatedAt: origRec2.updatedAt + 5 });
    const writesBeforeCancT = envTamperV1.jf.writes.length;
    assert.equal((await envTamperV1.client.cancel(pCancT)).error.code, 'INTEGRITY_FAILURE', `${tag}: C63 tampered createdAt before cancel -> INTEGRITY_FAILURE`);
    assert.equal(envTamperV1.jf.writes.length, writesBeforeCancT, `${tag}: C63 tampered cancel performed 0 writes`);
  } finally {
    envTamperV1.close();
  }

  const envTamperV2 = setupClientEnv(rng, 'native', { journalOptions: { version: 2 } });
  try {
    const sT2 = (await envTamperV2.client.connect(envTamperV2.trade, 'seller')).value;
    const pConfV2 = (await envTamperV2.client.prepare(envTamperV2.trade, sT2, 'release')).value;
    const slot2 = envTamperV2.jf.slotOf(envTamperV2.binding);
    const entry2 = slot2.entries.get(pConfV2.intentId);
    entry2.generation += 1;
    slot2.revision += 1;
    const signBeforeV2 = envTamperV2.wf.calls.sign.length;
    assert.equal((await envTamperV2.client.confirm(pConfV2, sT2)).error.code, 'INTEGRITY_FAILURE', `${tag}: C47 v2 tampered generation before confirm -> INTEGRITY_FAILURE`);
    assert.equal(envTamperV2.wf.calls.sign.length === signBeforeV2 && entry2.intent.state === 'prepared', true, `${tag}: C26 v2 cancelLocal refuses mismatched generation`);
    entry2.generation -= 1;
    slot2.revision -= 1;
    await envTamperV2.client.recover(envTamperV2.trade);
    const pCancV2 = (await envTamperV2.client.prepare(envTamperV2.trade, sT2, 'release')).value;
    const entry2b = slot2.entries.get(pCancV2.intentId);
    entry2b.generation += 1;
    slot2.revision += 1;
    const writesBeforeCancV2 = envTamperV2.jf.writes.length;
    assert.equal((await envTamperV2.client.cancel(pCancV2)).error.code, 'INTEGRITY_FAILURE', `${tag}: C63 v2 tampered generation before cancel -> INTEGRITY_FAILURE`);
    assert.equal(envTamperV2.jf.writes.length, writesBeforeCancV2, `${tag}: C63 v2 tampered cancel performed 0 writes`);
  } finally {
    envTamperV2.close();
  }

  // (d) C48(a) external prepared->cancelled before confirm, C48(b) external signed->sendMarked during confirm, & C19 lock inside onUpdate right after sendMarked!
  const envC48 = setupClientEnv(rng, 'native', { journalOptions: { version: 2 } });
  try {
    const s48 = (await envC48.client.connect(envC48.trade, 'seller')).value;
    // C48(a): externally transition prepared -> cancelled before confirm -> CONFLICT with 0 RPC & 0 sign calls!
    const p48a = (await envC48.client.prepare(envC48.trade, s48, 'release')).value;
    const slot48 = envC48.jf.slotOf(envC48.binding);
    const ent48a = slot48.entries.get(p48a.intentId);
    ent48a.intent = transitionIntent(ent48a.intent, 'cancelled', ent48a.intent.updatedAt + 1);
    const callsBefore48a = envC48.cluster.calls.length;
    const signBefore48a = envC48.wf.calls.sign.length;
    assert.equal((await envC48.client.confirm(p48a, s48)).error.code, 'CONFLICT', `${tag}: C48(a) external cancelled before confirm -> CONFLICT`);
    assert.equal(envC48.cluster.calls.length === callsBefore48a && envC48.wf.calls.sign.length === signBefore48a, true, `${tag}: C48(a) stopped before RPC & sign`);

    // C48(b): externally transition signed -> sendMarked during confirm -> post-sign revalidate returns CONFLICT with 0 broadcasts!
    const p48b = (await envC48.client.prepare(envC48.trade, s48, 'release')).value;
    envC48.jf.hooks.onUpdate = async (_b, _exp, identity, next) => {
      if (next.state === 'signed') {
        const ent = slot48.entries.get(identity.intentId);
        ent.intent = transitionIntent(next, 'sendMarked', next.updatedAt + 1);
        slot48.revision++;
        return { ok: true, value: slot48.revision };
      }
      return undefined;
    };
    assert.equal((await envC48.client.confirm(p48b, s48)).error.code, 'CONFLICT', `${tag}: C48(b) external signed->sendMarked -> CONFLICT`);
    envC48.jf.hooks.onUpdate = null;
    assert.equal(envC48.cluster.sendCalls.length, 0, `${tag}: C48(b) prevented broadcast`);
  } finally {
    envC48.close();
  }

  const envC19 = setupClientEnv(rng, 'native', { journalOptions: { version: 2 } });
  try {
    const s19 = (await envC19.client.connect(envC19.trade, 'seller')).value;
    const p19 = (await envC19.client.prepare(envC19.trade, s19, 'release')).value;
    envC19.jf.hooks.onUpdate = async (_b, _exp, _id, next) => {
      if (next.state === 'sendMarked') envC19.jf.setProfileThrow(true);
      return undefined;
    };
    assert.equal((await envC19.client.confirm(p19, s19)).error.code, 'LOCKED', `${tag}: C19 profile lock after sendMarked stops broadcast -> LOCKED`);
    envC19.jf.hooks.onUpdate = null;
    envC19.jf.setProfileThrow(false);
    assert.equal(envC19.cluster.sendCalls.length, 0, `${tag}: C19 post-marker lock prevented broadcast`);
  } finally {
    envC19.close();
  }

  // (e) C106 (post-read assertActive in act) & C107 (post-read assertActive in prepareReview) + C98 (codeOf plain Error -> UNAVAILABLE)!
  const envPostRead = setupClientEnv(rng, 'native', { journalOptions: { version: 2 } });
  try {
    const sPR = (await envPostRead.client.connect(envPostRead.trade, 'seller')).value;
    let prJournalReads = 0;
    envPostRead.jf.hooks.onRead = async () => { prJournalReads++; return undefined; };
    envPostRead.cluster.handle = async inp => {
      if (inp.method === 'getMultipleAccounts') envPostRead.jf.setProfile('e'.repeat(32));
      return undefined;
    };
    const bhBefore106 = envPostRead.cluster.calls.filter(c => c.method === 'getLatestBlockhash').length;
    assert.equal((await envPostRead.client.release(envPostRead.trade, sPR)).error.code, 'LOCKED', `${tag}: C106 act post-read assertActive catches profile switch -> LOCKED`);
    assert.equal(prJournalReads === 0 && envPostRead.cluster.calls.filter(c => c.method === 'getLatestBlockhash').length === bhBefore106, true, `${tag}: C106 rejected before prepareIntent/getLatestBlockhash`);

    envPostRead.jf.setProfile('a'.repeat(32));
    assert.equal((await envPostRead.client.prepare(envPostRead.trade, sPR, 'release')).error.code, 'LOCKED', `${tag}: C107 prepareReview post-read assertActive catches profile switch -> LOCKED`);
    assert.equal(prJournalReads === 0 && envPostRead.cluster.calls.filter(c => c.method === 'getLatestBlockhash').length === bhBefore106, true, `${tag}: C107 rejected before prepareIntent/getLatestBlockhash`);
  } finally {
    envPostRead.close();
  }

  const envCodeOf = setupClientEnv(rng, 'native', { journalOptions: { version: 1 } });
  try {
    Object.defineProperty(envCodeOf.jf.journal, 'migrate', {
      configurable: true,
      get() { throw new Error('boom-non-solana'); },
    });
    assert.equal((await envCodeOf.client.prepareJournalMigration(envCodeOf.trade)).error.code, 'UNAVAILABLE', `${tag}: C98 plain Error inside serialized maps via codeOf to UNAVAILABLE`);
  } finally {
    envCodeOf.close();
  }
});

// ============================================================================
// TEST 5: compose.ts reconcile, recover, journalState, Explicit v1->v2 Migration & Retirement
// ============================================================================
test('PBT: createSolanaEscrowClient reconcile, recover, journalState, explicit v1->v2 migration & retirement invariants', async () => {
  const seed = 0x61a7e005;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=solana-compose-v2-migrate`;

  const env = setupClientEnv(rng, 'native', { journalOptions: { version: 1 } });
  try {
    const sellerSess = (await env.client.connect(env.trade, 'seller')).value;

    // 1. journalState on v1 shows version=1, migrationSupported=true, and deeply frozen (C119)!
    const js1 = await env.client.journalState(env.trade);
    assert.equal(
      js1.ok && Object.isFrozen(js1.value) && Object.isFrozen(js1.value.entries) &&
        js1.value.version === 1 && js1.value.revision === 0 && js1.value.migrationSupported === true && js1.value.entries.length === 0,
      true,
      `${tag}: v1 journalState metadata frozen`,
    );

    // Prepare an unsigned local release review (leaves 1 'prepared' record in v1)!
    const preMigReview = (await env.client.prepare(env.trade, sellerSess, 'release')).value;
    // C67: reconcile() skips THIS profile's unsigned prepared record with 0 RPC calls!
    const rpcBeforeSkip = env.cluster.calls.length;
    const recSkip = await env.client.reconcile(env.trade);
    assert.equal(recSkip.ok && recSkip.value.length === 1 && recSkip.value[0].state === 'prepared' && env.cluster.calls.length === rpcBeforeSkip, true, `${tag}: reconcile skips own unsigned prepared with 0 RPC calls`);

    // 2. prepareJournalMigration & confirmJournalMigration refusal & epoch revocation matrix!
    // C75: profile switch mid-read during prepareJournalMigration -> LOCKED!
    env.jf.hooks.onRead = async () => { env.jf.setProfile('e'.repeat(32)); return undefined; };
    assert.equal((await env.client.prepareJournalMigration(env.trade)).error.code, 'LOCKED', `${tag}: C75 profile switch mid-prepareJournalMigration -> LOCKED`);
    env.jf.hooks.onRead = null;
    env.jf.setProfile('a'.repeat(32));

    // C76: journal.migrate removed mid-read during prepareJournalMigration -> UNSUPPORTED_VERSION!
    const savedMigFn = env.jf.journal.migrate;
    env.jf.hooks.onRead = async () => { env.jf.journal.migrate = undefined; return undefined; };
    assert.equal((await env.client.prepareJournalMigration(env.trade)).error.code, 'UNSUPPORTED_VERSION', `${tag}: C76 migrate port removed mid-prepareJournalMigration -> UNSUPPORTED_VERSION`);
    env.jf.hooks.onRead = null;
    env.jf.journal.migrate = savedMigFn;

    // C78: checkMigrationCapacity inside prepareJournalMigration (unresolved record at MAX_SAFE_INTEGER-2 -> LIMIT_EXCEEDED)!
    const openRecForCap = env.jf.records(env.binding)[0];
    env.jf.hooks.onRead = async () => ({ ok: true, value: { revision: Number.MAX_SAFE_INTEGER - 2, records: [openRecForCap] } });
    assert.equal((await env.client.prepareJournalMigration(env.trade)).error.code, 'LIMIT_EXCEEDED', `${tag}: C78 prepareJournalMigration capacity overflow -> LIMIT_EXCEEDED`);
    env.jf.hooks.onRead = null;

    const callsBeforeMig = env.cluster.calls.length;
    const signBeforeMig = env.wf.calls.sign.length;
    const migPrep = await env.client.prepareJournalMigration(env.trade);
    assert.equal(
      migPrep.ok && Object.isFrozen(migPrep.value) && migPrep.value.fromVersion === 1 && migPrep.value.toVersion === 2 &&
        migPrep.value.recordCount === 1 && migPrep.value.revision === 1 && migPrep.value.requiresUpgradedReader === true,
      true,
      `${tag}: prepareJournalMigration frozen review`,
    );
    assert.equal(env.cluster.calls.length === callsBeforeMig && env.wf.calls.sign.length === signBeforeMig, true, `${tag}: prepareJournalMigration makes 0 RPC & 0 wallet calls`);

    // Cloned migration review -> UNAUTHORIZED!
    assert.equal((await env.client.confirmJournalMigration({ ...migPrep.value })).error.code, 'UNAUTHORIZED', `${tag}: cloned migration review -> UNAUTHORIZED`);

    // Uncertain migration write revokes pre-migration prepared reviews!
    env.jf.hooks.onMigrate = async () => portFailure('TIMEOUT');
    const migPrepUnk = (await env.client.prepareJournalMigration(env.trade)).value;
    const unkMigRes = await env.client.confirmJournalMigration(migPrepUnk);
    env.jf.hooks.onMigrate = null;
    assert.equal(unkMigRes.ok === false && unkMigRes.error.code === 'UNAVAILABLE', true, `${tag}: uncertain migration returns UNAVAILABLE`);
    // Double confirm of consumed review -> CONFLICT!
    assert.equal((await env.client.confirmJournalMigration(migPrepUnk)).error.code, 'CONFLICT', `${tag}: double confirmJournalMigration -> CONFLICT`);
    // C85: earlier unconsumed migration review `migPrep` rejected IMMEDIATELY by epoch mismatch (revision is STILL 1!) with 0 migrate writes!
    const writesBeforeC85 = env.jf.writes.length;
    assert.equal((await env.client.confirmJournalMigration(migPrep.value)).error.code, 'CONFLICT', `${tag}: C85 stale-epoch migration review at same revision -> CONFLICT`);
    assert.equal(env.jf.writes.length, writesBeforeC85, `${tag}: C85 epoch check rejected before migrateIntents`);
    // Earlier prepared review `preMigReview` is revoked by epoch bump -> CANCELLED!
    assert.equal((await env.client.confirm(preMigReview, sellerSess)).error.code, 'CANCELLED', `${tag}: uncertain migration revoked earlier prepared review`);

    // C81/C82(a): profile switched before confirmJournalMigration -> LOCKED (no epoch bump!), and 2nd confirm after restoring profile -> CONFLICT with 0 migrate writes!
    const migPrepLock = (await env.client.prepareJournalMigration(env.trade)).value;
    env.jf.setProfile('d'.repeat(32));
    assert.equal((await env.client.confirmJournalMigration(migPrepLock)).error.code, 'LOCKED', `${tag}: profile switch blocks confirmJournalMigration -> LOCKED`);
    env.jf.setProfile('a'.repeat(32));
    const writesBeforeC81 = env.jf.writes.length;
    assert.equal((await env.client.confirmJournalMigration(migPrepLock)).error.code, 'CONFLICT', `${tag}: C81/C82 consumed migration review refused even when epoch & revision match`);
    assert.equal(env.jf.writes.length, writesBeforeC81, `${tag}: C81/C82 consumed check made 0 migrate writes`);

    // C83: supportsJournalMigration checked BEFORE profile mismatch in confirmJournalMigration -> UNSUPPORTED_VERSION (not LOCKED)!
    const migPrepNoPort = (await env.client.prepareJournalMigration(env.trade)).value;
    env.jf.journal.migrate = undefined;
    env.jf.setProfile('d'.repeat(32));
    assert.equal((await env.client.confirmJournalMigration(migPrepNoPort)).error.code, 'UNSUPPORTED_VERSION', `${tag}: C83 missing migrate port beats profile switch -> UNSUPPORTED_VERSION`);
    env.jf.journal.migrate = savedMigFn;
    env.jf.setProfile('a'.repeat(32));

    // Prepare a pre-migration review `preOkMigReview`, then C82(b) concurrent double confirmJournalMigration paused in onMigrate, then C61+C87 cancel(preOkMigReview) -> CANCELLED (0 writes)!
    const preOkMigReview = (await env.client.prepare(env.trade, sellerSess, 'release')).value;
    const migPrepOk = (await env.client.prepareJournalMigration(env.trade)).value;
    const callsBeforeConf = env.cluster.calls.length;
    const signBeforeConf = env.wf.calls.sign.length;
    const migIn = deferred();
    const migHold = deferred();
    let migCalls = 0;
    env.jf.hooks.onMigrate = async () => {
      migCalls++;
      migIn.resolve();
      await migHold.promise;
      return undefined;
    };
    const migDoneP = env.client.confirmJournalMigration(migPrepOk);
    await migIn.promise;
    // C82(b): concurrent 2nd confirmJournalMigration returns synchronous CONFLICT with 0 extra migrate calls!
    assert.equal((await env.client.confirmJournalMigration(migPrepOk)).error.code, 'CONFLICT', `${tag}: C82 concurrent confirmJournalMigration -> synchronous CONFLICT`);
    env.jf.hooks.onMigrate = null;
    migHold.resolve();
    const migDone = await migDoneP;
    assert.equal(migCalls, 1, `${tag}: C82 exact 1 migrate call`);
    assert.equal(
      migDone.ok && Object.isFrozen(migDone.value) && Object.isFrozen(migDone.value.entries) &&
        Object.isFrozen(migDone.value.entries[0]) && migDone.value.version === 2 &&
        migDone.value.migrationSupported === false && migDone.value.entries.length === 2 &&
        migDone.value.entries.every(e => e.identity !== null) && migDone.value.revision === 6,
      true,
      `${tag}: confirmJournalMigration upgrades v1 -> v2 with frozen SolanaJournalState`,
    );
    assert.equal(env.cluster.calls.length === callsBeforeConf && env.wf.calls.sign.length === signBeforeConf, true, `${tag}: confirmJournalMigration makes 0 RPC & 0 wallet calls`);
    // C61 & C87: successful migration bumped authorityEpoch -> cancel(preOkMigReview) returns CANCELLED with 0 journal writes!
    const writesBeforeC61 = env.jf.writes.length;
    assert.equal((await env.client.cancel(preOkMigReview)).error.code, 'CANCELLED', `${tag}: C61/C87 cancel of pre-migration review after successful migration -> CANCELLED`);
    assert.equal(env.jf.writes.length, writesBeforeC61, `${tag}: C61/C87 stale-epoch cancel made 0 writes`);

    // prepareJournalMigration on already-v2 journal -> CONFLICT!
    assert.equal((await env.client.prepareJournalMigration(env.trade)).error.code, 'CONFLICT', `${tag}: prepareJournalMigration on v2 -> CONFLICT`);

    // 3. recover() cancels THIS profile's unsigned prepared record on v2 (preOkMigReview)!
    const recovRes = await env.client.recover(env.trade);
    assert.equal(
      recovRes.ok && recovRes.value.find(r => r.intentId === preOkMigReview.intentId)?.state === 'cancelled',
      true,
      `${tag}: recover cancels own unsigned prepared on v2`,
    );

    // C68: reconcile() on finalized tx with err !== null marks 'failed' without rejecting missing escrow state change!
    const relErrSub = await env.client.release(env.trade, sellerSess);
    assert.equal(relErrSub.ok, true, `${tag}: C68 release submitted`);
    env.cluster.advance(2);
    env.cluster.land(relErrSub.value.signature, { level: 'finalized', err: 'InsufficientFundsForFee' });
    const recFailed = await env.client.reconcile(env.trade);
    assert.equal(recFailed.ok && recFailed.value.find(r => r.intentId === relErrSub.value.intentId)?.state === 'failed', true, `${tag}: C68 finalized err tx reconciles to failed while escrow stays funded`);

    // 4. reconcile() landed-visibility checks: height < observation.slot stays open; height >= slot without effect -> INTEGRITY_FAILURE!
    const relSub = await env.client.release(env.trade, sellerSess);
    assert.equal(relSub.ok, true, `${tag}: v2 release submitted`);
    const landedSlot = env.cluster.slot + 5;
    env.cluster.land(relSub.value.signature, { level: 'finalized', err: null, slot: landedSlot });
    // Cluster finalized slot is STILL < landedSlot -> reconcile leaves it open!
    const oldSlot = env.cluster.slot;
    env.cluster.handle = async inp => {
      if (inp.method === 'getSignatureStatuses') {
        return { context: { slot: landedSlot }, value: [structuredClone(env.cluster.statuses.get(relSub.value.signature))] };
      }
      return undefined;
    };
    const stillOpen = await env.client.reconcile(env.trade);
    assert.equal(stillOpen.ok && stillOpen.value.find(r => r.intentId === relSub.value.intentId)?.state === 'sent', true, `${tag}: reconcile leaves intent open when snapshot slot < landed slot`);
    assert.equal(env.cluster.slot, oldSlot, `${tag}: cluster slot still oldSlot`);

    // Advance cluster to landedSlot WITHOUT updating escrow state (still funded, not released!) -> INTEGRITY_FAILURE!
    env.cluster.handle = null;
    env.cluster.advance(5);
    const badEffect = await env.client.reconcile(env.trade);
    assert.equal(badEffect.ok === false && badEffect.error.code === 'INTEGRITY_FAILURE', true, `${tag}: reconcile rejects landed tx with missing escrow effect -> INTEGRITY_FAILURE`);

    // Now update escrow to released -> reconcile succeeds and marks finalized!
    env.cluster.setEscrow({ state: 1, paid: 0 });
    const goodRec = await env.client.reconcile(env.trade);
    assert.equal(goodRec.ok && goodRec.value.find(r => r.intentId === relSub.value.intentId)?.state === 'finalized', true, `${tag}: reconcile finalizes once effect is visible`);

    // 5. Foreign-profile unsigned prepared record (restored backup): recover does NOT cancel it; once expired, reconcile marks it 'dropped'!
    const prepForeign = (await env.client.prepare(env.trade, sellerSess, 'payout')).value;
    assert.equal(prepForeign.action, 'payout', `${tag}: prepare payout under profile a`);
    env.jf.setProfile('f'.repeat(32)); // switch to restored profile f!
    const recovForeign = await env.client.recover(env.trade);
    assert.equal(recovForeign.ok && recovForeign.value.find(r => r.intentId === prepForeign.intentId).state === 'prepared', true, `${tag}: recover does NOT cancel foreign-profile prepared`);
    // Advance past lastValidBlockHeight -> reconcile drops the expired foreign prepared record!
    env.cluster.advance(MAX_PROCESSING_AGE + 2);
    const dropForeign = await env.client.reconcile(env.trade);
    assert.equal(dropForeign.ok && dropForeign.value.find(r => r.intentId === prepForeign.intentId).state === 'dropped', true, `${tag}: reconcile marks expired foreign prepared record dropped`);

    // 6. v2 rebuild with complete SolanaReservationIdentity from journalState()!
    const jsAfterDrop = (await env.client.journalState(env.trade)).value;
    const droppedEntry = jsAfterDrop.entries.find(e => e.record.intentId === prepForeign.intentId);
    assert.equal(droppedEntry !== undefined && droppedEntry.identity !== null, true, `${tag}: dropped entry has full v2 identity`);
    const sellerSessF = (await env.client.connect(env.trade, 'seller')).value;
    // String rebuildOf refused on v2 -> INVALID_INPUT!
    assert.equal((await env.client.payout(env.trade, sellerSessF, { rebuildOf: prepForeign.intentId })).error.code, 'INVALID_INPUT', `${tag}: v2 payout refuses string rebuildOf -> INVALID_INPUT`);
    // Full identity rebuildOf succeeds!
    const rebPay = await env.client.payout(env.trade, sellerSessF, { rebuildOf: droppedEntry.identity });
    assert.equal(rebPay.ok && rebPay.value.state === 'sent', true, `${tag}: v2 rebuildOf full identity succeeds`);
  } finally {
    env.close();
  }

  // 7. C74 v1 port without migrate -> journalState.migrationSupported=false, prepareJournalMigration -> UNSUPPORTED_VERSION with 0 read calls!
  const envNoMig = setupClientEnv(rng, 'native', { journalOptions: { version: 1, withMigrate: false } });
  try {
    const js = await envNoMig.client.journalState(envNoMig.trade);
    assert.equal(js.ok && js.value.migrationSupported === false, true, `${tag}: journal without migrate reports migrationSupported=false`);
    let noMigReads = 0;
    envNoMig.jf.hooks.onRead = async () => { noMigReads++; return undefined; };
    assert.equal((await envNoMig.client.prepareJournalMigration(envNoMig.trade)).error.code, 'UNSUPPORTED_VERSION', `${tag}: C74 prepareJournalMigration without migrate -> UNSUPPORTED_VERSION`);
    assert.equal(noMigReads, 0, `${tag}: C74 prepareJournalMigration rejected before loadIntents`);
  } finally {
    envNoMig.close();
  }

  // 8. Isolated compose.ts harnesses for C67 expired own prepared, C62 post-read cancel lock, C87 confirm revocation + C88 post-migrate profile switch, C94 recover reconciling signed intent, & C72/C73 multi-record legacy reconcile!
  // (a) C67 own unsigned prepared stays prepared past expiry with 0 RPC calls + C62 post-read profile switch in cancel()!
  const envC67 = setupClientEnv(rng, 'native', { journalOptions: { version: 2 } });
  try {
    const s67 = (await envC67.client.connect(envC67.trade, 'seller')).value;
    const p67 = (await envC67.client.prepare(envC67.trade, s67, 'release')).value;
    envC67.cluster.advance(MAX_PROCESSING_AGE + 5);
    const rpcBefore67 = envC67.cluster.calls.length;
    const r67 = await envC67.client.reconcile(envC67.trade);
    assert.equal(r67.ok && r67.value[0].state === 'prepared' && envC67.cluster.calls.length === rpcBefore67, true, `${tag}: C67 reconcile skips expired own unsigned prepared with 0 RPC calls`);
    // C62 post-read profile switch in cancel() -> LOCKED with 0 writes!
    const writesBefore62 = envC67.jf.writes.length;
    envC67.jf.hooks.onRead = async () => { envC67.jf.setProfile('e'.repeat(32)); return undefined; };
    assert.equal((await envC67.client.cancel(p67)).error.code, 'LOCKED', `${tag}: C62 post-read profile switch in cancel -> LOCKED`);
    assert.equal(envC67.jf.writes.length, writesBefore62, `${tag}: C62 post-read cancel lock made 0 writes`);
  } finally {
    envC67.close();
  }

  // (b) C88 post-migrate profile switch -> LOCKED + C87 confirm revocation after successful migrateIntents!
  const envC88 = setupClientEnv(rng, 'native', { journalOptions: { version: 1 } });
  try {
    const s88 = (await envC88.client.connect(envC88.trade, 'seller')).value;
    const p88 = (await envC88.client.prepare(envC88.trade, s88, 'release')).value;
    const m88 = (await envC88.client.prepareJournalMigration(envC88.trade)).value;
    envC88.jf.hooks.onMigrate = async () => { envC88.jf.setProfile('e'.repeat(32)); return undefined; };
    assert.equal((await envC88.client.confirmJournalMigration(m88)).error.code, 'LOCKED', `${tag}: C88 post-migrate profile switch -> LOCKED`);
    envC88.jf.hooks.onMigrate = null;
    envC88.jf.setProfile('a'.repeat(32));
    // C87: revokeTradeReviews ran right after migrateIntents -> confirm(p88) returns CANCELLED (not INTEGRITY_FAILURE)!
    assert.equal((await envC88.client.confirm(p88, s88)).error.code, 'CANCELLED', `${tag}: C87 confirm of pre-migration review after migration -> CANCELLED`);
  } finally {
    envC88.close();
  }

  // (c) C94 recover() calls reconcileAll() to finalize landed signed intent!
  const envC94 = setupClientEnv(rng, 'native', { journalOptions: { version: 2 } });
  try {
    const s94 = (await envC94.client.connect(envC94.trade, 'seller')).value;
    const sub94 = await envC94.client.release(envC94.trade, s94);
    assert.equal(sub94.ok, true, `${tag}: C94 release submitted`);
    envC94.cluster.advance(2);
    envC94.cluster.setEscrow({ state: 1, paid: 0 });
    envC94.cluster.land(sub94.value.signature, { level: 'finalized', err: null });
    const recov94 = await envC94.client.recover(envC94.trade);
    assert.equal(recov94.ok && recov94.value.find(r => r.intentId === sub94.value.intentId)?.state === 'finalized', true, `${tag}: C94 recover reconciles landed intent to finalized`);
  } finally {
    envC94.close();
  }

  // (d) C73 & C72: multi-record legacy v1 reconcile (revision tracking across loop + observed[index] vetoing contradictory escrow state)!
  const makeSignedLegacyRecord = (trade, plan, sellerPair, label, bh, createdAt) => {
    const base = makeIntentForPlan(trade, plan, { intentId: intentIdFor(label), blockhash: bh, createdAt });
    const sig = base58Encode(ed25519.sign(compilePlan(plan, bh), sellerPair.seed));
    return transitionIntent(transitionIntent(transitionIntent(base, 'signed', createdAt + 1, { signature: sig }), 'sendMarked', createdAt + 2), 'sent', createdAt + 3);
  };
  const envC73 = setupClientEnv(rng, 'native', { journalOptions: { version: 1 } });
  try {
    const rdr73 = new SolanaChainReader({ rpc: envC73.cluster.rpc, registry: envC73.registry, timeoutMs: 2_000, now: () => 1_000 });
    try {
      const sn73 = (await readTrustedSnapshot(rdr73, envC73.trade, { generation: 0, requestSequence: 1, signal: new AbortController().signal })).value;
      const pl73 = planRelease(envC73.trade, sn73, 'seller', MARGINS).value;
      const bh73 = envC73.cluster.hashOf(SLOT);
      const recA = makeSignedLegacyRecord(envC73.trade, pl73, envC73.seller, 'c73-a', bh73, 1_000);
      const recB = makeSignedLegacyRecord(envC73.trade, pl73, envC73.seller, 'c73-b', bh73, 1_010);
      const slot73 = envC73.jf.slotOf(envC73.binding);
      slot73.records.set(recA.intentId, recA);
      slot73.records.set(recB.intentId, recB);
      slot73.revision = 2;
      envC73.cluster.advance(MAX_PROCESSING_AGE + 2);
      const rec73 = await envC73.client.reconcile(envC73.trade);
      assert.equal(rec73.ok && rec73.value.length === 2 && rec73.value.every(r => r.state === 'dropped'), true, `${tag}: C73 multi-record legacy v1 reconcile updates revision across iterations`);
    } finally {
      rdr73.dispose();
    }
  } finally {
    envC73.close();
  }

  const envC72 = setupClientEnv(rng, 'native', { journalOptions: { version: 1 } });
  try {
    const rdr72 = new SolanaChainReader({ rpc: envC72.cluster.rpc, registry: envC72.registry, timeoutMs: 2_000, now: () => 1_000 });
    try {
      const bh72 = envC72.cluster.hashOf(SLOT);
      const snRel = (await readTrustedSnapshot(rdr72, envC72.trade, { generation: 0, requestSequence: 1, signal: new AbortController().signal })).value;
      const plRel = planRelease(envC72.trade, snRel, 'seller', MARGINS).value;
      const recRel = makeSignedLegacyRecord(envC72.trade, plRel, envC72.seller, 'c72-rel', bh72, 1_000);
      // Temporarily advance time on a separate snapshot read to build a valid signed refund record for the same trade!
      envC72.cluster.advance(1, 3_700);
      const snRef = (await readTrustedSnapshot(rdr72, envC72.trade, { generation: 0, requestSequence: 2, signal: new AbortController().signal })).value;
      const plRef = planRefund(envC72.trade, snRef, 'seller', MARGINS).value;
      const recRef = makeSignedLegacyRecord(envC72.trade, plRef, envC72.seller, 'c72-ref', bh72, 1_010);
      const slot72 = envC72.jf.slotOf(envC72.binding);
      slot72.records.set(recRel.intentId, recRel);
      slot72.records.set(recRef.intentId, recRef);
      slot72.revision = 2;
      // Land recRel at SLOT+5 (escrow=released) and recRef at SLOT+6 (escrow flipped to refunded on recRel write)!
      envC72.cluster.advance(4); // slot = SLOT + 5
      envC72.cluster.setEscrow({ state: 1, paid: 0 });
      envC72.cluster.land(recRel.signature, { level: 'finalized', err: null, slot: SLOT + 5 });
      envC72.cluster.land(recRef.signature, { level: 'finalized', err: null, slot: SLOT + 6 });
      envC72.jf.hooks.onWrite = async (_b, _exp, record) => {
        if (record.intentId === recRel.intentId && record.state === 'finalized') {
          envC72.cluster.advance(1); // slot = SLOT + 6 (strictly monotonic for reader!)
          envC72.cluster.setEscrow({ state: 2, paid: 0 }); // refunded contradicts observed[0] finalized release!
        }
        return undefined;
      };
      const res72 = await envC72.client.reconcile(envC72.trade);
      assert.equal(res72.ok === false && res72.error.code === 'INTEGRITY_FAILURE', true, `${tag}: C72 observed[index] updated mid-pass catches contradictory escrow state on 2nd record -> INTEGRITY_FAILURE`);
    } finally {
      rdr72.dispose();
    }
  } finally {
    envC72.close();
  }

  // (e) C111 reconcileAll landed fund with absent escrow -> INTEGRITY_FAILURE (not TypeError -> UNAVAILABLE)!
  const envC111 = setupClientEnv(rng, 'native', { clusterOptions: { absent: true }, journalOptions: { version: 2 } });
  try {
    const s111 = (await envC111.client.connect(envC111.trade, 'seller')).value;
    const sub111 = await envC111.client.fund(envC111.trade, s111);
    assert.equal(sub111.ok, true, `${tag}: C111 fund submitted`);
    envC111.cluster.advance(2);
    // Do NOT create escrow account (snapshot.escrow === null), land fund finalized with err: null!
    envC111.cluster.land(sub111.value.signature, { level: 'finalized', err: null });
    const rec111 = await envC111.client.reconcile(envC111.trade);
    assert.equal(rec111.ok === false && rec111.error.code === 'INTEGRITY_FAILURE', true, `${tag}: C111 reconcileAll absent escrow after landed fund -> INTEGRITY_FAILURE`);
  } finally {
    envC111.close();
  }

  // (f) C112 dispose inside onRead during prepareJournalMigration -> CANCELLED!
  const envC112 = setupClientEnv(rng, 'native', { journalOptions: { version: 1 } });
  try {
    envC112.jf.hooks.onRead = async () => { envC112.client.dispose(); return undefined; };
    assert.equal((await envC112.client.prepareJournalMigration(envC112.trade)).error.code, 'CANCELLED', `${tag}: C112 dispose mid-prepareJournalMigration -> CANCELLED`);
  } finally {
    envC112.close();
  }

  // (g) C114 dispose inside onMigrate during confirmJournalMigration -> CANCELLED!
  const envC114 = setupClientEnv(rng, 'native', { journalOptions: { version: 1 } });
  try {
    const m114 = (await envC114.client.prepareJournalMigration(envC114.trade)).value;
    envC114.jf.hooks.onMigrate = async () => { envC114.client.dispose(); return undefined; };
    assert.equal((await envC114.client.confirmJournalMigration(m114)).error.code, 'CANCELLED', `${tag}: C114 dispose mid-confirmJournalMigration -> CANCELLED`);
  } finally {
    envC114.close();
  }

  // (h) C117 recover() cancelling 2 legacy v1 local unsigned prepared records in one pass updates revision!
  const envC117 = setupClientEnv(rng, 'native', { journalOptions: { version: 1 } });
  try {
    const rdr117 = new SolanaChainReader({ rpc: envC117.cluster.rpc, registry: envC117.registry, timeoutMs: 2_000, now: () => 1_000 });
    try {
      const sn117 = (await readTrustedSnapshot(rdr117, envC117.trade, { generation: 0, requestSequence: 1, signal: new AbortController().signal })).value;
      const pl117 = planRelease(envC117.trade, sn117, 'seller', MARGINS).value;
      const bh117 = envC117.cluster.hashOf(SLOT);
      const u1 = makeIntentForPlan(envC117.trade, pl117, { intentId: intentIdFor('c117-u1'), blockhash: bh117, createdAt: 1_000 });
      const u2 = makeIntentForPlan(envC117.trade, pl117, { intentId: intentIdFor('c117-u2'), blockhash: bh117, createdAt: 1_010 });
      const slot117 = envC117.jf.slotOf(envC117.binding);
      slot117.records.set(u1.intentId, u1);
      slot117.records.set(u2.intentId, u2);
      slot117.revision = 2;
      const recov117 = await envC117.client.recover(envC117.trade);
      assert.equal(
        recov117.ok && recov117.value.length === 2 && recov117.value.every(r => r.state === 'cancelled'),
        true,
        `${tag}: C117 recover cancels 2 legacy unsigned prepared records updating revision across loop`,
      );
    } finally {
      rdr117.dispose();
    }
  } finally {
    envC117.close();
  }
});

// ============================================================================
// TEST 6: Seeded Multi-Scenario Native & SPL Lifecycle, v1/v2 Migration & D9 PBT Loop
// ============================================================================
test('PBT: seeded 12-scenario native & SPL lifecycle, v1/v2 migration, drop+rebuild & D9 single-broadcast invariants', async () => {
  const seed = 0x61a7e006;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=solana-compose-pbt`;

  const schedule = [];
  for (const kind of ['native', 'spl']) {
    for (const mode of ['v1', 'v2', 'migrate']) {
      for (const path of ['release', 'refund']) {
        schedule.push({ kind, mode, path });
      }
    }
  }
  const executed = new Set();

  for (let round = 0; round < schedule.length; round++) {
    const { kind, mode, path } = schedule[round];
    const rTag = `${tag} round=${round} ${kind}/${mode}/${path}`;
    const seller = randKeypair(rng);
    const buyer = randKeypair(rng);
    const orderId = randHex(rng, 32);
    const sellerNonce = randHex(rng, 32);
    const profileId = randHex(rng, 16);
    const amountBaseUnits = kind === 'spl'
      ? String(1_000_000 + Math.floor(rng() * 50_000_000))
      : String(100_000_000 + Math.floor(rng() * 900_000_000));

    const env = setupClientEnv(rng, kind, {
      seller,
      buyer,
      termsChanges: { orderId, sellerNonce, amountBaseUnits },
      clusterOptions: { absent: true },
      journalOptions: { version: mode === 'v2' ? 2 : 1, profileId },
    });
    try {
      const sellerSess = (await env.client.connect(env.trade, 'seller')).value;
      const buyerSess = (await env.client.connect(env.trade, 'buyer')).value;

      // Step 1: Fund (use prepareFunding+confirm on even rounds, direct fund on odd rounds; inject 'unknown' send on round % 3 === 0)!
      const injectUnknown = round % 3 === 0;
      if (injectUnknown) env.cluster.sendBehavior = async () => { throw new Error('network-drop-after-send'); };
      let fundSub;
      if (round % 2 === 0) {
        const pf = await env.client.prepareFunding(env.trade, sellerSess);
        assert.equal(pf.ok, true, `${rTag}: prepareFunding ok`);
        fundSub = await env.client.confirm(pf.value, sellerSess);
      } else {
        fundSub = await env.client.fund(env.trade, sellerSess);
      }
      env.cluster.sendBehavior = null;
      assert.equal(fundSub.ok && fundSub.value.state === (injectUnknown ? 'unknown' : 'sent'), true, `${rTag}: fund submission state`);
      assert.equal(env.cluster.sendCalls.length, 1, `${rTag}: D9 exact 1 broadcast for funding`);
      assert.equal(env.cluster.sendCalls[0].rpcOptions.skipPreflight === true && env.cluster.sendCalls[0].rpcOptions.maxRetries === 0, true, `${rTag}: D9 SEND_CONFIG exact`);

      // Land funding & reconcile!
      env.cluster.advance(2, 5);
      env.cluster.setEscrow({ state: 0, paid: 0 });
      env.cluster.land(fundSub.value.signature, { level: 'finalized', err: null });
      const recFund = await env.client.reconcile(env.trade);
      assert.equal(recFund.ok && recFund.value.find(r => r.intentId === fundSub.value.intentId)?.state === 'finalized', true, `${rTag}: funding finalized`);
      assert.equal(env.cluster.sendCalls.length, 1, `${rTag}: reconcile never resends`);

      // Optional mid-trade explicit v1 -> v2 migration!
      if (mode === 'migrate') {
        const mp = await env.client.prepareJournalMigration(env.trade);
        assert.equal(mp.ok, true, `${rTag}: prepareJournalMigration ok`);
        const mc = await env.client.confirmJournalMigration(mp.value);
        assert.equal(mc.ok && mc.value.version === 2 && mc.value.entries.length === 1, true, `${rTag}: migrated to v2`);
      }

      // Step 2: Release or Refund (on odd rounds inject dropped intent + rebuild)!
      if (path === 'refund') {
        env.cluster.advance(10, 3_700); // past escrowExpirySeconds!
      }
      const doDropRebuild = round % 2 === 1;
      let exitSub;
      if (doDropRebuild) {
        const firstExit = path === 'release'
          ? await env.client.release(env.trade, sellerSess)
          : await env.client.refund(env.trade, sellerSess);
        assert.equal(firstExit.ok, true, `${rTag}: initial ${path} submitted`);
        // Never land firstExit; advance past lastValidBlockHeight so reconcile marks it 'dropped'!
        env.cluster.advance(MAX_PROCESSING_AGE + 2, 10);
        const recDrop = await env.client.reconcile(env.trade);
        assert.equal(recDrop.ok && recDrop.value.find(r => r.intentId === firstExit.value.intentId)?.state === 'dropped', true, `${rTag}: unlanded ${path} dropped`);
        const jsDrop = (await env.client.journalState(env.trade)).value;
        const dropEntry = jsDrop.entries.find(e => e.record.intentId === firstExit.value.intentId);
        const rebuildOf = jsDrop.version === 2 ? dropEntry.identity : dropEntry.record.intentId;
        exitSub = path === 'release'
          ? await env.client.release(env.trade, sellerSess, { rebuildOf })
          : await env.client.refund(env.trade, sellerSess, { rebuildOf });
        assert.equal(exitSub.ok && exitSub.value.intentId !== firstExit.value.intentId, true, `${rTag}: rebuild ${path} minted fresh intentId`);
      } else {
        const prepExit = await env.client.prepare(env.trade, sellerSess, path);
        assert.equal(prepExit.ok, true, `${rTag}: prepare ${path} ok`);
        exitSub = await env.client.confirm(prepExit.value, sellerSess);
        assert.equal(exitSub.ok, true, `${rTag}: confirm ${path} ok`);
      }

      // Land release (state=1) or refund (state=2) & reconcile!
      env.cluster.advance(2, 5);
      env.cluster.setEscrow({ state: path === 'release' ? 1 : 2, paid: 0 });
      env.cluster.land(exitSub.value.signature, { level: 'finalized', err: null });
      const recExit = await env.client.reconcile(env.trade);
      assert.equal(recExit.ok && recExit.value.find(r => r.intentId === exitSub.value.intentId)?.state === 'finalized', true, `${rTag}: ${path} finalized`);

      // Step 3: Payout (buyer pays out on release, seller pays out on refund)!
      const payoutSess = path === 'release' ? buyerSess : sellerSess;
      const payOpts = kind === 'spl' ? { createAta: round % 4 !== 0 } : {};
      const paySub = await env.client.payout(env.trade, payoutSess, payOpts);
      assert.equal(paySub.ok, true, `${rTag}: payout ok`);
      env.cluster.advance(2, 5);
      env.cluster.setEscrow({ state: path === 'release' ? 1 : 2, paid: 1 });
      env.cluster.land(paySub.value.signature, { level: 'finalized', err: null });
      const recPay = await env.client.reconcile(env.trade);
      assert.equal(recPay.ok && recPay.value.find(r => r.intentId === paySub.value.intentId)?.state === 'finalized', true, `${rTag}: payout finalized`);

      // Global D9 & state invariants!
      const expectedBroadcasts = doDropRebuild ? 4 : 3;
      assert.equal(env.cluster.sendCalls.length, expectedBroadcasts, `${rTag}: exact single broadcast per intent (${expectedBroadcasts})`);
      const finalSnap = await env.client.read(env.trade);
      assert.equal(finalSnap.ok && finalSnap.value.escrow.paidOut === true, true, `${rTag}: final escrow snapshot paidOut=true`);
      const finalJs = await env.client.journalState(env.trade);
      assert.equal(
        finalJs.ok && finalJs.value.version === (mode === 'v1' ? 1 : 2) &&
          finalJs.value.entries.every(e => (finalJs.value.version === 2 ? e.identity !== null : e.identity === null)),
        true,
        `${rTag}: final journalState version & identity invariants`,
      );
      // Verify journal revisions strictly monotonic on every write!
      const expectedRevs = env.jf.writes.map(w => w.expectedRevision);
      for (let i = 1; i < expectedRevs.length; i++) {
        assert.equal(expectedRevs[i] >= expectedRevs[i - 1], true, `${rTag}: journal expectedRevisions monotonic`);
      }
      executed.add(`${kind}/${mode}/${path}`);
    } finally {
      env.close();
    }
  }

  assert.equal(executed.size, 12, `${tag}: all 12 (native|spl) x (v1|v2|migrate) x (release|refund) scenarios executed`);
});
