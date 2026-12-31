import { posix } from 'node:path';

const objectFreeze = Object.freeze;
const reflectApply = Reflect.apply;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;
const stringFromCharCode = String.fromCharCode;
const nativeDecodeURIComponent = decodeURIComponent;
const posixNormalize = posix.normalize;

/** Accepted optional reference packages stay outside every core application build (D7). */
export const OPTIONAL_PACKAGE_NAMES = objectFreeze([
  'proof-inputs', 'liquidity', 'courier', 'arbitration', 'privacy-policy',
  'privacy-controls', 'stealth', 'proof-jobs', 'meetup',
]);

const OPTIONAL_NAMES_LOWER = objectFreeze([
  'proof-inputs', 'liquidity', 'courier', 'arbitration', 'privacy-policy',
  'privacy-controls', 'stealth', 'proof-jobs', 'meetup',
]);

const MAX_PERCENT_DECODE_ITERATIONS = 16;

function hexNibble(code) {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 97 && code <= 102) return code - 87;
  if (code >= 65 && code <= 70) return code - 55;
  return -1;
}

function stripControlAndNormalizeSlashes(value) {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]);
    if (c <= 0x1f || c === 0x7f) continue;
    out += c === 92 ? '/' : stringFromCharCode(c);
  }
  return out;
}

function stripQueryAndHash(value) {
  for (let i = 0; i < value.length; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]);
    if (c === 63 || c === 35) return reflectApply(stringSlice, value, [0, i]);
  }
  return value;
}

function decodePercentFallback(value) {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]);
    if (c === 37 && i + 2 < value.length) {
      const hi = hexNibble(reflectApply(stringCharCodeAt, value, [i + 1]));
      const lo = hexNibble(reflectApply(stringCharCodeAt, value, [i + 2]));
      if (hi >= 0 && lo >= 0) {
        out += stringFromCharCode((hi << 4) | lo);
        i += 2;
        continue;
      }
    }
    out += stringFromCharCode(c);
  }
  return out;
}

function decodePercentOnce(value) {
  try {
    return nativeDecodeURIComponent(value);
  } catch {
    return decodePercentFallback(value);
  }
}

function toAsciiLower(value) {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]);
    out += (c >= 65 && c <= 90) ? stringFromCharCode(c + 32) : stringFromCharCode(c);
  }
  return out;
}

function isOptionalName(segment) {
  for (let i = 0; i < OPTIONAL_NAMES_LOWER.length; i++) {
    if (OPTIONAL_NAMES_LOWER[i] === segment) return true;
  }
  return false;
}

// Match (?:^|/)packages/(?:<optional>)(?:/|$) case-insensitively without RegExp.prototype.test.
function matchesOptionalSegment(value) {
  const lower = toAsciiLower(value);
  const len = lower.length;
  let prevWasPackages = false;
  let segStart = 0;
  for (let i = 0; i <= len; i++) {
    if (i === len || reflectApply(stringCharCodeAt, lower, [i]) === 47) {
      const seg = reflectApply(stringSlice, lower, [segStart, i]);
      if (prevWasPackages && isOptionalName(seg)) return true;
      prevWasPackages = seg === 'packages';
      segStart = i + 1;
    }
  }
  return false;
}

function checkCandidateForms(cleaned) {
  if (matchesOptionalSegment(cleaned)) return true;
  if (matchesOptionalSegment(posixNormalize(cleaned))) return true;
  const base = stripQueryAndHash(cleaned);
  if (base !== cleaned) {
    if (matchesOptionalSegment(base)) return true;
    if (matchesOptionalSegment(posixNormalize(base))) return true;
  }
  return false;
}

export function isOptionalPackagePath(path) {
  if (typeof path !== 'string' || path.length === 0) return false;
  let current = stripControlAndNormalizeSlashes(path);
  if (checkCandidateForms(current)) return true;
  for (let i = 0; i < MAX_PERCENT_DECODE_ITERATIONS; i++) {
    const next = stripControlAndNormalizeSlashes(decodePercentOnce(current));
    if (next === current) break;
    current = next;
    if (checkCandidateForms(current)) return true;
  }
  return false;
}
