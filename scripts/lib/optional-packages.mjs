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

function trimAsciiSpaces(value) {
  let start = 0;
  let end = value.length;
  while (start < end && reflectApply(stringCharCodeAt, value, [start]) === 32) start++;
  while (end > start && reflectApply(stringCharCodeAt, value, [end - 1]) === 32) end--;
  return start === 0 && end === value.length ? value : reflectApply(stringSlice, value, [start, end]);
}

function stripQueryAndHash(value) {
  for (let i = 0; i < value.length; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]);
    if (c === 63 || c === 35) return reflectApply(stringSlice, value, [0, i]);
  }
  return value;
}

// Collapse arbitrary %(?:25)+ chains followed by two hex digits in O(N) so 17..10000+ layer percent encodings cannot outrun the decode loop.
function collapseNestedPercent25(value) {
  let out = '';
  const len = value.length;
  for (let i = 0; i < len; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]);
    if (c === 37 && i + 2 < len) {
      let j = i + 1;
      while (j + 1 < len &&
             reflectApply(stringCharCodeAt, value, [j]) === 50 &&
             reflectApply(stringCharCodeAt, value, [j + 1]) === 53) {
        j += 2;
      }
      if (j > i + 1 && j + 1 < len &&
          hexNibble(reflectApply(stringCharCodeAt, value, [j])) >= 0 &&
          hexNibble(reflectApply(stringCharCodeAt, value, [j + 1])) >= 0) {
        out += '%';
        i = j - 1;
        continue;
      }
    }
    out += stringFromCharCode(c);
  }
  return out;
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
  const collapsed = collapseNestedPercent25(value);
  try {
    return nativeDecodeURIComponent(collapsed);
  } catch {
    return decodePercentFallback(collapsed);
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

function stripNtfsTrailingDotsSpaces(segment) {
  let end = segment.length;
  while (end > 0) {
    const c = reflectApply(stringCharCodeAt, segment, [end - 1]);
    if (c !== 32 && c !== 46) break;
    end--;
  }
  return end === segment.length ? segment : reflectApply(stringSlice, segment, [0, end]);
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
      const seg = stripNtfsTrailingDotsSpaces(reflectApply(stringSlice, lower, [segStart, i]));
      if (prevWasPackages && isOptionalName(seg)) return true;
      prevWasPackages = seg === 'packages';
      segStart = i + 1;
    }
  }
  return false;
}

function stripWindowsDriveRelativePrefix(value) {
  if (value.length >= 2 && reflectApply(stringCharCodeAt, value, [1]) === 58) {
    const c0 = reflectApply(stringCharCodeAt, value, [0]);
    if ((c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122)) {
      return reflectApply(stringSlice, value, [2]);
    }
  }
  return value;
}

function checkDirectAndNormalized(candidate) {
  const trimmed = trimAsciiSpaces(candidate);
  if (matchesOptionalSegment(trimmed)) return true;
  if (matchesOptionalSegment(posixNormalize(trimmed))) return true;
  const withoutDrive = stripWindowsDriveRelativePrefix(trimmed);
  if (withoutDrive !== trimmed) {
    const driveTrimmed = trimAsciiSpaces(withoutDrive);
    if (matchesOptionalSegment(driveTrimmed)) return true;
    if (matchesOptionalSegment(posixNormalize(driveTrimmed))) return true;
  }
  return false;
}

function checkCandidateForms(cleaned) {
  if (checkDirectAndNormalized(cleaned)) return true;
  const base = stripQueryAndHash(cleaned);
  if (base !== cleaned && checkDirectAndNormalized(base)) return true;
  return false;
}

export function isOptionalPackagePath(path) {
  if (typeof path !== 'string' || path.length === 0) return false;
  let current = stripControlAndNormalizeSlashes(path);
  if (checkCandidateForms(current)) return true;
  for (let i = 0; i < MAX_PERCENT_DECODE_ITERATIONS; i++) {
    const next = stripControlAndNormalizeSlashes(decodePercentOnce(current));
    if (next === current) return false;
    current = next;
    if (checkCandidateForms(current)) return true;
  }
  // Fail closed if a path still mutates after 16 nested percent-decode passes.
  return stripControlAndNormalizeSlashes(decodePercentOnce(current)) !== current;
}
