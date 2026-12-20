/** G17 local disclosure. A preference cannot establish payment, peer acceptance, or signing authority. */
import { decodeBase64url, encodeBase64url, parseStrictJsonBytes, type PrivateRecordV1 } from '../../../../packages/schemas/index.ts';
import type { SolanaRiskAcknowledgement } from './protocol.ts';
import { fail, parseRiskAcknowledgement } from './validation.ts';

const FORMAT = 'p2p-offramp/solana-local-manual-risk/v1:manual-v1';
export const riskKey = (termsHash: string, role: SolanaRiskAcknowledgement['role']) => role + ':' + termsHash;

/** A restored profile preserves its source history but must acknowledge its own role separately. */
export async function riskRecordId(profileId: string, key: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(FORMAT + ':' + profileId + ':' + key));
  return Array.from(new Uint8Array(digest, 0, 16), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function validRiskRecord(record: PrivateRecordV1 | null, key: string): boolean {
  if (record?.kind !== 'preference' || record.schemaVersion !== 1) return false;
  let bytes: Uint8Array | undefined;
  try {
    bytes = decodeBase64url(record.payload, 1, 1024);
    const { version, acceptedAtLocalMs, ...raw } = parseStrictJsonBytes(bytes, 1024) as Record<string, unknown>;
    const ack = parseRiskAcknowledgement(raw);
    return version === 1 && typeof acceptedAtLocalMs === 'number' && Number.isSafeInteger(acceptedAtLocalMs) &&
      acceptedAtLocalMs >= 0 && riskKey(ack.termsHash, ack.role) === key;
  } catch { return false; }
  finally { bytes?.fill(0); }
}

export function riskRecord(id: string, acknowledgement: SolanaRiskAcknowledgement, acceptedAtLocalMs: number): PrivateRecordV1 {
  if (!Number.isSafeInteger(acceptedAtLocalMs) || acceptedAtLocalMs < 0) return fail();
  const bytes = new TextEncoder().encode(JSON.stringify({ version: 1, ...acknowledgement, acceptedAtLocalMs }));
  try { return { id, kind: 'preference', schemaVersion: 1, payload: encodeBase64url(bytes) }; }
  finally { bytes.fill(0); }
}
