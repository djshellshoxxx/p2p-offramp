import type { AppServices } from '../app-services.ts';
import type { TradeReviewController } from '../trade/review-controller.ts';
import type { QrTrustedContext } from './review-controller.ts';

const NativeWeakMap = WeakMap;
const arrayIsArray = Array.isArray;
const dateNow = Date.now;
const mathFloor = Math.floor;
const numberIsFinite = Number.isFinite;
const numberIsSafeInteger = Number.isSafeInteger;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectPrototype = Object.prototype;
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
}

function getTrustedMethod(target: unknown, key: string): ((...args: unknown[]) => unknown) | null {
  if (target === null || typeof target !== 'object') return null;
  let cur: object | null = target;
  for (let depth = 0; depth < 8 && cur !== null && cur !== objectPrototype; depth++) {
    const desc = objectGetOwnPropertyDescriptor(cur, key);
    if (desc !== undefined) {
      if (objectGetOwnPropertyDescriptor(desc, 'value') === undefined) return null;
      return typeof desc.value === 'function' ? (desc.value as (...args: unknown[]) => unknown) : null;
    }
    cur = objectGetPrototypeOf(cur);
  }
  return null;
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
    const existing = fnCall(weakMapGet, owners, services);
    owner = existing !== undefined ? existing : ++nextOwner;
    fnCall(weakMapSet, owners, services, owner);
    const scopeFn = getTrustedMethod(services, 'selectionScope');
    if (scopeFn !== null) {
      const scopeVal = fnCall(scopeFn, services);
      if (typeof scopeVal === 'number' || typeof scopeVal === 'string') {
        selectionScope = scopeVal;
      }
    }
  }

  let state: unknown = null;
  if (trade !== null && typeof trade === 'object') {
    const snapFn = getTrustedMethod(trade, 'getSnapshot');
    if (snapFn !== null) state = fnCall(snapFn, trade);
  }

  const registryProp = ownData(state, 'registry');
  const registry = registryProp !== null && registryProp.present ? registryProp.value : null;
  const kindProp = ownData(registry, 'kind');
  const registryKind = kindProp !== null && kindProp.present && typeof kindProp.value === 'string'
    ? kindProp.value
    : 'none';

  const now = mathFloor(dateNow() / 1000);
  let ready = false;
  let label = '';
  let trustSuffix = '';

  if (registryKind === 'ready') {
    const trustProp = ownData(registry, 'trust');
    const labelProp = ownData(registry, 'label');
    const rawLabel = labelProp !== null && labelProp.present && typeof labelProp.value === 'string' ? labelProp.value : '';
    if (trustProp !== null && trustProp.present) {
      if (trustProp.value === null) {
        ready = true;
        label = rawLabel;
      } else if (typeof trustProp.value === 'object') {
        const expProp = ownData(trustProp.value, 'expiresAt');
        const keyProp = ownData(trustProp.value, 'keyId');
        const seqProp = ownData(trustProp.value, 'sequence');
        if (
          expProp !== null && expProp.present && typeof expProp.value === 'number' && numberIsFinite(expProp.value) && expProp.value > now + 60
          && keyProp !== null && keyProp.present && typeof keyProp.value === 'string'
          && seqProp !== null && seqProp.present && typeof seqProp.value === 'number' && numberIsSafeInteger(seqProp.value)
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
    if (reviewsProp !== null && reviewsProp.present && arrayIsArray(reviewsProp.value)) {
      const reviews = reviewsProp.value;
      const seen = objectCreate(null) as Record<string, boolean>;
      let outIdx = 0;
      for (let i = 0; i < reviews.length; i++) {
        const itemProp = ownData(reviews, i);
        if (itemProp === null || !itemProp.present) continue;
        const reviewProp = ownData(itemProp.value, 'review');
        if (reviewProp === null || !reviewProp.present) continue;
        const networkProp = ownData(reviewProp.value, 'network');
        if (networkProp === null || !networkProp.present) continue;
        const chainIdProp = ownData(networkProp.value, 'chainId');
        if (chainIdProp === null || !chainIdProp.present) continue;
        const cid = chainIdProp.value;
        if (typeof cid !== 'string' && typeof cid !== 'number') continue;
        const entry = `evm:${cid}`;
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
  defData(ctx, 'chains', objectFreeze(chains));
  return objectFreeze(shieldNonThenable(ctx)) as unknown as QrTrustedContext;
}
