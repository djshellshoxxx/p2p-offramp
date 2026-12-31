/** Node-only entry detection shared by importable tools. No wallet, network or application imports. */
import { realpathSync } from 'node:fs';
import { types } from 'node:util';

const NativeURL = URL;
const arrayIsArray = Array.isArray;
const isProxy = types.isProxy;
const nativeDecodeURIComponent = decodeURIComponent;
const numberIsSafeInteger = Number.isSafeInteger;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;
const urlProtocolGet = Object.getOwnPropertyDescriptor(URL.prototype, 'protocol').get;
const urlHostnameGet = Object.getOwnPropertyDescriptor(URL.prototype, 'hostname').get;
const urlPathnameGet = Object.getOwnPropertyDescriptor(URL.prototype, 'pathname').get;
const urlSearchGet = Object.getOwnPropertyDescriptor(URL.prototype, 'search').get;
const urlHashGet = Object.getOwnPropertyDescriptor(URL.prototype, 'hash').get;

const MAX_EXEC_ARGV = 4096;

function isOwnEnumData(desc) {
  return desc !== undefined && objectHasOwn(desc, 'enumerable') && desc.enumerable === true &&
    objectHasOwn(desc, 'value');
}

function startsWithLiteral(value, prefix) {
  if (value.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (reflectApply(stringCharCodeAt, value, [i]) !== reflectApply(stringCharCodeAt, prefix, [i])) return false;
  }
  return true;
}

function isEvalOrPrintArg(arg) {
  if (arg === '-e' || arg === '-p' || arg === '-pe' || arg === '--eval' || arg === '--print') return true;
  return startsWithLiteral(arg, '--eval=') || startsWithLiteral(arg, '--print=');
}

function isAsciiLetter(ch) {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122);
}

function fileUrlToSafePath(source) {
  if (reflectApply(urlProtocolGet, source, []) !== 'file:') return null;
  if (reflectApply(urlSearchGet, source, []).length > 0 || reflectApply(urlHashGet, source, []).length > 0) {
    return null;
  }
  const hostname = reflectApply(urlHostnameGet, source, []);
  const pathname = reflectApply(urlPathnameGet, source, []);
  if (typeof hostname !== 'string' || typeof pathname !== 'string' || pathname.length === 0) return null;

  const isWin = process.platform === 'win32';
  for (let i = 0; i < pathname.length; i++) {
    const ch = reflectApply(stringCharCodeAt, pathname, [i]);
    if (ch === 0) return null;
    if (ch === 37 && i + 2 < pathname.length) {
      const h1 = reflectApply(stringCharCodeAt, pathname, [i + 1]);
      const h2 = reflectApply(stringCharCodeAt, pathname, [i + 2]);
      // Reject encoded slash (%2f/%2F), NUL (%00), and on Windows encoded backslash (%5c/%5C).
      if (h1 === 50 && (h2 === 70 || h2 === 102)) return null;
      if (h1 === 48 && h2 === 48) return null;
      if (isWin && h1 === 53 && (h2 === 67 || h2 === 99)) return null;
    }
  }
  const decoded = nativeDecodeURIComponent(pathname);
  for (let i = 0; i < decoded.length; i++) {
    if (reflectApply(stringCharCodeAt, decoded, [i]) === 0) return null;
  }
  if (!isWin) {
    if (hostname.length !== 0) return null;
    return decoded;
  }
  if (hostname.length !== 0) return '\\\\' + hostname + decoded;
  if (decoded.length < 3 || reflectApply(stringCharCodeAt, decoded, [0]) !== 47 ||
      !isAsciiLetter(reflectApply(stringCharCodeAt, decoded, [1])) ||
      reflectApply(stringCharCodeAt, decoded, [2]) !== 58) {
    return null;
  }
  return reflectApply(stringSlice, decoded, [1]);
}

/** Eval/print modes can put an imported module in argv[1]; that does not make it the entrypoint.
 * Ordinary script invocation can retain a symlink in argv while Node canonicalizes its module URL.
 */
export function isMain(moduleUrl) {
  if (typeof moduleUrl !== 'string' || moduleUrl.length === 0) return false;
  try {
    const execArgv = process.execArgv;
    if (!arrayIsArray(execArgv) || isProxy(execArgv)) return false;
    const execLenDesc = objectGetOwnPropertyDescriptor(execArgv, 'length');
    if (
      !execLenDesc || !objectHasOwn(execLenDesc, 'value') ||
      !numberIsSafeInteger(execLenDesc.value) || execLenDesc.value < 0 || execLenDesc.value > MAX_EXEC_ARGV
    ) {
      return false;
    }
    const execLen = execLenDesc.value;
    if (reflectOwnKeys(execArgv).length !== execLen + 1) return false;
    for (let i = 0; i < execLen; i++) {
      const desc = objectGetOwnPropertyDescriptor(execArgv, i);
      if (!isOwnEnumData(desc) || typeof desc.value !== 'string') return false;
      if (isEvalOrPrintArg(desc.value)) return false;
    }
    const argv = process.argv;
    if (!arrayIsArray(argv) || isProxy(argv)) return false;
    const entryDesc = objectGetOwnPropertyDescriptor(argv, 1);
    if (!isOwnEnumData(entryDesc) || typeof entryDesc.value !== 'string' || entryDesc.value.length === 0) {
      return false;
    }
    const source = new NativeURL(moduleUrl);
    // Distinct preload module identities must not impersonate the plain file entry.
    // Literal filename '?' and '#' remain percent-encoded in the pathname.
    const modulePath = fileUrlToSafePath(source);
    if (modulePath === null) return false;
    return realpathSync(entryDesc.value) === realpathSync(modulePath);
  } catch { return false; }
}
