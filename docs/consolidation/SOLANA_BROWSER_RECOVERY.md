# Native SOL seller funding and recovery in the local browser

The local-validator build supports two starting points. A seller can compose or import fixed native SOL
terms and fund the proposed escrow, or either party can import an existing funded escrow's
public recovery document. Release, refund and payout each require their own review.
The default app has no Solana wallet or RPC connection. `ReleaseEnabled` remains `0`.

## Compose terms in the app

In an open profile, fill in **Compose a seller funding proposal** and choose **Compose proposal**.

| Field | Unit and limit |
| --- | --- |
| Seller, buyer | Two different Solana addresses. The seller address is checked against the wallet only at **Connect seller wallet**. |
| Principal | Whole lamports, at most 9007199254740991 |
| Fiat amount | Minor units with 0 to 6 decimal places. `12500` with 2 places is 125.00 |
| Time left to fund | Seconds from the finalized chain time. It must be longer than the configured submit margin and no longer than the time until expiry |
| Time until escrow expiry | Seconds from the finalized chain time: at least 1800 plus the submit margin, at most 604800 |
| Private payment instructions | Up to 4,096 UTF-8 bytes, without hidden or control characters |

The Worker reads finalized chain time through the existing read methods and turns both windows into absolute
chain-second deadlines. It generates the order ID, seller nonce and agreement salt. Network genesis and program
come from the embedded configuration. Capabilities are always empty.

Composing does not sign, send, save or establish peer acceptance. It returns two texts:

- **Proposal JSON** contains the public terms. The app copies it into **Funding proposal JSON**, where saving uses the
  same strict import as pasted terms.
- **Private agreement JSON** contains the fiat amount, payment instructions and salt in plain text. Only its hash is in
  the proposal. The app does not store it, and an encrypted backup does not contain it. Download it before you lock or
  leave the profile, and share it only with the buyer over a private channel.

The deadlines keep running while you exchange these files. Funding checks both windows again at review and refuses
expired terms. Compose new terms in that case.

## Start with fixed terms

To use existing terms instead, take the complete `terms` object produced for the intended local validator and immutable program.
For a disposable test ledger the maintained browser fixture uses `chain.documents.absent.terms`
in `scripts/test-solana-localnet-browser.mjs`. Wrap those original terms as follows.

```js
JSON.stringify({ format: 'p2p-offramp/solana-local-funding-proposal/v1', terms })
```

Paste that JSON (up to 4,096 UTF-8 bytes) into **Funding proposal JSON** in an open profile.
**Save seller funding proposal** records the terms in the encrypted vault. On that proposal,
review the manual risks and check each acknowledgment. Choose **Acknowledge settlement risks**,
then **Connect seller wallet** and **Review funding**. Check the parties, principal in
lamports, escrow and deadlines. Fees, rent and total debit are shown as unknown.
**Buyer payout readiness** warns when the principal is too small for the buyer's wallet to receive. It is advice from
one finalized read: a warning or an unknown result never blocks funding.
**Confirm and sign in wallet** requests one signature for the reviewed message.
An uncertain send stays in the journal. Use **Refresh finalized state** to reconcile it.
A finalized escrow adds a recovery card. A definitively dropped funding attempt requires an
explicit replacement review. This flow covers seller-directed funding. In-app negotiation of terms,
bilateral acceptance, browser SPL funding and public networks remain outside its scope.

## Authority and recovery

For a buyer's read-only view, choose **Use selected wallet**. Selection alone
does not connect the wallet. Open a separate buyer profile and paste the seller's
public recovery document into **Recovery JSON**. Set **Your role** to **Buyer**
and choose **Verify and save recovery document**. Choose **Decline and stay
read-only**, then **Refresh finalized state** to inspect the escrow. Keep each
party's encrypted backup private.

To inspect trades without a wallet, choose **Open watch-only without a wallet**. You can open, create or restore a
profile, import a recovery document, export, and refresh finalized escrow state and exits. This mode cannot connect,
compose or save a proposal, fund, review, sign, send, cancel or upgrade a journal. It may save finalized, failed or
dropped outcomes in the encrypted profile, and the recovery document of a proposal that was funded. An unsigned
transaction created in this profile stays listed as prepared; opening the same profile with a wallet selected cancels
it. A restored unsigned transaction may be recorded as dropped after it expires.

To save ciphertext without selecting a wallet, choose **Export a locked backup
without a wallet**. Under **Export a locked profile**, select the local ID, read
the notice and choose **Download unchecked encrypted backup**. To check the
saved file, return to wallet selection, open the matching original profile and
follow the [backup verification steps](../../apps/web/README.md#backups-in-the-local-trading-apps).
After a journal upgrade, export again to capture the new revision.

The main document discovers Wallet Standard registrations, then requires explicit wallet selection and connection.
Only `standard:connect`, `standard:events` and legacy `solana:signTransaction` are used. There is no generic signer or
sign-and-send command. A one-shot document grant names the exact base64 wire, account and local wallet chain.
Wallet scope events immediately revoke that grant and notify the Worker to dispose its native client. The physical
provider prompt remains occupied until its original promise settles, even after cancellation or lock.

The actual module Worker owns the vault session, canonical recovery documents, native client and sole RPC transport.
The document is checked against the separately embedded registry pin; it cannot install a new deployment or endpoint.
Importing a recovery document requires an existing escrow. Funding preparation requires an absent escrow. Backup restore creates a fresh profile/key while preserving original document and intent
provenance, signatures, uncertain markers and terminal history. Startup reconciles retained recovery documents;
proposal-only profiles load local journal history and require an explicit refresh or seller connection for chain
reconciliation. Neither path automatically resends. Recovery import refuses an occupied private record ID, including
unknown record families, and retains the revision inspected before that read for its single encrypted commit.

Either party may inspect an imported escrow without connecting or approving the risks.
Before connecting, acknowledge the risks for the selected role, terms and profile. A fresh-key
restore needs a fresh acknowledgment. Risk consent never substitutes for checking a bank receipt.
Use **Review journal upgrade** only after reading the [format and retention policy](../../packages/chain-solana/docs/retention.md).
Recovery reviews require an explicit connection matching the saved seller or buyer role. A definitively dropped
exit requires its own eligible replacement review; ordinary review cannot silently replace it. A dropped predecessor
with a successor cannot be reused, including after that successor is cancelled or fails. Stale selectors are refused
without locking the profile, while genuine storage conflicts still retire the session. Replacement controls also
require current chain eligibility and are revoked immediately when the wallet changes.

The native `prepare` handle is immutable, client/session branded and one-shot. The review shows the original roles,
principal, deadline, program pins, escrow, fee payer, exact message, recent blockhash, last valid height and payout
top-up. Confirmation rechecks finalized eligibility and the original blockhash before and after physical signing.
The signature and durable send marker are written with encrypted vault CAS **before** one RPC send. An uncertain
intent stays unresolved until finalized history proves an outcome or definitive expiry. Replacement then needs an
explicit new review; its provenance belongs to the new current profile. Release/refund never bundle payout.

Preparing or confirming a payout first reads the fixed recipient wallet at finalized commitment. If the principal
would leave that wallet below its rent-exempt minimum, the app refuses before the wallet opens and names the exact
missing lamports and the minimum. An executable recipient is refused too. The profile stays unlocked, no transaction
is sent, and the SOL stays in escrow. Bring that wallet to the stated minimum, then review the payout again. A failed
recipient read also refuses the payout, with a general error. The other party's wallet is not read for a payout, so its
state cannot block one. Release and refund never depend on the recipient's balance.

### When a transaction cannot be settled here

A validator that no longer keeps the blocks around an expired transaction cannot show whether it landed. The record then
stays open and this profile starts no other transaction for that trade. **Refresh finalized state** shows the reason
under the transaction, also in watch-only mode: the first slot the validator still has, the slot it would need, and what
the escrow showed at a named finalized slot after the expiry. The escrow state is not proof of what that transaction did.
Nothing is sent again, and the saved record does not change.

Two routes work:

- **Use the exits the escrow still allows.** Choose **Export public recovery JSON** on the trade, lock the profile, create
  a new profile and import the file with the same role. The new profile starts from finalized escrow state. The first
  profile and its record stay as they are.
- **Settle the record.** Run the app against a local validator that still has the full history and refresh.

An uncertain funding attempt without an escrow has nothing to recover, so only the second route applies to it.

A restored transaction without a saved signature is recorded as dropped after it expires. If the escrow shows its effect
anyway, for example a release sent from the original device, the app says so beside the record and does not name a sender.
The state stays dropped, and a payout the escrow allows stays available.

## Local fixture boundary

`buildWeb({ delivery: 'solana-localnet', solanaLocalnet: ... })` is a library-only entry. It requires explicit registry
bytes and their SHA-256, explicit margin values, one local finalized Solana network, one immutable program, native SOL
with nine decimals, and exactly `http://127.0.0.1:<port>/`. There is no ambient environment or CLI profile switch.
The artifact CSP permits exactly that loopback RPC origin. Default, demo, testnet and EVM-localnet builds reject this
application/native graph. The Solana graph rejects EVM, exchange, relay and wallet packages. Only its Worker RPC module
has a fetch allowance; the transport has a fixed method allowlist, bounded responses, no redirects and no retry.

The opt-in Rust `browser-localnet` feature is mutually exclusive with the existing synthetic `localnet` feature.
Its build script additionally requires the fixture marker, actual genesis bytes and a fresh program key. The fixture
checks that its RPC ports are free, starts pinned Agave 4.1.2, reads the real genesis, compiles SBPF v3 with that identity,
deploys to this disposable loopback ledger and removes the local upgrade authority. The native-only mint allowlist is
empty. The application proxy forwards all ordinary RPC responses unchanged, including `getGenesisHash`. One deliberate
withheld physical send tests unknown-outcome recovery; it is recorded as withheld and never presented as a broadcast.

The local fixture's explicit margin values are test inputs. They do not adopt the pending production margin policy,
create a production trust root, publish a signed release, deploy a public program or promote any D1 candidate.

## Verification and qualification

Run the focused source checks with:

```sh
node --import ./scripts/test-support/register-tsx.mjs --test --test-concurrency=1 apps/web/test/solana-localnet-*.test.mjs
npm run typecheck
npm run check:boundaries
npm run test:build-policy
```

The separate actual execution gate is:

```sh
npm run test:solana:browser
```

It requires the pinned Agave/SBF tools and Chromium. Missing tools or any skipped/failed required flow produce a
failure, never GREEN. `.github/workflows/solana-escrow.yml` retains its existing format, SBF build, Clippy, LiteSVM,
IDL and real-validator native acceptance gates and adds this browser run. Both native refund gates wait for real
chain time; there is no clock warp or skip-success path.

The browser gate serves the emitted artifact with its real CSP, runs its actual module Worker and IndexedDB, and
holds synthetic wallet keys only in Node. At each physical RPC send an independent proxy reads and decrypts the real
IndexedDB row, matches the exact message and known signature to a current-profile `sendMarked` record, verifies the
wire using Node/OpenSSL Ed25519, then forwards once. It checks cancelled review, wallet event during a pending signer,
release before separate payout, encrypted fresh-key restore without resending, definitive real blockhash expiry,
explicit replacement, and real-deadline refund before separate seller payout. Every qualified run prints genesis,
program/artifact pins, public marker proofs, original/fresh profile IDs and the withheld-send disposition.

The initial authoring environment has no Agave/SBF toolchain and cannot establish native/browser GREEN. Local unit,
type, source-graph and artifact checks are narrower evidence. A successful **exact-head hosted native/browser run**
and independent review remain required before this slice can be called integration-qualified. Existing synthetic
native harness results and in-memory tests do not substitute for that run.
