// MEET12 data and replay diagnostics only. The existing core carrier is text-only;
// no authenticated non-text envelope or peer-message producer is supplied here.
import { data, hex, integer, list } from "./shared.ts";
import {
  policyResult,
  policyStop,
  policyBytes,
  policyCopy,
  policyJson,
  assertPolicyCanonical,
  policyCanonical,
  createPolicyOwner,
  type PolicyResult,
  type PolicyScope,
} from "./policy-data.ts";
import { createPolicyVault, type PolicyVaultOptions } from "./policy-vault.ts";

export interface MeetupClaimEvent {
  readonly v: 1;
  readonly domain: "p2p-offramp/meetup/v1";
  readonly tradeHash: string;
  readonly termsHash: string;
  readonly meetupPlanHash: string;
  readonly sessionId: string;
  readonly sender: string;
  readonly seq: number;
  readonly kind: "arrival-claimed" | "departure-claimed" | "unavailable";
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly eventId: string;
}
function claimEvent(input: unknown): MeetupClaimEvent {
  const r = data(input, [
    "v",
    "domain",
    "tradeHash",
    "termsHash",
    "meetupPlanHash",
    "sessionId",
    "sender",
    "seq",
    "kind",
    "issuedAtMs",
    "expiresAtMs",
    "eventId",
  ]);
  if (r.v !== 1 || r.domain !== "p2p-offramp/meetup/v1")
    return policyStop("UNSUPPORTED_VERSION");
  if (
    !["arrival-claimed", "departure-claimed", "unavailable"].includes(
      r.kind as string,
    )
  )
    return policyStop();
  const issuedAtMs = integer(r.issuedAtMs),
    expiresAtMs = integer(r.expiresAtMs);
  if (expiresAtMs <= issuedAtMs || expiresAtMs - issuedAtMs > 300000)
    return policyStop();
  return Object.freeze({
    v: 1,
    domain: "p2p-offramp/meetup/v1",
    tradeHash: hex(r.tradeHash, 64),
    termsHash: hex(r.termsHash, 64),
    meetupPlanHash: hex(r.meetupPlanHash, 64),
    sessionId: hex(r.sessionId, 32),
    sender: hex(r.sender, 64),
    seq: integer(r.seq),
    kind: r.kind as MeetupClaimEvent["kind"],
    issuedAtMs,
    expiresAtMs,
    eventId: hex(r.eventId, 32),
  });
}
export const parseMeetupClaimEvent = (
  input: unknown,
): PolicyResult<MeetupClaimEvent> => policyResult(() => claimEvent(input));
export const encodeMeetupClaimEvent = (
  input: unknown,
): PolicyResult<Uint8Array<ArrayBuffer>> =>
  policyResult(() => {
    const bytes = policyBytes(claimEvent(input));
    if (bytes.length > 2048) {
      bytes.fill(0);
      return policyStop("CAPACITY_EXCEEDED");
    }
    return bytes;
  });
export interface MeetupReplayProjection {
  readonly disposition:
    | "unverified-candidate"
    | "duplicate"
    | "stale"
    | "superseded"
    | "expired"
    | "ended";
  readonly authenticated: false;
  readonly physicalPresenceVerified: false;
  readonly economicAuthority: false;
}
export function createMeetupReplayProjection(options: {
  readonly scope: PolicyScope;
  readonly planHash: string;
  readonly sessionId: string;
  readonly isCurrent: (scope: PolicyScope) => boolean;
  readonly nowMs: () => number;
  readonly persistence: PolicyVaultOptions;
}): PolicyResult<{
  record(
    peer: string,
    event: unknown,
  ): Promise<PolicyResult<MeetupReplayProjection>>;
  endSession(): Promise<PolicyResult<MeetupReplayProjection>>;
  close(): void;
}> {
  let cleanup: ReturnType<typeof createPolicyOwner> | undefined;
  const result = policyResult(() => {
    const opts = data(options, [
        "scope",
        "planHash",
        "sessionId",
        "isCurrent",
        "nowMs",
        "persistence",
      ]),
      planHash = hex(opts.planHash, 64),
      sessionId = hex(opts.sessionId, 32),
      clock = opts.nowMs as () => number,
      FORMAT = "p2p-offramp/meetup-replay/local/v1";
    if (typeof clock !== "function") return policyStop();
    const owner = createPolicyOwner(
      opts.scope,
      opts.isCurrent as (scope: PolicyScope) => boolean,
    );
    cleanup = owner;
    const store = createPolicyVault(
      owner,
      opts.persistence as PolicyVaultOptions,
    );
    const expected = { ...owner.scope, planHash, sessionId };
    type Replay = {
      format: typeof FORMAT;
      scope: typeof expected;
      createdAtMs: number;
      lastWallMs: number;
      ended: boolean;
      seq: number | null;
      ids: string[];
    };
    const view = (
      disposition: MeetupReplayProjection["disposition"],
    ): MeetupReplayProjection =>
      Object.freeze({
        disposition,
        authenticated: false,
        physicalPresenceVerified: false,
        economicAuthority: false,
      });
    const load = async () => {
      const row = await store.read();
      owner.guard();
      const now = integer(clock());
      owner.guard();
      if (row.value === null)
        return {
          revision: row.revision,
          now,
          state: {
            format: FORMAT,
            scope: expected,
            createdAtMs: now,
            lastWallMs: now,
            ended: false,
            seq: null,
            ids: [],
          } as Replay,
        };
      const r = data(row.value, [
        "format",
        "scope",
        "createdAtMs",
        "lastWallMs",
        "ended",
        "seq",
        "ids",
      ]);
      if (
        r.format !== FORMAT ||
        policyCanonical(r.scope) !== policyCanonical(expected) ||
        typeof r.ended !== "boolean"
      )
        return policyStop("CONFLICT");
      const ids = list(r.ids, 32).map((v) => hex(v, 32));
      if (new Set(ids).size !== ids.length) return policyStop("CONFLICT");
      const state: Replay = {
        format: FORMAT,
        scope: expected,
        createdAtMs: integer(r.createdAtMs),
        lastWallMs: integer(r.lastWallMs),
        ended: r.ended,
        seq: r.seq === null ? null : integer(r.seq),
        ids,
      };
      if (now < state.lastWallMs || now < state.createdAtMs)
        return policyStop("CLOCK_ROLLBACK");
      return { revision: row.revision, now, state };
    };
    return Object.freeze({
      close: owner.close,
      record: (peer: string, input: unknown) => {
        let assertSession: (() => void) | undefined;
        return owner.run(
          async (signal) => {
            const bytes = owner.own(policyCopy(input, 2048)),
              event = claimEvent(policyJson(bytes, 2048));
            assertPolicyCanonical(bytes, event);
            const loaded = await load(),
              s = loaded.state;
            if (s.ended) return view("ended");
            if (loaded.now - s.createdAtMs >= 86400000) {
              s.ids = [];
              s.ended = true;
              s.lastWallMs = loaded.now;
              await store.write(loaded.revision, s, signal);
              return view("expired");
            }
            if (
              hex(peer, 64) !== owner.scope.peerKey ||
              event.sender !== owner.scope.peerKey ||
              event.tradeHash !== owner.scope.tradeHash ||
              event.termsHash !== owner.scope.termsHash ||
              event.meetupPlanHash !== planHash ||
              event.sessionId !== sessionId
            )
              return view("superseded");
            if (
              event.issuedAtMs - loaded.now > 30000 ||
              event.expiresAtMs <= loaded.now
            )
              return view("expired");
            if (s.ids.includes(event.eventId)) return view("duplicate");
            if (s.seq !== null && event.seq <= s.seq) return view("stale");
            s.seq = event.seq;
            s.ids.push(event.eventId);
            if (s.ids.length > 32) s.ids.shift();
            s.lastWallMs = loaded.now;
            const activeSession = () => {
              const current = integer(clock());
              owner.guard();
              if (current < loaded.now) return policyStop("CLOCK_ROLLBACK");
              if (current - s.createdAtMs >= 86400000)
                return policyStop("EXPIRED");
            };
            assertSession = activeSession;
            await store.write(loaded.revision, s, signal, activeSession);
            activeSession();
            owner.guard();
            const current = integer(clock());
            owner.guard();
            if (current < loaded.now) return policyStop("CLOCK_ROLLBACK");
            if (current >= event.expiresAtMs) return view("expired");
            return view("unverified-candidate");
          },
          () => {
            assertSession?.();
          },
        );
      },
      endSession: () =>
        owner.run(async (signal) => {
          const loaded = await load();
          loaded.state.ids = [];
          loaded.state.ended = true;
          loaded.state.lastWallMs = loaded.now;
          await store.write(loaded.revision, loaded.state, signal);
          return view("ended");
        }),
    });
  });
  if (!result.ok) cleanup?.close();
  return result;
}
