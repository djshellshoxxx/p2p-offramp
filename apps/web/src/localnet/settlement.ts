import type { SettlementEvidence } from '../../../../packages/chain-evm/localnet.ts';
import { decodeEscrowLog } from '../../../../packages/wallet/localnet.ts';
import type { LocalnetSettlement } from './protocol.ts';
import { fail } from './validation.ts';

interface TerminalTrade {
  readonly id: string; readonly state: 'released' | 'refunded'; readonly escrow: string;
  readonly seller: string; readonly buyer: string; readonly token: string; readonly amount: string;
}

/** The canonical contract emits the terminal event first and a credit only if its push failed.
 * Withdrawals clear a shared bucket. Its later value cannot establish whether this trade was paid. */
export function settlementView(trade: TerminalTrade, evidence: SettlementEvidence): LocalnetSettlement {
  const recipient = trade.state === 'released' ? trade.buyer : trade.seller;
  const events = evidence.logs.map(log => decodeEscrowLog(trade.escrow, log));
  const [exit, credit] = events;
  if (!exit || events.length > 2 || (exit.kind !== 'Released' && exit.kind !== 'Refunded') ||
      exit.tradeId !== trade.id || exit.amount !== trade.amount || exit.token !== trade.token) return fail('INTEGRITY_FAILURE');
  if (exit.kind === 'Released'
    ? trade.state !== 'released' || exit.buyer !== recipient || evidence.payer !== trade.seller
    : trade.state !== 'refunded' || exit.seller !== recipient || exit.caller !== evidence.payer) return fail('INTEGRITY_FAILURE');
  if (credit && (credit.kind !== 'PayoutDeferred' || credit.tradeId !== trade.id || credit.recipient !== recipient ||
      credit.token !== trade.token || credit.amount !== trade.amount)) return fail('INTEGRITY_FAILURE');
  return Object.freeze({
    state: trade.state, recipient, deferred: !!credit, hash: evidence.transactionHash,
    payer: evidence.payer, feeWei: evidence.feeWei, block: evidence.height, blockHash: evidence.blockHash,
    aggregateCredit: evidence.aggregateCredit, observedBlock: evidence.anchor.height, observedHash: evidence.anchor.hash,
  });
}
