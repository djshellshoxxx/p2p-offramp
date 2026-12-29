/**
 * Pure, deterministic reconciliation analyzer for contradictory RPC observations,
 * chain reorganizations, uncertain broadcasts (preserving F1 holds and D9 Option A),
 * and cross-tab CAS conflict resolution.
 *
 * Security invariants:
 * - Zero I/O, zero wallet calls, zero Node/browser globals.
 * - Enforces `mayAutoResubmit: false` ALWAYS across every classification and recovery path.
 * - Preserves D9 Option A (`sendMarkedAt` is immutable; legacy v1 records without `sendMarkedAt`
 *   remain possibly-sent and are never downgraded to unsent).
 * - Preserves F1 hold: a receiptless submission with a visible/finalized economic effect is NEVER
 *   classified as dropped or cancelled.
 */
import {
  MAX_REVISION,
  parseChainObservation,
  parseIntent,
  parseIntentId,
  sameBinding,
  type ChainObservation,
  type CoreError,
  type CoreErrorCode,
  type Intent,
} from '../../schemas/index.ts';
import { createCoreError, createOperationId } from './errors.ts';
import { LIFECYCLE_TRANSITIONS } from './intent-journal.ts';
import type {
  EscrowState,
  EvmFinalityPolicy,
  EvmPreparedRequest,
  EvmReceiptView,
  EvmTransactionView,
} from './tx-lifecycle.ts';

const HASH = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const DECIMAL = /^(0|[1-9][0-9]{0,77})$/;
const DATA = /^0x(?:[0-9a-f]{2})*$/;
const PROFILE_ID = /^[0-9a-f]{32}$/;
const U256_LIMIT = 1n << 256n;
const MAX_DATA_HEX_LENGTH = 2 + 2 * 65_536;
const MAX_OBSERVATIONS = 64;
const MAX_HEADERS_PER_OBSERVATION = 256;
const MAX_CANONICAL_HASH_ENTRIES = 256;
const MAX_JOURNAL_RECORDS = 10_000;
const MAX_TAB_ATTEMPTS = 64;

const ESCROW_STATES: readonly EscrowState[] = Object.freeze(['absent', 'funded', 'released', 'refunded'] as const);
const LATCHED_STATES: readonly Intent['state'][] = Object.freeze(['confirmed', 'finalized'] as const);
const EFFECTS: Readonly<Record<Intent['action'], readonly EscrowState[] | null>> = Object.freeze({
  fund: Object.freeze(['funded', 'released', 'refunded'] as const),
  release: Object.freeze(['released'] as const),
  refund: Object.freeze(['refunded'] as const),
  approve: null,
  withdraw: null,
});

export interface BlockHeaderSnapshot {
  readonly number: string;
  readonly hash: string;
  readonly parentHash?: string;
}

export interface NonceOccupantEvidence {
  readonly transaction: EvmTransactionView;
  readonly receipt: EvmReceiptView;
}

export interface RpcObservationSnapshot {
  readonly observationId: string;
  readonly observedAt: number;
  readonly chainId: string;
  readonly latestHead: BlockHeaderSnapshot;
  readonly finalizedHead: BlockHeaderSnapshot | null;
  readonly blockHeaders?: readonly BlockHeaderSnapshot[];
  readonly canonicalBlockHashes?: Readonly<Record<string, string | null>>;
  readonly accountLatestNonce: string;
  readonly accountPendingNonce?: string | null;
  readonly transaction?: EvmTransactionView | null;
  readonly receipt?: EvmReceiptView | null;
  readonly nonceOccupant?: NonceOccupantEvidence | null;
  readonly escrowObservation?: ChainObservation | null;
  readonly finalizedEscrowState?: EscrowState | null;
  readonly walletRejectedAfterSendMark?: boolean;
  readonly executionInterrupted?: boolean;
}

export type AnomalyCategory = 'rpc-contradiction' | 'chain-reorg';

export type AnomalyCode =
  | 'chain-id-mismatch'
  | 'same-height-block-hash-conflict'
  | 'finalized-ahead-of-latest'
  | 'receipt-tx-mismatch'
  | 'pool-vs-finalized-nonce-conflict'
  | 'finalized-escrow-contradicts-receiptless-submission'
  | 'receipt-escrow-contradiction'
  | 'escrow-monotonicity-contradiction'
  | 'escrow-binding-mismatch'
  | 'nonce-behind-mined-receipt'
  | 'parent-hash-chain-break'
  | 'canonical-block-hash-changed'
  | 'head-height-regression'
  | 'moving-tip-receipt-ahead-of-head'
  | 'previously-latched-inclusion-disappeared';

export interface ReconciliationAnomaly {
  readonly category: AnomalyCategory;
  readonly code: AnomalyCode;
  readonly severity: 'high' | 'critical';
  readonly observationId: string;
  readonly blockNumber: string | null;
}

export type ReconciliationClassification =
  | 'finalized'
  | 'confirmed'
  | 'pending'
  | 'reverted'
  | 'proven-cancellation'
  | 'proven-replacement'
  | 'dropped-candidate'
  | 'uncertain-broadcast'
  | 'reorg-detected'
  | 'rpc-contradiction';

export type SafeUserRecoveryAction =
  | 'none-finalized'
  | 'wait-for-finality'
  | 'reconcile-with-independent-rpc'
  | 'switch-rpc-and-reconcile'
  | 'inspect-wallet-and-supply-tx-hash'
  | 'verify-escrow-then-explicit-same-nonce-retry'
  | 'verify-escrow-then-explicit-new-attempt'
  | 'hold-do-not-resubmit-escrow-effect-visible'
  | 'reload-and-reconcile-after-tab-conflict';

export interface ReconciliationAnalysisInput {
  readonly intent: Intent;
  readonly observations: readonly RpcObservationSnapshot[];
  readonly policy: EvmFinalityPolicy;
  /** `'sequential'` evaluates progression across time/restarts; `'multi-rpc'` compares simultaneous endpoints. */
  readonly mode?: 'sequential' | 'multi-rpc';
  /** Optional anchor block observed in a prior session before reload/restart. */
  readonly priorAnchor?: { readonly number: string; readonly hash: string; readonly finalized?: boolean } | null;
}

export interface ReconciliationAnalysis {
  readonly intentId: string;
  readonly classification: ReconciliationClassification;
  readonly recommendedAction: SafeUserRecoveryAction;
  readonly mayAutoResubmit: false;
  readonly sendMarkedAtPreserved: true;
  readonly originalSendMarkedAt: number | null;
  readonly legacyPossiblySent: boolean;
  readonly f1HoldActive: boolean;
  readonly hasRpcContradiction: boolean;
  readonly hasReorg: boolean;
  readonly mustUnlatch: boolean;
  readonly dropWindowElapsed: boolean;
  readonly nonceUnconsumed: boolean;
  readonly eligibleForExplicitSameNonceRetry: boolean;
  readonly provenNonceConsumedByHash: string | null;
  readonly escrowState: EscrowState | null;
  readonly latestObservedHead: { readonly number: string; readonly hash: string };
  readonly contradictions: readonly ReconciliationAnomaly[];
  readonly reorgs: readonly ReconciliationAnomaly[];
  readonly anomalies: readonly ReconciliationAnomaly[];
}

export type ReconciliationAnalysisResult =
  | { readonly ok: true; readonly value: ReconciliationAnalysis }
  | { readonly ok: false; readonly error: CoreError; readonly mayAutoResubmit: false; readonly sendMarkedAtPreserved: true };

export interface CrossTabWriteAttempt {
  readonly tabId: string;
  readonly operation: 'reserve' | 'markSending' | 'observe' | 'recover-cancel';
  readonly expectedRevision: number;
  readonly intentId: string;
  readonly expectedState?: Intent['state'];
  readonly proposedState?: Intent['state'];
  readonly proposedHash?: string | null;
}

export interface CrossTabCasConflictInput {
  readonly localAttempt: CrossTabWriteAttempt;
  readonly persistedRevision: number;
  readonly persistedIntent: Intent | null;
  readonly competingAttempts?: readonly CrossTabWriteAttempt[];
}

export type CrossTabResolutionKind =
  | 'no-conflict-admissible'
  | 'stale-revision-reload'
  | 'concurrent-mark-sending-lost'
  | 'immutable-hash-conflict'
  | 'state-transition-conflict'
  | 'storage-rollback-anomaly';

export interface CrossTabCasResolution {
  readonly resolution: CrossTabResolutionKind;
  readonly staleRevision: boolean;
  readonly storageRollbackDetected: boolean;
  readonly concurrentMarkSendingWinner: boolean;
  readonly sendMarkViolationBlocked: boolean;
  readonly hashConflict: boolean;
  readonly stateConflict: boolean;
  readonly requiresReload: boolean;
  readonly requiresNativeReconciliation: boolean;
  readonly mayProceedWithWalletSend: boolean;
  readonly mayAutoResubmit: false;
  readonly sendMarkedAtPreserved: true;
  readonly recommendedAction: SafeUserRecoveryAction;
  readonly persistedRevision: number;
  readonly expectedRevision: number;
}

export interface ConcurrentMarkSendingArbitration {
  readonly intentId: string;
  readonly persistedRevision: number;
  readonly winnerTabId: string | null;
  readonly loserTabIds: readonly string[];
  readonly invariantSingleWinnerHeld: boolean;
  readonly losersMustReloadAndReconcile: true;
  readonly losersMayCallWallet: false;
  readonly mayAutoResubmit: false;
}

export interface PostReloadIntentRequirement {
  readonly intentId: string;
  readonly state: Intent['state'];
  readonly action: Intent['action'];
  readonly reason:
    | 'legacy-v1-possibly-sent'
    | 'restored-profile-possibly-sent'
    | 'send-marked-unresolved'
    | 'value-moving-prepared-hold'
    | 'persisted-terminal-unverified';
  readonly nonceHeld: string | null;
  readonly originalSendMarkedAt: number | null;
  readonly legacyPossiblySent: boolean;
  readonly mayAutoResubmit: false;
}

export interface PostReloadReconciliationPlan {
  readonly activeProfileId: string;
  readonly mustReconcile: readonly PostReloadIntentRequirement[];
  readonly locallyCancellableUnmarkedApprovals: readonly string[];
  readonly locallyVerifiedUnmarkedApprovals: readonly string[];
  readonly blockedNoncesByOwner: Readonly<Record<string, readonly string[]>>;
  readonly requiresNativeReconciliation: boolean;
  readonly mayAutoResubmit: false;
}

class AnalysisAbort extends Error {
  readonly code: CoreErrorCode;
  constructor(code: CoreErrorCode) {
    super('Reconciliation input rejected.');
    this.code = code;
  }
}

const abort = (code: CoreErrorCode): never => {
  throw new AnalysisAbort(code);
};

const lower = (value: string): string => value.toLowerCase();

const isUint256Decimal = (value: unknown): value is string =>
  typeof value === 'string' && DECIMAL.test(value) && BigInt(value) < U256_LIMIT;

const isSafeCounter = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function safePlainObject(input: unknown, code: CoreErrorCode = 'INVALID_INPUT'): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return abort(code);
    const proto: unknown = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return abort(code);
    if (Object.getOwnPropertyDescriptor(input, '__proto__') !== undefined) return abort(code);
    return input as Record<string, unknown>;
  } catch {
    return abort(code);
  }
}

function ownData(obj: Record<string, unknown>, key: string, code: CoreErrorCode = 'INVALID_INPUT'): unknown {
  try {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc || !('value' in desc)) return abort(code);
    return desc.value;
  } catch {
    return abort(code);
  }
}

function optionalOwnData(
  obj: Record<string, unknown>,
  key: string,
  code: CoreErrorCode = 'INVALID_INPUT',
): { readonly present: boolean; readonly value: unknown } {
  try {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (desc === undefined) return { present: false, value: undefined };
    if (!('value' in desc)) return abort(code);
    return { present: true, value: desc.value };
  } catch {
    return abort(code);
  }
}

function safeArray(input: unknown, maxLength: number): unknown[] {
  try {
    if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype) return abort('INVALID_INPUT');
    const lenDesc = Object.getOwnPropertyDescriptor(input, 'length');
    const length: unknown = lenDesc && 'value' in lenDesc ? lenDesc.value : undefined;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return abort('INVALID_INPUT');
    if (length > maxLength) return abort('LIMIT_EXCEEDED');
    if (Reflect.ownKeys(input).length !== length + 1) return abort('INVALID_INPUT');
    const out: unknown[] = [];
    for (let i = 0; i < length; i++) {
      const desc = Object.getOwnPropertyDescriptor(input, String(i));
      if (!desc || !('value' in desc)) return abort('INVALID_INPUT');
      out.push(desc.value);
    }
    return out;
  } catch {
    return abort('INVALID_INPUT');
  }
}

function canonicalPreparedRequestJson(request: EvmPreparedRequest): string {
  return JSON.stringify({
    v: 1,
    chainId: request.chainId,
    from: request.from,
    to: request.to,
    data: request.data,
    value: request.value,
    nonce: request.nonce,
    preparedAtBlock: request.preparedAtBlock,
  });
}

function parsePreparedRequest(text: string): EvmPreparedRequest {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return abort('INTEGRITY_FAILURE');
  }
  const obj = safePlainObject(raw, 'INTEGRITY_FAILURE');
  const keys = ['chainId', 'from', 'to', 'data', 'value', 'nonce', 'preparedAtBlock'] as const;
  if (ownData(obj, 'v', 'INTEGRITY_FAILURE') !== 1 || Reflect.ownKeys(obj).length !== 8) {
    return abort('INTEGRITY_FAILURE');
  }
  for (const key of keys) {
    if (typeof ownData(obj, key, 'INTEGRITY_FAILURE') !== 'string') return abort('INTEGRITY_FAILURE');
  }
  const req: EvmPreparedRequest = Object.freeze({
    v: 1,
    chainId: obj.chainId as string,
    from: obj.from as string,
    to: obj.to as string,
    data: obj.data as string,
    value: obj.value as string,
    nonce: obj.nonce as string,
    preparedAtBlock: obj.preparedAtBlock as string,
  });
  if (
    !isUint256Decimal(req.chainId) ||
    !ADDRESS.test(req.from) ||
    !ADDRESS.test(req.to) ||
    req.data.length > MAX_DATA_HEX_LENGTH ||
    !DATA.test(req.data) ||
    !isUint256Decimal(req.value) ||
    !isUint256Decimal(req.nonce) ||
    !isUint256Decimal(req.preparedAtBlock) ||
    canonicalPreparedRequestJson(req) !== text
  ) {
    return abort('INTEGRITY_FAILURE');
  }
  return req;
}

function parsePolicy(raw: unknown): EvmFinalityPolicy {
  const obj = safePlainObject(raw);
  const fin = safePlainObject(ownData(obj, 'finality'));
  if (ownData(fin, 'kind') !== 'evm-finalized-tag') return abort('INVALID_INPUT');
  const confirmations = ownData(obj, 'confirmations');
  const dropAfterBlocks = ownData(obj, 'dropAfterBlocks');
  if (
    typeof confirmations !== 'number' || !Number.isSafeInteger(confirmations) || confirmations < 1 || confirmations > 10_000 ||
    typeof dropAfterBlocks !== 'number' || !Number.isSafeInteger(dropAfterBlocks) || dropAfterBlocks < 1 || dropAfterBlocks > 1_000_000
  ) {
    return abort('INVALID_INPUT');
  }
  return Object.freeze({
    finality: Object.freeze({ kind: 'evm-finalized-tag' as const }),
    confirmations,
    dropAfterBlocks,
  });
}

function parseHeader(raw: unknown): BlockHeaderSnapshot {
  const obj = safePlainObject(raw);
  const number = ownData(obj, 'number');
  const hash = ownData(obj, 'hash');
  if (!isUint256Decimal(number) || typeof hash !== 'string' || hash.length !== 66 || !HASH.test(hash)) {
    return abort('INVALID_INPUT');
  }
  const optParent = optionalOwnData(obj, 'parentHash');
  if (optParent.present && optParent.value !== undefined) {
    if (typeof optParent.value !== 'string' || optParent.value.length !== 66 || !HASH.test(optParent.value)) {
      return abort('INVALID_INPUT');
    }
    return Object.freeze({ number, hash, parentHash: optParent.value });
  }
  return Object.freeze({ number, hash });
}

function parseTransactionView(raw: unknown): EvmTransactionView {
  const obj = safePlainObject(raw);
  const hash = ownData(obj, 'hash');
  const from = ownData(obj, 'from');
  const to = ownData(obj, 'to');
  const nonce = ownData(obj, 'nonce');
  const input = ownData(obj, 'input');
  const value = ownData(obj, 'value');
  const blockNumber = ownData(obj, 'blockNumber');
  if (
    typeof hash !== 'string' || hash.length !== 66 || !HASH.test(hash) ||
    typeof from !== 'string' || from.length !== 42 || !ADDRESS.test(lower(from)) ||
    (to !== null && (typeof to !== 'string' || to.length !== 42 || !ADDRESS.test(lower(to)))) ||
    !isUint256Decimal(nonce) ||
    typeof input !== 'string' || input.length > MAX_DATA_HEX_LENGTH || !DATA.test(lower(input)) ||
    !isUint256Decimal(value) ||
    (blockNumber !== null && !isUint256Decimal(blockNumber))
  ) {
    return abort('INVALID_INPUT');
  }
  const optBlockHash = optionalOwnData(obj, 'blockHash');
  const optTxIndex = optionalOwnData(obj, 'transactionIndex');
  if (optBlockHash.present) {
    if (blockNumber === null) {
      if (optBlockHash.value !== null) return abort('INVALID_INPUT');
    } else if (typeof optBlockHash.value !== 'string' || optBlockHash.value.length !== 66 || !HASH.test(lower(optBlockHash.value))) {
      return abort('INVALID_INPUT');
    }
  }
  if (optTxIndex.present) {
    if (blockNumber === null) {
      if (optTxIndex.value !== null) return abort('INVALID_INPUT');
    } else if (!isUint256Decimal(optTxIndex.value)) {
      return abort('INVALID_INPUT');
    }
  }
  return Object.freeze({
    hash,
    from: lower(from),
    to: to === null ? null : lower(to),
    nonce,
    input: lower(input),
    value,
    blockNumber,
    ...(optBlockHash.present ? { blockHash: optBlockHash.value === null ? null : lower(optBlockHash.value as string) } : {}),
    ...(optTxIndex.present ? { transactionIndex: optTxIndex.value as string | null } : {}),
  });
}

function parseReceiptView(raw: unknown): EvmReceiptView {
  const obj = safePlainObject(raw);
  const transactionHash = ownData(obj, 'transactionHash');
  const blockNumber = ownData(obj, 'blockNumber');
  const blockHash = ownData(obj, 'blockHash');
  const status = ownData(obj, 'status');
  if (
    typeof transactionHash !== 'string' || transactionHash.length !== 66 || !HASH.test(transactionHash) ||
    !isUint256Decimal(blockNumber) ||
    typeof blockHash !== 'string' || blockHash.length !== 66 || !HASH.test(blockHash) ||
    (status !== 'success' && status !== 'reverted')
  ) {
    return abort('INVALID_INPUT');
  }
  const optTxIndex = optionalOwnData(obj, 'transactionIndex');
  const optFrom = optionalOwnData(obj, 'from');
  const optTo = optionalOwnData(obj, 'to');
  if (optTxIndex.present && !isUint256Decimal(optTxIndex.value)) return abort('INVALID_INPUT');
  if (optFrom.present && (typeof optFrom.value !== 'string' || optFrom.value.length !== 42 || !ADDRESS.test(lower(optFrom.value)))) {
    return abort('INVALID_INPUT');
  }
  if (optTo.present && optTo.value !== null && (typeof optTo.value !== 'string' || optTo.value.length !== 42 || !ADDRESS.test(lower(optTo.value)))) {
    return abort('INVALID_INPUT');
  }
  return Object.freeze({
    transactionHash,
    blockNumber,
    blockHash,
    status,
    ...(optTxIndex.present ? { transactionIndex: optTxIndex.value as string } : {}),
    ...(optFrom.present ? { from: lower(optFrom.value as string) } : {}),
    ...(optTo.present ? { to: optTo.value === null ? null : lower(optTo.value as string) } : {}),
  });
}

interface ParsedObservation {
  readonly observationId: string;
  readonly observedAt: number;
  readonly chainId: string;
  readonly latestHead: BlockHeaderSnapshot;
  readonly finalizedHead: BlockHeaderSnapshot | null;
  readonly blockHeaders: readonly BlockHeaderSnapshot[];
  readonly canonicalBlockHashes: ReadonlyMap<string, string | null>;
  readonly accountLatestNonce: string;
  readonly accountPendingNonce: string | null;
  readonly transaction: EvmTransactionView | null;
  readonly receipt: EvmReceiptView | null;
  readonly nonceOccupant: NonceOccupantEvidence | null;
  readonly escrowObservation: ChainObservation | null;
  readonly finalizedEscrowState: EscrowState | null;
  readonly walletRejectedAfterSendMark: boolean;
  readonly executionInterrupted: boolean;
}

function parseObservation(raw: unknown): ParsedObservation {
  const obj = safePlainObject(raw);
  const observationId = ownData(obj, 'observationId');
  if (typeof observationId !== 'string' || observationId.length === 0 || observationId.length > 128) {
    return abort('INVALID_INPUT');
  }
  const observedAt = ownData(obj, 'observedAt');
  if (!isSafeCounter(observedAt)) return abort('INVALID_INPUT');
  const chainId = ownData(obj, 'chainId');
  if (!isUint256Decimal(chainId)) return abort('INVALID_INPUT');
  const latestHead = parseHeader(ownData(obj, 'latestHead'));
  const rawFinalized = ownData(obj, 'finalizedHead');
  const finalizedHead = rawFinalized === null ? null : parseHeader(rawFinalized);

  const optHeaders = optionalOwnData(obj, 'blockHeaders');
  const blockHeaders: BlockHeaderSnapshot[] = [];
  if (optHeaders.present && optHeaders.value !== undefined) {
    for (const h of safeArray(optHeaders.value, MAX_HEADERS_PER_OBSERVATION)) {
      blockHeaders.push(parseHeader(h));
    }
  }

  const canonicalBlockHashes = new Map<string, string | null>();
  const optMap = optionalOwnData(obj, 'canonicalBlockHashes');
  if (optMap.present && optMap.value !== undefined) {
    const mapObj = safePlainObject(optMap.value);
    const keys = Reflect.ownKeys(mapObj);
    if (keys.length > MAX_CANONICAL_HASH_ENTRIES) return abort('LIMIT_EXCEEDED');
    for (const key of keys) {
      if (typeof key !== 'string' || !isUint256Decimal(key)) return abort('INVALID_INPUT');
      const val = ownData(mapObj, key);
      if (val !== null && (typeof val !== 'string' || val.length !== 66 || !HASH.test(val))) {
        return abort('INVALID_INPUT');
      }
      canonicalBlockHashes.set(key, val);
    }
  }

  const accountLatestNonce = ownData(obj, 'accountLatestNonce');
  if (!isUint256Decimal(accountLatestNonce)) return abort('INVALID_INPUT');

  const optPendingNonce = optionalOwnData(obj, 'accountPendingNonce');
  let accountPendingNonce: string | null = null;
  if (optPendingNonce.present && optPendingNonce.value !== undefined && optPendingNonce.value !== null) {
    if (!isUint256Decimal(optPendingNonce.value)) return abort('INVALID_INPUT');
    accountPendingNonce = optPendingNonce.value;
  }

  const optTx = optionalOwnData(obj, 'transaction');
  const transaction = optTx.present && optTx.value !== undefined && optTx.value !== null ? parseTransactionView(optTx.value) : null;
  const optReceipt = optionalOwnData(obj, 'receipt');
  const receipt = optReceipt.present && optReceipt.value !== undefined && optReceipt.value !== null ? parseReceiptView(optReceipt.value) : null;

  const optOccupant = optionalOwnData(obj, 'nonceOccupant');
  let nonceOccupant: NonceOccupantEvidence | null = null;
  if (optOccupant.present && optOccupant.value !== undefined && optOccupant.value !== null) {
    const occObj = safePlainObject(optOccupant.value);
    nonceOccupant = Object.freeze({
      transaction: parseTransactionView(ownData(occObj, 'transaction')),
      receipt: parseReceiptView(ownData(occObj, 'receipt')),
    });
  }

  const optEscrowObs = optionalOwnData(obj, 'escrowObservation');
  let escrowObservation: ChainObservation | null = null;
  if (optEscrowObs.present && optEscrowObs.value !== undefined && optEscrowObs.value !== null) {
    try {
      escrowObservation = parseChainObservation(optEscrowObs.value);
    } catch {
      return abort('INVALID_INPUT');
    }
  }

  const optFinEscrow = optionalOwnData(obj, 'finalizedEscrowState');
  let finalizedEscrowState: EscrowState | null = null;
  if (optFinEscrow.present && optFinEscrow.value !== undefined && optFinEscrow.value !== null) {
    if (typeof optFinEscrow.value !== 'string' || !ESCROW_STATES.includes(optFinEscrow.value as EscrowState)) {
      return abort('INVALID_INPUT');
    }
    finalizedEscrowState = optFinEscrow.value as EscrowState;
  }

  const optWalletRej = optionalOwnData(obj, 'walletRejectedAfterSendMark');
  if (optWalletRej.present && optWalletRej.value !== undefined && typeof optWalletRej.value !== 'boolean') {
    return abort('INVALID_INPUT');
  }
  const optInterrupted = optionalOwnData(obj, 'executionInterrupted');
  if (optInterrupted.present && optInterrupted.value !== undefined && typeof optInterrupted.value !== 'boolean') {
    return abort('INVALID_INPUT');
  }

  return Object.freeze({
    observationId,
    observedAt,
    chainId,
    latestHead,
    finalizedHead,
    blockHeaders: Object.freeze(blockHeaders),
    canonicalBlockHashes,
    accountLatestNonce,
    accountPendingNonce,
    transaction,
    receipt,
    nonceOccupant,
    escrowObservation,
    finalizedEscrowState,
    walletRejectedAfterSendMark: optWalletRej.value === true,
    executionInterrupted: optInterrupted.value === true,
  });
}

function escrowMonotonicityBroken(earlierState: EscrowState, laterState: EscrowState): boolean {
  if ((earlierState === 'released' || earlierState === 'refunded') && earlierState !== laterState) return true;
  if (earlierState === 'funded' && laterState === 'absent') return true;
  return false;
}

function txReceiptInconsistent(tx: EvmTransactionView, receipt: EvmReceiptView): boolean {
  if (tx.hash !== receipt.transactionHash) return true;
  if (tx.blockNumber === null || tx.blockNumber !== receipt.blockNumber) return true;
  if (tx.blockHash !== undefined && tx.blockHash !== receipt.blockHash) return true;
  if (tx.transactionIndex !== undefined && receipt.transactionIndex !== undefined && tx.transactionIndex !== receipt.transactionIndex) return true;
  if (receipt.from !== undefined && receipt.from !== tx.from) return true;
  if (receipt.to !== undefined && receipt.to !== tx.to) return true;
  return false;
}

/**
 * Pure, deterministic reconciliation analyzer evaluating single or multiple RPC/block/receipt/pool
 * observations across time and restarts. Never recommends automatic resubmission.
 */
export function analyzeReconciliation(input: ReconciliationAnalysisInput): ReconciliationAnalysisResult {
  const operationId = createOperationId();
  try {
    const obj = safePlainObject(input);
    let intent: Intent;
    try {
      intent = parseIntent(ownData(obj, 'intent'));
    } catch {
      return abort('INVALID_INPUT');
    }
    if (intent.binding.chain !== 'evm' || intent.submission.chain !== 'evm' || intent.submission.nonce === null) {
      return abort('UNSUPPORTED_PROVIDER');
    }
    const request = parsePreparedRequest(intent.preparedRequest);
    if (request.from !== lower(intent.account) || request.nonce !== intent.submission.nonce) {
      return abort('INTEGRITY_FAILURE');
    }
    const policy = parsePolicy(ownData(obj, 'policy'));
    const rawObservations = safeArray(ownData(obj, 'observations'), MAX_OBSERVATIONS);
    if (rawObservations.length === 0) return abort('INVALID_INPUT');
    const observations = rawObservations.map(parseObservation);

    const optMode = optionalOwnData(obj, 'mode');
    const mode = optMode.present && optMode.value !== undefined ? optMode.value : 'sequential';
    if (mode !== 'sequential' && mode !== 'multi-rpc') return abort('INVALID_INPUT');

    const optPrior = optionalOwnData(obj, 'priorAnchor');
    let priorAnchor: { readonly number: string; readonly hash: string; readonly finalized: boolean } | null = null;
    if (optPrior.present && optPrior.value !== undefined && optPrior.value !== null) {
      const pObj = safePlainObject(optPrior.value);
      const pNum = ownData(pObj, 'number');
      const pHash = ownData(pObj, 'hash');
      const pFin = optionalOwnData(pObj, 'finalized');
      if (
        !isUint256Decimal(pNum) ||
        typeof pHash !== 'string' || pHash.length !== 66 || !HASH.test(pHash) ||
        (pFin.present && pFin.value !== undefined && typeof pFin.value !== 'boolean')
      ) {
        return abort('INVALID_INPUT');
      }
      priorAnchor = Object.freeze({ number: pNum, hash: pHash, finalized: pFin.value === true });
    }

    const anomalies: ReconciliationAnomaly[] = [];
    const seenAnomalyKeys = new Set<string>();
    const addAnomaly = (
      category: AnomalyCategory,
      code: AnomalyCode,
      severity: 'high' | 'critical',
      observationId: string,
      blockNumber: string | null,
    ): void => {
      const key = `${category}|${code}|${observationId}|${blockNumber ?? ''}`;
      if (seenAnomalyKeys.has(key)) return;
      seenAnomalyKeys.add(key);
      anomalies.push(Object.freeze({ category, code, severity, observationId, blockNumber }));
    };

    const intentNonce = BigInt(request.nonce);
    const intentHash = intent.submission.hash;
    const effects = EFFECTS[intent.action];
    const legacyPossiblySent = intent.version === 1;
    const originalSendMarkedAt = intent.version === 2 ? intent.sendMarkedAt : null;

    // Track known block hashes across observations to detect both RPC conflicts and reorgs.
    interface ObservedBlockRecord {
      readonly hash: string;
      readonly observationId: string;
      readonly observedAt: number;
      readonly finalized: boolean;
    }
    const crossObsBlocks = new Map<string, ObservedBlockRecord>();
    if (priorAnchor !== null) {
      crossObsBlocks.set(priorAnchor.number, {
        hash: priorAnchor.hash,
        observationId: 'prior-session',
        observedAt: -1,
        finalized: priorAnchor.finalized,
      });
    }

    let previousObs: ParsedObservation | null = null;
    let sawCanonicalReceiptEarlier = false;
    let sawPriorEscrowObservation: ChainObservation | null = null;
    let f1HoldActive = false;

    for (const obs of observations) {
      const latestNumber = BigInt(obs.latestHead.number);
      const finalizedNumber = obs.finalizedHead === null ? -1n : BigInt(obs.finalizedHead.number);

      // 1. Chain identity agreement.
      if (obs.chainId !== request.chainId) {
        addAnomaly('rpc-contradiction', 'chain-id-mismatch', 'critical', obs.observationId, obs.latestHead.number);
      }

      // 2. Finalized head cannot exceed latest head.
      if (finalizedNumber > latestNumber) {
        addAnomaly('rpc-contradiction', 'finalized-ahead-of-latest', 'critical', obs.observationId, obs.finalizedHead!.number);
      }

      // 3. Within-observation block-hash consistency map.
      const localBlocks = new Map<string, string>();
      const registerLocalBlock = (height: string, hash: string, isFinalized: boolean): void => {
        const existingLocal = localBlocks.get(height);
        if (existingLocal !== undefined && existingLocal !== hash) {
          addAnomaly('rpc-contradiction', 'same-height-block-hash-conflict', 'critical', obs.observationId, height);
        } else {
          localBlocks.set(height, hash);
        }

        const existingCross = crossObsBlocks.get(height);
        if (existingCross !== undefined && existingCross.hash !== hash) {
          if (mode === 'multi-rpc' || (existingCross.observationId !== obs.observationId && existingCross.observedAt === obs.observedAt)) {
            addAnomaly('rpc-contradiction', 'same-height-block-hash-conflict', 'critical', obs.observationId, height);
          } else {
            addAnomaly('chain-reorg', 'canonical-block-hash-changed', existingCross.finalized || isFinalized ? 'critical' : 'high', obs.observationId, height);
            if (existingCross.finalized || isFinalized) {
              addAnomaly('rpc-contradiction', 'same-height-block-hash-conflict', 'critical', obs.observationId, height);
            }
          }
        } else if (existingCross === undefined) {
          crossObsBlocks.set(height, { hash, observationId: obs.observationId, observedAt: obs.observedAt, finalized: isFinalized });
        }
      };

      registerLocalBlock(obs.latestHead.number, obs.latestHead.hash, finalizedNumber >= latestNumber);
      if (obs.finalizedHead !== null) {
        registerLocalBlock(obs.finalizedHead.number, obs.finalizedHead.hash, true);
      }

      // Check canonicalBlockHashes map entries against local & cross-observation blocks.
      for (const [height, hash] of obs.canonicalBlockHashes.entries()) {
        if (hash === null) {
          const priorLocal = localBlocks.get(height);
          const priorCross = crossObsBlocks.get(height);
          if (priorLocal !== undefined) {
            addAnomaly('rpc-contradiction', 'same-height-block-hash-conflict', 'critical', obs.observationId, height);
          } else if (priorCross !== undefined) {
            addAnomaly('chain-reorg', 'canonical-block-hash-changed', priorCross.finalized ? 'critical' : 'high', obs.observationId, height);
          }
        } else {
          registerLocalBlock(height, hash, finalizedNumber >= BigInt(height));
        }
      }

      // Check blockHeaders array for same-height conflicts and parentHash chain breaks.
      const headersByHeight = new Map<bigint, BlockHeaderSnapshot>();
      for (const header of obs.blockHeaders) {
        const hNum = BigInt(header.number);
        registerLocalBlock(header.number, header.hash, finalizedNumber >= hNum);
        if (header.parentHash !== undefined && header.parentHash === header.hash) {
          addAnomaly('chain-reorg', 'parent-hash-chain-break', 'critical', obs.observationId, header.number);
        }
        headersByHeight.set(hNum, header);
      }
      // Include latestHead / finalizedHead in parent-hash linkage map if they carry parentHash.
      if (!headersByHeight.has(latestNumber) || obs.latestHead.parentHash !== undefined) {
        headersByHeight.set(latestNumber, obs.latestHead);
      }
      if (obs.finalizedHead !== null && (!headersByHeight.has(finalizedNumber) || obs.finalizedHead.parentHash !== undefined)) {
        headersByHeight.set(finalizedNumber, obs.finalizedHead);
      }
      for (const [hNum, header] of headersByHeight.entries()) {
        if (header.parentHash === undefined || hNum === 0n) continue;
        const parentHeight = (hNum - 1n).toString();
        const parentHeader = headersByHeight.get(hNum - 1n);
        const expectedParentHash = parentHeader?.hash ?? localBlocks.get(parentHeight);
        if (expectedParentHash !== undefined && header.parentHash !== expectedParentHash) {
          addAnomaly('chain-reorg', 'parent-hash-chain-break', 'critical', obs.observationId, header.number);
        }
      }

      // 4. Sequential head regression check.
      if (mode === 'sequential' && previousObs !== null) {
        if (latestNumber < BigInt(previousObs.latestHead.number)) {
          addAnomaly('chain-reorg', 'head-height-regression', 'high', obs.observationId, obs.latestHead.number);
        }
        if (obs.finalizedHead !== null && previousObs.finalizedHead !== null && finalizedNumber < BigInt(previousObs.finalizedHead.number)) {
          addAnomaly('chain-reorg', 'head-height-regression', 'critical', obs.observationId, obs.finalizedHead.number);
          addAnomaly('rpc-contradiction', 'finalized-ahead-of-latest', 'critical', obs.observationId, obs.finalizedHead.number);
        }
      }

      // 5. Pending nonce vs latest nonce consistency.
      const obsLatestNonce = BigInt(obs.accountLatestNonce);
      if (obs.accountPendingNonce !== null && BigInt(obs.accountPendingNonce) < obsLatestNonce) {
        addAnomaly('rpc-contradiction', 'pool-vs-finalized-nonce-conflict', 'critical', obs.observationId, obs.latestHead.number);
      }

      // 6. Transaction & receipt consistency checks.
      if (obs.receipt !== null && obs.transaction === null) {
        addAnomaly('rpc-contradiction', 'receipt-tx-mismatch', 'critical', obs.observationId, obs.receipt.blockNumber);
      } else if (obs.transaction !== null && obs.receipt === null && obs.transaction.blockNumber !== null) {
        addAnomaly('rpc-contradiction', 'receipt-tx-mismatch', 'critical', obs.observationId, obs.transaction.blockNumber);
      }

      if (obs.transaction !== null) {
        // Pool says pending while nonce already advanced on a finalized block (or finalized occupant exists).
        const finalizedConsumed =
          (obs.finalizedHead !== null && obsLatestNonce > intentNonce && finalizedNumber >= BigInt(request.preparedAtBlock)) ||
          (obs.nonceOccupant !== null && obs.finalizedHead !== null && BigInt(obs.nonceOccupant.receipt.blockNumber) <= finalizedNumber);
        if (obs.transaction.blockNumber === null && finalizedConsumed) {
          addAnomaly('rpc-contradiction', 'pool-vs-finalized-nonce-conflict', 'critical', obs.observationId, obs.latestHead.number);
        }
        if (intentHash !== null && obs.transaction.hash === intentHash) {
          if (
            obs.transaction.from !== request.from ||
            obs.transaction.to !== request.to ||
            obs.transaction.nonce !== request.nonce ||
            obs.transaction.input !== request.data ||
            obs.transaction.value !== request.value
          ) {
            addAnomaly('rpc-contradiction', 'receipt-tx-mismatch', 'critical', obs.observationId, obs.transaction.blockNumber);
          }
        }
      }

      let obsHasCanonicalReceipt = false;
      if (obs.receipt !== null) {
        const rBlockNum = BigInt(obs.receipt.blockNumber);
        if (rBlockNum > latestNumber) {
          addAnomaly('chain-reorg', 'moving-tip-receipt-ahead-of-head', 'high', obs.observationId, obs.receipt.blockNumber);
        }
        if (obs.transaction !== null && txReceiptInconsistent(obs.transaction, obs.receipt)) {
          addAnomaly('rpc-contradiction', 'receipt-tx-mismatch', 'critical', obs.observationId, obs.receipt.blockNumber);
        }
        if (intentHash !== null && obs.receipt.transactionHash !== intentHash) {
          addAnomaly('rpc-contradiction', 'receipt-tx-mismatch', 'critical', obs.observationId, obs.receipt.blockNumber);
        }
        if (obs.canonicalBlockHashes.has(obs.receipt.blockNumber)) {
          const canonicalAtReceipt = obs.canonicalBlockHashes.get(obs.receipt.blockNumber);
          if (canonicalAtReceipt !== obs.receipt.blockHash) {
            addAnomaly('chain-reorg', 'canonical-block-hash-changed', 'high', obs.observationId, obs.receipt.blockNumber);
          } else {
            obsHasCanonicalReceipt = rBlockNum <= latestNumber;
          }
        } else {
          registerLocalBlock(obs.receipt.blockNumber, obs.receipt.blockHash, finalizedNumber >= rBlockNum);
          obsHasCanonicalReceipt = rBlockNum <= latestNumber;
        }
        if (obsHasCanonicalReceipt && obsLatestNonce <= intentNonce) {
          addAnomaly('rpc-contradiction', 'nonce-behind-mined-receipt', 'critical', obs.observationId, obs.receipt.blockNumber);
        }
      }

      if (obsHasCanonicalReceipt) {
        sawCanonicalReceiptEarlier = true;
      } else if (sawCanonicalReceiptEarlier && mode === 'sequential') {
        addAnomaly('chain-reorg', 'previously-latched-inclusion-disappeared', 'high', obs.observationId, obs.latestHead.number);
      }

      // 7. Nonce occupant verification checks.
      if (obs.nonceOccupant !== null) {
        const occTx = obs.nonceOccupant.transaction;
        const occRc = obs.nonceOccupant.receipt;
        if (txReceiptInconsistent(occTx, occRc) || occTx.from !== request.from || occTx.nonce !== request.nonce) {
          addAnomaly('rpc-contradiction', 'receipt-tx-mismatch', 'critical', obs.observationId, occRc.blockNumber);
        }
        const occBlock = BigInt(occRc.blockNumber);
        if (occBlock > latestNumber) {
          addAnomaly('chain-reorg', 'moving-tip-receipt-ahead-of-head', 'high', obs.observationId, occRc.blockNumber);
        }
        if (obs.canonicalBlockHashes.has(occRc.blockNumber) && obs.canonicalBlockHashes.get(occRc.blockNumber) !== occRc.blockHash) {
          addAnomaly('chain-reorg', 'canonical-block-hash-changed', 'high', obs.observationId, occRc.blockNumber);
        } else if (occBlock <= latestNumber && obsLatestNonce <= intentNonce) {
          addAnomaly('rpc-contradiction', 'nonce-behind-mined-receipt', 'critical', obs.observationId, occRc.blockNumber);
        }
      }

      // 8. Escrow observation & F1 hold checks.
      if (obs.escrowObservation !== null) {
        if (!sameBinding(obs.escrowObservation.binding, intent.binding)) {
          addAnomaly('rpc-contradiction', 'escrow-binding-mismatch', 'critical', obs.observationId, obs.escrowObservation.anchor.height);
        } else {
          const anchorHeight = BigInt(obs.escrowObservation.anchor.height);
          if (anchorHeight > latestNumber) {
            addAnomaly('chain-reorg', 'moving-tip-receipt-ahead-of-head', 'high', obs.observationId, obs.escrowObservation.anchor.height);
          }
          if (HASH.test(obs.escrowObservation.anchor.hash)) {
            registerLocalBlock(obs.escrowObservation.anchor.height, obs.escrowObservation.anchor.hash, finalizedNumber >= anchorHeight);
          }
          if (sawPriorEscrowObservation !== null && mode === 'sequential') {
            const prevH = BigInt(sawPriorEscrowObservation.anchor.height);
            if (anchorHeight > prevH && escrowMonotonicityBroken(sawPriorEscrowObservation.state, obs.escrowObservation.state)) {
              addAnomaly('rpc-contradiction', 'escrow-monotonicity-contradiction', 'critical', obs.observationId, obs.escrowObservation.anchor.height);
            }
            if (anchorHeight === prevH && sawPriorEscrowObservation.state !== obs.escrowObservation.state) {
              addAnomaly('rpc-contradiction', 'escrow-monotonicity-contradiction', 'critical', obs.observationId, obs.escrowObservation.anchor.height);
            }
          }
          sawPriorEscrowObservation = obs.escrowObservation;
        }
      }

      if (obs.finalizedEscrowState !== null && obs.escrowObservation !== null && sameBinding(obs.escrowObservation.binding, intent.binding)) {
        const obsH = BigInt(obs.escrowObservation.anchor.height);
        if (obsH === finalizedNumber && obs.escrowObservation.state !== obs.finalizedEscrowState) {
          addAnomaly('rpc-contradiction', 'escrow-monotonicity-contradiction', 'critical', obs.observationId, obs.escrowObservation.anchor.height);
        } else if (obsH > finalizedNumber && escrowMonotonicityBroken(obs.finalizedEscrowState, obs.escrowObservation.state)) {
          addAnomaly('rpc-contradiction', 'escrow-monotonicity-contradiction', 'critical', obs.observationId, obs.escrowObservation.anchor.height);
        } else if (obsH < finalizedNumber && escrowMonotonicityBroken(obs.escrowObservation.state, obs.finalizedEscrowState)) {
          addAnomaly('rpc-contradiction', 'escrow-monotonicity-contradiction', 'critical', obs.observationId, obs.escrowObservation.anchor.height);
        }
      }

      // Receipt success vs escrow contradiction (only compare escrow at heights >= receipt block).
      if (obsHasCanonicalReceipt && obs.receipt !== null && obs.receipt.status === 'success' && effects !== null) {
        const rBlock = BigInt(obs.receipt.blockNumber);
        if (obs.finalizedEscrowState !== null && finalizedNumber >= rBlock && !effects.includes(obs.finalizedEscrowState)) {
          addAnomaly('rpc-contradiction', 'receipt-escrow-contradiction', 'critical', obs.observationId, obs.receipt.blockNumber);
        }
        if (
          obs.escrowObservation !== null &&
          sameBinding(obs.escrowObservation.binding, intent.binding) &&
          BigInt(obs.escrowObservation.anchor.height) >= rBlock &&
          !effects.includes(obs.escrowObservation.state)
        ) {
          addAnomaly('rpc-contradiction', 'receipt-escrow-contradiction', 'critical', obs.observationId, obs.receipt.blockNumber);
        }
      }

      // F1 hold: receiptless submission with visible or finalized economic effect!
      if (effects !== null && obs.receipt === null) {
        const finalizedEffectVisible =
          (obs.finalizedEscrowState !== null && effects.includes(obs.finalizedEscrowState)) ||
          (obs.escrowObservation !== null &&
            sameBinding(obs.escrowObservation.binding, intent.binding) &&
            obs.escrowObservation.finality === 'finalized' &&
            effects.includes(obs.escrowObservation.state));
        const provisionalEffectVisible =
          obs.escrowObservation !== null &&
          sameBinding(obs.escrowObservation.binding, intent.binding) &&
          effects.includes(obs.escrowObservation.state);

        // Only a verified same-effect finalized nonceOccupant can explain the effect without the original hash's receipt.
        const occupantExplainsEffect =
          obs.nonceOccupant !== null &&
          obs.finalizedHead !== null &&
          !txReceiptInconsistent(obs.nonceOccupant.transaction, obs.nonceOccupant.receipt) &&
          obs.nonceOccupant.receipt.status === 'success' &&
          obs.nonceOccupant.transaction.from === request.from &&
          obs.nonceOccupant.transaction.to === request.to &&
          obs.nonceOccupant.transaction.nonce === request.nonce &&
          obs.nonceOccupant.transaction.input === request.data &&
          obs.nonceOccupant.transaction.value === request.value &&
          BigInt(obs.nonceOccupant.receipt.blockNumber) <= finalizedNumber;

        if (!occupantExplainsEffect && (finalizedEffectVisible || provisionalEffectVisible)) {
          f1HoldActive = true;
          if (obs.nonceOccupant === null && finalizedEffectVisible && (intentHash !== null || obsLatestNonce <= intentNonce)) {
            addAnomaly(
              'rpc-contradiction',
              'finalized-escrow-contradicts-receiptless-submission',
              'critical',
              obs.observationId,
              obs.finalizedHead?.number ?? obs.latestHead.number,
            );
          }
        }
      }

      previousObs = obs;
    }

    // Evaluate final classification from latest observation + accumulated anomalies.
    const latest = observations[observations.length - 1]!;
    const latestNumber = BigInt(latest.latestHead.number);
    const finalizedNumber = latest.finalizedHead === null ? -1n : BigInt(latest.finalizedHead.number);
    const latestNonce = BigInt(latest.accountLatestNonce);
    const dropWindowElapsed = latestNumber >= BigInt(request.preparedAtBlock) + BigInt(policy.dropAfterBlocks);
    const nonceUnconsumed = latestNonce <= intentNonce;
    const poolClear = latest.transaction === null && latest.accountPendingNonce !== null && BigInt(latest.accountPendingNonce) <= intentNonce;

    // Check previously latched intent whose inclusion disappeared in the latest observation.
    const latestReceiptCanonical =
      latest.receipt !== null &&
      latest.transaction !== null &&
      !txReceiptInconsistent(latest.transaction, latest.receipt) &&
      BigInt(latest.receipt.blockNumber) <= latestNumber &&
      (!latest.canonicalBlockHashes.has(latest.receipt.blockNumber) ||
        latest.canonicalBlockHashes.get(latest.receipt.blockNumber) === latest.receipt.blockHash);

    if (LATCHED_STATES.includes(intent.state) && !latestReceiptCanonical && (intentHash !== null || nonceUnconsumed)) {
      addAnomaly('chain-reorg', 'previously-latched-inclusion-disappeared', 'high', latest.observationId, latest.latestHead.number);
    }

    const contradictions = Object.freeze(anomalies.filter(a => a.category === 'rpc-contradiction'));
    const reorgs = Object.freeze(anomalies.filter(a => a.category === 'chain-reorg'));
    const hasRpcContradiction = contradictions.length > 0;
    const hasReorg = reorgs.length > 0;
    const mustUnlatch = (hasReorg || hasRpcContradiction) && LATCHED_STATES.includes(intent.state);
    const effectiveEscrowState: EscrowState | null =
      latest.finalizedEscrowState ?? (latest.escrowObservation && sameBinding(latest.escrowObservation.binding, intent.binding) ? latest.escrowObservation.state : null);

    // Check finalized nonce occupant (proven cancellation or proven same-effect replacement).
    let provenOccupantKind: 'cancellation' | 'replacement' | null = null;
    let provenNonceConsumedByHash: string | null = null;
    if (!hasRpcContradiction && !hasReorg && latest.nonceOccupant !== null && latest.finalizedHead !== null) {
      const occTx = latest.nonceOccupant.transaction;
      const occRc = latest.nonceOccupant.receipt;
      const occBlock = BigInt(occRc.blockNumber);
      const occConfirmations = latestNumber - occBlock + 1n;
      const occCanonical =
        !latest.canonicalBlockHashes.has(occRc.blockNumber) ||
        latest.canonicalBlockHashes.get(occRc.blockNumber) === occRc.blockHash;
      const validFinalizedOccupant =
        occTx.hash !== intentHash &&
        occTx.from === request.from &&
        occTx.nonce === request.nonce &&
        occCanonical &&
        occBlock > BigInt(request.preparedAtBlock) &&
        occBlock <= finalizedNumber &&
        occConfirmations >= BigInt(policy.confirmations) &&
        latestNonce > intentNonce;
      if (validFinalizedOccupant) {
        provenNonceConsumedByHash = occTx.hash;
        const exactMatch =
          occTx.to === request.to &&
          occTx.input === request.data &&
          occTx.value === request.value &&
          occRc.status === 'success';
        provenOccupantKind = exactMatch ? 'replacement' : 'cancellation';
      }
    }

    const anyWalletRejected = observations.some(o => o.walletRejectedAfterSendMark);
    const anyInterrupted = observations.some(o => o.executionInterrupted);

    let classification: ReconciliationClassification;
    let recommendedAction: SafeUserRecoveryAction;

    if (hasRpcContradiction) {
      classification = 'rpc-contradiction';
      recommendedAction = f1HoldActive ? 'hold-do-not-resubmit-escrow-effect-visible' : 'switch-rpc-and-reconcile';
    } else if (hasReorg) {
      classification = 'reorg-detected';
      recommendedAction = 'reconcile-with-independent-rpc';
    } else if (latestReceiptCanonical && latest.receipt !== null) {
      const rBlock = BigInt(latest.receipt.blockNumber);
      const deep = latestNumber - rBlock + 1n >= BigInt(policy.confirmations);
      if (latest.receipt.status === 'reverted') {
        if (deep && finalizedNumber >= rBlock) {
          classification = 'reverted';
          recommendedAction = 'verify-escrow-then-explicit-new-attempt';
        } else {
          classification = 'pending';
          recommendedAction = 'wait-for-finality';
        }
      } else if (finalizedNumber >= rBlock) {
        classification = 'finalized';
        recommendedAction = 'none-finalized';
      } else if (deep) {
        classification = 'confirmed';
        recommendedAction = 'wait-for-finality';
      } else {
        classification = 'pending';
        recommendedAction = 'wait-for-finality';
      }
    } else if (provenOccupantKind === 'replacement') {
      classification = 'proven-replacement';
      recommendedAction = 'none-finalized';
    } else if (provenOccupantKind === 'cancellation') {
      classification = 'proven-cancellation';
      recommendedAction = 'verify-escrow-then-explicit-new-attempt';
    } else if (f1HoldActive) {
      classification = 'uncertain-broadcast';
      recommendedAction = 'hold-do-not-resubmit-escrow-effect-visible';
    } else if (intentHash === null || anyWalletRejected || anyInterrupted) {
      classification = 'uncertain-broadcast';
      recommendedAction = intentHash === null
        ? 'inspect-wallet-and-supply-tx-hash'
        : 'reconcile-with-independent-rpc';
    } else if (dropWindowElapsed && nonceUnconsumed && poolClear) {
      classification = 'dropped-candidate';
      recommendedAction = 'verify-escrow-then-explicit-same-nonce-retry';
    } else if (!nonceUnconsumed) {
      // Nonce advanced without a proven finalized occupant or receipt: uncertain until proven!
      classification = 'uncertain-broadcast';
      recommendedAction = 'reconcile-with-independent-rpc';
    } else {
      classification = 'pending';
      recommendedAction = 'wait-for-finality';
    }

    const eligibleForExplicitSameNonceRetry =
      !hasRpcContradiction &&
      !hasReorg &&
      !f1HoldActive &&
      dropWindowElapsed &&
      nonceUnconsumed &&
      poolClear &&
      provenOccupantKind === null &&
      !latestReceiptCanonical;

    return {
      ok: true,
      value: Object.freeze({
        intentId: intent.intentId,
        classification,
        recommendedAction,
        mayAutoResubmit: false as const,
        sendMarkedAtPreserved: true as const,
        originalSendMarkedAt,
        legacyPossiblySent,
        f1HoldActive,
        hasRpcContradiction,
        hasReorg,
        mustUnlatch,
        dropWindowElapsed,
        nonceUnconsumed,
        eligibleForExplicitSameNonceRetry,
        provenNonceConsumedByHash,
        escrowState: effectiveEscrowState,
        latestObservedHead: Object.freeze({ number: latest.latestHead.number, hash: latest.latestHead.hash }),
        contradictions,
        reorgs,
        anomalies: Object.freeze(anomalies),
      }),
    };
  } catch (error) {
    const code: CoreErrorCode = error instanceof AnalysisAbort ? error.code : 'INVALID_INPUT';
    return Object.freeze({
      ok: false as const,
      error: createCoreError(code, { operationId, readOnly: true }),
      mayAutoResubmit: false as const,
      sendMarkedAtPreserved: true as const,
    });
  }
}

function parseCrossTabAttempt(raw: unknown): CrossTabWriteAttempt {
  const obj = safePlainObject(raw);
  const tabId = ownData(obj, 'tabId');
  const operation = ownData(obj, 'operation');
  const expectedRevision = ownData(obj, 'expectedRevision');
  const intentIdRaw = ownData(obj, 'intentId');
  if (
    typeof tabId !== 'string' || tabId.length === 0 || tabId.length > 128 ||
    (operation !== 'reserve' && operation !== 'markSending' && operation !== 'observe' && operation !== 'recover-cancel') ||
    !isSafeCounter(expectedRevision) || expectedRevision > MAX_REVISION
  ) {
    return abort('INVALID_INPUT');
  }
  let intentId: string;
  try {
    intentId = parseIntentId(intentIdRaw);
  } catch {
    return abort('INVALID_INPUT');
  }
  const optExpState = optionalOwnData(obj, 'expectedState');
  if (optExpState.present && optExpState.value !== undefined && (typeof optExpState.value !== 'string' || !Object.hasOwn(LIFECYCLE_TRANSITIONS, optExpState.value))) {
    return abort('INVALID_INPUT');
  }
  const optPropState = optionalOwnData(obj, 'proposedState');
  if (optPropState.present && optPropState.value !== undefined && (typeof optPropState.value !== 'string' || !Object.hasOwn(LIFECYCLE_TRANSITIONS, optPropState.value))) {
    return abort('INVALID_INPUT');
  }
  const optPropHash = optionalOwnData(obj, 'proposedHash');
  if (optPropHash.present && optPropHash.value !== undefined && optPropHash.value !== null && (typeof optPropHash.value !== 'string' || !HASH.test(optPropHash.value))) {
    return abort('INVALID_INPUT');
  }
  return Object.freeze({
    tabId,
    operation,
    expectedRevision,
    intentId,
    ...(optExpState.present && optExpState.value !== undefined ? { expectedState: optExpState.value as Intent['state'] } : {}),
    ...(optPropState.present && optPropState.value !== undefined ? { proposedState: optPropState.value as Intent['state'] } : {}),
    ...(optPropHash.present && optPropHash.value !== undefined ? { proposedHash: optPropHash.value as string | null } : {}),
  });
}

/**
 * Deterministic cross-tab CAS conflict resolver. Detects stale revision writes, storage rollback
 * anomalies, concurrent `markSending` winners (blocking losing tabs from cancelling or sending),
 * immutable hash conflicts, and state transition conflicts.
 */
export function resolveCrossTabCasConflict(
  input: CrossTabCasConflictInput,
): { readonly ok: true; readonly value: CrossTabCasResolution } | { readonly ok: false; readonly error: CoreError } {
  const operationId = createOperationId();
  try {
    const obj = safePlainObject(input);
    const local = parseCrossTabAttempt(ownData(obj, 'localAttempt'));
    const persistedRevision = ownData(obj, 'persistedRevision');
    if (!isSafeCounter(persistedRevision) || persistedRevision > MAX_REVISION) return abort('INVALID_INPUT');
    const rawPersisted = ownData(obj, 'persistedIntent');
    let persistedIntent: Intent | null = null;
    if (rawPersisted !== null) {
      try {
        persistedIntent = parseIntent(rawPersisted);
      } catch {
        return abort('INVALID_INPUT');
      }
      if (persistedIntent.intentId !== local.intentId) return abort('INVALID_INPUT');
    }

    const storageRollbackDetected = persistedRevision < local.expectedRevision;
    const staleRevision = persistedRevision !== local.expectedRevision;

    const persistedMarkedSent =
      persistedIntent !== null &&
      ((persistedIntent.version === 2 && persistedIntent.sendMarkedAt !== null) ||
        (persistedIntent.version === 1 && persistedIntent.state !== 'prepared'));

    const concurrentMarkSendingWinner =
      (local.operation === 'markSending' || local.operation === 'recover-cancel') &&
      persistedIntent !== null &&
      (persistedMarkedSent || persistedIntent.state === 'broadcast-unknown' || persistedIntent.state === 'pending');

    const sendMarkViolationBlocked =
      local.operation === 'recover-cancel' && persistedIntent !== null && (persistedMarkedSent || persistedIntent.state !== 'prepared');

    const persistedHash =
      persistedIntent !== null && persistedIntent.submission.chain === 'evm' ? persistedIntent.submission.hash : null;
    const hashConflict =
      local.operation === 'observe' &&
      persistedHash !== null &&
      local.proposedHash !== undefined &&
      local.proposedHash !== persistedHash;

    const expectedStateMismatch =
      local.expectedState !== undefined && persistedIntent !== null && persistedIntent.state !== local.expectedState;
    const disallowedTransition =
      local.operation === 'observe' &&
      persistedIntent !== null &&
      local.proposedState !== undefined &&
      !LIFECYCLE_TRANSITIONS[persistedIntent.state].includes(local.proposedState);
    const stateConflict = expectedStateMismatch || disallowedTransition || (local.operation === 'markSending' && persistedIntent !== null && persistedIntent.state !== 'prepared');

    let resolution: CrossTabResolutionKind;
    if (storageRollbackDetected) {
      resolution = 'storage-rollback-anomaly';
    } else if (concurrentMarkSendingWinner || sendMarkViolationBlocked) {
      resolution = 'concurrent-mark-sending-lost';
    } else if (hashConflict) {
      resolution = 'immutable-hash-conflict';
    } else if (stateConflict) {
      resolution = 'state-transition-conflict';
    } else if (staleRevision) {
      resolution = 'stale-revision-reload';
    } else {
      resolution = 'no-conflict-admissible';
    }

    const requiresReload = resolution !== 'no-conflict-admissible';
    const requiresNativeReconciliation =
      storageRollbackDetected ||
      persistedMarkedSent ||
      (persistedIntent !== null && (persistedIntent.version === 1 || persistedIntent.state !== 'prepared'));
    const mayProceedWithWalletSend = resolution === 'no-conflict-admissible' && local.operation === 'markSending';
    const recommendedAction: SafeUserRecoveryAction = requiresReload
      ? 'reload-and-reconcile-after-tab-conflict'
      : requiresNativeReconciliation
        ? 'reconcile-with-independent-rpc'
        : 'none-finalized';

    return {
      ok: true,
      value: Object.freeze({
        resolution,
        staleRevision,
        storageRollbackDetected,
        concurrentMarkSendingWinner,
        sendMarkViolationBlocked,
        hashConflict,
        stateConflict,
        requiresReload,
        requiresNativeReconciliation,
        mayProceedWithWalletSend,
        mayAutoResubmit: false as const,
        sendMarkedAtPreserved: true as const,
        recommendedAction,
        persistedRevision,
        expectedRevision: local.expectedRevision,
      }),
    };
  } catch (error) {
    const code: CoreErrorCode = error instanceof AnalysisAbort ? error.code : 'INVALID_INPUT';
    return Object.freeze({ ok: false as const, error: createCoreError(code, { operationId, readOnly: true }) });
  }
}

/**
 * Deterministic multi-tab `markSending` race arbiter. Enforces that at most ONE tab wins a
 * `markSending` CAS at `(intentId, persistedRevision)` and every losing tab is barred from
 * calling the wallet or cancelling the marked record.
 */
export function arbitrateConcurrentMarkSending(input: {
  readonly intentId: string;
  readonly persistedRevision: number;
  readonly attempts: readonly CrossTabWriteAttempt[];
  readonly committedWinnerTabId: string | null;
}): { readonly ok: true; readonly value: ConcurrentMarkSendingArbitration } | { readonly ok: false; readonly error: CoreError } {
  const operationId = createOperationId();
  try {
    const obj = safePlainObject(input);
    let intentId: string;
    try {
      intentId = parseIntentId(ownData(obj, 'intentId'));
    } catch {
      return abort('INVALID_INPUT');
    }
    const persistedRevision = ownData(obj, 'persistedRevision');
    if (!isSafeCounter(persistedRevision) || persistedRevision > MAX_REVISION) return abort('INVALID_INPUT');
    const rawWinner = ownData(obj, 'committedWinnerTabId');
    if (rawWinner !== null && (typeof rawWinner !== 'string' || rawWinner.length === 0 || rawWinner.length > 128)) {
      return abort('INVALID_INPUT');
    }
    const attempts = safeArray(ownData(obj, 'attempts'), MAX_TAB_ATTEMPTS).map(parseCrossTabAttempt);
    const seenTabs = new Set<string>();
    const eligibleWinners: string[] = [];
    const losers: string[] = [];
    for (const attempt of attempts) {
      if (attempt.intentId !== intentId || attempt.operation !== 'markSending') return abort('INVALID_INPUT');
      if (seenTabs.has(attempt.tabId)) return abort('INVALID_INPUT');
      seenTabs.add(attempt.tabId);
      if (rawWinner !== null && attempt.tabId === rawWinner && attempt.expectedRevision === persistedRevision) {
        eligibleWinners.push(attempt.tabId);
      } else {
        losers.push(attempt.tabId);
      }
    }
    const winnerTabId = eligibleWinners.length === 1 ? eligibleWinners[0]! : null;
    if (rawWinner !== null && winnerTabId === null) {
      return abort('CONFLICT');
    }
    return {
      ok: true,
      value: Object.freeze({
        intentId,
        persistedRevision,
        winnerTabId,
        loserTabIds: Object.freeze(losers),
        invariantSingleWinnerHeld: eligibleWinners.length <= 1,
        losersMustReloadAndReconcile: true as const,
        losersMayCallWallet: false as const,
        mayAutoResubmit: false as const,
      }),
    };
  } catch (error) {
    const code: CoreErrorCode = error instanceof AnalysisAbort ? error.code : 'INVALID_INPUT';
    return Object.freeze({ ok: false as const, error: createCoreError(code, { operationId, readOnly: true }) });
  }
}

/**
 * Evaluates a persisted journal snapshot after browser restart, tab reload, or backup restore
 * into a fresh profile. Enforces D9 Option A provenance rules:
 * - Legacy v1 records (no `sendMarkedAt`) ALWAYS require native reconciliation and keep nonce holds.
 * - Restored v2 records (`originProfileId !== activeProfileId`) ALWAYS require native reconciliation.
 * - Value-moving `prepared` records ALWAYS require native reconciliation (REDTEAM-D9-1).
 * - Only local unmarked v2 `approve` intents (`sendMarkedAt === null`, `hash === null`, matching
 *   `originProfileId`) qualify for local cancellation or durable never-sent verification.
 */
export function evaluatePostReloadReconciliation(
  records: readonly Intent[],
  activeProfileId: string,
): { readonly ok: true; readonly value: PostReloadReconciliationPlan } | { readonly ok: false; readonly error: CoreError } {
  const operationId = createOperationId();
  try {
    if (typeof activeProfileId !== 'string' || !PROFILE_ID.test(activeProfileId)) {
      return abort('INVALID_INPUT');
    }
    const rawRecords = safeArray(records, MAX_JOURNAL_RECORDS);
    const mustReconcile: PostReloadIntentRequirement[] = [];
    const locallyCancellableUnmarkedApprovals: string[] = [];
    const locallyVerifiedUnmarkedApprovals: string[] = [];
    const noncesByOwner = new Map<string, Set<string>>();
    const seenIds = new Set<string>();

    const recordHeldNonce = (intent: Intent): void => {
      if (intent.submission.chain !== 'evm' || intent.submission.nonce === null) return;
      const ownerKey = `${intent.binding.networkId}:${lower(intent.account)}`;
      let set = noncesByOwner.get(ownerKey);
      if (set === undefined) {
        set = new Set<string>();
        noncesByOwner.set(ownerKey, set);
      }
      set.add(intent.submission.nonce);
    };

    for (const raw of rawRecords) {
      let intent: Intent;
      try {
        intent = parseIntent(raw);
      } catch {
        return abort('INTEGRITY_FAILURE');
      }
      if (seenIds.has(intent.intentId)) return abort('INTEGRITY_FAILURE');
      seenIds.add(intent.intentId);

      const nonceHeld = intent.submission.chain === 'evm' ? intent.submission.nonce : null;
      const hashless = intent.submission.chain === 'evm' ? intent.submission.hash === null : intent.submission.signature === null;

      if (intent.version === 1) {
        recordHeldNonce(intent);
        mustReconcile.push(
          Object.freeze({
            intentId: intent.intentId,
            state: intent.state,
            action: intent.action,
            reason: 'legacy-v1-possibly-sent' as const,
            nonceHeld,
            originalSendMarkedAt: null,
            legacyPossiblySent: true,
            mayAutoResubmit: false as const,
          }),
        );
        continue;
      }

      const isLocalOrigin = intent.originProfileId === activeProfileId;
      if (!isLocalOrigin) {
        recordHeldNonce(intent);
        mustReconcile.push(
          Object.freeze({
            intentId: intent.intentId,
            state: intent.state,
            action: intent.action,
            reason: 'restored-profile-possibly-sent' as const,
            nonceHeld,
            originalSendMarkedAt: intent.sendMarkedAt,
            legacyPossiblySent: false,
            mayAutoResubmit: false as const,
          }),
        );
        continue;
      }

      if (intent.sendMarkedAt === null && hashless && intent.action === 'approve') {
        if (intent.state === 'prepared') {
          locallyCancellableUnmarkedApprovals.push(intent.intentId);
          continue;
        }
        if (intent.state === 'failed') {
          locallyVerifiedUnmarkedApprovals.push(intent.intentId);
          continue;
        }
      }

      if (intent.state === 'prepared') {
        recordHeldNonce(intent);
        mustReconcile.push(
          Object.freeze({
            intentId: intent.intentId,
            state: intent.state,
            action: intent.action,
            reason: 'value-moving-prepared-hold' as const,
            nonceHeld,
            originalSendMarkedAt: intent.sendMarkedAt,
            legacyPossiblySent: false,
            mayAutoResubmit: false as const,
          }),
        );
        continue;
      }

      const terminalPersisted =
        intent.state === 'finalized' || intent.state === 'failed' || intent.state === 'expired' || intent.state === 'replaced';
      recordHeldNonce(intent);
      mustReconcile.push(
        Object.freeze({
          intentId: intent.intentId,
          state: intent.state,
          action: intent.action,
          reason: terminalPersisted ? ('persisted-terminal-unverified' as const) : ('send-marked-unresolved' as const),
          nonceHeld,
          originalSendMarkedAt: intent.sendMarkedAt,
          legacyPossiblySent: false,
          mayAutoResubmit: false as const,
        }),
      );
    }

    const blockedObj: Record<string, readonly string[]> = Object.create(null) as Record<string, readonly string[]>;
    for (const [owner, nonces] of noncesByOwner.entries()) {
      blockedObj[owner] = Object.freeze([...nonces].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0)));
    }

    return {
      ok: true,
      value: Object.freeze({
        activeProfileId,
        mustReconcile: Object.freeze(mustReconcile),
        locallyCancellableUnmarkedApprovals: Object.freeze(locallyCancellableUnmarkedApprovals),
        locallyVerifiedUnmarkedApprovals: Object.freeze(locallyVerifiedUnmarkedApprovals),
        blockedNoncesByOwner: Object.freeze(blockedObj),
        requiresNativeReconciliation: mustReconcile.length > 0,
        mayAutoResubmit: false as const,
      }),
    };
  } catch (error) {
    const code: CoreErrorCode = error instanceof AnalysisAbort ? error.code : 'INVALID_INPUT';
    return Object.freeze({ ok: false as const, error: createCoreError(code, { operationId, readOnly: true }) });
  }
}
