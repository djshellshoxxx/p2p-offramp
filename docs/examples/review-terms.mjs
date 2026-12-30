/**
 * Review EVM trade terms offline and derive a Solana trade ID. Run: node docs/examples/review-terms.mjs
 * Review is not acceptance: nothing here signs, contacts a chain or authorizes funding.
 */
import { readFile } from 'node:fs/promises';
import { encodeSolanaTerms, RegistryService, reviewTermsBytes, sha256Hex } from '../../packages/domain/index.ts';
import { isMain } from '../../scripts/lib/is-main.mjs';

/** `registrySha256` must come from a source you trust, not from whoever sent the registry. */
export async function reviewEvmTerms({ registryBytes, registrySha256, documentBytes }) {
  const registry = new RegistryService(), loaded = await registry.load(registryBytes, registrySha256);
  if (!loaded.ok) throw new Error(loaded.error.code);
  const review = await reviewTermsBytes(registry, documentBytes);
  if (!review.ok) throw new Error(review.code);
  return review.value;
}

/** The ID the Solana program stores: SHA-256 of the canonical terms bytes. Invalid terms throw. */
export const solanaTradeId = terms => sha256Hex(encodeSolanaTerms(terms));

if (isMain(import.meta.url)) {
  const fixture = new URL('../../packages/domain/test/fixtures/local-evm-scenario/', import.meta.url);
  const scenario = JSON.parse(await readFile(new URL('scenario.json', fixture), 'utf8')), { terms, privateAgreementInput } = scenario.sets.native;
  const value = await reviewEvmTerms({
    registryBytes: new Uint8Array(await readFile(new URL('registry.json', fixture))), registrySha256: scenario.registrySha256,
    documentBytes: new TextEncoder().encode(JSON.stringify({ format: 'p2p-offramp/local-terms-review/v1', terms, privateAgreement: privateAgreementInput })),
  });
  console.log(`${value.amountBaseUnits} base units (${value.asset.decimals} decimals) from ${value.seller} to ${value.buyer} on ${value.network.id}`);
}
