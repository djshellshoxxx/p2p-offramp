# EVM AbortSignal boundary recovery — 2026-11-23 UTC

**Base:** parent draft [PR247](https://github.com/djshellshoxxx/p2p-offramp/pull/247), initially drafted at `3f23c774b2464b04de6cfece9ab1721dd5130f86` (`main@01f6f4feca051d68de24a04299cd3bb444bce40c`) and synced onto current parent head `59b7fdc4d7d8cd93a5b54cc95240bc982c58b0bf` (`origin/main@017166ccf4e0ff603d8f9a1f0b8c04e1c7804284`), preserving every PR247 option-snapshot, capability-capture, descriptor-admission, and `IntentV2` invariant. This is an isolated dependent draft; no parent/main branch was modified.

## Unique recovered work
- Seven historic signal-specific tests from owner [PR40](https://github.com/djshellshoxxx/p2p-offramp/pull/40), original test blob `66246d3a824c900cf7e2d714d4d66670d15fa4da`, were appended to `packages/wallet/test/evm-execution.test.mjs` in commit `caab74a`. Cases: hostile/malformed/revoked inputs, three overridden native signal properties, validation/provider cancellation, and proxy introspection that retires the session.
- Following the sync onto `59b7fdc4d7`, six additional TDD RED-GREEN regression tests were added to `packages/wallet/test/evm-execution.test.mjs` (5 verified RED before fixing, plus hostile reason / synchronous abort invariants) covering:
  1. Composite `AbortSignal.any` (`kComposite`) `aborted` / `constructor` / `reason` / `onabort` / `Symbol.toStringTag` property overrides and `size > 1` listener leaks.
  2. Mid-flight cancellation preservation on `AbortSignal.any` signals carrying hostile property overrides.
  3. `Proxy` wrappers around native `AbortSignal` spoofing internal `Symbol(kAborted)`, dropping listener writes, or running reflection traps.
  4. Tampered signal prototype chains (`Object.setPrototypeOf` to a `Proxy` or `null`).
  5. Post-load runtime tampering of `AbortSignal.prototype`, `EventTarget.prototype`, `AbortController.prototype`, `Array.prototype[Symbol.iterator]`, and `Object.prototype`.
  6. Hostile `reason` Proxy isolation across journal calls and synchronous pre- vs post-marker abort (`D9`) fail-closed behavior.

## Narrow test-only hardening
`packages/wallet/src/evm-execution.ts` is expressly a test-only executor, not application-exported or bundled.
- `isolateAbortSignal` validates caller signals through module-captured `AbortSignal.any([untrusted])` (rejecting foreign shapes, `Proxy` wrappers without running traps, and verifying `Object.getPrototypeOf(untrusted) === AbortSignal.prototype`), checks aborted state via module-captured `AbortSignal.prototype.aborted` getter via `Reflect.apply`, defines own `aborted` and `constructor` shields on the internal wrapper signal, uses null-prototype descriptors/options (`{ __proto__: null, once: true }` equivalent via `Object.create(null)`), and links to a freshly owned `AbortController` whose `signal` (`privateSignal`) carries no caller hooks or `reason` into journal calls.
- All `Promise.race` and internal `lifecycle.signal` / `privateSignal` listener operations use module-captured intrinsics (`Reflect.apply`, `Promise.race`, `Array.prototype[Symbol.iterator]`, `AbortController.prototype.abort`, `EventTarget.prototype.{add,remove}EventListener`), and remove both `lifecycleSignal` and `privateSignal` listeners in guarded `finally` blocks without masking original errors or leaving hung-provider listeners attached.
- Explicit one-send marker, `BROADCAST_UNKNOWN` after marker uncertainty (`D9`), no automatic resend, existing chain/account/nonce guards, and `ReleaseEnabled=0` stay unchanged.

## Verification boundaries
- Local TDD RED-GREEN verification in `packages/wallet/test/evm-execution.test.mjs` (`36/36` pass after fixes) plus deterministic fuzzing (`seed=20261123`, `4,000` randomized cases across adversarial `AbortSignal` shapes, throwing/reentrant hooks, pre-/mid-flight/post-broadcast aborts, hung sends, and concurrent session retirements: `0` invariant violations, `0` unhandled rejections).
- Local focused verification on this checkout: wallet tests + `packages/domain/test/tx-lifecycle.test.mjs`, `npm run typecheck`, `npm run check:boundaries`, `npm run check:docs`, and `npm run check:governance`.
- **No monolithic `npm test`, Anvil, Chromium, Solana validator, or independent Tier C review is claimed.** Require child exact-source/current-parent hosted Node/TS/CI, focused independent security review, parent PR247 qualification, and recorded owner authorization before any guarded main integration. Retain historical failures and owner PR40. No funds, deployment, release, policy waiver, forced ref movement, or optional default activation.

