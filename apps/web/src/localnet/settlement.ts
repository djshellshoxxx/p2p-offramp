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
export function settlementView(trade: TerminalTrade, evidence: SettlementEvidence, previous?: LocalnetSettlement): LocalnetSettlement {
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
  // One canonical exit per trade. Its execution details cannot change. The shared
  // credit may change only on a later block, whose ancestry the reader rechecks.
  if (previous && (previous.state !== trade.state || previous.hash !== evidence.transactionHash ||
      previous.block !== evidence.height || previous.blockHash !== evidence.blockHash || previous.deferred !== !!credit ||
      previous.payer !== evidence.payer || previous.feeWei !== evidence.feeWei || previous.recipient !== recipient ||
      previous.observedBlock === evidence.anchor.height && (previous.observedHash !== evidence.anchor.hash ||
        previous.aggregateCredit !== evidence.aggregateCredit))) return fail('INTEGRITY_FAILURE');
  return Object.freeze({
    state: trade.state, recipient, deferred: !!credit, hash: evidence.transactionHash,
    payer: evidence.payer, feeWei: evidence.feeWei, block: evidence.height, blockHash: evidence.blockHash,
    aggregateCredit: evidence.aggregateCredit, observedBlock: evidence.anchor.height, observedHash: evidence.anchor.hash,
  });
}
