// Runs the TypeScript reader (packages/chain-solana) against the real local validator, so the localnet run also
// checks what a client would see. Local integration only: the registry below is built here, not G15-signed.
//
// Genesis: the synthetic `localnet` profile compiles the ASCII constant `genesis-hash:p2p-offramp:localv1` into the
// program, so every on-chain terms hash binds that constant, while the validator has its own genesis hash. The RPC
// adapter maps exactly the validator genesis recorded at startup to the compiled constant (any other value fails);
// every other method and result passes through unchanged. Nothing else is translated or faked.
import { createHash } from 'node:crypto';
import { register } from 'node:module';

register('../../../scripts/test-support/tsx-hooks.mjs', import.meta.url);
const { SolanaChainReader } = await import('../../../packages/chain-solana/src/reader.ts');
const { RegistryService } = await import('../../../packages/domain/src/registry.ts');

export const NETWORK_ID = 'solana-localnet';
export const DEPLOYMENT_ID = 'escrow-v1';
const RETRIES = 10;
const HEX_64 = /^[0-9a-f]{64}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function validateLoopbackRpcUrl(rpcUrl) {
  if (typeof rpcUrl !== 'string' || rpcUrl.length === 0) throw new Error('reader-check: invalid rpcUrl');
  let parsed;
  try { parsed = new URL(rpcUrl); } catch { throw new Error('reader-check: invalid rpcUrl'); }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || !LOOPBACK_HOSTS.has(parsed.hostname) || parsed.username || parsed.password) {
    throw new Error('reader-check: rpcUrl must be a loopback URL');
  }
  return rpcUrl.endsWith('/') ? rpcUrl : `${rpcUrl}/`;
}

function assertBytes32(value, label) {
  if (!(value instanceof Uint8Array) || value.length !== 32) {
    throw new Error(`reader-check: ${label} must be a 32-byte Uint8Array`);
  }
  return Buffer.from(value).toString('hex');
}

/** RPC port over the driver: the only translation is the recorded validator genesis -> compiled genesis. */
function readRpc(rpc, validatorGenesis, compiledGenesis) {
  return {
    async request(payload) {
      if (!payload || typeof payload !== 'object' || typeof payload.method !== 'string' || payload.method.length === 0) {
        throw new Error('reader-check: invalid RPC request payload');
      }
      const params = payload.params ?? [];
      if (!Array.isArray(params)) throw new Error('reader-check: invalid RPC params');
      const result = await rpc.call(payload.method, params);
      if (payload.method !== 'getGenesisHash') return result;
      if (result !== validatorGenesis) throw new Error('unexpected validator genesis');
      return compiledGenesis;
    },
  };
}

async function localRegistry({ compiledGenesis, rpcUrl, programId, programDataSha256, soSha256, mints }) {
  const endpointUrl = validateLoopbackRpcUrl(rpcUrl);
  if (typeof programId !== 'string' || programId.length === 0) throw new Error('reader-check: invalid programId');
  if (typeof programDataSha256 !== 'string' || !HEX_64.test(programDataSha256)) {
    throw new Error('reader-check: invalid programDataSha256 hex');
  }
  if (typeof soSha256 !== 'string' || !HEX_64.test(soSha256)) {
    throw new Error('reader-check: invalid soSha256 hex');
  }
  if (!Array.isArray(mints)) throw new Error('reader-check: mints must be an array');
  for (const mint of mints) {
    if (!mint || typeof mint !== 'object' || typeof mint.id !== 'string' || mint.id.length === 0
      || typeof mint.address !== 'string' || mint.address.length === 0) {
      throw new Error('reader-check: invalid mint entry');
    }
  }
  const assets = [{ id: 'sol', kind: 'native', address: null, decimals: 9, transferPolicy: 'exact-transfer' },
    ...mints.map(({ id, address }) => ({ id, kind: 'spl', address, decimals: 6, transferPolicy: 'exact-transfer' }))];
  const registry = {
    version: 1, releaseId: 'localnet-reader-check',
    networks: [{
      id: NETWORK_ID, chain: 'solana', chainIdentity: compiledGenesis, genesisHash: compiledGenesis,
      endpoints: [{ id: 'local', url: endpointUrl }],
      finality: { kind: 'solana-commitment', commitment: 'finalized' }, assets,
      deployments: [{
        id: DEPLOYMENT_ID, address: programId, protocolVersion: 1, artifactSha256: soSha256,
        runtime: { kind: 'solana-program', programDataSha256, upgradeAuthority: null },
        supportedAssetIds: assets.map((asset) => asset.id),
      }],
      environment: 'local',
    }],
  };
  const bytes = new TextEncoder().encode(JSON.stringify(registry));
  const service = new RegistryService();
  const digest = createHash('sha256').update(bytes).digest('hex');
  const loaded = await service.load(bytes, digest);
  if (!loaded.ok) throw new Error(`local registry refused: ${loaded.error.code}`);
  return service;
}

/** G16 terms of a localnet trade, rebuilt from its funding arguments (as packages/chain-solana fixture tests do). */
export function termsOf(options) {
  if (!options || typeof options !== 'object') throw new Error('reader-check: invalid termsOf options');
  const { compiledGenesis, programId, seller, args, mint = null, tokenProgram = null } = options;
  if (typeof compiledGenesis !== 'string' || compiledGenesis.length === 0
    || typeof programId !== 'string' || programId.length === 0
    || typeof seller !== 'string' || seller.length === 0
    || !args || typeof args !== 'object'
    || typeof args.buyer !== 'string' || args.buyer.length === 0) {
    throw new Error('reader-check: invalid termsOf arguments');
  }
  const hasMint = mint !== null && mint !== undefined;
  if (hasMint) {
    if (typeof mint !== 'string' || mint.length === 0 || typeof tokenProgram !== 'string' || tokenProgram.length === 0) {
      throw new Error('reader-check: SPL terms require non-empty mint and tokenProgram');
    }
  } else if (tokenProgram !== null && tokenProgram !== undefined) {
    throw new Error('reader-check: native terms must not specify tokenProgram');
  }
  return {
    genesisHash: compiledGenesis, programId, orderId: assertBytes32(args.orderId, 'orderId'), seller, buyer: args.buyer,
    assetKind: hasMint ? 'spl' : 'native', mint: hasMint ? mint : null, tokenProgram: hasMint ? tokenProgram : null,
    privateAgreementHash: assertBytes32(args.privateAgreementHash, 'privateAgreementHash'),
    capabilitiesHash: assertBytes32(args.capabilitiesHash, 'capabilitiesHash'),
    sellerNonce: assertBytes32(args.sellerNonce, 'sellerNonce'),
    revision: String(args.revision), amountBaseUnits: String(args.amount),
    acceptBeforeSeconds: String(args.acceptBefore), escrowExpirySeconds: String(args.expiry),
  };
}

/**
 * A reader with the localnet registry and the given freeze-authority permits. `observe(terms, tradeId)` returns
 * { snapshot, observation, payout } from three finalized reads, retrying only UNAVAILABLE/TIMEOUT (a read is
 * idempotent; a just-rooted block can briefly be missing from getBlock).
 */
export async function createReaderCheck(options) {
  if (!options || typeof options !== 'object') throw new Error('reader-check: invalid options');
  const { rpc, validatorGenesis, compiledGenesis, freezeAuthorityPermits = [], sleep } = options;
  if (!rpc || typeof rpc.call !== 'function') throw new Error('reader-check: invalid rpc');
  if (typeof validatorGenesis !== 'string' || validatorGenesis.length === 0) {
    throw new Error('reader-check: invalid validatorGenesis');
  }
  if (typeof compiledGenesis !== 'string' || compiledGenesis.length === 0) {
    throw new Error('reader-check: invalid compiledGenesis');
  }
  if (typeof sleep !== 'function') throw new Error('reader-check: invalid sleep');
  if (!Array.isArray(freezeAuthorityPermits)) throw new Error('reader-check: invalid freezeAuthorityPermits');

  const registry = await localRegistry(options);
  const reader = new SolanaChainReader({ rpc: readRpc(rpc, validatorGenesis, compiledGenesis), registry,
    timeoutMs: 30_000, freezeAuthorityPermits });
  let sequence = 0;
  let disposed = false;
  const assertActive = () => {
    if (disposed) throw new Error('READER_CHECK_DISPOSED');
  };
  const attempt = async (call) => {
    for (let index = 1; ; index++) {
      assertActive();
      const result = await call({ generation: 1, requestSequence: ++sequence, signal: new AbortController().signal });
      const transient = !result.ok && (result.error.code === 'UNAVAILABLE' || result.error.code === 'TIMEOUT');
      if (!transient || index === RETRIES) return result;
      await sleep(1000);
    }
  };
  const unwrap = (label, result) => {
    if (!result || typeof result !== 'object' || !result.ok) {
      throw new Error(`reader ${label}: ${result?.error?.code ?? 'UNKNOWN_ERROR'}`);
    }
    return result.value;
  };
  return Object.freeze({
    async observe(terms, tradeId) {
      assertActive();
      if (!terms || typeof terms !== 'object' || typeof tradeId !== 'string' || !HEX_64.test(tradeId)) {
        throw new Error('reader-check: invalid observe arguments');
      }
      const binding = { chain: 'solana', networkId: NETWORK_ID, deploymentId: DEPLOYMENT_ID, tradeId };
      const snapshot = unwrap('read', await attempt((request) => reader.read(binding, request, terms)));
      const observation = unwrap('readValidated',
        await attempt((request) => reader.readValidated(binding, request, terms)));
      const payout = unwrap('readPayout', await attempt((request) => reader.readPayout(binding, request, terms)));
      return { snapshot, observation, payout };
    },
    async validateLive() {
      assertActive();
      return unwrap('validateLive', await attempt(() => reader.validateLive(NETWORK_ID, DEPLOYMENT_ID)));
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      reader.dispose();
    },
  });
}
