/** Revisioned local parcel recovery and advisory route-field authorization models. */
import {
  evidenceOf,
  type CourierVerifier,
  type CourierEvidence,
} from "./verification.ts";
import {
  result,
  stop,
  data,
  bool,
  choice,
  hex,
  text,
  integer,
  increment,
  canonical,
  local,
  unique,
  list,
  type CourierResult,
} from "./shared.ts";

export interface RecoveryView {
  readonly revision: number;
  readonly outcome: string;
  readonly phase: "responding" | "cooperative-recovery" | "timed-out";
  readonly reminders: number;
  readonly financialTimeoutDue: boolean;
  readonly receiptHeads: readonly string[];
  readonly localModelOnly: true;
  readonly physicalContentsVerified: false;
  readonly economicAuthority: false;
}
export interface RecoveryModel {
  inspect(): CourierResult<RecoveryView>;
  remind(expectedRevision: number): CourierResult<RecoveryView>;
  tick(expectedRevision: number): CourierResult<RecoveryView>;
  agree(
    expectedRevision: number,
    outcome: CourierEvidence,
  ): CourierResult<RecoveryView>;
}
export function createRecoveryModel(options: {
  readonly verifier: CourierVerifier;
  readonly opened: CourierEvidence;
  readonly affectedParticipants: readonly string[];
  readonly nowSeconds: () => number;
}): CourierResult<RecoveryModel> {
  return result(() => {
    const raw = data(options, [
        "verifier",
        "opened",
        "affectedParticipants",
        "nowSeconds",
      ]),
      verifier = raw.verifier as CourierVerifier,
      proof = evidenceOf(raw.opened as CourierEvidence, verifier, "recovery"),
      opened = proof.body;
    const start = integer(opened.openedAt),
      response = integer(opened.responseBy),
      end = integer(opened.resolveBy);
    if (
      opened.outcome !== "open" ||
      response - start < 3600 ||
      response - start > 86400 ||
      end <= response ||
      end - start > 604800
    )
      return stop();
    const participants = unique(
      list(raw.affectedParticipants, 4).map((k) =>
        text(verifier.profile.parseKey(k), 512),
      ),
    );
    if (participants.length < 2) return stop();
    const clock = raw.nowSeconds as () => number;
    if (typeof clock !== "function") return stop();
    let revision = 0,
      reminders = 0,
      outcome = "open",
      phase: RecoveryView["phase"] = "responding",
      lastNow = -1;
    const heads = opened.receiptHeads as readonly string[];
    const view = () =>
      local({
        revision,
        outcome,
        phase,
        reminders,
        financialTimeoutDue: phase === "timed-out",
        receiptHeads: heads,
      });
    let busy = false;
    const run = <T>(work: () => T, readOnly = false) =>
      result(() => {
        if (busy) return stop("CONFLICT");
        busy = true;
        try {
          proof.current();
          if (!readOnly && revision === Number.MAX_SAFE_INTEGER)
            return stop("LIMIT_EXCEEDED");
          return work();
        } finally {
          busy = false;
        }
      });
    const expectRevision = (n: number) => {
      if (integer(n) !== revision) return stop("STALE_REVISION");
    };
    const time = () => {
      let n: number;
      try {
        n = integer(clock());
      } catch {
        return stop("CLOCK_UNCERTAIN");
      }
      proof.current();
      if (n < lastNow) return stop("CLOCK_UNCERTAIN");
      lastNow = n;
      return n;
    };
    return Object.freeze({
      inspect: () => run(view, true),
      remind: (expectedRevision: number) =>
        run(() => {
          expectRevision(expectedRevision);
          if (reminders >= 3 || time() >= end) return stop("LIMIT_EXCEEDED");
          reminders++;
          revision = increment(revision);
          return view();
        }),
      tick: (expectedRevision: number) =>
        run(() => {
          expectRevision(expectedRevision);
          const at = time();
          if (at >= end) {
            phase = "timed-out";
            if (outcome === "open") outcome = "unresolvedPhysical";
          } else if (at >= response) phase = "cooperative-recovery";
          revision = increment(revision);
          return view();
        }),
      agree: (expectedRevision: number, evidence: CourierEvidence) =>
        run(() => {
          expectRevision(expectedRevision);
          if (
            outcome === "cooperativeReturn" ||
            outcome === "cooperativeDelivery"
          )
            return stop("CONFLICT");
          const p = evidenceOf(evidence, verifier, "recovery"),
            r = p.body;
          if (
            r.caseId !== opened.caseId ||
            r.openedAt !== start ||
            r.responseBy !== response ||
            r.resolveBy !== end ||
            canonical(r.receiptHeads) !== canonical(heads) ||
            !participants.every((k) => p.signers.includes(k)) ||
            !["cooperativeReturn", "cooperativeDelivery"].includes(
              r.outcome as string,
            )
          )
            return stop("UNAUTHORIZED");
          const at = time();
          if (at >= end) phase = "timed-out";
          else if (at >= response) phase = "cooperative-recovery";
          outcome = r.outcome as string;
          revision = increment(revision);
          return view();
        }),
    });
  });
}
/** Advisory field authorization only: returns field names, never coordinates/contacts or a send permit. */
export function authorizeRouteFields(options: {
  readonly verifier: CourierVerifier;
  readonly grant: CourierEvidence;
  readonly recipient: string;
  readonly legId: string;
  readonly purpose: "assignment" | "recovery";
  readonly consentRevision: number;
  readonly accepted: boolean;
  readonly requested: readonly string[];
  readonly nowSeconds: number;
}) {
  return result(() => {
    const raw = data(options, [
        "verifier",
        "grant",
        "recipient",
        "legId",
        "purpose",
        "consentRevision",
        "accepted",
        "requested",
        "nowSeconds",
      ]),
      verifier = raw.verifier as CourierVerifier,
      grant = raw.grant as CourierEvidence,
      p = evidenceOf(grant, verifier, "disclosure"),
      r = p.body,
      recipient = text(verifier.profile.parseKey(raw.recipient), 512),
      accepted = bool(raw.accepted),
      purpose = choice(raw.purpose, ["assignment", "recovery"]);
    if (
      grant.classification !== "attributed-mutual-claim" ||
      r.recipient !== recipient ||
      r.legId !== hex(raw.legId) ||
      r.purpose !== purpose ||
      r.consentRevision !== integer(raw.consentRevision) ||
      !accepted
    )
      return stop("UNAUTHORIZED");
    if (integer(raw.nowSeconds) >= Number(r.expiresAt))
      return stop("EXPIRED");
    const fields = unique(list(raw.requested, 4).map((x) => text(x)));
    if (fields.some((x) => !(r.fields as readonly string[]).includes(x)))
      return stop("UNAUTHORIZED");
    return local({ fields });
  });
}
