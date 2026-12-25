/**
 * Cross-chain interoperability and canonical protocol interfaces across EVM and Solana.
 *
 * Design discipline:
 * - Provides uniform canonical identities (CAIP-2 chains, exact-transfer assets), deterministic
 *   trade-terms comparison, versioned transaction record normalization, and consistent typed
 *   error-semantics classification without collapsing incompatible chain semantics into leaky
 *   shared abstractions.
 * - Explicitly separates EVM single-step settlement + pull-credit (`withdraw`) from Solana
 *   two-step state-decision (`release`/`refund`) + separate permissionless payout (`payout_*`).
 * - Explicitly separates EVM block finality (finalized tag, confirmation depth, parent-hash
 *   linkage, EIP-1898 canonical hash) from Solana finalized commitment (slot monotonicity,
 *   blockhash validity height expiry, landing margin).
 * - Pure core module: zero network I/O, zero Node builtins, zero browser/provider globals.
 */
import {
  parseTradeBinding,
  type ChainFamily,
  type CoreError,
  type CoreErrorCode,
  type CoreResult,
  type DeploymentV1,
  type IntentState,
  type NetworkV1,
  type TradeBinding,
} from '../../schemas/index.ts';
import { createCoreError, createOperationId } from './errors.ts';
import type { EvmTradeTermsV1 } from './terms-review.ts';
import type { SolanaTermsInput } from './trade-terms.ts';

export const EVM_ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
export const SOLANA_SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
/** Original SPL Token program ID (public protocol identifier, not a credential). */
export const SOLANA_SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
/** Known solely so v1 cross-chain validation refuses Token-2022 assets. */
export const SOLANA_TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
/** Known solely so v1 cross-chain validation refuses wrapped SOL mints. */
export const SOLANA_WRAPPED_SOL_MINTS: readonly string[] = Object.freeze([
  'So11111111111111111111111111111111111111112',
  '9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP',
]);

export const CROSS_CHAIN_TX_RECORD_VERSION = 1 as const;
export const SOLANA_MIN_LANDING_MARGIN_SECONDS = 182n;
export const SOLANA_DEFAULT_FINALIZED_LAG_SLOTS = 32;
export const SOLANA_DEFAULT_BLOCKHASH_VALIDITY_BLOCKS = 150;
export const SOLANA_DEFAULT_RELEASE_MARGIN_SECONDS = '300';

// ---------------- Canonical Chain Identity ----------------

export interface EvmChainIdentity {
  readonly chain: 'evm';
  readonly caip2: `eip155:${string}`;
  readonly chainId: string;
  readonly genesisHash: string | null;
  readonly environment: NetworkV1['environment'] | null;
}

export interface SolanaChainIdentity {
  readonly chain: 'solana';
  readonly caip2: `solana:${string}`;
  readonly genesisHash: string;
  readonly environment: NetworkV1['environment'] | null;
}

export type CanonicalChainIdentity = EvmChainIdentity | SolanaChainIdentity;

// ---------------- Canonical Asset Identity ----------------

export interface EvmNativeAssetIdentity {
  readonly chain: 'evm';
  readonly kind: 'native';
  readonly caip2: `eip155:${string}`;
  readonly assetId: string;
  readonly contractAddress: null;
  readonly decimals: number;
  readonly transferPolicy: 'exact-transfer';
}

export interface EvmErc20AssetIdentity {
  readonly chain: 'evm';
  readonly kind: 'erc20';
  readonly caip2: `eip155:${string}`;
  readonly assetId: string;
  readonly contractAddress: string;
  readonly decimals: number;
  readonly transferPolicy: 'exact-transfer';
}

export interface SolanaNativeAssetIdentity {
  readonly chain: 'solana';
  readonly kind: 'native';
  readonly caip2: `solana:${string}`;
  readonly assetId: string;
  readonly mintAddress: null;
  readonly tokenProgram: null;
  readonly decimals: number;
  readonly transferPolicy: 'exact-transfer';
}

export interface SolanaSplAssetIdentity {
  readonly chain: 'solana';
  readonly kind: 'spl';
  readonly caip2: `solana:${string}`;
  readonly assetId: string;
  readonly mintAddress: string;
  readonly tokenProgram: typeof SOLANA_SPL_TOKEN_PROGRAM_ID;
  readonly decimals: number;
  readonly transferPolicy: 'exact-transfer';
}

export type CanonicalEvmAssetIdentity = EvmNativeAssetIdentity | EvmErc20AssetIdentity;
export type CanonicalSolanaAssetIdentity = SolanaNativeAssetIdentity | SolanaSplAssetIdentity;
export type CanonicalAssetIdentity = CanonicalEvmAssetIdentity | CanonicalSolanaAssetIdentity;

// ---------------- Canonical Cross-Chain Trade Terms ----------------

interface CanonicalTradeTermsCommon {
  readonly networkId: string;
  readonly deploymentId: string;
  readonly orderId: string;
  readonly revision: string;
  readonly seller: string;
  readonly buyer: string;
  readonly amountBaseUnits: string;
  readonly privateAgreementHash: string;
  readonly capabilitiesHash: string;
  readonly sellerNonce: string;
  readonly acceptBeforeSeconds: string;
  readonly escrowExpirySeconds: string;
}

export interface CanonicalEvmTradeTerms extends CanonicalTradeTermsCommon {
  readonly chain: 'evm';
  readonly caip2: `eip155:${string}`;
  readonly chainId: string;
  readonly genesisHash: string;
  readonly deploymentAddress: string;
  readonly asset: CanonicalEvmAssetIdentity;
  readonly tradeIdHashKind: 'eip712-keccak256';
  readonly settlementModel: 'evm-single-step-with-pull-credit';
}

export interface CanonicalSolanaTradeTerms extends CanonicalTradeTermsCommon {
  readonly chain: 'solana';
  readonly caip2: `solana:${string}`;
  readonly genesisHash: string;
  readonly programId: string;
  readonly asset: CanonicalSolanaAssetIdentity;
  readonly tradeIdHashKind: 'g16-sha256';
  readonly settlementModel: 'solana-two-step-decision-then-payout';
}

export type CanonicalTradeTerms = CanonicalEvmTradeTerms | CanonicalSolanaTradeTerms;

export type TradeTermsDiffField =
  | 'chain'
  | 'caip2'
  | 'networkId'
  | 'deploymentId'
  | 'deploymentTarget'
  | 'genesisHash'
  | 'orderId'
  | 'revision'
  | 'seller'
  | 'buyer'
  | 'assetKey'
  | 'amountBaseUnits'
  | 'privateAgreementHash'
  | 'capabilitiesHash'
  | 'sellerNonce'
  | 'acceptBeforeSeconds'
  | 'escrowExpirySeconds';

export interface TradeTermsComparison {
  readonly equal: boolean;
  readonly ordering: -1 | 0 | 1;
  readonly differences: readonly TradeTermsDiffField[];
  readonly sameChainAndDeployment: boolean;
  readonly sameEconomicTerms: boolean;
}

// ---------------- Explicit Chain-Specific Finality & Settlement Models ----------------

export interface EvmFinalityModel {
  readonly kind: 'evm-finalized-block';
  readonly finalizedTag: 'finalized';
  readonly confirmationDepth: number;
  readonly dropAfterBlocks: number;
  readonly requireParentHashLinkage: true;
  readonly requireCanonicalBlockHash: true;
}

export interface SolanaFinalityModel {
  readonly kind: 'solana-finalized-commitment';
  readonly commitment: 'finalized';
  readonly finalizedLagSlots: number;
  readonly blockhashValidityBlocks: number;
  readonly releaseMarginSeconds: string;
  readonly requireSlotMonotonicity: true;
  readonly requireGenesisReverification: true;
}

export type ChainFinalityModel = EvmFinalityModel | SolanaFinalityModel;

export interface EvmSettlementModel {
  readonly chain: 'evm';
  readonly kind: 'evm-single-step-with-pull-credit';
  readonly decisionMovesPrincipalImmediately: true;
  readonly failedPushDefersToPullCredit: true;
  readonly pullCreditAction: 'withdraw';
  readonly requiresSeparatePayoutStep: false;
  readonly permissionlessRefundAfterDeadline: true;
  readonly permissionlessWithdraw: true;
  readonly supportedActions: readonly ['approve', 'fund', 'release', 'refund', 'withdraw'];
}

export interface SolanaSettlementModel {
  readonly chain: 'solana';
  readonly kind: 'solana-two-step-decision-then-payout';
  readonly decisionMovesPrincipalImmediately: false;
  readonly failedPushDefersToPullCredit: false;
  readonly requiresSeparatePayoutStep: true;
  readonly atomicDecisionAndPayoutForbidden: true;
  readonly payoutInstructions: readonly ['payout_native', 'payout_spl'];
  readonly permissionlessPayout: true;
  readonly permissionlessRefundAfterDeadline: true;
  readonly supportedActions: readonly ['fund', 'release', 'refund', 'payout'];
}

export type ChainSettlementModel = EvmSettlementModel | SolanaSettlementModel;

export interface EvmBlockHeaderRef {
  readonly number: string;
  readonly hash: string;
  readonly parentHash: string;
}

export interface EvmBlockFinalityInput {
  readonly observedBlock: EvmBlockHeaderRef;
  readonly latestBlockNumber: string;
  readonly finalizedBlockNumber: string;
  /** Optional previously observed parent/prior block used to detect parent-hash reorgs. */
  readonly priorBlock?: { readonly number: string; readonly hash: string };
  readonly canonicalHashMatches: boolean;
}

export interface EvmFinalityEvaluation {
  readonly kind: 'evm-finalized-block';
  readonly status: 'pending' | 'confirmed' | 'finalized' | 'reorged';
  readonly confirmations: string;
  readonly parentHashLinked: boolean;
  readonly finalizedReached: boolean;
}

export interface SolanaSlotFinalityInput {
  readonly commitment: 'processed' | 'confirmed' | 'finalized';
  readonly observedSlot: string;
  readonly currentBlockHeight: string;
  readonly lastValidBlockHeight: string;
  readonly priorFinalizedSlot?: string;
  readonly signatureLanded: boolean;
}

export interface SolanaFinalityEvaluation {
  readonly kind: 'solana-finalized-commitment';
  readonly status: 'pending' | 'finalized' | 'expired' | 'reorged';
  readonly blockhashExpired: boolean;
  readonly slotMonotonic: boolean;
  readonly finalizedCommitmentSatisfied: boolean;
}

// ---------------- Versioned Cross-Chain Transaction Record ----------------

export type SolanaTxStoredStatus =
  | 'prepared'
  | 'signed'
  | 'sendMarked'
  | 'sent'
  | 'unknown'
  | 'finalized'
  | 'failed'
  | 'dropped'
  | 'cancelled';

export type CrossChainTxPhase =
  | 'prepared'
  | 'in-flight'
  | 'uncertain-broadcast'
  | 'confirmed'
  | 'finalized'
  | 'failed'
  | 'expired'
  | 'reorged'
  | 'replaced'
  | 'cancelled';

export interface EvmTransactionRecordV1 {
  readonly schemaVersion: 1;
  readonly chain: 'evm';
  readonly caip2: `eip155:${string}`;
  readonly binding: TradeBinding;
  readonly intentId: string;
  readonly account: string;
  readonly action: 'approve' | 'fund' | 'release' | 'refund' | 'withdraw';
  readonly lifecyclePhase: CrossChainTxPhase;
  readonly chainSpecificStatus: IntentState;
  readonly txHash: string | null;
  readonly nonce: string | null;
  readonly blockNumber: string | null;
  readonly blockHash: string | null;
  readonly parentHash: string | null;
  readonly confirmations: number | null;
  readonly settlementModel: 'evm-single-step-with-pull-credit';
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SolanaTransactionRecordV1 {
  readonly schemaVersion: 1;
  readonly chain: 'solana';
  readonly caip2: `solana:${string}`;
  readonly binding: TradeBinding;
  readonly intentId: string;
  readonly account: string;
  readonly action: 'fund' | 'release' | 'refund' | 'payout';
  readonly lifecyclePhase: CrossChainTxPhase;
  readonly chainSpecificStatus: SolanaTxStoredStatus;
  readonly signature: string | null;
  readonly blockhash: string;
  readonly blockhashSlot: string | null;
  readonly lastValidBlockHeight: string;
  readonly finalizedSlot: string | null;
  readonly settlementModel: 'solana-two-step-decision-then-payout';
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type CrossChainTransactionRecordV1 = EvmTransactionRecordV1 | SolanaTransactionRecordV1;

// ---------------- Consistent Typed Error-Semantics Mapper ----------------

export type ErrorRetryability =
  | 'safe-to-retry-read'
  | 'rebuild-and-resign-required'
  | 'reconcile-before-retry'
  | 'do-not-retry';

export type ErrorSafetyClass =
  | 'safe-no-state-change'
  | 'broadcast-uncertain-funds-may-move'
  | 'integrity-or-chain-mismatch'
  | 'terminal-protocol-refusal';

export type ErrorUserActionability =
  | 'none'
  | 'user-edit-terms'
  | 'user-confirm-wallet'
  | 'user-switch-network'
  | 'user-reconcile-chain'
  | 'user-switch-rpc'
  | 'user-wait-deadline'
  | 'user-top-up-gas-or-rent'
  | 'user-manual-payout-or-withdraw';

export type ChainCauseFamily =
  | 'evm-rpc'
  | 'evm-wallet'
  | 'evm-contract'
  | 'solana-rpc'
  | 'solana-wallet'
  | 'solana-program'
  | 'core';

export interface ChainErrorInput {
  readonly chain: ChainFamily;
  readonly phase: 'read' | 'prepare' | 'send-started';
  readonly operationId?: string;
  readonly code?: string | number;
  readonly contractErrorName?: string;
  readonly programErrorCode?: number;
  readonly programErrorName?: string;
}

export interface CrossChainErrorSemantics {
  readonly chain: ChainFamily;
  readonly coreError: CoreError;
  readonly chainCause: Readonly<{ readonly family: ChainCauseFamily; readonly code: string }>;
  readonly retryability: ErrorRetryability;
  readonly safetyClass: ErrorSafetyClass;
  readonly userActionability: ErrorUserActionability;
  readonly preservesChainCause: true;
}

// ---------------- Internal Helpers ----------------

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const EVM_HEX64_RE = /^0x[0-9a-f]{64}$/;
const EVM_ADDR_RE = /^0x[0-9a-f]{40}$/;
const POSITIVE_INT_RE = /^[1-9][0-9]{0,19}$/;
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const U64_MAX = (1n << 64n) - 1n;
const U256_MAX = (1n << 256n) - 1n;

const EVM_INTENT_STATES = Object.freeze([
  'prepared', 'broadcast-unknown', 'pending', 'confirmed', 'finalized', 'failed', 'reorged', 'expired', 'replaced',
] as const);

const SOL_TX_STATES = Object.freeze([
  'prepared', 'signed', 'sendMarked', 'sent', 'unknown', 'finalized', 'failed', 'dropped', 'cancelled',
] as const);

const EVM_ACTIONS = Object.freeze(['approve', 'fund', 'release', 'refund', 'withdraw'] as const);
const SOL_ACTIONS = Object.freeze(['fund', 'release', 'refund', 'payout'] as const);

const EVM_SETTLEMENT: EvmSettlementModel = Object.freeze({
  chain: 'evm',
  kind: 'evm-single-step-with-pull-credit',
  decisionMovesPrincipalImmediately: true,
  failedPushDefersToPullCredit: true,
  pullCreditAction: 'withdraw',
  requiresSeparatePayoutStep: false,
  permissionlessRefundAfterDeadline: true,
  permissionlessWithdraw: true,
  supportedActions: EVM_ACTIONS,
});

const SOL_SETTLEMENT: SolanaSettlementModel = Object.freeze({
  chain: 'solana',
  kind: 'solana-two-step-decision-then-payout',
  decisionMovesPrincipalImmediately: false,
  failedPushDefersToPullCredit: false,
  requiresSeparatePayoutStep: true,
  atomicDecisionAndPayoutForbidden: true,
  payoutInstructions: Object.freeze(['payout_native', 'payout_spl'] as const),
  permissionlessPayout: true,
  permissionlessRefundAfterDeadline: true,
  supportedActions: SOL_ACTIONS,
});

const compareStrings = (a: string, b: string): -1 | 0 | 1 => (a < b ? -1 : a > b ? 1 : 0);

function err(code: CoreErrorCode, readOnly = true): CoreResult<never> {
  return Object.freeze({ ok: false, error: createCoreError(code, { operationId: createOperationId(), readOnly }) });
}

function ok<T>(value: T): CoreResult<T> {
  return Object.freeze({ ok: true, value });
}

function readOwnPlain(input: unknown, allowed: readonly string[], required: readonly string[]): Record<string, unknown> | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  let proto: unknown;
  try { proto = Object.getPrototypeOf(input); } catch { return null; }
  if (proto !== Object.prototype && proto !== null) return null;
  let keys: (string | symbol)[];
  try { keys = Reflect.ownKeys(input); } catch { return null; }
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    if (typeof key !== 'string' || !allowed.includes(key)) return null;
    let desc: PropertyDescriptor | undefined;
    try { desc = Object.getOwnPropertyDescriptor(input, key); } catch { return null; }
    if (!desc || !desc.enumerable || !('value' in desc)) return null;
    out[key] = desc.value;
  }
  for (const req of required) if (!Object.hasOwn(out, req)) return null;
  return out;
}

function isBase58Fixed(input: unknown, byteLength: 32 | 64): input is string {
  if (typeof input !== 'string' || input.length < byteLength || input.length > (byteLength === 32 ? 44 : 88)) return false;
  let value = 0n;
  for (const ch of input) {
    const digit = BASE58_ALPHABET.indexOf(ch);
    if (digit < 0) return false;
    value = value * 58n + BigInt(digit);
  }
  const leading = input.length - input.replace(/^1+/, '').length;
  const body = value === 0n ? 0 : (value.toString(16).length + 1) >> 1;
  return leading + body === byteLength;
}

function isCanonicalUnsigned(input: unknown, max: bigint, min = 0n): input is string {
  if (typeof input !== 'string' || input.length > max.toString().length || !/^(0|[1-9][0-9]*)$/.test(input)) return false;
  const val = BigInt(input);
  return val >= min && val <= max;
}

function isId(input: unknown): input is string {
  return typeof input === 'string' && ID_RE.test(input) && !input.includes('..');
}

function isSafeNonNegativeInt(input: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): input is number {
  return typeof input === 'number' && Number.isSafeInteger(input) && input >= min && input <= max;
}

function isValidEvmAddr(input: unknown): input is string {
  return typeof input === 'string' && EVM_ADDR_RE.test(input) && input !== EVM_ZERO_ADDRESS;
}

// ---------------- Public API: Chain Identity ----------------

/**
 * Parses a canonical CAIP-2 chain identity (`eip155:<positiveInt>` or `solana:<base58Genesis>`).
 */
export function parseCanonicalChainIdentity(input: unknown): CoreResult<CanonicalChainIdentity> {
  if (typeof input !== 'string' || input.length < 8 || input.length > 64) return err('INVALID_INPUT');
  const sep = input.indexOf(':');
  if (sep <= 0 || input.indexOf(':', sep + 1) !== -1) return err('INVALID_INPUT');
  const namespace = input.slice(0, sep);
  const reference = input.slice(sep + 1);

  if (namespace === 'eip155') {
    if (!POSITIVE_INT_RE.test(reference)) return err('INVALID_INPUT');
    return ok(Object.freeze({
      chain: 'evm' as const,
      caip2: `eip155:${reference}` as `eip155:${string}`,
      chainId: reference,
      genesisHash: null,
      environment: null,
    }));
  }
  if (namespace === 'solana') {
    if (!isBase58Fixed(reference, 32)) return err('INVALID_INPUT');
    return ok(Object.freeze({
      chain: 'solana' as const,
      caip2: `solana:${reference}` as `solana:${string}`,
      genesisHash: reference,
      environment: null,
    }));
  }
  return err('UNSUPPORTED_PROVIDER');
}

export function chainIdentityFromNetwork(network: NetworkV1): CoreResult<CanonicalChainIdentity> {
  const raw = readOwnPlain(
    network,
    ['id', 'chain', 'chainIdentity', 'genesisHash', 'endpoints', 'finality', 'assets', 'deployments', 'environment'],
    ['chain', 'chainIdentity', 'genesisHash', 'environment'],
  );
  if (raw === null) return err('INVALID_INPUT');
  const environment = raw.environment;
  if (environment !== 'local' && environment !== 'testnet' && environment !== 'mainnet') return err('INVALID_INPUT');

  if (raw.chain === 'evm') {
    if (typeof raw.chainIdentity !== 'string' || !POSITIVE_INT_RE.test(raw.chainIdentity)) return err('INVALID_INPUT');
    if (typeof raw.genesisHash !== 'string' || !EVM_HEX64_RE.test(raw.genesisHash)) return err('INVALID_INPUT');
    return ok(Object.freeze({
      chain: 'evm' as const,
      caip2: `eip155:${raw.chainIdentity}` as `eip155:${string}`,
      chainId: raw.chainIdentity,
      genesisHash: raw.genesisHash,
      environment,
    }));
  }
  if (raw.chain === 'solana') {
    if (!isBase58Fixed(raw.chainIdentity, 32) || !isBase58Fixed(raw.genesisHash, 32) || raw.chainIdentity !== raw.genesisHash) {
      return err('INVALID_INPUT');
    }
    return ok(Object.freeze({
      chain: 'solana' as const,
      caip2: `solana:${raw.genesisHash}` as `solana:${string}`,
      genesisHash: raw.genesisHash,
      environment,
    }));
  }
  return err('UNSUPPORTED_PROVIDER');
}

export function sameCanonicalChain(a: CanonicalChainIdentity, b: CanonicalChainIdentity): boolean {
  if (a.chain !== b.chain || a.caip2 !== b.caip2) return false;
  if (a.chain === 'evm' && b.chain === 'evm') {
    if (a.genesisHash !== null && b.genesisHash !== null && a.genesisHash !== b.genesisHash) return false;
  }
  return true;
}

// ---------------- Public API: Canonical Asset Identity ----------------

/**
 * Validates a canonical cross-chain asset identity.
 * Strictly refuses Solana Token-2022, wrapped SOL mints, and cross-chain asset/address mixes.
 */
export function parseCanonicalAssetIdentity(input: unknown): CoreResult<CanonicalAssetIdentity> {
  const raw = readOwnPlain(
    input,
    ['chain', 'kind', 'caip2', 'assetId', 'contractAddress', 'mintAddress', 'tokenProgram', 'decimals', 'transferPolicy'],
    ['chain', 'kind', 'caip2', 'assetId', 'decimals', 'transferPolicy'],
  );
  if (raw === null) return err('INVALID_INPUT');
  if (!isId(raw.assetId) || raw.transferPolicy !== 'exact-transfer') return err('INVALID_INPUT');

  const parsedChain = parseCanonicalChainIdentity(raw.caip2);
  if (!parsedChain.ok) return err('INVALID_INPUT');
  if (parsedChain.value.chain !== raw.chain) return err('WRONG_CHAIN');

  if (raw.chain === 'evm') {
    if (!isSafeNonNegativeInt(raw.decimals, 0, 38)) return err('INVALID_INPUT');
    if (Object.hasOwn(raw, 'mintAddress') || Object.hasOwn(raw, 'tokenProgram')) return err('INVALID_INPUT');
    if (raw.kind === 'native') {
      if (raw.contractAddress !== null) return err('INVALID_INPUT');
      return ok(Object.freeze({
        chain: 'evm' as const,
        kind: 'native' as const,
        caip2: parsedChain.value.caip2 as `eip155:${string}`,
        assetId: raw.assetId,
        contractAddress: null,
        decimals: raw.decimals,
        transferPolicy: 'exact-transfer' as const,
      }));
    }
    if (raw.kind === 'erc20') {
      if (!isValidEvmAddr(raw.contractAddress)) return err('INVALID_INPUT');
      return ok(Object.freeze({
        chain: 'evm' as const,
        kind: 'erc20' as const,
        caip2: parsedChain.value.caip2 as `eip155:${string}`,
        assetId: raw.assetId,
        contractAddress: raw.contractAddress,
        decimals: raw.decimals,
        transferPolicy: 'exact-transfer' as const,
      }));
    }
    return err('WRONG_CHAIN');
  }

  if (raw.chain === 'solana') {
    if (!isSafeNonNegativeInt(raw.decimals, 0, 18)) return err('INVALID_INPUT');
    if (Object.hasOwn(raw, 'contractAddress')) return err('INVALID_INPUT');
    if (raw.kind === 'native') {
      if (raw.mintAddress !== null || raw.tokenProgram !== null) return err('INVALID_INPUT');
      return ok(Object.freeze({
        chain: 'solana' as const,
        kind: 'native' as const,
        caip2: parsedChain.value.caip2 as `solana:${string}`,
        assetId: raw.assetId,
        mintAddress: null,
        tokenProgram: null,
        decimals: raw.decimals,
        transferPolicy: 'exact-transfer' as const,
      }));
    }
    if (raw.kind === 'spl') {
      if (!isBase58Fixed(raw.mintAddress, 32)) return err('INVALID_INPUT');
      if (SOLANA_WRAPPED_SOL_MINTS.includes(raw.mintAddress)) return err('UNSUPPORTED_PROVIDER');
      if (raw.tokenProgram === SOLANA_TOKEN_2022_PROGRAM_ID || raw.tokenProgram !== SOLANA_SPL_TOKEN_PROGRAM_ID) {
        return err('UNSUPPORTED_PROVIDER');
      }
      return ok(Object.freeze({
        chain: 'solana' as const,
        kind: 'spl' as const,
        caip2: parsedChain.value.caip2 as `solana:${string}`,
        assetId: raw.assetId,
        mintAddress: raw.mintAddress,
        tokenProgram: SOLANA_SPL_TOKEN_PROGRAM_ID,
        decimals: raw.decimals,
        transferPolicy: 'exact-transfer' as const,
      }));
    }
    return err('WRONG_CHAIN');
  }

  return err('UNSUPPORTED_PROVIDER');
}

export function assetIdentityFromNetwork(network: NetworkV1, assetId: string): CoreResult<CanonicalAssetIdentity> {
  if (!isId(assetId)) return err('INVALID_INPUT');
  const chainIdRes = chainIdentityFromNetwork(network);
  if (!chainIdRes.ok) return chainIdRes;
  const entry = network.assets.find(item => item.id === assetId);
  if (!entry) return err('UNSUPPORTED_PROVIDER');

  if (chainIdRes.value.chain === 'evm') {
    if (entry.kind === 'native') {
      return parseCanonicalAssetIdentity({
        chain: 'evm',
        kind: 'native',
        caip2: chainIdRes.value.caip2,
        assetId: entry.id,
        contractAddress: null,
        decimals: entry.decimals,
        transferPolicy: entry.transferPolicy,
      });
    }
    if (entry.kind === 'erc20') {
      return parseCanonicalAssetIdentity({
        chain: 'evm',
        kind: 'erc20',
        caip2: chainIdRes.value.caip2,
        assetId: entry.id,
        contractAddress: entry.address,
        decimals: entry.decimals,
        transferPolicy: entry.transferPolicy,
      });
    }
    return err('WRONG_CHAIN');
  }

  if (entry.kind === 'native') {
    return parseCanonicalAssetIdentity({
      chain: 'solana',
      kind: 'native',
      caip2: chainIdRes.value.caip2,
      assetId: entry.id,
      mintAddress: null,
      tokenProgram: null,
      decimals: entry.decimals,
      transferPolicy: entry.transferPolicy,
    });
  }
  if (entry.kind === 'spl') {
    return parseCanonicalAssetIdentity({
      chain: 'solana',
      kind: 'spl',
      caip2: chainIdRes.value.caip2,
      assetId: entry.id,
      mintAddress: entry.address,
      tokenProgram: SOLANA_SPL_TOKEN_PROGRAM_ID,
      decimals: entry.decimals,
      transferPolicy: entry.transferPolicy,
    });
  }
  return err('WRONG_CHAIN');
}

export function canonicalAssetKey(asset: CanonicalAssetIdentity): string {
  if (asset.kind === 'native') return `${asset.caip2}/native`;
  if (asset.kind === 'erc20') return `${asset.caip2}/erc20:${asset.contractAddress}`;
  return `${asset.caip2}/spl:${asset.tokenProgram}:${asset.mintAddress}`;
}

export function sameCanonicalAsset(a: CanonicalAssetIdentity, b: CanonicalAssetIdentity): boolean {
  return a.chain === b.chain && a.kind === b.kind && a.decimals === b.decimals &&
    canonicalAssetKey(a) === canonicalAssetKey(b);
}

// ---------------- Public API: Canonical Trade Terms & Deterministic Comparison ----------------

export function normalizeEvmTradeTerms(
  termsInput: EvmTradeTermsV1,
  network: NetworkV1,
  deployment: DeploymentV1,
): CoreResult<CanonicalEvmTradeTerms> {
  const chainRes = chainIdentityFromNetwork(network);
  if (!chainRes.ok) return chainRes;
  if (chainRes.value.chain !== 'evm' || chainRes.value.genesisHash === null) return err('WRONG_CHAIN');
  if (deployment.protocolVersion !== 1 || deployment.runtime.kind !== 'evm-code' || deployment.runtime.upgradeable !== false) {
    return err('UNSUPPORTED_PROVIDER');
  }
  if (!isValidEvmAddr(deployment.address)) return err('INVALID_INPUT');

  const raw = readOwnPlain(
    termsInput,
    [
      'orderId', 'revision', 'networkId', 'deploymentId', 'seller', 'buyer', 'assetKind', 'asset',
      'amountBaseUnits', 'privateAgreementHash', 'capabilitiesHash', 'sellerNonce',
      'acceptBeforeSeconds', 'escrowExpirySeconds',
    ],
    [
      'orderId', 'revision', 'networkId', 'deploymentId', 'seller', 'buyer', 'assetKind', 'asset',
      'amountBaseUnits', 'privateAgreementHash', 'capabilitiesHash', 'sellerNonce',
      'acceptBeforeSeconds', 'escrowExpirySeconds',
    ],
  );
  if (raw === null) return err('INVALID_INPUT');

  if (raw.networkId !== network.id || raw.deploymentId !== deployment.id) return err('WRONG_CHAIN');
  if (typeof raw.orderId !== 'string' || !HEX64_RE.test(raw.orderId) ||
      typeof raw.privateAgreementHash !== 'string' || !HEX64_RE.test(raw.privateAgreementHash) ||
      typeof raw.capabilitiesHash !== 'string' || !HEX64_RE.test(raw.capabilitiesHash) ||
      typeof raw.sellerNonce !== 'string' || !HEX64_RE.test(raw.sellerNonce) ||
      !isValidEvmAddr(raw.seller) || !isValidEvmAddr(raw.buyer) || raw.seller === raw.buyer ||
      !isCanonicalUnsigned(raw.revision, U64_MAX, 1n) ||
      !isCanonicalUnsigned(raw.amountBaseUnits, U256_MAX, 1n) ||
      !isCanonicalUnsigned(raw.acceptBeforeSeconds, U64_MAX, 0n) ||
      !isCanonicalUnsigned(raw.escrowExpirySeconds, U64_MAX, 0n)) {
    return err('INVALID_INPUT');
  }

  let matchedAssetId: string | undefined;
  if (raw.assetKind === 'native') {
    if (raw.asset !== EVM_ZERO_ADDRESS) return err('INVALID_INPUT');
    matchedAssetId = network.assets.find(a => a.kind === 'native')?.id;
  } else if (raw.assetKind === 'erc20') {
    if (!isValidEvmAddr(raw.asset)) return err('INVALID_INPUT');
    matchedAssetId = network.assets.find(a => a.kind === 'erc20' && a.address === raw.asset)?.id;
  } else {
    return err('WRONG_CHAIN');
  }
  if (!matchedAssetId || !deployment.supportedAssetIds.includes(matchedAssetId)) return err('UNSUPPORTED_PROVIDER');
  const assetRes = assetIdentityFromNetwork(network, matchedAssetId);
  if (!assetRes.ok || assetRes.value.chain !== 'evm') return err('UNSUPPORTED_PROVIDER');

  return ok(Object.freeze({
    chain: 'evm' as const,
    caip2: chainRes.value.caip2,
    chainId: chainRes.value.chainId,
    genesisHash: chainRes.value.genesisHash,
    networkId: network.id,
    deploymentId: deployment.id,
    deploymentAddress: deployment.address,
    orderId: raw.orderId,
    revision: raw.revision,
    seller: raw.seller,
    buyer: raw.buyer,
    asset: assetRes.value,
    amountBaseUnits: raw.amountBaseUnits,
    privateAgreementHash: raw.privateAgreementHash,
    capabilitiesHash: raw.capabilitiesHash,
    sellerNonce: raw.sellerNonce,
    acceptBeforeSeconds: raw.acceptBeforeSeconds,
    escrowExpirySeconds: raw.escrowExpirySeconds,
    tradeIdHashKind: 'eip712-keccak256' as const,
    settlementModel: 'evm-single-step-with-pull-credit' as const,
  }));
}

export function normalizeSolanaTradeTerms(
  termsInput: SolanaTermsInput,
  network: NetworkV1,
  deployment: DeploymentV1,
): CoreResult<CanonicalSolanaTradeTerms> {
  const chainRes = chainIdentityFromNetwork(network);
  if (!chainRes.ok) return chainRes;
  if (chainRes.value.chain !== 'solana') return err('WRONG_CHAIN');
  if (deployment.protocolVersion !== 1 || deployment.runtime.kind !== 'solana-program' || deployment.runtime.upgradeAuthority !== null) {
    return err('UNSUPPORTED_PROVIDER');
  }
  if (!isBase58Fixed(deployment.address, 32)) return err('INVALID_INPUT');

  const raw = readOwnPlain(
    termsInput,
    [
      'genesisHash', 'programId', 'orderId', 'seller', 'buyer', 'assetKind', 'mint', 'tokenProgram',
      'privateAgreementHash', 'capabilitiesHash', 'sellerNonce', 'revision', 'amountBaseUnits',
      'acceptBeforeSeconds', 'escrowExpirySeconds',
    ],
    [
      'genesisHash', 'programId', 'orderId', 'seller', 'buyer', 'assetKind', 'mint', 'tokenProgram',
      'privateAgreementHash', 'capabilitiesHash', 'sellerNonce', 'revision', 'amountBaseUnits',
      'acceptBeforeSeconds', 'escrowExpirySeconds',
    ],
  );
  if (raw === null) return err('INVALID_INPUT');

  if (raw.genesisHash !== network.genesisHash || raw.programId !== deployment.address) return err('WRONG_CHAIN');
  if (typeof raw.orderId !== 'string' || !HEX64_RE.test(raw.orderId) ||
      typeof raw.privateAgreementHash !== 'string' || !HEX64_RE.test(raw.privateAgreementHash) ||
      typeof raw.capabilitiesHash !== 'string' || !HEX64_RE.test(raw.capabilitiesHash) ||
      typeof raw.sellerNonce !== 'string' || !HEX64_RE.test(raw.sellerNonce) ||
      !isBase58Fixed(raw.seller, 32) || !isBase58Fixed(raw.buyer, 32) ||
      raw.seller === raw.buyer || raw.seller === SOLANA_SYSTEM_PROGRAM_ID || raw.buyer === SOLANA_SYSTEM_PROGRAM_ID ||
      !isCanonicalUnsigned(raw.revision, U64_MAX, 1n) ||
      !isCanonicalUnsigned(raw.amountBaseUnits, U64_MAX, 1n) ||
      !isCanonicalUnsigned(raw.acceptBeforeSeconds, U64_MAX, 0n) ||
      !isCanonicalUnsigned(raw.escrowExpirySeconds, U64_MAX, 0n)) {
    return err('INVALID_INPUT');
  }

  let matchedAssetId: string | undefined;
  if (raw.assetKind === 'native') {
    if (raw.mint !== null || raw.tokenProgram !== null) return err('INVALID_INPUT');
    matchedAssetId = network.assets.find(a => a.kind === 'native')?.id;
  } else if (raw.assetKind === 'spl') {
    if (!isBase58Fixed(raw.mint, 32)) return err('INVALID_INPUT');
    if (SOLANA_WRAPPED_SOL_MINTS.includes(raw.mint)) return err('UNSUPPORTED_PROVIDER');
    if (raw.tokenProgram === SOLANA_TOKEN_2022_PROGRAM_ID || raw.tokenProgram !== SOLANA_SPL_TOKEN_PROGRAM_ID) {
      return err('UNSUPPORTED_PROVIDER');
    }
    matchedAssetId = network.assets.find(a => a.kind === 'spl' && a.address === raw.mint)?.id;
  } else {
    return err('WRONG_CHAIN');
  }
  if (!matchedAssetId || !deployment.supportedAssetIds.includes(matchedAssetId)) return err('UNSUPPORTED_PROVIDER');
  const assetRes = assetIdentityFromNetwork(network, matchedAssetId);
  if (!assetRes.ok || assetRes.value.chain !== 'solana') return err('UNSUPPORTED_PROVIDER');

  return ok(Object.freeze({
    chain: 'solana' as const,
    caip2: chainRes.value.caip2,
    genesisHash: chainRes.value.genesisHash,
    networkId: network.id,
    deploymentId: deployment.id,
    programId: deployment.address,
    orderId: raw.orderId,
    revision: raw.revision,
    seller: raw.seller,
    buyer: raw.buyer,
    asset: assetRes.value,
    amountBaseUnits: raw.amountBaseUnits,
    privateAgreementHash: raw.privateAgreementHash,
    capabilitiesHash: raw.capabilitiesHash,
    sellerNonce: raw.sellerNonce,
    acceptBeforeSeconds: raw.acceptBeforeSeconds,
    escrowExpirySeconds: raw.escrowExpirySeconds,
    tradeIdHashKind: 'g16-sha256' as const,
    settlementModel: 'solana-two-step-decision-then-payout' as const,
  }));
}

function deploymentTargetOf(terms: CanonicalTradeTerms): string {
  return terms.chain === 'evm' ? terms.deploymentAddress : terms.programId;
}

/**
 * Deterministic, locale-independent comparison between two canonical trade terms representations.
 * Preserves exact field-level differences without masking cross-chain distinctions.
 */
export function compareCanonicalTradeTerms(
  left: CanonicalTradeTerms,
  right: CanonicalTradeTerms,
): TradeTermsComparison {
  const fields: readonly [TradeTermsDiffField, string, string, boolean][] = [
    ['chain', left.chain, right.chain, false],
    ['caip2', left.caip2, right.caip2, false],
    ['networkId', left.networkId, right.networkId, false],
    ['deploymentId', left.deploymentId, right.deploymentId, false],
    ['deploymentTarget', deploymentTargetOf(left), deploymentTargetOf(right), false],
    ['genesisHash', left.genesisHash, right.genesisHash, false],
    ['orderId', left.orderId, right.orderId, false],
    ['revision', left.revision, right.revision, true],
    ['seller', left.seller, right.seller, false],
    ['buyer', left.buyer, right.buyer, false],
    ['assetKey', canonicalAssetKey(left.asset), canonicalAssetKey(right.asset), false],
    ['amountBaseUnits', left.amountBaseUnits, right.amountBaseUnits, true],
    ['privateAgreementHash', left.privateAgreementHash, right.privateAgreementHash, false],
    ['capabilitiesHash', left.capabilitiesHash, right.capabilitiesHash, false],
    ['sellerNonce', left.sellerNonce, right.sellerNonce, false],
    ['acceptBeforeSeconds', left.acceptBeforeSeconds, right.acceptBeforeSeconds, true],
    ['escrowExpirySeconds', left.escrowExpirySeconds, right.escrowExpirySeconds, true],
  ];

  const differences: TradeTermsDiffField[] = [];
  let ordering: -1 | 0 | 1 = 0;

  for (const [name, lv, rv, isNumeric] of fields) {
    const cmp: -1 | 0 | 1 = isNumeric
      ? (BigInt(lv) < BigInt(rv) ? -1 : BigInt(lv) > BigInt(rv) ? 1 : 0)
      : compareStrings(lv, rv);
    if (cmp !== 0) {
      differences.push(name);
      if (ordering === 0) ordering = cmp;
    }
  }

  const sameChainAndDeployment =
    left.chain === right.chain &&
    left.caip2 === right.caip2 &&
    left.networkId === right.networkId &&
    left.deploymentId === right.deploymentId &&
    deploymentTargetOf(left) === deploymentTargetOf(right) &&
    left.genesisHash === right.genesisHash;

  const sameEconomicTerms =
    left.orderId === right.orderId &&
    left.revision === right.revision &&
    left.seller === right.seller &&
    left.buyer === right.buyer &&
    canonicalAssetKey(left.asset) === canonicalAssetKey(right.asset) &&
    left.amountBaseUnits === right.amountBaseUnits &&
    left.acceptBeforeSeconds === right.acceptBeforeSeconds &&
    left.escrowExpirySeconds === right.escrowExpirySeconds;

  return Object.freeze({
    equal: differences.length === 0,
    ordering,
    differences: Object.freeze(differences),
    sameChainAndDeployment,
    sameEconomicTerms,
  });
}

// ---------------- Public API: Finality & Settlement Models ----------------

export function settlementModelForChain(chain: 'evm'): EvmSettlementModel;
export function settlementModelForChain(chain: 'solana'): SolanaSettlementModel;
export function settlementModelForChain(chain: ChainFamily): ChainSettlementModel;
export function settlementModelForChain(chain: ChainFamily): ChainSettlementModel {
  return chain === 'evm' ? EVM_SETTLEMENT : SOL_SETTLEMENT;
}

export function createEvmFinalityModel(
  network: NetworkV1,
  config: { readonly confirmationDepth: number; readonly dropAfterBlocks: number },
): CoreResult<EvmFinalityModel> {
  if (network.chain !== 'evm' || network.finality.kind !== 'evm-finalized-tag') return err('WRONG_CHAIN');
  const raw = readOwnPlain(config, ['confirmationDepth', 'dropAfterBlocks'], ['confirmationDepth', 'dropAfterBlocks']);
  if (raw === null) return err('INVALID_INPUT');
  if (!isSafeNonNegativeInt(raw.confirmationDepth, 1, 10_000) ||
      !isSafeNonNegativeInt(raw.dropAfterBlocks, 1, 1_000_000)) {
    return err('INVALID_INPUT');
  }
  return ok(Object.freeze({
    kind: 'evm-finalized-block' as const,
    finalizedTag: 'finalized' as const,
    confirmationDepth: raw.confirmationDepth,
    dropAfterBlocks: raw.dropAfterBlocks,
    requireParentHashLinkage: true as const,
    requireCanonicalBlockHash: true as const,
  }));
}

export function createSolanaFinalityModel(
  network: NetworkV1,
  config: {
    readonly finalizedLagSlots?: number;
    readonly blockhashValidityBlocks?: number;
    readonly releaseMarginSeconds?: string;
  } = {},
): CoreResult<SolanaFinalityModel> {
  if (network.chain !== 'solana' || network.finality.kind !== 'solana-commitment' || network.finality.commitment !== 'finalized') {
    return err('WRONG_CHAIN');
  }
  const raw = readOwnPlain(config, ['finalizedLagSlots', 'blockhashValidityBlocks', 'releaseMarginSeconds'], []);
  if (raw === null) return err('INVALID_INPUT');
  const finalizedLagSlots = raw.finalizedLagSlots === undefined ? SOLANA_DEFAULT_FINALIZED_LAG_SLOTS : raw.finalizedLagSlots;
  const blockhashValidityBlocks = raw.blockhashValidityBlocks === undefined ? SOLANA_DEFAULT_BLOCKHASH_VALIDITY_BLOCKS : raw.blockhashValidityBlocks;
  const releaseMarginSeconds = raw.releaseMarginSeconds === undefined ? SOLANA_DEFAULT_RELEASE_MARGIN_SECONDS : raw.releaseMarginSeconds;

  if (!isSafeNonNegativeInt(finalizedLagSlots, 1, 1024) ||
      !isSafeNonNegativeInt(blockhashValidityBlocks, 1, 300) ||
      !isCanonicalUnsigned(releaseMarginSeconds, U64_MAX, SOLANA_MIN_LANDING_MARGIN_SECONDS)) {
    return err('INVALID_INPUT');
  }
  return ok(Object.freeze({
    kind: 'solana-finalized-commitment' as const,
    commitment: 'finalized' as const,
    finalizedLagSlots,
    blockhashValidityBlocks,
    releaseMarginSeconds,
    requireSlotMonotonicity: true as const,
    requireGenesisReverification: true as const,
  }));
}

export function evaluateEvmBlockFinality(
  model: EvmFinalityModel,
  input: EvmBlockFinalityInput,
): CoreResult<EvmFinalityEvaluation> {
  if (model.kind !== 'evm-finalized-block') return err('INVALID_INPUT');
  const raw = readOwnPlain(
    input,
    ['observedBlock', 'latestBlockNumber', 'finalizedBlockNumber', 'priorBlock', 'canonicalHashMatches'],
    ['observedBlock', 'latestBlockNumber', 'finalizedBlockNumber', 'canonicalHashMatches'],
  );
  if (raw === null || typeof raw.canonicalHashMatches !== 'boolean') return err('INVALID_INPUT');
  const obs = readOwnPlain(raw.observedBlock, ['number', 'hash', 'parentHash'], ['number', 'hash', 'parentHash']);
  if (obs === null ||
      !isCanonicalUnsigned(obs.number, U64_MAX, 0n) ||
      typeof obs.hash !== 'string' || !EVM_HEX64_RE.test(obs.hash) ||
      typeof obs.parentHash !== 'string' || !EVM_HEX64_RE.test(obs.parentHash) ||
      !isCanonicalUnsigned(raw.latestBlockNumber, U64_MAX, 0n) ||
      !isCanonicalUnsigned(raw.finalizedBlockNumber, U64_MAX, 0n)) {
    return err('INVALID_INPUT');
  }

  const obsHeight = BigInt(obs.number);
  const latestHeight = BigInt(raw.latestBlockNumber);
  const finalizedHeight = BigInt(raw.finalizedBlockNumber);
  if (finalizedHeight > latestHeight) return err('INTEGRITY_FAILURE');

  let parentHashLinked = true;
  if (raw.priorBlock !== undefined) {
    const prior = readOwnPlain(raw.priorBlock, ['number', 'hash'], ['number', 'hash']);
    if (prior === null || !isCanonicalUnsigned(prior.number, U64_MAX, 0n) ||
        typeof prior.hash !== 'string' || !EVM_HEX64_RE.test(prior.hash)) {
      return err('INVALID_INPUT');
    }
    const priorHeight = BigInt(prior.number);
    if (obsHeight < priorHeight) {
      parentHashLinked = false;
    } else if (obsHeight === priorHeight && obs.hash !== prior.hash) {
      parentHashLinked = false;
    } else if (obsHeight === priorHeight + 1n && obs.parentHash !== prior.hash) {
      parentHashLinked = false;
    }
  }

  if (!raw.canonicalHashMatches || !parentHashLinked || obsHeight > latestHeight) {
    return ok(Object.freeze({
      kind: 'evm-finalized-block' as const,
      status: 'reorged' as const,
      confirmations: '0',
      parentHashLinked,
      finalizedReached: false,
    }));
  }

  const confirmations = latestHeight - obsHeight + 1n;
  const finalizedReached = obsHeight <= finalizedHeight;
  const status = finalizedReached
    ? 'finalized'
    : confirmations >= BigInt(model.confirmationDepth)
      ? 'confirmed'
      : 'pending';

  return ok(Object.freeze({
    kind: 'evm-finalized-block' as const,
    status,
    confirmations: confirmations.toString(),
    parentHashLinked: true,
    finalizedReached,
  }));
}

export function evaluateSolanaSlotFinality(
  model: SolanaFinalityModel,
  input: SolanaSlotFinalityInput,
): CoreResult<SolanaFinalityEvaluation> {
  if (model.kind !== 'solana-finalized-commitment') return err('INVALID_INPUT');
  const raw = readOwnPlain(
    input,
    ['commitment', 'observedSlot', 'currentBlockHeight', 'lastValidBlockHeight', 'priorFinalizedSlot', 'signatureLanded'],
    ['commitment', 'observedSlot', 'currentBlockHeight', 'lastValidBlockHeight', 'signatureLanded'],
  );
  if (raw === null || typeof raw.signatureLanded !== 'boolean') return err('INVALID_INPUT');
  if (raw.commitment !== 'processed' && raw.commitment !== 'confirmed' && raw.commitment !== 'finalized') {
    return err('INVALID_INPUT');
  }
  if (!isCanonicalUnsigned(raw.observedSlot, U64_MAX, 0n) ||
      !isCanonicalUnsigned(raw.currentBlockHeight, U64_MAX, 0n) ||
      !isCanonicalUnsigned(raw.lastValidBlockHeight, U64_MAX, 0n)) {
    return err('INVALID_INPUT');
  }

  let slotMonotonic = true;
  if (raw.priorFinalizedSlot !== undefined) {
    if (!isCanonicalUnsigned(raw.priorFinalizedSlot, U64_MAX, 0n)) return err('INVALID_INPUT');
    if (BigInt(raw.observedSlot) < BigInt(raw.priorFinalizedSlot)) slotMonotonic = false;
  }

  const finalizedCommitmentSatisfied = raw.commitment === 'finalized';
  const blockhashExpired = BigInt(raw.currentBlockHeight) > BigInt(raw.lastValidBlockHeight);

  if (!slotMonotonic) {
    return ok(Object.freeze({
      kind: 'solana-finalized-commitment' as const,
      status: 'reorged' as const,
      blockhashExpired,
      slotMonotonic: false,
      finalizedCommitmentSatisfied,
    }));
  }
  if (raw.signatureLanded && finalizedCommitmentSatisfied) {
    return ok(Object.freeze({
      kind: 'solana-finalized-commitment' as const,
      status: 'finalized' as const,
      blockhashExpired,
      slotMonotonic: true,
      finalizedCommitmentSatisfied: true,
    }));
  }
  if (!raw.signatureLanded && finalizedCommitmentSatisfied && blockhashExpired) {
    return ok(Object.freeze({
      kind: 'solana-finalized-commitment' as const,
      status: 'expired' as const,
      blockhashExpired: true,
      slotMonotonic: true,
      finalizedCommitmentSatisfied: true,
    }));
  }
  return ok(Object.freeze({
    kind: 'solana-finalized-commitment' as const,
    status: 'pending' as const,
    blockhashExpired,
    slotMonotonic: true,
    finalizedCommitmentSatisfied,
  }));
}

// ---------------- Public API: Versioned Cross-Chain Transaction Record Normalizer ----------------

const EVM_STATUS_TO_PHASE: Readonly<Record<IntentState, CrossChainTxPhase>> = Object.freeze({
  prepared: 'prepared',
  'broadcast-unknown': 'uncertain-broadcast',
  pending: 'in-flight',
  confirmed: 'confirmed',
  finalized: 'finalized',
  failed: 'failed',
  reorged: 'reorged',
  expired: 'expired',
  replaced: 'replaced',
});

const SOL_STATUS_TO_PHASE: Readonly<Record<SolanaTxStoredStatus, CrossChainTxPhase>> = Object.freeze({
  prepared: 'prepared',
  signed: 'prepared',
  sendMarked: 'uncertain-broadcast',
  sent: 'in-flight',
  unknown: 'uncertain-broadcast',
  finalized: 'finalized',
  failed: 'failed',
  dropped: 'expired',
  cancelled: 'cancelled',
});

export function normalizeCrossChainTransactionRecord(input: unknown): CoreResult<CrossChainTransactionRecordV1> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return err('INVALID_INPUT');
  let versionDesc: PropertyDescriptor | undefined;
  let chainDesc: PropertyDescriptor | undefined;
  try {
    versionDesc = Object.getOwnPropertyDescriptor(input, 'schemaVersion');
    chainDesc = Object.getOwnPropertyDescriptor(input, 'chain');
  } catch {
    return err('INVALID_INPUT');
  }
  if (!versionDesc || !('value' in versionDesc)) return err('INVALID_INPUT');
  if (versionDesc.value !== CROSS_CHAIN_TX_RECORD_VERSION) return err('UNSUPPORTED_VERSION');
  if (!chainDesc || !('value' in chainDesc) || (chainDesc.value !== 'evm' && chainDesc.value !== 'solana')) {
    return err('INVALID_INPUT');
  }

  if (chainDesc.value === 'evm') {
    const raw = readOwnPlain(
      input,
      [
        'schemaVersion', 'chain', 'caip2', 'binding', 'intentId', 'account', 'action',
        'chainSpecificStatus', 'txHash', 'nonce', 'blockNumber', 'blockHash', 'parentHash',
        'confirmations', 'createdAt', 'updatedAt',
      ],
      [
        'schemaVersion', 'chain', 'caip2', 'binding', 'intentId', 'account', 'action',
        'chainSpecificStatus', 'txHash', 'nonce', 'blockNumber', 'blockHash', 'parentHash',
        'confirmations', 'createdAt', 'updatedAt',
      ],
    );
    if (raw === null) return err('INVALID_INPUT');
    const chainRes = parseCanonicalChainIdentity(raw.caip2);
    if (!chainRes.ok || chainRes.value.chain !== 'evm') return err('WRONG_CHAIN');
    let binding: TradeBinding;
    try { binding = parseTradeBinding(raw.binding); } catch { return err('INVALID_INPUT'); }
    if (binding.chain !== 'evm' || !HEX64_RE.test(binding.tradeId)) return err('WRONG_CHAIN');
    if (typeof raw.intentId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(raw.intentId)) return err('INVALID_INPUT');
    if (!isValidEvmAddr(raw.account)) return err('INVALID_INPUT');
    if (typeof raw.action !== 'string' || !(EVM_ACTIONS as readonly string[]).includes(raw.action)) return err('INVALID_INPUT');
    if (typeof raw.chainSpecificStatus !== 'string' || !(EVM_INTENT_STATES as readonly string[]).includes(raw.chainSpecificStatus)) {
      return err('INVALID_INPUT');
    }
    if (raw.txHash !== null && (typeof raw.txHash !== 'string' || !EVM_HEX64_RE.test(raw.txHash))) return err('INVALID_INPUT');
    if (raw.nonce !== null && !isCanonicalUnsigned(raw.nonce, U64_MAX, 0n)) return err('INVALID_INPUT');
    if (raw.blockNumber !== null && !isCanonicalUnsigned(raw.blockNumber, U64_MAX, 0n)) return err('INVALID_INPUT');
    if (raw.blockHash !== null && (typeof raw.blockHash !== 'string' || !EVM_HEX64_RE.test(raw.blockHash))) return err('INVALID_INPUT');
    if (raw.parentHash !== null && (typeof raw.parentHash !== 'string' || !EVM_HEX64_RE.test(raw.parentHash))) return err('INVALID_INPUT');
    if (raw.confirmations !== null && !isSafeNonNegativeInt(raw.confirmations, 0, 1_000_000)) return err('INVALID_INPUT');
    if (!isSafeNonNegativeInt(raw.createdAt) || !isSafeNonNegativeInt(raw.updatedAt) || raw.updatedAt < raw.createdAt) {
      return err('INVALID_INPUT');
    }
    const status = raw.chainSpecificStatus as IntentState;
    if ((status === 'confirmed' || status === 'finalized') && (raw.txHash === null || raw.blockNumber === null || raw.blockHash === null)) {
      return err('INVALID_INPUT');
    }
    return ok(Object.freeze({
      schemaVersion: 1 as const,
      chain: 'evm' as const,
      caip2: chainRes.value.caip2,
      binding,
      intentId: raw.intentId,
      account: raw.account,
      action: raw.action as EvmTransactionRecordV1['action'],
      lifecyclePhase: EVM_STATUS_TO_PHASE[status],
      chainSpecificStatus: status,
      txHash: raw.txHash,
      nonce: raw.nonce,
      blockNumber: raw.blockNumber,
      blockHash: raw.blockHash,
      parentHash: raw.parentHash,
      confirmations: raw.confirmations,
      settlementModel: 'evm-single-step-with-pull-credit' as const,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
    }));
  }

  const raw = readOwnPlain(
    input,
    [
      'schemaVersion', 'chain', 'caip2', 'binding', 'intentId', 'account', 'action',
      'chainSpecificStatus', 'signature', 'blockhash', 'blockhashSlot', 'lastValidBlockHeight',
      'finalizedSlot', 'createdAt', 'updatedAt',
    ],
    [
      'schemaVersion', 'chain', 'caip2', 'binding', 'intentId', 'account', 'action',
      'chainSpecificStatus', 'signature', 'blockhash', 'blockhashSlot', 'lastValidBlockHeight',
      'finalizedSlot', 'createdAt', 'updatedAt',
    ],
  );
  if (raw === null) return err('INVALID_INPUT');
  const chainRes = parseCanonicalChainIdentity(raw.caip2);
  if (!chainRes.ok || chainRes.value.chain !== 'solana') return err('WRONG_CHAIN');
  let binding: TradeBinding;
  try { binding = parseTradeBinding(raw.binding); } catch { return err('INVALID_INPUT'); }
  if (binding.chain !== 'solana' || !HEX64_RE.test(binding.tradeId)) return err('WRONG_CHAIN');
  if (typeof raw.intentId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(raw.intentId)) return err('INVALID_INPUT');
  if (!isBase58Fixed(raw.account, 32) || raw.account === SOLANA_SYSTEM_PROGRAM_ID) return err('INVALID_INPUT');
  if (typeof raw.action !== 'string' || !(SOL_ACTIONS as readonly string[]).includes(raw.action)) return err('INVALID_INPUT');
  if (typeof raw.chainSpecificStatus !== 'string' || !(SOL_TX_STATES as readonly string[]).includes(raw.chainSpecificStatus)) {
    return err('INVALID_INPUT');
  }
  if (raw.signature !== null && !isBase58Fixed(raw.signature, 64)) return err('INVALID_INPUT');
  if (!isBase58Fixed(raw.blockhash, 32)) return err('INVALID_INPUT');
  if (raw.blockhashSlot !== null && !isCanonicalUnsigned(raw.blockhashSlot, U64_MAX, 0n)) return err('INVALID_INPUT');
  if (!isCanonicalUnsigned(raw.lastValidBlockHeight, U64_MAX, 0n)) return err('INVALID_INPUT');
  if (raw.finalizedSlot !== null && !isCanonicalUnsigned(raw.finalizedSlot, U64_MAX, 0n)) return err('INVALID_INPUT');
  if (!isSafeNonNegativeInt(raw.createdAt) || !isSafeNonNegativeInt(raw.updatedAt) || raw.updatedAt < raw.createdAt) {
    return err('INVALID_INPUT');
  }
  const status = raw.chainSpecificStatus as SolanaTxStoredStatus;
  if ((status === 'signed' || status === 'sendMarked' || status === 'sent' || status === 'unknown' || status === 'finalized') &&
      raw.signature === null) {
    return err('INVALID_INPUT');
  }
  if (status === 'finalized' && raw.finalizedSlot === null) return err('INVALID_INPUT');

  return ok(Object.freeze({
    schemaVersion: 1 as const,
    chain: 'solana' as const,
    caip2: chainRes.value.caip2,
    binding,
    intentId: raw.intentId,
    account: raw.account,
    action: raw.action as SolanaTransactionRecordV1['action'],
    lifecyclePhase: SOL_STATUS_TO_PHASE[status],
    chainSpecificStatus: status,
    signature: raw.signature,
    blockhash: raw.blockhash,
    blockhashSlot: raw.blockhashSlot,
    lastValidBlockHeight: raw.lastValidBlockHeight,
    finalizedSlot: raw.finalizedSlot,
    settlementModel: 'solana-two-step-decision-then-payout' as const,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  }));
}

// ---------------- Public API: Consistent Typed Error-Semantics Mapper ----------------

interface ErrorMappingSpec {
  readonly coreCode: CoreErrorCode;
  readonly retryability: ErrorRetryability;
  readonly safetyClass: ErrorSafetyClass;
  readonly userActionability: ErrorUserActionability;
}

const EVM_CONTRACT_ERROR_MAP: Readonly<Record<string, ErrorMappingSpec>> = Object.freeze({
  AcceptanceExpired: { coreCode: 'EXPIRED', retryability: 'do-not-retry', safetyClass: 'terminal-protocol-refusal', userActionability: 'user-edit-terms' },
  DeadlinePassed: { coreCode: 'EXPIRED', retryability: 'do-not-retry', safetyClass: 'terminal-protocol-refusal', userActionability: 'user-reconcile-chain' },
  DeadlineNotReached: { coreCode: 'CONFLICT', retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-wait-deadline' },
  DeadlineOutOfRange: { coreCode: 'INVALID_INPUT', retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-edit-terms' },
  Unauthorized: { coreCode: 'UNAUTHORIZED', retryability: 'do-not-retry', safetyClass: 'terminal-protocol-refusal', userActionability: 'user-confirm-wallet' },
  InvalidState: { coreCode: 'CONFLICT', retryability: 'reconcile-before-retry', safetyClass: 'terminal-protocol-refusal', userActionability: 'user-reconcile-chain' },
  NothingToWithdraw: { coreCode: 'CONFLICT', retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-reconcile-chain' },
  WithdrawalFailed: { coreCode: 'CONFLICT', retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-manual-payout-or-withdraw' },
  InsufficientGas: { coreCode: 'LIMIT_EXCEEDED', retryability: 'rebuild-and-resign-required', safetyClass: 'safe-no-state-change', userActionability: 'user-top-up-gas-or-rent' },
  SellerNonceUsed: { coreCode: 'CONFLICT', retryability: 'do-not-retry', safetyClass: 'terminal-protocol-refusal', userActionability: 'user-edit-terms' },
  TradeIdUsed: { coreCode: 'CONFLICT', retryability: 'reconcile-before-retry', safetyClass: 'terminal-protocol-refusal', userActionability: 'user-reconcile-chain' },
  UnsupportedAsset: { coreCode: 'UNSUPPORTED_PROVIDER', retryability: 'do-not-retry', safetyClass: 'terminal-protocol-refusal', userActionability: 'user-edit-terms' },
  InvalidTerms: { coreCode: 'INVALID_INPUT', retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-edit-terms' },
  InvalidBuyer: { coreCode: 'INVALID_INPUT', retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-edit-terms' },
  ZeroAmount: { coreCode: 'INVALID_INPUT', retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-edit-terms' },
  IncorrectDeposit: { coreCode: 'INVALID_INPUT', retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-edit-terms' },
  SafeERC20FailedOperation: { coreCode: 'CONFLICT', retryability: 'reconcile-before-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-manual-payout-or-withdraw' },
  ReentrancyGuardReentrantCall: { coreCode: 'CONFLICT', retryability: 'do-not-retry', safetyClass: 'terminal-protocol-refusal', userActionability: 'none' },
});

const SOL_PROGRAM_CODE_TO_NAME: Readonly<Record<number, string>> = Object.freeze({
  6000: 'ZeroValue',
  6001: 'InvalidBuyer',
  6002: 'ExecutableBuyer',
  6003: 'NegativeClock',
  6004: 'AcceptanceExpired',
  6005: 'DeadlineOutOfRange',
  6006: 'MintNotAllowed',
  6007: 'SourceTokenAccountRestricted',
  6008: 'VaultMismatch',
  6009: 'PrincipalMismatch',
  6010: 'AssetKindMismatch',
  6011: 'InvalidState',
  6012: 'DeadlinePassed',
  6013: 'DeadlineNotReached',
  6014: 'AlreadyPaidOut',
  6015: 'WrongRecipient',
  6016: 'DestinationFrozen',
});

const SOL_PROGRAM_ERROR_MAP: Readonly<Record<string, ErrorMappingSpec>> = Object.freeze({
  ZeroValue: { coreCode: 'INVALID_INPUT', retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-edit-terms' },
  InvalidBuyer: { coreCode: 'INVALID_INPUT', retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-edit-terms' },
  ExecutableBuyer: { coreCode: 'INVALID_INPUT', retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-edit-terms' },
  NegativeClock: { coreCode: 'INTEGRITY_FAILURE', retryability: 'safe-to-retry-read', safetyClass: 'integrity-or-chain-mismatch', userActionability: 'user-switch-rpc' },
  AcceptanceExpired: { coreCode: 'EXPIRED', retryability: 'do-not-retry', safetyClass: 'terminal-protocol-refusal', userActionability: 'user-edit-terms' },
  DeadlineOutOfRange: { coreCode: 'INVALID_INPUT', retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-edit-terms' },
  MintNotAllowed: { coreCode: 'UNSUPPORTED_PROVIDER', retryability: 'do-not-retry', safetyClass: 'terminal-protocol-refusal', userActionability: 'user-edit-terms' },
  SourceTokenAccountRestricted: { coreCode: 'CONFLICT', retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-edit-terms' },
  VaultMismatch: { coreCode: 'INTEGRITY_FAILURE', retryability: 'reconcile-before-retry', safetyClass: 'integrity-or-chain-mismatch', userActionability: 'user-reconcile-chain' },
  PrincipalMismatch: { coreCode: 'INTEGRITY_FAILURE', retryability: 'reconcile-before-retry', safetyClass: 'integrity-or-chain-mismatch', userActionability: 'user-reconcile-chain' },
  AssetKindMismatch: { coreCode: 'INVALID_INPUT', retryability: 'do-not-retry', safetyClass: 'integrity-or-chain-mismatch', userActionability: 'user-reconcile-chain' },
  InvalidState: { coreCode: 'CONFLICT', retryability: 'reconcile-before-retry', safetyClass: 'terminal-protocol-refusal', userActionability: 'user-reconcile-chain' },
  DeadlinePassed: { coreCode: 'EXPIRED', retryability: 'do-not-retry', safetyClass: 'terminal-protocol-refusal', userActionability: 'user-reconcile-chain' },
  DeadlineNotReached: { coreCode: 'CONFLICT', retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-wait-deadline' },
  AlreadyPaidOut: { coreCode: 'CONFLICT', retryability: 'do-not-retry', safetyClass: 'terminal-protocol-refusal', userActionability: 'user-reconcile-chain' },
  WrongRecipient: { coreCode: 'INVALID_INPUT', retryability: 'do-not-retry', safetyClass: 'integrity-or-chain-mismatch', userActionability: 'user-reconcile-chain' },
  DestinationFrozen: { coreCode: 'CONFLICT', retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-manual-payout-or-withdraw' },
});

const CORE_CODE_SEMANTICS: Readonly<Record<CoreErrorCode, Omit<ErrorMappingSpec, 'coreCode'>>> = Object.freeze({
  INVALID_INPUT: { retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-edit-terms' },
  UNSUPPORTED_VERSION: { retryability: 'do-not-retry', safetyClass: 'terminal-protocol-refusal', userActionability: 'none' },
  UNSUPPORTED_PROVIDER: { retryability: 'do-not-retry', safetyClass: 'terminal-protocol-refusal', userActionability: 'user-switch-rpc' },
  WRONG_CHAIN: { retryability: 'do-not-retry', safetyClass: 'integrity-or-chain-mismatch', userActionability: 'user-switch-network' },
  UNAUTHORIZED: { retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-confirm-wallet' },
  USER_REJECTED: { retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-confirm-wallet' },
  LOCKED: { retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-confirm-wallet' },
  CONFLICT: { retryability: 'reconcile-before-retry', safetyClass: 'terminal-protocol-refusal', userActionability: 'user-reconcile-chain' },
  UNAVAILABLE: { retryability: 'safe-to-retry-read', safetyClass: 'safe-no-state-change', userActionability: 'user-switch-rpc' },
  TIMEOUT: { retryability: 'safe-to-retry-read', safetyClass: 'safe-no-state-change', userActionability: 'user-switch-rpc' },
  CANCELLED: { retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'none' },
  LIMIT_EXCEEDED: { retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'none' },
  INTEGRITY_FAILURE: { retryability: 'do-not-retry', safetyClass: 'integrity-or-chain-mismatch', userActionability: 'user-switch-rpc' },
  BROADCAST_UNKNOWN: { retryability: 'reconcile-before-retry', safetyClass: 'broadcast-uncertain-funds-may-move', userActionability: 'user-reconcile-chain' },
  EXPIRED: { retryability: 'rebuild-and-resign-required', safetyClass: 'safe-no-state-change', userActionability: 'user-edit-terms' },
});

/**
 * Maps chain-specific EVM/Solana wallet, RPC, contract, or program errors into uniform
 * retryability, safety, and user-actionability classes while preserving exact chain causes
 * and never leaking untrusted exception messages.
 */
export function mapChainErrorSemantics(input: ChainErrorInput): CrossChainErrorSemantics {
  const raw = readOwnPlain(
    input,
    ['chain', 'phase', 'operationId', 'code', 'contractErrorName', 'programErrorCode', 'programErrorName'],
    ['chain', 'phase'],
  );
  const chain: ChainFamily = raw !== null && (raw.chain === 'evm' || raw.chain === 'solana') ? raw.chain : 'evm';
  const phase: 'read' | 'prepare' | 'send-started' =
    raw !== null && (raw.phase === 'read' || raw.phase === 'prepare' || raw.phase === 'send-started') ? raw.phase : 'prepare';
  const operationId = raw !== null && typeof raw.operationId === 'string' && /^[0-9a-f]{32}$/.test(raw.operationId)
    ? raw.operationId
    : createOperationId();

  let family: ChainCauseFamily = 'core';
  let causeCode = 'UNKNOWN';
  let spec: ErrorMappingSpec = {
    coreCode: 'UNAVAILABLE',
    retryability: phase === 'read' ? 'safe-to-retry-read' : 'do-not-retry',
    safetyClass: 'safe-no-state-change',
    userActionability: 'user-switch-rpc',
  };

  if (raw !== null && chain === 'evm') {
    if (typeof raw.contractErrorName === 'string' && Object.hasOwn(EVM_CONTRACT_ERROR_MAP, raw.contractErrorName)) {
      family = 'evm-contract';
      causeCode = raw.contractErrorName;
      spec = EVM_CONTRACT_ERROR_MAP[raw.contractErrorName]!;
    } else if (raw.code === 4001) {
      family = 'evm-wallet'; causeCode = 'EIP1193_4001';
      spec = { coreCode: 'USER_REJECTED', retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-confirm-wallet' };
    } else if (raw.code === 4100) {
      family = 'evm-wallet'; causeCode = 'EIP1193_4100';
      spec = { coreCode: 'UNAUTHORIZED', retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-confirm-wallet' };
    } else if (raw.code === 4200) {
      family = 'evm-wallet'; causeCode = 'EIP1193_4200';
      spec = { coreCode: 'UNSUPPORTED_PROVIDER', retryability: 'do-not-retry', safetyClass: 'terminal-protocol-refusal', userActionability: 'user-switch-rpc' };
    } else if (raw.code === 4900) {
      family = 'evm-wallet'; causeCode = 'EIP1193_4900';
      spec = { coreCode: 'UNAVAILABLE', retryability: phase === 'read' ? 'safe-to-retry-read' : 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-confirm-wallet' };
    } else if (raw.code === 4901) {
      family = 'evm-wallet'; causeCode = 'EIP1193_4901';
      spec = { coreCode: 'WRONG_CHAIN', retryability: 'do-not-retry', safetyClass: 'integrity-or-chain-mismatch', userActionability: 'user-switch-network' };
    } else if (raw.code === -32000) {
      family = 'evm-rpc'; causeCode = 'JSONRPC_-32000';
      spec = { coreCode: 'CONFLICT', retryability: 'reconcile-before-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-reconcile-chain' };
    } else if (raw.code === -32005) {
      family = 'evm-rpc'; causeCode = 'JSONRPC_-32005';
      spec = { coreCode: 'LIMIT_EXCEEDED', retryability: phase === 'read' ? 'safe-to-retry-read' : 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-switch-rpc' };
    } else if (raw.code === -32602) {
      family = 'evm-rpc'; causeCode = 'JSONRPC_-32602';
      spec = { coreCode: 'INVALID_INPUT', retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-edit-terms' };
    } else if (raw.code === -32603) {
      family = 'evm-rpc'; causeCode = 'JSONRPC_-32603';
      spec = { coreCode: 'UNAVAILABLE', retryability: phase === 'read' ? 'safe-to-retry-read' : 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-switch-rpc' };
    } else if (typeof raw.code === 'string' && Object.hasOwn(CORE_CODE_SEMANTICS, raw.code)) {
      family = 'core';
      causeCode = raw.code;
      const base = CORE_CODE_SEMANTICS[raw.code as CoreErrorCode];
      spec = {
        coreCode: raw.code as CoreErrorCode,
        retryability: phase !== 'read' && base.retryability === 'safe-to-retry-read' ? 'do-not-retry' : base.retryability,
        safetyClass: base.safetyClass,
        userActionability: base.userActionability,
      };
    }
  } else if (raw !== null && chain === 'solana') {
    const resolvedName = typeof raw.programErrorName === 'string' && Object.hasOwn(SOL_PROGRAM_ERROR_MAP, raw.programErrorName)
      ? raw.programErrorName
      : typeof raw.programErrorCode === 'number' && Object.hasOwn(SOL_PROGRAM_CODE_TO_NAME, raw.programErrorCode)
        ? SOL_PROGRAM_CODE_TO_NAME[raw.programErrorCode]
        : undefined;
    if (resolvedName !== undefined) {
      family = 'solana-program';
      causeCode = resolvedName;
      spec = SOL_PROGRAM_ERROR_MAP[resolvedName]!;
    } else if (raw.code === 'BlockhashNotFound' || raw.code === 'TransactionExpiredBlockheightExceeded') {
      family = 'solana-rpc'; causeCode = raw.code;
      spec = { coreCode: 'EXPIRED', retryability: 'rebuild-and-resign-required', safetyClass: 'safe-no-state-change', userActionability: 'user-reconcile-chain' };
    } else if (raw.code === 'InsufficientFundsForRent') {
      family = 'solana-rpc'; causeCode = raw.code;
      spec = { coreCode: 'LIMIT_EXCEEDED', retryability: 'rebuild-and-resign-required', safetyClass: 'safe-no-state-change', userActionability: 'user-top-up-gas-or-rent' };
    } else if (raw.code === 'AccountNotFound') {
      family = 'solana-rpc'; causeCode = raw.code;
      spec = { coreCode: 'CONFLICT', retryability: 'reconcile-before-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-reconcile-chain' };
    } else if (raw.code === 'WalletSignTransactionError' || raw.code === 4001) {
      family = 'solana-wallet'; causeCode = raw.code === 4001 ? 'WALLET_4001' : 'WalletSignTransactionError';
      spec = { coreCode: 'USER_REJECTED', retryability: 'do-not-retry', safetyClass: 'safe-no-state-change', userActionability: 'user-confirm-wallet' };
    } else if (typeof raw.code === 'string' && Object.hasOwn(CORE_CODE_SEMANTICS, raw.code)) {
      family = 'core';
      causeCode = raw.code;
      const base = CORE_CODE_SEMANTICS[raw.code as CoreErrorCode];
      spec = {
        coreCode: raw.code as CoreErrorCode,
        retryability: phase !== 'read' && base.retryability === 'safe-to-retry-read' ? 'do-not-retry' : base.retryability,
        safetyClass: base.safetyClass,
        userActionability: base.userActionability,
      };
    }
  }

  // G12/G13 safety rule: any error after send-started leaves broadcast outcome uncertain and MUST reconcile first.
  if (phase === 'send-started') {
    const coreError = createCoreError('BROADCAST_UNKNOWN', { operationId, readOnly: false });
    return Object.freeze({
      chain,
      coreError,
      chainCause: Object.freeze({ family, code: causeCode }),
      retryability: 'reconcile-before-retry' as const,
      safetyClass: 'broadcast-uncertain-funds-may-move' as const,
      userActionability: 'user-reconcile-chain' as const,
      preservesChainCause: true as const,
    });
  }

  const coreError = createCoreError(spec.coreCode, { operationId, readOnly: phase === 'read' });
  return Object.freeze({
    chain,
    coreError,
    chainCause: Object.freeze({ family, code: causeCode }),
    retryability: spec.retryability,
    safetyClass: spec.safetyClass,
    userActionability: spec.userActionability,
    preservesChainCause: true as const,
  });
}
