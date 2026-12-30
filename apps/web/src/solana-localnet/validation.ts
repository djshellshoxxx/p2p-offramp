import { encodePassphrase, MAX_BACKUP_BYTES, parseIntentId, parseTradeBinding } from '../../../../packages/schemas/index.ts';
import { dataFields } from './config.ts';
import type { SolanaCommand, SolanaMigrationReview, SolanaRebuild, SolanaRiskAcknowledgement } from './protocol.ts';
export class SolanaUiFailure extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.code = code; }
}
export function fail(code = 'INVALID_INPUT'): never { throw new SolanaUiFailure(code); }
export function fields(input: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  let copy: Record<string, unknown>;
  try { copy = dataFields(input, [...required, ...optional]); } catch { return fail(); }
  if (required.some(key => !Object.hasOwn(copy, key))) return fail();
  return copy;
}
const text = (input: unknown, max: number, pattern?: RegExp): string =>
  typeof input === 'string' && input.length > 0 && input.length <= max && (!pattern || pattern.test(input)) ? input : fail();
const id = (input: unknown) => text(input, 64, /^[0-9a-f]{64}$/);
const shortId = (input: unknown) => text(input, 32, /^[0-9a-f]{32}$/);
const counter = (input: unknown, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  typeof input === 'number' && Number.isSafeInteger(input) && input >= min && input <= max ? input : fail();
function bindingOf(input: unknown) {
  let binding;
  try { binding = parseTradeBinding(input); } catch { return fail(); }
  if (binding.chain !== 'solana' || binding.networkId.includes(':')) return fail();
  id(binding.tradeId); return binding;
}
function rebuild(input: unknown, tradeId?: string): SolanaRebuild {
  if (typeof input === 'string') return text(input, 64, /^[A-Za-z0-9_-]+$/);
  const raw = fields(input, ['binding', 'generation', 'originProfileId', 'intentId']), binding = bindingOf(raw.binding);
  if (tradeId !== undefined && tradeId !== binding.tradeId) return fail();
  let intentId;
  try { intentId = parseIntentId(raw.intentId); } catch { return fail(); }
  return Object.freeze({ binding, intentId, generation: counter(raw.generation, 1), originProfileId: shortId(raw.originProfileId) });
}
/** Validate the exact Worker display shape. No native handle, wallet grant, bytes or authority fields. */
export function parseMigrationReview(input: unknown): SolanaMigrationReview {
  const raw = fields(input, ['id', 'expiresAtMs', 'binding', 'revision', 'recordCount', 'fromVersion',
    'toVersion', 'requiresUpgradedReader']);
  if (raw.fromVersion !== 1 || raw.toVersion !== 2 || raw.requiresUpgradedReader !== true) return fail();
  const recordCount = counter(raw.recordCount, 0, 32);
  return Object.freeze({ id: shortId(raw.id), expiresAtMs: counter(raw.expiresAtMs, 1), binding: bindingOf(raw.binding),
    revision: counter(raw.revision, recordCount, Number.MAX_SAFE_INTEGER - recordCount - 1), recordCount,
    fromVersion: 1, toVersion: 2, requiresUpgradedReader: true });
}
const typedByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!;
const typedBuffer = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'buffer')!.get!;
/** Consume the submitted verification buffer even when validation or dispatch refuses the request. */
export function clearVerificationInput(input: unknown): void {
  try {
    if (!input || typeof input !== 'object' || Object.getOwnPropertyDescriptor(input, 'type')?.value !== 'backup.verify') return;
    const bytes: unknown = Object.getOwnPropertyDescriptor(input, 'bytes')?.value;
    if (bytes instanceof Uint8Array && Reflect.apply(typedBuffer, bytes, []) instanceof ArrayBuffer)
      Uint8Array.prototype.fill.call(bytes, 0);
  } catch { /* No readable local buffer. */ }
}
function backupBytes(input: unknown): Uint8Array {
  if (!(input instanceof Uint8Array)) return fail();
  let length: number;
  try { length = Reflect.apply(typedByteLength, input, []) as number; } catch { return fail(); }
  if (!Number.isSafeInteger(length) || length < 1 || length > MAX_BACKUP_BYTES) return fail();
  const copy = new Uint8Array(length);
  try { Uint8Array.prototype.set.call(copy, input); } catch { return fail(); }
  return copy;
}
export function parseRiskAcknowledgement(input: unknown): SolanaRiskAcknowledgement {
  const raw = fields(input, ['termsHash', 'role', 'disclosureVersion', 'sellerWithholdingAcknowledged',
    'railReversibilityAcknowledged', 'deadlineRiskAcknowledged']);
  if ((raw.role !== 'seller' && raw.role !== 'buyer') || raw.disclosureVersion !== 'manual-v1' ||
      raw.sellerWithholdingAcknowledged !== true || raw.railReversibilityAcknowledged !== true ||
      raw.deadlineRiskAcknowledged !== true) return fail();
  return Object.freeze({ termsHash: id(raw.termsHash), role: raw.role, disclosureVersion: 'manual-v1',
    sellerWithholdingAcknowledged: true, railReversibilityAcknowledged: true, deadlineRiskAcknowledged: true });
}
export function isLockedCommand(type: SolanaCommand['type']): boolean {
  return type === 'status' || type === 'profile.lock' || type === 'backup.exportLocked';
}
export function parseSolanaCommand(input: unknown): SolanaCommand {
  if (!input || typeof input !== 'object') return fail();
  let type: unknown;
  try { type = Object.getOwnPropertyDescriptor(input, 'type')?.value; } catch { return fail(); }
  if (typeof type !== 'string') return fail();
  if (['status', 'profile.lock', 'refresh', 'review.cancel', 'backup.export'].includes(type)) { fields(input, ['type']); return { type } as SolanaCommand; }
  if (type === 'manualRisk.acknowledge') return { type,
    acknowledgement: parseRiskAcknowledgement(fields(input, ['type', 'acknowledgement']).acknowledgement) };
  if (type === 'journal.migration.prepare') return { type, tradeId: id(fields(input, ['type', 'tradeId']).tradeId) };
  if (type === 'journal.migration.confirm' || type === 'journal.migration.cancel')
    return { type, reviewId: shortId(fields(input, ['type', 'reviewId']).reviewId) };
  if (type === 'profile.create') return { type, passphrase: text(fields(input, ['type', 'passphrase']).passphrase, 1024) };
  if (type === 'profile.unlock') {
    const raw = fields(input, ['type', 'profileId', 'passphrase']);
    return { type, profileId: text(raw.profileId, 32, /^[0-9a-f]{32}$/), passphrase: text(raw.passphrase, 1024) };
  }
  if (type === 'backup.exportLocked') {
    const raw = fields(input, ['type', 'profileId', 'uncheckedAcknowledged']);
    if (raw.uncheckedAcknowledged !== true) return fail();
    return { type, profileId: text(raw.profileId, 32, /^[0-9a-f]{32}$/), uncheckedAcknowledged: true };
  }
  if (type === 'backup.verify') {
    const raw = fields(input, ['type', 'profileId', 'bytes', 'passphrase']);
    const profileId = shortId(raw.profileId), passphrase = text(raw.passphrase, 1024);
    try {
      if (!(Reflect.apply(typedBuffer, raw.bytes, []) instanceof ArrayBuffer)) return fail();
      encodePassphrase(passphrase).fill(0);
    } catch { return fail(); }
    return { type, profileId, bytes: backupBytes(raw.bytes), passphrase };
  }
  if (type === 'backup.restore') {
    const raw = fields(input, ['type', 'bytes', 'sourcePassphrase', 'destinationPassphrase']);
    const bytes = backupBytes(raw.bytes);
    return { type, bytes, sourcePassphrase: text(raw.sourcePassphrase, 1024), destinationPassphrase: text(raw.destinationPassphrase, 1024) };
  }
  if (type === 'funding.proposal.import') return { type, text: text(fields(input, ['type', 'text']).text, 4096) };
  if (type === 'funding.proposal.compose') {
    const raw = fields(input, ['type', 'seller', 'buyer', 'amountBaseUnits', 'acceptWindowSeconds', 'escrowWindowSeconds',
      'fiatCurrency', 'fiatMinorUnits', 'fiatScale', 'paymentInstructions']);
    // Shape only. The canonical encoders and native binding enforce u64, u128, key and UTF-8 byte bounds.
    const address = (value: unknown) => text(value, 44, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
    const seconds = (value: unknown) => text(value, 6, /^[1-9][0-9]{0,5}$/);
    return { type, seller: address(raw.seller), buyer: address(raw.buyer), amountBaseUnits: text(raw.amountBaseUnits, 20, /^[1-9][0-9]{0,19}$/),
      acceptWindowSeconds: seconds(raw.acceptWindowSeconds), escrowWindowSeconds: seconds(raw.escrowWindowSeconds),
      fiatCurrency: text(raw.fiatCurrency, 3, /^[A-Z]{3}$/), fiatMinorUnits: text(raw.fiatMinorUnits, 39, /^[1-9][0-9]{0,38}$/),
      fiatScale: counter(raw.fiatScale, 0, 6), paymentInstructions: text(raw.paymentInstructions, 4096) };
  }
  if (type === 'funding.proposal.archive') {
    const raw = fields(input, ['type', 'proposalId', 'confirmed'], ['unverifiedMismatchAcknowledged']);
    if (raw.confirmed !== true) return fail();
    if (raw.unverifiedMismatchAcknowledged !== undefined && raw.unverifiedMismatchAcknowledged !== true) return fail();
    return { type, proposalId: shortId(raw.proposalId), confirmed: true,
      ...(raw.unverifiedMismatchAcknowledged === true ? { unverifiedMismatchAcknowledged: true as const } : {}) };
  }
  if (type === 'funding.wallet.connect' || type === 'funding.prepare') {
    const raw = fields(input, ['type', 'proposalId'], type === 'funding.prepare' ? ['rebuildOf'] : []);
    return { type, proposalId: text(raw.proposalId, 32, /^[0-9a-f]{32}$/),
      ...(raw.rebuildOf === undefined ? {} : { rebuildOf: rebuild(raw.rebuildOf) }) };
  }
  if (type === 'recovery.import') {
    const raw = fields(input, ['type', 'text', 'role']);
    if (raw.role !== 'seller' && raw.role !== 'buyer') return fail();
    return { type, text: text(raw.text, 16384), role: raw.role };
  }
  if (type === 'recovery.archive') {
    const raw = fields(input, ['type', 'tradeId', 'confirmed'], ['unverifiedMismatchAcknowledged']);
    if (raw.confirmed !== true) return fail();
    if (raw.unverifiedMismatchAcknowledged !== undefined && raw.unverifiedMismatchAcknowledged !== true) return fail();
    return { type, tradeId: id(raw.tradeId), confirmed: true,
      ...(raw.unverifiedMismatchAcknowledged === true ? { unverifiedMismatchAcknowledged: true as const } : {}) };
  }
  if (type === 'wallet.connect' || type === 'recovery.export') return { type, tradeId: id(fields(input, ['type', 'tradeId']).tradeId) };
  if (type === 'review.confirm' || type === 'funding.review.expire') return { type, reviewId: text(fields(input, ['type', 'reviewId']).reviewId, 32, /^[0-9a-f]{32}$/) };
  if (type === 'review.prepare') {
    const raw = fields(input, ['type', 'tradeId', 'action'], ['fiatReceiptConfirmed', 'maxRentTopUpLamports', 'rebuildOf']);
    if (!['release', 'refund', 'payout'].includes(raw.action as string)) return fail('UNSUPPORTED_COMMAND');
    if (raw.fiatReceiptConfirmed !== undefined && typeof raw.fiatReceiptConfirmed !== 'boolean') return fail();
    return { type, tradeId: id(raw.tradeId), action: raw.action as 'release' | 'refund' | 'payout',
      ...(raw.fiatReceiptConfirmed === undefined ? {} : { fiatReceiptConfirmed: raw.fiatReceiptConfirmed as boolean }),
      ...(raw.maxRentTopUpLamports === undefined ? {} : { maxRentTopUpLamports: text(raw.maxRentTopUpLamports, 16, /^(0|[1-9][0-9]{0,15})$/) }),
      ...(raw.rebuildOf === undefined ? {} : { rebuildOf: rebuild(raw.rebuildOf, id(raw.tradeId)) }) };
  }
  return fail('UNSUPPORTED_COMMAND');
}
