/** Node-only entry detection shared by importable tools. No wallet, network or application imports. */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const NativeURL = URL;
const arrayIsArray = Array.isArray;
const numberIsSafeInteger = Number.isSafeInteger;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const reflectApply = Reflect.apply;
const stringCharCodeAt = String.prototype.charCodeAt;
const urlProtocolGet = Object.getOwnPropertyDescriptor(URL.prototype, 'protocol').get;
const urlSearchGet = Object.getOwnPropertyDescriptor(URL.prototype, 'search').get;
const urlHashGet = Object.getOwnPropertyDescriptor(URL.prototype, 'hash').get;

function ownStringAt(arr, index) {
  const desc = objectGetOwnPropertyDescriptor(arr, index);
  return desc !== undefined && objectHasOwn(desc, 'value') && typeof desc.value === 'string' ? desc.value : undefined;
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

/** Eval/print modes can put an imported module in argv[1]; that does not make it the entrypoint.
 * Ordinary script invocation can retain a symlink in argv while Node canonicalizes its module URL.
 */
export function isMain(moduleUrl) {
  if (typeof moduleUrl !== 'string' || moduleUrl.length === 0) return false;
  try {
    const execArgv = process.execArgv;
    if (!arrayIsArray(execArgv)) return false;
    const execLenDesc = objectGetOwnPropertyDescriptor(execArgv, 'length');
    if (!execLenDesc || !objectHasOwn(execLenDesc, 'value') || !numberIsSafeInteger(execLenDesc.value) || execLenDesc.value < 0) {
      return false;
    }
    for (let i = 0; i < execLenDesc.value; i++) {
      const arg = ownStringAt(execArgv, i);
      if (arg !== undefined && isEvalOrPrintArg(arg)) return false;
    }
    const argv = process.argv;
    if (!arrayIsArray(argv)) return false;
    const entryArg = ownStringAt(argv, 1);
    if (entryArg === undefined || entryArg.length === 0) return false;
    const source = new NativeURL(moduleUrl);
    if (reflectApply(urlProtocolGet, source, []) !== 'file:') return false;
    // Distinct preload module identities must not impersonate the plain file entry.
    // Literal filename '?' and '#' remain percent-encoded in the pathname.
    if (reflectApply(urlSearchGet, source, []).length > 0 || reflectApply(urlHashGet, source, []).length > 0) {
      return false;
    }
    return realpathSync(entryArg) === realpathSync(fileURLToPath(source));
  } catch { return false; }
}
