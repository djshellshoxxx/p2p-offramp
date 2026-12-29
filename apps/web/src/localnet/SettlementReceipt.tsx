import { useContext, useState } from 'react';
import {
  EVM_ZERO_ADDRESS,
  reconcileDeferredPayout,
  type DeferredPayoutReconciliation,
  type DeferredPayoutStatus,
  type VerifiedWithdrawnReceipt,
} from '../../../../packages/domain/index.ts';
import { formatExactBaseUnits } from '../ui/trade/review-field-format.ts';
import { tradeMessages as t } from '../ui/trade/trade-messages.ts';
import { LocalnetAssetsContext, LocalnetEscrowAddressContext } from './LocalnetTradeFacts.tsx';
import type { LocalnetSettlement, LocalnetTradeView } from './protocol.ts';

const EVM_ADDRESS = /^0x[0-9a-f]{40}$/;
// Internal-only placeholder used solely when a localnet trade snapshot omits the deployment address; never displayed.
const DISPLAY_ESCROW_PLACEHOLDER = `0x${'0'.repeat(39)}1`;

const RECONCILIATION_STATUS_LABEL: Readonly<Record<DeferredPayoutStatus, string>> = Object.freeze({
  'push-settled': 'Direct push settlement (not deferred)',
  'deferred-pending': 'Deferred credit awaiting separate withdrawal',
  'withdrawn-provisional': 'Withdrawal observed (unfinalized — keep evidence)',
  'withdrawn-finalized': 'Deferred credit withdrawn (finalized)',
  'credit-change-unproven': 'Aggregate credit change unproven (withdrawal not established)',
});

export interface LocalnetSettlementReconcileOptions {
  readonly assetAddress?: string | null | undefined;
  readonly escrowAddress?: string | undefined;
  readonly priorCreditOf?: string | undefined;
  readonly withdrawalReceipt?: VerifiedWithdrawnReceipt | null | undefined;
}

/**
 * Pure display-only bridge from a verified localnet settlement receipt to `packages/domain`'s
 * `reconcileDeferredPayout`, strictly separating execution fee, individual trade deferred credit,
 * and aggregate `pendingWithdrawals` balance. Never grants signing or withdrawal authority.
 */
export function reconcileLocalnetSettlement(
  trade: LocalnetTradeView,
  receipt: LocalnetSettlement,
  options: LocalnetSettlementReconcileOptions = {},
): Readonly<DeferredPayoutReconciliation> | null {
  const disposition = receipt.state === 'released' || receipt.state === 'refunded'
    ? receipt.state
    : trade.chainState === 'released' || trade.chainState === 'refunded'
      ? trade.chainState
      : null;
  if (disposition === null) return null;

  const rawToken = (options.assetAddress ?? trade.approval?.token)?.toLowerCase();
  const asset = rawToken && EVM_ADDRESS.test(rawToken) ? rawToken : EVM_ZERO_ADDRESS;
  const rawEscrow = (options.escrowAddress ?? trade.approval?.spender)?.toLowerCase();
  const escrowAddress = rawEscrow && EVM_ADDRESS.test(rawEscrow) && rawEscrow !== EVM_ZERO_ADDRESS
    ? rawEscrow
    : DISPLAY_ESCROW_PLACEHOLDER;
  const recipient = receipt.recipient.toLowerCase();

  const aggregateCredit = {
    recipient,
    asset,
    creditOf: receipt.aggregateCredit,
    observedBlock: receipt.observedBlock,
    finality: 'finalized' as const,
    ...(options.priorCreditOf !== undefined ? { priorCreditOf: options.priorCreditOf } : {}),
  };

  const result = reconcileDeferredPayout({
    binding: {
      chain: 'evm',
      networkId: 'localnet-evm',
      deploymentId: 'escrow-localnet',
      tradeId: trade.id,
    },
    escrowAddress,
    deferredEvent: receipt.deferred
      ? {
          tradeId: trade.id,
          disposition,
          recipient,
          asset,
          principal: trade.amountBaseUnits,
          settlementBlock: receipt.block,
          settlementTxHash: receipt.hash,
        }
      : null,
    pushSettled: !receipt.deferred,
    aggregateCredit,
    withdrawalReceipt: receipt.deferred ? (options.withdrawalReceipt ?? null) : null,
  });
  return result.ok ? result.value : null;
}

function formatFeeWei(wei: string): string {
  const formatted = formatExactBaseUnits(wei, 18, { symbol: 'ETH' });
  return formatted.ok ? `${wei} wei (${formatted.value.display})` : `${wei} wei`;
}

function aggregateCreditNote(reconciliation: Readonly<DeferredPayoutReconciliation>): string {
  if (reconciliation.status === 'push-settled') {
    return reconciliation.aggregateCredit.aggregateIncludesOtherTrades
      ? 'This trade settled by direct push; any non-zero aggregate credit belongs exclusively to other trades.'
      : 'No aggregate credit is recorded for this recipient and asset.';
  }
  if (reconciliation.status === 'deferred-pending' && reconciliation.tradeSettlement !== null) {
    if (reconciliation.aggregateCredit.aggregateIncludesOtherTrades) {
      const other = (
        BigInt(reconciliation.aggregateCredit.creditOf) - BigInt(reconciliation.tradeSettlement.principal)
      ).toString();
      return `Aggregate pendingWithdrawals includes ${other} base units from other trades in addition to this trade's ${reconciliation.tradeSettlement.principal} base units.`;
    }
    return 'Aggregate pendingWithdrawals matches this trade\'s deferred principal and awaits separate withdrawal.';
  }
  if (reconciliation.status === 'credit-change-unproven') {
    return reconciliation.reason === 'credit-observation-predates-settlement'
      ? 'Aggregate credit snapshot predates this trade\'s settlement block; retain recovery evidence and refresh.'
      : 'Aggregate pendingWithdrawals is lower than this trade\'s deferred principal without a verified Withdrawn receipt. A drop in aggregate credit alone never proves this individual trade was withdrawn.';
  }
  if (reconciliation.status === 'withdrawn-provisional') {
    return 'A matching Withdrawn receipt was observed, but it is not yet finalized. Retain recovery evidence until finalized.';
  }
  return reconciliation.withdrawalEvidence.aggregateDrain
    ? `Verified finalized Withdrawn receipt covers this trade's principal plus ${reconciliation.withdrawalEvidence.otherTradesPortionBaseUnits} base units from other trades.`
    : 'Verified finalized Withdrawn receipt covers this trade\'s deferred principal.';
}

export function SettlementReceipt({ trade, busy, check, checkWithdrawal, assetAddress, escrowAddress, priorCreditOf, withdrawalReceipt }: {
  trade: LocalnetTradeView; busy: boolean; check: (hash: string) => void; checkWithdrawal?: ((hash: string) => void) | undefined;
  assetAddress?: string | null | undefined; escrowAddress?: string | undefined; priorCreditOf?: string | undefined; withdrawalReceipt?: VerifiedWithdrawnReceipt | null | undefined;
}) {
  const [entered, setEntered] = useState<string | null>(null);
  const [enteredWithdrawal, setEnteredWithdrawal] = useState<string | null>(null);
  const assets = useContext(LocalnetAssetsContext);
  const contextEscrowAddress = useContext(LocalnetEscrowAddressContext);
  if (trade.chainState !== 'released' && trade.chainState !== 'refunded') return null;
  const action = trade.chainState === 'released' ? 'release' : 'refund';
  const known = trade.intents.find(intent => intent.action === action && intent.state === 'finalized' && intent.hash);
  const hash = entered ?? known?.hash ?? trade.settlement?.hash ?? '';
  const knownWithdraw = trade.intents.find(intent => intent.action === 'withdraw' && intent.state === 'finalized' && intent.hash);
  const effectiveWithdrawal = withdrawalReceipt !== undefined ? withdrawalReceipt : (trade.withdrawalReceipt ?? null);
  const effectivePriorCredit = priorCreditOf ?? trade.priorCreditOf ?? undefined;
  const withdrawalHash = enteredWithdrawal ?? effectiveWithdrawal?.withdrawalTxHash ?? knownWithdraw?.hash ?? '';
  const receipt = trade.settlement?.hash === hash ? trade.settlement : null;
  const resolvedAssetAddress = assetAddress ?? assets?.find(candidate => candidate.id === trade.assetId)?.address ?? undefined;
  const resolvedEscrowAddress = escrowAddress ?? contextEscrowAddress;
  const reconciliation = receipt
    ? reconcileLocalnetSettlement(trade, receipt, {
        assetAddress: resolvedAssetAddress,
        escrowAddress: resolvedEscrowAddress,
        priorCreditOf: effectivePriorCredit,
        withdrawalReceipt: effectiveWithdrawal,
      })
    : null;
  // Read with the escrow state, without a transaction hash, so both roles see a payout that the escrow still holds.
  const credit = trade.recipientCredit ?? null, recorded = credit !== null && credit !== 'unavailable' ? credit : null;
  const settlementCallerRole = receipt
    ? (receipt.payer.toLowerCase() === receipt.recipient.toLowerCase() ? 'recipient' : 'third-party / non-recipient caller')
    : null;
  const showWithdrawalCheck = checkWithdrawal && (receipt?.deferred || Boolean(recorded) || Boolean(effectiveWithdrawal) || Boolean(knownWithdraw));
  return <section aria-label={t.receiptTitle}>
    <h4>{t.receiptTitle}</h4>
    <p>{t.receiptScope}</p>
    <form onSubmit={event => { event.preventDefault(); check(hash); }}>
      <label htmlFor={`receipt-${trade.id}`}>{action === 'release' ? t.receiptReleaseHash : t.receiptRefundHash}</label>
      <input id={`receipt-${trade.id}`} autoComplete="off" spellCheck={false} maxLength={66} value={hash}
        placeholder="0x…" onChange={event => setEntered(event.target.value.trim().toLowerCase())} />
      <button disabled={busy || !/^0x[0-9a-f]{64}$/.test(hash)}>{t.receiptCheck}</button>
    </form>
    {receipt ? <div role="status" data-testid="settlement-receipt">
      <dl className="localnet-facts">
        <dt>{action === 'release' ? t.receiptRelease : t.receiptRefund}</dt><dd><code>{receipt.hash}</code></dd>
        <dt>{t.receiptBlock}</dt><dd>{receipt.block} · <code>{receipt.blockHash}</code></dd>
        <dt>{t.receiptPrincipal}</dt><dd>{trade.amountBaseUnits} {t.receiptUnits} · {trade.assetId}</dd>
        <dt>{t.receiptRecipient}</dt><dd><code>{receipt.recipient}</code></dd>
        <dt>{t.receiptFee}</dt><dd>{receipt.feeWei} {t.receiptFeePayer} <code>{receipt.payer}</code></dd>
        <dt>{t.receiptPayout}</dt><dd>{receipt.deferred ? t.receiptDeferred : t.receiptDirect}</dd>
        <dt>{t.receiptAggregate}</dt>
        <dd>{receipt.aggregateCredit} {t.receiptUnits} {t.receiptAtBlock} {receipt.observedBlock} · <code>{receipt.observedHash}</code></dd>
      </dl>
      {reconciliation ? <div className="localnet-reconciliation" data-testid="deferred-payout-reconciliation"
        data-reconciliation-status={reconciliation.status}
        data-reconciliation-reason={reconciliation.reason}
        data-credit-delta-insufficient={String(reconciliation.creditDeltaAloneInsufficient)}>
        <h5>Payout reconciliation</h5>
        <dl className="localnet-facts">
          <dt>Reconciliation status</dt>
          <dd>{RECONCILIATION_STATUS_LABEL[reconciliation.status]} (<code>{reconciliation.status}</code>)</dd>
          <dt>Execution fee (separate from principal)</dt>
          <dd>{formatFeeWei(receipt.feeWei)} paid by <code>{receipt.payer}</code> ({settlementCallerRole})
            {reconciliation.callerExecutionFee.executionGasFeeWei !== null && reconciliation.callerExecutionFee.caller !== null
              ? <> · Withdrawal gas: {formatFeeWei(reconciliation.callerExecutionFee.executionGasFeeWei)} paid by <code>{reconciliation.callerExecutionFee.caller}</code> ({reconciliation.callerExecutionFee.callerIsThirdParty ? 'third-party caller' : 'recipient'})</>
              : null}
          </dd>
          <dt>This trade&apos;s deferred credit</dt>
          <dd>{reconciliation.tradeSettlement !== null
            ? `${reconciliation.tradeSettlement.principal} ${t.receiptUnits} · ${trade.assetId} (${reconciliation.tradeSettlement.disposition} at block ${reconciliation.tradeSettlement.settlementBlock})`
            : 'None (direct push settlement; not deferred)'}</dd>
          <dt>Aggregate recipient credit (pendingWithdrawals)</dt>
          <dd>{reconciliation.aggregateCredit.creditOf} {t.receiptUnits} · {trade.assetId} {t.receiptAtBlock} {reconciliation.aggregateCredit.observedBlock}</dd>
        </dl>
        <p className="helper" data-testid="reconciliation-note">{aggregateCreditNote(reconciliation)}</p>
      </div> : null}
    </div> : <p className="helper">{t.receiptUnverified}</p>}
    {showWithdrawalCheck ? <form onSubmit={event => { event.preventDefault(); checkWithdrawal(withdrawalHash); }}>
      <label htmlFor={`withdrawal-${trade.id}`}>Withdrawal transaction hash</label>
      <input id={`withdrawal-${trade.id}`} autoComplete="off" spellCheck={false} maxLength={66} value={withdrawalHash}
        placeholder="0x…" onChange={event => setEnteredWithdrawal(event.target.value.trim().toLowerCase())} />
      <button disabled={busy || !/^0x[0-9a-f]{64}$/.test(withdrawalHash)}>Check withdrawal receipt</button>
    </form> : null}
    {effectiveWithdrawal && !reconciliation ? <div role="status" data-testid="withdrawal-receipt">
      <dl className="localnet-facts">
        <dt>Verified withdrawal transaction</dt><dd><code>{effectiveWithdrawal.withdrawalTxHash}</code></dd>
        <dt>Withdrawn bucket amount</dt><dd>{effectiveWithdrawal.withdrawnAmount} {t.receiptUnits} · {trade.assetId} at block {effectiveWithdrawal.withdrawalBlock}</dd>
        <dt>Withdrawal caller &amp; gas</dt><dd>{formatFeeWei(effectiveWithdrawal.executionGasFeeWei)} paid by <code>{effectiveWithdrawal.caller}</code></dd>
      </dl>
    </div> : null}
    {credit === 'unavailable' ? <p className="notice" role="status" data-testid="recipient-credit-unavailable">
      The escrow's recorded credit for the recipient could not be read. It is unknown, not zero. Refresh to check again.
    </p> : null}
    {recorded ? <div role="status" data-testid="recipient-credit">
      <dl className="localnet-facts">
        <dt>Credit waiting in the escrow</dt>
        <dd>{recorded.amountBaseUnits} {t.receiptUnits} · {recorded.assetId} {t.receiptAtBlock} {recorded.observedBlock}</dd>
        <dt>{t.receiptRecipient}</dt><dd><code>{recorded.recipient}</code></dd>
      </dl>
      <p className="helper">This is the recipient's total across all trades in this asset, not this trade's payout. Zero does not prove that a payout arrived.</p>
    </div> : null}
    {receipt || recorded ? <p>{t.receiptCreditWarning}</p> : null}
    {receipt?.deferred || recorded && recorded.amountBaseUnits !== '0' ? <p>
      {trade.canWithdraw
        ? 'Use Review withdrawal on this trade to claim waiting credit through your wallet, or use '
        : 'When finalized credit is above zero, use Review withdrawal on this trade, or use '}
      the offline canonical EVM recovery guide,{' '}
      <code>docs/recovery/CANONICAL-EVM.md</code>, and its <code>prepare-withdraw</code> command.
      The escrow&apos;s <code>withdraw(recipient, asset)</code> is callable by anyone,
      but it pays only the recorded recipient.
    </p> : null}
  </section>;
}

