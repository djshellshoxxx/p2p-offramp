/** Chunked purpose-owned G02 preference storage for optional local meetup policies. */
import {
  decodeBase64url,
  encodeBase64url,
  type VaultService,
  type VaultSession,
  type VaultSessionAuthority,
  type VaultSessionLease,
} from "../../schemas/index.ts";
import { sha256Hex } from "../../domain/index.ts";
import { data, hex, integer, list, vaultFailureCode } from "./shared.ts";
import {
  policyBytes,
  policyCopy,
  policyJson,
  policyStop,
  type PolicyOwner,
} from "./policy-data.ts";

export interface PolicyVaultOptions {
  readonly vault: Pick<VaultService, "read" | "commit"> & VaultSessionAuthority;
  readonly session: VaultSession;
  readonly recordId: string;
  /** Actual current canonical profile/slot owner; no global rollback proof is inferred from a backup. */ readonly isStorageCurrent: () => boolean;
}
/** Chunked purpose-owned G02 preferences; one atomic native CAS, never an overwrite of foreign rows. */
export function createPolicyVault(
  owner: PolicyOwner,
  options: PolicyVaultOptions,
) {
  const opts = data(options, ["vault", "session", "recordId", "isStorageCurrent"]),
    vault = opts.vault as PolicyVaultOptions["vault"],
    session = opts.session as VaultSession,
    id = hex(opts.recordId, 32),
    current = opts.isStorageCurrent as PolicyVaultOptions["isStorageCurrent"],
    FORMAT = "p2p-offramp/meetup-local-parts/v1",
    LIMIT = 2 * 1024 * 1024,
    PART = 96 * 1024;
  let lease: VaultSessionLease | undefined,
    lastParts: readonly string[] | null = null;
  const unwrap = <T>(
    r: { ok: true; value: T } | { ok: false; error: { code: string } },
  ): T => (r.ok ? r.value : policyStop(vaultFailureCode(r)));
  const guard = (revision?: number) => {
    owner.guard();
    if (current() !== true) {
      owner.close();
      return policyStop("LOCKED");
    }
    owner.guard();
    const s = lease?.current();
    if (!s) return policyStop("LOCKED");
    if (revision !== undefined && s.revision !== revision)
      return policyStop("CONFLICT");
    return s;
  };
  const decode = (payload: string, max: number) => {
    const raw = decodeBase64url(payload, 1, max);
    try {
      return owner.own(policyCopy(raw, max));
    } finally {
      raw.fill(0);
    }
  };
  const digest = async (bytes: Uint8Array<ArrayBuffer>) => {
    const hash = await sha256Hex(bytes);
    owner.guard();
    return hash;
  };
  const partId = async (index: number) => {
    const bytes = owner.own(
      new TextEncoder().encode(FORMAT + "/" + id + "/" + index),
    );
    return (await digest(bytes)).slice(0, 32);
  };
  const row = async (recordId: string, revision: number) => {
    const r = unwrap(await vault.read(guard(revision).sessionId, recordId));
    guard(revision);
    if (r === null) return null;
    const p = data(r, ["id", "kind", "schemaVersion", "payload"]);
    if (
      p.id !== recordId ||
      p.kind !== "preference" ||
      p.schemaVersion !== 1 ||
      typeof p.payload !== "string"
    )
      return policyStop("CONFLICT");
    return decode(p.payload, 256 * 1024);
  };
  try {
    if (
      !vault ||
      typeof vault.read !== "function" ||
      typeof vault.commit !== "function" ||
      typeof vault.captureSession !== "function" ||
      typeof current !== "function"
    )
      return policyStop();
    lease = unwrap(vault.captureSession(session, owner.close));
    owner.onClose(() => lease?.dispose());
    guard();
  } catch (e) {
    lease?.dispose();
    throw e;
  }
  return Object.freeze({
    async read() {
      const revision = guard().revision,
        bytes = await row(id, revision);
      if (bytes === null) {
        lastParts = [];
        return { revision, value: null };
      }
      const head = data(policyJson(bytes, 256 * 1024), [
        "format",
        "namespace",
        "length",
        "parts",
      ]);
      if (head.format !== FORMAT || head.namespace !== id)
        return policyStop("CONFLICT");
      const length = integer(head.length, 1, LIMIT),
        refs = list(head.parts, 22),
        output = owner.own(new Uint8Array(length));
      let offset = 0;
      const ids: string[] = [];
      for (let index = 0; index < refs.length; index++) {
        const ref = data(refs[index], ["id", "sha256", "byteLength"]),
          expected = await partId(index);
        guard(revision);
        if (ref.id !== expected || ids.includes(expected))
          return policyStop("CONFLICT");
        ids.push(expected);
        const n = integer(ref.byteLength, 1, PART),
          hash = hex(ref.sha256, 64),
          part = await row(expected, revision);
        if (part === null) return policyStop("LEDGER_UNAVAILABLE");
        const p = data(policyJson(part, 256 * 1024), [
          "format",
          "namespace",
          "index",
          "data",
        ]);
        if (
          p.format !== FORMAT ||
          p.namespace !== id ||
          p.index !== index ||
          typeof p.data !== "string"
        )
          return policyStop("CONFLICT");
        const chunk = decode(p.data, PART);
        if (
          chunk.length !== n ||
          offset + n > length ||
          (await digest(chunk)) !== hash
        )
          return policyStop("INTEGRITY_FAILURE");
        guard(revision);
        output.set(chunk, offset);
        offset += n;
      }
      if (offset !== length) return policyStop("INTEGRITY_FAILURE");
      const value = policyJson(output, LIMIT);
      owner.release(output);
      lastParts = ids;
      return { revision, value };
    },
    async write(
      revision: number,
      value: unknown,
      signal: AbortSignal,
      assertAllowed: () => void = () => undefined,
    ) {
      if (lastParts === null) return policyStop("LEDGER_UNAVAILABLE");
      guard(revision);
      const bytes = owner.own(policyBytes(value));
      if (!bytes.length || bytes.length > LIMIT)
        return policyStop("CAPACITY_EXCEEDED");
      const refs: { id: string; sha256: string; byteLength: number }[] = [],
        mutations: {
          op: "put";
          record: {
            id: string;
            kind: "preference";
            schemaVersion: 1;
            payload: string;
          };
        }[] = [];
      for (
        let offset = 0, index = 0;
        offset < bytes.length;
        offset += PART, index++
      ) {
        const chunk = bytes.subarray(
            offset,
            Math.min(offset + PART, bytes.length),
          ),
          recordId = await partId(index),
          hash = await digest(chunk);
        guard(revision);
        if (recordId === id) return policyStop("CONFLICT");
        if (!lastParts.includes(recordId)) {
          const occupied = await row(recordId, revision);
          if (occupied !== null) return policyStop("CONFLICT");
        }
        refs.push({ id: recordId, sha256: hash, byteLength: chunk.length });
        const payload = owner.own(
          policyBytes({
            format: FORMAT,
            namespace: id,
            index,
            data: encodeBase64url(chunk),
          }),
        );
        mutations.push({
          op: "put",
          record: {
            id: recordId,
            kind: "preference",
            schemaVersion: 1,
            payload: encodeBase64url(payload),
          },
        });
      }
      const head = owner.own(
        policyBytes({
          format: FORMAT,
          namespace: id,
          length: bytes.length,
          parts: refs,
        }),
      );
      mutations.push({
        op: "put",
        record: {
          id,
          kind: "preference",
          schemaVersion: 1,
          payload: encodeBase64url(head),
        },
      });
      const removed = lastParts
        .filter((old) => !refs.some((r) => r.id === old))
        .map((recordId) => ({ op: "delete" as const, id: recordId }));
      const s = guard(revision);
      assertAllowed();
      guard(revision);
      unwrap(
        await vault.commit(
          s.sessionId,
          revision,
          [...mutations, ...removed],
          signal,
          () => {
            guard(revision);
            assertAllowed();
            guard(revision);
          },
        ),
      );
      guard();
      assertAllowed();
      guard();
      lastParts = refs.map((r) => r.id);
    },
    guard,
  });
}
