import type { Eip1193Provider } from '../../../../packages/wallet/localnet.ts';
import type { LocalnetReview } from './protocol.ts';

const READS = new Set(['eth_accounts', 'eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_getCode', 'eth_call',
  'eth_getTransactionCount', 'eth_getTransactionByHash', 'eth_getTransactionReceipt', 'eth_getBalance', 'eth_estimateGas', 'eth_gasPrice']);
const REVIEWED_METHODS = new Set(['eth_signTypedData_v4', 'eth_sendTransaction']);
const rejected = (): never => { throw Object.assign(new Error('Wallet request refused.'), { code: 4100 }); };
export interface WalletBridge {
  beginConnect(): () => void;
  beginReview(review: LocalnetReview): () => void;
  revoke(): void;
  request(request: { readonly method: string; readonly params?: readonly unknown[] }): Promise<unknown>;
  dispose(): void;
}
/**
 * The physical prompt slot survives lock/cancel and lasts until the provider settles. A confirmation consumes one
 * exact finite request list; reads, relay messages and worker notifications can never mint another prompt budget.
 */
export function createLocalnetWalletBridge(provider: Eip1193Provider, now: () => number = Date.now,
  monotonicNow: () => number = () => performance.timeOrigin + performance.now()): WalletBridge {
  let disposed = false, connect = false, physicalPrompt = false, generation = 0;
  type Approval = { readonly generation: number; readonly deadline: number; readonly monotonicDeadline: number;
    readonly requests: readonly string[]; next: number };
  let approval: Approval | null = null;
  const revoke = (): void => { generation++; connect = false; approval = null; };
  const stillApproved = (current: Approval): boolean => {
    const fresh = now() < current.deadline && monotonicNow() < current.monotonicDeadline;
    if (current !== approval) return false;
    if (!fresh) approval = null;
    return fresh;
  };
  return {
    beginConnect() {
      if (disposed || physicalPrompt || connect || approval) return rejected();
      connect = true; const epoch = generation;
      return () => { if (generation === epoch) connect = false; };
    },
    beginReview(review) {
      if (disposed || physicalPrompt || connect || approval || !Number.isSafeInteger(review.expiresAtMs) ||
          !Array.isArray(review.walletRequests)) return rejected();
      // The original monotonic deadline includes time spent reviewing and in transit from the Worker.
      // The remaining wall time can shorten that budget, but a stalled or rolled-back clock cannot renew it.
      const start = monotonicNow(), remaining = review.expiresAtMs - now(), originalDeadline = review.monotonicExpiresAtMs;
      if (!Number.isFinite(start) || !Number.isFinite(originalDeadline) || originalDeadline <= start ||
          !Number.isSafeInteger(remaining) || remaining <= 0) return rejected();
      const requests = review.walletRequests;
      switch (review.action) {
        case 'offer': case 'accept':
          if (requests.length < 1 || requests.length > 2) return rejected();
          for (const request of requests) if (request?.method !== 'eth_signTypedData_v4') return rejected();
          break;
        case 'approve': case 'fund': case 'release': case 'refund': case 'withdraw':
          if (requests.length !== 1 || requests[0]?.method !== 'eth_sendTransaction') return rejected();
          break;
        default: return rejected();
      }
      const current = { generation, deadline: review.expiresAtMs, monotonicDeadline: Math.min(originalDeadline, start + remaining),
        requests: requests.map(request => JSON.stringify(request)), next: 0 };
      approval = current;
      return () => { if (approval === current) approval = null; };
    },
    revoke,
    async request(request) {
      if (disposed || !request) return rejected();
      // The provider owns its argument after dispatch. Never consult it to decide whether a late reply grants signing authority.
      const { method } = request;
      const payload = JSON.stringify(request);
      if (typeof method !== 'string' || typeof payload !== 'string' || payload.length > 80_000) return rejected();
      if (READS.has(method)) return provider.request(request);
      if (physicalPrompt) return rejected();
      const epoch = generation, current = approval;
      if (method === 'eth_requestAccounts') {
        if (!connect || request.params !== undefined && request.params.length !== 0) return rejected();
        connect = false;
      } else {
        if (!REVIEWED_METHODS.has(method)) return rejected();
        if (!current || current.generation !== epoch || !stillApproved(current) || current.requests[current.next] !== payload) return rejected();
        current.next++;
      }
      physicalPrompt = true;
      try {
        const send = provider.request;
        if (current && !stillApproved(current)) return rejected();
        if (disposed || epoch !== generation) return rejected();
        const value = await Reflect.apply(send, provider, [request]);
        if (disposed || epoch !== generation) return rejected();
        // A signature can still authorize subsequent work. A send may already have
        // broadcast, so preserve its result for reconciliation after the deadline.
        if (method === 'eth_signTypedData_v4' && (!current || !stillApproved(current))) return rejected();
        return value;
      } catch (error) {
        if (approval === current) approval = null;
        throw error;
      } finally { physicalPrompt = false; }
    },
    dispose() { disposed = true; revoke(); },
  };
}
