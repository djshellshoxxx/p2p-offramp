/**
 * Advisory check of an SPL funding source: would `fund_spl` accept this token account as `seller_token`? Pure and
 * deliberately unwired: no planner, client or facade uses it (see docs/spl-funding-source.md). The answer describes
 * one read the caller already made. The account can change before funding lands, so `ready` grants no authority;
 * the program checks the account again.
 */
import { createCoreError, createOperationId } from '../../domain/index.ts';
import type { CoreResult } from '../../schemas/index.ts';
import { SPL_PROGRAM_ID } from './address.ts';
import { isBoundSolanaTrade, type BoundSolanaTrade } from './bind.ts';
import { canonicalKey, fail, failureCode } from './codec.ts';
import { TOKEN_ACCOUNT_BYTES } from './layout.ts';
import { classifyTokenAccount, type ShallowAccount } from './payout.ts';

/** `account` is null only when the read showed that nothing exists at `address`. */
export interface SplFundingSourceRead { readonly address: string; readonly account: ShallowAccount | null }
export type SplFundingSourceBlocker =
  | 'source-absent' | 'source-not-spl-token' | 'source-uninitialized' | 'source-wrong-mint' | 'source-wrong-authority'
  | 'source-frozen' | 'source-delegated' | 'source-insufficient-balance';
/** Open owner decisions (D5 questions 2 and 4). Every answer names them; this module takes no value for either. */
export type SplFundingPolicyGap = 'mint-freeze-authority-policy' | 'client-deadline-margin';
export type SplFundingSourceAssessment =
  | { readonly kind: 'ready'; readonly source: string; readonly notAssessed: readonly SplFundingPolicyGap[] }
  | {
    readonly kind: 'blocked'; readonly source: string; readonly reason: SplFundingSourceBlocker;
    readonly notAssessed: readonly SplFundingPolicyGap[];
  };

const NOT_ASSESSED: readonly SplFundingPolicyGap[] =
  Object.freeze(['mint-freeze-authority-policy', 'client-deadline-margin'] as const);
const READ_KEYS = ['address', 'account'] as const;
const ACCOUNT_KEYS = ['owner', 'executable', 'lamports', 'dataLength', 'data'] as const;
const typedArray: object = Object.getPrototypeOf(Uint8Array.prototype);
const byteLength = Object.getOwnPropertyDescriptor(typedArray, 'byteLength')!.get!;
const typeTag = Object.getOwnPropertyDescriptor(typedArray, Symbol.toStringTag)!.get!;

/** Exactly `keys` as own enumerable data properties, each read once. Accessors are never invoked. */
function record<K extends string>(input: unknown, keys: readonly K[]): Record<K, unknown> {
  if (typeof input !== 'object' || input === null) return fail('INVALID_INPUT');
  const prototype: unknown = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) return fail('INVALID_INPUT');
  if (Reflect.ownKeys(input).length !== keys.length) return fail('INVALID_INPUT');
  const copy = Object.create(null) as Record<K, unknown>;
  for (const key of keys) {
    const field = Object.getOwnPropertyDescriptor(input, key);
    if (!field || !field.enumerable || !('value' in field)) return fail('INVALID_INPUT');
    copy[key] = field.value;
  }
  return copy;
}
function shallow(input: unknown): ShallowAccount | null {
  if (input === null) return null;
  const { owner: program, executable, lamports, dataLength, data } = record(input, ACCOUNT_KEYS);
  const owner = canonicalKey(program, 'INVALID_INPUT');
  if (typeof executable !== 'boolean' || typeof lamports !== 'number' || !Number.isSafeInteger(lamports) ||
      lamports < 0 || typeof dataLength !== 'number' || !Number.isSafeInteger(dataLength) || dataLength < 0) {
    return fail('INVALID_INPUT');
  }
  // Measured and copied through typed-array internals, so own properties cannot disguise the bytes.
  if (data !== null && (typeTag.call(data) !== 'Uint8Array' || byteLength.call(data) !== dataLength)) {
    return fail('INVALID_INPUT');
  }
  if (owner !== SPL_PROGRAM_ID || executable || dataLength !== TOKEN_ACCOUNT_BYTES) {
    return { owner, executable, lamports, dataLength, data: null };
  }
  // Token bytes the caller did not supply are missing evidence, not a finding about the account.
  if (data === null) return fail('INVALID_INPUT');
  // An account without lamports does not exist on chain; an absent source is read as null.
  if (lamports === 0) return fail();
  const copy = new Uint8Array(TOKEN_ACCOUNT_BYTES);
  copy.set(data as Uint8Array);
  return { owner, executable, lamports, dataLength, data: copy };
}

/** Fixed precedence, first match wins. Null means the source meets every restriction in fund.rs. */
function blocker(trade: BoundSolanaTrade, account: ShallowAccount | null): SplFundingSourceBlocker | null {
  const view = classifyTokenAccount(account);
  if (view.kind === 'absent') return 'source-absent';
  // A data-less System account holds lamports, not tokens; the program refuses its owner like any other.
  if (view.kind !== 'token') return 'source-not-spl-token';
  if (view.state === 'uninitialized') return 'source-uninitialized';
  if (view.mint !== trade.terms.mint) return 'source-wrong-mint';
  // Binding refuses wrapped SOL, so no real account of this mint is native: the bytes cannot be trusted.
  if (view.native) return fail();
  if (view.owner !== trade.terms.seller) return 'source-wrong-authority';
  if (view.state === 'frozen') return 'source-frozen';
  if (view.delegated) return 'source-delegated';
  return BigInt(view.amount) < BigInt(trade.terms.amountBaseUnits) ? 'source-insufficient-balance' : null;
}

/**
 * Assesses the token account in `read` for the exact bound SPL terms. `INVALID_INPUT` is a malformed call or missing
 * bytes and `INTEGRITY_FAILURE` is token bytes that cannot exist; neither says anything about the account.
 */
export function assessSplFundingSource(
  trade: BoundSolanaTrade, read: SplFundingSourceRead,
): CoreResult<SplFundingSourceAssessment> {
  try {
    if (!isBoundSolanaTrade(trade) || trade.terms.assetKind !== 'spl') return fail('INVALID_INPUT');
    const input = record(read, READ_KEYS), source = canonicalKey(input.address, 'INVALID_INPUT');
    // The same refusal as buildFundSpl: no caller may pair token bytes with one of the trade's own accounts.
    if (source === trade.escrow.address || source === trade.vault!.address || source === trade.terms.mint) {
      return fail('INVALID_INPUT');
    }
    const reason = blocker(trade, shallow(input.account));
    return { ok: true, value: Object.freeze(reason === null ? { kind: 'ready', source, notAssessed: NOT_ASSESSED }
      : { kind: 'blocked', source, reason, notAssessed: NOT_ASSESSED }) };
  } catch (error) {
    const code = failureCode(error, 'INVALID_INPUT');
    return { ok: false, error: createCoreError(code, { operationId: createOperationId(), readOnly: true }) };
  }
}
