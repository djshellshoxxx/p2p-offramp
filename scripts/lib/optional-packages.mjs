import { posix } from 'node:path';

/** Accepted optional reference packages stay outside every core application build (D7). */
export const OPTIONAL_PACKAGE_NAMES = Object.freeze([
  'proof-inputs', 'liquidity', 'courier', 'arbitration', 'privacy-policy',
  'privacy-controls', 'stealth', 'proof-jobs', 'meetup',
]);

// Match a complete package name at any depth across normalized, decoded, and raw forms so
// nested, traversed, encoded, backslash, query/hash, or case-variant paths cannot acquire a core profile exception.
const optionalPackagePath = new RegExp(`(?:^|/)packages/(?:${OPTIONAL_PACKAGE_NAMES.join('|')})(?:/|$)`, 'i');

function decodePercentIterations(value) {
  let current = value;
  for (let i = 0; i < 8; i++) {
    let next;
    try {
      next = decodeURIComponent(current);
    } catch {
      next = current.replace(/%[0-9a-fA-F]{2}/g, hex => String.fromCharCode(Number.parseInt(hex.slice(1), 16)));
    }
    if (next === current) break;
    current = next;
  }
  return current;
}

export function isOptionalPackagePath(path) {
  if (typeof path !== 'string' || path.length === 0) return false;
  const cleaned = decodePercentIterations(path.replace(/[\u0000-\u001f\u007f]/g, ''))
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replaceAll('\\', '/');
  if (optionalPackagePath.test(cleaned)) return true;
  const base = cleaned.split(/[?#]/)[0];
  if (optionalPackagePath.test(base)) return true;
  return optionalPackagePath.test(posix.normalize(base));
}
