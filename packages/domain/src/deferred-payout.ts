/**
 * Independent deferred-payout reconciliation and unsigned withdrawal plan verification for BasicEscrow.
 *
 * Architectural invariants:
 * - Strictly separates (1) an individual trade's original deferred settlement event (`PayoutDeferred`),
 *   (2) execution gas fee paid by the withdrawal caller, and (3) aggregate recipient credit (`pendingWithdrawals` / `creditOf`).
 * - A change or drop in aggregate `creditOf` ALONE (even down to 0) NEVER establishes withdrawal of an individual trade
 *   without matching verified `Withdrawn` receipt/event evidence causally ordered after the trade's settlement.
 * - Anyone may prepare or submit a withdrawal transaction, paying execution gas themselves, but the payout destination
 *   is immutable and locked on-chain to the original trade recipient (`buyer` on release, `seller` on refund).
 * - Read-only domain logic: no signing, submission, RPC calls, Node builtins, or browser globals.
 */
import { parseTradeBinding, type CoreErrorCode, type CoreResult, type TradeBinding } from '../../schemas/index.ts';
import { createCoreError, createOperationId } from './errors.ts';

/** Exact 4-byte ABI selector for BasicEscrow `withdraw(address,address)`. */
export const WITHDRAW_FUNCTION_SELECTOR = 'f940e385';
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const HEX32_RAW = /^[0-9a-f]{64}$/;
const HEX32_PREF = /^0x[0-9a-f]{64}$/;
const CANONICAL_UINT = /^(0|[1-9][0-9]{0,77})$/;
const U256_MAX = (1n << 256n) - 1n;

export type PayoutFinality = 'pending' | 'confirmed' | 'finalized';
export type SettlementDisposition = 'released' | 'refunded';

export interface DeferredSettlementEvent {
  readonly tradeId: string;
  readonly disposition: SettlementDisposition;
  readonly recipient: string;
  /** Zero address for native asset, or lowercase ERC-20 token address. */
  readonly asset: string;
  readonly principal: string;
  readonly settlementBlock: string;
  readonly settlementTxHash: string;
  readonly settlementLogIndex?: number;
}

export interface AggregateCreditSnapshot {
  readonly recipient: string;
  readonly asset: string;
  /** Aggregate `pendingWithdrawals(recipient, asset)` across all deferred trades for this pair. */
  readonly creditOf: string;
  readonly observedBlock: string;
  readonly finality: PayoutFinality;
  /** Optional earlier aggregate `creditOf` observation; a drop here never proves an individual trade was withdrawn. */
  readonly priorCreditOf?: string;
}

export interface VerifiedWithdrawnReceipt {
  readonly recipient: string;
  readonly caller: string;
  readonly asset: string;
  readonly withdrawnAmount: string;
  readonly withdrawalBlock: string;
  readonly withdrawalTxHash: string;
  readonly withdrawalLogIndex?: number;
  /** Execution gas fee paid by `caller` (wei). Strictly separate from trade principal and aggregate credit. */
  readonly executionGasFeeWei: string;
  readonly finality: PayoutFinality;
}

export interface ReconcileDeferredPayoutInput {
  readonly binding: TradeBinding;
  readonly escrowAddress: string;
  /** Original `PayoutDeferred` event for this trade, or `null` when push settlement succeeded directly. */
  readonly deferredEvent: DeferredSettlementEvent | null;
  /** Set `true` only when finalized terminal settlement succeeded via push with no `PayoutDeferred` event. */
  readonly pushSettled?: boolean;
  readonly aggregateCredit: AggregateCreditSnapshot;
  /** Independently verified `Withdrawn` receipt/event, or `null` if none observed. */
  readonly withdrawalReceipt: VerifiedWithdrawnReceipt | null;
}

export type DeferredPayoutStatus =
  | 'push-settled'
  | 'deferred-pending'
  | 'withdrawn-provisional'
  | 'withdrawn-finalized'
  | 'credit-change-unproven';

export type DeferredPayoutReason =
  | 'direct-push-completed'
  | 'deferred-credit-awaiting-withdrawal'
  | 'withdrawn-receipt-unfinalized'
  | 'withdrawn-receipt-finalized'
  | 'aggregate-credit-dropped-without-withdrawn-receipt'
  | 'withdrawn-receipt-predates-settlement'
  | 'same-block-order-ambiguous'
  | 'credit-observation-predates-settlement';

export interface DeferredPayoutReconciliation {
  readonly binding: TradeBinding;
  readonly escrowAddress: string;
  readonly status: DeferredPayoutStatus;
  readonly reason: DeferredPayoutReason;
  /** Strictly separated original deferred settlement event for this single trade. */
  readonly tradeSettlement: Readonly<{
    readonly tradeId: string;
    readonly disposition: SettlementDisposition;
    readonly recipient: string;
    readonly asset: string;
    readonly principal: string;
    readonly settlementBlock: string;
    readonly settlementTxHash: string;
  }> | null;
  /** Strictly separated aggregate recipient credit (`creditOf`), never attributed wholesale to one trade. */
  readonly aggregateCredit: Readonly<{
    readonly recipient: string;
    readonly asset: string;
    readonly creditOf: string;
    readonly priorCreditOf: string | null;
    readonly observedBlock: string;
    readonly finality: PayoutFinality;
    readonly aggregateIncludesOtherTrades: boolean;
    readonly aggregateCreditDropped: boolean;
  }>;
  /** Strictly separated caller execution fee accounting. */
  readonly callerExecutionFee: Readonly<{
    readonly caller: string | null;
    readonly executionGasFeeWei: string | null;
    readonly callerIsThirdParty: boolean | null;
    readonly separateFromPrincipal: true;
  }>;
  /** Independently verified `Withdrawn` event/receipt evidence. */
  readonly withdrawalEvidence: Readonly<{
    readonly receiptVerified: boolean;
    readonly withdrawalTxHash: string | null;
    readonly withdrawalBlock: string | null;
    readonly withdrawnAmount: string | null;
    readonly finality: PayoutFinality | null;
    readonly coversTradePrincipal: boolean;
    readonly aggregateDrain: boolean;
    readonly otherTradesPortionBaseUnits: string;
  }>;
  /** True ONLY when a verified, causally-subsequent, finalized `Withdrawn` receipt establishes payout. */
  readonly canClaimIndividualTradeWithdrawn: boolean;
  /** Invariant marker: aggregate `creditOf` balance changes alone never establish individual trade withdrawal. */
  readonly creditDeltaAloneInsufficient: true;
  /** Evidence retention guard: keep payout recovery records until delivery is finalized. */
  readonly retainEvidenceGuard: boolean;
  readonly withdrawalRequired: boolean;
  readonly economicPreparationAllowed: false;
}

export interface UnsignedWithdrawalPlan {
  readonly chainId: string;
  readonly from: string;
  readonly to: string;
  readonly data: string;
  readonly value: string;
  readonly recipient: string;
  readonly asset: string;
  readonly estimatedGasFeeWei?: string;
}

export interface VerifyUnsignedWithdrawalPlanInput {
  readonly binding: TradeBinding;
  readonly expectedChainId: string;
  readonly expectedEscrowAddress: string;
  readonly deferredEvent: DeferredSettlementEvent;
  readonly aggregateCredit: AggregateCreditSnapshot;
  readonly plan: UnsignedWithdrawalPlan;
}

export interface VerifiedUnsignedWithdrawalPlan {
  readonly binding: TradeBinding;
  readonly chainId: string;
  readonly escrowAddress: string;
  readonly callerAddress: string;
  readonly callerIsThirdParty: boolean;
  readonly recipient: string;
  readonly asset: string;
  readonly calldata: string;
  readonly valueWei: '0';
  readonly tradePrincipalBaseUnits: string;
  readonly totalAggregateCreditBaseUnits: string;
  readonly otherTradesPortionBaseUnits: string;
  readonly willDrainAggregateCredit: boolean;
  readonly estimatedGasFeeWei: string | null;
  readonly gasFeeSeparateFromPrincipal: true;
  readonly destinationLockedToOriginalRecipient: true;
  readonly callerCanRedirectDestination: false;
  readonly authorizesSubmission: false;
  readonly economicPreparationAllowed: false;
}

class DomainReject extends Error {
  readonly code: CoreErrorCode;
  constructor(code: CoreErrorCode) { super('Deferred payout check refused.'); this.code = code; }
}
const fail = (code: CoreErrorCode): never => { throw new DomainReject(code); };

function ownObject(input: unknown, required: readonly string[], optional: readonly string[] = []): Readonly<Record<string, unknown>> {
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail('INVALID_INPUT');
    const proto = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return fail('INVALID_INPUT');
    const allowed = new Set([...required, ...optional]);
    const keys = Reflect.ownKeys(input);
    if (keys.some(key => typeof key !== 'string' || !allowed.has(key))) return fail('INVALID_INPUT');
    const out = Object.create(null) as Record<string, unknown>;
    for (const key of keys as string[]) {
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return fail('INVALID_INPUT');
      out[key] = descriptor.value;
    }
    for (const key of required) if (!Object.hasOwn(out, key)) return fail('INVALID_INPUT');
    return Object.freeze(out);
  } catch { return fail('INVALID_INPUT'); }
}

function parseAddress(input: unknown, allowZero = false): string {
  if (typeof input !== 'string' || !ADDRESS.test(input)) return fail('INVALID_INPUT');
  if (!allowZero && input === ZERO_ADDRESS) return fail('INVALID_INPUT');
  return input;
}
function parseHex32Raw(input: unknown): string {
  if (typeof input !== 'string' || !HEX32_RAW.test(input)) return fail('INVALID_INPUT');
  return input;
}
function parseHex32Prefixed(input: unknown): string {
  if (typeof input !== 'string' || !HEX32_PREF.test(input)) return fail('INVALID_INPUT');
  return input;
}
function parseUint256(input: unknown, positive = false): bigint {
  if (typeof input !== 'string' || !CANONICAL_UINT.test(input)) return fail('INVALID_INPUT');
  const value = BigInt(input);
  if (value > U256_MAX || (positive && value === 0n)) return fail('INVALID_INPUT');
  return value;
}
function parseFinality(input: unknown): PayoutFinality {
  if (input !== 'pending' && input !== 'confirmed' && input !== 'finalized') return fail('INVALID_INPUT');
  return input;
}
function parseOptionalLogIndex(input: unknown): number | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < 0) return fail('INVALID_INPUT');
  return input;
}

function parseDeferredEvent(input: unknown): DeferredSettlementEvent {
  const raw = ownObject(
    input,
    ['tradeId', 'disposition', 'recipient', 'asset', 'principal', 'settlementBlock', 'settlementTxHash'],
    ['settlementLogIndex'],
  );
  const disposition = raw.disposition;
  if (disposition !== 'released' && disposition !== 'refunded') return fail('INVALID_INPUT');
  const tradeId = parseHex32Raw(raw.tradeId);
  const recipient = parseAddress(raw.recipient, false);
  const asset = parseAddress(raw.asset, true);
  const principal = parseUint256(raw.principal, true).toString();
  const settlementBlock = parseUint256(raw.settlementBlock, true).toString();
  const settlementTxHash = parseHex32Prefixed(raw.settlementTxHash);
  const settlementLogIndex = parseOptionalLogIndex(raw.settlementLogIndex);
  return Object.freeze(settlementLogIndex === undefined
    ? { tradeId, disposition, recipient, asset, principal, settlementBlock, settlementTxHash }
    : { tradeId, disposition, recipient, asset, principal, settlementBlock, settlementTxHash, settlementLogIndex });
}

function parseAggregateCredit(input: unknown): AggregateCreditSnapshot {
  const raw = ownObject(input, ['recipient', 'asset', 'creditOf', 'observedBlock', 'finality'], ['priorCreditOf']);
  const recipient = parseAddress(raw.recipient, false);
  const asset = parseAddress(raw.asset, true);
  const creditOf = parseUint256(raw.creditOf, false).toString();
  const observedBlock = parseUint256(raw.observedBlock, false).toString();
  const finality = parseFinality(raw.finality);
  const priorCreditOf = raw.priorCreditOf === undefined ? undefined : parseUint256(raw.priorCreditOf, false).toString();
  return Object.freeze(priorCreditOf === undefined
    ? { recipient, asset, creditOf, observedBlock, finality }
    : { recipient, asset, creditOf, observedBlock, finality, priorCreditOf });
}

function parseWithdrawnReceipt(input: unknown): VerifiedWithdrawnReceipt {
  const raw = ownObject(
    input,
    ['recipient', 'caller', 'asset', 'withdrawnAmount', 'withdrawalBlock', 'withdrawalTxHash', 'executionGasFeeWei', 'finality'],
    ['withdrawalLogIndex'],
  );
  const recipient = parseAddress(raw.recipient, false);
  const caller = parseAddress(raw.caller, false);
  const asset = parseAddress(raw.asset, true);
  const withdrawnAmount = parseUint256(raw.withdrawnAmount, true).toString();
  const withdrawalBlock = parseUint256(raw.withdrawalBlock, true).toString();
  const withdrawalTxHash = parseHex32Prefixed(raw.withdrawalTxHash);
  const executionGasFeeWei = parseUint256(raw.executionGasFeeWei, false).toString();
  const finality = parseFinality(raw.finality);
  const withdrawalLogIndex = parseOptionalLogIndex(raw.withdrawalLogIndex);
  return Object.freeze(withdrawalLogIndex === undefined
    ? { recipient, caller, asset, withdrawnAmount, withdrawalBlock, withdrawalTxHash, executionGasFeeWei, finality }
    : { recipient, caller, asset, withdrawnAmount, withdrawalBlock, withdrawalTxHash, withdrawalLogIndex, executionGasFeeWei, finality });
}

/** Pure canonical calldata encoding for BasicEscrow `withdraw(address recipient, address token)`. */
export function expectedWithdrawCalldata(recipient: string, asset: string): string {
  const rec = parseAddress(recipient, false);
  const tok = parseAddress(asset, true);
  return `0x${WITHDRAW_FUNCTION_SELECTOR}${'0'.repeat(24)}${rec.slice(2)}${'0'.repeat(24)}${tok.slice(2)}`;
}

/**
 * Reconciles an individual trade's deferred payout state against aggregate `creditOf` and any independently verified
 * `Withdrawn` receipt. Never attributes aggregate credit balance changes alone as proof of individual trade withdrawal.
 */
export function reconcileDeferredPayout(input: ReconcileDeferredPayoutInput): CoreResult<Readonly<DeferredPayoutReconciliation>> {
  const failure = (code: CoreErrorCode): CoreResult<never> =>
    Object.freeze({ ok: false, error: createCoreError(code, { operationId: createOperationId(), readOnly: true }) });
  try {
    const raw = ownObject(input, ['binding', 'escrowAddress', 'deferredEvent', 'aggregateCredit', 'withdrawalReceipt'], ['pushSettled']);
    const binding = parseTradeBinding(raw.binding);
    if (binding.chain !== 'evm') return failure('UNSUPPORTED_PROVIDER');
    parseHex32Raw(binding.tradeId);
    const escrowAddress = parseAddress(raw.escrowAddress, false);
    const pushSettled = raw.pushSettled === undefined ? false
      : typeof raw.pushSettled === 'boolean' ? raw.pushSettled : fail('INVALID_INPUT');
    const aggregate = parseAggregateCredit(raw.aggregateCredit);
    const deferred = raw.deferredEvent === null ? null : parseDeferredEvent(raw.deferredEvent);
    const receipt = raw.withdrawalReceipt === null ? null : parseWithdrawnReceipt(raw.withdrawalReceipt);

    if (deferred !== null && pushSettled) return failure('INTEGRITY_FAILURE');
    if (deferred === null && !pushSettled) return failure('INVALID_INPUT');

    const currentCredit = BigInt(aggregate.creditOf);
    const priorCredit = aggregate.priorCreditOf === undefined ? null : BigInt(aggregate.priorCreditOf);
    const aggregateCreditDropped = priorCredit !== null && currentCredit < priorCredit;

    // Case 1: Direct push settlement (never deferred). Any aggregate credit belongs solely to other trades.
    if (deferred === null) {
      return Object.freeze({
        ok: true,
        value: Object.freeze({
          binding,
          escrowAddress,
          status: 'push-settled' as const,
          reason: 'direct-push-completed' as const,
          tradeSettlement: null,
          aggregateCredit: Object.freeze({
            recipient: aggregate.recipient,
            asset: aggregate.asset,
            creditOf: aggregate.creditOf,
            priorCreditOf: aggregate.priorCreditOf ?? null,
            observedBlock: aggregate.observedBlock,
            finality: aggregate.finality,
            aggregateIncludesOtherTrades: currentCredit > 0n,
            aggregateCreditDropped,
          }),
          callerExecutionFee: Object.freeze({
            caller: null,
            executionGasFeeWei: null,
            callerIsThirdParty: null,
            separateFromPrincipal: true as const,
          }),
          withdrawalEvidence: Object.freeze({
            receiptVerified: false,
            withdrawalTxHash: null,
            withdrawalBlock: null,
            withdrawnAmount: null,
            finality: null,
            coversTradePrincipal: false,
            aggregateDrain: false,
            otherTradesPortionBaseUnits: '0',
          }),
          canClaimIndividualTradeWithdrawn: false,
          creditDeltaAloneInsufficient: true as const,
          retainEvidenceGuard: false,
          withdrawalRequired: false,
          economicPreparationAllowed: false as const,
        }),
      });
    }

    // Bind deferred event to trade binding and aggregate credit identity.
    if (deferred.tradeId !== binding.tradeId) return failure('CONFLICT');
    if (aggregate.recipient !== deferred.recipient || aggregate.asset !== deferred.asset) return failure('INTEGRITY_FAILURE');

    const principal = BigInt(deferred.principal);
    const settlementBlock = BigInt(deferred.settlementBlock);
    const observedBlock = BigInt(aggregate.observedBlock);
    const tradeSettlement = Object.freeze({
      tradeId: deferred.tradeId,
      disposition: deferred.disposition,
      recipient: deferred.recipient,
      asset: deferred.asset,
      principal: deferred.principal,
      settlementBlock: deferred.settlementBlock,
      settlementTxHash: deferred.settlementTxHash,
    });

    const emptyFee = Object.freeze({
      caller: null,
      executionGasFeeWei: null,
      callerIsThirdParty: null,
      separateFromPrincipal: true as const,
    });
    const emptyWithdrawal = Object.freeze({
      receiptVerified: false,
      withdrawalTxHash: null,
      withdrawalBlock: null,
      withdrawnAmount: null,
      finality: null,
      coversTradePrincipal: false,
      aggregateDrain: false,
      otherTradesPortionBaseUnits: '0',
    });

    // Case 2: No verified Withdrawn receipt supplied.
    if (receipt === null) {
      if (observedBlock < settlementBlock) {
        return Object.freeze({
          ok: true,
          value: Object.freeze({
            binding,
            escrowAddress,
            status: 'credit-change-unproven' as const,
            reason: 'credit-observation-predates-settlement' as const,
            tradeSettlement,
            aggregateCredit: Object.freeze({
              recipient: aggregate.recipient,
              asset: aggregate.asset,
              creditOf: aggregate.creditOf,
              priorCreditOf: aggregate.priorCreditOf ?? null,
              observedBlock: aggregate.observedBlock,
              finality: aggregate.finality,
              aggregateIncludesOtherTrades: currentCredit > principal,
              aggregateCreditDropped,
            }),
            callerExecutionFee: emptyFee,
            withdrawalEvidence: emptyWithdrawal,
            canClaimIndividualTradeWithdrawn: false,
            creditDeltaAloneInsufficient: true as const,
            retainEvidenceGuard: true,
            withdrawalRequired: false,
            economicPreparationAllowed: false as const,
          }),
        });
      }

      if (currentCredit >= principal) {
        return Object.freeze({
          ok: true,
          value: Object.freeze({
            binding,
            escrowAddress,
            status: 'deferred-pending' as const,
            reason: 'deferred-credit-awaiting-withdrawal' as const,
            tradeSettlement,
            aggregateCredit: Object.freeze({
              recipient: aggregate.recipient,
              asset: aggregate.asset,
              creditOf: aggregate.creditOf,
              priorCreditOf: aggregate.priorCreditOf ?? null,
              observedBlock: aggregate.observedBlock,
              finality: aggregate.finality,
              aggregateIncludesOtherTrades: currentCredit > principal,
              aggregateCreditDropped,
            }),
            callerExecutionFee: emptyFee,
            withdrawalEvidence: emptyWithdrawal,
            canClaimIndividualTradeWithdrawn: false,
            creditDeltaAloneInsufficient: true as const,
            retainEvidenceGuard: true,
            withdrawalRequired: true,
            economicPreparationAllowed: false as const,
          }),
        });
      }

      // CRITICAL INVARIANT: aggregate creditOf fell below principal (even to 0),
      // yet NO verified Withdrawn receipt exists. NEVER mark the individual trade withdrawn.
      return Object.freeze({
        ok: true,
        value: Object.freeze({
          binding,
          escrowAddress,
          status: 'credit-change-unproven' as const,
          reason: 'aggregate-credit-dropped-without-withdrawn-receipt' as const,
          tradeSettlement,
          aggregateCredit: Object.freeze({
            recipient: aggregate.recipient,
            asset: aggregate.asset,
            creditOf: aggregate.creditOf,
            priorCreditOf: aggregate.priorCreditOf ?? null,
            observedBlock: aggregate.observedBlock,
            finality: aggregate.finality,
            aggregateIncludesOtherTrades: false,
            aggregateCreditDropped: aggregateCreditDropped || currentCredit < principal,
          }),
          callerExecutionFee: emptyFee,
          withdrawalEvidence: emptyWithdrawal,
          canClaimIndividualTradeWithdrawn: false,
          creditDeltaAloneInsufficient: true as const,
          retainEvidenceGuard: true,
          withdrawalRequired: false,
          economicPreparationAllowed: false as const,
        }),
      });
    }

    // Case 3: Verified Withdrawn receipt supplied — strictly validate identity, causal order, amount, and finality.
    if (receipt.recipient !== deferred.recipient || receipt.asset !== deferred.asset) return failure('INTEGRITY_FAILURE');
    const withdrawalBlock = BigInt(receipt.withdrawalBlock);
    const withdrawnAmount = BigInt(receipt.withdrawnAmount);

    if (withdrawalBlock < settlementBlock) {
      return Object.freeze({
        ok: true,
        value: Object.freeze({
          binding,
          escrowAddress,
          status: 'credit-change-unproven' as const,
          reason: 'withdrawn-receipt-predates-settlement' as const,
          tradeSettlement,
          aggregateCredit: Object.freeze({
            recipient: aggregate.recipient,
            asset: aggregate.asset,
            creditOf: aggregate.creditOf,
            priorCreditOf: aggregate.priorCreditOf ?? null,
            observedBlock: aggregate.observedBlock,
            finality: aggregate.finality,
            aggregateIncludesOtherTrades: currentCredit > principal,
            aggregateCreditDropped,
          }),
          callerExecutionFee: emptyFee,
          withdrawalEvidence: emptyWithdrawal,
          canClaimIndividualTradeWithdrawn: false,
          creditDeltaAloneInsufficient: true as const,
          retainEvidenceGuard: true,
          withdrawalRequired: observedBlock >= settlementBlock && currentCredit >= principal,
          economicPreparationAllowed: false as const,
        }),
      });
    }

    if (withdrawalBlock === settlementBlock) {
      if (deferred.settlementLogIndex === undefined || receipt.withdrawalLogIndex === undefined) {
        return Object.freeze({
          ok: true,
          value: Object.freeze({
            binding,
            escrowAddress,
            status: 'credit-change-unproven' as const,
            reason: 'same-block-order-ambiguous' as const,
            tradeSettlement,
            aggregateCredit: Object.freeze({
              recipient: aggregate.recipient,
              asset: aggregate.asset,
              creditOf: aggregate.creditOf,
              priorCreditOf: aggregate.priorCreditOf ?? null,
              observedBlock: aggregate.observedBlock,
              finality: aggregate.finality,
              aggregateIncludesOtherTrades: currentCredit > principal,
              aggregateCreditDropped,
            }),
            callerExecutionFee: emptyFee,
            withdrawalEvidence: emptyWithdrawal,
            canClaimIndividualTradeWithdrawn: false,
            creditDeltaAloneInsufficient: true as const,
            retainEvidenceGuard: true,
            withdrawalRequired: false,
            economicPreparationAllowed: false as const,
          }),
        });
      }
      if (receipt.withdrawalLogIndex <= deferred.settlementLogIndex) {
        return Object.freeze({
          ok: true,
          value: Object.freeze({
            binding,
            escrowAddress,
            status: 'credit-change-unproven' as const,
            reason: 'withdrawn-receipt-predates-settlement' as const,
            tradeSettlement,
            aggregateCredit: Object.freeze({
              recipient: aggregate.recipient,
              asset: aggregate.asset,
              creditOf: aggregate.creditOf,
              priorCreditOf: aggregate.priorCreditOf ?? null,
              observedBlock: aggregate.observedBlock,
              finality: aggregate.finality,
              aggregateIncludesOtherTrades: currentCredit > principal,
              aggregateCreditDropped,
            }),
            callerExecutionFee: emptyFee,
            withdrawalEvidence: emptyWithdrawal,
            canClaimIndividualTradeWithdrawn: false,
            creditDeltaAloneInsufficient: true as const,
            retainEvidenceGuard: true,
            withdrawalRequired: currentCredit >= principal,
            economicPreparationAllowed: false as const,
          }),
        });
      }
    }

    // BasicEscrow drains the full pendingWithdrawals[recipient][asset] balance in one call;
    // a subsequent Withdrawn amount smaller than this trade's principal is an integrity contradiction.
    if (withdrawnAmount < principal) return failure('INTEGRITY_FAILURE');

    const otherPortion = withdrawnAmount - principal;
    const finalized = receipt.finality === 'finalized';

    return Object.freeze({
      ok: true,
      value: Object.freeze({
        binding,
        escrowAddress,
        status: finalized ? ('withdrawn-finalized' as const) : ('withdrawn-provisional' as const),
        reason: finalized ? ('withdrawn-receipt-finalized' as const) : ('withdrawn-receipt-unfinalized' as const),
        tradeSettlement,
        aggregateCredit: Object.freeze({
          recipient: aggregate.recipient,
          asset: aggregate.asset,
          creditOf: aggregate.creditOf,
          priorCreditOf: aggregate.priorCreditOf ?? null,
          observedBlock: aggregate.observedBlock,
          finality: aggregate.finality,
          aggregateIncludesOtherTrades: currentCredit > 0n || otherPortion > 0n,
          aggregateCreditDropped,
        }),
        callerExecutionFee: Object.freeze({
          caller: receipt.caller,
          executionGasFeeWei: receipt.executionGasFeeWei,
          callerIsThirdParty: receipt.caller !== deferred.recipient,
          separateFromPrincipal: true as const,
        }),
        withdrawalEvidence: Object.freeze({
          receiptVerified: true,
          withdrawalTxHash: receipt.withdrawalTxHash,
          withdrawalBlock: receipt.withdrawalBlock,
          withdrawnAmount: receipt.withdrawnAmount,
          finality: receipt.finality,
          coversTradePrincipal: true,
          aggregateDrain: otherPortion > 0n,
          otherTradesPortionBaseUnits: otherPortion.toString(),
        }),
        canClaimIndividualTradeWithdrawn: finalized,
        creditDeltaAloneInsufficient: true as const,
        retainEvidenceGuard: !finalized,
        withdrawalRequired: false,
        economicPreparationAllowed: false as const,
      }),
    });
  } catch (error) {
    return failure(error instanceof DomainReject ? error.code : 'INVALID_INPUT');
  }
}

/**
 * Independently verifies an unsigned `withdraw(recipient, asset)` transaction plan against the trade's
 * deferred settlement event and aggregate credit snapshot.
 * Enforces that caller (`from`) may be a third party paying execution gas, while calldata and payout destination
 * remain strictly locked to the original trade recipient and asset.
 */
export function verifyUnsignedWithdrawalPlan(
  input: VerifyUnsignedWithdrawalPlanInput,
): CoreResult<Readonly<VerifiedUnsignedWithdrawalPlan>> {
  const failure = (code: CoreErrorCode): CoreResult<never> =>
    Object.freeze({ ok: false, error: createCoreError(code, { operationId: createOperationId(), readOnly: true }) });
  try {
    const raw = ownObject(input, ['binding', 'expectedChainId', 'expectedEscrowAddress', 'deferredEvent', 'aggregateCredit', 'plan']);
    const binding = parseTradeBinding(raw.binding);
    if (binding.chain !== 'evm') return failure('UNSUPPORTED_PROVIDER');
    parseHex32Raw(binding.tradeId);
    const expectedChainId = parseUint256(raw.expectedChainId, true).toString();
    const expectedEscrow = parseAddress(raw.expectedEscrowAddress, false);
    const deferred = parseDeferredEvent(raw.deferredEvent);
    const aggregate = parseAggregateCredit(raw.aggregateCredit);
    const planRaw = ownObject(raw.plan, ['chainId', 'from', 'to', 'data', 'value', 'recipient', 'asset'], ['estimatedGasFeeWei']);

    if (deferred.tradeId !== binding.tradeId) return failure('CONFLICT');
    if (aggregate.recipient !== deferred.recipient || aggregate.asset !== deferred.asset) return failure('INTEGRITY_FAILURE');

    const planChainId = parseUint256(planRaw.chainId, true).toString();
    if (planChainId !== expectedChainId) return failure('WRONG_CHAIN');
    const caller = parseAddress(planRaw.from, false);
    const planTo = parseAddress(planRaw.to, false);
    if (planTo !== expectedEscrow) return failure('INTEGRITY_FAILURE');
    const planValue = parseUint256(planRaw.value, false);
    if (planValue !== 0n) return failure('INTEGRITY_FAILURE');

    const planRecipient = parseAddress(planRaw.recipient, false);
    const planAsset = parseAddress(planRaw.asset, true);
    if (planRecipient !== deferred.recipient || planAsset !== deferred.asset) return failure('UNAUTHORIZED');

    if (typeof planRaw.data !== 'string' || !/^0x[0-9a-f]{136}$/.test(planRaw.data)) return failure('INTEGRITY_FAILURE');
    const expectedData = expectedWithdrawCalldata(deferred.recipient, deferred.asset);
    if (planRaw.data !== expectedData) return failure('INTEGRITY_FAILURE');

    const estimatedGasFeeWei = planRaw.estimatedGasFeeWei === undefined
      ? null
      : parseUint256(planRaw.estimatedGasFeeWei, false).toString();

    const principal = BigInt(deferred.principal);
    const totalCredit = BigInt(aggregate.creditOf);
    if (BigInt(aggregate.observedBlock) < BigInt(deferred.settlementBlock)) return failure('CONFLICT');
    if (totalCredit === 0n || totalCredit < principal) return failure('CONFLICT');

    const otherPortion = totalCredit - principal;
    return Object.freeze({
      ok: true,
      value: Object.freeze({
        binding,
        chainId: expectedChainId,
        escrowAddress: expectedEscrow,
        callerAddress: caller,
        callerIsThirdParty: caller !== deferred.recipient,
        recipient: deferred.recipient,
        asset: deferred.asset,
        calldata: expectedData,
        valueWei: '0' as const,
        tradePrincipalBaseUnits: deferred.principal,
        totalAggregateCreditBaseUnits: aggregate.creditOf,
        otherTradesPortionBaseUnits: otherPortion.toString(),
        willDrainAggregateCredit: otherPortion > 0n,
        estimatedGasFeeWei,
        gasFeeSeparateFromPrincipal: true as const,
        destinationLockedToOriginalRecipient: true as const,
        callerCanRedirectDestination: false as const,
        authorizesSubmission: false as const,
        economicPreparationAllowed: false as const,
      }),
    });
  } catch (error) {
    return failure(error instanceof DomainReject ? error.code : 'INVALID_INPUT');
  }
}
