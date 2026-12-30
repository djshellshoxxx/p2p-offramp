# Consolidated relay implementations

The canonical G19/G21 API is `createRelayPool` from `src/pool.ts`, with `src/ad.ts`
and `src/nip01.ts`, exported through `index.ts` and used by the private exchange.
It uses the G05 broker, the full project advertisement schema, native NIP-01 frames
and the established relay-lifetime regression suite. Those modules and their
history were consolidated from the preserved remote integration.

The independently developed restricted local profile is retained without replacing
that API: `src/advertisement.ts` and `RelayPool` in `src/local-pool.ts`. Its tests
are `advertisement.test.mjs`, `bip340-vectors.test.mjs` and `local-pool.test.mjs`.
It is used only for local compatibility/evidence and is not exported through the
canonical package facade. Its exact wire profile differs from the canonical API;
do not mix books, filters, frames or constructors across these implementations.
Both remain excluded from the default app graph. The canonical normative contracts
and remote evidence remain at their original specification/handoff paths.

## Canonical pool: stored history and subscription end

Both rules live in `createRelayPool` (`src/pool.ts`) and are covered by `pool-history-replay.test.mjs`,
`pool-stored-history.test.mjs` and `pool-subscription-closed.test.mjs`.

**Stored-history allowance.** A relay replays stored events right after `REQ`, faster than the per-relay token bucket
(burst 20, 120 per minute), so the bucket alone delivered only about 20 of a 50-event replay. Each subscription now has a
pre-EOSE allowance on each relay: the sum of its normalized filter limits, at most `POOL_LIMITS.maxFilterLimit` (100).
A frame that arrives over the bucket is inspected only if its opening names a subscription that is still before EOSE, is
charged to that subscription alone, and is delivered while that subscription has allowance left, so the pre-EOSE total is bounded by the sum of the live subscriptions' limits.

- Duplicates (same subscription and event id) never consume the allowance and still do no signature work.
- A bounded inspection budget (twice the allowance per subscription) caps how many over-bucket frames are parsed, so a
  flood cannot turn the allowance into unbounded parse work. When it is spent, one more inspection stays reserved for that
  subscription's `EOSE`, so the end of its stored history is not lost behind duplicates. It is used once and never renewed
  on that connection.
- After EOSE, beyond the subscription limit, or for any frame that is not stored history of a live subscription, the
  existing bucket, overload ban (three consecutive overloaded 10 s windows) and penalties apply unchanged. Shed frames
  are not penalized and over-bucket frames still count toward the overload windows.
- A reconnect re-sends `REQ`, re-arms the allowance and replays through the same dedupe, so no event is delivered twice.

**Subscription end signal.** The pool ends a subscription on one relay in two cases: it received
`POOL_LIMITS.maxEventsPerSubscription` (1000) new events and sent `CLOSE`, or the relay sent `CLOSED`. Both used to be
silent, so ad discovery or the gift-wrap inbox could just stop. `SubscriptionHandlers` has an optional
`onClosed(relayId, reason)` where `reason` is `'event-cap'` or `'relay-closed'`.

- Fixed vocabulary only: relay-supplied `CLOSED` text is never surfaced.
- Called at most once per connection, for each relay and subscription. Not called for `closeSub`, `pool.close()` or a
  reconnect. After a reconnect the re-sent `REQ` can end again on the new connection, and then it is called once more.
- A throwing handler is ignored, and the handler may close its subscription or the pool.
- The relay stays `open`, nothing is penalized and the pool never resubscribes by itself. The owner decides whether to
  subscribe again, for example with a new `since`. A later reconnect still re-sends the original `REQ`.

## Canonical pool: explicit reconnect

`reconnect()` is for a user who asks for a new connection. It drops the current connections and opens new ones for the same
subscriptions, with the same ids and dedupe, so the owner keeps its sessions and does not subscribe again.

- At most once per `POOL_LIMITS.minManualReconnectIntervalMs` (10 s). A refused call returns `COOLDOWN_ACTIVE` with
  `retryAfterMs` and changes nothing. The other refusals are `CLOSED`, `NO_SUBSCRIPTION`, `NO_RELAY` and `RELAY_BANNED`.
- `ok: true` means that the connections were dropped and may be opened again, not that a relay is connected. Read `status()`.
- A publish in flight settles as `unknown`: the relay may already have the event. Nothing is published again.
- A `failed` or `blocked` relay is tried again with a new reconnect budget. A `banned` relay stays banned, penalties are kept,
  and every new socket needs a new permit from the transport policy. Sockets that are still closing keep their slot.
- The pool never calls it. It is covered by `pool-reconnect.test.mjs`.

## Explicit re-send of an identical signed event

`createRetransmitStore` (`src/retransmit.ts`) keeps a signed event whose delivery is unknown and sends exactly that event again
when the user asks (`manualTrigger: true`), within a retry cap, a cooldown and a lifetime. It signs nothing and has no timer.
For public adverts and their deletions:

- An advert is refused with `EXPIRED` from its own expiry on, even if the store lifetime is longer. Pass Unix milliseconds.
- Register each deletion when it is first published, whatever its outcome. From then on every advert of that order created at or
  before the deletion is refused with `WITHDRAWN`, also after both entries were removed. A later republish is not affected.
- Register each published revision too. An advert is refused with `SUPERSEDED` once one of the same author and order with a higher
  revision or a later creation time was registered, also after that one was removed, expired or did not fit.
- The deletion itself can be sent again until a relay accepts it. Neither proves that a relay removed the advert.
- The record is in memory. After a restart the store knows no earlier deletion or revision, so do not rebuild it from old adverts.

Covered by `retransmit.test.mjs` and `retransmit-adverts.test.mjs`.

## Canonical pool: publish slots

Read and publish sockets share the `maxRelays` budget. A publish settles on the relay's answer, but its
socket keeps the slot until the native close event, which arrives in a later task. A publish started before that is refused
with `LIMIT_EXCEEDED` and opens nothing. `publishSlot(signal)` waits for the slots, for at most `publishTimeoutMs`, and
returns whether they are free. It sends and reserves nothing. Call it before a step that cannot be undone and must be
followed by a publish. `awaitPublishSlot(signal)` is the same wait and returns `{ free: true }` or `{ free: false, reason }`
with the reason `RELAY_BANNED`, `NO_RELAY`, `TIMEOUT`, `CANCELLED` or `CLOSED`. Only `TIMEOUT` can be cured by asking again. A
ban lasts for the life of the pool, so tell the user that instead of asking them to wait. Both are covered by `pool-publish-slot.test.mjs`.

## Restricted local advertisement and relay boundary

These modules implement test-only G19/G21 validation and bounded relay orchestration. They are excluded from the
application core graph, open no global WebSocket/fetch connection, choose no endpoint, and grant no trading authority.
The pool accepts an injected connector that must apply the caller's transport policy. It never discovers or falls
back to a different relay. There is no verified-private route claim.

## Interfaces

- `validateAdvertisement(bytes, nowSeconds)` validates native NIP-01 event ID and BIP-340 signature, then the exact
  project G19 public advertisement. Unknown configured time blocks validation. Return codes are fixed and never
  contain frame contents or foreign diagnostics.
- `advertisementEventId(unsignedEvent)` is a serialization helper for trusted composition/test fixtures, not an
  untrusted-input parser or signer. Root's local harness may create synthetic events with deterministic test-only keys.
- `AdvertisementBook.ingest(bytes, nowSeconds)` retains highest known revision by maker/order, flags equal-revision
  conflicts, and rejects stale revisions. A strictly newer signed revision clears conflict. `snapshot(nowSeconds)`
  hides expired ads; no returned entry proves custody, solvency, a wallet identity or fiat settlement.
- `RelayPool` takes approved relay IDs, trusted time, and an injected `RelayConnector`. `subscribe({since,limit}, fn)`
  issues native `REQ` frames; its disposer issues `CLOSE`. `publish(eventBytes, signal)` sends the identical signed
  native `EVENT` at most once per connected relay for that explicit call. Native `OK` gives accepted/rejected;
  timeout, disconnection or cancellation gives unknown. Nothing is automatically republished.
- `dispose()` cancels subscriptions, pending ACKs/retries and connector signals, clears book data, and waits for
  physical close. A connector ignoring abort remains owned until it returns and its eventual socket closes. Failed
  physical close permanently blocks that pool slot, even on explicit retry. A never-settling connector means disposal
  remains pending; cancellation cannot pretend that an underlying physical resource disappeared.
  Repeated disposal returns the same promise. `unsettledSlots` reports retained/failed-close uncertainty after disposal.

## Restricted local profile and bounds

The G19 field names come from `spec-orderbook-visibility-and-expiry.md`: app, v, orderId, revision, networkId,
assetId, amount, currency, railClass, maker, expiresAtSeconds and termsDigest. They are the only accepted content keys.
The profile uses lowercase 32-byte order/digest/maker hex, canonical positive uint256 base-unit amounts, safe positive
integer revisions, ASCII identifier strings up to 64 characters, and uppercase three-letter currency identifiers.
Kind is 30078; exactly one `d=p2p-offramp:v1:<orderId>` and one matching NIP-40 expiration tag are accepted. Additional
tags/fields are refused. Ad lifetime is positive and at most 3600 seconds. Future timestamps and expired ads are refused.

These deliberately narrow lexical/tag choices are a local implementation profile, not a demonstrated second-client
interoperability contract. G19 does not freeze a rail-class vocabulary, time-authority policy or cross-client canonical
content serialization. The implementation must not be advertised as interoperable until those contracts and fixtures
are qualified. It does not implement NIP-09 cancellation, NIP-11 capability discovery, NIP-17/44/59 private exchange,
identity-key signing, or encrypted outbound queueing. Public ads expose their exact amount, timing, network and author;
expiry/deletion cannot make observers forget them. The pool has no persistent plaintext queue.

Bounds: 4 configured relay slots, 4 active subscriptions per relay, 64 KiB incoming frames/events, 8 KiB ad content,
1000 retained orders, 4096 dedup IDs, 32 outstanding explicit publications, 120 frames/minute token refill with burst
20, subscription history at most 24 hours and requested/returned limit at most 100. Overload in three consecutive
10-second windows disconnects. Connection deadline is 30 seconds; ACK deadline is at most 30 seconds. Reconnect uses
full-jitter 1/2/4/8/16/30-second bounds, six retries, stable reset after 60 seconds, and only while subscriptions remain.
Expired/evicted history is not a durable anti-replay registry; funding must revalidate the original signed terms and
on-chain seller nonce regardless of discovery history. Callers using snapshots must recheck current time before acting.

## Provenance and verification

Native protocol text inspected at nostr-protocol/nips commit `400d157c53264b8e58c7b3cdbd21ef546fb7a157`:

| Source | SHA-256 |
|---|---|
| [01.md](https://github.com/nostr-protocol/nips/blob/400d157c53264b8e58c7b3cdbd21ef546fb7a157/01.md) | `d5c5ce2b5639eee440b5d342dbe81af42008838cb260ec04acaffaffd29dcaf7` |
| [40.md](https://github.com/nostr-protocol/nips/blob/400d157c53264b8e58c7b3cdbd21ef546fb7a157/40.md) | `1e88a08583391084fc95b842932119555cb270988612261fbb78017e84a0dc78` |

Verification uses existing exact-pinned `@noble/curves` and `@noble/hashes` 2.4.0. Their repository crypto review gates
remain pending. Test events use explicitly synthetic deterministic keys; never fund or reuse them. This is not an
independent cryptographic audit, a production endpoint qualification, or an interoperability certification.

Run from repo root:

```sh
node packages/relay/test/advertisement.test.mjs
node packages/relay/test/local-pool.test.mjs
npm run typecheck
```

## Independent native relay qualification

`npm run test:relay:native` runs the canonical pool and real Nostr crypto against
the pinned, independently maintained `nak serve` / Khatru relay on disposable
loopback sockets. It requires the exact `P2P_NAK` binary; it never substitutes the
in-process fake relay or silently skips a missing tool. The additive hosted job
is `native-nostr-relay`.

The [native relay evidence and runbook](../../docs/integration/NOSTR-RELAY-INTEROPERABILITY.md)
records source/binary pins, actual local results and the tested boundaries.
This qualifies a development transport profile, including refusal when AUTH is
required. Product NIP-42 signing, inbox discovery, public relay access, TLS and
privacy/release acceptance remain separate gates.
