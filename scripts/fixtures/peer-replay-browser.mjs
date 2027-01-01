// Synthetic local fixture. Uses real browser crypto, encrypted IndexedDB and CAS.
import { IndexedDbVaultStore } from '../../packages/storage/src/idb-vault-store.ts';
import { EncryptedVaultService } from '../../packages/storage/src/vault-service.ts';
import { EncryptedBackupService } from '../../packages/storage/src/backup-service.ts';
import { RegistryService } from '../../packages/domain/index.ts';
import { decodeBase64url } from '../../packages/schemas/index.ts';
import { evmTermsHash, keccak256 } from '../../packages/wallet/src/evm-terms.ts';
import { createPeerAcceptanceVerifier } from '../../packages/wallet/src/evm-peer-verifier.ts';
import { CandidatePeerReplayLedger, PEER_REPLAY_RECORD_ID } from '../../packages/wallet/src/evm-peer-replay.ts';
import scenario from '../../packages/domain/test/fixtures/local-evm-scenario/scenario.json' with { type: 'json' };
import registryJSON from '../../packages/domain/test/fixtures/local-evm-scenario/registry.json' with { type: 'json' };
import vectors from '../../packages/wallet/test/fixtures/peer-acceptance-v1.json' with { type: 'json' };

const PASS = 'synthetic peer replay browser passphrase';
const MAX_BACKUP_BYTES = 1024 * 1024;
const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');

export function parseHex0xBytes(value) {
  if (typeof value !== 'string' || !/^0x(?:[0-9a-fA-F]{2})+$/.test(value)) {
    throw new Error('PEER_FIXTURE_INVALID_HEX');
  }
  const body = value.slice(2);
  const out = new Uint8Array(body.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(body.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function validateSecondsString(value) {
  if (typeof value !== 'string' || !/^\d{1,20}$/.test(value)) {
    throw new Error('PEER_FIXTURE_INVALID_INPUT');
  }
  return value;
}

function copyBackupBytes(value) {
  if (!(Array.isArray(value) || value instanceof Uint8Array) || value.length === 0 || value.length > MAX_BACKUP_BYTES) {
    throw new Error('PEER_FIXTURE_INVALID_INPUT');
  }
  const out = new Uint8Array(value.length);
  for (let i = 0; i < value.length; i++) {
    const byte = value[i];
    if (!Number.isInteger(byte) || byte < 0 || byte > 255) throw new Error('PEER_FIXTURE_INVALID_INPUT');
    out[i] = byte;
  }
  return out;
}

export async function createPeerReplayFixture({ store = new IndexedDbVaultStore(), cryptoProvider = globalThis.crypto } = {}) {
  if (!store || typeof store !== 'object' || typeof cryptoProvider?.subtle?.digest !== 'function') {
    throw new Error('PEER_FIXTURE_INVALID_INPUT');
  }
  const vault = new EncryptedVaultService(store, cryptoProvider, { lifecycle: false });
  const backup = new EncryptedBackupService(store);
  const vector = vectors.vectors.find(row => row.role === 'seller' && row.assetKind === 'native');
  if (!vector) throw new Error('PEER_FIXTURE_MISSING_VECTOR');
  const sha256 = async bytes => hex(new Uint8Array(await cryptoProvider.subtle.digest('SHA-256', bytes)));
  // The local registry is the only domain trust anchor (escrow runtime hash set for the in-page fake chain below).
  const raw = structuredClone(registryJSON);
  raw.networks[0].deployments[0].runtime.keccak256 = hex(keccak256(new Uint8Array([0x60, 0x00])));
  const registryBytes = new TextEncoder().encode(JSON.stringify(raw));
  const registry = new RegistryService();
  const loaded = await registry.load(registryBytes, await sha256(registryBytes));
  if (!loaded.ok) throw new Error('PEER_FIXTURE_REGISTRY');
  const scenarioRegistry = new RegistryService();
  const scenarioBytes = new TextEncoder().encode(JSON.stringify(registryJSON));
  if (!(await scenarioRegistry.load(scenarioBytes, await sha256(scenarioBytes))).ok) {
    throw new Error('PEER_FIXTURE_SCENARIO_REGISTRY');
  }
  // In-page read port: a contract wallet that approves every ERC-1271 query. No network request is made.
  const request = async payload => {
    if (!payload || typeof payload !== 'object' || typeof payload.method !== 'string') {
      throw new Error('PEER_FIXTURE_UNEXPECTED_RPC');
    }
    const { method, params = [] } = payload;
    if (!Array.isArray(params)) throw new Error('PEER_FIXTURE_UNEXPECTED_RPC');
    if (method === 'eth_chainId') return '0x7a69';
    if (method === 'eth_getBlockByNumber') {
      return params[0] === '0x0'
        ? { number: '0x0', hash: raw.networks[0].genesisHash, timestamp: '0x0' }
        : { number: '0x10', hash: '0x' + '12'.repeat(32), timestamp: '0x' + (1_699_990_000).toString(16) };
    }
    if (method === 'eth_getCode') return params[0] === raw.networks[0].deployments[0].address ? '0x6000' : '0x6001';
    if (method === 'eth_call') return '0x1626ba7e' + '0'.repeat(56);
    throw new Error('PEER_FIXTURE_UNEXPECTED_RPC');
  };
  const verifier = createPeerAcceptanceVerifier({ registry, request });
  const SELLER = '0x' + '88'.repeat(20);
  const D1_TERMS = { ...scenario.sets.native.terms, seller: SELLER };
  const SCOPE = {
    ad: `30078:${vector.binding.ownMessagingKey}:p2p-offramp:v1:${D1_TERMS.orderId}`,
    peer: vector.binding.ownMessagingKey,
    acceptBeforeSeconds: D1_TERMS.acceptBeforeSeconds,
    closesAtSeconds: '1699991800',
    priority: false,
  };
  let session, ledger, evidence;
  function value(result) {
    if (!result || typeof result !== 'object' || !result.ok) throw new Error(result?.error?.code ?? 'PEER_FIXTURE_FAILED');
    return result.value;
  }
  function requireOpen() {
    if (!session || !ledger) throw new Error('PEER_FIXTURE_NOT_OPENED');
  }
  function attach(opened) {
    session = value(opened);
    ledger = new CandidatePeerReplayLedger(vault, session);
    return session.profileId;
  }
  async function mint() {
    if (evidence) return evidence;
    const binding = { ...vector.binding, account: SELLER, termsHash: evmTermsHash(scenario.domain, D1_TERMS) };
    const termsSignature = new Uint8Array([1, 2, 3]);
    const bindingSignature = new Uint8Array([4, 5, 6]);
    try {
      const result = await verifier.verify({
        terms: D1_TERMS,
        role: 'seller',
        signerMessagingKey: binding.ownMessagingKey,
        counterpartyMessagingKey: binding.counterpartyMessagingKey,
        nowSeconds: '1699990000',
        envelopeExpiresAtSeconds: null,
        binding,
        termsSignature,
        bindingSignature,
      });
      if (!result.ok) throw new Error(result.code);
      evidence = result.value;
      return evidence;
    } finally {
      termsSignature.fill(0);
      bindingSignature.fill(0);
    }
  }
  const open = async profileId => {
    if (typeof profileId !== 'string' || profileId.length === 0) throw new Error('PEER_FIXTURE_INVALID_INPUT');
    return attach(await vault.unlock(profileId, PASS));
  };
  return Object.freeze({
    create: async () => attach(await vault.create(PASS)),
    open,
    admit: async () => {
      requireOpen();
      const termsSignature = parseHex0xBytes(vector.termsSignature);
      const bindingSignature = parseHex0xBytes(vector.bindingSignature);
      try {
        return await ledger.admitEoa(scenarioRegistry, scenario.domain, scenario.sets.native.terms, {
          role: 'seller',
          ownMessagingKey: vector.binding.ownMessagingKey,
          counterpartyMessagingKey: vector.binding.counterpartyMessagingKey,
          nowSeconds: '1699990000',
          envelopeExpiresAtSeconds: '1699993600',
        }, { binding: vector.binding, termsSignature, bindingSignature });
      } finally {
        termsSignature.fill(0);
        bindingSignature.fill(0);
      }
    },
    tombstone: () => {
      requireOpen();
      return ledger.tombstone(vector.binding.termsHash);
    },
    // D1 composed path: verifier-minted evidence and scoped tombstones (cancel vs accept on real IndexedDB).
    admitScoped: async (nowSeconds = '1699990000') => {
      requireOpen();
      return ledger.admitVerified(await mint(), { ...SCOPE, nowSeconds: validateSecondsString(nowSeconds) });
    },
    tombstoneScoped: async (nowSeconds = '1699990000') => {
      requireOpen();
      return ledger.tombstoneScoped((await mint()).termsHash, { ...SCOPE, nowSeconds: validateSecondsString(nowSeconds) });
    },
    status: async (nowSeconds = '1699990000') => {
      requireOpen();
      return ledger.status((await mint()).termsHash, validateSecondsString(nowSeconds), D1_TERMS.acceptBeforeSeconds);
    },
    ledgerState: async () => {
      requireOpen();
      const record = value(await vault.read(session.sessionId, PEER_REPLAY_RECORD_ID));
      if (record === null) return null;
      const json = JSON.parse(new TextDecoder().decode(decodeBase64url(record.payload, 1, 131072)));
      return {
        schemaVersion: record.schemaVersion,
        retiredThroughSeconds: json.retiredThroughSeconds,
        entries: json.entries.length,
        tombstoned: json.entries.filter(entry => entry.tombstoned).length,
      };
    },
    stored: () => {
      requireOpen();
      return store.get(session.profileId);
    },
    export: async () => {
      requireOpen();
      return Array.from(await backup.export(session.profileId));
    },
    restore: async bytes => {
      const payload = copyBackupBytes(bytes);
      try {
        const receipt = await backup.restore(payload, PASS, PASS);
        await open(receipt.newProfileId);
        return { receipt, sourceAbsent: await store.get(receipt.sourceProfileId) === undefined };
      } finally {
        payload.fill(0);
      }
    },
    lock: () => vault.lockAll(),
  });
}

if (typeof window === 'object' && window !== null && typeof indexedDB !== 'undefined') {
  window.peerFixture = await createPeerReplayFixture({ store: new IndexedDbVaultStore(), cryptoProvider: crypto });
}
