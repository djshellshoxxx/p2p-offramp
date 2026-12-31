import { DOMAIN_TYPE, TRADE_TERMS_TYPE, type EvmDomainInput, type EvmTermsInput } from '../../../../packages/wallet/localnet.ts';
import type { EvmPreparedRequest } from '../../../../packages/domain/localnet.ts';
import type { LocalnetWalletRequest } from './protocol.ts';

const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const NativeBigInt = BigInt;
const NativeError = Error;
const bigIntToString = BigInt.prototype.toString;
const jsonStringify = JSON.stringify;
const arrayIsArray = Array.isArray;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;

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

function definePlain(target: object, key: string | number, value: unknown): void {
  objectDefineProperty(target, key, makeDesc(value, true, true, true));
}

function invalidInput(): never {
  const err = new NativeError('Invalid EVM trade terms.');
  objectDefineProperty(err, 'code', makeDesc('INVALID_INPUT', false, true, false));
  throw err;
}

interface TypedMember {
  readonly name: string;
  readonly type: string;
}

function parseMembers(typeDef: string): readonly TypedMember[] {
  const len = typeDef.length;
  let open = -1;
  for (let i = 0; i < len; i++) {
    if (fnCall(stringCharCodeAt, typeDef, i) === 40) {
      open = i;
      break;
    }
  }
  if (open < 0 || fnCall(stringCharCodeAt, typeDef, len - 1) !== 41) invalidInput();
  const out: TypedMember[] = [];
  let start = open + 1;
  const end = len - 1;
  while (start < end) {
    let comma = end;
    for (let i = start; i < end; i++) {
      if (fnCall(stringCharCodeAt, typeDef, i) === 44) {
        comma = i;
        break;
      }
    }
    let space = -1;
    for (let i = start; i < comma; i++) {
      if (fnCall(stringCharCodeAt, typeDef, i) === 32) {
        space = i;
        break;
      }
    }
    if (space <= start || space + 1 >= comma) invalidInput();
    const kind = fnCall(stringSlice, typeDef, start, space);
    const name = fnCall(stringSlice, typeDef, space + 1, comma);
    const entry = objectCreate(null) as { name: string; type: string };
    entry.name = name;
    entry.type = kind;
    objectDefineProperty(out, out.length, makeDesc(objectFreeze(entry), false, true, false));
    start = comma + 1;
  }
  return objectFreeze(out);
}

const DOMAIN_MEMBERS = parseMembers(DOMAIN_TYPE);
const TRADE_TERMS_MEMBERS = parseMembers(TRADE_TERMS_TYPE);

const DOMAIN_FIELDS = objectFreeze(['chainId', 'verifyingContract'] as const);
const TERMS_FIELDS = objectFreeze([
  'acceptBeforeSeconds',
  'amountBaseUnits',
  'asset',
  'assetKind',
  'buyer',
  'capabilitiesHash',
  'deploymentId',
  'escrowExpirySeconds',
  'networkId',
  'orderId',
  'privateAgreementHash',
  'revision',
  'seller',
  'sellerNonce',
] as const);

function indexOfKey(keys: readonly string[], target: string): number {
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] === target) return i;
  }
  return -1;
}

function exactDataObject(input: unknown, fields: readonly string[]): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || arrayIsArray(input)) invalidInput();
    const proto = objectGetPrototypeOf(input);
    if (proto !== objectPrototype && proto !== null) invalidInput();
    const ownKeys = reflectOwnKeys(input);
    if (ownKeys.length !== fields.length) invalidInput();
    for (let i = 0; i < ownKeys.length; i++) {
      const k = ownKeys[i];
      if (typeof k !== 'string' || indexOfKey(fields, k) < 0) invalidInput();
    }
    const copy = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i]!;
      const desc = objectGetOwnPropertyDescriptor(input, field);
      if (!desc || !desc.enumerable || !objectHasOwn(desc, 'value')) invalidInput();
      copy[field] = desc.value;
    }
    return copy;
  } catch {
    invalidInput();
  }
}

function ownData(input: unknown, key: string): unknown {
  if (typeof input !== 'object' || input === null) invalidInput();
  try {
    const desc = objectGetOwnPropertyDescriptor(input, key);
    if (!desc || !objectHasOwn(desc, 'value')) invalidInput();
    return desc.value;
  } catch {
    invalidInput();
  }
}

function requireString(input: unknown, allowEmpty = true): string {
  if (typeof input !== 'string' || (!allowEmpty && input.length === 0)) invalidInput();
  return input;
}

function canonicalDecimalToHex(input: unknown): string {
  if (typeof input !== 'string') invalidInput();
  const len = input.length;
  if (len < 1 || len > 78) invalidInput();
  const first = fnCall(stringCharCodeAt, input, 0);
  if (len === 1) {
    if (first < 48 || first > 57) invalidInput();
  } else {
    if (first < 49 || first > 57) invalidInput();
    for (let i = 1; i < len; i++) {
      const code = fnCall(stringCharCodeAt, input, i);
      if (code < 48 || code > 57) invalidInput();
    }
  }
  return '0x' + fnCall(bigIntToString, NativeBigInt(input), 16);
}

function cloneMembersForJson(list: readonly TypedMember[]): unknown[] {
  const arr: unknown[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i]!;
    const obj = objectCreate(null) as Record<string, string>;
    obj.name = item.name;
    obj.type = item.type;
    objectDefineProperty(arr, i, makeDesc(obj, true, true, true));
  }
  objectDefineProperty(arr, 'toJSON', makeDesc(undefined, false, false, false));
  return arr;
}

/** Presentation/bridge expectation only. The canonical adapter independently reconstructs and verifies this payload. */
export function reviewedTermsRequest(
  account: string,
  inputDomain: EvmDomainInput,
  inputTerms: EvmTermsInput,
): LocalnetWalletRequest {
  const accountStr = requireString(account, false);
  const domain = exactDataObject(inputDomain, DOMAIN_FIELDS);
  const terms = exactDataObject(inputTerms, TERMS_FIELDS);

  const assetKind = terms.assetKind;
  if (assetKind !== 'native' && assetKind !== 'erc20') invalidInput();

  const typesObj = objectCreate(null) as Record<string, unknown>;
  typesObj.EIP712Domain = cloneMembersForJson(DOMAIN_MEMBERS);
  typesObj.TradeTerms = cloneMembersForJson(TRADE_TERMS_MEMBERS);

  const domainObj = objectCreate(null) as Record<string, unknown>;
  domainObj.name = 'P2POfframp';
  domainObj.version = '1';
  domainObj.chainId = requireString(domain.chainId, false);
  domainObj.verifyingContract = requireString(domain.verifyingContract, false);

  const messageObj = objectCreate(null) as Record<string, unknown>;
  messageObj.acceptBeforeSeconds = requireString(terms.acceptBeforeSeconds, false);
  messageObj.amountBaseUnits = requireString(terms.amountBaseUnits, false);
  messageObj.asset = requireString(terms.asset, false);
  messageObj.assetKind = assetKind === 'native' ? 0 : 1;
  messageObj.buyer = requireString(terms.buyer, false);
  messageObj.capabilitiesHash = '0x' + requireString(terms.capabilitiesHash, false);
  messageObj.deploymentId = requireString(terms.deploymentId, false);
  messageObj.escrowExpirySeconds = requireString(terms.escrowExpirySeconds, false);
  messageObj.networkId = requireString(terms.networkId, false);
  messageObj.orderId = '0x' + requireString(terms.orderId, false);
  messageObj.privateAgreementHash = '0x' + requireString(terms.privateAgreementHash, false);
  messageObj.revision = requireString(terms.revision, false);
  messageObj.seller = requireString(terms.seller, false);
  messageObj.sellerNonce = '0x' + requireString(terms.sellerNonce, false);
  messageObj.v = 1;
  messageObj.mode = 0;

  const payload = objectCreate(null) as Record<string, unknown>;
  payload.types = typesObj;
  payload.primaryType = 'TradeTerms';
  payload.domain = domainObj;
  payload.message = messageObj;

  const typedData = jsonStringify(payload);
  const params: unknown[] = [];
  definePlain(params, 0, accountStr);
  definePlain(params, 1, typedData);
  const out = {} as { method: 'eth_signTypedData_v4'; params: readonly unknown[] };
  definePlain(out, 'method', 'eth_signTypedData_v4');
  definePlain(out, 'params', params);
  return out;
}

export function reviewedTransactionRequest(request: EvmPreparedRequest): LocalnetWalletRequest {
  try {
    if (typeof request !== 'object' || request === null || arrayIsArray(request)) invalidInput();
  } catch {
    invalidInput();
  }
  const from = requireString(ownData(request, 'from'), false);
  const to = requireString(ownData(request, 'to'), false);
  const data = requireString(ownData(request, 'data'), false);
  const value = canonicalDecimalToHex(ownData(request, 'value'));
  const nonce = canonicalDecimalToHex(ownData(request, 'nonce'));
  const chainId = canonicalDecimalToHex(ownData(request, 'chainId'));

  const tx = {} as Record<string, string>;
  definePlain(tx, 'from', from);
  definePlain(tx, 'to', to);
  definePlain(tx, 'data', data);
  definePlain(tx, 'value', value);
  definePlain(tx, 'nonce', nonce);
  definePlain(tx, 'chainId', chainId);

  const params: unknown[] = [];
  definePlain(params, 0, tx);
  const out = {} as { method: 'eth_sendTransaction'; params: readonly unknown[] };
  definePlain(out, 'method', 'eth_sendTransaction');
  definePlain(out, 'params', params);
  return out;
}
