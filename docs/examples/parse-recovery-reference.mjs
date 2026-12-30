/**
 * List the trades in an offline recovery export. Run: node docs/examples/parse-recovery-reference.mjs <export.json>
 * The file is private and unverified: use it to find an escrow, then read the escrow itself.
 */
import { readFile } from 'node:fs/promises';
import { parseRecoveryReferenceExportBytes } from '../../packages/schemas/index.ts';
import { isMain } from '../../scripts/lib/is-main.mjs';

/** Strict and bounded (128 KiB). An unknown field, a duplicate key or a promoted authority throws. */
export function listReferences(bytes) {
  return parseRecoveryReferenceExportBytes(bytes).items.map(({ binding, action, storedState, chainReference }, item) =>
    ({ item, chain: binding.chain, network: binding.networkId, deployment: binding.deploymentId, tradeId: binding.tradeId, action, storedLabel: storedState, transaction: chainReference }));
}

if (isMain(import.meta.url)) {
  if (process.argv.length !== 3) { console.error('Usage: node docs/examples/parse-recovery-reference.mjs <export.json>'); process.exitCode = 1; }
  else console.table(listReferences(new Uint8Array(await readFile(process.argv[2]))));
}
