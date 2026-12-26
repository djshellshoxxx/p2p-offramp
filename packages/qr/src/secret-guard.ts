/**
 * Secret and URL refusal for D6 QR envelopes. Runs over every key and string value before any schema check, so a
 * secret-bearing field gets SECRET_REFUSED rather than a generic unknown-field error. It is defense in depth: the
 * exact-key schemas in envelope.ts admit no free-text field. A raw 32-byte hex secret is indistinguishable from a hash
 * in a hash slot and is excluded there only by those schemas; in the few text slots (originHint, channel, releaseId)
 * it is refused here.
 */
import type { JsonValue } from './jcs.ts';

const SECRET_KEY_NAME = /seed|mnemonic|private|secret|nsec|xprv|xpriv|tprv|wif|passw|passphrase|token|auth|session|bearer|apikey|cookie|jwt|credential|keystore|entropy|privkey|walletconnect|symkey/;
const SECRET_VALUE = [
  /(?:^|[^A-Za-z0-9])wc:/i,                                       // WalletConnect pairing/session URI
  /[?&;#]symkey=/i,                                               // session symmetric key parameter
  // Length floors sit far above any public field (Solana keys are at most 44 characters), so no valid value can match.
  /nsec1[02-9ac-hj-np-z]{50,}/i,                                  // NIP-19 Nostr private key (63 characters)
  /[xyztuv]prv[1-9A-HJ-NP-Za-km-z]{100,}/,                        // BIP-32 extended private key (111 characters)
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,                        // PEM private key
  /eyJ[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}\./,                    // JWT / JWS compact serialization
  /(?:^|\s)bearer\s+\S{6,}/i,                                     // HTTP bearer credential
  /(?:^|[?&#;\s])(?:access|refresh|id|auth|session|api)[_-]?(?:token|key)\s*[=:]/i,
  /(?:^|[?&#;\s])(?:token|secret|password|passwd|sessionid|sid|apikey)\s*[=:]/i,
  /0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/,                             // 32-byte key in 0x-hex form
];
/** WIF keys, base58 Solana secret keys and serialized extended keys are all longer base58 runs than any public field. */
const LONG_BASE58 = /^[1-9A-HJ-NP-Za-km-z]{50,}$/, LOWER_HEX = /^[0-9a-f]+$/;
const URL_LIKE = [/^[A-Za-z][A-Za-z0-9+.-]*:/, /:\/\//, /^\/\//, /^www\./i];
/** Slots with their own strict syntax where a scheme-like or `www.` value is legitimate. */
const URL_EXEMPT_SLOTS = new Set(['chain', 'originHint']);
/** Short free-form identifier slots; secrets split by separators are looked for here. */
const TEXT_SLOTS = new Set(['payload.channel', 'payload.releaseId']);
/** A bare git SHA-1 commit id is a legitimate releaseId; a 64-hex value is not (it looks exactly like a 32-byte key). */
const GIT_SHA1 = /^[0-9a-f]{40}$/;
const SEPARATORS = /[\s,;:|/._-]+/g;

/** 12 or more alphabetic words of 3-8 letters in any case, separated by spaces, commas, hyphens, dots and similar. */
function isMnemonicLike(value: string): boolean {
  const words = value.split(SEPARATORS).filter(word => word.length > 0);
  return words.length >= 12 && words.every(word => /^[A-Za-z]{3,8}$/.test(word));
}
export function isSecretKeyName(key: string): boolean { return SECRET_KEY_NAME.test(key.toLowerCase().replace(/[^a-z0-9]/g, '')); }
export function isSecretLike(value: string): boolean {
  return SECRET_VALUE.some(pattern => pattern.test(value)) || (LONG_BASE58.test(value) && !LOWER_HEX.test(value)) || isMnemonicLike(value);
}
/**
 * Text-slot check: removes separators first, so a hyphenated WIF key, bare NIP-19/bech32 key data or a hex key split
 * into labels is still recognised. 16+ bytes of hex, or 50+ base58/bech32 characters, never belong in these slots.
 */
export function isSecretLikeText(value: string): boolean {
  const compact = value.replace(SEPARATORS, '');
  return isSecretLike(value) || isSecretLike(compact) || /[0-9a-fA-F]{32,}/.test(compact)
    || /^[1-9A-HJ-NP-Za-km-z]{50,}$/.test(compact) || /^[02-9ac-hj-np-z]{50,}$/i.test(compact);
}
/**
 * originHint check. The slot already has strict lowercase hostname syntax, so the base58 and mnemonic heuristics are
 * skipped (they misfire on v3 .onion names and long hostnames); explicit secret forms and 16+ bytes of hex split
 * across labels are still refused.
 */
export function isSecretLikeHostname(value: string): boolean {
  return SECRET_VALUE.some(pattern => pattern.test(value)) || /[0-9a-fA-F]{32,}/.test(value.replace(SEPARATORS, ''));
}
export function isUrlLike(value: string): boolean { return URL_LIKE.some(pattern => pattern.test(value)); }

function secretInSlot(path: string, value: string): boolean {
  if (path === 'originHint') return isSecretLikeHostname(value);
  if (path === 'payload.releaseId' && GIT_SHA1.test(value)) return false;
  return TEXT_SLOTS.has(path) ? isSecretLikeText(value) : isSecretLike(value);
}

export function scanEnvelopeTree(
  value: JsonValue,
  maxDepth: number,
  onRefuse: (code: 'SECRET_REFUSED' | 'URL_REFUSED' | 'INVALID_JSON') => never,
  depth = 0,
  path = '',
): void {
  if (typeof value === 'string') {
    if (secretInSlot(path, value)) onRefuse('SECRET_REFUSED');
    // chain and originHint are exempt: chain ids are scheme-like (`evm:1`), a hostname may start with `www.`, and both
    // slots have their own strict syntax checks.
    if (!URL_EXEMPT_SLOTS.has(path) && isUrlLike(value)) onRefuse('URL_REFUSED');
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (depth > maxDepth) onRefuse('INVALID_JSON');
  if (Array.isArray(value)) { for (const item of value as readonly JsonValue[]) scanEnvelopeTree(item, maxDepth, onRefuse, depth + 1, `${path}[]`); return; }
  for (const key of Object.keys(value)) {
    if (isSecretKeyName(key) || isSecretLike(key)) onRefuse('SECRET_REFUSED');
    scanEnvelopeTree((value as Record<string, JsonValue>)[key] as JsonValue, maxDepth, onRefuse, depth + 1, path === '' ? key : `${path}.${key}`);
  }
}
