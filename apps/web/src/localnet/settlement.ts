import type { SettlementEvidence } from '../../../../packages/chain-evm/localnet.ts';
import { decodeEscrowLog } from '../../../../packages/wallet/localnet.ts';
import type { LocalnetSettlement } from './protocol.ts';
import { fail } from './validation.ts';

interface TerminalTrade {
  readonly id: string; readonly state: 'released' | 'refunded'; readonly escrow: string;
  readonly seller: string; readonly buyer: string; readonly token: string; readonly amount: string;
}

const arrayIsArray = Array.isArray;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;

function makeDesc(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = objectCreate(null) as {
    value: unknown;
    writable: boolean;
    enumerable: boolean;
    configurable: boolean;
  };
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc as PropertyDescriptor;
}

function ownData(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null) return fail('INTEGRITY_FAILURE');
  let desc: PropertyDescriptor | undefined;
  try {
    desc = objectGetOwnPropertyDescriptor(obj, key);
  } catch {
    return fail('INTEGRITY_FAILURE');
  }
  if (!desc || !objectHasOwn(desc, 'value')) return fail('INTEGRITY_FAILURE');
  return desc.value;
}

function assertNonArrayObject(obj: unknown): void {
  try {
    if (typeof obj !== 'object' || obj === null || arrayIsArray(obj)) fail('INTEGRITY_FAILURE');
  } catch {
    fail('INTEGRITY_FAILURE');
  }
}

function ownString(obj: unknown, key: string): string {
  const val = ownData(obj, key);
  if (typeof val !== 'string' || val.length === 0) return fail('INTEGRITY_FAILURE');
  return val;
}

function ownBoolean(obj: unknown, key: string): boolean {
  const val = ownData(obj, key);
  if (typeof val !== 'boolean') return fail('INTEGRITY_FAILURE');
  return val;
}

/** The canonical contract emits the terminal event first and a credit only if its push failed.
 * Withdrawals clear a shared bucket. Its later value cannot establish whether this trade was paid. */
export function settlementView(trade: TerminalTrade, evidence: SettlementEvidence, previous?: LocalnetSettlement): LocalnetSettlement {
  assertNonArrayObject(trade);
  assertNonArrayObject(evidence);
  const tradeState = ownString(trade, 'state');
  if (tradeState !== 'released' && tradeState !== 'refunded') return fail('INTEGRITY_FAILURE');
  const tradeId = ownString(trade, 'id');
  const tradeEscrow = ownString(trade, 'escrow');
  const tradeSeller = ownString(trade, 'seller');
  const tradeBuyer = ownString(trade, 'buyer');
  const tradeToken = ownString(trade, 'token');
  const tradeAmount = ownString(trade, 'amount');
  const recipient = tradeState === 'released' ? tradeBuyer : tradeSeller;

  const evidenceHash = ownString(evidence, 'transactionHash');
  const evidencePayer = ownString(evidence, 'payer');
  const evidenceFeeWei = ownString(evidence, 'feeWei');
  const evidenceHeight = ownString(evidence, 'height');
  const evidenceBlockHash = ownString(evidence, 'blockHash');
  const evidenceAggregateCredit = ownString(evidence, 'aggregateCredit');
  const evidenceAnchor = ownData(evidence, 'anchor');
  assertNonArrayObject(evidenceAnchor);
  const anchorHeight = ownString(evidenceAnchor, 'height');
  const anchorHash = ownString(evidenceAnchor, 'hash');
  const rawLogs = ownData(evidence, 'logs');

  let logCount: number;
  try {
    if (!arrayIsArray(rawLogs)) return fail('INTEGRITY_FAILURE');
    const lenDesc = objectGetOwnPropertyDescriptor(rawLogs, 'length');
    if (!lenDesc || !objectHasOwn(lenDesc, 'value') || typeof lenDesc.value !== 'number') return fail('INTEGRITY_FAILURE');
    logCount = lenDesc.value;
  } catch {
    return fail('INTEGRITY_FAILURE');
  }
  if (logCount !== 1 && logCount !== 2) return fail('INTEGRITY_FAILURE');

  const firstRaw = ownData(rawLogs, '0');
  assertNonArrayObject(firstRaw);
  const exit = decodeEscrowLog(tradeEscrow, firstRaw as SettlementEvidence['logs'][number]);
  let credit: ReturnType<typeof decodeEscrowLog> | undefined;
  if (logCount === 2) {
    const secondRaw = ownData(rawLogs, '1');
    assertNonArrayObject(secondRaw);
    credit = decodeEscrowLog(tradeEscrow, secondRaw as SettlementEvidence['logs'][number]);
  }

  const exitKind = ownString(exit, 'kind');
  const exitTradeId = ownString(exit, 'tradeId');
  const exitAmount = ownString(exit, 'amount');
  const exitToken = ownString(exit, 'token');
  if (
    (exitKind !== 'Released' && exitKind !== 'Refunded') ||
    exitTradeId !== tradeId || exitAmount !== tradeAmount || exitToken !== tradeToken
  ) return fail('INTEGRITY_FAILURE');

  if (exitKind === 'Released') {
    const exitBuyer = ownString(exit, 'buyer');
    if (tradeState !== 'released' || exitBuyer !== recipient || evidencePayer !== tradeSeller) {
      return fail('INTEGRITY_FAILURE');
    }
  } else {
    const exitSeller = ownString(exit, 'seller');
    const exitCaller = ownString(exit, 'caller');
    if (tradeState !== 'refunded' || exitSeller !== recipient || exitCaller !== evidencePayer) {
      return fail('INTEGRITY_FAILURE');
    }
  }

  if (credit !== undefined) {
    const creditKind = ownString(credit, 'kind');
    const creditTradeId = ownString(credit, 'tradeId');
    const creditRecipient = ownString(credit, 'recipient');
    const creditToken = ownString(credit, 'token');
    const creditAmount = ownString(credit, 'amount');
    if (
      creditKind !== 'PayoutDeferred' || creditTradeId !== tradeId || creditRecipient !== recipient ||
      creditToken !== tradeToken || creditAmount !== tradeAmount
    ) return fail('INTEGRITY_FAILURE');
  }

  const deferred = credit !== undefined;

  // One canonical exit per trade. Its execution details cannot change. The shared
  // credit may change only on a later block, whose ancestry the reader rechecks.
  if (previous !== undefined) {
    assertNonArrayObject(previous);
    const prevState = ownString(previous, 'state');
    const prevHash = ownString(previous, 'hash');
    const prevBlock = ownString(previous, 'block');
    const prevBlockHash = ownString(previous, 'blockHash');
    const prevDeferred = ownBoolean(previous, 'deferred');
    const prevPayer = ownString(previous, 'payer');
    const prevFeeWei = ownString(previous, 'feeWei');
    const prevRecipient = ownString(previous, 'recipient');
    const prevObservedBlock = ownString(previous, 'observedBlock');
    const prevObservedHash = ownString(previous, 'observedHash');
    const prevAggregateCredit = ownString(previous, 'aggregateCredit');
    if (
      prevState !== tradeState || prevHash !== evidenceHash ||
      prevBlock !== evidenceHeight || prevBlockHash !== evidenceBlockHash || prevDeferred !== deferred ||
      prevPayer !== evidencePayer || prevFeeWei !== evidenceFeeWei || prevRecipient !== recipient ||
      (prevObservedBlock === anchorHeight && (prevObservedHash !== anchorHash || prevAggregateCredit !== evidenceAggregateCredit))
    ) return fail('INTEGRITY_FAILURE');
  }

  const out = {} as Record<string, unknown>;
  objectDefineProperty(out, 'state', makeDesc(tradeState, false, true, false));
  objectDefineProperty(out, 'recipient', makeDesc(recipient, false, true, false));
  objectDefineProperty(out, 'deferred', makeDesc(deferred, false, true, false));
  objectDefineProperty(out, 'hash', makeDesc(evidenceHash, false, true, false));
  objectDefineProperty(out, 'payer', makeDesc(evidencePayer, false, true, false));
  objectDefineProperty(out, 'feeWei', makeDesc(evidenceFeeWei, false, true, false));
  objectDefineProperty(out, 'block', makeDesc(evidenceHeight, false, true, false));
  objectDefineProperty(out, 'blockHash', makeDesc(evidenceBlockHash, false, true, false));
  objectDefineProperty(out, 'aggregateCredit', makeDesc(evidenceAggregateCredit, false, true, false));
  objectDefineProperty(out, 'observedBlock', makeDesc(anchorHeight, false, true, false));
  objectDefineProperty(out, 'observedHash', makeDesc(anchorHash, false, true, false));
  return objectFreeze(out) as unknown as LocalnetSettlement;
}
