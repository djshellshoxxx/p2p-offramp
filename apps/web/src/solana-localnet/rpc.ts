/** Separate non-retrying read and send HTTP ports in the local Worker profile. Zero retry, fallback, or rewrite. */
import type { SolanaReadMethod, SolanaReadRpc, SolanaSendOptions, SolanaSendRpc } from '../../../../packages/chain-solana/localnet.ts';
import { parseSolanaRpcUrl } from './config.ts';
const READ_METHODS = new Set<SolanaReadMethod>(['getGenesisHash', 'getMultipleAccounts', 'getBlock', 'getLatestBlockhash',
  'getSignatureStatuses', 'getBlockHeight', 'isBlockhashValid', 'getFirstAvailableBlock']);
const SEND_OPTION_KEYS = new Set(['encoding', 'skipPreflight', 'maxRetries', 'signal']);
const CAP = 2 * 1024 * 1024;
const refuse = (): never => { throw Error('RPC_UNAVAILABLE'); };
function ownField(input: unknown, key: string): unknown {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return refuse();
  const field = Object.getOwnPropertyDescriptor(input, key);
  if (!field || !('value' in field)) return refuse();
  return field.value;
}
function checkSendOptions(input: unknown): AbortSignal | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return refuse();
  const proto: unknown = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) return refuse();
  const keys = Reflect.ownKeys(input);
  if (keys.some(key => typeof key !== 'string' || !SEND_OPTION_KEYS.has(key))) return refuse();
  if (ownField(input, 'encoding') !== 'base64' || ownField(input, 'skipPreflight') !== true ||
      ownField(input, 'maxRetries') !== 0) return refuse();
  const signalField = Object.getOwnPropertyDescriptor(input, 'signal');
  if (!signalField) return undefined;
  if (!('value' in signalField)) return refuse();
  if (signalField.value === undefined) return undefined;
  if (!(signalField.value instanceof AbortSignal) || signalField.value.aborted) return refuse();
  return signalField.value;
}
async function postJsonRpc(
  url: string, active: Set<AbortController>, isDisposed: () => boolean,
  id: number, method: string, params: readonly unknown[], signal?: AbortSignal,
): Promise<unknown> {
  const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
  if (body.length > 16384) return refuse();
  const controller = new AbortController(), abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true }); active.add(controller);
  const timer = setTimeout(abort, 15000);
  try {
    if (isDisposed() || signal?.aborted) return refuse();
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      signal: controller.signal, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' });
    if (isDisposed() || controller.signal.aborted || !response.ok || !response.body ||
        Number(response.headers.get('Content-Length') ?? 0) > CAP) return refuse();
    const reader = response.body.getReader(), chunks: Uint8Array[] = []; let length = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (isDisposed() || controller.signal.aborted) return refuse();
        if (part.done) break;
        length += part.value.length; if (length > CAP) return refuse(); chunks.push(part.value);
      }
    } finally { await reader.cancel(); }
    const bytes = new Uint8Array(length); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return refuse();
    const reply = raw as Record<string, unknown>;
    if (reply.jsonrpc !== '2.0' || reply.id !== id || Object.keys(reply).length !== 3 || !Object.hasOwn(reply, 'result')) {
      return refuse();
    }
    return reply.result;
  } catch {
    return refuse();
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); active.delete(controller); }
}
export function createSolanaLocalRpc(input: string): SolanaReadRpc & { dispose(): void } {
  const url = parseSolanaRpcUrl(input).url;
  let sequence = 0, disposed = false;
  const active = new Set<AbortController>();
  return {
    async request({ method, params = [], signal }: { readonly method: SolanaReadMethod; readonly params?: readonly unknown[]; readonly signal?: AbortSignal }): Promise<unknown> {
      if (disposed || (signal !== undefined && !(signal instanceof AbortSignal)) || signal?.aborted ||
          !READ_METHODS.has(method) || sequence === Number.MAX_SAFE_INTEGER) return refuse();
      return postJsonRpc(url, active, () => disposed, ++sequence, method, params, signal);
    },
    dispose() { disposed = true; for (const controller of active) controller.abort(); active.clear(); },
  };
}
/** Dedicated single-attempt non-retrying sendTransaction HTTP port (`maxRetries: 0`, `skipPreflight: true`). */
export function createSolanaLocalSendRpc(input: string): SolanaSendRpc & { dispose(): void } {
  const url = parseSolanaRpcUrl(input).url;
  let sequence = 0, disposed = false;
  const active = new Set<AbortController>();
  return {
    async sendTransaction(wireBase64: string, options: SolanaSendOptions): Promise<unknown> {
      if (disposed || typeof wireBase64 !== 'string' || wireBase64.length === 0 || wireBase64.length > 1644 ||
          sequence === Number.MAX_SAFE_INTEGER) return refuse();
      const signal = checkSendOptions(options);
      return postJsonRpc(url, active, () => disposed, ++sequence, 'sendTransaction',
        [wireBase64, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }], signal);
    },
    dispose() { disposed = true; for (const controller of active) controller.abort(); active.clear(); },
  };
}
