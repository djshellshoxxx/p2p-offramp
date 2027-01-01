/**
 * The one network the Sepolia testnet trust root may cover. Identity is the chain id and genesis hash, never the
 * registry's own `environment` label: a registry signed with the testnet key by mistake or after compromise must not
 * be able to present another chain (mainnet included) as "testnet". Used by the app runtime, the testnet build and the
 * scripts/sepolia tooling, so all of them agree.
 *
 * Source: go-ethereum `params/chainspecs/sepolia.json` (chainId) and `params/config.go` (`SepoliaGenesisHash`), read
 * 2026-10-28.
 */
import type { NetworkV1, RegistryV1 } from '../../../../packages/schemas/index.ts';

const OBJ_PROTO = Object.prototype;
const ARR_PROTO = Array.prototype;
const objFreeze = Object.freeze;
const objGetOwnPropDesc = Object.getOwnPropertyDescriptor;
const objGetProto = Object.getPrototypeOf;
const objHasOwn = Object.hasOwn;
const arrayIsArray = Array.isArray;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const charCodeAt = String.prototype.charCodeAt;

const SEPOLIA_ID = 'sepolia' as const;
const SEPOLIA_CHAIN = 'evm' as const;
const SEPOLIA_CHAIN_IDENTITY = '11155111' as const;
const SEPOLIA_GENESIS_HASH = '0x25a5cc106eea7138acab33231d7160d69cb777ee0c2c553fcddf5138993e6dd9' as const;
const SEPOLIA_ENVIRONMENT = 'testnet' as const;

export const SEPOLIA_NETWORK = objFreeze({
  id: SEPOLIA_ID, chain: SEPOLIA_CHAIN, chainIdentity: SEPOLIA_CHAIN_IDENTITY,
  genesisHash: SEPOLIA_GENESIS_HASH, environment: SEPOLIA_ENVIRONMENT,
} as const);

/** Owner-approved testnet release keyId. Null means no trust root is configured: every ordinary path refuses. */
export const SEPOLIA_RELEASE_KEY_ID: string | null = null;

/** G15 channel of the Sepolia testnet release. */
export const SEPOLIA_RELEASE_CHANNEL = 'sepolia-testnet';
/**
 * The exact asset set of the Sepolia testnet G15 release (D3 Option A, PROPOSED and pending owner approval): one signed
 * manifest covers the registry and the canonical escrow ABI, and every verifier (owner signing, sepolia:verify, the trade
 * tool, the testnet build, the app runtime and the maintained recovery builder) supplies exactly these two assets. A
 * registry-only manifest therefore fails every verifier with ASSET_MISMATCH. Paths are relative to the checkout root.
 */
export const SEPOLIA_RELEASE_ASSETS = objFreeze({
  abi: 'contracts/evm/abi/BasicEscrow.json',
  registry: 'registry/testnet/sepolia.registry.json',
} as const);

function isLowerHexRange(value: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const c = reflectApply(charCodeAt, value, [i]) as number;
    const isDigit = c >= 48 && c <= 57;
    const isLowerHex = c >= 97 && c <= 102;
    if (!isDigit && !isLowerHex) return false;
  }
  return true;
}

function isHex64(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && isLowerHexRange(value, 0, 64);
}

function isHex32Bytes(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length === 66 &&
    reflectApply(charCodeAt, value, [0]) === 48 &&
    reflectApply(charCodeAt, value, [1]) === 120 &&
    isLowerHexRange(value, 2, 66)
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (arrayIsArray(value)) return false;
    const proto = objGetProto(value);
    return proto === OBJ_PROTO || proto === null;
  } catch {
    return false;
  }
}

function readOwnEnumerableData(obj: object, key: string): { readonly ok: boolean; readonly value: unknown } {
  try {
    const desc = objGetOwnPropDesc(obj, key);
    if (!desc || !desc.enumerable || !objHasOwn(desc, 'value')) {
      return { ok: false, value: undefined };
    }
    return { ok: true, value: desc.value };
  } catch {
    return { ok: false, value: undefined };
  }
}

/** True only for a well-formed keyId equal to an independently configured nonnull pin. */
export function isPinnedReleaseKey(keyId: string, pinned: string | null = SEPOLIA_RELEASE_KEY_ID): boolean {
  return isHex64(pinned) && typeof keyId === 'string' && keyId === pinned;
}

/** `genesisHash` is overridable only by local proofs on a node started with Sepolia's chain id. */
export function isSepolia(network: NetworkV1 | null | undefined, genesisHash: string = SEPOLIA_GENESIS_HASH): network is NetworkV1 {
  if (!isHex32Bytes(genesisHash) || !isPlainRecord(network)) return false;
  const idSlot = readOwnEnumerableData(network, 'id');
  const chainSlot = readOwnEnumerableData(network, 'chain');
  const chainIdSlot = readOwnEnumerableData(network, 'chainIdentity');
  const genesisSlot = readOwnEnumerableData(network, 'genesisHash');
  const envSlot = readOwnEnumerableData(network, 'environment');
  return (
    idSlot.ok && idSlot.value === SEPOLIA_ID &&
    chainSlot.ok && chainSlot.value === SEPOLIA_CHAIN &&
    chainIdSlot.ok && chainIdSlot.value === SEPOLIA_CHAIN_IDENTITY &&
    genesisSlot.ok && genesisSlot.value === genesisHash &&
    envSlot.ok && envSlot.value === SEPOLIA_ENVIRONMENT
  );
}

/** True only for a registry whose single network is exactly Sepolia. */
export function isSepoliaOnly(registry: RegistryV1, genesisHash?: string): boolean {
  if (!isPlainRecord(registry)) return false;
  const networksSlot = readOwnEnumerableData(registry, 'networks');
  if (!networksSlot.ok) return false;
  const networks = networksSlot.value;
  try {
    if (!arrayIsArray(networks) || objGetProto(networks) !== ARR_PROTO) return false;
    const lenDesc = objGetOwnPropDesc(networks, 'length');
    if (!lenDesc || !objHasOwn(lenDesc, 'value') || lenDesc.value !== 1) return false;
    if (reflectOwnKeys(networks).length !== 2) return false;
  } catch {
    return false;
  }
  const firstSlot = readOwnEnumerableData(networks, '0');
  if (!firstSlot.ok) return false;
  return isSepolia(firstSlot.value as NetworkV1, genesisHash);
}
