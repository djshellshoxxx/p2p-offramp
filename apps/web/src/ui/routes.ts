import { messages } from './messages.ts';

export type Route = { readonly page: 'home' | 'offers' | 'recovery' | 'settings' | 'unknown' } |
  { readonly page: 'trade'; readonly localId: string };

const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;

const CAPTURED_ERRORS = messages.errors;
const TRADE_PREFIX = '#/trade/';

function makeDesc(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = objectCreate(null) as {
    value: unknown;
    writable: boolean;
    enumerable: boolean;
    configurable: boolean;
  };
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc as PropertyDescriptor;
}

function makePageRoute(page: 'home' | 'offers' | 'recovery' | 'settings' | 'unknown'): Route {
  const out = {} as { page: 'home' | 'offers' | 'recovery' | 'settings' | 'unknown' };
  objectDefineProperty(out, 'page', makeDesc(page, true, true, true));
  return out;
}

function makeTradeRoute(localId: string): Route {
  const out = {} as { page: 'trade'; localId: string };
  objectDefineProperty(out, 'page', makeDesc('trade', true, true, true));
  objectDefineProperty(out, 'localId', makeDesc(localId, true, true, true));
  return out;
}

function isTradeIdChar(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45;
}

function readOwnErrorMessage(key: string): string | undefined {
  if (!objectHasOwn(CAPTURED_ERRORS, key)) return undefined;
  const desc = objectGetOwnPropertyDescriptor(CAPTURED_ERRORS, key);
  if (!desc) return undefined;
  if (objectHasOwn(desc, 'get') && typeof desc.get === 'function') {
    const val = fnCall(desc.get as (this: object) => unknown, CAPTURED_ERRORS);
    return typeof val === 'string' ? val : undefined;
  }
  return objectHasOwn(desc, 'value') && typeof desc.value === 'string' ? desc.value : undefined;
}

/** Never decode arbitrary fragments or turn a route into an external action. */
export function parseRoute(hash: string): Route {
  if (typeof hash !== 'string') return makePageRoute('unknown');
  if (hash === '' || hash === '#' || hash === '#/' || hash === '#/home') return makePageRoute('home');
  if (hash === '#/offers') return makePageRoute('offers');
  if (hash === '#/recovery') return makePageRoute('recovery');
  if (hash === '#/settings') return makePageRoute('settings');
  const prefixLen = TRADE_PREFIX.length;
  const idLen = hash.length - prefixLen;
  if (idLen >= 16 && idLen <= 64) {
    let prefixMatch = true;
    for (let i = 0; i < prefixLen; i++) {
      if (fnCall(stringCharCodeAt, hash, i) !== fnCall(stringCharCodeAt, TRADE_PREFIX, i)) {
        prefixMatch = false;
        break;
      }
    }
    if (prefixMatch) {
      let validId = true;
      for (let i = prefixLen; i < hash.length; i++) {
        if (!isTradeIdChar(fnCall(stringCharCodeAt, hash, i))) {
          validId = false;
          break;
        }
      }
      if (validId) return makeTradeRoute(fnCall(stringSlice, hash, prefixLen));
    }
  }
  return makePageRoute('unknown');
}

export function isProfileId(input: string): boolean {
  if (typeof input !== 'string' || input.length !== 32) return false;
  for (let i = 0; i < 32; i++) {
    const c = fnCall(stringCharCodeAt, input, i);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

export function errorMessage(code: unknown): string {
  if (typeof code === 'string') {
    const matched = readOwnErrorMessage(code);
    if (matched !== undefined) return matched;
  }
  return readOwnErrorMessage('PROTOCOL_ERROR') ?? '';
}
