/** G09 in-place record schema migration. Pure bundled transforms only; no wallet/RPC/relay authority. */
import {
  decodeBase64url,
  decodeIntentPayload,
  encodeBase64url,
  IntentSchemaError,
  MAX_PAYLOAD_BYTES,
  ValidationError,
  type Intent,
  type PrivateRecordV1,
  type RecordKind,
} from '../../schemas/index.ts';
import type { Mutation, Result, VaultErrorCode, VaultService, VaultSession, VaultSessionAuthority } from '../../schemas/index.ts';
import type { EncryptedVaultService, ResealReceipt } from './vault-service.ts';
import { claimRecoverySlot } from './recovery-slot.ts';

export const MAX_MIGRATION_STEPS = 64;
/** G09 step 4 bound for one G02 commit. Larger plans need the G03 resealer, which does not exist yet. */
export const MAX_IN_PLACE_CHANGES = 256;
const KINDS: readonly RecordKind[] = ['identity', 'preference', 'trade', 'chat', 'journal'];
const PROFILE_ID = /^[0-9a-f]{32}$/;

const signalAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
function isAborted(signal: unknown): boolean {
  if (signal === undefined) return false;
  try { return Reflect.apply(signalAborted, signal, []) as boolean; } catch { throw new MigrationError('INVALID_INPUT'); }
}

export interface RecordMigration {
  readonly kind: RecordKind;
  readonly fromVersion: number;
  readonly toVersion: number;
  /** Pure and deterministic; must not perform I/O or retain its input. */
  migrate(payload: Uint8Array): Uint8Array;
}
/** Destination-schema check for one exact kind/version. Returns false for any invalid payload. */
export interface RecordSchema { readonly kind: RecordKind; readonly version: number; validate(payload: Uint8Array): boolean; }
export interface MigrationChange { readonly recordId: string; readonly fromVersion: number; readonly toVersion: number; }
export interface MigrationPlan {
  readonly sourceProfileId: string;
  readonly sourceRevision: number;
  readonly changes: readonly MigrationChange[];
}
/** `verified: false` means the revision committed but readback could not confirm it; unlock and replan. */
export interface MigrationResult { readonly profileId: string; readonly revision: number; readonly verified: boolean; }
export class MigrationError extends Error {
  readonly code: VaultErrorCode;
  constructor(code: VaultErrorCode) { super('Record migration failed.'); this.name = 'MigrationError'; this.code = code; }
}
const messages: Partial<Record<VaultErrorCode, string>> = {
  UNSUPPORTED_VERSION: 'A record is newer than this client or has no reviewed migration path. Export the encrypted vault instead.',
  INVALID_INPUT: 'A record failed schema validation during migration. The original vault is unchanged.',
  LIMIT_EXCEEDED: 'The migration exceeds the in-place limit. Export before retrying.',
  CONFLICT: 'The vault changed. Unlock again and replan the migration.',
};
const errorCodes: ReadonlySet<string> = new Set<VaultErrorCode>([
  'UNSUPPORTED_ENVIRONMENT', 'UNSUPPORTED_VERSION', 'INVALID_INPUT', 'NOT_FOUND',
  'ALREADY_EXISTS', 'AUTHENTICATION_FAILED', 'LOCKED', 'CONFLICT', 'LIMIT_EXCEEDED',
  'REKEY_REQUIRED', 'QUOTA_EXCEEDED', 'STORAGE_UNAVAILABLE', 'CANCELLED', 'BUSY',
]);
function failed(error: unknown): { ok: false; error: { code: VaultErrorCode; retryable: boolean; message: string } } {
  let code: VaultErrorCode = 'STORAGE_UNAVAILABLE';
  try {
    if (error instanceof MigrationError || error instanceof ValidationError || error instanceof IntentSchemaError) {
      const property = Object.getOwnPropertyDescriptor(error, 'code');
      const candidate: unknown = property && 'value' in property ? property.value : undefined;
      if (typeof candidate === 'string' && errorCodes.has(candidate)) code = candidate as VaultErrorCode;
    }
  } catch { /* Foreign exceptions cannot replace this fixed result or invoke a code accessor. */ }
  return { ok: false, error: { code, retryable: code === 'STORAGE_UNAVAILABLE', message: messages[code] ?? 'Record migration failed.' } };
}
const version = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 65535) throw new MigrationError('INVALID_INPUT');
  return value;
};
const key = (kind: RecordKind, value: number): string => `${kind}:${value}`;

function ownData(obj: unknown, name: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return { ok: false };
    const proto: unknown = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) return { ok: false };
    const desc = Object.getOwnPropertyDescriptor(obj, name);
    if (!desc || !('value' in desc)) return { ok: false };
    return { ok: true, value: desc.value };
  } catch { return { ok: false }; }
}

function plansEqual(expected: MigrationPlan, supplied: unknown): boolean {
  const sp = ownData(supplied, 'sourceProfileId');
  const sr = ownData(supplied, 'sourceRevision');
  const sc = ownData(supplied, 'changes');
  if (!sp.ok || !sr.ok || !sc.ok) return false;
  if (sp.value !== expected.sourceProfileId || sr.value !== expected.sourceRevision) return false;
  try {
    const changes = sc.value;
    if (!Array.isArray(changes) || Object.getPrototypeOf(changes) !== Array.prototype) return false;
    const lenDesc = Object.getOwnPropertyDescriptor(changes, 'length');
    const len: unknown = lenDesc && 'value' in lenDesc ? lenDesc.value : undefined;
    if (len !== expected.changes.length || Reflect.ownKeys(changes).length !== expected.changes.length + 1) return false;
    for (let i = 0; i < expected.changes.length; i++) {
      const itemDesc = Object.getOwnPropertyDescriptor(changes, String(i));
      if (!itemDesc || !('value' in itemDesc)) return false;
      const rid = ownData(itemDesc.value, 'recordId');
      const fv = ownData(itemDesc.value, 'fromVersion');
      const tv = ownData(itemDesc.value, 'toVersion');
      const exp = expected.changes[i]!;
      if (!rid.ok || !fv.ok || !tv.ok || rid.value !== exp.recordId || fv.value !== exp.fromVersion || tv.value !== exp.toVersion) return false;
    }
    return true;
  } catch { return false; }
}

/**
 * Reviewed bundled registry. Construction rejects non-adjacent, duplicate or unvalidated steps, so a
 * registry is acyclic by construction (every step strictly increases the version).
 */
export class MigrationRegistry {
  readonly #steps = new Map<string, RecordMigration>();
  readonly #schemas = new Map<string, RecordSchema>();
  readonly #current: Readonly<Record<RecordKind, number>>;
  constructor(current: Readonly<Record<RecordKind, number>>, schemas: readonly RecordSchema[], migrations: readonly RecordMigration[]) {
    for (const schema of schemas) {
      if (!schema || !KINDS.includes(schema.kind) || typeof schema.validate !== 'function' || this.#schemas.has(key(schema.kind, version(schema.version)))) {
        throw new MigrationError('INVALID_INPUT');
      }
      this.#schemas.set(key(schema.kind, schema.version), schema);
    }
    for (const step of migrations) {
      if (!step || typeof step.migrate !== 'function') throw new MigrationError('INVALID_INPUT');
      const from = version(step.fromVersion);
      if (!KINDS.includes(step.kind) || version(step.toVersion) !== from + 1 || this.#steps.has(key(step.kind, from)) ||
          !this.#schemas.has(key(step.kind, from)) || !this.#schemas.has(key(step.kind, from + 1))) throw new MigrationError('INVALID_INPUT');
      this.#steps.set(key(step.kind, from), step);
    }
    const copy = Object.create(null) as Record<RecordKind, number>;
    for (const kind of KINDS) {
      const cur = ownData(current, kind);
      if (!cur.ok) throw new MigrationError('INVALID_INPUT');
      copy[kind] = version(cur.value);
      if (!this.#schemas.has(key(kind, copy[kind]))) throw new MigrationError('INVALID_INPUT');
    }
    this.#current = Object.freeze(copy);
  }
  current(kind: RecordKind): number {
    if (!KINDS.includes(kind)) throw new MigrationError('INVALID_INPUT');
    return this.#current[kind];
  }
  /** Returns the target version, or throws UNSUPPORTED_VERSION for future records or missing paths. */
  target(record: PrivateRecordV1): number {
    if (!record || typeof record !== 'object' || !KINDS.includes(record.kind)) throw new MigrationError('INVALID_INPUT');
    const currentVersion = version(record.schemaVersion);
    const target = this.#current[record.kind];
    if (currentVersion > target) throw new MigrationError('UNSUPPORTED_VERSION');
    if (target - currentVersion > MAX_MIGRATION_STEPS) throw new MigrationError('LIMIT_EXCEEDED');
    for (let at = currentVersion; at < target; at++) if (!this.#steps.has(key(record.kind, at))) throw new MigrationError('UNSUPPORTED_VERSION');
    return target;
  }
  /** Runs every step on defensive copies, validating before and after each step and zeroizing buffers. */
  migrate(record: PrivateRecordV1): PrivateRecordV1 {
    const target = this.target(record);
    let payload = decodeBase64url(record.payload, 0, MAX_PAYLOAD_BYTES);
    try {
      for (let at = record.schemaVersion; at < target; at++) {
        if (!this.#check(record.kind, at, payload)) throw new MigrationError('INVALID_INPUT');
        const stepInput = new Uint8Array(payload);
        let next: unknown;
        try { next = this.#steps.get(key(record.kind, at))!.migrate(stepInput); }
        catch { throw new MigrationError('INVALID_INPUT'); }
        finally { stepInput.fill(0); }
        let copied: Uint8Array;
        try {
          if (!(next instanceof Uint8Array)) throw new MigrationError('INVALID_INPUT');
          if (next.byteLength > MAX_PAYLOAD_BYTES) throw new MigrationError('LIMIT_EXCEEDED');
          copied = new Uint8Array(next);
        } catch (error) {
          if (error instanceof MigrationError) throw error;
          throw new MigrationError('INVALID_INPUT');
        }
        payload.fill(0);
        payload = copied;
      }
      if (!this.#check(record.kind, target, payload)) throw new MigrationError('INVALID_INPUT');
      return { id: record.id, kind: record.kind, schemaVersion: target, payload: encodeBase64url(payload) };
    } finally {
      payload.fill(0);
    }
  }
  #check(kind: RecordKind, at: number, payload: Uint8Array): boolean {
    const copy = new Uint8Array(payload);
    try { return this.#schemas.get(key(kind, at))?.validate(copy) === true; }
    catch { return false; }
    finally { copy.fill(0); }
  }
}

export type JournalProvenanceInspection =
  | {
      readonly valid: true;
      readonly intentVersion: 1;
      readonly state: Intent['state'];
      readonly possiblySent: true;
      readonly sendMarkedAt: null;
      readonly originProfileId: null;
      readonly hasDurableNeverSentProof: false;
    }
  | {
      readonly valid: true;
      readonly intentVersion: 2;
      readonly state: Intent['state'];
      readonly possiblySent: boolean;
      readonly sendMarkedAt: number | null;
      readonly originProfileId: string;
      readonly hasDurableNeverSentProof: boolean;
    }
  | {
      readonly valid: false;
      readonly code: 'INVALID_INPUT' | 'UNSUPPORTED_VERSION' | 'LIMIT_EXCEEDED';
    };

/**
 * Pure D9 Option A provenance inspector for decrypted journal record bytes.
 * Legacy v1 records (no `sendMarkedAt`) always remain `possiblySent: true` and never gain
 * never-sent proof. Corrupt, tampered, or future-version payloads fail closed.
 */
export function inspectJournalRecordPayload(payload: Uint8Array, activeProfileId?: string): JournalProvenanceInspection {
  if (!(payload instanceof Uint8Array) || payload.byteLength === 0 || payload.byteLength > MAX_PAYLOAD_BYTES) {
    return Object.freeze({ valid: false as const, code: 'INVALID_INPUT' as const });
  }
  if (activeProfileId !== undefined && (typeof activeProfileId !== 'string' || !PROFILE_ID.test(activeProfileId))) {
    return Object.freeze({ valid: false as const, code: 'INVALID_INPUT' as const });
  }
  const copy = new Uint8Array(payload);
  try {
    const intent = decodeIntentPayload(encodeBase64url(copy));
    if (intent.version === 1) {
      return Object.freeze({
        valid: true as const,
        intentVersion: 1 as const,
        state: intent.state,
        possiblySent: true as const,
        sendMarkedAt: null,
        originProfileId: null,
        hasDurableNeverSentProof: false as const,
      });
    }
    const hashless = intent.submission.chain === 'evm' ? intent.submission.hash === null : intent.submission.signature === null;
    const isLocalUnmarkedApproval =
      intent.sendMarkedAt === null &&
      intent.action === 'approve' &&
      hashless &&
      activeProfileId !== undefined &&
      intent.originProfileId === activeProfileId;
    const hasDurableNeverSentProof = isLocalUnmarkedApproval && intent.state === 'failed';
    const possiblySent = intent.sendMarkedAt !== null || !isLocalUnmarkedApproval;
    return Object.freeze({
      valid: true as const,
      intentVersion: 2 as const,
      state: intent.state,
      possiblySent,
      sendMarkedAt: intent.sendMarkedAt,
      originProfileId: intent.originProfileId,
      hasDurableNeverSentProof,
    });
  } catch (error) {
    let code: 'INVALID_INPUT' | 'UNSUPPORTED_VERSION' | 'LIMIT_EXCEEDED' = 'INVALID_INPUT';
    try {
      if (error instanceof IntentSchemaError || error instanceof ValidationError) {
        const prop = Object.getOwnPropertyDescriptor(error, 'code');
        if (prop && 'value' in prop && (prop.value === 'INVALID_INPUT' || prop.value === 'UNSUPPORTED_VERSION' || prop.value === 'LIMIT_EXCEEDED')) {
          code = prop.value;
        }
      }
    } catch { /* fixed fallback */ }
    return Object.freeze({ valid: false as const, code });
  } finally {
    copy.fill(0);
  }
}

/**
 * Reviewed D9-compatible `journal` record schema validator. Accepts canonical `IntentV1` (legacy
 * possibly-sent) and `IntentV2` (with immutable `sendMarkedAt` / `originProfileId`), and fails
 * closed on corrupt bytes, duplicate keys, unknown fields, future versions, or contradictory provenance.
 */
export function createJournalCompatSchema(schemaVersion: number): RecordSchema {
  const v = version(schemaVersion);
  return Object.freeze({
    kind: 'journal' as const,
    version: v,
    validate(payload: Uint8Array): boolean {
      return inspectJournalRecordPayload(payload).valid;
    },
  });
}

/**
 * Reviewed D9-compatible `journal` record wrapper migration step (`fromVersion -> toVersion`).
 * Strictly validates canonical intent payloads and preserves legacy `IntentV1` records byte-for-byte
 * (never fabricating `sendMarkedAt: null` or downgrading possibly-sent v1 records to unsent) and
 * preserves `IntentV2` `sendMarkedAt` / `originProfileId` irreversibly.
 */
export function createJournalCompatMigration(fromVersion: number, toVersion: number): RecordMigration {
  const from = version(fromVersion);
  const to = version(toVersion);
  if (to !== from + 1) throw new MigrationError('INVALID_INPUT');
  return Object.freeze({
    kind: 'journal' as const,
    fromVersion: from,
    toVersion: to,
    migrate(payload: Uint8Array): Uint8Array {
      if (!(payload instanceof Uint8Array) || payload.byteLength === 0 || payload.byteLength > MAX_PAYLOAD_BYTES) {
        throw new MigrationError('INVALID_INPUT');
      }
      const copy = new Uint8Array(payload);
      try {
        // Strict canonical validation: rejects corrupt JSON, unknown fields, duplicate keys, v3, or invalid v2 provenance.
        const intent = decodeIntentPayload(encodeBase64url(copy));
        const canonicalBytes = new TextEncoder().encode(JSON.stringify(intent));
        if (canonicalBytes.byteLength > MAX_PAYLOAD_BYTES) {
          canonicalBytes.fill(0);
          throw new MigrationError('LIMIT_EXCEEDED');
        }
        return canonicalBytes;
      } catch (error) {
        if (error instanceof MigrationError) throw error;
        if (error instanceof IntentSchemaError && error.code === 'UNSUPPORTED_VERSION') {
          throw new MigrationError('UNSUPPORTED_VERSION');
        }
        if (error instanceof IntentSchemaError && error.code === 'LIMIT_EXCEEDED') {
          throw new MigrationError('LIMIT_EXCEEDED');
        }
        throw new MigrationError('INVALID_INPUT');
      } finally {
        copy.fill(0);
      }
    },
  });
}

type MigrationVault = Pick<VaultService, 'list' | 'commit'> & VaultSessionAuthority & Pick<EncryptedVaultService, 'assertFresh' | 'readPersisted'>;
interface Candidate {
  readonly plan: MigrationPlan;
  readonly mutations: readonly Mutation[];
  readonly expectedRecords: ReadonlyMap<string, PrivateRecordV1>;
  readonly recordCount: number;
}

export class RecordMigrationService {
  readonly #vault: MigrationVault;
  readonly #registry: MigrationRegistry;
  constructor(vault: MigrationVault, registry: MigrationRegistry) { this.#vault = vault; this.#registry = registry; }

  /** Builds the complete candidate from one consistent snapshot; any failing record discards everything. */
  async #candidate(session: VaultSession): Promise<Candidate> {
    const lease = this.#vault.captureSession(session, () => undefined);
    if (!lease.ok) throw new MigrationError(lease.error.code);
    try {
      const before = lease.value.current();
      if (!before) throw new MigrationError('LOCKED');
      const listed = await this.#vault.list(before.sessionId);
      if (!listed.ok) throw new MigrationError(listed.error.code);
      const after = lease.value.current();
      if (!after || after.revision !== before.revision) throw new MigrationError('CONFLICT');
      const changes: MigrationChange[] = [];
      const mutations: Mutation[] = [];
      const expectedRecords = new Map<string, PrivateRecordV1>();
      for (const record of listed.value) {
        const target = this.#registry.target(record);
        const migrated = this.#registry.migrate(record);
        expectedRecords.set(migrated.id, migrated);
        if (target === record.schemaVersion) continue;
        if (changes.length >= MAX_IN_PLACE_CHANGES) throw new MigrationError('LIMIT_EXCEEDED');
        mutations.push({ op: 'put', record: migrated });
        changes.push(Object.freeze({ recordId: record.id, fromVersion: record.schemaVersion, toVersion: target }));
      }
      return {
        plan: Object.freeze({ sourceProfileId: before.profileId, sourceRevision: before.revision, changes: Object.freeze(changes) }),
        mutations,
        expectedRecords,
        recordCount: listed.value.length,
      };
    } finally { lease.value.dispose(); }
  }
  async plan(session: VaultSession): Promise<Result<MigrationPlan>> {
    try { return { ok: true, value: (await this.#candidate(session)).plan }; } catch (error) { return failed(error); }
  }
  /** Recomputes the plan instead of trusting the supplied one; G02 CAS rejects concurrent writers. */
  async apply(session: VaultSession, plan: MigrationPlan, signal?: AbortSignal): Promise<Result<MigrationResult>> {
    try {
      if (isAborted(signal)) throw new MigrationError('CANCELLED');
      const candidate = await this.#candidate(session);
      if (!plansEqual(candidate.plan, plan)) {
        throw new MigrationError('CONFLICT');
      }
      if (isAborted(signal)) throw new MigrationError('CANCELLED');
      if (candidate.mutations.length === 0) {
        // The cached snapshot alone is not a synchronization point (G02 §7): another tab may have advanced
        // persisted storage. Check freshness read-only; an empty migration never writes or bumps revision.
        const fresh = await this.#vault.assertFresh(session.sessionId, signal);
        if (!fresh.ok) throw new MigrationError(fresh.error.code);
        if (fresh.value !== candidate.plan.sourceRevision) throw new MigrationError('CONFLICT');
        return { ok: true, value: { profileId: candidate.plan.sourceProfileId, revision: candidate.plan.sourceRevision, verified: true } };
      }
      const committed = await this.#vault.commit(session.sessionId, candidate.plan.sourceRevision, candidate.mutations, signal);
      if (!committed.ok) throw new MigrationError(committed.error.code);
      // From here the new revision is durable: a later lock, cancel or readback failure must never be
      // reported as a failed migration. Readback only qualifies the result.
      // verified = authenticated decrypt of the persisted row (G09 §4: count + full record readback), never the cache.
      let verified = false;
      try {
        const persisted = await this.#vault.readPersisted(session.sessionId, signal);
        if (persisted.ok && persisted.value.length === candidate.recordCount) {
          const seen = new Set<string>();
          verified = persisted.value.every(record => {
            if (seen.has(record.id)) return false;
            seen.add(record.id);
            const expected = candidate.expectedRecords.get(record.id);
            return expected !== undefined &&
              this.#registry.target(record) === record.schemaVersion &&
              record.kind === expected.kind &&
              record.schemaVersion === expected.schemaVersion &&
              record.payload === expected.payload;
          }) && seen.size === candidate.recordCount;
        }
      } catch { /* durable, unverified */ }
      return { ok: true, value: { profileId: candidate.plan.sourceProfileId, revision: committed.value, verified } };
    } catch (error) { return failed(error); }
  }
}

/** G03 §5: reseal returns typed G02 errors plus BUSY while another recovery job holds the document slot. */
export type ResealResult = Result<ResealReceipt> | { ok: false; error: { code: 'BUSY'; retryable: false; message: string } };
const RESEAL_BUSY = Object.freeze({ ok: false as const, error: Object.freeze({ code: 'BUSY' as const, retryable: false as const,
  message: 'Another backup or recovery operation is still running.' }) });
/** G03 MigrationResealRequest. `migrationId` names a bundled registry; imported code is never accepted. */
export interface MigrationResealRequest {
  readonly sourceSessionId: string;
  readonly expectedKeyId: string;
  readonly expectedRevision: number;
  readonly migrationId: string;
}
/**
 * G03 InternalMigrationResealer: migrates every record into a new fresh-key profile and retains the
 * source. Used when an in-place commit is too large or fresh keys are required. Storage-internal only:
 * not reachable from backup import or the Worker protocol.
 */
export class InternalMigrationResealer {
  readonly #vault: Pick<EncryptedVaultService, 'resealSnapshot'>;
  readonly #registries: ReadonlyMap<string, MigrationRegistry>;
  constructor(vault: Pick<EncryptedVaultService, 'resealSnapshot'>, registries: ReadonlyMap<string, MigrationRegistry>) {
    this.#vault = vault; this.#registries = new Map(registries);
  }
  async migrateAndReseal(request: MigrationResealRequest, destinationPassphrase: string, signal?: AbortSignal): Promise<ResealResult> {
    let sourceSessionId: string, expectedKeyId: string, expectedRevision: number, migrationId: string;
    try {
      if (isAborted(signal)) return failed(new MigrationError('CANCELLED'));
      const mid = ownData(request, 'migrationId');
      if (!mid.ok || typeof mid.value !== 'string') return failed(new MigrationError('UNSUPPORTED_VERSION'));
      migrationId = mid.value;
      const registry = this.#registries.get(migrationId);
      if (!registry) return failed(new MigrationError('UNSUPPORTED_VERSION'));
      const sid = ownData(request, 'sourceSessionId');
      const kid = ownData(request, 'expectedKeyId');
      const rev = ownData(request, 'expectedRevision');
      if (!sid.ok || typeof sid.value !== 'string' || !kid.ok || typeof kid.value !== 'string' || !rev.ok || typeof rev.value !== 'number') {
        return failed(new MigrationError('INVALID_INPUT'));
      }
      sourceSessionId = sid.value;
      expectedKeyId = kid.value;
      expectedRevision = rev.value;
      // Shares the G03 one-recovery-job slot with backup export/restore (two PBKDF2 derivations plus an add).
      const release = claimRecoverySlot();
      if (release === undefined) return RESEAL_BUSY;
      try {
        return await this.#vault.resealSnapshot(sourceSessionId, expectedKeyId, expectedRevision,
          records => records.map(record => registry.migrate(record)), destinationPassphrase, signal);
      } finally { release(); }
    } catch (error) {
      return failed(error);
    }
  }
}

