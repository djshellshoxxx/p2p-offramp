import type { AppServices } from '../app-services.ts';
import type { TradeReviewController } from '../trade/review-controller.ts';
import type { QrTrustedContext } from './review-controller.ts';

const MAX_REVIEWS_SCAN = 1024;
const MAX_TRUSTED_CHAINS = 64;
const MAX_CHAIN_ID_DIGITS = 20;

const NativeWeakMap = WeakMap;
const arrayIsArray = Array.isArray;
const dateNow = Date.now;
const mathFloor = Math.floor;
const numberIsSafeInteger = Number.isSafeInteger;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectPrototype = Object.prototype;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringIndexOf = String.prototype.indexOf;
const weakMapGet = NativeWeakMap.prototype.get;
const weakMapSet = NativeWeakMap.prototype.set;
const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends readonly unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;

const owners = new NativeWeakMap<object, number>();
let nextOwner = 0;

function makeDesc(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc;
}

function defData<T extends object>(target: T, key: string | number, value: unknown): T {
  objectDefineProperty(target, key, makeDesc(value, true, true, true));
  return target;
}

function shieldNonThenable<T extends object>(target: T): T {
  objectDefineProperty(target, 'then', makeDesc(undefined, false, false, false));
  return target;
}

function ownData(obj: unknown, key: string | number): { readonly present: boolean; readonly value: unknown } | null {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return null;
  try {
    const desc = objectGetOwnPropertyDescriptor(obj, key);
    if (desc === undefined) return { __proto__: null, present: false, value: undefined } as unknown as {
      readonly present: boolean;
      readonly value: unknown;
    };
    if (objectGetOwnPropertyDescriptor(desc, 'value') === undefined) return null;
    return { __proto__: null, present: true, value: desc.value } as unknown as {
      readonly present: boolean;
      readonly value: unknown;
    };
  } catch {
    return null;
  }
}

function getTrustedMethod(target: unknown, key: string): ((...args: unknown[]) => unknown) | null {
  if (target === null || typeof target !== 'object') return null;
  try {
    let cur: object | null = target;
    for (let depth = 0; depth < 8 && cur !== null && cur !== objectPrototype; depth++) {
      const desc = objectGetOwnPropertyDescriptor(cur, key);
      if (desc !== undefined) {
        if (objectGetOwnPropertyDescriptor(desc, 'value') === undefined) return null;
        return typeof desc.value === 'function' ? (desc.value as (...args: unknown[]) => unknown) : null;
      }
      cur = objectGetPrototypeOf(cur);
    }
  } catch {
    return null;
  }
  return null;
}

function isColonFreeString(value: unknown): value is string {
  return typeof value === 'string' && fnCall(stringIndexOf, value, ':') === -1;
}

function normalizeCanonicalChainId(value: unknown): string | null {
  if (typeof value === 'number') {
    if (!numberIsSafeInteger(value) || value < 1) return null;
    return `${value}`;
  }
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_CHAIN_ID_DIGITS) return null;
  const first = fnCall(stringCharCodeAt, value, 0);
  if (first < 49 || first > 57) return null; // '1'..'9'
  for (let i = 1; i < value.length; i++) {
    const c = fnCall(stringCharCodeAt, value, i);
    if (c < 48 || c > 57) return null; // '0'..'9'
  }
  return value;
}

function sortStringsAsc(values: string[]): string[] {
  for (let i = 1; i < values.length; i++) {
    const cur = values[i]!;
    let j = i - 1;
    while (j >= 0 && values[j]! > cur) {
      defData(values, j + 1, values[j]!);
      j--;
    }
    defData(values, j + 1, cur);
  }
  return values;
}

/** Read only the current application owner and registry-reviewed terms; a scanned chain never changes this list. */
export function trustedQrContext(services: AppServices | null, trade: TradeReviewController | null): QrTrustedContext {
  let owner = 0;
  let selectionScope: string | number = 0;
  if (services !== null && typeof services === 'object') {
    try {
      const existing = fnCall(weakMapGet, owners, services);
      owner = existing !== undefined ? existing : ++nextOwner;
      fnCall(weakMapSet, owners, services, owner);
    } catch {
      owner = 0;
    }
    const scopeFn = getTrustedMethod(services, 'selectionScope');
    if (scopeFn !== null) {
      try {
        const scopeVal = fnCall(scopeFn, services);
        if (
          (typeof scopeVal === 'number' && numberIsSafeInteger(scopeVal))
          || (typeof scopeVal === 'string' && fnCall(stringIndexOf, scopeVal, ':') === -1)
        ) {
          selectionScope = scopeVal;
        }
      } catch {
        selectionScope = 0;
      }
    }
  }

  let state: unknown = null;
  if (trade !== null && typeof trade === 'object') {
    const snapFn = getTrustedMethod(trade, 'getSnapshot');
    if (snapFn !== null) {
      try {
        state = fnCall(snapFn, trade);
      } catch {
        state = null;
      }
    }
  }

  const registryProp = ownData(state, 'registry');
  const registry = registryProp !== null && registryProp.present ? registryProp.value : null;
  const kindProp = ownData(registry, 'kind');
  const registryKind = kindProp !== null && kindProp.present && isColonFreeString(kindProp.value)
    ? kindProp.value
    : 'none';

  const now = mathFloor(dateNow() / 1000);
  let ready = false;
  let label = '';
  let trustSuffix = '';

  if (registryKind === 'ready') {
    const trustProp = ownData(registry, 'trust');
    const labelProp = ownData(registry, 'label');
    const validLabel = labelProp !== null && labelProp.present && isColonFreeString(labelProp.value);
    const rawLabel = validLabel ? (labelProp.value as string) : '';
    if (validLabel && trustProp !== null && trustProp.present) {
      if (trustProp.value === null) {
        ready = true;
        label = rawLabel;
      } else if (typeof trustProp.value === 'object') {
        const expProp = ownData(trustProp.value, 'expiresAt');
        const keyProp = ownData(trustProp.value, 'keyId');
        const seqProp = ownData(trustProp.value, 'sequence');
        if (
          expProp !== null && expProp.present && typeof expProp.value === 'number' && numberIsSafeInteger(expProp.value) && expProp.value > now + 60
          && keyProp !== null && keyProp.present && isColonFreeString(keyProp.value)
          && seqProp !== null && seqProp.present && typeof seqProp.value === 'number' && numberIsSafeInteger(seqProp.value) && seqProp.value >= 0
        ) {
          ready = true;
          label = rawLabel;
          trustSuffix = `${keyProp.value}:${seqProp.value}:${expProp.value}`;
        }
      }
    }
  }

  const chains: string[] = [];
  if (ready) {
    const reviewsProp = ownData(state, 'reviews');
    let isReviewsArray = false;
    let reviewsLength = 0;
    if (reviewsProp !== null && reviewsProp.present) {
      try {
        if (arrayIsArray(reviewsProp.value)) {
          const len = reviewsProp.value.length;
          if (typeof len === 'number' && len >= 0) {
            isReviewsArray = true;
            reviewsLength = len;
          }
        }
      } catch {
        isReviewsArray = false;
      }
    }
    if (isReviewsArray) {
      const reviews = reviewsProp!.value as unknown[];
      const seen = objectCreate(null) as Record<string, boolean>;
      let outIdx = 0;
      const limit = reviewsLength < MAX_REVIEWS_SCAN ? reviewsLength : MAX_REVIEWS_SCAN;
      for (let i = 0; i < limit && outIdx < MAX_TRUSTED_CHAINS; i++) {
        const itemProp = ownData(reviews, i);
        if (itemProp === null || !itemProp.present) continue;
        const reviewProp = ownData(itemProp.value, 'review');
        if (reviewProp === null || !reviewProp.present) continue;
        const networkProp = ownData(reviewProp.value, 'network');
        if (networkProp === null || !networkProp.present) continue;
        const chainIdProp = ownData(networkProp.value, 'chainId');
        if (chainIdProp === null || !chainIdProp.present) continue;
        const canonicalId = normalizeCanonicalChainId(chainIdProp.value);
        if (canonicalId === null) continue;
        const entry = `evm:${canonicalId}`;
        if (seen[entry] !== true) {
          seen[entry] = true;
          defData(chains, outIdx++, entry);
        }
      }
      sortStringsAsc(chains);
    }
  }

  const ctx = {};
  defData(ctx, 'scope', `${owner}:${selectionScope}:${registryKind}:${ready ? label : ''}:${ready ? trustSuffix : ''}`);
  defData(ctx, 'chains', objectFreeze(shieldNonThenable(chains)));
  return objectFreeze(shieldNonThenable(ctx)) as unknown as QrTrustedContext;
}
