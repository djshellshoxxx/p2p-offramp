import type { EvmPreparedRequest } from '../../../../packages/domain/localnet.ts';
import type { Eip1193Request } from '../../../../packages/wallet/localnet.ts';
import { reviewedTransactionRequest } from './review-requests.ts';
import { fail } from './validation.ts';

interface Options {
  readonly request: Eip1193Request; readonly prepared: EvmPreparedRequest;
  readonly signal: AbortSignal; readonly assertCurrent: () => void;
}
export interface FeePreview {
  readonly gas: string; readonly gasPriceWei: string; readonly feeWei: string;
  readonly totalWei: string; readonly balanceWei: string | null;
}
const TIMEOUT_MS = 3_000, UINT256_LIMIT = 1n << 256n;
const quantity = (input: unknown): bigint | null =>
  typeof input === 'string' && input.length <= 66 && /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(input) ? BigInt(input) : null;

/** Keep the full account balance private. A token allowance or transfer never counts as native value. */
export function transactionFeeFields(request: EvmPreparedRequest, quote: FeePreview | null) {
  const fields = [
    { label: 'Transaction nonce', value: request.nonce },
    { label: 'Native value (wei)', value: request.value },
    { label: 'Estimated gas units', value: quote?.gas ?? 'Unknown' },
    { label: 'Gas price (wei per gas)', value: quote?.gasPriceWei ?? 'Unknown' },
    { label: 'Estimated network fee (wei)', value: quote?.feeWei ?? 'Unknown' },
    { label: 'Estimated native debit (wei)', value: quote?.totalWei ?? 'Unknown' },
    { label: 'Network fee', value: (quote ? 'This is an estimate.' : 'Estimate unavailable.') +
      ' Check the final fee and total in your wallet before signing. A reverted transaction can still cost gas.' },
  ];
  if (quote && quote.balanceWei !== null && BigInt(quote.balanceWei) < BigInt(quote.totalWei)) {
    fields.push({ label: 'Balance warning', value: BigInt(quote.balanceWei) < BigInt(request.value)
      ? 'The native balance is below the transaction value, even before gas.'
      : 'The native balance after the transaction value may not cover the estimated gas fee.' });
  }
  return fields;
}

/** Display only. The wallet chooses the actual fees. An unavailable quote must not strand a release or refund. */
export async function readFeePreview({ request, prepared, signal, assertCurrent }: Options): Promise<FeePreview | null> {
  const guard = () => { assertCurrent(); if (signal.aborted) fail('CANCELLED'); };
  guard();
  if (prepared.chainId !== '31337') fail('WRONG_CHAIN');
  // Snapshot the canonical preparation before yielding. Only a new RPC params array goes to the provider.
  const { params } = reviewedTransactionRequest(prepared), seller = prepared.from, value = BigInt(prepared.value);
  const deadline = performance.now() + TIMEOUT_MS;
  let stopped = false, stop!: () => void;
  const interruption = new Promise<null>(resolve => { stop = () => { stopped = true; resolve(null); }; });
  const timer = setTimeout(stop, TIMEOUT_MS);
  signal.addEventListener('abort', stop, { once: true });
  const elapsed = () => stopped || performance.now() >= deadline;
  const read = async (method: string, params: readonly unknown[] = []) => {
    guard();
    if (elapsed()) return null;
    let raw: unknown;
    try { raw = await Promise.race([request({ method, params }), interruption]); }
    catch { raw = null; }
    guard();
    return elapsed() ? null : quantity(raw);
  };
  const localChain = async () => {
    const chain = await read('eth_chainId');
    if (chain !== null && chain !== 31337n) fail('WRONG_CHAIN');
    return chain !== null;
  };
  try {
    if (!await localChain()) return null;
    const gas = await read('eth_estimateGas', params);
    const price = gas ? await read('eth_gasPrice') : null;
    const balance = price === null ? null : await read('eth_getBalance', [seller, 'latest']);
    if (!await localChain() || !gas || price === null || elapsed()) return null;
    const fee = gas * price, total = value + fee;
    if (fee >= UINT256_LIMIT || total >= UINT256_LIMIT) return null;
    return { gas: gas.toString(), gasPriceWei: price.toString(), feeWei: fee.toString(),
      totalWei: total.toString(), balanceWei: balance?.toString() ?? null };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    guard();
  }
}
