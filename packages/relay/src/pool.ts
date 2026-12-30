/**
 * Bounded Nostr relay pool (G21). Relay data is untrusted discovery input: every delivered event passes size, shape,
 * subscription, filter, rate, dedupe and signature checks, and carries no trade authority (G08).
 *
 * Every socket is opened only after the G05 broker issues a permit for the exact relay endpoint id (channel 'relay');
 * a refusal (strict mode without verified-private coverage, unknown endpoint, expiry, revocation) means no connection
 * and no direct fallback. The scope is re-checked on every inbound frame and revokes the socket when it lapses.
 *
 * The relay URL is canonically bound to the broker's detached registered endpoint before either read or publication
 * opens a socket. Only credential/fragment-free WSS destinations are supported. The platform WebSocket assembles a
 * whole message before this code sees it, so the frame cap bounds parse/crypto cost, not transient network buffering.
 * Read and publication sockets share maxRelays slots, including sockets closing without a close event. Publications
 * return LIMIT_EXCEEDED before opening any socket when all targets cannot fit; they are never queued or retried.
 *
 * Stored history: a relay replays stored events right after REQ, faster than the steady per-relay bucket. Each
 * subscription therefore has a pre-EOSE allowance (its normalized filter limits, at most maxFilterLimit) that admits
 * over-bucket frames until EOSE. Duplicates never consume it, a bounded inspection budget (plus one look reserved for the
 * EOSE itself) caps the parse work, and after
 * EOSE or beyond the limit the bucket, overload ban and penalties apply unchanged.
 * A subscription the pool (event cap) or the relay (CLOSED) ends is reported once through the optional `onClosed`
 * handler with a fixed reason; the pool never resubscribes by itself and never forwards relay-supplied text.
 */
import type { Permit, SessionTransportPolicy, TransportScope } from '../../transport/index.ts';
import type { RouteError } from '../../transport/index.ts';
import { encodeClose, encodeEvent, encodeReq, matchesFilters, parseEvent, parseRelayFrame, FRAME_LIMITS, isHex64, withinBytes } from './nip01.ts';
import type { EventCrypto, NostrEvent, RelayFilter } from './nip01.ts';
import { indexedValues } from './snapshot.ts';

const GIFT_WRAP_KIND = 1059;
export type RelayBroker = Pick<SessionTransportPolicy, 'authorize' | 'capture'>;
/** The subset of WebSocket this pool uses. The default connector is the platform WebSocket. */
export interface RelaySocketLike {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(text: string): void;
  close(): void;
}
export type RelayConnector = (url: string, signal: AbortSignal) => RelaySocketLike;
export const webSocketConnector: RelayConnector = url => new WebSocket(url) as unknown as RelaySocketLike;

export type PoolError = RouteError | 'INVALID_FILTER' | 'CLOSED';
export type PoolResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: PoolError };
export interface RelayConfig { readonly endpointId: string; readonly url: string; }
export type RelayState = 'idle' | 'connecting' | 'open' | 'backoff' | 'blocked' | 'failed' | 'banned';
export interface RelayStatus { readonly endpointId: string; readonly state: RelayState; readonly reason: string | null; readonly failures: number; readonly penalty: number; }
export interface PublishResult { readonly eventId: string; readonly relayId: string; readonly status: 'accepted' | 'rejected' | 'unknown'; }

export const POOL_LIMITS = Object.freeze({
  maxCandidates: 16, maxRelays: 4, maxSubscriptionsPerRelay: 4, maxFiltersPerSubscription: 2, maxFilterLimit: 100, maxHistorySeconds: 86_400,
  /** NIP-59 randomizes wrap timestamps up to 2 days into the past (+ skew), so wrap-only filters may reach back 3 days. */
  maxGiftWrapHistorySeconds: 259_200,
  eventsPerMinute: 120, burst: 20, overloadWindowMs: 10_000, overloadWindowsToDisconnect: 3, maxEventsPerSubscription: 1000,
  maxDedupIds: 4096, maxPublishInFlight: 32, banPenalty: 10, maxReconnects: 6,
  /** Shortest time between two accepted `reconnect()` calls. Each one lets a relay replay its stored history again. */
  minManualReconnectIntervalMs: 10_000,
});
export interface PoolTiming {
  readonly backoffCeilingsMs: readonly number[]; readonly stableMs: number; readonly connectTimeoutMs: number; readonly publishTimeoutMs: number;
}
export const DEFAULT_TIMING: PoolTiming = Object.freeze({ backoffCeilingsMs: [1000, 2000, 4000, 8000, 16_000, 30_000], stableMs: 60_000, connectTimeoutMs: 10_000, publishTimeoutMs: 10_000 });
const PENALTY = Object.freeze({ oversized: 10, malformed: 3, binary: 3, invalidSignature: 4, wrongSubscription: 3, outsideFilter: 3, unexpected: 2 });

export interface PoolOptions {
  readonly broker: RelayBroker;
  /** Approved candidates only (from the trusted registry); at most POOL_LIMITS.maxCandidates. Never discovered from events. */
  readonly relays: readonly RelayConfig[];
  readonly verifier: Pick<EventCrypto, 'verifyEvent'>;
  readonly connect?: RelayConnector;
  readonly clock?: () => number; // monotonic milliseconds
  readonly random?: () => number; // jitter only, not security-relevant
  readonly nowSeconds?: () => number | null; // wall clock for history windows
  readonly timing?: Partial<PoolTiming>;
  readonly maxRelays?: number;
  readonly onStatus?: (status: readonly RelayStatus[]) => void;
}
/** Why one relay stopped serving a subscription. Fixed vocabulary: relay-supplied CLOSED text is never surfaced. */
export type SubscriptionClosedReason = 'event-cap' | 'relay-closed';
export interface SubscriptionHandlers {
  /** Called once per distinct, verified, filter-matching event id across all relays. Data is discovery-only. */
  readonly onEvent: (event: NostrEvent, relayId: string) => void;
  readonly onEose?: (relayId: string) => void;
  /**
   * Called at most once per connection, for each relay and subscription, when the pool (maxEventsPerSubscription reached) or that relay
   * (CLOSED frame) ends the subscription. Not called for closeSub, pool.close or a reconnect. The relay stays `open`
   * and the pool never resubscribes on that connection: the owner decides. A reconnect re-sends the REQ, so the new
   * connection can end it, and call this, once more. A throwing handler is ignored.
   */
  readonly onClosed?: (relayId: string, reason: SubscriptionClosedReason) => void;
}
/** `RELAY_BANNED`: every configured relay is banned for the life of this pool. `COOLDOWN_ACTIVE` is the only one that waiting clears. */
export type ReconnectRefusal = 'CLOSED' | 'NO_SUBSCRIPTION' | 'NO_RELAY' | 'RELAY_BANNED' | 'COOLDOWN_ACTIVE';
export type ReconnectResult =
  | { readonly ok: true; /** Relays whose connection was dropped and may be opened again. Not proof that one is connected: see `status()`. */ readonly relayIds: readonly string[] }
  | { readonly ok: false; readonly error: ReconnectRefusal; /** Set for `COOLDOWN_ACTIVE` only. */ readonly retryAfterMs: number | null };
/** `RELAY_BANNED`: every configured relay is banned, which lasts for the life of this pool; waiting or `reconnect()` does not help.
 * `TIMEOUT`: the slots stayed busy for `publishTimeoutMs`; the caller may ask again. */
export type PublishSlotRefusal = 'CLOSED' | 'CANCELLED' | 'NO_RELAY' | 'RELAY_BANNED' | 'TIMEOUT';
export type PublishSlot = { readonly free: true } | { readonly free: false; readonly reason: PublishSlotRefusal };
export interface RelaySubscription { readonly id: string; close(): void; }
export interface RelayPool {
  subscribe(filters: readonly RelayFilter[], handlers: SubscriptionHandlers): PoolResult<RelaySubscription>;
  /** One explicit publish: at most one EVENT per selected relay, no automatic retry. ACK means relay acceptance only. */
  publish(event: NostrEvent, signal?: AbortSignal): Promise<PoolResult<readonly PublishResult[]>>;
  /**
   * Waits until `publish` would find its socket slots free, for at most `publishTimeoutMs`. A finished publish keeps its slot
   * until the native close event, which is a later task. False when none became free, no relay is left to publish to, the
   * caller aborted, or the pool closed. It opens nothing, sends nothing and reserves nothing.
   */
  publishSlot(signal?: AbortSignal): Promise<boolean>;
  /** The same wait as `publishSlot`, with a fixed reason when no slot is free. A refusal of either kind means: do not publish. */
  awaitPublishSlot(signal?: AbortSignal): Promise<PublishSlot>;
  /** Explicit user retry after a relay reached `failed` or `blocked`. Does not clear `banned`. */
  retry(endpointId: string): void;
  /**
   * Explicit user reconnect: drops every connection and opens new ones for the same subscriptions (same ids, same dedupe),
   * at most once per `minManualReconnectIntervalMs`. Never call it from a timer or a status handler. A publish still in flight
   * settles as `unknown`, because the relay may already have the event; nothing is published again. Banned relays stay banned,
   * penalties are kept, and the transport policy is asked again for every new socket.
   */
  reconnect(): ReconnectResult;
  status(): readonly RelayStatus[];
  close(): void;
}

interface Sub { readonly id: string; readonly filters: readonly RelayFilter[]; readonly handlers: SubscriptionHandlers; readonly history: number; }
/** Remaining pre-EOSE stored-history budget of one subscription on one relay. `eose` is one inspection kept for its EOSE alone. */
interface History { events: number; frames: number; eose: boolean; }
/** Over-bucket frames inspected per allowed history event, so duplicates cannot hide an unbounded parse load. */
const HISTORY_FRAME_FACTOR = 2;
/** The subscription an EVENT or EOSE frame names, read from its opening bytes so an over-bucket frame is attributed without parsing it. */
const HISTORY_FRAME_HEAD = /^[ \t\r\n]*\[[ \t\r\n]*"(EVENT|EOSE)"[ \t\r\n]*,[ \t\r\n]*"([^"\\]{1,64})"/;
interface RelayRec {
  readonly cfg: RelayConfig; state: RelayState; reason: string | null; failures: number; penalty: number;
  socket: RelaySocketLike | null; scope: TransportScope | null; timer: ReturnType<typeof setTimeout> | undefined; openedAt: number;
  tokens: number; refilledAt: number; windowIndex: number; windowDropped: number; overloadedWindows: number;
  counts: Map<string, number>; closedSubs: Set<string>; history: Map<string, History>; generation: number; connecting: AbortController | null;
}
const refuse = (error: PoolError): PoolResult<never> => Object.freeze({ ok: false, error });
/** Data-descriptor lookup up a bounded prototype chain (class instances, Object.create). Never invokes accessors; Object.prototype is not consulted. */
const MAX_HANDLER_PROTO_DEPTH = 16;
function handlerDescriptor(target: object, key: 'onEvent' | 'onEose' | 'onClosed'): PropertyDescriptor | undefined {
  let depth = 0;
  for (let o: object | null = target; o !== null && o !== Object.prototype; o = Reflect.getPrototypeOf(o)) {
    if (++depth > MAX_HANDLER_PROTO_DEPTH) throw new RangeError('handler prototype chain too deep');
    const d = Reflect.getOwnPropertyDescriptor(o, key); if (d) return d;
  }
  return undefined;
}

export function createRelayPool(options: PoolOptions): RelayPool {
  if (options.relays.length > POOL_LIMITS.maxCandidates) throw new RangeError('too many relays');
  const timing: PoolTiming = { ...DEFAULT_TIMING, ...options.timing };
  const clock = options.clock ?? (() => performance.now());
  const random = options.random ?? Math.random;
  const connect = options.connect ?? webSocketConnector;
  const maxActive = Math.max(1, Math.min(options.maxRelays ?? POOL_LIMITS.maxRelays, POOL_LIMITS.maxRelays));
  // Delivery dedupe is keyed by (subscription, event id): one subscription's history never suppresses another's.
  // Invariant: at most maxDedupIds entries pool-wide (oldest evicted first); each value is its owning subscription id.
  const seenIds = new Map<string, string>();
  const subs = new Map<string, Sub>();
  const publications = new Set<AbortController>();
  // Read and short-lived publish sockets share one physical budget. Calling close is not proof of closure.
  const sockets = new Set<object>();
  const slotWaiters = new Set<() => void>();
  const seenEndpoints = new Set<string>();
  const recs: RelayRec[] = [];
  for (const cfg of options.relays) {
    if (seenEndpoints.has(cfg.endpointId)) throw new RangeError('duplicate relay');
    seenEndpoints.add(cfg.endpointId);
    recs.push({ cfg: Object.freeze({ ...cfg }), state: 'idle', reason: null, failures: 0, penalty: 0, socket: null, scope: null, timer: undefined, openedAt: 0,
      tokens: POOL_LIMITS.burst, refilledAt: clock(), windowIndex: 0, windowDropped: 0, overloadedWindows: 0, counts: new Map(), closedSubs: new Set(), history: new Map(), generation: 0, connecting: null });
  }
  let closed = false, subCounter = 0, inFlight = 0, reconnectedAt: number | null = null;

  const emitStatus = (): void => { try { options.onStatus?.(status()); } catch { /* observer faults never affect the pool */ } };
  const status = (): readonly RelayStatus[] => recs.map(r => Object.freeze({ endpointId: r.cfg.endpointId, state: r.state, reason: r.reason, failures: r.failures, penalty: r.penalty }));
  const active = (r: RelayRec): boolean => r.state === 'connecting' || r.state === 'open' || r.state === 'backoff';
  const setState = (r: RelayRec, state: RelayState, reason: string | null = null): void => { r.state = state; r.reason = reason; };

  function teardown(r: RelayRec): void {
    r.generation++;
    r.connecting?.abort(); r.connecting = null;
    if (r.timer !== undefined) clearTimeout(r.timer);
    r.timer = undefined;
    const socket = r.socket, scope = r.scope; r.socket = null; r.scope = null;
    if (socket) { socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null; try { socket.close(); } catch { /* already closed */ } }
    try { scope?.dispose(); } catch { /* broker faults are fixed refusals */ }
    r.counts.clear(); r.closedSubs.clear(); r.history.clear();
  }
  function fill(): void {
    if (closed || subs.size === 0) return;
    let count = recs.filter(active).length;
    for (const r of recs) {
      if (count >= maxActive || sockets.size >= maxActive) return;
      if (r.state === 'idle') { count++; void start(r); }
    }
  }
  function fail(r: RelayRec, terminal: RelayState | null, reason: string): void {
    const wasOpenFor = r.state === 'open' ? clock() - r.openedAt : 0;
    teardown(r);
    if (closed) return;
    if (terminal !== null) { setState(r, terminal, reason); emitStatus(); fill(); return; }
    if (wasOpenFor >= timing.stableMs) r.failures = 0;
    r.failures++;
    if (subs.size === 0) { setState(r, 'idle'); emitStatus(); return; }
    if (r.failures > POOL_LIMITS.maxReconnects) { setState(r, 'failed', reason); emitStatus(); fill(); return; }
    const ceiling = timing.backoffCeilingsMs[Math.min(r.failures - 1, timing.backoffCeilingsMs.length - 1)] ?? 1000;
    const delay = Math.floor(random() * ceiling); // full jitter
    setState(r, 'backoff', reason); emitStatus();
    const generation = r.generation;
    r.timer = setTimeout(() => { if (!closed && r.generation === generation && r.state === 'backoff') void start(r); }, delay);
  }
  function penalize(r: RelayRec, amount: number, reason: string): boolean {
    r.penalty += amount;
    if (r.penalty >= POOL_LIMITS.banPenalty) { fail(r, 'banned', reason); return true; }
    return false;
  }
  function take(r: RelayRec): boolean {
    const now = clock();
    r.tokens = Math.min(POOL_LIMITS.burst, r.tokens + ((now - r.refilledAt) * POOL_LIMITS.eventsPerMinute) / 60_000);
    r.refilledAt = now;
    const index = Math.floor(now / POOL_LIMITS.overloadWindowMs);
    if (index !== r.windowIndex) {
      r.overloadedWindows = r.windowDropped > 0 && index === r.windowIndex + 1 ? r.overloadedWindows + 1 : 0;
      r.windowIndex = index; r.windowDropped = 0;
    }
    if (r.tokens >= 1) { r.tokens -= 1; return true; }
    r.windowDropped++;
    return false;
  }
  /** Spends one over-bucket inspection slot of the pending subscription this frame names; one subscription never spends another's. */
  function chargeHistory(r: RelayRec, data: string): boolean {
    const head = HISTORY_FRAME_HEAD.exec(data), history = r.history.get(head?.[2] ?? '');
    if (history === undefined) return false;
    if (history.frames > 0) { history.frames--; return true; }
    // Events may spend the whole budget. The end of the replay still gets one look, or the owner would wait for it forever.
    if (head?.[1] !== 'EOSE' || !history.eose) return false;
    history.eose = false; return true;
  }
  /** Registers a subscription's REQ on this relay: event counter, closed-state and the pre-EOSE history budget. */
  function armSub(r: RelayRec, sub: Sub): void {
    r.counts.set(sub.id, 0);
    r.history.set(sub.id, { events: sub.history, frames: sub.history * HISTORY_FRAME_FACTOR, eose: true });
  }
  /** The pool or the relay ended one subscription on this relay: it stays ended until the owner decides; the owner is told once. */
  function endSub(r: RelayRec, sub: Sub, reason: SubscriptionClosedReason): void {
    r.closedSubs.add(sub.id); r.history.delete(sub.id);
    if (reason === 'event-cap') { try { r.socket?.send(encodeClose(sub.id)); } catch { /* the relay is already misbehaving */ } }
    try { sub.handlers.onClosed?.(r.cfg.endpointId, reason); } catch { /* handler faults are not relay faults */ }
  }
  // Subscription ids are `s<n>` (no ':') and event ids are 64 hex, so the composite key is unambiguous.
  const deliveryKey = (subId: string, eventId: string): string => `${subId}:${eventId}`;
  function remember(subId: string, eventId: string): void {
    seenIds.set(deliveryKey(subId, eventId), subId);
    if (seenIds.size > POOL_LIMITS.maxDedupIds) seenIds.delete(seenIds.keys().next().value as string);
  }
  function sendReq(r: RelayRec): void {
    let open = 0;
    for (const sub of subs.values()) {
      if (open >= POOL_LIMITS.maxSubscriptionsPerRelay) break;
      open++; armSub(r, sub);
      try { r.socket?.send(encodeReq(sub.id, sub.filters)); } catch { fail(r, null, 'send-failed'); return; }
    }
  }
  function onFrame(r: RelayRec, generation: number, data: unknown): void {
    if (closed || r.generation !== generation || r.state !== 'open') return;
    if (r.scope === null || !r.scope.current()) { fail(r, null, 'revoked'); return; }
    if (typeof data !== 'string') { penalize(r, PENALTY.binary, 'binary-frame'); return; }
    if (!withinBytes(data, FRAME_LIMITS.maxFrameBytes)) { penalize(r, PENALTY.oversized, 'oversized-frame'); return; }
    // An over-bucket frame (already counted toward the overload windows) is inspected only while the subscription it
    // names is still before EOSE, so stored history is not lost; everything else over the bucket is shed unparsed.
    let overBucket = false;
    if (!take(r)) {
      if (r.overloadedWindows >= POOL_LIMITS.overloadWindowsToDisconnect) { fail(r, null, 'overload'); return; }
      if (!chargeHistory(r, data)) return;
      overBucket = true;
    }
    const parsed = parseRelayFrame(data);
    if (!parsed.ok) { if (!overBucket && parsed.reason !== 'ignored') penalize(r, parsed.reason === 'oversized' ? PENALTY.oversized : PENALTY.malformed, parsed.reason); return; }
    const frame = parsed.frame;
    if (overBucket && frame.type !== 'EVENT' && frame.type !== 'EOSE') return;
    switch (frame.type) {
      case 'EVENT': {
        const sub = subs.get(frame.subId), history = r.history.get(frame.subId);
        if (overBucket && (!sub || !history)) return; // not stored history of a live subscription: shed without penalty
        if (!sub || !r.counts.has(frame.subId)) { penalize(r, PENALTY.wrongSubscription, 'wrong-subscription'); return; }
        if (r.closedSubs.has(frame.subId)) return;
        if (seenIds.has(deliveryKey(frame.subId, frame.event.id))) return; // dedupe before any signature work; duplicates never spend the allowance
        if (overBucket && (history?.events ?? 0) <= 0) return; // past the subscription limit before EOSE: the bucket decides, so shed
        if (!matchesFilters(frame.event, sub.filters)) { penalize(r, PENALTY.outsideFilter, 'outside-filter'); return; }
        if (history !== undefined && history.events > 0) history.events--;
        const count = (r.counts.get(frame.subId) ?? 0) + 1;
        r.counts.set(frame.subId, count);
        if (count > POOL_LIMITS.maxEventsPerSubscription) { endSub(r, sub, 'event-cap'); return; }
        let valid = false;
        try { valid = options.verifier.verifyEvent(frame.event) === true; } catch { valid = false; }
        // Injected verification can retire the subscription, revoke transport or close the pool.
        // Recheck ownership before either delivery/dedupe or penalties mutate retired state.
        if (r.scope === null || !r.scope.current() || closed || r.generation !== generation || r.state !== 'open' ||
            subs.get(frame.subId) !== sub || !r.counts.has(frame.subId) || r.closedSubs.has(frame.subId)) return;
        if (!valid) { penalize(r, PENALTY.invalidSignature, 'invalid-signature'); return; }
        remember(frame.subId, frame.event.id);
        try { sub.handlers.onEvent(frame.event, r.cfg.endpointId); } catch { /* handler faults are not relay faults */ }
        return;
      }
      case 'EOSE': {
        const sub = subs.get(frame.subId);
        if (overBucket && (!sub || !r.history.has(frame.subId))) return; // EOSE is admitted over the bucket only to end history
        if (!sub || !r.counts.has(frame.subId)) { penalize(r, PENALTY.wrongSubscription, 'wrong-subscription'); return; }
        if (r.closedSubs.has(frame.subId)) return;
        r.history.delete(frame.subId); // stored history is complete: only the bucket applies from here
        try { sub.handlers.onEose?.(r.cfg.endpointId); } catch { /* ignore */ }
        return;
      }
      case 'CLOSED': {
        // Only a currently requested subscription can end. Unsolicited ids must not consume
        // memory or pre-empt a future subscription whose id happens to match.
        const sub = subs.get(frame.subId);
        if (!sub || !r.counts.has(frame.subId)) { penalize(r, PENALTY.wrongSubscription, 'wrong-subscription'); return; }
        if (!r.closedSubs.has(frame.subId)) endSub(r, sub, 'relay-closed'); // relay refused or ended it; never auto-resubscribed
        return;
      }
      case 'NOTICE': return; // text is never interpreted or surfaced
      case 'OK': penalize(r, PENALTY.unexpected, 'unexpected-ok');
    }
  }
  /** Authorize through G05, capture, and open one socket inside the single-shot scope.run. */
  async function open(r: RelayRec, method: 'read' | 'publish', signal?: AbortSignal): Promise<{ socket: RelaySocketLike; scope: TransportScope } | RouteError> {
    if (sockets.size >= maxActive) return 'LIMIT_EXCEEDED';
    let destination: string;
    try {
      if (typeof r.cfg.url !== 'string' || r.cfg.url.length > 2048 || !/^wss:\/\//i.test(r.cfg.url) || /[\u0000-\u0020\u007f\\#]/.test(r.cfg.url)) return 'INVALID_ENDPOINT';
      const target = new URL(r.cfg.url), authority = r.cfg.url.slice(r.cfg.url.indexOf('://') + 3).split(/[/?]/, 1)[0];
      if (target.protocol !== 'wss:' || target.username || target.password || authority?.includes('@')) return 'INVALID_ENDPOINT';
      destination = target.href;
    } catch { return 'INVALID_ENDPOINT'; }
    const permit: Permit | RouteError = options.broker.authorize({ channel: 'relay', endpointId: r.cfg.endpointId, method });
    if (typeof permit === 'string') return permit;
    let scope: TransportScope | RouteError;
    try { scope = options.broker.capture(permit, { expectedURL: destination, ...(signal === undefined ? {} : { signal }) }); } catch { return 'ROUTE_UNAVAILABLE'; }
    if (typeof scope === 'string') return scope;
    const leased = scope;
    // Keep ownership across scope.run's async boundary, including an open socket whose
    // successful result is discarded by a concurrent broker/caller cancellation.
    let socket: RelaySocketLike | null = null;
    let capacityRefused = false;
    const discard = (): void => {
      if (socket === null) return;
      socket.onopen = socket.onclose = socket.onerror = socket.onmessage = null;
      try { socket.close(); } catch { /* ignore */ }
      socket = null;
    };
    // The operation never rejects: a rejected operation would make the broker block the whole adapter.
    const result = await leased.run(signal => new Promise<RelaySocketLike | null>(resolve => {
      let done = false;
      const finish = (value: RelaySocketLike | null): void => {
        if (done) return; done = true; clearTimeout(timer); signal.removeEventListener('abort', onAbort);
        if (value === null) discard();
        resolve(value);
      };
      const onAbort = (): void => finish(null);
      const timer = setTimeout(() => finish(null), timing.connectTimeoutMs);
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        if (sockets.size >= maxActive) { capacityRefused = true; finish(null); return; }
        const token = {}; sockets.add(token);
        let native: RelaySocketLike;
        try { native = connect(destination, signal); }
        catch (error) { sockets.delete(token); throw error; }
        const wrapped: RelaySocketLike = { onopen: null, onmessage: null, onclose: null, onerror: null,
          send: text => native.send(text), close: () => native.close() };
        // Internal teardown may clear public handlers; the native close handler still owns slot release.
        native.onopen = event => { if (sockets.has(token)) wrapped.onopen?.(event); };
        native.onmessage = event => { if (sockets.has(token)) wrapped.onmessage?.(event); };
        native.onerror = event => { if (sockets.has(token)) wrapped.onerror?.(event); };
        native.onclose = event => {
          if (!sockets.delete(token)) return;
          native.onopen = native.onmessage = native.onerror = null;
          wrapped.onclose?.(event);
          queueMicrotask(() => { fill(); for (const wake of [...slotWaiters]) wake(); });
        };
        socket = wrapped;
        if (done) { discard(); return; }
        socket.onopen = () => finish(socket);
        socket.onclose = () => finish(null);
        socket.onerror = () => finish(null);
      } catch { finish(null); }
    }));
    if (!result.ok) { discard(); leased.dispose(); return result.error; }
    if (result.value === null) { discard(); leased.dispose(); return capacityRefused ? 'LIMIT_EXCEEDED' : 'ROUTE_UNAVAILABLE'; }
    if (!leased.current()) { discard(); leased.dispose(); return 'CANCELLED'; }
    return { socket: result.value, scope: leased };
  }
  async function start(r: RelayRec): Promise<void> {
    if (closed) return;
    const generation = ++r.generation;
    const connecting = new AbortController(); r.connecting = connecting;
    setState(r, 'connecting'); emitStatus();
    if (closed || r.generation !== generation) return;
    const opened = await open(r, 'read', connecting.signal);
    if (r.connecting === connecting) r.connecting = null;
    if (closed || r.generation !== generation) {
      if (typeof opened !== 'string') { try { opened.socket.close(); } catch { /* ignore */ } opened.scope.dispose(); }
      return;
    }
    if (typeof opened === 'string') {
      if (opened === 'LIMIT_EXCEEDED') { setState(r, 'idle', opened); emitStatus(); return; }
      // Policy refusals are final for this session until an explicit retry: no timers, no direct fallback.
      if (opened === 'POLICY_BLOCKED' || opened === 'INVALID_ENDPOINT') fail(r, 'blocked', opened);
      else fail(r, null, opened);
      return;
    }
    r.socket = opened.socket; r.scope = opened.scope; r.openedAt = clock();
    r.tokens = POOL_LIMITS.burst; r.refilledAt = r.openedAt; r.windowIndex = Math.floor(r.openedAt / POOL_LIMITS.overloadWindowMs); r.windowDropped = 0; r.overloadedWindows = 0;
    setState(r, 'open'); emitStatus();
    // An observer may close the pool/subscription or revoke the broker synchronously.
    if (closed || r.generation !== generation) return;
    if (!opened.scope.current()) { fail(r, null, 'revoked'); return; }
    const socket = opened.socket;
    socket.onmessage = event => onFrame(r, generation, event.data);
    socket.onclose = () => { if (r.generation === generation && !closed) fail(r, null, 'closed'); };
    socket.onerror = () => { if (r.generation === generation && !closed) fail(r, null, 'error'); };
    opened.scope.signal.addEventListener('abort', () => { if (r.generation === generation && !closed && r.state === 'open') fail(r, null, 'revoked'); }, { once: true });
    sendReq(r);
  }
  function normalize(filters: readonly RelayFilter[]): readonly RelayFilter[] | null {
    const captured = indexedValues(filters, 1, POOL_LIMITS.maxFiltersPerSubscription); if (captured === null) return null;
    const wall = options.nowSeconds?.() ?? null;
    if (wall !== null && (typeof wall !== 'number' || !Number.isSafeInteger(wall) || wall < 0)) return null;
    const out: RelayFilter[] = [];
    const optional = ['authors', '#d', '#t', '#k', '#a', '#p'] as const, allowed: readonly string[] = ['kinds', 'since', 'limit', ...optional];
    for (const input of captured) {
      if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
      const proto: unknown = Object.getPrototypeOf(input); if (proto !== Object.prototype && proto !== null) return null;
      const keys = Reflect.ownKeys(input);
      if (keys.length > allowed.length || keys.some(key => typeof key !== 'string' || !allowed.includes(key))) return null;
      const raw: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const key of keys as string[]) {
        const descriptor = Object.getOwnPropertyDescriptor(input, key);
        if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return null;
        raw[key] = descriptor.value;
      }
      const kinds = indexedValues(raw.kinds, 1, 8);
      if (kinds === null || !kinds.every(k => typeof k === 'number' && Number.isSafeInteger(k) && k >= 0 && k <= 65_535)) return null;
      const { limit, since } = raw;
      if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > POOL_LIMITS.maxFilterLimit) return null;
      if (typeof since !== 'number' || !Number.isSafeInteger(since) || since < 0) return null;
      if (wall !== null && since < wall - (kinds.every(k => k === GIFT_WRAP_KIND) ? POOL_LIMITS.maxGiftWrapHistorySeconds : POOL_LIMITS.maxHistorySeconds)) return null;
      const copy: Record<string, unknown> = { kinds: Object.freeze(kinds), since, limit };
      for (const name of optional) {
        if (raw[name] === undefined) continue;
        const list = indexedValues(raw[name], 1, FRAME_LIMITS.maxFilterValues);
        if (list === null || !list.every(v => typeof v === 'string' && withinBytes(v, FRAME_LIMITS.maxTagItemBytes) && ((name !== 'authors' && name !== '#p') || isHex64(v)))) return null;
        copy[name] = Object.freeze(list);
      }
      out.push(Object.freeze(copy) as unknown as RelayFilter);
    }
    return Object.freeze(out);
  }
  function closeSub(id: string): void {
    if (!subs.delete(id)) return;
    // Free the closed subscription's dedupe entries (bounded scan of at most maxDedupIds).
    // Deleting the current entry while iterating a Map is well-defined.
    for (const [key, owner] of seenIds) {
      if (owner === id) seenIds.delete(key);
    }
    for (const r of recs) {
      if (r.state === 'open' && r.counts.delete(id)) { try { r.socket?.send(encodeClose(id)); } catch { /* ignore */ } }
      r.closedSubs.delete(id); r.history.delete(id);
    }
    if (subs.size === 0) for (const r of recs) if (active(r)) { teardown(r); setState(r, 'idle'); r.failures = 0; }
    emitStatus();
  }
  async function publishOne(r: RelayRec, event: NostrEvent, signal: AbortSignal | undefined): Promise<PublishResult> {
    const unknown = (): PublishResult => ({ eventId: event.id, relayId: r.cfg.endpointId, status: 'unknown' });
    if (closed || signal?.aborted || r.state === 'banned') return unknown();
    const controller = new AbortController();
    const cancel = (): void => controller.abort();
    publications.add(controller);
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const opened = await open(r, 'publish', controller.signal);
      if (typeof opened === 'string') return unknown();
      const { socket, scope } = opened;
      // Await keeps this publication owned until ACK, refusal, cancellation or timeout.
      return await new Promise<PublishResult>(resolve => {
        let done = false;
        const finish = (status: PublishResult['status']): void => {
          if (done) return; done = true; clearTimeout(timer); scope.signal.removeEventListener('abort', abort);
          socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null; try { socket.close(); } catch { /* ignore */ }
          scope.dispose(); resolve({ eventId: event.id, relayId: r.cfg.endpointId, status });
        };
        const abort = (): void => finish('unknown');
        const timer = setTimeout(() => finish('unknown'), timing.publishTimeoutMs);
        scope.signal.addEventListener('abort', abort, { once: true });
        socket.onclose = socket.onerror = () => finish('unknown');
        socket.onmessage = message => {
          if (!scope.current()) { finish('unknown'); return; }
          const parsed = typeof message.data === 'string' ? parseRelayFrame(message.data) : null;
          if (parsed?.ok && parsed.frame.type === 'OK' && parsed.frame.eventId === event.id) finish(parsed.frame.accepted ? 'accepted' : 'rejected');
        };
        // Cancellation can occur after the connect promise resolves but before this continuation.
        if (closed || controller.signal.aborted || !scope.current()) { finish('unknown'); return; }
        try { socket.send(encodeEvent(event)); } catch { finish('unknown'); }
      });
    } finally {
      signal?.removeEventListener('abort', cancel);
      publications.delete(controller);
    }
  }
  const publishTargets = (): readonly RelayRec[] => recs.filter(r => r.state !== 'banned').slice(0, maxActive);
  const publishFits = (count: number): boolean => inFlight + count <= POOL_LIMITS.maxPublishInFlight && sockets.size + count <= maxActive;
  /** Why waiting is pointless now, or null while a slot can still become free. */
  const slotRefusal = (signal: AbortSignal | undefined): PublishSlotRefusal | null => closed ? 'CLOSED' : signal?.aborted ? 'CANCELLED'
    : recs.length === 0 ? 'NO_RELAY' : publishTargets().length === 0 ? 'RELAY_BANNED' : null;
  function awaitPublishSlot(signal?: AbortSignal): Promise<PublishSlot> {
    return new Promise<PublishSlot>(resolve => {
      const finish = (reason: PublishSlotRefusal | null): void => {
        clearTimeout(timer); slotWaiters.delete(check); signal?.removeEventListener('abort', check);
        resolve(Object.freeze(reason === null ? { free: true } : { free: false, reason }));
      };
      const check = (): void => {
        const reason = slotRefusal(signal);
        if (reason !== null || publishFits(publishTargets().length)) finish(reason);
      };
      const timer = setTimeout(() => finish(slotRefusal(signal) ?? 'TIMEOUT'), timing.publishTimeoutMs);
      slotWaiters.add(check); signal?.addEventListener('abort', check, { once: true });
      check();
    });
  }
  function status_(): readonly RelayStatus[] { return status(); }
  const pool: RelayPool = {
    subscribe(filters, handlers) {
      if (closed) return refuse('CLOSED');
      let normalized: readonly RelayFilter[] | null, captured: SubscriptionHandlers;
      try {
        normalized = normalize(filters); if (normalized === null) return refuse('INVALID_FILTER');
        if (typeof handlers !== 'object' || handlers === null || Array.isArray(handlers)) return refuse('INVALID_FILTER');
        const event = handlerDescriptor(handlers, 'onEvent'), eose = handlerDescriptor(handlers, 'onEose'), ended = handlerDescriptor(handlers, 'onClosed');
        const badOptional = (d: PropertyDescriptor | undefined): boolean => d !== undefined && (!('value' in d) || d.value !== undefined && typeof d.value !== 'function');
        if (!event || !('value' in event) || typeof event.value !== 'function' || badOptional(eose) || badOptional(ended)) return refuse('INVALID_FILTER');
        const onEvent = event.value, onEose = eose?.value, onClosed = ended?.value;
        captured = Object.freeze({ onEvent: (event: NostrEvent, relayId: string) => { Reflect.apply(onEvent, handlers, [event, relayId]); },
          ...(onEose === undefined ? {} : { onEose: (relayId: string) => { Reflect.apply(onEose, handlers, [relayId]); } }),
          ...(onClosed === undefined ? {} : { onClosed: (relayId: string, reason: SubscriptionClosedReason) => { Reflect.apply(onClosed, handlers, [relayId, reason]); } }) });
      } catch { return refuse('INVALID_FILTER'); }
      if (closed) return refuse('CLOSED');
      if (subs.size >= POOL_LIMITS.maxSubscriptionsPerRelay) return refuse('LIMIT_EXCEEDED');
      const id = `s${++subCounter}`;
      // Stored history is bounded by the subscription's own filter limits, never above one filter's cap.
      const sub: Sub = { id, filters: normalized, handlers: captured, history: Math.min(POOL_LIMITS.maxFilterLimit, normalized.reduce((sum, f) => sum + f.limit, 0)) };
      subs.set(id, sub);
      for (const r of recs) if (r.state === 'open') { armSub(r, sub); try { r.socket?.send(encodeReq(id, normalized)); } catch { fail(r, null, 'send-failed'); } }
      fill();
      return { ok: true as const, value: Object.freeze({ id, close: () => closeSub(id) }) };
    },
    async publish(event, signal) {
      if (closed) return refuse('CLOSED');
      const checked = parseEvent(event);
      if (closed) return refuse('CLOSED');
      let valid = false;
      try { valid = checked !== null && options.verifier.verifyEvent(checked) === true; } catch { valid = false; }
      if (closed) return refuse('CLOSED');
      if (checked === null || !valid || signal?.aborted) return refuse('INVALID_FILTER');
      const targets = publishTargets();
      if (!publishFits(targets.length)) return refuse('LIMIT_EXCEEDED');
      inFlight += targets.length;
      try { return { ok: true as const, value: Object.freeze(await Promise.all(targets.map(r => publishOne(r, checked, signal)))) }; }
      finally { inFlight -= targets.length; }
    },
    async publishSlot(signal) { return (await awaitPublishSlot(signal)).free; },
    awaitPublishSlot,
    retry(endpointId) {
      const r = recs.find(x => x.cfg.endpointId === endpointId);
      if (!r || closed || (r.state !== 'failed' && r.state !== 'blocked')) return;
      r.failures = 0; setState(r, 'idle'); emitStatus(); fill();
    },
    reconnect() {
      const refused = (error: ReconnectRefusal, retryAfterMs: number | null = null): ReconnectResult => Object.freeze({ ok: false, error, retryAfterMs });
      if (closed) return refused('CLOSED');
      if (subs.size === 0) return refused('NO_SUBSCRIPTION');
      if (recs.length === 0) return refused('NO_RELAY');
      const targets = recs.filter(r => r.state !== 'banned');
      if (targets.length === 0) return refused('RELAY_BANNED');
      const now = clock(), waited = reconnectedAt === null ? Infinity : Math.max(0, now - reconnectedAt);
      if (!(waited >= POOL_LIMITS.minManualReconnectIntervalMs)) return refused('COOLDOWN_ACTIVE', Math.ceil(POOL_LIMITS.minManualReconnectIntervalMs - waited));
      reconnectedAt = now;
      const relayIds = Object.freeze(targets.map(r => r.cfg.endpointId));
      for (const controller of publications) controller.abort(); // each settles as `unknown`
      for (const r of targets) { teardown(r); r.failures = 0; setState(r, 'idle', 'reconnect'); }
      emitStatus();
      fill(); // sockets still closing keep their slot; their native close event calls fill again
      return Object.freeze({ ok: true, relayIds });
    },
    status: status_,
    close() {
      if (closed) return; closed = true;
      for (const controller of publications) controller.abort();
      for (const r of recs) { teardown(r); setState(r, 'idle'); }
      subs.clear(); seenIds.clear();
      for (const wake of [...slotWaiters]) wake();
    },
  };
  return Object.freeze(pool);
}
