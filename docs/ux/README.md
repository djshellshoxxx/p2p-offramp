# First-time trader UX specification

Status: draft, 2026-12-16. Engineering specification for the client UI. Trading stays disabled in the shipped build
(`ReleaseEnabled=0`); nothing here enables funds, signing or a network.

Related: [research matrix](research-to-requirements-matrix.md) · [design system](design-system.md) ·
[status model (machine-readable)](trade-status-model.json) · [release readiness](RELEASE-READINESS-2026-12-16.md)

## 1. Audience and principles

The primary user has never traded peer to peer. They know their bank app and may have a wallet. They do not know what
escrow can and cannot do. The UI therefore follows five rules, each traced to findings in the research matrix:

1. **One status, one next step.** Every trade shows exactly one status, who must act and what to do now
   (`nng-h1-visibility-of-system-status`).
2. **Evidence before labels.** A settled or successful label needs fresh, finalized chain evidence and no pending
   transaction. A UI label never authorizes fund movement (`TradeStatusView.authorizes` is the literal `false`).
3. **Exact money, plain words.** Amounts are shown exactly. Derived figures (the effective price) are truncated, never
   overstated, and labelled as rounded when inexact. Nothing is silently converted.
4. **Say what escrow cannot do.** Escrow cannot see bank payments, cannot prove payment and cannot reverse one. A
   dispute does not guarantee recovery. This copy is catalog severity `critical`.
5. **No artificial urgency.** Countdowns come only from the agreed deadlines. Copy never pressures a decision.

## 2. Information architecture

| Area | Current route | Job | State in this branch |
|---|---|---|---|
| Home | `#/` | Profile unlock/create; teach the five trade steps, escrow limits and safety checks | Guide added |
| Marketplace (Offers) | `#/offers` | Review trade terms read-only; samples in the demo build | Unchanged |
| Trade review | `#/trade/<id>` | Plain-language summary, then exact terms, then risks and blocked reasons | Summary added |
| My trades | localnet build only | Per-trade status card, actions gated by the controller | Status card added |
| Wallet | not in the static build | — | Out of scope (no wallet connection in shipped build) |
| Recovery | `#/recovery` | Encrypted backup, verification, restore | Unchanged |
| Settings | `#/settings` | Language, privacy, diagnostics, updates | Unchanged |

The mission's target navigation (Home / Marketplace / My trades / Wallet / Settings) needs routes the shipped build does
not have yet. Adding them is backlog: it changes the shell and the browser gates, and needs trading enabled to be
meaningful.

## 3. Journeys

### 3.1 Seller (crypto to money)

1. Agree on terms → status *Offer under discussion*, then *Accepted, escrow not funded yet*; next step *Lock the crypto*.
   Locking is recommended only before `recommendedFundingDeadline()` = min(acceptance deadline −
   `FUNDING_SUBMISSION_MARGIN_SECONDS`, escrow expiry − `SELLER_FUNDING_CUTOFF_SECONDS`).
   - The 120 s margin mirrors the exchange's `FUNDING_SAFETY_MARGIN_SECONDS`: the app itself refuses to start funding
     that close to the acceptance deadline. A test pins the two constants equal, and it checks the card against the
     controller's refusal.
   - The 2700 s cutoff is the buyer's 1800 s payment cutoff plus `BUYER_MIN_PAYMENT_WINDOW_SECONDS` (900 s). Funding at
     the last recommended moment therefore still leaves the buyer up to 15 minutes, less the time the funding takes to
     confirm.
   - After that, both people are told *Too little time is left before this agreement's deadlines to lock the crypto
     safely and still give the buyer time to pay and the seller time to release. Do not lock crypto or pay for this
     agreement. Agree new deadlines instead.* No step is marked current and no release checks are listed.
   - This is display guidance only; the contract still decides. With the localnet defaults (900 s to accept, 3600 s
     escrow), funding is recommended for the first 780 s after the offer.
2. Fund escrow in the wallet → *Waiting for the chain to confirm* until the funding transaction is finalized.
3. *Crypto locked in escrow*; next step *Check your own bank or payment account. Release only when the full agreed
   amount has arrived.* Release requirements list shows the manual bank check as *Seller checks*. The seller may
   release until the escrow expires.
4. Release → *Waiting for the chain to confirm* → *Completed, crypto released* (chain evidence only).
5. If the escrow expires first: *Escrow expired, refund available* (no release checklist: release is impossible);
   refund returns the crypto. After the refund the seller is told to return any payment the buyer made and that a
   failed transfer may be held in the escrow for withdrawal. `refund()` is callable by anyone after expiry.

### 3.2 Buyer (money to crypto)

1. Review the offer; accept only if every amount and deadline is right. The seller must lock the crypto before the
   acceptance deadline, and only while 30 minutes to 7 days remain before escrow expiry (G16); otherwise the agreement
   shows *Offer expired*. While the seller can still lock, the buyer is told to wait for funding and not to pay. The
   seller is told to wait when more than 7 days remain. Both are told it is too late to lock when 45 minutes or less
   remain before expiry, or 2 minutes or less remain before the acceptance deadline. An open offer in that last window
   does not invite acceptance either.
2. While the escrow is not funded: payment guidance *Buyer: do not send money now.*
3. *Crypto locked in escrow* and at least `BUYER_PAYMENT_CUTOFF_SECONDS` (1800 s, the G16 minimum escrow duration)
   before expiry on both chain time and the device clock: *Pay the exact agreed amount using only the agreed payment instructions...* Inside the
   cutoff: *Do not pay now. Too little time is left...* The cutoff covers finalized-block lag and the seller's check.
4. *Completed*: check the wallet and keep records. *Refunded*: if you paid, contact the seller; the app cannot recover it.

## 4. Trade status model

Source of truth: `packages/domain/src/trade-status.ts` (`deriveTradeStatus`). Published copy:
[trade-status-model.json](trade-status-model.json), drift-tested in `packages/domain/test/trade-status.test.mjs`.

```mermaid
stateDiagram-v2
  [*] --> proposed: negotiation taken/offered
  proposed --> accepted: both acceptances verified
  proposed --> expired: G16 funding window closed
  proposed --> cancelled: rejected or cancelled
  accepted --> awaiting_confirmation: funding submitted
  accepted --> expired: G16 funding window closed
  awaiting_confirmation --> in_escrow: funded, finalized
  in_escrow --> awaiting_confirmation: release submitted
  awaiting_confirmation --> completed: released, finalized
  in_escrow --> refund_available: chain time >= escrow expiry
  refund_available --> awaiting_confirmation: refund submitted
  awaiting_confirmation --> refunded: refunded, finalized
  completed --> [*]
  refunded --> [*]
  expired --> [*]
  cancelled --> [*]
  note right of awaiting_confirmation
    Any pending transaction, provisional
    result, or stale/unavailable/reorged
    chain read blocks every settled label.
    Unhealthy reads give "indeterminate".
  end note
```

Rule order (first match wins): invalid input → stale/unavailable chain → pending transactions → provisional result →
released → refunded → funded (by chain time and the buyer payment cutoff) → negotiation and acceptance, where any open
negotiation expires once the G16 funding window has closed on chain time. An accepted negotiation whose counterparty
acceptance cannot be verified yet reads as *status unknown* (refresh), never as an open discussion. Terms with no
usable negotiation record (for example a restored agreement that cannot resume) still expire once the window closes.
Rejected, cancelled and invalid-acceptance records keep their own labels after the window closes. Advice thresholds
(the buyer payment cutoff, the funding cutoff and the funding margin) use the later of chain time and the device clock,
because a finalized chain timestamp lags real time and the exchange checks its margin on the device clock. A device clock
can only make advice more cautious; status labels, evidence and countdowns use chain time alone. Release checks are
listed only while a release is still possible: not after expiry, on the refund path, in a terminal state, when the
advice is not to lock, or when the trade cannot continue (*start a new negotiation*).

Rendering rules: while the escrow is active, the card shows the time left before expiry, computed from the last chain read (never the device clock). The *Buyer pays* step is never shown as done (it reads *Not checked by the app*), because the app
cannot see fiat payments. The evidence line reads *the last confirmed chain read* rather than claiming confirmation.
In the localnet build, `TradeList` gives every trade a `LocalnetTradeStatus` card, which derives the status from the
device clock at render time and re-renders every 5 s, so a snapshot older than the controller's 60 s window reads as stale on its first render. Each card's
heading carries the trade's short id so screen-reader landmarks stay unique. The model deliberately does **not**
represent *payment reported*, *payment verified* or *disputed*: the contract cannot observe fiat, and no dispute
mechanism exists in this build.

## 5. Financial review (trade summary)

Shown above the exact terms on every trade review (`apps/web/src/ui/trade/TradeSummary.tsx`):

| Row | Source | Rule |
|---|---|---|
| The seller locks in escrow | `amountBaseUnits`, asset decimals | Exact decimal, asset id |
| The buyer sends to the seller | `fiatMinorUnits`, `fiatScale`, currency | Exact |
| Price per 1 whole coin or token | `effectiveRate()` | bigint; truncated to fiat scale + 2 places; "Rounded down" note when inexact |
| Fees | terms + BasicEscrow | No platform fee in these terms; the wallet shows network fees |
| Accept and lock in escrow before | `recommendedFundingDeadline(acceptBeforeSeconds, escrowExpirySeconds)` | min(acceptance deadline − 120 s, expiry − 2700 s); device-clock countdown (display only); chain decides |
| The seller can release until | `escrowExpirySeconds` | Countdown plus "after that, only a refund to the seller" |

Re-authorization on material change: terms are canonical and hashed; any change produces a new terms hash and requires
new signatures from both people (existing negotiation machine). The summary never edits amounts.

## 6. Error and status copy guidelines

- Say what happened, what it means for the money, and the one thing to do next. No error codes as the main message.
- Never say *paid* or *received* for fiat. Say *the seller has checked their own account*.
- Never say *safe*, *guaranteed*, *anonymous* or *protected* without the limit next to it.
- Unknown state is a state: *Status unknown, do not act yet* with *Refresh the status*.
- All copy lives in `apps/web/src/ui/locale/en.ts`; safety copy is in the `critical` set and cannot fall back silently.

## 7. Disputes

No dispute or mediation flow exists. The UI must not imply one. Current copy: escrow cannot guarantee that a
disagreement ends with your money returned; after a refund the buyer must contact the seller; the app cannot recover a
payment. A dispute specification is backlog and needs product and legal review before any UI.

## 8. Performance and privacy

- No telemetry was added. Components are pure renders of local state.
- Lab Core Web Vitals (LCP ≤ 2.5 s, INP ≤ 200 ms, CLS ≤ 0.1) were **not measured** in this branch.
- The localnet snapshot gained two read-only fields (`chainFresh`, `chainTimeSeconds`); no new storage or network use.
