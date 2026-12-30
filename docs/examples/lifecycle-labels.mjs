/**
 * Read a stored transaction label safely. Run: node docs/examples/lifecycle-labels.mjs
 * A label describes one stored record. It is not chain evidence and never permits a retry.
 */
import { lifecycleSemantics, sendMarkerOf } from '../../packages/schemas/index.ts';
import { isMain } from '../../scripts/lib/is-main.mjs';

/** Read both facts: a closed record can still have been broadcast. Unknown labels throw, so they never read as "not sent". */
export function describeLabel({ chain, state, hasReference, sendMarkedAt, localOrigin }) {
  const { open, mayHaveBroadcast } = lifecycleSemantics({ chain, state, hasReference, sendMarker: sendMarkerOf(sendMarkedAt, localOrigin) });
  if (open) return mayHaveBroadcast ? 'unresolved: observe the chain, do not send again' : 'not sent by this profile, still awaiting a decision';
  return mayHaveBroadcast ? 'closed: check the escrow for the real state' : 'closed without a send';
}

if (isMain(import.meta.url)) {
  console.log(describeLabel({ chain: 'solana', state: 'sent', hasReference: true, sendMarkedAt: 1, localOrigin: true }));
  console.log(describeLabel({ chain: 'evm', state: 'expired', hasReference: true, sendMarkedAt: 1, localOrigin: true }));
}
