/** Fixed local guidance metadata. No imported mapping grants UI or economic authority. */
import { sourceCatalog } from './locale/en.ts';

export interface TooltipEntry {
  readonly controlId: string; readonly messageKey: string; readonly severity: 'information' | 'warning' | 'critical';
  readonly helpLink: string; readonly interactionTests: readonly string[];
}

const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const NativeError = Error;
const arrayIsArray = Array.isArray;
const arrayPrototype = Array.prototype;
const isSafeInteger = Number.isSafeInteger;
const numberToString = Number.prototype.toString;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;
const objectPrototype = Object.prototype;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;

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

function defineFrozen(target: object, key: string | number, value: unknown): void {
  objectDefineProperty(target, key, makeDesc(value, false, true, false));
}

const entryKeys = objectFreeze(['controlId', 'helpLink', 'interactionTests', 'messageKey', 'severity'] as const);
const interactions = objectFreeze(['hover', 'focus', 'tap', 'escape', 'blur'] as const);

const VALID_STATIC_KEYS: Record<string, true> = (() => {
  const allowed = objectCreate(null) as Record<string, true>;
  const catalogKeys = objectKeys(sourceCatalog);
  for (let i = 0; i < catalogKeys.length; i++) {
    const key = catalogKeys[i]!;
    const entry = sourceCatalog[key];
    if (entry && objectKeys(entry.variables).length === 0) {
      allowed[key] = true;
    }
  }
  return objectFreeze(allowed);
})();

const bad = (): never => { throw new NativeError('Invalid local help registry.'); };

function isValidControlId(input: unknown): input is string {
  if (typeof input !== 'string' || input.length < 1 || input.length > 64) return false;
  const first = fnCall(stringCharCodeAt, input, 0);
  if (first < 97 || first > 122) return false;
  for (let i = 1; i < input.length; i++) {
    const c = fnCall(stringCharCodeAt, input, i);
    if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45)) return false;
  }
  return true;
}

function list(input: unknown, maximum: number): readonly unknown[] {
  if (!arrayIsArray(input) || objectGetPrototypeOf(input) !== arrayPrototype) return bad();
  const sizeDesc = objectGetOwnPropertyDescriptor(input, 'length');
  const size = sizeDesc && objectHasOwn(sizeDesc, 'value') ? sizeDesc.value : undefined;
  if (typeof size !== 'number' || !isSafeInteger(size) || size < 0 || size > maximum || reflectOwnKeys(input).length !== size + 1) return bad();
  const copy: unknown[] = [];
  for (let index = 0; index < size; index++) {
    const d = objectGetOwnPropertyDescriptor(input, fnCall(numberToString, index));
    if (!d || !d.enumerable || !objectHasOwn(d, 'value')) return bad();
    objectDefineProperty(copy, index, makeDesc(d.value, true, true, true));
  }
  return copy;
}

function sameInteractions(input: unknown): boolean {
  const values = list(input, interactions.length);
  if (values.length !== interactions.length) return false;
  for (let i = 0; i < interactions.length; i++) {
    if (values[i] !== interactions[i]) return false;
  }
  return true;
}

export function createTooltipRegistry(input: readonly TooltipEntry[]): Readonly<{ get(id: string): Readonly<TooltipEntry> | undefined; readonly size: number }> {
  try {
    const items = list(input, 64);
    const entries = objectCreate(null) as Record<string, Readonly<TooltipEntry>>;
    let count = 0;
    for (let i = 0; i < items.length; i++) {
      const entry = items[i];
      if (!entry || typeof entry !== 'object' || objectGetPrototypeOf(entry) !== objectPrototype || reflectOwnKeys(entry).length !== entryKeys.length) {
        return bad();
      }
      const copy = objectCreate(null) as Record<string, unknown>;
      for (let j = 0; j < entryKeys.length; j++) {
        const key = entryKeys[j]!;
        const d = objectGetOwnPropertyDescriptor(entry, key);
        if (!d || !d.enumerable || !objectHasOwn(d, 'value')) return bad();
        copy[key] = d.value;
      }
      const controlId = copy.controlId;
      const messageKey = copy.messageKey;
      const severity = copy.severity;
      const helpLink = copy.helpLink;
      if (
        !isValidControlId(controlId) ||
        objectHasOwn(entries, controlId) ||
        typeof messageKey !== 'string' ||
        !objectHasOwn(VALID_STATIC_KEYS, messageKey) ||
        (severity !== 'information' && severity !== 'warning' && severity !== 'critical') ||
        helpLink !== '#' + controlId + '-help' ||
        !sameInteractions(copy.interactionTests)
      ) return bad();

      const frozenEntry = {} as Record<string, unknown>;
      defineFrozen(frozenEntry, 'controlId', controlId);
      defineFrozen(frozenEntry, 'messageKey', messageKey);
      defineFrozen(frozenEntry, 'severity', severity);
      defineFrozen(frozenEntry, 'helpLink', helpLink);
      defineFrozen(frozenEntry, 'interactionTests', interactions);
      entries[controlId] = objectFreeze(frozenEntry) as unknown as Readonly<TooltipEntry>;
      count++;
    }
    const registry = {} as { get(id: string): Readonly<TooltipEntry> | undefined; readonly size: number };
    defineFrozen(registry, 'get', (id: string) => (typeof id === 'string' && objectHasOwn(entries, id) ? entries[id] : undefined));
    defineFrozen(registry, 'size', count);
    return objectFreeze(registry);
  } catch {
    return bad();
  }
}

const mapping = [
  ['unlock-profile', 'help.profile'], ['unlock-passphrase', 'help.unlock'], ['export-profile', 'help.profile'],
  ['create-passphrase', 'help.create'], ['restore-file', 'help.file'], ['restore-passphrase', 'help.restore'],
  ['verification-file', 'help.file'], ['export-consent', 'help.export'], ['create-consent', 'help.createConsent'], ['restore-consent', 'help.restoreConsent'],
] as const;

export const TooltipRegistry = createTooltipRegistry(
  mapping.map(([controlId, messageKey]) => ({
    controlId,
    messageKey,
    severity: controlId.endsWith('-consent') ? 'critical' : 'warning',
    helpLink: `#${controlId}-help`,
    interactionTests: interactions,
  })),
);
