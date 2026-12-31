/** The composition root supplies its own import.meta.url, never a document or route URL.
 * An address identifies this hosting location; it does not authenticate the host or release. */

const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectPrototype = Object.prototype;
const NativeURL = typeof URL === 'function' ? URL : null;
const urlProto = NativeURL ? NativeURL.prototype : null;
function captureUrlGetter(prop: string): ((this: URL) => string) | null {
  let cursor: object | null = urlProto;
  for (let depth = 0; depth < 8 && cursor !== null && cursor !== objectPrototype; depth++) {
    const desc = objectGetOwnPropertyDescriptor(cursor, prop);
    if (desc && typeof desc.get === 'function') return desc.get as (this: URL) => string;
    cursor = objectGetPrototypeOf(cursor);
  }
  return null;
}
const urlHrefGet = captureUrlGetter('href');
const urlUsernameGet = captureUrlGetter('username');
const urlPasswordGet = captureUrlGetter('password');
const urlPortGet = captureUrlGetter('port');
const urlHostnameGet = captureUrlGetter('hostname');
const urlProtocolGet = captureUrlGetter('protocol');
const urlPathnameGet = captureUrlGetter('pathname');
const urlOriginGet = captureUrlGetter('origin');
const nativeDecodeURIComponent = decodeURIComponent;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;

function hasForbiddenRawChar(input: string): boolean {
  for (let i = 0; i < input.length; i++) {
    const c = fnCall(stringCharCodeAt, input, i);
    if (c <= 0x20 || c === 0x7f || c === 92 || c === 63 || c === 35) return true;
  }
  return false;
}

function startsWithLiteral(input: string, prefix: string): boolean {
  if (input.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (fnCall(stringCharCodeAt, input, i) !== fnCall(stringCharCodeAt, prefix, i)) return false;
  }
  return true;
}

function endsWithLiteral(input: string, suffix: string): boolean {
  const offset = input.length - suffix.length;
  if (offset < 0) return false;
  for (let i = 0; i < suffix.length; i++) {
    if (fnCall(stringCharCodeAt, input, offset + i) !== fnCall(stringCharCodeAt, suffix, i)) return false;
  }
  return true;
}

function isLowerAlnum(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 97 && c <= 122);
}

function isTokenChar(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45;
}

function isValidDnsHostname(hostname: string): boolean {
  const len = hostname.length;
  if (len === 0 || len > 253) return false;
  let labelStart = 0;
  for (let i = 0; i <= len; i++) {
    if (i === len || fnCall(stringCharCodeAt, hostname, i) === 46) {
      const labelLen = i - labelStart;
      if (labelLen < 1 || labelLen > 63) return false;
      const first = fnCall(stringCharCodeAt, hostname, labelStart);
      const last = fnCall(stringCharCodeAt, hostname, i - 1);
      if (!isLowerAlnum(first) || !isLowerAlnum(last)) return false;
      for (let j = labelStart + 1; j < i - 1; j++) {
        const c = fnCall(stringCharCodeAt, hostname, j);
        if (!isLowerAlnum(c) && c !== 45) return false;
      }
      labelStart = i + 1;
    }
  }
  return true;
}

function hasForbiddenDecodedChar(decoded: string): boolean {
  for (let i = 0; i < decoded.length; i++) {
    const c = fnCall(stringCharCodeAt, decoded, i);
    if (
      c <= 0x1f ||
      (c >= 0x7f && c <= 0x9f) ||
      c === 0x061c ||
      c === 0x200e ||
      c === 0x200f ||
      (c >= 0x202a && c <= 0x202e) ||
      (c >= 0x2066 && c <= 0x2069) ||
      c === 47 || c === 92 || c === 37 || c === 63 || c === 35
    ) return true;
  }
  return false;
}

function extractBasePath(pathname: string): string | null {
  const len = pathname.length;
  const devSuffix = '/src/main.tsx';
  if (endsWithLiteral(pathname, devSuffix)) {
    return fnCall(stringSlice, pathname, 0, len - devSuffix.length + 1);
  }
  let lastSlash = -1;
  for (let i = len - 1; i >= 0; i--) {
    if (fnCall(stringCharCodeAt, pathname, i) === 47) {
      lastSlash = i;
      break;
    }
  }
  const assetsDir = '/assets';
  if (lastSlash < assetsDir.length) return null;
  for (let i = 0; i < assetsDir.length; i++) {
    if (fnCall(stringCharCodeAt, pathname, lastSlash - assetsDir.length + i) !== fnCall(stringCharCodeAt, assetsDir, i)) {
      return null;
    }
  }
  const fileStart = lastSlash + 1;
  const prefix = 'index-';
  const ext = '.js';
  const hashStart = fileStart + prefix.length;
  const hashEnd = len - ext.length;
  if (hashEnd <= hashStart) return null;
  for (let i = 0; i < prefix.length; i++) {
    if (fnCall(stringCharCodeAt, pathname, fileStart + i) !== fnCall(stringCharCodeAt, prefix, i)) return null;
  }
  for (let i = 0; i < ext.length; i++) {
    if (fnCall(stringCharCodeAt, pathname, hashEnd + i) !== fnCall(stringCharCodeAt, ext, i)) return null;
  }
  for (let i = hashStart; i < hashEnd; i++) {
    if (!isTokenChar(fnCall(stringCharCodeAt, pathname, i))) return null;
  }
  return fnCall(stringSlice, pathname, 0, lastSlash - assetsDir.length + 1);
}

export function deriveGenericAppLink(entryModuleUrl: unknown): string | null {
  if (
    !NativeURL || !urlHrefGet || !urlUsernameGet || !urlPasswordGet || !urlPortGet ||
    !urlHostnameGet || !urlProtocolGet || !urlPathnameGet || !urlOriginGet
  ) return null;
  if (typeof entryModuleUrl !== 'string' || entryModuleUrl.length > 4096 || hasForbiddenRawChar(entryModuleUrl)) return null;
  try {
    const entry = new NativeURL(entryModuleUrl);
    const href = fnCall(urlHrefGet, entry);
    const username = fnCall(urlUsernameGet, entry);
    const password = fnCall(urlPasswordGet, entry);
    const port = fnCall(urlPortGet, entry);
    const hostname = fnCall(urlHostnameGet, entry);
    const protocol = fnCall(urlProtocolGet, entry);
    const pathname = fnCall(urlPathnameGet, entry);
    const origin = fnCall(urlOriginGet, entry);

    // Browser module URLs are already canonical. Reject normalization that could hide traversal,
    // userinfo, shorthand loopback addresses, whitespace or a different original spelling.
    if (
      href !== entryModuleUrl || username || password || port === '0' ||
      startsWithLiteral(hostname, '[::ffff:') ||
      (!startsWithLiteral(hostname, '[') && !isValidDnsHostname(hostname)) ||
      !(protocol === 'https:' || (protocol === 'http:' && (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]')))
    ) return null;

    if (pathname.length === 0 || fnCall(stringCharCodeAt, pathname, 0) !== 47) return null;
    let segStart = 1;
    for (let i = 1; i <= pathname.length; i++) {
      if (i === pathname.length || fnCall(stringCharCodeAt, pathname, i) === 47) {
        if (i === segStart) return null;
        const segment = fnCall(stringSlice, pathname, segStart, i);
        const decoded = nativeDecodeURIComponent(segment);
        // Disallow encoded delimiters, bidi controls and another decoding layer as well as actual dot segments.
        if (decoded === '.' || decoded === '..' || hasForbiddenDecodedChar(decoded)) return null;
        segStart = i + 1;
      }
    }

    const basePath = extractBasePath(pathname);
    return basePath !== null ? origin + basePath : null;
  } catch {
    return null;
  }
}
