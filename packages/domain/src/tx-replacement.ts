/**
 * Explicit external transaction replacement / speed-up adoption engine (L01-1 / C02-02-2)
 * and pure hashless approval nonce-proof verifier (L05-2).
 *
 * Security invariants:
 * - Pure verification and idempotent read-only chain queries only; never calls a wallet or resends.
 * - Preserves D9 Option A: original `sendMarkedAt` is immutable and never cleared; legacy v1 records
 *   without `sendMarkedAt` are treated as possibly-sent and never downgraded to unsent.
 * - Fails closed on any unconfirmed inclusion, moving tip, missing receipt, non-canonical block,
 *   sender/nonce/chain mismatch, escrow contradiction, or conflicting RPC observation.
 * - `verifyHashlessApprovalNonceProof` strictly refuses value-moving actions (`fund`, `release`, `refund`)
 *   so they can never bypass escrow-state verification.
 */
import {
  parseChainObservation,
  parseIntent,
  parseIntentId,
  sameBinding,
  type ChainObservation,
  type CoreError,
  type CoreErrorCode,
  type CoreResult,
  type Intent,
  type IntentV1,
  type IntentV2,
  type TradeBinding,
} from '../../schemas/index.ts';
import { createCoreError, createOperationId } from './errors.ts';
import type {
  EscrowState,
  EvmBlockRef,
  EvmChainReader,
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
const ERC20_APPROVE_SELECTOR = '0x095ea7b3';
const U256_LIMIT = 1n << 256n;
const MAX_DATA_HEX_LENGTH = 2 + 2 * 65_536;
const MAX_CANONICAL_HASH_ENTRIES = 128;
const MAX_JOURNAL_SCAN = 10_000;

const EFFECTS: Readonly<Record<Intent['action'], readonly EscrowState[] | null>> = Object.freeze({
  fund: Object.freeze(['funded', 'released', 'refunded'] as const),
  release: Object.freeze(['released'] as const),
  refund: Object.freeze(['refunded'] as const),
  approve: null,
  withdraw: null,
});

const ESCROW_STATES: readonly EscrowState[] = Object.freeze(['absent', 'funded', 'released', 'refunded'] as const);

export type ReplacementClassification =
  | 'same-effect-replacement'
  | 'proven-cancellation'
  | 'conflicting-nonce-replacement';

export type ReplacementKind = 'speedup' | 'cancel' | 'conflicting-nonce';

export type ReplacementMatchBasis = 'exact-call' | 'verified-escrow-transition' | 'none';

export type ReplacementRejectionReason =
  | 'invalid-input'
  | 'unsupported-chain'
  | 'already-finalized'
  | 'missing-send-mark'
  | 'same-transaction-hash'
  | 'duplicate-journal-hash'
  | 'existing-successor'
  | 'wrong-chain'
  | 'missing-finalized-head'
  | 'unconfirmed'
  | 'insufficient-confirmations'
  | 'moving-tip'
  | 'missing-transaction'
  | 'missing-receipt'
  | 'noncanonical-receipt'
  | 'mismatched-from'
  | 'mismatched-nonce'
  | 'pre-preparation-block'
  | 'conflicting-rpc'
  | 'escrow-contradiction'
  | 'missing-escrow-evidence'
  | 'unavailable';

export interface ReplacementFinalityProof {
  readonly chainId: string;
  readonly transactionHash: string;
  readonly from: string;
  readonly to: string | null;
  readonly nonce: string;
  readonly blockNumber: string;
  readonly blockHash: string;
  readonly receiptStatus: 'success' | 'reverted';
  readonly finalizedHead: EvmBlockRef;
  readonly latestHead: EvmBlockRef;
  readonly confirmations: string;
}

export interface VerifiedReplacementSuccessorLink {
  readonly replacementOf: string;
  readonly replacementKind: 'speedup';
  readonly matchBasis: 'exact-call' | 'verified-escrow-transition';
  readonly candidateHash: string;
  readonly chainId: string;
  readonly from: string;
  readonly to: string;
  readonly nonce: string;
  readonly input: string;
  readonly value: string;
  readonly executionStatus: 'success' | 'reverted';
  readonly derivedState: 'finalized' | 'failed';
  readonly originalSendMarkedAt: number | null;
  readonly legacyPossiblySent: boolean;
  readonly sendMarkedAtPreserved: true;
  readonly binding: TradeBinding;
  readonly action: Intent['action'];
  /** Schema-valid successor intent when `successorIntentId` and `now` (plus `originProfileId` for v2) are supplied. */
  readonly successorIntent: Intent | null;
}

export interface VerifiedReplacementAdoption {
  readonly classification: ReplacementClassification;
  readonly replacementKind: ReplacementKind;
  readonly matchBasis: ReplacementMatchBasis;
  readonly originalIntentId: string;
  readonly originalState: Intent['state'];
  readonly targetOriginalState: 'replaced';
  readonly originalSendMarkedAt: number | null;
  readonly legacyPossiblySent: boolean;
  readonly sendMarkedAtPreserved: true;
  readonly mayAutoResubmit: false;
  readonly finalityProof: ReplacementFinalityProof;
  readonly escrowState: EscrowState | null;
  readonly escrowEffectObserved: boolean;
  readonly successorLink: VerifiedReplacementSuccessorLink | null;
}

export type ReplacementVerificationResult =
  | { readonly ok: true; readonly value: VerifiedReplacementAdoption }
  | {
      readonly ok: false;
      readonly error: CoreError;
      readonly reason: ReplacementRejectionReason;
      readonly mayAutoResubmit: false;
      readonly sendMarkedAtPreserved: true;
    };

export interface AuthoritativeChainEvidence {
  readonly chainId: string;
  readonly latestHead: EvmBlockRef;
  readonly finalizedHead: EvmBlockRef | null;
  readonly canonicalBlockHashes: Readonly<Record<string, string | null>>;
  readonly transaction: EvmTransactionView | null;
  readonly receipt: EvmReceiptView | null;
  readonly accountLatestNonce: string;
  readonly escrowObservation?: ChainObservation | null;
  readonly finalizedEscrowState?: EscrowState | null;
  readonly postReadHead?: EvmBlockRef | null;
  readonly rpcConflictDetected?: boolean;
}

export interface ExternalReplacementVerificationInput {
  readonly intent: Intent;
  readonly candidateHash: string;
  readonly evidence: AuthoritativeChainEvidence;
  readonly policy: EvmFinalityPolicy;
  /** Optional snapshot of journal records to reject duplicate hash ownership or duplicate successors. */
  readonly existingJournalIntents?: readonly Intent[];
  /** Optional metadata to synthesize a schema-valid adopted successor Intent record for speed-ups. */
  readonly successorOptions?: {
    readonly successorIntentId: string;
    readonly now: number;
    readonly originProfileId?: string;
  };
}

export interface AdoptExternalReplacementOptions {
  readonly intent: Intent;
  readonly candidateHash: string;
  readonly reader: EvmChainReader;
  readonly policy: EvmFinalityPolicy;
  readonly signal?: AbortSignal;
  readonly existingJournalIntents?: readonly Intent[];
  readonly successorOptions?: ExternalReplacementVerificationInput['successorOptions'];
}

export type HashlessApprovalProofOutcome =
  | 'superseded-by-other-tx'
  | 'executed-same-approval'
  | 'reverted-same-approval';

export type HashlessApprovalProofRejectionReason =
  | 'invalid-input'
  | 'value-moving-action-refused'
  | 'unsupported-chain'
  | 'intent-has-hash'
  | 'already-finalized'
  | 'missing-send-mark'
  | 'unmarked-local-preparation'
  | 'wrong-chain'
  | 'missing-finalized-head'
  | 'unconfirmed'
  | 'insufficient-confirmations'
  | 'moving-tip'
  | 'missing-transaction'
  | 'missing-receipt'
  | 'noncanonical-receipt'
  | 'mismatched-from'
  | 'mismatched-nonce'
  | 'pre-preparation-block'
  | 'conflicting-rpc'
  | 'allowance-mismatch'
  | 'allowance-contradiction'
  | 'escrow-contradiction';

export interface ApprovalAllowanceCheck {
  readonly tokenAddress: string;
  readonly owner: string;
  readonly spender: string;
  readonly observedAllowance: string;
  readonly observedAtBlock: string;
}

export interface HashlessApprovalNonceProofInput {
  readonly intent: Intent;
  readonly chainId: string;
  readonly latestHead: EvmBlockRef;
  readonly finalizedHead: EvmBlockRef | null;
  readonly canonicalBlockHashes: Readonly<Record<string, string | null>>;
  readonly consumingTransaction: EvmTransactionView | null;
  readonly consumingReceipt: EvmReceiptView | null;
  readonly accountLatestNonce: string;
  readonly policy: EvmFinalityPolicy;
  /** Current vault profile ID; allows distinguishing restored unmarked v2 records from active local preparations. */
  readonly activeProfileId?: string;
  readonly allowanceCheck?: ApprovalAllowanceCheck | null;
  readonly escrowObservation?: ChainObservation | null;
  readonly finalizedEscrowState?: EscrowState | null;
  readonly postReadHead?: EvmBlockRef | null;
  readonly rpcConflictDetected?: boolean;
}

export interface VerifiedHashlessApprovalNonceProof {
  readonly outcome: HashlessApprovalProofOutcome;
  readonly intentId: string;
  readonly provenSuperseded: boolean;
  readonly provenNeverIncluded: boolean;
  readonly derivedIntentState: 'failed' | 'finalized';
  readonly discoveredHash: string | null;
  readonly consumingTransactionHash: string;
  readonly originalSendMarkedAt: number | null;
  readonly legacyPossiblySent: boolean;
  readonly restoredPossiblySent: boolean;
  readonly sendMarkedAtPreserved: true;
  readonly mayAutoResubmit: false;
  readonly finalityProof: ReplacementFinalityProof;
  readonly escrowState: EscrowState | null;
  readonly allowanceObserved: string | null;
  readonly allowanceSufficientForIntent: boolean | null;
}

export type HashlessApprovalNonceProofResult =
  | { readonly ok: true; readonly value: VerifiedHashlessApprovalNonceProof }
  | {
      readonly ok: false;
      readonly error: CoreError;
      readonly reason: HashlessApprovalProofRejectionReason;
      readonly mayAutoResubmit: false;
      readonly sendMarkedAtPreserved: true;
    };

class VerificationAbort extends Error {
  readonly code: CoreErrorCode;
  readonly reason: string;
  readonly readOnly: boolean;
  constructor(code: CoreErrorCode, reason: string, readOnly = true) {
    super('Verification refused.');
    this.code = code;
    this.reason = reason;
    this.readOnly = readOnly;
  }
}

const abort = (code: CoreErrorCode, reason: string, readOnly = true): never => {
  throw new VerificationAbort(code, reason, readOnly);
};

const lower = (value: string): string => value.toLowerCase();

const isUint256Decimal = (value: unknown): value is string =>
  typeof value === 'string' && DECIMAL.test(value) && BigInt(value) < U256_LIMIT;

const isSafeCounter = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function safePlainObject(input: unknown, code: CoreErrorCode = 'INVALID_INPUT', reason = 'invalid-input'): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return abort(code, reason);
    const proto: unknown = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return abort(code, reason);
    if (Object.getOwnPropertyDescriptor(input, '__proto__') !== undefined) return abort(code, reason);
    return input as Record<string, unknown>;
  } catch {
    return abort(code, reason);
  }
}

function ownData(obj: Record<string, unknown>, key: string, code: CoreErrorCode = 'INVALID_INPUT', reason = 'invalid-input'): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(obj, key);
    if (!descriptor || !('value' in descriptor)) return abort(code, reason);
    return descriptor.value;
  } catch {
    return abort(code, reason);
  }
}

function optionalOwnData(
  obj: Record<string, unknown>,
  key: string,
  code: CoreErrorCode = 'INVALID_INPUT',
  reason = 'invalid-input',
): { readonly present: boolean; readonly value: unknown } {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(obj, key);
    if (descriptor === undefined) return { present: false, value: undefined };
    if (!('value' in descriptor)) return abort(code, reason);
    return { present: true, value: descriptor.value };
  } catch {
    return abort(code, reason);
  }
}

function safeArray(input: unknown, maxLength: number, reason = 'invalid-input'): unknown[] {
  try {
    if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype) return abort('INVALID_INPUT', reason);
    const lenDesc = Object.getOwnPropertyDescriptor(input, 'length');
    const length: unknown = lenDesc && 'value' in lenDesc ? lenDesc.value : undefined;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0 || length > maxLength) {
      return abort('INVALID_INPUT', reason);
    }
    if (Reflect.ownKeys(input).length !== length + 1) return abort('INVALID_INPUT', reason);
    const out: unknown[] = [];
    for (let i = 0; i < length; i++) {
      const desc = Object.getOwnPropertyDescriptor(input, String(i));
      if (!desc || !('value' in desc)) return abort('INVALID_INPUT', reason);
      out.push(desc.value);
    }
    return out;
  } catch {
    return abort('INVALID_INPUT', reason);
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
    return abort('INTEGRITY_FAILURE', 'invalid-input');
  }
  const obj = safePlainObject(raw, 'INTEGRITY_FAILURE', 'invalid-input');
  const keys = ['chainId', 'from', 'to', 'data', 'value', 'nonce', 'preparedAtBlock'] as const;
  if (ownData(obj, 'v', 'INTEGRITY_FAILURE') !== 1 || Reflect.ownKeys(obj).length !== 8) {
    return abort('INTEGRITY_FAILURE', 'invalid-input');
  }
  for (const key of keys) {
    if (typeof ownData(obj, key, 'INTEGRITY_FAILURE') !== 'string') return abort('INTEGRITY_FAILURE', 'invalid-input');
  }
  const request: EvmPreparedRequest = Object.freeze({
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
    !isUint256Decimal(request.chainId) ||
    !ADDRESS.test(request.from) ||
    !ADDRESS.test(request.to) ||
    request.data.length > MAX_DATA_HEX_LENGTH ||
    !DATA.test(request.data) ||
    !isUint256Decimal(request.value) ||
    !isUint256Decimal(request.nonce) ||
    !isUint256Decimal(request.preparedAtBlock) ||
    canonicalPreparedRequestJson(request) !== text
  ) {
    return abort('INTEGRITY_FAILURE', 'invalid-input');
  }
  return request;
}

function parsePolicy(raw: unknown): EvmFinalityPolicy {
  const obj = safePlainObject(raw);
  const fin = safePlainObject(ownData(obj, 'finality'));
  if (ownData(fin, 'kind') !== 'evm-finalized-tag') return abort('INVALID_INPUT', 'invalid-input');
  const confirmations = ownData(obj, 'confirmations');
  const dropAfterBlocks = ownData(obj, 'dropAfterBlocks');
  if (
    typeof confirmations !== 'number' || !Number.isSafeInteger(confirmations) || confirmations < 1 || confirmations > 10_000 ||
    typeof dropAfterBlocks !== 'number' || !Number.isSafeInteger(dropAfterBlocks) || dropAfterBlocks < 1 || dropAfterBlocks > 1_000_000
  ) {
    return abort('INVALID_INPUT', 'invalid-input');
  }
  return Object.freeze({
    finality: Object.freeze({ kind: 'evm-finalized-tag' as const }),
    confirmations,
    dropAfterBlocks,
  });
}

function parseBlockRef(raw: unknown, code: CoreErrorCode = 'INTEGRITY_FAILURE', reason = 'conflicting-rpc'): EvmBlockRef {
  const obj = safePlainObject(raw, code, reason);
  const number = ownData(obj, 'number', code, reason);
  const hash = ownData(obj, 'hash', code, reason);
  if (!isUint256Decimal(number) || typeof hash !== 'string' || hash.length !== 66 || !HASH.test(hash)) {
    return abort(code, reason);
  }
  return Object.freeze({ number, hash });
}

function parseTransactionView(raw: unknown): EvmTransactionView {
  const obj = safePlainObject(raw, 'INTEGRITY_FAILURE', 'conflicting-rpc');
  const hash = ownData(obj, 'hash', 'INTEGRITY_FAILURE', 'conflicting-rpc');
  const from = ownData(obj, 'from', 'INTEGRITY_FAILURE', 'conflicting-rpc');
  const to = ownData(obj, 'to', 'INTEGRITY_FAILURE', 'conflicting-rpc');
  const nonce = ownData(obj, 'nonce', 'INTEGRITY_FAILURE', 'conflicting-rpc');
  const input = ownData(obj, 'input', 'INTEGRITY_FAILURE', 'conflicting-rpc');
  const value = ownData(obj, 'value', 'INTEGRITY_FAILURE', 'conflicting-rpc');
  const blockNumber = ownData(obj, 'blockNumber', 'INTEGRITY_FAILURE', 'conflicting-rpc');
  if (
    typeof hash !== 'string' || hash.length !== 66 || !HASH.test(hash) ||
    typeof from !== 'string' || from.length !== 42 || !ADDRESS.test(lower(from)) ||
    (to !== null && (typeof to !== 'string' || to.length !== 42 || !ADDRESS.test(lower(to)))) ||
    !isUint256Decimal(nonce) ||
    typeof input !== 'string' || input.length > MAX_DATA_HEX_LENGTH || !DATA.test(lower(input)) ||
    !isUint256Decimal(value) ||
    (blockNumber !== null && !isUint256Decimal(blockNumber))
  ) {
    return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
  }
  const optBlockHash = optionalOwnData(obj, 'blockHash', 'INTEGRITY_FAILURE', 'conflicting-rpc');
  const optTxIndex = optionalOwnData(obj, 'transactionIndex', 'INTEGRITY_FAILURE', 'conflicting-rpc');
  if (optBlockHash.present) {
    if (blockNumber === null) {
      if (optBlockHash.value !== null) return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
    } else if (typeof optBlockHash.value !== 'string' || optBlockHash.value.length !== 66 || !HASH.test(lower(optBlockHash.value))) {
      return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
    }
  }
  if (optTxIndex.present) {
    if (blockNumber === null) {
      if (optTxIndex.value !== null) return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
    } else if (!isUint256Decimal(optTxIndex.value)) {
      return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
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
  const obj = safePlainObject(raw, 'INTEGRITY_FAILURE', 'conflicting-rpc');
  const transactionHash = ownData(obj, 'transactionHash', 'INTEGRITY_FAILURE', 'conflicting-rpc');
  const blockNumber = ownData(obj, 'blockNumber', 'INTEGRITY_FAILURE', 'conflicting-rpc');
  const blockHash = ownData(obj, 'blockHash', 'INTEGRITY_FAILURE', 'conflicting-rpc');
  const status = ownData(obj, 'status', 'INTEGRITY_FAILURE', 'conflicting-rpc');
  if (
    typeof transactionHash !== 'string' || transactionHash.length !== 66 || !HASH.test(transactionHash) ||
    !isUint256Decimal(blockNumber) ||
    typeof blockHash !== 'string' || blockHash.length !== 66 || !HASH.test(blockHash) ||
    (status !== 'success' && status !== 'reverted')
  ) {
    return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
  }
  const optTxIndex = optionalOwnData(obj, 'transactionIndex', 'INTEGRITY_FAILURE', 'conflicting-rpc');
  const optFrom = optionalOwnData(obj, 'from', 'INTEGRITY_FAILURE', 'conflicting-rpc');
  const optTo = optionalOwnData(obj, 'to', 'INTEGRITY_FAILURE', 'conflicting-rpc');
  if (optTxIndex.present && !isUint256Decimal(optTxIndex.value)) return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
  if (optFrom.present && (typeof optFrom.value !== 'string' || optFrom.value.length !== 42 || !ADDRESS.test(lower(optFrom.value)))) {
    return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
  }
  if (optTo.present && optTo.value !== null && (typeof optTo.value !== 'string' || optTo.value.length !== 42 || !ADDRESS.test(lower(optTo.value)))) {
    return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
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

function parseCanonicalBlockHashMap(raw: unknown): ReadonlyMap<string, string | null> {
  const obj = safePlainObject(raw, 'INTEGRITY_FAILURE', 'conflicting-rpc');
  const keys = Reflect.ownKeys(obj);
  if (keys.length > MAX_CANONICAL_HASH_ENTRIES) return abort('LIMIT_EXCEEDED', 'invalid-input');
  const map = new Map<string, string | null>();
  for (const key of keys) {
    if (typeof key !== 'string' || !isUint256Decimal(key)) return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
    const val = ownData(obj, key, 'INTEGRITY_FAILURE', 'conflicting-rpc');
    if (val !== null && (typeof val !== 'string' || val.length !== 66 || !HASH.test(val))) {
      return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
    }
    map.set(key, val);
  }
  return map;
}

function parseOptionalEscrowState(raw: unknown): EscrowState | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !ESCROW_STATES.includes(raw as EscrowState)) {
    return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
  }
  return raw as EscrowState;
}

function escrowMonotonicityBroken(earlierState: EscrowState, laterState: EscrowState): boolean {
  if ((earlierState === 'released' || earlierState === 'refunded') && earlierState !== laterState) return true;
  if (earlierState === 'funded' && laterState === 'absent') return true;
  return false;
}

interface VerifiedInclusionCore {
  readonly chainId: string;
  readonly latestHead: EvmBlockRef;
  readonly finalizedHead: EvmBlockRef;
  readonly tx: EvmTransactionView;
  readonly receipt: EvmReceiptView;
  readonly finalityProof: ReplacementFinalityProof;
  readonly escrowObservation: ChainObservation | null;
  readonly finalizedEscrowState: EscrowState | null;
  readonly canonicalHashes: ReadonlyMap<string, string | null>;
}

/**
 * Shared fail-closed verifier for canonical, finalized inclusion of a single transaction at exact
 * `(chainId, from, nonce)` with anchor agreement, moving-tip detection, and escrow consistency.
 */
function verifyFinalizedInclusionAtNonce(args: {
  readonly intent: Intent;
  readonly request: EvmPreparedRequest;
  readonly expectedHash: string | null;
  readonly chainIdRaw: unknown;
  readonly latestHeadRaw: unknown;
  readonly finalizedHeadRaw: unknown;
  readonly canonicalHashesRaw: unknown;
  readonly transactionRaw: unknown;
  readonly receiptRaw: unknown;
  readonly accountLatestNonceRaw: unknown;
  readonly escrowObservationRaw: unknown;
  readonly finalizedEscrowStateRaw: unknown;
  readonly postReadHeadRaw: unknown;
  readonly rpcConflictDetectedRaw: unknown;
  readonly policy: EvmFinalityPolicy;
}): VerifiedInclusionCore {
  if (args.rpcConflictDetectedRaw !== undefined && typeof args.rpcConflictDetectedRaw !== 'boolean') {
    return abort('INVALID_INPUT', 'invalid-input');
  }
  if (args.rpcConflictDetectedRaw === true) {
    return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
  }
  if (!isUint256Decimal(args.chainIdRaw)) return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
  const chainId = args.chainIdRaw;
  if (chainId !== args.request.chainId) return abort('WRONG_CHAIN', 'wrong-chain');

  const latestHead = parseBlockRef(args.latestHeadRaw, 'INTEGRITY_FAILURE', 'conflicting-rpc');
  if (args.finalizedHeadRaw === null) return abort('UNAVAILABLE', 'missing-finalized-head');
  const finalizedHead = parseBlockRef(args.finalizedHeadRaw, 'INTEGRITY_FAILURE', 'conflicting-rpc');

  const latestNumber = BigInt(latestHead.number);
  const finalizedNumber = BigInt(finalizedHead.number);
  if (finalizedNumber > latestNumber) return abort('INTEGRITY_FAILURE', 'conflicting-rpc');

  const canonicalHashes = parseCanonicalBlockHashMap(args.canonicalHashesRaw);
  const observedAtHeight = new Map<string, string>();
  const assertConsistentHeight = (height: string, hash: string, reason = 'conflicting-rpc'): void => {
    const prior = observedAtHeight.get(height);
    if (prior !== undefined && prior !== hash) abort('INTEGRITY_FAILURE', reason);
    observedAtHeight.set(height, hash);
    if (canonicalHashes.has(height)) {
      const canonical = canonicalHashes.get(height);
      if (canonical !== hash) abort('INTEGRITY_FAILURE', reason);
    }
  };

  assertConsistentHeight(latestHead.number, latestHead.hash);
  // Finalized head MUST be anchored in canonicalBlockHashes.
  if (canonicalHashes.get(finalizedHead.number) !== finalizedHead.hash) {
    return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
  }
  assertConsistentHeight(finalizedHead.number, finalizedHead.hash);

  // Detect moving tip or head regression between initial head read and post-read head check.
  if (args.postReadHeadRaw !== undefined && args.postReadHeadRaw !== null) {
    const postReadHead = parseBlockRef(args.postReadHeadRaw, 'INTEGRITY_FAILURE', 'conflicting-rpc');
    const postNumber = BigInt(postReadHead.number);
    if (postNumber < latestNumber) return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
    if (postNumber > latestNumber) return abort('UNAVAILABLE', 'moving-tip');
    if (postReadHead.hash !== latestHead.hash) return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
  }

  // Transaction & receipt presence and cross-field validation.
  const tx = args.transactionRaw === null ? null : parseTransactionView(args.transactionRaw);
  const receipt = args.receiptRaw === null ? null : parseReceiptView(args.receiptRaw);
  if (tx === null && receipt === null) return abort('UNAVAILABLE', 'unconfirmed');
  if (tx !== null && receipt === null) {
    if (tx.blockNumber === null) return abort('UNAVAILABLE', 'unconfirmed');
    return abort('INTEGRITY_FAILURE', 'missing-receipt');
  }
  if (tx === null && receipt !== null) {
    return abort('INTEGRITY_FAILURE', 'missing-transaction');
  }
  // Both tx and receipt are non-null here.
  const verifiedTx = tx!;
  const verifiedReceipt = receipt!;

  if (args.expectedHash !== null) {
    if (verifiedTx.hash !== args.expectedHash || verifiedReceipt.transactionHash !== args.expectedHash) {
      return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
    }
  } else if (verifiedTx.hash !== verifiedReceipt.transactionHash) {
    return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
  }

  if (verifiedTx.blockNumber === null || verifiedTx.blockNumber !== verifiedReceipt.blockNumber) {
    return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
  }
  if (verifiedTx.blockHash !== undefined && verifiedTx.blockHash !== verifiedReceipt.blockHash) {
    return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
  }
  if (
    verifiedTx.transactionIndex !== undefined &&
    verifiedReceipt.transactionIndex !== undefined &&
    verifiedTx.transactionIndex !== verifiedReceipt.transactionIndex
  ) {
    return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
  }
  if (verifiedReceipt.from !== undefined && verifiedReceipt.from !== verifiedTx.from) {
    return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
  }
  if (verifiedReceipt.to !== undefined && verifiedReceipt.to !== verifiedTx.to) {
    return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
  }

  // Exact sender and nonce match against the original intent.
  if (verifiedTx.from !== args.request.from) return abort('INTEGRITY_FAILURE', 'mismatched-from');
  if (verifiedTx.nonce !== args.request.nonce) return abort('INTEGRITY_FAILURE', 'mismatched-nonce');

  // Receipt block height, canonicality, finality, and confirmation depth checks.
  const receiptBlockNumber = BigInt(verifiedReceipt.blockNumber);
  if (receiptBlockNumber > latestNumber) return abort('INTEGRITY_FAILURE', 'moving-tip');
  if (canonicalHashes.get(verifiedReceipt.blockNumber) !== verifiedReceipt.blockHash) {
    return abort('INTEGRITY_FAILURE', 'noncanonical-receipt');
  }
  assertConsistentHeight(verifiedReceipt.blockNumber, verifiedReceipt.blockHash, 'noncanonical-receipt');

  if (receiptBlockNumber <= BigInt(args.request.preparedAtBlock)) {
    return abort('INTEGRITY_FAILURE', 'pre-preparation-block');
  }
  if (receiptBlockNumber > finalizedNumber) {
    return abort('UNAVAILABLE', 'unconfirmed');
  }
  const confirmations = latestNumber - receiptBlockNumber + 1n;
  if (confirmations < BigInt(args.policy.confirmations)) {
    return abort('UNAVAILABLE', 'insufficient-confirmations');
  }

  // Account nonce at latestHead must reflect consumption of this finalized nonce.
  if (!isUint256Decimal(args.accountLatestNonceRaw)) return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
  if (BigInt(args.accountLatestNonceRaw) <= BigInt(args.request.nonce)) {
    return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
  }

  // Optional escrow observation & finalized escrow state consistency checks.
  let escrowObservation: ChainObservation | null = null;
  if (args.escrowObservationRaw !== undefined && args.escrowObservationRaw !== null) {
    try {
      escrowObservation = parseChainObservation(args.escrowObservationRaw);
    } catch {
      return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
    }
    if (!sameBinding(escrowObservation.binding, args.intent.binding)) {
      return abort('INTEGRITY_FAILURE', 'escrow-contradiction');
    }
    const anchorHeight = BigInt(escrowObservation.anchor.height);
    if (anchorHeight > latestNumber) return abort('INTEGRITY_FAILURE', 'moving-tip');
    if (typeof escrowObservation.anchor.hash !== 'string' || !HASH.test(escrowObservation.anchor.hash)) {
      return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
    }
    assertConsistentHeight(escrowObservation.anchor.height, escrowObservation.anchor.hash, 'conflicting-rpc');
  }

  const finalizedEscrowState = parseOptionalEscrowState(args.finalizedEscrowStateRaw);
  if (finalizedEscrowState !== null && escrowObservation !== null) {
    const obsHeight = BigInt(escrowObservation.anchor.height);
    if (obsHeight === finalizedNumber && escrowObservation.state !== finalizedEscrowState) {
      return abort('INTEGRITY_FAILURE', 'escrow-contradiction');
    }
    if (obsHeight > finalizedNumber && escrowMonotonicityBroken(finalizedEscrowState, escrowObservation.state)) {
      return abort('INTEGRITY_FAILURE', 'escrow-contradiction');
    }
    if (obsHeight < finalizedNumber && escrowMonotonicityBroken(escrowObservation.state, finalizedEscrowState)) {
      return abort('INTEGRITY_FAILURE', 'escrow-contradiction');
    }
  }

  const finalityProof: ReplacementFinalityProof = Object.freeze({
    chainId,
    transactionHash: verifiedTx.hash,
    from: verifiedTx.from,
    to: verifiedTx.to,
    nonce: verifiedTx.nonce,
    blockNumber: verifiedReceipt.blockNumber,
    blockHash: verifiedReceipt.blockHash,
    receiptStatus: verifiedReceipt.status,
    finalizedHead,
    latestHead,
    confirmations: confirmations.toString(),
  });

  return {
    chainId,
    latestHead,
    finalizedHead,
    tx: verifiedTx,
    receipt: verifiedReceipt,
    finalityProof,
    escrowObservation,
    finalizedEscrowState,
    canonicalHashes,
  };
}

function buildAdoptedSuccessorIntent(
  original: Intent,
  request: EvmPreparedRequest,
  tx: EvmTransactionView,
  derivedState: 'finalized' | 'failed',
  successorOptionsRaw: unknown,
): Intent | null {
  if (successorOptionsRaw === undefined) return null;
  const opts = safePlainObject(successorOptionsRaw);
  let successorIntentId: string;
  try {
    successorIntentId = parseIntentId(ownData(opts, 'successorIntentId'));
  } catch {
    return abort('INVALID_INPUT', 'invalid-input');
  }
  if (successorIntentId === original.intentId) return abort('INVALID_INPUT', 'invalid-input');
  const now = ownData(opts, 'now');
  if (!isSafeCounter(now)) return abort('INVALID_INPUT', 'invalid-input');
  const optProfile = optionalOwnData(opts, 'originProfileId');
  if (tx.to === null) return abort('INTEGRITY_FAILURE', 'invalid-input');

  const adoptedRequest: EvmPreparedRequest = Object.freeze({
    v: 1,
    chainId: request.chainId,
    from: request.from,
    to: tx.to,
    data: tx.input,
    value: tx.value,
    nonce: request.nonce,
    preparedAtBlock: request.preparedAtBlock,
  });

  if (original.version === 1) {
    // D9 Option A: never fabricate `sendMarkedAt` for legacy v1 records; keep v1 provenance intact.
    const v1Candidate: IntentV1 = {
      version: 1,
      intentId: successorIntentId,
      binding: original.binding,
      account: original.account,
      action: original.action,
      state: derivedState,
      walletGeneration: original.walletGeneration,
      expectedEscrowState: original.expectedEscrowState,
      preparedRequest: canonicalPreparedRequestJson(adoptedRequest),
      submission: { chain: 'evm', hash: tx.hash, nonce: request.nonce },
      replacementOf: original.intentId,
      createdAt: original.createdAt,
      updatedAt: Math.max(now, original.updatedAt),
    };
    return parseIntent(v1Candidate);
  }

  // Version 2: MUST preserve original `sendMarkedAt` irreversibly (never clear or overwrite!).
  const originProfileId = optProfile.present && optProfile.value !== undefined
    ? optProfile.value
    : original.originProfileId;
  if (typeof originProfileId !== 'string' || !PROFILE_ID.test(originProfileId)) {
    return abort('INVALID_INPUT', 'invalid-input');
  }
  const sendMarkedAt = original.sendMarkedAt;
  if (sendMarkedAt === null) return abort('CONFLICT', 'missing-send-mark');
  const v2Candidate: IntentV2 = {
    version: 2,
    intentId: successorIntentId,
    binding: original.binding,
    account: original.account,
    action: original.action,
    state: derivedState,
    walletGeneration: original.walletGeneration,
    expectedEscrowState: original.expectedEscrowState,
    preparedRequest: canonicalPreparedRequestJson(adoptedRequest),
    submission: { chain: 'evm', hash: tx.hash, nonce: request.nonce },
    replacementOf: original.intentId,
    createdAt: original.createdAt,
    updatedAt: Math.max(now, original.updatedAt, sendMarkedAt),
    sendMarkedAt,
    originProfileId,
  };
  return parseIntent(v2Candidate);
}

/**
 * Pure, fail-closed verification engine for adopting an external wallet replacement or speed-up
 * transaction (`L01-1` / `C02-02-2`). Never calls a wallet or suggests automatic resubmission.
 */
export function verifyExternalReplacement(input: ExternalReplacementVerificationInput): ReplacementVerificationResult {
  const operationId = createOperationId();
  try {
    const obj = safePlainObject(input);
    let intent: Intent;
    try {
      intent = parseIntent(ownData(obj, 'intent'));
    } catch {
      return abort('INVALID_INPUT', 'invalid-input');
    }
    const candidateHash = ownData(obj, 'candidateHash');
    if (typeof candidateHash !== 'string' || candidateHash.length !== 66 || !HASH.test(candidateHash)) {
      return abort('INVALID_INPUT', 'invalid-input');
    }
    const policy = parsePolicy(ownData(obj, 'policy'));
    const evidenceObj = safePlainObject(ownData(obj, 'evidence'));

    // Original intent eligibility & D9 provenance check.
    if (intent.binding.chain !== 'evm' || intent.submission.chain !== 'evm' || intent.submission.nonce === null) {
      return abort('UNSUPPORTED_PROVIDER', 'unsupported-chain');
    }
    const request = parsePreparedRequest(intent.preparedRequest);
    if (request.from !== lower(intent.account) || request.nonce !== intent.submission.nonce) {
      return abort('INTEGRITY_FAILURE', 'invalid-input');
    }
    if (intent.state === 'finalized') {
      return abort('CONFLICT', 'already-finalized');
    }
    const legacyPossiblySent = intent.version === 1;
    const originalSendMarkedAt = intent.version === 2 ? intent.sendMarkedAt : null;
    if (intent.version === 2 && intent.sendMarkedAt === null) {
      return abort('CONFLICT', 'missing-send-mark');
    }
    if (intent.submission.hash !== null && intent.submission.hash === candidateHash) {
      return abort('CONFLICT', 'same-transaction-hash');
    }

    // Optional journal uniqueness check (no duplicate hash ownership or duplicate successor link).
    const optJournal = optionalOwnData(obj, 'existingJournalIntents');
    if (optJournal.present && optJournal.value !== undefined) {
      const entries = safeArray(optJournal.value, MAX_JOURNAL_SCAN);
      for (const entry of entries) {
        let other: Intent;
        try {
          other = parseIntent(entry);
        } catch {
          return abort('INTEGRITY_FAILURE', 'invalid-input');
        }
        if (other.intentId === intent.intentId) continue;
        if (other.submission.chain === 'evm' && other.submission.hash === candidateHash) {
          return abort('CONFLICT', 'duplicate-journal-hash');
        }
        if (other.replacementOf === intent.intentId) {
          return abort('CONFLICT', 'existing-successor');
        }
      }
    }

    const core = verifyFinalizedInclusionAtNonce({
      intent,
      request,
      expectedHash: candidateHash,
      chainIdRaw: ownData(evidenceObj, 'chainId', 'INTEGRITY_FAILURE', 'conflicting-rpc'),
      latestHeadRaw: ownData(evidenceObj, 'latestHead', 'INTEGRITY_FAILURE', 'conflicting-rpc'),
      finalizedHeadRaw: ownData(evidenceObj, 'finalizedHead', 'INTEGRITY_FAILURE', 'conflicting-rpc'),
      canonicalHashesRaw: ownData(evidenceObj, 'canonicalBlockHashes', 'INTEGRITY_FAILURE', 'conflicting-rpc'),
      transactionRaw: ownData(evidenceObj, 'transaction', 'INTEGRITY_FAILURE', 'conflicting-rpc'),
      receiptRaw: ownData(evidenceObj, 'receipt', 'INTEGRITY_FAILURE', 'conflicting-rpc'),
      accountLatestNonceRaw: ownData(evidenceObj, 'accountLatestNonce', 'INTEGRITY_FAILURE', 'conflicting-rpc'),
      escrowObservationRaw: optionalOwnData(evidenceObj, 'escrowObservation', 'INTEGRITY_FAILURE', 'conflicting-rpc').value,
      finalizedEscrowStateRaw: optionalOwnData(evidenceObj, 'finalizedEscrowState', 'INTEGRITY_FAILURE', 'conflicting-rpc').value,
      postReadHeadRaw: optionalOwnData(evidenceObj, 'postReadHead', 'INTEGRITY_FAILURE', 'conflicting-rpc').value,
      rpcConflictDetectedRaw: optionalOwnData(evidenceObj, 'rpcConflictDetected', 'INTEGRITY_FAILURE', 'conflicting-rpc').value,
      policy,
    });

    const optSuccessor = optionalOwnData(obj, 'successorOptions');
    const effects = EFFECTS[intent.action];
    const effectiveEscrowState: EscrowState | null = core.finalizedEscrowState ?? core.escrowObservation?.state ?? null;
    const escrowEffectObserved = effects !== null && effectiveEscrowState !== null && effects.includes(effectiveEscrowState);
    const exactCallMatch =
      core.tx.to !== null &&
      core.tx.to === request.to &&
      core.tx.input === request.data &&
      core.tx.value === request.value;
    const isSelfCancel =
      core.tx.to !== null &&
      core.tx.to === request.from &&
      core.tx.value === '0' &&
      core.tx.input === '0x';

    // Classification A1: Exact same target/calldata/value speed-up.
    if (exactCallMatch) {
      if (core.receipt.status === 'success' && effects !== null) {
        if (core.finalizedEscrowState !== null && !effects.includes(core.finalizedEscrowState)) {
          return abort('INTEGRITY_FAILURE', 'escrow-contradiction');
        }
        if (core.escrowObservation !== null && !effects.includes(core.escrowObservation.state)) {
          return abort('INTEGRITY_FAILURE', 'escrow-contradiction');
        }
      }
      const derivedState = core.receipt.status === 'success' ? 'finalized' : 'failed';
      const successorIntent = buildAdoptedSuccessorIntent(
        intent,
        request,
        core.tx,
        derivedState,
        optSuccessor.present ? optSuccessor.value : undefined,
      );
      const successorLink: VerifiedReplacementSuccessorLink = Object.freeze({
        replacementOf: intent.intentId,
        replacementKind: 'speedup' as const,
        matchBasis: 'exact-call' as const,
        candidateHash,
        chainId: core.chainId,
        from: core.tx.from,
        to: core.tx.to!,
        nonce: core.tx.nonce,
        input: core.tx.input,
        value: core.tx.value,
        executionStatus: core.receipt.status,
        derivedState,
        originalSendMarkedAt,
        legacyPossiblySent,
        sendMarkedAtPreserved: true as const,
        binding: intent.binding,
        action: intent.action,
        successorIntent,
      });
      return {
        ok: true,
        value: Object.freeze({
          classification: 'same-effect-replacement' as const,
          replacementKind: 'speedup' as const,
          matchBasis: 'exact-call' as const,
          originalIntentId: intent.intentId,
          originalState: intent.state,
          targetOriginalState: 'replaced' as const,
          originalSendMarkedAt,
          legacyPossiblySent,
          sendMarkedAtPreserved: true as const,
          mayAutoResubmit: false as const,
          finalityProof: core.finalityProof,
          escrowState: effectiveEscrowState,
          escrowEffectObserved,
          successorLink,
        }),
      };
    }

    // Classification A2: Non-identical calldata targeting the SAME escrow contract with verified
    // finalized escrow transition matching the intent's action and tradeId (never for `approve` or self-cancel).
    if (effects !== null && core.tx.to !== null && core.tx.to === request.to && !isSelfCancel && core.receipt.status === 'success') {
      if (core.finalizedEscrowState === null && core.escrowObservation === null) {
        return abort('UNAVAILABLE', 'missing-escrow-evidence');
      }
      const verifiedFinalizedTransition =
        core.finalizedEscrowState !== null &&
        effects.includes(core.finalizedEscrowState) &&
        core.escrowObservation !== null &&
        core.escrowObservation.finality === 'finalized' &&
        sameBinding(core.escrowObservation.binding, intent.binding) &&
        effects.includes(core.escrowObservation.state);

      if (verifiedFinalizedTransition) {
        const successorIntent = buildAdoptedSuccessorIntent(
          intent,
          request,
          core.tx,
          'finalized',
          optSuccessor.present ? optSuccessor.value : undefined,
        );
        const successorLink: VerifiedReplacementSuccessorLink = Object.freeze({
          replacementOf: intent.intentId,
          replacementKind: 'speedup' as const,
          matchBasis: 'verified-escrow-transition' as const,
          candidateHash,
          chainId: core.chainId,
          from: core.tx.from,
          to: core.tx.to,
          nonce: core.tx.nonce,
          input: core.tx.input,
          value: core.tx.value,
          executionStatus: 'success' as const,
          derivedState: 'finalized' as const,
          originalSendMarkedAt,
          legacyPossiblySent,
          sendMarkedAtPreserved: true as const,
          binding: intent.binding,
          action: intent.action,
          successorIntent,
        });
        return {
          ok: true,
          value: Object.freeze({
            classification: 'same-effect-replacement' as const,
            replacementKind: 'speedup' as const,
            matchBasis: 'verified-escrow-transition' as const,
            originalIntentId: intent.intentId,
            originalState: intent.state,
            targetOriginalState: 'replaced' as const,
            originalSendMarkedAt,
            legacyPossiblySent,
            sendMarkedAtPreserved: true as const,
            mayAutoResubmit: false as const,
            finalityProof: core.finalityProof,
            escrowState: effectiveEscrowState,
            escrowEffectObserved: true,
            successorLink,
          }),
        };
      }
      // If escrow state shows the effect but lacks full finalized binding+state proof, fail closed.
      if (
        (core.finalizedEscrowState !== null && effects.includes(core.finalizedEscrowState)) ||
        (core.escrowObservation !== null && effects.includes(core.escrowObservation.state))
      ) {
        return abort('UNAVAILABLE', 'missing-escrow-evidence');
      }
    }

    // Classification B: Proven cancellation (canonical 0-value self-transfer) or conflicting nonce replacement.
    const isProvenCancel = isSelfCancel && core.receipt.status === 'success';
    return {
      ok: true,
      value: Object.freeze({
        classification: isProvenCancel ? ('proven-cancellation' as const) : ('conflicting-nonce-replacement' as const),
        replacementKind: isProvenCancel ? ('cancel' as const) : ('conflicting-nonce' as const),
        matchBasis: 'none' as const,
        originalIntentId: intent.intentId,
        originalState: intent.state,
        targetOriginalState: 'replaced' as const,
        originalSendMarkedAt,
        legacyPossiblySent,
        sendMarkedAtPreserved: true as const,
        mayAutoResubmit: false as const,
        finalityProof: core.finalityProof,
        escrowState: effectiveEscrowState,
        escrowEffectObserved,
        successorLink: null,
      }),
    };
  } catch (error) {
    if (error instanceof VerificationAbort) {
      return Object.freeze({
        ok: false as const,
        error: createCoreError(error.code, { operationId, readOnly: error.readOnly }),
        reason: error.reason as ReplacementRejectionReason,
        mayAutoResubmit: false as const,
        sendMarkedAtPreserved: true as const,
      });
    }
    return Object.freeze({
      ok: false as const,
      error: createCoreError('INVALID_INPUT', { operationId, readOnly: true }),
      reason: 'invalid-input' as const,
      mayAutoResubmit: false as const,
      sendMarkedAtPreserved: true as const,
    });
  }
}

/**
 * Read-only async coordinator that gathers authoritative chain evidence via `EvmChainReader`
 * and delegates to `verifyExternalReplacement`. Never invokes any wallet or sends transactions.
 */
export async function adoptExternalReplacement(
  options: AdoptExternalReplacementOptions,
): Promise<ReplacementVerificationResult> {
  const operationId = createOperationId();
  const fail = (code: CoreErrorCode, reason: ReplacementRejectionReason): ReplacementVerificationResult =>
    Object.freeze({
      ok: false as const,
      error: createCoreError(code, { operationId, readOnly: true }),
      reason,
      mayAutoResubmit: false as const,
      sendMarkedAtPreserved: true as const,
    });
  try {
    const obj = safePlainObject(options);
    const reader = ownData(obj, 'reader');
    if (typeof reader !== 'object' || reader === null) return fail('INVALID_INPUT', 'invalid-input');
    const chainReader = reader as EvmChainReader;
    const optSignal = optionalOwnData(obj, 'signal');
    let signal: AbortSignal;
    if (optSignal.present && optSignal.value !== undefined) {
      const getter = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')?.get;
      let isAborted: boolean;
      try {
        isAborted = getter ? (Reflect.apply(getter, optSignal.value, []) as boolean) : false;
      } catch {
        return fail('INVALID_INPUT', 'invalid-input');
      }
      if (isAborted) return fail('CANCELLED', 'unavailable');
      signal = optSignal.value as AbortSignal;
    } else {
      signal = new AbortController().signal;
    }

    const intent = parseIntent(ownData(obj, 'intent'));
    const candidateHash = ownData(obj, 'candidateHash');
    if (typeof candidateHash !== 'string' || candidateHash.length !== 66 || !HASH.test(candidateHash)) {
      return fail('INVALID_INPUT', 'invalid-input');
    }
    const policy = parsePolicy(ownData(obj, 'policy'));
    if (intent.binding.chain !== 'evm' || intent.submission.chain !== 'evm' || intent.submission.nonce === null) {
      return fail('UNSUPPORTED_PROVIDER', 'unsupported-chain');
    }
    const request = parsePreparedRequest(intent.preparedRequest);

    const readVal = <T>(res: CoreResult<T>): T => {
      if (res.ok) return res.value;
      return abort(res.error.code, res.error.code === 'WRONG_CHAIN' ? 'wrong-chain' : 'unavailable');
    };

    const chainId = readVal(await chainReader.chainId(signal));
    if (chainId !== request.chainId) return fail('WRONG_CHAIN', 'wrong-chain');
    const latestHead = readVal(await chainReader.head('latest', signal));
    if (latestHead === null) return fail('UNAVAILABLE', 'unavailable');
    const finalizedHead = readVal(await chainReader.head('finalized', signal));
    if (finalizedHead === null) return fail('UNAVAILABLE', 'missing-finalized-head');

    const transaction = readVal(await chainReader.transaction(candidateHash, signal));
    const receipt = readVal(await chainReader.receipt(candidateHash, signal));
    const accountLatestNonce = readVal(await chainReader.transactionCount(request.from, { blockHash: latestHead.hash }, signal));

    let escrowObservation: ChainObservation | null = null;
    let finalizedEscrowState: EscrowState | null = null;
    if (EFFECTS[intent.action] !== null) {
      const obsRes = await chainReader.escrowObservation(intent.binding, { signal, generation: 0, requestSequence: 1 });
      if (!obsRes.ok) return fail(obsRes.error.code, 'unavailable');
      escrowObservation = obsRes.value;
      const finStateRes = await chainReader.escrowState(intent.binding, finalizedHead.number, signal, finalizedHead.hash);
      if (!finStateRes.ok) return fail(finStateRes.error.code, 'unavailable');
      finalizedEscrowState = finStateRes.value;
    }

    const heights = new Set<string>([latestHead.number, finalizedHead.number]);
    if (receipt !== null && isUint256Decimal(receipt.blockNumber)) heights.add(receipt.blockNumber);
    if (escrowObservation !== null && isUint256Decimal(escrowObservation.anchor.height)) {
      heights.add(escrowObservation.anchor.height);
    }
    const canonicalBlockHashes: Record<string, string | null> = Object.create(null) as Record<string, string | null>;
    for (const height of heights) {
      canonicalBlockHashes[height] = readVal(await chainReader.blockHashAt(height, signal));
    }

    const postReadHead = readVal(await chainReader.head('latest', signal));
    const optJournal = optionalOwnData(obj, 'existingJournalIntents');
    const optSuccessor = optionalOwnData(obj, 'successorOptions');

    return verifyExternalReplacement({
      intent,
      candidateHash,
      policy,
      evidence: {
        chainId,
        latestHead,
        finalizedHead,
        canonicalBlockHashes,
        transaction,
        receipt,
        accountLatestNonce,
        escrowObservation,
        finalizedEscrowState,
        postReadHead,
      },
      ...(optJournal.present && optJournal.value !== undefined ? { existingJournalIntents: optJournal.value as readonly Intent[] } : {}),
      ...(optSuccessor.present && optSuccessor.value !== undefined
        ? { successorOptions: optSuccessor.value as NonNullable<ExternalReplacementVerificationInput['successorOptions']> }
        : {}),
    });
  } catch (error) {
    if (error instanceof VerificationAbort) {
      return fail(error.code, error.reason as ReplacementRejectionReason);
    }
    return fail('UNAVAILABLE', 'unavailable');
  }
}

/** Decodes standard ERC-20 `approve(address spender, uint256 amount)` calldata when exact length matches. */
function decodeErc20ApproveCalldata(data: string): { readonly spender: string; readonly amount: bigint } | null {
  if (data.length !== 138 || !data.startsWith(ERC20_APPROVE_SELECTOR)) return null;
  const spenderWord = data.slice(10, 74);
  const amountWord = data.slice(74, 138);
  if (!/^0{24}[0-9a-f]{40}$/.test(spenderWord) || !/^[0-9a-f]{64}$/.test(amountWord)) return null;
  return Object.freeze({
    spender: `0x${spenderWord.slice(24)}`,
    amount: BigInt(`0x${amountWord}`),
  });
}

/**
 * Pure L05-2 verifier: proves whether a hashless approval intent (where wallet rejected or dropped
 * after the send boundary without returning a hash, or restored from a backup) has been decisively
 * superseded by another finalized transaction consuming its `(from, nonce)` while checking allowance
 * and escrow consistency.
 *
 * Strictly refuses value-moving actions (`fund`, `release`, `refund`) so they can never bypass
 * escrow-state verification.
 */
export function verifyHashlessApprovalNonceProof(
  input: HashlessApprovalNonceProofInput,
): HashlessApprovalNonceProofResult {
  const operationId = createOperationId();
  try {
    const obj = safePlainObject(input);
    let intent: Intent;
    try {
      intent = parseIntent(ownData(obj, 'intent'));
    } catch {
      return abort('INVALID_INPUT', 'invalid-input');
    }

    // Strict L05-2 gate: value-moving actions MUST NEVER be resolved via hashless approval nonce proof.
    if (intent.action !== 'approve') {
      return abort('INVALID_INPUT', 'value-moving-action-refused');
    }
    if (intent.binding.chain !== 'evm' || intent.submission.chain !== 'evm' || intent.submission.nonce === null) {
      return abort('UNSUPPORTED_PROVIDER', 'unsupported-chain');
    }
    if (intent.submission.hash !== null) {
      return abort('CONFLICT', 'intent-has-hash');
    }
    if (intent.state === 'finalized') {
      return abort('CONFLICT', 'already-finalized');
    }

    const request = parsePreparedRequest(intent.preparedRequest);
    if (request.from !== lower(intent.account) || request.nonce !== intent.submission.nonce || request.value !== '0') {
      return abort('INTEGRITY_FAILURE', 'invalid-input');
    }

    const optActiveProfile = optionalOwnData(obj, 'activeProfileId');
    let activeProfileId: string | undefined;
    if (optActiveProfile.present && optActiveProfile.value !== undefined) {
      if (typeof optActiveProfile.value !== 'string' || !PROFILE_ID.test(optActiveProfile.value)) {
        return abort('INVALID_INPUT', 'invalid-input');
      }
      activeProfileId = optActiveProfile.value;
    }

    // D9 Option A provenance check:
    // - v1: legacy possibly-sent (allowed)
    // - v2 with sendMarkedAt !== null: post-send boundary (allowed)
    // - v2 with sendMarkedAt === null: ONLY allowed when restored from a different profile (lost never-sent proof)
    const legacyPossiblySent = intent.version === 1;
    const originalSendMarkedAt = intent.version === 2 ? intent.sendMarkedAt : null;
    let restoredPossiblySent = false;
    if (intent.version === 2 && intent.sendMarkedAt === null) {
      if (activeProfileId === undefined) return abort('CONFLICT', 'missing-send-mark');
      if (intent.originProfileId === activeProfileId) return abort('CONFLICT', 'unmarked-local-preparation');
      restoredPossiblySent = true;
    }

    const policy = parsePolicy(ownData(obj, 'policy'));
    const core = verifyFinalizedInclusionAtNonce({
      intent,
      request,
      expectedHash: null,
      chainIdRaw: ownData(obj, 'chainId', 'INTEGRITY_FAILURE', 'conflicting-rpc'),
      latestHeadRaw: ownData(obj, 'latestHead', 'INTEGRITY_FAILURE', 'conflicting-rpc'),
      finalizedHeadRaw: ownData(obj, 'finalizedHead', 'INTEGRITY_FAILURE', 'conflicting-rpc'),
      canonicalHashesRaw: ownData(obj, 'canonicalBlockHashes', 'INTEGRITY_FAILURE', 'conflicting-rpc'),
      transactionRaw: ownData(obj, 'consumingTransaction', 'INTEGRITY_FAILURE', 'conflicting-rpc'),
      receiptRaw: ownData(obj, 'consumingReceipt', 'INTEGRITY_FAILURE', 'conflicting-rpc'),
      accountLatestNonceRaw: ownData(obj, 'accountLatestNonce', 'INTEGRITY_FAILURE', 'conflicting-rpc'),
      escrowObservationRaw: optionalOwnData(obj, 'escrowObservation', 'INTEGRITY_FAILURE', 'conflicting-rpc').value,
      finalizedEscrowStateRaw: optionalOwnData(obj, 'finalizedEscrowState', 'INTEGRITY_FAILURE', 'conflicting-rpc').value,
      postReadHeadRaw: optionalOwnData(obj, 'postReadHead', 'INTEGRITY_FAILURE', 'conflicting-rpc').value,
      rpcConflictDetectedRaw: optionalOwnData(obj, 'rpcConflictDetected', 'INTEGRITY_FAILURE', 'conflicting-rpc').value,
      policy,
    });

    const exactApprovalMatch =
      core.tx.to !== null &&
      core.tx.to === request.to &&
      core.tx.input === request.data &&
      core.tx.value === request.value;

    const outcome: HashlessApprovalProofOutcome = exactApprovalMatch
      ? core.receipt.status === 'success'
        ? 'executed-same-approval'
        : 'reverted-same-approval'
      : 'superseded-by-other-tx';

    const effectiveEscrowState: EscrowState | null = core.finalizedEscrowState ?? core.escrowObservation?.state ?? null;

    // Optional allowance consistency verification.
    let allowanceObserved: string | null = null;
    let allowanceSufficientForIntent: boolean | null = null;
    const optAllowance = optionalOwnData(obj, 'allowanceCheck');
    if (optAllowance.present && optAllowance.value !== undefined && optAllowance.value !== null) {
      const alObj = safePlainObject(optAllowance.value, 'INVALID_INPUT', 'invalid-input');
      const tokenAddress = ownData(alObj, 'tokenAddress');
      const owner = ownData(alObj, 'owner');
      const spender = ownData(alObj, 'spender');
      const observedAllowance = ownData(alObj, 'observedAllowance');
      const observedAtBlock = ownData(alObj, 'observedAtBlock');
      if (
        typeof tokenAddress !== 'string' || !ADDRESS.test(lower(tokenAddress)) ||
        typeof owner !== 'string' || !ADDRESS.test(lower(owner)) ||
        typeof spender !== 'string' || !ADDRESS.test(lower(spender)) ||
        !isUint256Decimal(observedAllowance) ||
        !isUint256Decimal(observedAtBlock)
      ) {
        return abort('INVALID_INPUT', 'invalid-input');
      }
      if (lower(tokenAddress) !== request.to || lower(owner) !== request.from) {
        return abort('INTEGRITY_FAILURE', 'allowance-mismatch');
      }
      const alBlock = BigInt(observedAtBlock);
      if (alBlock < BigInt(core.receipt.blockNumber) || alBlock > BigInt(core.latestHead.number)) {
        return abort('INTEGRITY_FAILURE', 'allowance-mismatch');
      }
      if (core.canonicalHashes.has(observedAtBlock) && core.canonicalHashes.get(observedAtBlock) === null) {
        return abort('INTEGRITY_FAILURE', 'conflicting-rpc');
      }
      allowanceObserved = observedAllowance;

      const decoded = decodeErc20ApproveCalldata(request.data);
      if (decoded !== null) {
        if (lower(spender) !== decoded.spender) {
          return abort('INTEGRITY_FAILURE', 'allowance-mismatch');
        }
        const sufficient = BigInt(observedAllowance) >= decoded.amount;
        allowanceSufficientForIntent = sufficient;
        // If the exact approval succeeded and the escrow is still absent (never spent), an observed
        // allowance strictly below the approved amount at the exact inclusion block is contradictory.
        if (
          outcome === 'executed-same-approval' &&
          decoded.amount > 0n &&
          alBlock === BigInt(core.receipt.blockNumber) &&
          effectiveEscrowState === 'absent' &&
          !sufficient
        ) {
          return abort('INTEGRITY_FAILURE', 'allowance-contradiction');
        }
      }
    }

    const provenSuperseded = outcome === 'superseded-by-other-tx';
    const provenNeverIncluded = outcome === 'superseded-by-other-tx';
    const derivedIntentState = outcome === 'executed-same-approval' ? 'finalized' : 'failed';
    const discoveredHash = exactApprovalMatch ? core.tx.hash : null;

    return {
      ok: true,
      value: Object.freeze({
        outcome,
        intentId: intent.intentId,
        provenSuperseded,
        provenNeverIncluded,
        derivedIntentState,
        discoveredHash,
        consumingTransactionHash: core.tx.hash,
        originalSendMarkedAt,
        legacyPossiblySent,
        restoredPossiblySent,
        sendMarkedAtPreserved: true as const,
        mayAutoResubmit: false as const,
        finalityProof: core.finalityProof,
        escrowState: effectiveEscrowState,
        allowanceObserved,
        allowanceSufficientForIntent,
      }),
    };
  } catch (error) {
    if (error instanceof VerificationAbort) {
      return Object.freeze({
        ok: false as const,
        error: createCoreError(error.code, { operationId, readOnly: error.readOnly }),
        reason: error.reason as HashlessApprovalProofRejectionReason,
        mayAutoResubmit: false as const,
        sendMarkedAtPreserved: true as const,
      });
    }
    return Object.freeze({
      ok: false as const,
      error: createCoreError('INVALID_INPUT', { operationId, readOnly: true }),
      reason: 'invalid-input' as const,
      mayAutoResubmit: false as const,
      sendMarkedAtPreserved: true as const,
    });
  }
}
