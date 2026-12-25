/** Replaced at build time by apps/web/vite.config.ts `define`; true only in the synthetic `demo` build. */
declare const __P2P_SYNTHETIC_DEMO__: boolean;
/** True only for the owner-requested public, offline `pages-demo` presentation. No trading authority. */
declare const __P2P_PUBLIC_DEMO__: boolean;
/** True only in the `testnet` build (Sepolia registry source). */
declare const __P2P_TESTNET__: boolean;
/** The verified testnet trust bundle injected by the testnet build; null in every other build. */
declare const __P2P_TESTNET_TRUST__: unknown;
/** Explicit test-owned build seam; independently supplied fixture pin, never read from the embedded bundle. */
declare const __P2P_TESTNET_LOCAL_PROOF_KEY_ID__: string | null;
/** True only in the library-only `localnet` build (apps/web/scripts/build.mjs with an explicit localnet option). */
declare const __P2P_LOCALNET__: boolean;
/** The validated localnet config document (apps/web/src/localnet/config.ts) in the localnet build; null in every other build. */
declare const __P2P_LOCALNET_CONFIG__: unknown;
/** Separate library-only Solana recovery fixture; never set by a CLI/environment switch. */
declare const __P2P_SOLANA_LOCALNET__: boolean;
declare const __P2P_SOLANA_LOCALNET_CONFIG__: unknown;
