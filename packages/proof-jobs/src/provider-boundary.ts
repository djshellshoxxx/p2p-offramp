import type { CoreResult } from '../../schemas/index.ts';
import { failed } from './data.ts';

const NativeNumber = Number;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const reflectApply = Reflect.apply;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;
const HEX_DIGITS = '0123456789abcdef';
const EMPTY_PROVIDERS: readonly never[] = objectFreeze([]);

let fallbackSeq = 0n;
function fallbackCorrelationId(): string {
  fallbackSeq = (fallbackSeq + 1n) & 0xffffffffffffffffn;
  let hex = '0000000000000000';
  for (let shift = 60n; shift >= 0n; shift -= 4n) {
    const nibble = NativeNumber((fallbackSeq >> shift) & 0xfn);
    hex += reflectApply(stringSlice, HEX_DIGITS, [nibble, nibble + 1]) as string;
  }
  return hex;
}

function isHex32(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 32) return false;
  for (let i = 0; i < 32; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

function extractCorrelationId(result: unknown): string | null {
  if (typeof result !== 'object' || result === null) return null;
  try {
    const errDesc = objectGetOwnPropertyDescriptor(result, 'error');
    if (!errDesc || !objectHasOwn(errDesc, 'value')) return null;
    const err = errDesc.value;
    if (typeof err !== 'object' || err === null) return null;
    const idDesc = objectGetOwnPropertyDescriptor(err, 'correlationId');
    if (!idDesc || !objectHasOwn(idDesc, 'value')) return null;
    return isHex32(idDesc.value) ? idDesc.value : null;
  } catch {
    return null;
  }
}

function safeUnsupportedProvider(): CoreResult<never> {
  let correlationId: string | null = null;
  try {
    correlationId = extractCorrelationId(failed('UNSUPPORTED_PROVIDER'));
  } catch { /* Fall back to monotonic correlation id. */ }
  return objectFreeze({
    ok: false as const,
    error: objectFreeze({
      code: 'UNSUPPORTED_PROVIDER' as const,
      retryable: false,
      action: 'change-provider' as const,
      correlationId: correlationId ?? fallbackCorrelationId(),
      messageKey: 'core.error.unsupported_provider',
    }),
  });
}

export interface ProofJobs {
  readonly providers: readonly never[];
  request(request: unknown, consent: unknown, collectWitness: unknown, signal?: AbortSignal): Promise<CoreResult<never>>;
}

/** There is no selected provider, registration path, witness intake or private Worker allocation. */
export function createProofJobs(): ProofJobs {
  return objectFreeze({
    providers: EMPTY_PROVIDERS,
    async request() {
      return safeUnsupportedProvider();
    },
  });
}
