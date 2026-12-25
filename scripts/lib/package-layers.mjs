/**
 * Allowed cross-package imports, one row per directory under packages/: a row lists the other packages its production
 * sources may import, type-only imports included. A package without a row may import none. Adding an edge is an
 * architecture change and belongs in review. identity, nostr-crypto and messaging form an existing cycle; it is
 * recorded here, not endorsed, and must not grow.
 *
 * Known limit: scripts/check-import-boundaries.mjs applies these rows to packages/<name>/src, to the package index
 * files and to its listed side entries only. A source file elsewhere under packages/<name>/ (a root file that is not an
 * index, or a directory such as worker/) is not scanned for layer edges by that check. The package declaration test
 * (packages/governance/test/capability-declaration.test.mjs) is the backstop for those files.
 */
const layers = {
  arbitration: [],
  'chain-evm': ['domain', 'schemas'],
  'chain-solana': ['domain', 'schemas'],
  claims: ['schemas'],
  courier: ['domain', 'schemas'],
  diagnostics: ['security'],
  domain: ['schemas'],
  'escrow-evm': [],
  exchange: ['domain', 'nostr-crypto', 'relay'],
  extensions: ['domain', 'schemas'],
  governance: ['domain', 'schemas'],
  identity: ['messaging', 'nostr-crypto', 'schemas'],
  liquidity: ['domain', 'schemas'],
  meetup: ['domain', 'schemas'],
  messaging: ['domain', 'nostr-crypto', 'schemas'],
  'nostr-crypto': ['domain', 'identity', 'schemas'],
  personalization: ['schemas'],
  'privacy-controls': ['domain', 'schemas'],
  'privacy-policy': ['domain', 'extensions', 'schemas', 'transport'],
  'proof-inputs': ['domain', 'schemas'],
  'proof-jobs': ['domain', 'schemas'],
  qr: [],
  relay: ['schemas', 'transport'],
  schemas: [],
  security: ['domain', 'schemas', 'transport'],
  stealth: ['schemas'],
  storage: ['schemas'],
  transport: ['schemas'],
  wallet: ['domain', 'exchange', 'schemas'],
};
export const PACKAGE_LAYERS = Object.freeze(Object.fromEntries(Object.entries(layers).map(([name, allowed]) => [name, Object.freeze(allowed)])));

export function isAllowedPackageEdge(from, to) {
  return Object.hasOwn(PACKAGE_LAYERS, from) && PACKAGE_LAYERS[from].includes(to);
}
