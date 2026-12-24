/**
 * Display-only reading of two waits a quiet local chain never ends by itself: an unconfirmed send that keeps its hold until
 * enough blocks passed, and a chain clock behind this device. Nothing here clears a marker, retries a send or gates an action.
 * Inline English on purpose: this screen is localnet-only and its copy is outside the locale catalog.
 */

/** Blocks after its preparation before an unseen transaction may be classified as dropped. The controller's finality policy uses it. */
export const HOLD_BLOCKS = 12;
/** Below this the chain clock is only as old as an ordinary block. */
const LAG_NOTICE_SECONDS = 60;
const DECIMAL = /^(?:0|[1-9][0-9]{0,77})$/, QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/;

/** The block that ends the hold of a durable prepared request, or null when the record cannot be read. */
export function holdUntilBlock(preparedRequest: string): string | null {
  try {
    const { preparedAtBlock } = JSON.parse(preparedRequest) as { readonly preparedAtBlock?: unknown };
    return typeof preparedAtBlock === 'string' && DECIMAL.test(preparedAtBlock) ? (BigInt(preparedAtBlock) + BigInt(HOLD_BLOCKS)).toString() : null;
  } catch { return null; }
}

export interface LatestHead { readonly block: string; readonly lagSeconds: number }
/** One latest-block answer against the device clock. Null for anything malformed: the notes then say less, never something else. */
export function latestHead(input: unknown, deviceSeconds: number): LatestHead | null {
  const { number, timestamp } = (input ?? {}) as { readonly number?: unknown; readonly timestamp?: unknown };
  if (typeof number !== 'string' || !QUANTITY.test(number) || typeof timestamp !== 'string' || !QUANTITY.test(timestamp)) return null;
  const lagSeconds = deviceSeconds - Number(BigInt(timestamp));
  return Number.isSafeInteger(lagSeconds) ? { block: BigInt(number).toString(), lagSeconds } : null;
}

export interface HeldIntent { readonly holdUntilBlock?: string; readonly latestBlock?: string | null }
/** Null when the intent has no hold. The last block read can predate the preparation, so the count never exceeds the whole hold. */
export function holdNote({ holdUntilBlock: until, latestBlock }: HeldIntent): string | null {
  if (until === undefined) return null;
  if (latestBlock === undefined || latestBlock === null) return `Hold: until block ${until}. Nothing was resent. Chain time decides release/refund; a block must be mined.`;
  const left = BigInt(until) - BigInt(latestBlock);
  if (left <= 0n) return `Hold: block ${until} was reached. Nothing was resent. Refresh to check this transaction again.`;
  const count = left > BigInt(HOLD_BLOCKS) ? BigInt(HOLD_BLOCKS) : left;
  return `Hold: ${count} more ${count === 1n ? 'block' : 'blocks'}. Nothing was resent. Chain time decides release/refund; a block must be mined.`;
}

/** Only for a funded escrow, where the chain clock picks between release and refund. */
export function chainLagNote({ chainState, chainLagSeconds }: { readonly chainState: string | null; readonly chainLagSeconds?: number | null }): string | null {
  if (chainState !== 'funded' || typeof chainLagSeconds !== 'number' || chainLagSeconds < LAG_NOTICE_SECONDS) return null;
  const minutes = Math.floor(chainLagSeconds / 60);
  return `The latest block is ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} behind this device's clock. Chain time decides release/refund, not this device's clock; a block must be mined before it moves. Then refresh.`;
}
