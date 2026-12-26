# EVM execution admission — historical scope-retirement regression recovery (2026-11-23)

**Source baseline:** initially drafted on `main@01f6f4feca051d68de24a04299cd3bb444bce40c` (tree `437323a382952b9623a875c818f8af005a5d4563`) and synced onto `origin/main@017166ccf4e0ff603d8f9a1f0b8c04e1c7804284`. Original regression-source provenance: owner [PR #40](https://github.com/djshellshoxxx/p2p-offramp/pull/40), `packages/wallet/test/evm-execution.test.mjs` blob `66246d3a824c900cf7e2d714d4d66670d15fa4da`. Existing `01f6f4f` test blob `d08491dabbe6c6f46a6617656bc8de5ebe2b3d31`, source blob `8c0727c48fdc9c884510b8828e87f4da451122f6`.

## Scope
- Restore five maintained historical test cases, without copying old financial execution code wholesale: final account accessor rejection; scope retirement on account-descriptor reflection; scope retirement during final provider capability capture; disposal reentrancy during the last `isCurrent` callback; disposal reentrancy on the initial callback.
- Implement targeted fail-closed hardening in `packages/wallet/src/evm-execution.ts`:
  - Recheck `disposed` *after* the caller-provided `isCurrent` callback (`!disposed && allowed === true`).
  - Snapshot `options` (`provider`, `isCurrent`, `journal`, `validateCanonical`, `session`) once at `createEvmExecution` construction, reject zero-address `session.account`, and normalize construction failures to `Error('INVALID_INPUT')`.
  - Validate `expectedRevision` and recheck `guard()` immediately after `parseIntent`/`parsePreparedEvmRequest` before `validateCanonical`.
  - Inspect `validateCanonical` return values via own data descriptors inside `try/catch` (`INTEGRITY_FAILURE` on malformed/throwing values) and recheck `guard()` before any provider call.
  - Capture `provider.request` and `journal.{reserve,markSending,recordBroadcast}` per call, verify `guard()` *before* invoking via `Reflect.apply` (and before setting `marking = true` on `markSending`), validate strict boolean own `ok` descriptors via `readOk`, and recheck `guard()` after `errorCode(error)`.
  - Use own enumerable data descriptors with valid own `length >= 1` and non-zero address validation in `selectedAccount`, without invoking unknown indexed getters; bound hex chain ID length (`<= 66`) and prepared-request string length (`<= 65536`) before UTF-8 encoding.
- Preserve durable journal marker => `BROADCAST_UNKNOWN` (`D9`), existing exact hash/chain/nonce checks, physical single-send slot, no automatic resend, and all current-main APIs. Preserve `ReleaseEnabled=0`; no default activation, live funds or deployment.

## Evidence and acceptance boundary
- The five recovered historical tests were placed in a **test-first Git commit** (`c16dc94`) followed by the narrow source fix (`3f23c77`).
- Six additional failing-first regression tests were added and verified **RED** (5 failing on pre-fix code reproducing `options` provider swap, preflight capability-getter invocation after retirement, `UNAVAILABLE` on malformed validator reply, `input` Proxy / `expectedRevision` reaching validator, and zero-length Proxy `eth_accounts` send) before hardening to **GREEN** (`23/23` pass in `packages/wallet/test/evm-execution.test.mjs`).
- Local bounded deterministic fuzzing (`seed=20261123`, `6,000` randomized reentrant retirement / hostile getter / concurrent admission / malformed input scenarios) passed with `0` unauthorized sends and `0` invariant violations.
- Local verification executed on this merged checkout (`typecheck`, `packages/{wallet,domain,exchange}/test/*.test.mjs`, `check:boundaries`, `test:build-policy`, `check:docs`, `check:governance`, `build`; note `cast calldata` parity test skips when Foundry is absent). Hosted CI checks, independent Tier C review, and explicit recorded owner authorization remain mandatory before any guarded main merge.

## Remaining adjacent risk
Historical overridden/hostile `AbortSignal` hook tests remain outside PR #247 and are tracked separately in stacked PR #248 (`fix/evm-abort-signal-hook-hardening-20261123`). Original failure receipts and PR40 ownership remain intact.
