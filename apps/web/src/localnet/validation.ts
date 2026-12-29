import { encodePassphrase, MAX_BACKUP_BYTES, parseIntentId } from '../../../../packages/schemas/index.ts';
import type { LocalnetCommand, ManualRiskAcknowledgement } from './protocol.ts';

export const AD_PUBLISH_AMOUNT_MAX_DIGITS = 38;
const AD_KEY_PATTERN = /^[0-9a-f]{64}:p2p-offramp:v1:[0-9a-f]{64}$/;
const MAX_EVIDENCE_JSON_CHARS = 65_536;

export class LocalnetFailure extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.name = 'LocalnetFailure'; this.code = code; }
}
export function fail(code = 'INVALID_INPUT'): never { throw new LocalnetFailure(code); }
const typedArray = Object.getPrototypeOf(Uint8Array.prototype) as object;
const byteLength = Object.getOwnPropertyDescriptor(typedArray, 'byteLength')!.get!;
const buffer = Object.getOwnPropertyDescriptor(typedArray, 'buffer')!.get!;
/** Only consume local views. A shared view can be modified by another context and must never be erased. */
export function clearVerificationInput(input: unknown): void {
  try {
    if (!input || typeof input !== 'object' || Object.getOwnPropertyDescriptor(input, 'type')?.value !== 'backup.verify') return;
    const bytes: unknown = Object.getOwnPropertyDescriptor(input, 'bytes')?.value;
    if (bytes instanceof Uint8Array && Reflect.apply(buffer, bytes, []) instanceof ArrayBuffer) Uint8Array.prototype.fill.call(bytes, 0);
  } catch { /* No local buffer to clear. */ }
}
export function fields(input: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) return fail();
  const keys = Reflect.ownKeys(input);
  if (keys.some(key => typeof key !== 'string' || !required.includes(key) && !optional.includes(key)) || required.some(key => !keys.includes(key))) return fail();
  const output: Record<string, unknown> = {};
  for (const key of keys) { const descriptor = Object.getOwnPropertyDescriptor(input, key)!; if (!('value' in descriptor)) return fail(); output[key as string] = descriptor.value; }
  return output;
}
const string = (value: unknown, max: number, pattern?: RegExp): string => {
  if (typeof value !== 'string' || value.length < 1 || value.length > max || pattern && !pattern.test(value)) return fail(); return value;
};
const integer = (value: unknown, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) return fail(); return value;
};
export function parseManualRiskAcknowledgement(input: unknown): ManualRiskAcknowledgement {
  const raw = fields(input, ['termsHash', 'role', 'disclosureVersion', 'sellerWithholdingAcknowledged', 'railReversibilityAcknowledged', 'deadlineRiskAcknowledged']);
  if (raw.role !== 'seller' && raw.role !== 'buyer' || raw.disclosureVersion !== 'manual-v1' ||
      raw.sellerWithholdingAcknowledged !== true || raw.railReversibilityAcknowledged !== true || raw.deadlineRiskAcknowledged !== true) return fail();
  return { termsHash: string(raw.termsHash, 64, /^[0-9a-f]{64}$/), role: raw.role, disclosureVersion: raw.disclosureVersion,
    sellerWithholdingAcknowledged: true, railReversibilityAcknowledged: true, deadlineRiskAcknowledged: true };
}
export function parseLocalnetCommand(input: unknown): LocalnetCommand {
  if (!input || typeof input !== 'object') return fail();
  const type = Object.getOwnPropertyDescriptor(input, 'type')?.value as unknown;
  if (typeof type !== 'string') return fail();
  if (['status', 'profile.lock', 'wallet.connect', 'refresh', 'review.cancel', 'backup.export'].includes(type)) { fields(input, ['type']); return { type } as LocalnetCommand; }
  if (type === 'backup.exportLocked') {
    const raw = fields(input, ['type', 'profileId', 'uncheckedAcknowledged']);
    if (raw.uncheckedAcknowledged !== true) return fail();
    return { type, profileId: string(raw.profileId, 32, /^[0-9a-f]{32}$/), uncheckedAcknowledged: true };
  }
  if (type === 'backup.verify') {
    const raw = fields(input, ['type', 'profileId', 'bytes', 'passphrase']);
    const profileId = string(raw.profileId, 32, /^[0-9a-f]{32}$/), passphrase = string(raw.passphrase, 1024);
    try {
      encodePassphrase(passphrase).fill(0);
      // Do not trust an overridden length or iterator when bounding the Worker-owned copy.
      const length = Reflect.apply(byteLength, raw.bytes, []) as number;
      if (!(raw.bytes instanceof Uint8Array) || !(Reflect.apply(buffer, raw.bytes, []) instanceof ArrayBuffer) ||
          length < 1 || length > MAX_BACKUP_BYTES) return fail();
      return { type, profileId, passphrase, bytes: new Uint8Array(raw.bytes) };
    } catch { return fail(); }
  }
  if (type === 'profile.create' || type === 'profile.unlock') {
    const raw = fields(input, type === 'profile.create' ? ['type', 'passphrase'] : ['type', 'profileId', 'passphrase']);
    const passphrase = string(raw.passphrase, 1024);
    return type === 'profile.create' ? { type, passphrase } : { type, passphrase, profileId: string(raw.profileId, 32, /^[0-9a-f]{32}$/) };
  }
  if (type === 'profile.adoptRestored') {
    const raw = fields(input, ['type', 'profileId', 'sourceProfileId', 'passphrase', 'confirmed']);
    const profileId = string(raw.profileId, 32, /^[0-9a-f]{32}$/), sourceProfileId = string(raw.sourceProfileId, 32, /^[0-9a-f]{32}$/);
    if (profileId === sourceProfileId || raw.confirmed !== true) return fail();
    return { type, profileId, sourceProfileId, passphrase: string(raw.passphrase, 1024), confirmed: true };
  }
  if (type === 'backup.restore') {
    const raw = fields(input, ['type', 'bytes', 'sourcePassphrase', 'destinationPassphrase']);
    if (!(raw.bytes instanceof Uint8Array) || raw.bytes.length < 1 || raw.bytes.length > MAX_BACKUP_BYTES) return fail();
    return { type, bytes: Uint8Array.from(raw.bytes), sourcePassphrase: string(raw.sourcePassphrase, 1024), destinationPassphrase: string(raw.destinationPassphrase, 1024) };
  }
  if (type === 'ad.publish') {
    const raw = fields(input, ['type', 'assetId', 'amountBaseUnits', 'currency'], ['sourceAdKey']);
    return {
      type,
      assetId: string(raw.assetId, 128),
      amountBaseUnits: string(raw.amountBaseUnits, AD_PUBLISH_AMOUNT_MAX_DIGITS, /^[1-9][0-9]*$/),
      currency: string(raw.currency, 3, /^[A-Z]{3}$/),
      ...(raw.sourceAdKey === undefined ? {} : { sourceAdKey: string(raw.sourceAdKey, 180, AD_KEY_PATTERN) }),
    };
  }
  if (type === 'ad.take') return { type, adKey: string(fields(input, ['type', 'adKey']).adKey, 180) };
  if (type === 'ad.withdraw') {
    const raw = fields(input, ['type', 'adKey', 'eventId']);
    return { type, adKey: string(raw.adKey, 180, AD_KEY_PATTERN),
      eventId: string(raw.eventId, 64, /^[0-9a-f]{64}$/) };
  }
  if (type === 'session.select') return { type, sessionId: string(fields(input, ['type', 'sessionId']).sessionId, 300) };
  if (type === 'session.cancel' || type === 'session.reject') {
    const raw = fields(input, ['type', 'sessionId', 'endId', 'tradeId']);
    return { type, sessionId: string(raw.sessionId, 300), endId: string(raw.endId, 32, /^[0-9a-f]{32}$/),
      tradeId: type === 'session.cancel' && raw.tradeId === null ? null : string(raw.tradeId, 64, /^[0-9a-f]{64}$/) };
  }
  if (type === 'delivery.retry') {
    const raw = fields(input, ['type', 'sessionId', 'rumorId']);
    return { type, sessionId: string(raw.sessionId, 300), rumorId: string(raw.rumorId, 64, /^[0-9a-f]{64}$/) };
  }
  if (type === 'receipt.check' || type === 'withdrawal.check') {
    const raw = fields(input, ['type', 'tradeId', 'hash']);
    return { type, tradeId: string(raw.tradeId, 64, /^[0-9a-f]{64}$/), hash: string(raw.hash, 66, /^0x[0-9a-f]{64}$/) };
  }
  if (type === 'approval.recover') {
    const raw = fields(input, ['type', 'tradeId', 'intentId', 'hash']);
    let intentId: string;
    try { intentId = parseIntentId(raw.intentId); } catch { return fail(); }
    return { type, intentId, tradeId: string(raw.tradeId, 64, /^[0-9a-f]{64}$/), hash: string(raw.hash, 66, /^0x[0-9a-f]{64}$/) };
  }
  if (type === 'trade.resume' || type === 'payment.check') return { type, tradeId: string(fields(input, ['type', 'tradeId']).tradeId, 64, /^[0-9a-f]{64}$/) };
  if (type === 'trade.archive') {
    const raw = fields(input, ['type', 'tradeId', 'confirmed']);
    if (raw.confirmed !== true) return fail();
    return { type, tradeId: string(raw.tradeId, 64, /^[0-9a-f]{64}$/), confirmed: true };
  }
  if (type === 'review.confirm') {
    const raw = fields(input, ['type', 'reviewId'], ['manualRisk']);
    return { type, reviewId: string(raw.reviewId, 32, /^[0-9a-f]{32}$/),
      ...(Object.hasOwn(raw, 'manualRisk') ? { manualRisk: parseManualRiskAcknowledgement(raw.manualRisk) } : {}) };
  }
  if (type === 'chat.send') {
    const raw = fields(input, ['type', 'tradeId', 'text']);
    return { type, tradeId: string(raw.tradeId, 64, /^[0-9a-f]{64}$/), text: string(raw.text, 4096) };
  }
  if (type === 'chat.retry') {
    const raw = fields(input, ['type', 'tradeId', 'messageId']);
    return { type, tradeId: string(raw.tradeId, 64, /^[0-9a-f]{64}$/), messageId: string(raw.messageId, 32, /^[0-9a-f]{32}$/) };
  }
  if (type === 'evidence.save') {
    const raw = fields(input, ['type', 'tradeId', 'stateJson']);
    return { type, tradeId: string(raw.tradeId, 64, /^[0-9a-f]{64}$/), stateJson: string(raw.stateJson, MAX_EVIDENCE_JSON_CHARS) };
  }
  if (type === 'evidence.clear') {
    const raw = fields(input, ['type', 'tradeId']);
    return { type, tradeId: string(raw.tradeId, 64, /^[0-9a-f]{64}$/) };
  }
  if (type === 'review.prepare') {
    const action = Object.getOwnPropertyDescriptor(input, 'action')?.value as unknown;
    if (action === 'offer') {
      const raw = fields(input, ['type', 'action', 'sessionId', 'fiatMinorUnits', 'fiatScale', 'paymentInstructions'], ['acceptForSeconds', 'escrowForSeconds']);
      return { type, action, sessionId: string(raw.sessionId, 300), fiatMinorUnits: string(raw.fiatMinorUnits, 38, /^[1-9][0-9]*$/),
        fiatScale: integer(raw.fiatScale, 0, 6), paymentInstructions: string(raw.paymentInstructions, 8192),
        ...(raw.acceptForSeconds === undefined ? {} : { acceptForSeconds: integer(raw.acceptForSeconds, 180, 1800) }),
        ...(raw.escrowForSeconds === undefined ? {} : { escrowForSeconds: integer(raw.escrowForSeconds, 2100, 604800) }) };
    }
    if (action === 'accept') return { type, action, sessionId: string(fields(input, ['type', 'action', 'sessionId']).sessionId, 300) };
    if (action === 'withdraw') {
      const raw = fields(input, ['type', 'action', 'tradeId']);
      return { type, action, tradeId: string(raw.tradeId, 64, /^[0-9a-f]{64}$/) };
    }
    if (action === 'approve' || action === 'fund' || action === 'release' || action === 'refund') {
      const raw = fields(input, ['type', 'action', 'tradeId'], ['fiatReceiptConfirmed']);
      if (raw.fiatReceiptConfirmed !== undefined && typeof raw.fiatReceiptConfirmed !== 'boolean') return fail();
      return { type, action, tradeId: string(raw.tradeId, 64, /^[0-9a-f]{64}$/),
        ...(raw.fiatReceiptConfirmed === undefined ? {} : { fiatReceiptConfirmed: raw.fiatReceiptConfirmed as boolean }) };
    }
  }
  return fail('UNSUPPORTED_COMMAND');
}
