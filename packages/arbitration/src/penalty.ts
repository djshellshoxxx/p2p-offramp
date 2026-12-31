/** Objective nonreveal arithmetic only. No native liability, penalty execution or guilt finding is created. */
import type { DiagnosticOnly, ReferenceError, ReferenceResult } from './shared.ts';

const MAX_U256 = (1n << 256n) - 1n;
const OBJ_PROTO = Object.prototype;
const objCreate = Object.create;
const objDefineProperty = Object.defineProperty;
const objFreeze = Object.freeze;
const objGetOwnPropDesc = Object.getOwnPropertyDescriptor;
const objGetPrototypeOf = Object.getPrototypeOf;
const objHasOwn = Object.hasOwn;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;

const REQUIRED_KEYS = objFreeze([
  'reservedBond',
  'reservedRemaining',
  'seated',
  'accepted',
  'enteredCommit',
  'validTimelyReveal',
  'roundClosed',
] as const);

const REQUIRED_KEY_LOOKUP = (() => {
  const table = objCreate(null) as Record<string, true>;
  for (let i = 0; i < REQUIRED_KEYS.length; i++) {
    table[REQUIRED_KEYS[i]!] = true;
  }
  return objFreeze(table);
})();

export interface NonRevealPenalty {
  readonly basis: 'accepted-no-reveal';
  readonly deduction: bigint;
  readonly creditedToFeePayer: bigint;
  readonly residualBond: bigint;
  readonly applied: false;
}

function defineReadonlyData(target: object, key: string, value: unknown): void {
  const desc = objCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = false;
  desc.configurable = false;
  objDefineProperty(target, key, desc);
}

function makeFailure(code: ReferenceError): ReferenceResult<Readonly<NonRevealPenalty & DiagnosticOnly>> {
  const error = objCreate(OBJ_PROTO) as { readonly code: ReferenceError };
  defineReadonlyData(error, 'code', code);
  objFreeze(error);

  const out = objCreate(OBJ_PROTO) as ReferenceResult<Readonly<NonRevealPenalty & DiagnosticOnly>>;
  defineReadonlyData(out, 'ok', false);
  defineReadonlyData(out, 'error', error);
  return objFreeze(out);
}

function makeSuccess(value: Readonly<NonRevealPenalty & DiagnosticOnly>): ReferenceResult<Readonly<NonRevealPenalty & DiagnosticOnly>> {
  const out = objCreate(OBJ_PROTO) as ReferenceResult<Readonly<NonRevealPenalty & DiagnosticOnly>>;
  defineReadonlyData(out, 'ok', true);
  defineReadonlyData(out, 'value', value);
  return objFreeze(out);
}

function readExactRecord(input: unknown): Record<string, unknown> | null {
  if (typeof input !== 'object' || input === null) return null;
  try {
    if (arrayIsArray(input)) return null;
    const proto = objGetPrototypeOf(input);
    if (proto !== OBJ_PROTO && proto !== null) return null;
    const keys = reflectOwnKeys(input);
    if (keys.length !== REQUIRED_KEYS.length) return null;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (typeof k !== 'string' || !objHasOwn(REQUIRED_KEY_LOOKUP, k)) return null;
    }
    const out = objCreate(null) as Record<string, unknown>;
    for (let i = 0; i < REQUIRED_KEYS.length; i++) {
      const key = REQUIRED_KEYS[i]!;
      const desc = objGetOwnPropDesc(input, key);
      if (!desc || !objHasOwn(desc, 'value')) return null;
      const enumDesc = objGetOwnPropDesc(desc, 'enumerable');
      if (!enumDesc || !objHasOwn(enumDesc, 'value') || enumDesc.value !== true) return null;
      const valDesc = objGetOwnPropDesc(desc, 'value');
      if (!valDesc || !objHasOwn(valDesc, 'value')) return null;
      out[key] = valDesc.value;
    }
    return out;
  } catch {
    return null;
  }
}

function parseUint(input: unknown): { readonly ok: true; readonly value: bigint } | { readonly ok: false; readonly code: ReferenceError } {
  if (typeof input !== 'bigint') {
    const err = objCreate(null) as { ok: false; code: ReferenceError };
    err.ok = false;
    err.code = 'INVALID_INPUT';
    return err;
  }
  if (input < 0n || input > MAX_U256) {
    const err = objCreate(null) as { ok: false; code: ReferenceError };
    err.ok = false;
    err.code = 'OVERFLOW';
    return err;
  }
  const ok = objCreate(null) as { ok: true; value: bigint };
  ok.ok = true;
  ok.value = input;
  return ok;
}

export function calculateNonRevealPenalty(input: unknown): ReferenceResult<Readonly<NonRevealPenalty & DiagnosticOnly>> {
  const raw = readExactRecord(input);
  if (raw === null) return makeFailure('INVALID_INPUT');

  const bondParsed = parseUint(raw.reservedBond);
  if (!bondParsed.ok) return makeFailure(bondParsed.code);
  const remainingParsed = parseUint(raw.reservedRemaining);
  if (!remainingParsed.ok) return makeFailure(remainingParsed.code);

  const seated = raw.seated;
  const accepted = raw.accepted;
  const entered = raw.enteredCommit;
  const revealed = raw.validTimelyReveal;
  const closed = raw.roundClosed;
  if (
    typeof seated !== 'boolean' ||
    typeof accepted !== 'boolean' ||
    typeof entered !== 'boolean' ||
    typeof revealed !== 'boolean' ||
    typeof closed !== 'boolean'
  ) {
    return makeFailure('INVALID_INPUT');
  }

  if (!closed) return makeFailure('ROUND_NOT_CLOSED');
  const bond = bondParsed.value;
  const remaining = remainingParsed.value;
  if (remaining > bond || (seated && !accepted)) return makeFailure('RESERVATION_INCONSISTENT');

  const nominal = bond / 10n;
  const deduction = seated && accepted && entered && !revealed ? (nominal < remaining ? nominal : remaining) : 0n;
  const residualBond = remaining - deduction;

  const diag = objCreate(OBJ_PROTO) as Readonly<NonRevealPenalty & DiagnosticOnly>;
  defineReadonlyData(diag, 'basis', 'accepted-no-reveal');
  defineReadonlyData(diag, 'deduction', deduction);
  defineReadonlyData(diag, 'creditedToFeePayer', deduction);
  defineReadonlyData(diag, 'residualBond', residualBond);
  defineReadonlyData(diag, 'applied', false);
  defineReadonlyData(diag, 'diagnosticOnly', true);
  defineReadonlyData(diag, 'economicAuthority', false);
  objFreeze(diag);

  return makeSuccess(diag);
}
