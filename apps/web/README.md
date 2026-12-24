# Static web client

The client starts with the local vault locked. The default build supports encrypted profiles, backups and fresh-key recovery on the current browser origin. Trading is disabled (`ReleaseEnabled: 0`).

## User guide

In **Settings**, choose **Start local screen counts** to count foreground visits to Home, Offers, Trade review, Recovery and Settings. Counting starts off. The five totals stay in memory and can be reviewed before an explicit JSON download. Stopping counts, changing profiles, locking the vault or leaving the page erases them.

| Task | Where | What to do |
|---|---|---|
| Create a profile | Home (`#/home`) | Choose **Create new profile**, enter and confirm a passphrase, accept the notice, then choose **Create encrypted profile**. Success opens the empty profile and displays its ID. Keep the ID and passphrase for later. |
| Open a profile | Home (`#/home`) | Choose **Unlock existing profile**. Select an ID from the local list or enter its 32 lowercase hexadecimal characters, then enter the passphrase. Choosing an ID fills the field. Unlocking requires the passphrase. |
| Back up a profile | Recovery (`#/recovery`) | Under **Export an encrypted file**, select or enter the profile ID, acknowledge the notice and choose **Download unchecked encrypted backup**. The download works while locked. Check that the browser saved the file and keep the passphrase separately. |
| Authenticate a saved backup | Recovery (`#/recovery`) | Unlock the matching source profile, then under **Authenticate a backup file against this profile**, select the saved file, enter its passphrase and choose **Verify this backup file**. **Recheck verified revision** asks the Worker to check its current stored verification fact. |
| Read a public QR code or compare a file fingerprint | Recovery (`#/recovery`) | Choose a camera, an image, a public text file or pasted text. Each input includes its format or capture instructions in its accessible description. The fingerprint controls describe which file details appear in the public code and how comparison works. |
| Restore a backup | Recovery (`#/recovery`) | Under **Restore an encrypted file**, select the encrypted JSON, supply its original passphrase, enter and confirm the destination passphrase and choose **Restore as new profile** after accepting the notice. The Worker authenticates the backup and writes a separate profile with fresh keys. A successful restore reports a new, locked profile ID and the record count. |

Every backup download is labelled **Authentication not checked**, including exports made while a profile is unlocked. Export copies the stored ciphertext. Explicit backup verification authenticates the complete selected file against the open profile's committed revision without writing or restoring data. Its displayed file and envelope digests describe that point-in-time check. Recheck before relying on the revision; profile changes, lock, cancellation or a replacement selection retire the verification fact. A checksum or an exported file does not establish this fact.

Restoring and unlocking a separate profile exercises fresh-key recovery. **Open restored profile** takes you to Home with the confirmed ID selected. If another profile is open, use **Lock vault** before unlocking the restored one. The restored profile needs its own exported file and verification; the original file does not match its new key and profile identity. Neither verification nor restore covers external-wallet spending keys, complete relay history or on-chain truth.

**If creation or restore is interrupted**, a profile may have been written before the page received the result. After an interrupted creation, reopen **Unlock existing profile** on the same origin and inspect its list before creating again. After an interrupted restore, choose **Check local profiles**. The form keeps retry disabled while the inventory is unavailable, busy or incomplete. A fresh list shows which IDs exist. It cannot establish which operation created an unfamiliar ID.

Profiles live in this browser's IndexedDB. A different origin can show an empty list even when the source profile still exists. With a profile unlocked, the **Offline transaction recovery references** section lets you inspect and export selected journal references. Keep the full encrypted backup for profile recovery. For historical chain inspection using those references, see the [canonical EVM recovery guide](../../docs/recovery/CANONICAL-EVM.md).

## Backups in the local trading apps

In either localnet app, **Export a locked profile** saves an unchecked
encrypted copy without connecting a wallet. To check the actual download,
unlock its original profile on the same browser origin. Under **Authenticate a
backup file against this profile**, select the saved file and enter its
passphrase. Choose **Verify this backup file**. Check the profile ID, revision
and file digest. A match applies only to that check. Export and verify again
after changing the profile. A fresh-key restore has its own ID and needs its
own backup.

## EVM localnet recovery and payment simulation

### Choose a test wallet

Use a disposable account on the local chain (31337). If the default injected
provider is absent or you want to choose another provider, select **Find
wallets** while the profile is locked. The browser listens for EIP-6963
announcements for three seconds and offers up to 16 choices. Names and domains
are unverified. A displayed name cannot authenticate a wallet. Ignore unsolicited
prompts and check the account and chain independently.

Choose **Use** beside the intended wallet. Selection does not request an account.
Open the profile, then choose **Connect wallet**. Lock the profile before changing
providers. Selection applies to this page only. Reloading discards the choice.
Locking the profile does not revoke permissions in the wallet.

### Trade and recovery

**Withdraw offer** removes your current listing from discovery locally and
requests removal from the relay. Others may retain copies. If the relay does
not confirm, the listing may reappear after you lock the profile. Ending a
private negotiation is a separate action. Neither changes accepted terms.

If an EVM localnet restore was interrupted, first
try unlocking the saved destination. If its messaging identity still needs
linking, select that destination and open **Finish an interrupted restore**.
Check both IDs. Enter the original file's `envelope.profileId` and the
destination passphrase. Linking requires an unchanged revision-zero destination
and the matching source identity. Keep the original file private.

Use disposable assets and fictitious payment details only. The buyer can
choose **Check escrow for simulated payment** after funding. Refreshing clears
the result. A successful check establishes escrow conditions only. The seller
must check receipt independently before reviewing a release.

On each EVM transaction review, compare the nonce, native value, estimated gas
fee and estimated total native debit with your wallet. The estimate uses the
prepared transaction and current gas price. It can change, and a revert can
still cost gas. **Unknown** means the estimate is unavailable. Check the final
fee in the wallet before signing. Token principal and allowances are separate
from gas. Ending a negotiation leaves any unused allowance in place.

### Recover an ERC-20 approval

If your wallet submitted a localnet token approval but the reply was lost, keep
the encrypted profile and reconnect the original seller wallet. On the affected
trade, find **Approval transaction hash**. Paste the approval hash from that
wallet's history on the same local chain and choose **Check approval receipt**.
Use only the 66-character transaction hash. Never paste a private key or seed phrase.

The check cannot sign or send. The Worker verifies the finalized transaction
against the original account, nonce, token, spender and amount. It records a
matching success or revert under **Transaction recovery status**. A visible
allowance alone cannot identify the transaction. If evidence is missing or
contradictory, keep the original record and do not repeat the approval.

After a restore, **Recheck and resume saved trade** still requires the original
agreement and a live funding window. Every new transaction requires its own
review and wallet confirmation.

### Localnet operating requirements and known limits

- Release, refund and funding are judged on chain time and the `finalized` tag.
  The local chain must keep producing blocks. The test harness starts Anvil with
  `--slots-in-an-epoch 1` in `scripts/lib/localnet-fixture.mjs`, and its `mine()`
  helper calls `anvil_mine`. Without new blocks, the chain time these checks read
  does not move.
- A wallet rejection or a lost `eth_sendTransaction` reply is treated as possibly
  broadcast (`BROADCAST_UNKNOWN`). The durable marker is kept and nothing is resent.
  The lifecycle uses `evmFinalityPolicy(network, 1, 12)` in
  `apps/web/src/localnet/controller.ts`. A dropped-nonce classification needs
  `latest >= preparedAtBlock + 12`, so the trade stays held until then. Only a fresh,
  explicit attempt can send again.
- Deferred payout credit is paid out outside the app. There is no retry, sweep or
  automated send. See `docs/recovery/CANONICAL-EVM.md`, `prepare-withdraw` (lines 103-110).
  The settlement receipt shows the same note when the payout was deferred. After any
  external send, keep the transaction hash, wait for the finalized policy, and reread
  the receipt, inclusion and escrow state independently.
- The profile holds at most 8 trades (`MAX_TRADES` in `apps/web/src/localnet/controller.ts`).
  A new trade is refused while the cap is full and no saved trade matches.
- `trade.archive` (confirmed command, `apps/web/src/localnet/validation.ts`) deletes the
  trade's saved record, history and consent entries, and frees its slot. It is allowed
  only when no attempt is outstanding and no review is pending, and either the finalized
  escrow is released or refunded, or the finalized and latest reads both show no escrow
  and that block's timestamp is at or after the acceptance deadline. It tombstones the
  terms in the replay store first, so a repeated offer does not bring the trade back.
  It makes no wallet request.
- A saved trade that this build cannot support (unknown network or deployment, unlisted
  asset or capability, a changed deployment address, or over capacity) no longer blocks
  unlock. It is listed read-only as quarantined with its reason and terms hash, counts
  toward the 8-trade cap, and grants no action, including archive. Damaged records
  (bad encoding, wrong own key, hash mismatch, duplicates) still abort the unlock. Use
  `docs/recovery/CANONICAL-EVM.md` for any exit of a quarantined trade.
- After a finalized release or refund, the receipt shows the recipient's credit
  (`pendingWithdrawals`) for both roles without a transaction hash. A failed or older
  read is shown as unavailable, never as zero.
- Failed negotiation publishes are shown as unknown outcomes and are not resent
  automatically. A take, offer or accept that the relay does not acknowledge reports
  `RELAY_ACK_UNKNOWN`. A cancel or reject that cannot be published reports
  `NEGOTIATION_DELIVERY_UNKNOWN`. Any later send is a new action the user starts.
- Ending a negotiation is final locally, so it first waits (at most 10 seconds) for a free
  relay publish slot. Without one, a manual cancel or reject ends and sends nothing and
  reports `NEGOTIATION_END_NOT_SENT`. After `ad.withdraw`, takes whose cancel could not be
  sent stay open and are reported once as `NEGOTIATION_STILL_OPEN`, or as
  `NEGOTIATION_PARTLY_OPEN` when another take ended here without confirmed delivery. The
  user ends each remaining one by hand. Nothing is sent later automatically.
- A take, offer or accept that was not acknowledged can be republished by the explicit
  `delivery.retry` command (**Retry delivery** in Private negotiations). It resends the
  identical held wrap, signs nothing and makes no wallet or RPC call. It is refused while
  a review is pending or once the message has been superseded, expired, ended or locked,
  and allows at most 5 attempts per message. The held wrap is kept in memory only, so a
  lock or reload discards it. A failed cancel or reject is never held. This command awaits
  owner contract review (`docs/engineering/FEATURE_COMPLETION_TRACKER.md`).

## Public Solana recovery document in the local validator profile

In the separate Solana localnet recovery app, unlock the profile containing an
imported funded escrow and choose **Export public recovery JSON** on that escrow.
The file preserves its original validated recovery document: deployment and
genesis identity, public terms, seller and buyer addresses, and derived escrow
addresses. The filename includes the terms hash. The export reads the selected
profile and makes no additional RPC, wallet connection, signature or transaction.

This public document and the encrypted profile backup serve separate purposes.
Keep the encrypted backup for the private profile and transaction journal; the
public JSON can be used with the existing
[portable Solana recovery tooling](../../contracts/solana/RECOVERY.md). It fixes
which deployment and terms to inspect and does not establish current chain state.
The separate local-validator build also supports seller-directed native SOL funding.
Open an encrypted profile and paste the fixed proposal into **Funding proposal JSON**.
Choose **Save seller funding proposal**. Read and check each disclosure and choose
**Acknowledge settlement risks**, then **Connect seller wallet** on the saved card.
Choose **Review funding**, check the seller, buyer, lamports, deadlines, escrow address and
fee information, then choose **Confirm and sign in wallet**. Use **Refresh finalized state**
to check the outcome. The recovery card appears once the validator reports the finalized escrow.
The [local-validator guide](../../docs/consolidation/SOLANA_BROWSER_RECOVERY.md) describes the proposal input.

## Developer guide

`src/app-services.ts` starts `AppRuntime` with `{ version: 1, ReleaseEnabled: 0, connectOrigins: [] }` and a same-origin dedicated module Worker. The Worker owns IndexedDB access and the authenticated vault session. The React UI uses the services interface for profile inventory, creation, unlock, encrypted export, explicit backup verification and restore. Profile IDs are public selection metadata. The UI keeps them out of route URLs.

The document revokes its current handle on lock or `pagehide`. The Worker also enforces a five-minute idle deadline. Status polling does not extend it. Requests and replies carry a generation and request ID so the document can ignore a late result after cancellation or lock. That revocation can occur after a durable profile write, which is why an interrupted operation needs a fresh inventory check.

Run from the repository root with Node 24 or newer. The browser fixtures use Chromium on loopback by default. Set `P2P_CHROMIUM` to the executable path if automatic discovery cannot find it.

```sh
npm ci --ignore-scripts
npm run build
node scripts/test-runtime-browser.mjs
node scripts/test-web-build-browser.mjs
npm run test:backup:browser
```

The backup verification journey also accepts `P2P_BACKUP_BROWSER=firefox` or
`P2P_BACKUP_BROWSER=webkit`. Install the matching engine with the locked Playwright
CLI, for example `node node_modules/playwright-core/cli.js install --with-deps firefox`,
then run `P2P_BACKUP_BROWSER=firefox npm run test:backup:browser`. The hosted matrix
is configured to run both engines with the same journey and assertions. This is scoped engine
qualification; it does not certify Safari, mobile devices, wallets or the full app.

The build type-checks the project and emits the default static app in `apps/web/dist/`. The runtime fixture exercises native Worker and IndexedDB operations. The web fixture drives the emitted UI through profile creation, export, restore, explicit unlock and interrupted-restore reconciliation. Both run locally. Hosted Pages checks and the two-party trading workflow require separate qualification.

[Developer guide and broader test commands](../../docs/wiki-source/Developer-Guide.md)
