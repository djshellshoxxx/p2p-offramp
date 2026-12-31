import { messageGroup, mergeMessageViews } from './locale/runtime.ts';

type Hyphen<K extends string> = K extends `${infer A}_${infer B}` ? `${A}-${Hyphen<B>}` : K;
type ProtocolKeyView<T extends Readonly<Record<string, string>>> = { readonly [K in keyof T as K extends string ? Hyphen<K> : never]: string };

const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;

function toHyphenKey(key: string): string {
  let out = '';
  let start = 0;
  for (let i = 0; i < key.length; i++) {
    if (fnCall(stringCharCodeAt, key, i) === 95) {
      out += fnCall(stringSlice, key, start, i) + '-';
      start = i + 1;
    }
  }
  return out + fnCall(stringSlice, key, start);
}

/** Catalog keys use underscores; protocol display keys stay unchanged and are never locale-parsed. */
function protocolKeys<T extends Readonly<Record<string, string>>>(group: T): ProtocolKeyView<T> {
  const out = {} as Record<string, string>;
  const keys = objectKeys(group);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const hyphenKey = toHyphenKey(key);
    const desc = objectCreate(null) as { enumerable: boolean; configurable: boolean; get: () => string };
    desc.enumerable = true;
    desc.configurable = false;
    desc.get = () => {
      const own = objectGetOwnPropertyDescriptor(group, key);
      if (own && objectHasOwn(own, 'get') && typeof own.get === 'function') {
        return fnCall(own.get as (this: object) => string, group);
      }
      return own && objectHasOwn(own, 'value') ? (own.value as string) : '';
    };
    objectDefineProperty(out, hyphenKey, desc as PropertyDescriptor);
  }
  return objectFreeze(out) as ProtocolKeyView<T>;
}

export const qrMessages = mergeMessageViews(messageGroup('qr'), {
  types: protocolKeys(messageGroup('qrTypes')),
  fields: protocolKeys(messageGroup('qrFields')),
  warnings: protocolKeys(messageGroup('qrWarnings')),
  errors: messageGroup('qrErrors'),
});
