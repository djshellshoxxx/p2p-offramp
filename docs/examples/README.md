# Offline developer examples

Small Node 24 scripts that use only `packages/domain/index.ts` and `packages/schemas/index.ts`. They contact no
network, sign nothing and grant no funding, release or retry authority. Run them from the repository root after
`npm ci --ignore-scripts`.

| Example | Shows |
| --- | --- |
| `review-terms.mjs` | Review EVM trade terms against a digest-pinned registry; derive a Solana trade ID |
| `lifecycle-labels.mjs` | Read a stored transaction label without treating an uncertain one as unsent |
| `parse-recovery-reference.mjs <export.json>` | List the trades in a private offline recovery export |

`packages/domain/test/developer-examples.test.mjs` runs every example. The EVM trade ID (the EIP-712 digest) has no
example: only the localnet wallet facade exports its derivation, and that facade is reserved for the localnet app.
